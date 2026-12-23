import process, { stdin, stdout } from "node:process";

export const API = "https://api.supabase.com";
const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;
const SERVICES = "auth,db,rest,storage";
const PAGE = 100;

export function apiBase(env = process.env) {
  const given = env.FABRIK_TEST_MANAGEMENT_API;
  return given && LOOPBACK.test(given) ? given : API;
}

export class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function message(text, status) {
  try {
    const body = JSON.parse(text);
    const said = body?.message ?? body?.error_description ?? body?.error ?? body?.msg;
    if (said) return typeof said === "string" ? said : JSON.stringify(said);
  } catch { }
  return text.trim() || `HTTP ${status}`;
}

const without = (text, secrets) => secrets.reduce((t, [secret, label]) => secret ? t.split(secret).join(label) : t, text);
const MESSAGE_MAX = 500;
const capped = text => text.length > MESSAGE_MAX ? `${text.slice(0, MESSAGE_MAX - 1)}…` : text;

export function managementClient(token, base = apiBase()) {
  return {
    async call(method, path, body, { allow404 = false, secrets = [] } = {}) {
      const form = body instanceof FormData;
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body && !form ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (res.status === 404 && allow404) return null;
      if (!res.ok) throw new Refused(res.status, capped(without(message(text, res.status), [[token, "[token]"], ...secrets])));
      if (!text) return {};
      try { return JSON.parse(text); }
      catch { throw new Refused(res.status, "Supabase's answer was not JSON."); }
    },
  };
}

export async function organizations(c) {
  return (await c.call("GET", "/v1/organizations")).map(o => ({ slug: o.slug, name: o.name }));
}

export async function organization(c, slug) {
  const o = await c.call("GET", `/v1/organizations/${encodeURIComponent(slug)}`);
  return { slug, name: o.name, plan: o.plan };
}

export async function projects(c, orgSlug) {
  const all = [];
  for (let offset = 0; ; ) {
    const { projects: page = [], pagination } = await c.call("GET", `/v1/organizations/${encodeURIComponent(orgSlug)}/projects?offset=${offset}&limit=${PAGE}`);
    all.push(...page.map(p => ({ ref: p.ref, name: p.name, status: p.status })));
    offset += page.length;
    if (!page.length || offset >= (pagination?.count ?? 0)) return all;
  }
}

export const PROJECT_REF = /^[a-z0-9]{20}$/;

export async function createProject(c, { orgSlug, name, region, dbPass }) {
  const made = await c.call("POST", "/v1/projects", { name, organization_slug: orgSlug, db_pass: dbPass, region_selection: { type: "specific", code: region } },
    { secrets: [[dbPass, "[password]"]] });
  const ref = made?.ref ?? made?.id;
  return { ref: typeof ref === "string" && PROJECT_REF.test(ref) ? ref : null };
}

async function healthy(c, ref) {
  const services = await c.call("GET", `/v1/projects/${encodeURIComponent(ref)}/health?services=${encodeURIComponent(SERVICES)}`);
  return Array.isArray(services) && services.length > 0 && services.every(s => s.healthy === true);
}

const FINAL = [400, 401, 403, 404, 422];

export const PAUSED = ["INACTIVE", "PAUSING"];
const STUCK = [...PAUSED, "PAUSE_FAILED", "RESTORE_FAILED", "INIT_FAILED", "REMOVED", "GOING_DOWN"];

export class ProjectStuck extends Error {
  constructor(state) { super(`Supabase shows the project as ${state}.`); this.state = state; }
}

