import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import process from "node:process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { functionHash, PROJECT_FILE, readProject, SETUP_FOLDER } from "./owner-setup.mjs";
import { readActor } from "./lib/actor-file.mjs";
import { API, apiBase, askHidden as terminalHidden, COMPUTE_STOP, computeCheck, deployFunction, functionsList, managementClient, Refused } from "./management.mjs";
import { cliDeploy, cliFor, cliList } from "./lib/supabase-cli.mjs";
import { forgetToken, keepToken, keptToken, keeper } from "./lib/keychain.mjs";
import { TOKEN_PAGE } from "./connector-settings.mjs";
import { pluginBehind, pluginState, UPDATE_PLUGIN } from "./lib/newest-release.mjs";

export const UPDATE_USAGE = `Usage: node fabrik.mjs update --check
       node fabrik.mjs update --apply
       node fabrik.mjs update --forget`;
export const SERIES = [{ series: "fabrik", folder: "upgrades" }, { series: "file_search", folder: "file-search-upgrades" }];

export function upgradesOf(series, setup = SETUP_FOLDER) {
  const { folder } = SERIES.find(s => s.series === series);
  const dir = join(setup, folder);
  const signed = [], unsigned = [];
  for (const file of readdirSync(dir).filter(f => /^[0-9]{4}-[a-z0-9-]+\.sql$/.test(f)).sort()) {
    const id = file.slice(0, -4);
    const sig = join(dir, `${id}.sig`);
    if (!existsSync(sig)) { unsigned.push(id); continue; }
    const sql = readFileSync(join(dir, file), "utf8");
    signed.push({ series, id, number: id.slice(0, 4), name: id.slice(5), sql, signature: readFileSync(sig, "utf8").trim(), about: aboutOf(id) });
  }
  return { signed, unsigned };
}

export function aboutOf(id) {
  const words = id.replace(/^\d{4}-/, "").replaceAll("-", " ");
  return `${words[0].toUpperCase()}${words.slice(1)}`;
}

export function missing(ledgers, setup = SETUP_FOLDER) {
  return SERIES.flatMap(({ series }) => upgradesOf(series, setup).signed.filter(u => !(ledgers?.[series] ?? []).includes(u.id)));
}

export async function changedFunctions(folder, setup = SETUP_FOLDER) {
  const build = await import(pathToFileURL(join(setup, "build.mjs")).href);
  const kept = readProject(folder)?.functions ?? {};
  const changed = build.functions(setup).filter(f => f.name !== "fabrik-setup" && kept[f.name] !== functionHash(f));
  return changed.sort((a, b) => (b.name === "fabrik-upgrade") - (a.name === "fabrik-upgrade"));
}

export async function recordDeployed(folder, name, setup = SETUP_FOLDER) {
  const build = await import(pathToFileURL(join(setup, "build.mjs")).href);
  const f = build.functions(setup).find(x => x.name === name);
  if (!f) throw new Error(`${name} is not one of fabrik's hosted functions.`);
  const project = readProject(folder);
  if (!project) throw new Error(`${join(folder, PROJECT_FILE)} is missing or unreadable. Run fabrik update in the folder setup was run in.`);
  const next = { ...project, functions: { ...(project.functions ?? {}), [name]: functionHash(f) } };
  const file = join(folder, PROJECT_FILE);
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return next.functions[name];
}

export const TOO_OLD = /^Give the upgrade's four-digit number and its name/;

export async function listOf(call) {
  const out = await call({ list: true });
  if (out?.ok === true && out.ledgers && typeof out.ledgers === "object") return { ledgers: out.ledgers, content: Number.isInteger(out.content) ? out.content : null };
  if (TOO_OLD.test(String(out?.problem ?? ""))) return { ledgers: null, content: null };
  throw new Error(`fabrik-upgrade didn't list the project's upgrades: ${out?.problem ?? "it gave no answer."}`);
}

export async function ledgersOf(call) { return (await listOf(call)).ledgers; }

