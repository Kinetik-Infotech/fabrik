// fabrik work's connections handler: reads a file's parts for connections, the entities and relations each names, on
// this computer, with Claude Code under the person's own Claude sign-in. The business's graph reader reads, with the
// business's Anthropic API key, each part that waited past its wait with no computer holding it, beside the computers.
// It reads with the graph reader's own model, schema, limits and rules, from ./lib/graph-read.mjs and
// graph-prompt.mjs, so both save the same shape.
//
// It runs up to 3 calls side by side by default, as the fabrik plugin's connections setting says: off, or 1 to 5.
// Each call claims up to 10 of the job's file's waiting parts with fabrik_claim_extraction, reads them in one call of
//   claude --print --output-format json --json-schema <schema> --system-prompt <prompt> --tools "" --model <model>
//     --no-session-persistence --setting-sources "" --strict-mcp-config --disable-slash-commands
// in an empty folder of its own, so no project's settings, hooks, plugins or servers load, and without an API key or
// another provider's settings in its environment, and keeps each part's answer with fabrik_record_extractions as it
// finishes. It runs without --bare, which reads no keychain, and on macOS the sign-in is in the keychain. An answer
// outside the schema or the limits, or missing for a part, counts one failed read of that part. When claude stops for a
// usage limit, or fails, that call's parts go back unread, the other calls stop once their own call is kept, and
// connections stop for the run: the graph reader reads what waits once it has waited, or the next run tries again.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL, PARTS_SCHEMA, partBlock, readResult, systemPrompt } from "./lib/graph-read.mjs";
import { PROMPT } from "./lib/graph-prompt.mjs";

/** How many parts one call of claude reads, and how long one call may take. */
export const PARTS_PER_CALL = 10;
export const CALL_LIMIT_MS = 4 * 60 * 1000;
/** The least time left in the run for which a call starts: with less, the run ends its reading there. */
export const LEAST_CALL_MS = 30 * 1000;
/** How many calls run side by side unless the connections setting names another number, and the most it may name. */
export const DEFAULT_CALLS = 3;
export const MOST_CALLS = 5;

/** What the rules add for a call that reads several parts. */
export const SEVERAL = `This call holds several parts, each in its own <part id="..."> block of the user message. Read each part on its own, as if it were the only one, and give one item in parts for each, its part_id the block's id, in the order the blocks come.`;

const message = err => err instanceof Error ? err.message : String(err);

/** How many calls the fabrik plugin's connections setting runs side by side: 0 for "off", "no" or "false", in any case;
 * the number for 1 to 5; and 3 for "on", left empty, or anything else. */
export function connectionCalls(env = process.env) {
  const value = String(env.CLAUDE_PLUGIN_OPTION_CONNECTIONS ?? "").trim();
  if (/^(off|no|false)$/i.test(value)) return 0;
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  return n >= 1 && n <= MOST_CALLS ? n : DEFAULT_CALLS;
}

/** Whether the fabrik plugin's connections setting is off. Left empty, it is on. */
export const connectionsOff = (env = process.env) => connectionCalls(env) === 0;

/** Thrown when this computer reads no more connections in this run: claude is missing, not signed in, at a usage limit
 * or failing. fabrik work hands the job back, and takes no more connections jobs in the run. */
export class ConnectionsStopped extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

/** The settings that would have claude read with an API key or another provider, which it is never given, so it reads
 * under the person's own Claude sign-in alone. */
export const NOT_PASSED = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

/** The environment claude runs in: this process's, without NOT_PASSED. */
export function signInEnv(env = process.env) {
  const out = { ...env };
  for (const name of NOT_PASSED) delete out[name];
  return out;
}

/** Whether claude runs on this computer and is signed in: { ok: true }, or { ok: false, reason }. */
export function claudeReady({ bin = "claude", run = spawnSync } = {}) {
  const env = signInEnv();
  const version = run(bin, ["--version"], { encoding: "utf8", timeout: 20000, windowsHide: true, env });
  if (version.error || version.status !== 0) return { ok: false, reason: "Claude Code's claude command does not run on this computer" };
  const status = run(bin, ["auth", "status", "--json"], { encoding: "utf8", timeout: 20000, windowsHide: true, env });
  let signedIn = false;
  try { signedIn = JSON.parse(status.stdout ?? "")?.loggedIn === true; } catch {}
  if (!signedIn) return { ok: false, reason: "Claude Code is not signed in on this computer" };
  return { ok: true };
}

