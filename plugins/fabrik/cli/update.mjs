// fabrik update: brings a person's fabrik project up to the installed plugin, as the signed-in administrator, from the
// folder that holds the project file setup wrote, .fabrik-setup-project.json, or from any folder signed in as an
// administrator. A signed-in folder with no project file takes its project from the folder's sign-in. It has deployed
// nothing yet, so --check lists every function, with first true, and --apply deploys each once and writes the project
// file as it goes. --apply writes it only once fabrik-upgrade has answered the person as an administrator. A folder
// stays first until a function is recorded there, and a first folder is behind only when the project lacks an upgrade
// or the card pages and guides. In every folder, a project whose ledgers hold an upgrade numbered later than any this
// plugin ships, or whose card pages and guides are newer than its own, is refused: this computer's fabrik is older,
// and its functions would replace newer ones.
//
//   node fabrik.mjs update --check
//   node fabrik.mjs update --apply
//   node fabrik.mjs update --forget
//
// --check answers what is behind: the signed upgrades in setup/upgrades and setup/file-search-upgrades the project's
// ledgers don't hold, each hosted function whose files changed since it was last deployed, with the sentence each
// upgrade gives about itself, and content, the serial of the signed content bundle when the project's is older. It reads
// the ledgers and the bundle's serial through fabrik-upgrade, which answers an administrator alone. A fabrik-upgrade
// from before it listed ledgers answers no list: ledgers is then null, and fabrik-upgrade is among the functions to
// deploy, which --apply deploys first. Any other refusal or failure to list them stops the update and says why.
// fabrik-setup is never listed: it serves setup alone. A change to fabrik-apps' card.ts, guides.ts or content-serial.ts
// alone is no change to the function: the content bundle carries it.
//
// --apply brings the project up to date. It deploys fabrik-upgrade first, when it changed, from the files on this
// computer. It then applies each signed upgrade the ledgers don't hold, in order, through fabrik-upgrade, stopping at
// the first refusal, and passes over one already applied. Each upgrade's signature is the .sig file beside it. Then it
// sends the content bundle, setup/content/content.json with content.json.sig, through fabrik-upgrade, when the project's
// is older: the card pages and guides fabrik-apps serves. Last it deploys the other functions that changed, records each
// one's files in the project file as it is deployed, and checks Supabase lists each with its verify_jwt.
//
// It deploys a function only when each of its files matches setup/functions/FUNCTIONS.sha256, whose signature verifies
// against the upgrade key. It deploys through the person's own Supabase CLI login when `supabase projects list` lists the
// project, and never reads that login. Otherwise, on a Mac, it uses the token kept in the login Keychain, and with none it
// asks for one at a hidden prompt, so the person runs it in a Terminal tab: a token for this project alone, with Edge
// Functions set to Read and write. A Mac keeps that token once a deploy with it succeeds; elsewhere it stays in this
// process's memory. A kept token Supabase refuses is deleted, and update asks again. With no function changed, it uses
// no CLI and asks for no token.
//
// Before an upgrade that builds a vector index, --apply reads the project's compute size with the token kept in the login
// Keychain, or the one it asked for, and applies no upgrade on Nano, whose memory is too small for the index. With no
// token, or when Supabase refuses the read, it says it could not tell, and carries on.
//
// --forget deletes the token kept in the login Keychain for the project, and says to delete it on Supabase's account
// tokens page too.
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

export const UPDATE_USAGE = `Usage: node fabrik.mjs update --check
       node fabrik.mjs update --apply
       node fabrik.mjs update --forget`;
/** Each series of upgrades, by its folder in setup/. */
export const SERIES = [{ series: "fabrik", folder: "upgrades" }, { series: "file_search", folder: "file-search-upgrades" }];

/** Every signed upgrade of a series, in order: its id, its text, its signature, and its own sentence about itself. A
 * file with no .sig beside it is left out, and named in unsigned. */
export function upgradesOf(series, setup = SETUP_FOLDER) {
  const { folder } = SERIES.find(s => s.series === series);
  const dir = join(setup, folder);
  const signed = [], unsigned = [];
  for (const file of readdirSync(dir).filter(f => /^[0-9]{4}-[a-z0-9-]+\.sql$/.test(f)).sort()) {
    const id = file.slice(0, -4);
    const sig = join(dir, `${id}.sig`);
    if (!existsSync(sig)) { unsigned.push(id); continue; }
    const sql = readFileSync(join(dir, file), "utf8");
    signed.push({ series, id, number: id.slice(0, 4), name: id.slice(5), sql, signature: readFileSync(sig, "utf8").trim(), about: aboutOf(sql) });
  }
  return { signed, unsigned };
}