export function contentOf(setup = SETUP_FOLDER) {
  const file = join(setup, "content", "content.json");
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const serial = JSON.parse(text).serial;
  if (!Number.isInteger(serial)) throw new Error(`${file} has no serial.`);
  const sig = `${file}.sig`;
  return { serial, text, signature: existsSync(sig) ? readFileSync(sig, "utf8").trim() : null };
}

const newerContent = (bundle, stored) => bundle?.signature && bundle.serial > (stored ?? 0) ? bundle.serial : null;

export async function update(argv, folder, call, { setup = SETUP_FOLDER, askHidden = terminalHidden, say = () => {}, base = apiBase(), env = process.env, cli, keys, plugin = pluginState } = {}) {
  const [flag, ...rest] = argv;
  if (rest.length || !["--check", "--apply", "--forget"].includes(flag)) return { ok: false, problem: UPDATE_USAGE };
  const where = resolve(folder);
  const project = projectOf(where);
  if (!project) return { ok: false, problem: `${join(where, PROJECT_FILE)} is missing or unreadable, and this folder is signed in to no fabrik. Run fabrik update in a folder signed in as one of your fabrik's administrators.` };
  if (project.problem) return { ok: false, problem: project.problem };
  keys ??= keysFor(keeper({ base, env }));
  cli ??= cliFor_(base === API ? ["supabase"] : env.FABRIK_TEST_SUPABASE ? [process.execPath, env.FABRIK_TEST_SUPABASE] : null);
  try {
    if (flag === "--forget") return await forget(project, keys);
    const installed = await plugin();
    if (installed.behind && flag === "--apply") return { ok: false, deployed: [], applied: [], plugin: installed, problem: pluginBehind(installed) };
    if (!installed.behind && windowsLineEndings(setup)) return { ok: false, problem: lineEndings(setup) };
    if (flag === "--check") return await check(where, project, call, setup, installed);
    return { ...await apply(where, project, call, setup, { askHidden, say, base, cli, keys }), plugin: installed, unsigned: unsignedOf(setup) };
  }
  catch (err) { return { ok: false, problem: err instanceof Error ? err.message : String(err) }; }
}

export function projectOf(where) {
  const kept = readProject(where);
  if (kept) return { ...kept, first: !Object.keys(kept.functions ?? {}).length };
  const actor = readActor(where);
  if (actor && !actor.ok) return { problem: actor.problem };
  return actor?.ok ? { ref: actor.value.project_ref, name: `the project ${actor.value.project_ref}`, first: true } : null;
}