export async function waitHealthy(c, ref, { timeoutMs = 600000, everyMs = 10000, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const until = now() + timeoutMs;
  for (;;) {
    try {
      if (await healthy(c, ref)) return true;
      const state = (await c.call("GET", `/v1/projects/${encodeURIComponent(ref)}`))?.status;
      if (STUCK.includes(state)) throw new ProjectStuck(state);
    }
    catch (err) {
      const unreached = err instanceof TypeError;
      if (err instanceof ProjectStuck || !unreached && (!(err instanceof Refused) || FINAL.includes(err.status))) throw err;
    }
    if (now() >= until) return false;
    await sleep(everyMs);
  }
}


export const NANO = "ci_nano";
export const MICRO = "ci_micro";
export const COMPUTE_TASK_TITLE = "Move the database to Micro compute";
export const COMPUTE_TASK_STEPS = "In Supabase, open the project, then Project Settings, then Compute and Disk. Choose Micro, and confirm. "
  + "The database restarts, and is offline for a few minutes. On Supabase's Free plan, first move the organisation to Pro, whose compute credit covers Micro.";
export const COMPUTE_STOP = `The project's database is on Nano compute, which has too little memory for the upgrades. ${COMPUTE_TASK_TITLE}: ${COMPUTE_TASK_STEPS} Then run this again.`;
export const COMPUTE_ASK = "Your project's database is on Nano compute, with 0.5 GB of memory, too little for file search. "
  + "On a paid plan, Supabase charges Nano at Micro's price, and the plan's compute credit covers one Micro project. "
  + "Moving it to Micro restarts the database, which is offline for a few minutes.";

export const paidPlan = plan => plan !== "free";

export async function computeSize(c, ref) {
  const addons = await c.call("GET", `/v1/projects/${encodeURIComponent(ref)}/billing/addons`);
  const compute = (addons?.selected_addons ?? []).find(a => a?.type === "compute_instance");
  return typeof compute?.variant?.id === "string" ? compute.variant.id : NANO;
}

export async function computeCheck(c, ref) {
  try {
    const size = await computeSize(c, ref);
    return { size, nano: size === NANO };
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    return { size: null, nano: false, problem: `Supabase did not give the project's compute size: ${err.message}` };
  }
}

export async function moveToMicro(c, ref) {
  await c.call("PATCH", `/v1/projects/${encodeURIComponent(ref)}/billing/addons`, { addon_type: "compute_instance", addon_variant: MICRO });
}

export async function query(c, ref, sql) {
  const rows = await c.call("POST", `/v1/projects/${encodeURIComponent(ref)}/database/query`, { query: sql });
  return Array.isArray(rows) ? rows : [];
}

export async function deployFunction(c, ref, { name, entrypoint, verifyJwt, files }) {
  const form = new FormData();
  form.append("metadata", JSON.stringify({ entrypoint_path: entrypoint, name, verify_jwt: verifyJwt }));
  for (const f of files) form.append("file", new Blob([f.text], { type: "application/typescript" }), f.name);
  await c.call("POST", `/v1/projects/${encodeURIComponent(ref)}/functions/deploy?slug=${encodeURIComponent(name)}`, form);
}

export async function deleteFunction(c, ref, slug) {
  await c.call("DELETE", `/v1/projects/${encodeURIComponent(ref)}/functions/${encodeURIComponent(slug)}`, undefined, { allow404: true });
}

export async function functionsList(c, ref) {
  return (await c.call("GET", `/v1/projects/${encodeURIComponent(ref)}/functions`)).map(f => ({ slug: f.slug, verify_jwt: f.verify_jwt }));
}

export async function publishableKey(c, ref) {
  const key = (await c.call("GET", `/v1/projects/${encodeURIComponent(ref)}/api-keys`)).find(k => k.type === "publishable" && k.api_key);
  if (!key) throw new Refused(404, "Supabase shows no publishable key for this project.");
  return key.api_key;
}

export async function profileEmail(c) {
  try {
    const email = (await c.call("GET", "/v1/profile"))?.primary_email;
    return typeof email === "string" && /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
  } catch { return null; }
}

export async function exposeFabrik(c, ref) {
  const path = `/v1/projects/${encodeURIComponent(ref)}/postgrest`;
  const served = String((await c.call("GET", path))?.db_schema ?? "public, graphql_public").split(",").map(x => x.trim()).filter(Boolean);
  if (!served.includes("fabrik")) await c.call("PATCH", path, { db_schema: [...served, "fabrik"].join(", ") });
  await query(c, ref, "notify pgrst, 'reload schema'");
}

let held = null;

export function holdTyping() {
  if (held || !stdin.isTTY || typeof stdin.setRawMode !== "function") return;
  held = { dropped: 0 };
  stdin.setEncoding("utf-8");
  stdin.setRawMode(true);
  held.take = chunk => {
    if (chunk.includes("\u0003")) { stdin.setRawMode(false); stdout.write("\n"); process.exit(130); }
    held.dropped += chunk.length;
  };
  stdin.on("data", held.take);
  stdin.resume();
}

async function dropHeld() {
  if (!held) return false;
  await new Promise(resolve => setTimeout(resolve, 150));
  stdin.off("data", held.take);
  const dropped = held.dropped > 0;
  held = null;
  return dropped;
}

export const HIDDEN_HINT = "Nothing shows as you type or paste. Do it once, then press Enter.";

let ahead = "";

export function askLine(prompt, hidden = false) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return Promise.reject(new Error("This command needs an interactive terminal."));
  stdin.setEncoding("utf-8");
  stdin.setRawMode(true);
  stdout.write(hidden ? `${HIDDEN_HINT}\n${prompt}` : prompt);
  return new Promise((done, fail) => {
    let value = "";
    let esc = "";
    const finish = (error, answer) => {
      stdin.off("data", take);
      stdin.off("end", closed);
      stdin.setRawMode(false);
      stdin.pause();
      error ? fail(error) : done(answer);
    };
    const take = chunk => {
      const text = ahead + chunk;
      ahead = "";
      for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (esc) {
          esc += char;
          if (esc.length === 2 ? char !== "[" && char !== "O" : esc[1] === "O" || /[\x40-\x7e]/.test(char)) esc = "";
          continue;
        }
        if (char === "\u001b") { esc = char; continue; }
        if (char === "\r" || char === "\n" || char === "\u0004" && value) {
          if (!hidden) ahead = text.slice(char === "\r" && text[i + 1] === "\n" ? i + 2 : i + 1);
          stdout.write("\n");
          return finish(null, value.trim());
        }
        if (char === "\u0003") { stdout.write("\n"); return finish(new Error("cancelled.")); }
        if (char === "\u007f" || char === "\b") {
          if (value && !hidden) stdout.write("\b \b");
          value = value.slice(0, -1);
        } else if (char >= " ") {
          value += char;
          if (!hidden) stdout.write(char);
        }
      }
    };
    const closed = () => finish(new Error("input closed."));
    stdin.on("data", take);
    stdin.on("end", closed);
    stdin.resume();
    if (ahead) take("");
  });
}

export async function askHidden(prompt) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") throw new Error("This command needs an interactive terminal.");
  if (await dropHeld()) stdout.write("What was typed before this prompt was not used, and was not shown.\n");
  return askLine(prompt, true);
}