/** An upgrade's sentence about itself: its header comment after the id, base and redeploy lines, up to the line that
 * says setup.sql holds the same text. */
export function aboutOf(sql) {
  const lines = [];
  for (const line of sql.split("\n").slice(1)) {
    if (!line.startsWith("--")) break;
    const text = line.replace(/^--\s?/, "");
    if (/^(base|redeploy):/.test(text)) continue;
    if (/^The same text is in /.test(text)) break;
    lines.push(text.trim());
  }
  return lines.join(" ").trim();
}

/** The upgrades the ledgers don't hold, in series order then number order. */
export function missing(ledgers, setup = SETUP_FOLDER) {
  return SERIES.flatMap(({ series }) => upgradesOf(series, setup).signed.filter(u => !(ledgers?.[series] ?? []).includes(u.id)));
}

/** Each hosted function whose files differ from what the project file says was last deployed, fabrik-upgrade first.
 * fabrik-setup is left out: it serves setup alone, and setup deploys it. */
export async function changedFunctions(folder, setup = SETUP_FOLDER) {
  const build = await import(pathToFileURL(join(setup, "build.mjs")).href);
  const kept = readProject(folder)?.functions ?? {};
  const changed = build.functions(setup).filter(f => f.name !== "fabrik-setup" && kept[f.name] !== functionHash(f));
  return changed.sort((a, b) => (b.name === "fabrik-upgrade") - (a.name === "fabrik-upgrade"));
}

/** Records one function as deployed, with its files' hash, in the project file. */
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

/** The refusal a fabrik-upgrade from before it listed ledgers gives { list: true }: it reads it as an upgrade with no
 * number. */
export const TOO_OLD = /^Give the upgrade's four-digit number and its name/;

/** The project's ledgers and stored content serial, from fabrik-upgrade: ledgers null when it is too old to list them,
 * and content a number, or null when the project keeps no bundle yet or fabrik-upgrade doesn't say. Any other refusal or
 * failure is thrown, so a passing fault is never taken for an old fabrik-upgrade. call sends one request to
 * fabrik-upgrade as the signed-in person and answers its JSON. */
export async function listOf(call) {
  const out = await call({ list: true });
  if (out?.ok === true && out.ledgers && typeof out.ledgers === "object") return { ledgers: out.ledgers, content: Number.isInteger(out.content) ? out.content : null };
  if (TOO_OLD.test(String(out?.problem ?? ""))) return { ledgers: null, content: null };
  throw new Error(`fabrik-upgrade didn't list the project's upgrades: ${out?.problem ?? "it gave no answer."}`);
}

/** The project's ledgers, from fabrik-upgrade, or null when it is too old to list them. */
export async function ledgersOf(call) { return (await listOf(call)).ledgers; }

/** The content bundle the plugin holds, setup/content/content.json, with its serial, its text and its signature from
 * content.json.sig beside it, or null when there is none. signature is null when it isn't signed. */
export function contentOf(setup = SETUP_FOLDER) {
  const file = join(setup, "content", "content.json");
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const serial = JSON.parse(text).serial;
  if (!Number.isInteger(serial)) throw new Error(`${file} has no serial.`);
  const sig = `${file}.sig`;
  return { serial, text, signature: existsSync(sig) ? readFileSync(sig, "utf8").trim() : null };
}

/** The bundle's serial when the project's is older and the bundle is signed, else null. */
const newerContent = (bundle, stored) => bundle?.signature && bundle.serial > (stored ?? 0) ? bundle.serial : null;

/** fabrik update, with call sending one request to fabrik-upgrade as the signed-in person. askHidden asks for the
 * token, say prints a line, and base is the Management API's address. */
export async function update(argv, folder, call, { setup = SETUP_FOLDER, askHidden = terminalHidden, say = () => {}, base = apiBase(), env = process.env, cli, keys } = {}) {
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
    return await (flag === "--check" ? check(where, project, call, setup) : apply(where, project, call, setup, { askHidden, say, base, cli, keys }));
  }
  catch (err) { return { ok: false, problem: err instanceof Error ? err.message : String(err) }; }
}

/** The folder's project: its project file, or, in a folder signed in with none, the project its sign-in names. first
 * is true while the folder has recorded no deployed function. null when the folder has neither, and { problem } when
 * its sign-in file can't be used. */
export function projectOf(where) {
  const kept = readProject(where);
  if (kept) return { ...kept, first: !Object.keys(kept.functions ?? {}).length };
  const actor = readActor(where);
  if (actor && !actor.ok) return { problem: actor.problem };
  return actor?.ok ? { ref: actor.value.project_ref, name: `the project ${actor.value.project_ref}`, first: true } : null;
}