function writeFirst(where, project) {
  if (readProject(where)) return;
  const file = join(where, PROJECT_FILE);
  writeFileSync(file, `${JSON.stringify({ ref: project.ref, name: project.name, functions: {} }, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
}

export function olderThanProject(ledgers, stored, setup = SETUP_FOLDER) {
  const ahead = SERIES.flatMap(({ series }) => {
    const last = Math.max(0, ...upgradesOf(series, setup).signed.map(u => Number(u.number)));
    return (ledgers?.[series] ?? []).filter(id => Number(String(id).slice(0, 4)) > last);
  });
  const bundle = contentOf(setup);
  if (!ahead.length && !(stored !== null && bundle && stored > bundle.serial)) return null;
  return `Your fabrik project is newer than the fabrik plugin on this computer${ahead.length ? `: it holds ${ahead.join(", ")}, which this plugin doesn't` : ""}. `
    + UPDATE_PLUGIN;
}

function keysFor(cmd) {
  return { can: !!cmd, kept: ref => keptToken(ref, { cmd }), keep: (ref, token) => keepToken(ref, token, { cmd }), forget: ref => forgetToken(ref, { cmd }) };
}
function cliFor_(cmd) {
  if (!cmd) return { has: async () => false, deploy: async () => { throw new Error("No Supabase CLI."); }, list: async () => [] };
  return { has: ref => cliFor(ref, { cmd }), deploy: (ref, f) => cliDeploy(ref, f, { cmd }), list: ref => cliList(ref, { cmd }) };
}

export const buildsIndex = u => /\busing\s+(hnsw|ivfflat)\b/i.test(u.sql) || /\bmaintenance_work_mem\b/i.test(u.sql);

export const COMPUTE_UNREAD = "fabrik could not read the project's compute size, as it has no token for Supabase. "
  + "An upgrade that builds a search index stops part way on Nano compute. If it stops, check in Supabase that the project is on Micro compute or larger, "
  + "under Project Settings, Compute and Disk, and run this again.";

function unsignedOf(setup) {
  const bundle = contentOf(setup);
  return [...SERIES.flatMap(({ series }) => upgradesOf(series, setup).unsigned), ...(bundle && !bundle.signature ? ["content.json"] : [])];
}

async function check(where, project, call, setup, plugin) {
  if (plugin.behind) return { ok: true, behind: true, current: false, plugin, first: project.first, ledgers: null, upgrades: null, unsigned: [], functions: null, content: null };
  const { ledgers, content: stored } = await listOf(call);
  const older = olderThanProject(ledgers, stored, setup);
  if (older) return { ok: false, problem: older };
  const functions = await changedFunctions(where, setup);
  const upgrades = ledgers ? missing(ledgers, setup) : null;
  const unsigned = unsignedOf(setup);
  const content = newerContent(contentOf(setup), stored);
  const behind = (!project.first && functions.length > 0) || (upgrades?.length ?? 1) > 0 || content !== null;
  return {
    ok: true, behind, current: !behind && !functions.length && !unsigned.length && plugin.newest !== null, plugin, first: project.first, ledgers,
    upgrades: upgrades?.map(u => ({ series: u.series, id: u.id, about: u.about })) ?? null, unsigned,
    functions: functions.map(f => f.name), content,
  };
}

export function updatedWords({ deployed, applied, content, plugin, unsigned }) {
  const nothing = deployed.length || applied.length || content ? "" : " Nothing needed changing.";
  if (unsigned.length) return `fabrik left out what this release holds with no signature: ${unsigned.join(", ")}.${plugin.newest === null ? ` ${plugin.problem}` : ""}`;
  return plugin.newest === null ? `Your project matches the fabrik plugin on this computer, ${plugin.installed}.${nothing} ${plugin.problem}` : `fabrik is up to date.${nothing}`;
}

async function sendContent(call, setup) {
  const bundle = contentOf(setup);
  const { content: stored } = await listOf(call);
  if (newerContent(bundle, stored) === null) return { ok: true, sent: null };
  const out = await call({ content: true, text: bundle.text, signature: bundle.signature });
  if (out?.ok === true) return { ok: true, sent: bundle.serial };
  return { ok: false, problem: `The card pages and guides, content ${bundle.serial}, were not sent: ${out?.problem ?? "fabrik-upgrade gave no answer."}` };
}

async function upgrades(call, setup) {
  const ledgers = await ledgersOf(call);
  const applied = [];
  for (const u of missing(ledgers ?? {}, setup)) {
    const out = await call({ series: u.series, number: u.number, name: u.name, sql: u.sql, signature: u.signature });
    if (out?.ok === true) { applied.push(u.id); continue; }
    if (/is already applied here/.test(String(out?.problem ?? ""))) continue;
    return { ok: false, applied, problem: `Upgrade ${u.id} was not applied: ${out?.problem ?? "fabrik-upgrade gave no answer."}` };
  }
  return { ok: true, applied, ledgers: await ledgersOf(call) };
}

export function tokenAsk(project, names, keeps) {
  return `fabrik's hosted functions to deploy: ${names.join(", ")}. Make a Supabase access token at ${TOKEN_PAGE}, in the account that holds ${project.name}: ` +
    `for this project alone, with Edge Functions set to Read and write and nothing else, and the longest expiry you accept. Paste it here. ` +
    (keeps ? "fabrik keeps it in your login Keychain, so later updates ask for nothing; fabrik update --forget deletes it." : "Delete it on that page once the update is done.") +
    " Or run supabase login in a terminal once, and later updates need nothing.";
}

function upgradeKey(setup) {
  const text = readFileSync(join(setup, "functions", "fabrik-upgrade", "upgrade-key.ts"), "utf8");
  const raw = /^export const UPGRADE_PUBLIC_KEY = "([A-Za-z0-9+/]{43}=)";$/m.exec(text)?.[1];
  if (!raw) throw new Error("fabrik-upgrade's upgrade-key.ts holds no upgrade key, so no function was deployed.");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw, "base64").toString("base64url") }, format: "jwk" });
}

