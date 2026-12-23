import { appendFileSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readActor } from "../cli/lib/actor-file.mjs";
import { accountEmail } from "../cli/lib/session.mjs";
import { createTools } from "../cli/lib/tools.mjs";
import { UPLOADED, uploaded } from "./session-copy.mjs";

const PLUGIN_ID = "fabrik@fabrik";
const SCHEMA = "fabrik";

export function actorConnection(sessionsFolder) {
  const actor = readActor(dirname(sessionsFolder));
  return actor?.ok ? { ref: actor.value.project_ref, email: actor.value.auth_email } : null;
}

export function connection(home = homedir(), configDir = process.env.CLAUDE_CONFIG_DIR) {
  try {
    const settings = JSON.parse(readFileSync(join(configDir || join(home, ".claude"), "settings.json"), "utf-8"));
    const options = settings?.pluginConfigs?.[PLUGIN_ID]?.options ?? {};
    const ref = String(options.project_ref ?? "").trim();
    const email = accountEmail(options.auth_email);
    return ref && email ? { ref, email } : null;
  } catch { return null; }
}

export function sessionsScope(grants, scopes, actorId, now = Date.now()) {
  if (!actorId) return null;
  const codes = new Map(scopes.map(s => [s.scope_id, s.code]));
  for (const grant of grants) {
    if (grant.executor_actor_id !== actorId || grant.mode !== "standing_permission") continue;
    const code = codes.get(grant.scope_id);
    if (!code?.startsWith("sessions_") || grant.record_id || grant.own_records || grant.revoked_at) continue;
    if (grant.expires_at && Date.parse(grant.expires_at) <= now) continue;
    if ((grant.allowed_actions ?? []).includes("create")) return code;
  }
  return null;
}

function note(sessionsFolder, change) {
  const list = uploaded(sessionsFolder);
  change(list);
  writeFileSync(join(sessionsFolder, UPLOADED), JSON.stringify(list, null, 1) + "\n");
}

const answer = content => JSON.parse(content.content[0].text);

async function call(tools, name, args = {}) {
  const out = answer(await tools.callTool("rpc", { function: name, schema: SCHEMA, args }));
  if (!out.ok) throw new Error(`${name}: ${out.problem}`);
  return out.result;
}

async function all(tools, name, args = {}) {
  const items = [];
  let cursor;
  do {
    const out = answer(await tools.callTool("rpc", { function: name, schema: SCHEMA, args: cursor ? { ...args, p_cursor: cursor } : args }));
    if (!out.ok) throw new Error(`${name}: ${out.problem}`);
    items.push(...(out.result?.items ?? []));
    cursor = out.result?.next_cursor;
  } while (cursor);
  return items;
}

export async function upload(sessionsFolder, which, names, tools = null) {
  const problems = [];
  if (!tools) {
    const who = which === "actor" ? actorConnection(sessionsFolder) : connection();
    if (!who) return problems;
    tools = createTools({ ref: who.ref, email: who.email, agentFolder: sessionsFolder, uploadVectors: false });
  }
  let scope;
  try {
    const me = (await call(tools, "fabrik_get_actor"))?.actor_id;
    scope = sessionsScope(await all(tools, "fabrik_get_authorisations", { p_executor_id: me }), await all(tools, "fabrik_get_scopes"), me);
  }
  catch (err) { return [err instanceof Error ? err.message : String(err)]; }
  if (!scope) return problems;
  for (const name of names) {
    const old = name.startsWith("-");
    const file = old ? name.slice(1) : name;
    const out = old
      ? answer(await tools.callTool("call_function", { name: "file-search-purge", body: { bucket: scope, file } }))
      : answer(await tools.callTool("upload_file", { bucket: scope, path: file, file: join(sessionsFolder, file), content_type: "text/markdown", overwrite: true }));
    if (!out.ok) { problems.push(`${file}: ${out.problem}`); continue; }
    note(sessionsFolder, list => {
      if (old) delete list[file];
      else list[file] = statSync(join(sessionsFolder, file)).mtimeMs;
    });
  }
  return problems;
}

const real = path => { try { return realpathSync(path); } catch { return path; } };
if (process.argv[1] && real(fileURLToPath(import.meta.url)) === real(process.argv[1])) {
  const [sessionsFolder, which, ...names] = process.argv.slice(2);
  let problems;
  try { problems = await upload(sessionsFolder, which, names); }
  catch (err) { problems = [err instanceof Error ? err.message : String(err)]; }
  if (problems.length) {
    const at = new Date().toISOString();
    try { appendFileSync(join(sessionsFolder, "upload-problems.log"), problems.map(p => `${at} ${p}\n`).join("")); } catch { }
  }
}