/** Writes the project file of a folder's first update, when it has none: the project its sign-in names, with nothing
 * deployed yet. A project file already there is kept as it is. */
function writeFirst(where, project) {
  if (readProject(where)) return;
  const file = join(where, PROJECT_FILE);
  writeFileSync(file, `${JSON.stringify({ ref: project.ref, name: project.name, functions: {} }, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
}

/** Why an update from this computer is refused, or null: the project holds an upgrade numbered later than any this
 * plugin ships, or newer card pages and guides, so this computer's fabrik is older than the project. An upgrade the
 * plugin doesn't ship with a number no later than its own, such as one renamed since, is no sign of that. */
export function olderThanProject(ledgers, stored, setup = SETUP_FOLDER) {
  const ahead = SERIES.flatMap(({ series }) => {
    const last = Math.max(0, ...upgradesOf(series, setup).signed.map(u => Number(u.number)));
    return (ledgers?.[series] ?? []).filter(id => Number(String(id).slice(0, 4)) > last);
  });
  const bundle = contentOf(setup);
  if (!ahead.length && !(stored !== null && bundle && stored > bundle.serial)) return null;
  return `Your fabrik project is newer than the fabrik plugin on this computer${ahead.length ? `: it holds ${ahead.join(", ")}, which this plugin doesn't` : ""}. `
    + "Update the plugin first, with claude plugin update fabrik@fabrik, then run this again.";
}

/** The Keychain's functions for one keeper, the program that keeps tokens, or none. can is true when tokens are kept. */
function keysFor(cmd) {
  return { can: !!cmd, kept: ref => keptToken(ref, { cmd }), keep: (ref, token) => keepToken(ref, token, { cmd }), forget: ref => forgetToken(ref, { cmd }) };
}
/** The CLI's functions for one command, or ones that never reach a project when there is none. */
function cliFor_(cmd) {
  if (!cmd) return { has: async () => false, deploy: async () => { throw new Error("No Supabase CLI."); }, list: async () => [] };
  return { has: ref => cliFor(ref, { cmd }), deploy: (ref, f) => cliDeploy(ref, f, { cmd }), list: ref => cliList(ref, { cmd }) };
}

/** Whether an upgrade builds a vector index, whose build needs more memory than Nano compute has. */
export const buildsIndex = u => /\busing\s+(hnsw|ivfflat)\b/i.test(u.sql) || /\bmaintenance_work_mem\b/i.test(u.sql);

/** What update says when an index upgrade is pending and it has no token to read the compute size with. */
export const COMPUTE_UNREAD = "fabrik could not read the project's compute size, as it has no token for Supabase. "
  + "An upgrade that builds a search index stops part way on Nano compute. If it stops, check in Supabase that the project is on Micro compute or larger, "
  + "under Project Settings, Compute and Disk, and run this again.";

/** update --check. */
async function check(where, project, call, setup) {
  const { ledgers, content: stored } = await listOf(call);
  const older = olderThanProject(ledgers, stored, setup);
  if (older) return { ok: false, problem: older };
  const functions = await changedFunctions(where, setup);
  const upgrades = ledgers ? missing(ledgers, setup) : null;
  const bundle = contentOf(setup);
  const unsigned = [...SERIES.flatMap(({ series }) => upgradesOf(series, setup).unsigned), ...(bundle && !bundle.signature ? ["content.json"] : [])];
  const content = newerContent(bundle, stored);
  return {
    // A first folder deploys every function, so its functions alone don't make the project behind.
    ok: true, behind: (!project.first && functions.length > 0) || (upgrades?.length ?? 1) > 0 || content !== null, first: project.first, ledgers,
    upgrades: upgrades?.map(u => ({ series: u.series, id: u.id, about: u.about })) ?? null, unsigned,
    functions: functions.map(f => f.name), content,
  };
}

/** The content step of --apply: the signed bundle, when the project's is older, through fabrik-upgrade, with no token. */
async function sendContent(call, setup) {
  const bundle = contentOf(setup);
  const { content: stored } = await listOf(call);
  if (newerContent(bundle, stored) === null) return { ok: true, sent: null };
  const out = await call({ content: true, text: bundle.text, signature: bundle.signature });
  if (out?.ok === true) return { ok: true, sent: bundle.serial };
  return { ok: false, problem: `The card pages and guides, content ${bundle.serial}, were not sent: ${out?.problem ?? "fabrik-upgrade gave no answer."}` };
}

/** The upgrades step of --apply: each one the ledgers don't hold, in order, stopping at the first refusal. */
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

/** The prompt's words: the functions to deploy, and how to make a token for them. */
export function tokenAsk(project, names, keeps) {
  return `fabrik's hosted functions to deploy: ${names.join(", ")}. Make a Supabase access token at ${TOKEN_PAGE}, in the account that holds ${project.name}: ` +
    `for this project alone, with Edge Functions set to Read and write and nothing else, and the longest expiry you accept. Paste it here. ` +
    (keeps ? "fabrik keeps it in your login Keychain, so later updates ask for nothing; fabrik update --forget deletes it." : "Delete it on that page once the update is done.") +
    " Or run supabase login in a terminal once, and later updates need nothing.";
}

/** The public upgrade key, from fabrik-upgrade's upgrade-key.ts in setup, as Node's crypto takes it. */
function upgradeKey(setup) {
  const text = readFileSync(join(setup, "functions", "fabrik-upgrade", "upgrade-key.ts"), "utf8");
  const raw = /^export const UPGRADE_PUBLIC_KEY = "([A-Za-z0-9+/]{43}=)";$/m.exec(text)?.[1];
  if (!raw) throw new Error("fabrik-upgrade's upgrade-key.ts holds no upgrade key, so no function was deployed.");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw, "base64").toString("base64url") }, format: "jwk" });
}

