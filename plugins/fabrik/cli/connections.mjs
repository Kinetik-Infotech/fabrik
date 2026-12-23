import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL, PARTS_SCHEMA, partBlock, readResult, systemPrompt } from "./lib/graph-read.mjs";
import { PROMPT } from "./lib/graph-prompt.mjs";

export const PARTS_PER_CALL = 10;
export const CALL_LIMIT_MS = 4 * 60 * 1000;
export const LEAST_CALL_MS = 30 * 1000;
export const DEFAULT_CALLS = 3;
export const MOST_CALLS = 5;

export const SEVERAL = `This call holds several parts, each in its own <part id="..."> block of the user message. Read each part on its own, as if it were the only one, and give one item in parts for each, its part_id the block's id, in the order the blocks come.`;

const message = err => err instanceof Error ? err.message : String(err);

export function connectionCalls(env = process.env) {
  const value = String(env.CLAUDE_PLUGIN_OPTION_CONNECTIONS ?? "").trim();
  if (/^(off|no|false)$/i.test(value)) return 0;
  const n = /^\d+$/.test(value) ? Number(value) : NaN;
  return n >= 1 && n <= MOST_CALLS ? n : DEFAULT_CALLS;
}

export const connectionsOff = (env = process.env) => connectionCalls(env) === 0;

export class ConnectionsStopped extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

export const NOT_PASSED = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

export function signInEnv(env = process.env) {
  const out = { ...env };
  for (const name of NOT_PASSED) delete out[name];
  return out;
}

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

export function claudeArgs(system) {
  return ["--print", "--output-format", "json", "--json-schema", JSON.stringify(PARTS_SCHEMA), "--system-prompt", system,
    "--tools", "", "--model", MODEL, "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"];
}

const limited = (json, text) => json?.api_error_status === 429 || /usage limit|rate limit|limit reached|limit will reset|out of extra usage/i.test(`${json?.result ?? ""} ${text}`);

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

export async function readConnections({ call, file, claude = runClaude, timeLimitMs, clock = Date.now, stop = () => null, onMade = () => {}, calls: sideBySide = DEFAULT_CALLS }) {
  const started = clock();
  const loops = Math.max(1, Math.min(MOST_CALLS, Math.floor(sideBySide) || 1));
  let saved = 0, failed = 0, passedOver = 0, made = 0, stopped = null, problem = null, system = null;
  const halt = () => problem ?? stopped;
  const prompt = () => (system ??= connectionsPrompt(call));
  const handBack = parts => call("fabrik_record_extractions", { p_rows: parts.map(p => ({ part_id: p.part_id, release: true })) }).catch(() => {});

  async function loop() {
    for (;;) {
      if (halt()) return;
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
    if (err instanceof ConnectionsStopped) err.made = { saved, failed, passed_over: passedOver };
    throw err;
  }
  return { saved, failed, passed_over: passedOver, calls: made, side_by_side: loops, stopped: stopped ?? "nothing waits",
    seconds: Math.round((clock() - started) / 1000) };
}
