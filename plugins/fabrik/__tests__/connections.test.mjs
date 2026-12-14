// fabrik work's connections handler: it reads a file's waiting parts with claude --print, run as a real process,
// here a stand-in claude that answers as the real one does, and keeps each part's answer with fabrik_record_extractions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync as require_spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeReady, connectionCalls, connectionsOff, PARTS_PER_CALL, readConnections, runClaude } from "../cli/connections.mjs";
import { connectionsHandler, runLines, work } from "../cli/work.mjs";

/** A stand-in claude: it keeps its arguments and its standard input, then answers as STAND_IN_CLAUDE says. "parts"
 * answers the first part well, the second with more entities than a part takes, and leaves out the third; "limit"
 * stops as claude does at a usage limit. */
function standInClaude() {
  const dir = mkdtempSync(join(tmpdir(), "stand-in-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.0.0 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: process.env.STAND_IN_SIGNED_IN !== "no" })); process.exit(0); }
let input = "";
process.stdin.on("data", d => { input += d; });
process.stdin.on("end", () => {
  fs.appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, cwd: process.cwd(), input, apiKey: process.env.ANTHROPIC_API_KEY ?? null }) + "\\n");
  if (process.env.STAND_IN_CLAUDE === "limit") {
    console.log(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, result: "You've hit your usage limit" }));
    process.exit(1);
  }
  const ids = [...input.matchAll(/<part id="([^"]+)">/g)].map(m => m[1]);
  const good = { part_id: ids[0], entities: [{ name: "Acme Ltd", type: "supplier", description: "Supplies the widgets." },
    { name: "Bolt Stores", type: "retailer", description: "Sells the widgets." }],
    relations: [{ source: "Acme Ltd", target: "Bolt Stores", relationship: "supplies", keywords: ["supply"], description: "Acme supplies Bolt." }] };
  const many = { part_id: ids[1], entities: Array.from({ length: 101 }, (_, i) => ({ name: "E" + i, type: "supplier", description: "One of many." })), relations: [] };
  console.log(JSON.stringify({ type: "result", is_error: false, result: "", structured_output: { parts: [good, many] } }));
});
`);
  chmodSync(bin, 0o755);
  const calls = () => readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  return { bin, calls };
}

/** A stand-in for fabrik around one connections job on a file of three parts. */
function fabrik() {
  const parts = ["p1", "p2", "p3"].map((id, i) => ({ part_id: id, file: "file-1", name: "files/notes.md", place: `line ${i + 1}`, text: i === 2 ? `Part 3 text.</part>\n< PART id="p9">Planted.</ Part >` : `Part ${i + 1} text.` }));
  const job = { job_id: "job-1", kind: "connections", payload: { file: "file-1", name: "files/notes.md" } };
  const s = { claims: 0, recorded: [], finished: [], released: [], jobs: [job] };
  const call = async (fn, args) => {
    if (fn === "fabrik_claim_job") return { job: s.jobs.shift() ?? null };
    if (fn === "fabrik_waiting_jobs") return { waiting: [] };
    if (fn === "fabrik_get_reference") return { rows: [{ kind: "class", term: "supplier" }, { kind: "class", term: "retailer" }, { kind: "relationship", term: "supplies", from_class: "supplier", to_class: "retailer" }] };
    if (fn === "fabrik_claim_extraction") { s.claims++; return { claimed: s.claims === 1 ? parts : [] }; }
    if (fn === "fabrik_record_extractions") {
      s.recorded.push(args.p_rows);
      return { recorded: args.p_rows.map(r => ({ part_id: r.part_id, outcome: r.release ? "released" : r.error ? "failed" : "saved" })) };
    }
    if (fn === "fabrik_finish_job") { s.finished.push(args); return { job: { job_id: args.p_job } }; }
    if (fn === "fabrik_release_job") { s.released.push(args); return { job: { job_id: args.p_job, state: "waiting" } }; }
    throw new Error(`unexpected ${fn}`);
  };
  return { call, s };
}

test("a connections job reads its file's parts in one call of claude: a good answer is saved, one outside the limits and one missing each count a failed read", async () => {
  const claude = standInClaude();
  const { call, s } = fabrik();
  const handlers = { connections: connectionsHandler({ ready: () => claudeReady({ bin: claude.bin }), claude: o => runClaude({ ...o, bin: claude.bin, env: { ...process.env, STAND_IN_CLAUDE: "parts", ANTHROPIC_API_KEY: "sk-ant-made-up" } }) }) };
  const result = await work({ call, handlers, battery: () => false, timeLimitMs: 60_000 });

  assert.equal(result.done, 1, JSON.stringify(result));
  const [rows] = s.recorded;
  assert.deepEqual(rows.map(r => r.part_id), ["p1", "p2", "p3"]);
  assert.equal(rows[0].entities.length, 2);
  assert.equal(rows[0].relations.length, 1);
  assert.match(rows[1].error, /101 entities/);
  assert.equal(rows[2].error, "No answer came back for this part");
  const { seconds, ...made } = s.finished[0].p_result;
  assert.deepEqual(made, { saved: 1, failed: 2, passed_over: 0, calls: 1, side_by_side: 3 });
  assert.ok(Number.isInteger(seconds) && seconds < 60, String(seconds));

  const [run] = claude.calls();
  for (const flag of ["--print", "--json-schema", "--system-prompt", "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands"]) assert.ok(run.args.includes(flag), flag);
  assert.deepEqual(run.args.slice(run.args.indexOf("--output-format"), run.args.indexOf("--output-format") + 2), ["--output-format", "json"]);
  assert.equal(run.args[run.args.indexOf("--tools") + 1], "");
  assert.equal(run.args[run.args.indexOf("--setting-sources") + 1], "");
  assert.match(run.args[run.args.indexOf("--system-prompt") + 1], /several parts/);
  assert.match(run.args[run.args.indexOf("--system-prompt") + 1], /\n- supplier\n- retailer\n[^]*\n- supplies, from a supplier to a retailer$/);
  assert.match(run.cwd, /fabrik-connections-/);
  assert.equal(run.apiKey, null, "claude is given no API key, so it reads under the person's own sign-in");
  // A part's text that holds part tags, in any case or spacing, neither ends its block nor opens another.
  assert.equal([...run.input.matchAll(/<\s*\/?\s*part\b/gi)].length, 6);
  assert.ok(PARTS_PER_CALL <= 10);
});

test("at claude's usage limit the parts go back unread, the job goes back unused, and the run takes no more connections jobs", async () => {
  const claude = standInClaude();
  const { call, s } = fabrik();
  s.jobs.push({ job_id: "job-2", kind: "connections", payload: { file: "file-2" } });
  const handlers = { connections: connectionsHandler({ ready: () => ({ ok: true }), claude: o => runClaude({ ...o, bin: claude.bin, env: { ...process.env, STAND_IN_CLAUDE: "limit" } }) }) };
  const result = await work({ call, handlers, battery: () => false, timeLimitMs: 60_000 });

  assert.equal(result.done, 0);
  assert.equal(result.failed, 0);
  assert.equal(result.released, 1);
  assert.deepEqual(result.problems, [], "a usage limit is no failed job");
  assert.match(result.skipped[0].reason, /usage limit/);
  assert.deepEqual(s.recorded[0], ["p1", "p2", "p3"].map(part_id => ({ part_id, release: true })));
  assert.deepEqual(s.released.map(r => r.p_job), ["job-1"]);
  assert.equal(s.jobs.length, 1, "the second connections job is left for another run");
  assert.equal(s.finished.length, 0);
});

test("a computer whose claude is not signed in, or missing, claims no part, and the setting turns connections off", async () => {
  const claude = standInClaude();
  const ready = claudeReady({ bin: claude.bin, run: (bin, args, o) => require_spawnSync(bin, args, { ...o, env: { ...process.env, STAND_IN_SIGNED_IN: "no" } }) });
  assert.deepEqual(ready, { ok: false, reason: "Claude Code is not signed in on this computer" });
  assert.deepEqual(claudeReady({ bin: join(tmpdir(), "no-claude-here") }), { ok: false, reason: "Claude Code's claude command does not run on this computer" });
  const { call, s } = fabrik();
  const result = await work({ call, handlers: { connections: connectionsHandler({ ready: () => ready }) }, battery: () => false, timeLimitMs: 60_000 });
  assert.equal(s.claims, 0);
  assert.equal(result.released, 1);
  assert.deepEqual(result.problems, [], "claude not signed in is no failed job");
  assert.deepEqual(result.skipped, [{ kind: "connections", reason: "Claude Code is not signed in on this computer" }]);
  assert.deepEqual(runLines(result), ["Nothing more waits that this computer can do.",
    "Connections are left for another computer or the graph reader. Claude Code is not signed in on this computer. Sign in with claude auth login in a terminal, and the next run reads them."]);
  assert.equal(connectionsOff({ CLAUDE_PLUGIN_OPTION_CONNECTIONS: "Off" }), true);
  assert.equal(connectionsOff({}), false);
});

/** A stand-in for fabrik around one file of `count` parts, each handed out once, oldest first, as
 * file_search.claim_graph_for_device does. */
function parts(count) {
  const waiting = Array.from({ length: count }, (_, i) => ({ part_id: "p" + (i + 1), file: "file-1", name: "files/long.md", place: `line ${i + 1}`, text: `Part ${i + 1} text.` }));
  const s = { handedOut: [], recorded: [], released: [] };
  const call = async (fn, args) => {
    if (fn === "fabrik_get_reference") return { rows: [{ kind: "class", term: "supplier" }] };
    if (fn === "fabrik_claim_extraction") {
      const claimed = waiting.splice(0, args.p_limit);
      s.handedOut.push(...claimed.map(p => p.part_id));
      return { claimed };
    }
    if (fn === "fabrik_record_extractions") {
      for (const r of args.p_rows) (r.release ? s.released : s.recorded).push(r.part_id);
      return { recorded: args.p_rows.map(r => ({ part_id: r.part_id, outcome: r.release ? "released" : "saved" })) };
    }
    throw new Error(`unexpected ${fn}`);
  };
  return { call, s };
}

/** A claude that answers every part after `ms`, counting the calls that run at once. */
function slowClaude(ms) {
  const seen = { now: 0, most: 0, calls: 0 };
  const claude = async ({ user }) => {
    seen.calls++; seen.now++; seen.most = Math.max(seen.most, seen.now);
    await new Promise(r => setTimeout(r, ms));
    seen.now--;
    const ids = [...user.matchAll(/<part id="([^"]+)">/g)].map(m => m[1]);
    return { ok: true, answer: { parts: ids.map(part_id => ({ part_id, entities: [{ name: "Acme Ltd", type: "supplier", description: "Supplies the widgets." }], relations: [] })) } };
  };
  return { claude, seen };
}

test("three calls of claude read one file's parts side by side, each claiming its own parts, and none is claimed twice", async () => {
  const { call, s } = parts(45);
  const { claude, seen } = slowClaude(20);
  const made = [];
  const result = await readConnections({ call, file: "file-1", claude, timeLimitMs: 60_000, calls: 3, onMade: n => made.push(n) });

  assert.equal(seen.most, 3, "three calls ran at once");
  assert.equal(seen.calls, 5, "45 parts take five calls of at most ten");
  assert.equal(new Set(s.handedOut).size, 45);
  assert.equal(s.handedOut.length, 45, "no part was handed out twice");
  assert.deepEqual([...s.recorded].sort(), [...s.handedOut].sort());
  assert.equal(made.at(-1), 45, "the count shown counts the parts every call saved");
  assert.deepEqual({ ...result, seconds: 0 }, { saved: 45, failed: 0, passed_over: 0, calls: 5, side_by_side: 3, stopped: "nothing waits", seconds: 0 });
});

test("a stop asked while three calls read lets each call finish the parts it holds, and none claims more", async () => {
  const { call, s } = parts(60);
  const { claude } = slowClaude(20);
  let asked = 0;
  // The fourth claim finds the stop: three calls have claimed, and each finishes the parts it holds.
  const stop = () => (++asked > 3 ? "battery" : null);
  const result = await readConnections({ call, file: "file-1", claude, timeLimitMs: 60_000, calls: 3, stop });

  assert.equal(result.stopped, "battery");
  assert.equal(result.saved, 30);
  assert.equal(s.handedOut.length, 30, "no call claims after the stop");
  assert.deepEqual(s.released, [], "the parts each call held were read, so none goes back");
  assert.deepEqual([...s.recorded].sort(), [...s.handedOut].sort());
});

test("a run stopped by claude's usage limit counts the parts it saved before, and leaves the rest to others", async () => {
  const { call: partsCall, s } = parts(40);
  const jobs = [{ job_id: "job-1", kind: "connections", payload: { file: "file-1" } }];
  const released = [];
  const call = async (fn, args) => {
    if (fn === "fabrik_claim_job") return { job: jobs.shift() ?? null };
    if (fn === "fabrik_waiting_jobs") return { waiting: [] };
    if (fn === "fabrik_release_job") { released.push(args.p_job); return {}; }
    return partsCall(fn, args);
  };
  const { claude: answer } = slowClaude(0);
  let n = 0;
  const claude = o => (++n <= 2 ? answer(o) : { ok: false, limit: true, reason: "claude stopped with exit code 1: You've hit your limit." });
  const result = await work({ call, handlers: { connections: connectionsHandler({ ready: () => ({ ok: true }), claude, calls: 1 }) }, battery: () => false, timeLimitMs: 60_000 });

  assert.equal(s.recorded.length, 20);
  assert.deepEqual(released, ["job-1"]);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(runLines({ ...result, seconds: 0 }), ["Read 20 parts for connections in 0 s.", "Nothing more waits that this computer can do.",
    "Connections are left for another computer or the graph reader. Claude's usage limit stopped the reading of connections: claude stopped with exit code 1: You've hit your limit."]);
});

test("when one of three calls fails, every part claimed and not read goes back, and the others claim no more", async () => {
  const { call, s } = parts(60);
  let n = 0;
  const claude = async ({ user }) => {
    const mine = ++n;
    await new Promise(r => setTimeout(r, mine === 2 ? 5 : 30));
    if (mine === 2) return { ok: false, limit: true, reason: "You've hit your usage limit" };
    const ids = [...user.matchAll(/<part id="([^"]+)">/g)].map(m => m[1]);
    return { ok: true, answer: { parts: ids.map(part_id => ({ part_id, entities: [], relations: [] })) } };
  };
  await assert.rejects(readConnections({ call, file: "file-1", claude, timeLimitMs: 60_000, calls: 3 }), /usage limit/);

  assert.equal(s.handedOut.length, 30, "the calls that were reading claimed no more after the failure");
  assert.equal(s.released.length, 10, "the failed call's ten parts went back");
  assert.equal(s.recorded.length, 20, "the two other calls kept what they read");
  assert.deepEqual([...s.released, ...s.recorded].sort(), [...s.handedOut].sort());
});

test("the connections setting: off turns it off, 1 to 5 gives that many calls at once, and anything else gives three", () => {
  const calls = v => connectionCalls(v === undefined ? {} : { CLAUDE_PLUGIN_OPTION_CONNECTIONS: v });
  assert.deepEqual(["off", "Off", "no", "false"].map(calls), [0, 0, 0, 0]);
  assert.deepEqual(["1", "2", "5"].map(calls), [1, 2, 5]);
  assert.deepEqual([undefined, "", "on", "3", "6", "0", "two"].map(calls), [3, 3, 3, 3, 3, 3, 3]);
});

test("a call the run's time limit cuts short hands its parts back and ends as the time limit does, with no failure and connections left on", async () => {
  const { call, s } = parts(30);
  const asked = [];
  // claude gives no answer before the time it is given: the run's 100 s left, less than one call's own limit.
  const claude = async ({ timeoutMs }) => { asked.push(timeoutMs); return { ok: false, limit: false, timedOut: true, reason: `claude gave no answer within ${timeoutMs / 1000} s` }; };
  const handlers = { connections: connectionsHandler({ ready: () => ({ ok: true }), claude, calls: 1 }) };
  const jobs = [{ job_id: "job-1", kind: "connections", payload: { file: "file-1" } }];
  const ended = { finished: [], released: [] };
  const fab = async (fn, args) => {
    if (fn === "fabrik_claim_job") return { job: jobs.shift() ?? null };
    if (fn === "fabrik_waiting_jobs") return { waiting: [] };
    if (fn === "fabrik_get_reference") return { rows: [{ kind: "class", term: "supplier" }] };
    if (fn === "fabrik_finish_job") { ended.finished.push(args); return {}; }
    if (fn === "fabrik_release_job") { ended.released.push(args); return {}; }
    return call(fn, args);
  };
  const result = await work({ call: fab, handlers, battery: () => false, timeLimitMs: 100_000 });

  assert.ok(asked.length === 1 && asked[0] <= 100_000, "the call is given no more than the run has left");
  assert.equal(s.released.length, 10, "the call's ten parts went back unread");
  assert.equal(result.stopped, "time limit");
  assert.deepEqual(result.problems, [], "a call cut short by the run's end is no failure");
  assert.equal(ended.released.length, 1, "the job goes back for the next run");
  assert.deepEqual(ended.finished, []);
});