const asCommitted = bytes => Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");

export function lineEndings(setup = SETUP_FOLDER) {
  const repo = resolve(setup, "..");
  return "fabrik's files on this computer were checked out with Windows line endings, so they no longer match their signatures, and nothing was updated. "
    + `Check them out again as they were released: run git -C "${repo}" rm -rq --cached . and then git -C "${repo}" reset -q --hard, then run this again.`;
}

export function windowsLineEndings(setup = SETUP_FOLDER) {
  const list = join(setup, "functions", "FUNCTIONS.sha256");
  if (!existsSync(list) || !existsSync(`${list}.sig`)) return false;
  const bytes = readFileSync(list);
  if (!bytes.includes("\r\n")) return false;
  const signature = Buffer.from(readFileSync(`${list}.sig`, "utf8").trim(), "base64");
  const key = upgradeKey(setup);
  return !verify(null, bytes, key, signature) && verify(null, asCommitted(bytes), key, signature);
}

export function checkFunctions(functions, setup = SETUP_FOLDER) {
  const list = join(setup, "functions", "FUNCTIONS.sha256");
  if (!existsSync(list) || !existsSync(`${list}.sig`)) throw new Error(`${list} or its signature is missing, so no function was deployed.`);
  const bytes = readFileSync(list);
  if (!verify(null, bytes, upgradeKey(setup), Buffer.from(readFileSync(`${list}.sig`, "utf8").trim(), "base64"))) {
    if (windowsLineEndings(setup)) throw new Error(lineEndings(setup));
    throw new Error(`${list} doesn't match its signature, so no function was deployed.`);
  }
  const listed = new Map(bytes.toString("utf8").split("\n").filter(Boolean).map(l => { const [hash, path] = l.split("  "); return [path, hash]; }));
  for (const f of functions) {
    for (const x of f.files) {
      const hash = listed.get(`${f.name}/${x.name}`);
      const file = readFileSync(x.path);
      if (hash !== createHash("sha256").update(file).digest("hex")) {
        if (hash === createHash("sha256").update(asCommitted(file)).digest("hex")) throw new Error(lineEndings(setup));
        throw new Error(`${x.path} differs from the signed list of fabrik's function files, so no function was deployed.`);
      }
    }
  }
}