/** The arguments of one call of claude that reads parts. */
export function claudeArgs(system) {
  return ["--print", "--output-format", "json", "--json-schema", JSON.stringify(PARTS_SCHEMA), "--system-prompt", system,
    "--tools", "", "--model", MODEL, "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"];
}

/** Whether a failed call stopped for a usage or rate limit. */
const limited = (json, text) => json?.api_error_status === 429 || /usage limit|rate limit|limit reached|limit will reset|out of extra usage/i.test(`${json?.result ?? ""} ${text}`);

/**
 * Runs claude once, with the user message on its standard input, in an empty folder of its own, and gives { ok: true,
 * answer } with its structured answer, or { ok: false, limit, timedOut, reason }.
 */
export function runClaude({ system, user, bin = "claude", timeoutMs = CALL_LIMIT_MS, env = process.env }) {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-connections-"));
  return new Promise(resolve => {
    let out = "", err = "", done = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); rmSync(folder, { recursive: true, force: true }); resolve(result); };
    let child;
    try { child = spawn(bin, claudeArgs(system), { cwd: folder, env: signInEnv(env), stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); }
    catch (e) { finish({ ok: false, limit: false, reason: `claude did not start: ${message(e)}` }); return; }
    const timer = setTimeout(() => { child.kill("SIGTERM"); finish({ ok: false, limit: false, timedOut: true, reason: `claude gave no answer within ${Math.round(timeoutMs / 1000)} s` }); }, timeoutMs);
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("error", e => finish({ ok: false, limit: false, reason: `claude did not start: ${message(e)}` }));
    child.on("close", code => {
      let json = null;
      try { json = JSON.parse(out); } catch {}
      if (code !== 0 || !json || json.is_error) {
        const said = String(json?.result ?? err ?? "").trim().slice(0, 300);
        finish({ ok: false, limit: limited(json, err), reason: `claude stopped${code ? ` with exit code ${code}` : ""}${said ? `: ${said}` : ""}` });
        return;
      }
      let answer = json.structured_output;
      if (answer === undefined) { try { answer = JSON.parse(json.result); } catch {} }
      finish(answer && typeof answer === "object" ? { ok: true, answer } : { ok: false, limit: false, reason: "claude's answer holds no parts" });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(user);
  });
}

/** The system prompt for a call that reads several parts: the graph reader's rules, what a call of several adds, then
 * the glossary's classes, relationships and terms of a class, as fabrik_get_reference gives them and the graph reader
 * lists them. */
export async function connectionsPrompt(call) {
  const glossary = await call("fabrik_get_reference", { p_part: "glossary" });
  if (glossary?.refused) throw new ConnectionsStopped(`The glossary could not be read: ${glossary.problem}`);
  const rows = (glossary?.rows ?? []).filter(r => r && !r.scope);
  const classes = rows.filter(r => r.kind === "class");
  if (!classes.length) throw new ConnectionsStopped("The business's glossary has no class yet, so no part can be read for connections");
  const lower = v => String(v ?? "").toLowerCase();
  const byLower = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const instances = rows.filter(r => r.instance_of)
    .map(r => ({ term: r.term, class: r.instance_of, broader: r.broader ?? null, definition: String(r.definition ?? "").slice(0, 300) }))
    .sort((a, b) => byLower(lower(a.class), lower(b.class)) || byLower(lower(a.broader ?? a.term), lower(b.broader ?? b.term))
      || (a.broader ? 1 : 0) - (b.broader ? 1 : 0) || byLower(lower(a.term), lower(b.term)));
  return systemPrompt(`${PROMPT}\n\n${SEVERAL}`, classes, rows.filter(r => r.kind === "relationship"), instances);
}

/** Each claimed part's row for fabrik_record_extractions, from claude's answer: its entities and relations, or the
 * reason its read failed. */
export function answerRows(parts, answer) {
  const given = new Map();
  for (const p of Array.isArray(answer?.parts) ? answer.parts : []) if (p && typeof p.part_id === "string" && !given.has(p.part_id)) given.set(p.part_id, p);
  return parts.map(p => {
    const got = given.get(p.part_id);
    if (!got) return { part_id: p.part_id, error: "No answer came back for this part" };
    const read = readResult({ entities: got.entities, relations: got.relations });
    return "error" in read ? { part_id: p.part_id, error: read.error } : { part_id: p.part_id, entities: read.entities, relations: read.relations };
  });
}

/**
 * Reads the job's file's waiting parts for connections with up to `calls` calls of claude side by side, each claiming
 * its own 10 parts, until none waits for the person, the time limit passes, or stop() names a reason. claude({ system,
 * user }) runs one call, as runClaude does. onMade(n) is told the parts saved so far, across the calls. Returns { saved,
 * failed, passed_over, calls, side_by_side, stopped, seconds }. Throws ConnectionsStopped, with each call's parts handed
 * back, when claude stops for a usage limit or fails, with made, the { saved, failed, passed_over } kept before it.
 */
export async function readConnections({ call, file, claude = runClaude, timeLimitMs, clock = Date.now, stop = () => null, onMade = () => {}, calls: sideBySide = DEFAULT_CALLS }) {
  const started = clock();
  const loops = Math.max(1, Math.min(MOST_CALLS, Math.floor(sideBySide) || 1));
  let saved = 0, failed = 0, passedOver = 0, made = 0, stopped = null, problem = null, system = null;
  // Set when one call fails: the others stop before their next claim.
  const halt = () => problem ?? stopped;
  const prompt = () => (system ??= connectionsPrompt(call));
  const handBack = parts => call("fabrik_record_extractions", { p_rows: parts.map(p => ({ part_id: p.part_id, release: true })) }).catch(() => {});

  async function loop() {
    for (;;) {
      if (halt()) return;
      // A call starts only with LEAST_CALL_MS of the run left, and may take no longer than what is left.
      if (timeLimitMs - (clock() - started) < LEAST_CALL_MS) { stopped ??= "time limit"; return; }
      const why = stop();
      if (why) { stopped ??= why; return; }
      const claim = await call("fabrik_claim_extraction", { p_file: file, p_limit: PARTS_PER_CALL });
      if (claim?.refused) throw new Error(claim.problem);
      const parts = claim?.claimed ?? [];
      if (!parts.length) return;
      if (halt()) { await handBack(parts); return; }
      let rules;
      try { rules = await prompt(); }
      catch (err) { await handBack(parts); throw err; }
      made++;
      const user = parts.map(p => partBlock(p.text, p.part_id)).join("\n\n");
      const timeoutMs = Math.min(CALL_LIMIT_MS, Math.max(1000, timeLimitMs - (clock() - started)));
      const answer = await claude({ system: rules, user, timeoutMs });
      if (!answer.ok) {
        await handBack(parts);
        // A call cut short by the run's time limit hands its parts back and ends the reading as the time limit does:
        // claude did not fail, so the next run reads them.
        if (answer.timedOut && timeoutMs < CALL_LIMIT_MS) { stopped ??= "time limit"; return; }
        throw new ConnectionsStopped(answer.limit ? `Claude's usage limit stopped the reading of connections: ${answer.reason}` : answer.reason);
      }
      const recorded = await call("fabrik_record_extractions", { p_rows: answerRows(parts, answer.answer) });
      if (recorded?.refused) throw new Error(recorded.problem);
      for (const r of recorded?.recorded ?? []) {
        if (r.outcome === "saved") saved++;
        else if (r.outcome === "failed") failed++;
        else passedOver++;
      }
      onMade(saved);
    }
  }

  const ended = await Promise.allSettled(Array.from({ length: loops }, () => loop().catch(err => { problem ??= err; throw err; })));
  const errors = ended.filter(e => e.status === "rejected").map(e => e.reason);
  if (errors.length) {
    const err = errors.find(e => e instanceof ConnectionsStopped) ?? errors[0];
    // The parts kept before the stop are saved, so the run counts them.
    if (err instanceof ConnectionsStopped) err.made = { saved, failed, passed_over: passedOver };
    throw err;
  }
  return { saved, failed, passed_over: passedOver, calls: made, side_by_side: loops, stopped: stopped ?? "nothing waits",
    seconds: Math.round((clock() - started) / 1000) };
}