/** Refuses, naming the file, unless each file of each function matches setup/functions/FUNCTIONS.sha256 and that list's
 * signature, FUNCTIONS.sha256.sig, verifies against the upgrade key. So files changed after a release are never
 * deployed through update. */
export function checkFunctions(functions, setup = SETUP_FOLDER) {
  const list = join(setup, "functions", "FUNCTIONS.sha256");
  if (!existsSync(list) || !existsSync(`${list}.sig`)) throw new Error(`${list} or its signature is missing, so no function was deployed.`);
  const bytes = readFileSync(list);
  if (!verify(null, bytes, upgradeKey(setup), Buffer.from(readFileSync(`${list}.sig`, "utf8").trim(), "base64"))) {
    throw new Error(`${list} doesn't match its signature, so no function was deployed.`);
  }
  const listed = new Map(bytes.toString("utf8").split("\n").filter(Boolean).map(l => { const [hash, path] = l.split("  "); return [path, hash]; }));
  for (const f of functions) {
    for (const x of f.files) {
      if (listed.get(`${f.name}/${x.name}`) !== createHash("sha256").update(readFileSync(x.path)).digest("hex")) {
        throw new Error(`${x.path} differs from the signed list of fabrik's function files, so no function was deployed.`);
      }
    }
  }
}

/** update --apply: fabrik-upgrade, the upgrades, the content bundle, then the other functions that changed. A function
 * is deployed through the person's Supabase CLI login when it reaches the project, else with the token kept in the
 * login Keychain, else with a token asked at the hidden prompt, which a Mac keeps once a deploy with it succeeds. */
async function apply(where, project, call, setup, { askHidden, say, base, cli, keys }) {
  // fabrik-upgrade answers an administrator alone, so a first folder's project file is written only for one. In a folder
  // that has updated before, a fabrik-upgrade that can't list is deployed again first, as it always was.
  let listed = null;
  try { listed = await listOf(call); }
  catch (err) { if (project.first) throw err; }
  const older = listed && olderThanProject(listed.ledgers, listed.content, setup);
  if (older) return { ok: false, deployed: [], problem: older };
  if (project.first) writeFirst(where, project);
  const functions = await changedFunctions(where, setup);
  if (functions.length) checkFunctions(functions, setup);
  const deployed = [];
  // How functions are deployed, chosen at the first: { cli: true } or { c, token, kept, asked }.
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
    // The CLI is tried for the first function; when it fails there, before anything is deployed, the token is used.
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
    // No upgrade that builds a vector index applies on Nano compute: it would stop part way for lack of memory. The size is
    // read with the token kept in the login Keychain, or the one this run asked for, when such an upgrade is pending.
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

/** A refusal update gives as it is, with no "Run this again to carry on." */
class Problem extends Error {}

/** update --forget: deletes the token kept in the login Keychain for the project. */
async function forget(project, keys) {
  const { ref } = project;
  const gone = await keys.forget(ref);
  return { ok: true, forgotten: gone, said: `${gone ? "fabrik deleted the token it kept in your login Keychain." : "fabrik keeps no token in your login Keychain for this project."} Delete the token on Supabase's account tokens page too: ${TOKEN_PAGE}` };
}