async function apply(where, project, call, setup, { askHidden, say, base, cli, keys }) {
  let listed = null;
  try { listed = await listOf(call); }
  catch (err) { if (project.first) throw err; }
  const older = listed && olderThanProject(listed.ledgers, listed.content, setup);
  if (older) return { ok: false, deployed: [], problem: older };
  if (project.first) writeFirst(where, project);
  const functions = await changedFunctions(where, setup);
  if (functions.length) checkFunctions(functions, setup);
  const deployed = [];
  let way = null;
  const viaToken = async () => {
    const kept = await keys.kept(project.ref);
    if (kept) return { c: managementClient(kept, base), token: kept, kept: true, asked: false };
    const keeps = keys.can;
    say(tokenAsk(project, functions.map(f => f.name), keeps));
    const token = await askHidden("Supabase access token: ");
    if (!token) throw new Problem("No token was pasted. Run this again, and paste the token at the prompt.");
    return { c: managementClient(token, base), token, kept: false, asked: true };
  };
  const files = f => f.files.map(x => ({ name: x.name, text: readFileSync(x.path, "utf8") }));
  const withToken = f => deployFunction(way.c, project.ref, { name: f.name, entrypoint: f.entrypoint_path, verifyJwt: f.verify_jwt, files: files(f) });
  const done = async f => {
    await recordDeployed(where, f.name, setup);
    deployed.push(f.name);
    say(`Deployed ${f.name}.`);
  };
  const deploy = async f => {
    if (way?.cli) { await cli.deploy(project.ref, f); return done(f); }
    if (!way && await cli.has(project.ref)) {
      try { await cli.deploy(project.ref, f); way = { cli: true }; return done(f); }
      catch (err) { say(`${err.message} fabrik deploys with a token instead.`); }
    }
    way ??= await viaToken();
    try { await withToken(f); }
    catch (err) {
      if (!(err instanceof Refused && (err.status === 401 || err.status === 403) && way.kept && !way.asked)) throw err;
      await keys.forget(project.ref);
      say("Supabase refused the token kept in your login Keychain, so fabrik deleted it.");
      way = await viaToken();
      await withToken(f);
    }
    if (way.asked && keys.can) {
      way.asked = false;
      try { if (await keys.keep(project.ref, way.token)) { way.kept = true; say("fabrik keeps the token in your login Keychain for later updates. fabrik update --forget deletes it."); } }
      catch (err) { say(`${err.message} Delete the token at ${TOKEN_PAGE} once the update is done.`); }
    }
    return done(f);
  };
  try {
    for (const f of functions.filter(f => f.name === "fabrik-upgrade")) await deploy(f);
    const pending = missing((await ledgersOf(call)) ?? {}, setup).filter(buildsIndex);
    const reader = pending.length ? (way?.c ? way : await keys.kept(project.ref).then(t => t ? { c: managementClient(t, base) } : null)) : null;
    if (reader) {
      const compute = await computeCheck(reader.c, project.ref);
      if (compute.nano) return { ok: false, deployed, applied: [], problem: COMPUTE_STOP };
      if (compute.problem) say(compute.problem);
    } else if (pending.length) say(COMPUTE_UNREAD);
    const up = await upgrades(call, setup);
    for (const id of up.applied) say(`Applied upgrade ${id}.`);
    if (!up.ok) return { ...up, deployed };
    const sent = await sendContent(call, setup);
    if (!sent.ok) return { ok: false, deployed, applied: up.applied, problem: sent.problem };
    if (sent.sent !== null) say(`Sent the card pages and guides, content ${sent.sent}.`);
    for (const f of functions.filter(f => f.name !== "fabrik-upgrade")) await deploy(f);
    if (way) {
      const listed = way.cli ? await cli.list(project.ref) : await functionsList(way.c, project.ref);
      const wrong = functions.filter(f => !listed.some(d => d.slug === f.name && d.verify_jwt === f.verify_jwt)).map(f => f.name);
      if (wrong.length) return { ok: false, deployed, applied: up.applied, problem: `Supabase doesn't list ${wrong.join(", ")} as deployed with its verify_jwt setting. Run this again.` };
    }
    if (way && !way.cli && !way.kept) say(`Delete the access token at ${TOKEN_PAGE}.`);
    return { ok: true, deployed, applied: up.applied, content: sent.sent, ledgers: up.ledgers, via: way ? (way.cli ? "cli" : way.kept ? "keychain" : "prompt") : null };
  } catch (err) {
    if (err instanceof Problem) return { ok: false, deployed, problem: err.message };
    const why = err instanceof Refused && (err.status === 401 || err.status === 403)
      ? `Supabase refused the token: ${err.message} Make a new one at ${TOKEN_PAGE}, in the account that holds ${project.name}, and run this again.`
      : `${err instanceof Error ? err.message : String(err)} Run this again to carry on.`;
    return { ok: false, deployed, problem: why };
  }
}

class Problem extends Error {}

async function forget(project, keys) {
  const { ref } = project;
  const gone = await keys.forget(ref);
  return { ok: true, forgotten: gone, said: `${gone ? "fabrik deleted the token it kept in your login Keychain." : "fabrik keeps no token in your login Keychain for this project."} Delete the token on Supabase's account tokens page too: ${TOKEN_PAGE}` };
}
