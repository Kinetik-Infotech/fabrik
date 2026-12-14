// fabrik work, the device worker: its lock file in the agent folder, its stop after 5 minutes, the work setting, the
// battery check, and the Stop hook that starts it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { embedHandler, extractHandler, LOCK_FILE, noteJobs, STOP_FILE, stopAsked, onBattery, readLock, releaseLock, RUN_LIMIT_MS, runLines, runWork, takeLock, watchOn, work, workOff } from "../cli/work.mjs";
import { run, shouldWork } from "../hooks/session-history.mjs";

const folder = () => realpathSync(mkdtempSync(join(tmpdir(), "fabrik-work-")));
const lockOf = dir => JSON.parse(readFileSync(join(dir, LOCK_FILE), "utf8"));

/** A stand-in for fabrik's job functions: hands out the jobs given, one per claim, and keeps each finish. */
function queue(jobs) {
  const waiting = [...jobs], finished = [], calls = [];
  const call = async (fn, args) => {
    calls.push(fn);
    if (fn === "fabrik_claim_job") return { job: waiting.shift() ?? null };
    if (fn === "fabrik_waiting_jobs") return { waiting: [{ lane: "device", kind: "embed", jobs: waiting.length + 1 }] };
    if (fn === "fabrik_finish_job") { finished.push(args); return { job: { job_id: args.p_job } }; }
    throw new Error(`unexpected ${fn}`);
  };
  return { call, finished, calls };
}
const job = n => ({ job_id: `job-${n}`, kind: "embed", payload: { file: `file-${n}` } });

/** A stand-in for fabrik's job and vector functions around one long file: each claim of parts gives two more, without
 * end, and a job handed back waits again at the front, as fabrik_release_job puts it. */
function longFile(jobs) {
  const waiting = [...jobs], finished = [], released = [], recorded = [];
  const call = async (fn, args) => {
    if (fn === "fabrik_claim_job") return { job: waiting.shift() ?? null };
    if (fn === "fabrik_waiting_jobs") return { waiting: [{ lane: "device", kind: "embed", jobs: waiting.length + 1 }] };
    if (fn === "fabrik_finish_job") { finished.push(args); return { job: { job_id: args.p_job } }; }
    if (fn === "fabrik_release_job") { released.push(args); waiting.unshift(jobs.find(j => j.job_id === args.p_job)); return { job: { job_id: args.p_job, state: "waiting" } }; }
    if (fn === "fabrik_claim_embedding") return { claimed: [1, 2].map(i => ({ kind: "chunk", id: `part-${recorded.length + i}`, body: "The rota changes each Monday." })) };
    if (fn === "fabrik_record_embedding") { recorded.push(args.p_id); return { recorded: true }; }
    if (fn === "fabrik_waiting_embedding") return { waiting: { chunks: 1, sentences: 0 } };
    // As PostgREST answers for a function the project does not have, such as fabrik_record_embeddings before fabrik's 0052.
    if (fn === "fabrik_record_embeddings") throw Object.assign(new Error(`Could not find the function fabrik.${fn}`), { code: "PGRST202", status: 404 });
    throw new Error(`unexpected ${fn}`);
  };
  return { call, finished, released, recorded };
}
const slowModel = async () => ({ runtime: "stand-in", embed: async () => { await new Promise(r => setTimeout(r, 20)); return Array.from({ length: 384 }, (_, i) => i === 0 ? 1 : 0); } });

test("one run holds the lock: a second run is refused while the first lives, and a lock left by a run that ended is taken over", () => {
  const dir = folder();
  assert.equal(takeLock(dir), true);
  assert.equal(lockOf(dir).pid, process.pid);
  assert.equal(takeLock(dir), false, "a second run took the lock a live run holds");
  noteJobs(dir, 3);
  assert.equal(readLock(dir).jobs, 3);
  releaseLock(dir);
  assert.equal(existsSync(join(dir, LOCK_FILE)), false);
  // A lock whose process has gone, and one older than a run can be, are taken over.
  writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: 2 ** 22 + 12345, started: Date.now(), jobs: 1 }));
  assert.equal(readLock(dir), null);
  assert.equal(takeLock(dir), true);
  releaseLock(dir);
  writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: process.pid, started: Date.now() - 11 * 60 * 1000, jobs: 1 }));
  assert.equal(takeLock(dir), true);
  // Another process's lock is never removed by this one.
  writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: 1, started: Date.now(), jobs: 1 }));
  releaseLock(dir);
  assert.equal(existsSync(join(dir, LOCK_FILE)), true);
});

test("a run stops after 5 minutes, once it has finished the job it holds", async () => {
  let now = 0;
  const { call, finished } = queue([1, 2, 3, 4, 5].map(job));
  // Each job takes 2 minutes: jobs 1, 2 and 3 start inside the 5 minutes, and job 3 ends past them.
  const handlers = { embed: async ({ timeLimitMs }) => { assert.ok(timeLimitMs > 0); now += 2 * 60 * 1000; return { made: 1 }; } };
  const result = await work({ call, handlers, clock: () => now, battery: () => false });
  assert.equal(RUN_LIMIT_MS, 5 * 60 * 1000);
  assert.deepEqual(finished.map(f => f.p_job), ["job-1", "job-2", "job-3"]);
  assert.deepEqual(finished[0], { p_job: "job-1", p_result: { made: 1 } });
  assert.equal(result.stopped, "time limit");
  assert.equal(result.done, 3);
});

test("a run that reaches its time limit partway through a file hands the job back, using no attempt, and the next run takes it up", async () => {
  const q = longFile([job(1)]);
  const handlers = { embed: embedHandler(slowModel) };
  const first = await work({ call: q.call, handlers, battery: () => false, timeLimitMs: 100 });
  assert.equal(first.stopped, "time limit");
  assert.deepEqual([first.done, first.failed, first.released], [0, 0, 1]);
  assert.deepEqual(q.finished, [], "the job was finished as failed, which uses an attempt");
  assert.equal(q.released.length, 1);
  assert.equal(q.released[0].p_job, "job-1");
  assert.equal(q.released[0].p_progress.embedded.chunk, q.recorded.length, "the progress handed back is not the vectors made");
  assert.ok(q.recorded.length > 0);
  const second = await work({ call: q.call, handlers, battery: () => false, timeLimitMs: 100 });
  assert.equal(q.released.length, 2, "the next run did not take up the job handed back");
  assert.equal(second.released, 1);
});

test("a run cut short in a long file says the vectors it made and that the next run carries on, not that nothing was done", async () => {
  const q = longFile([job(1)]);
  const dir = folder();
  const said = [];
  assert.equal(await runWork({ folder: dir, call: q.call, handlers: { embed: embedHandler(slowModel) }, env: {}, say: l => said.push(l), battery: () => false, timeLimitMs: 100 }), 0);
  const parts = q.recorded.length;
  assert.ok(parts > 0);
  assert.deepEqual(said, [`Made ${parts} parts' vectors in 0 s.`, "1 job isn't finished yet: the next run carries on where this one stopped.",
    "Stopped after 100 milliseconds, as each run does."]);
});

test("the run's lines count every kind it made, the jobs finished and left part done, and say when nothing waits", () => {
  const base = { done: 0, failed: 0, released: 0, problems: [], progress: [], skipped: [], seconds: 0, stopped: "nothing waits" };
  assert.deepEqual(runLines(base), ["Nothing waits for this computer."]);
  assert.deepEqual(runLines({ ...base, done: 4, released: 1, progress: [{}], seconds: 301, stopped: "time limit",
    made: { sentences: 26400, parts: 1, files_read: 2, connections: 40 } }), [
    "Made 26,400 sentences' vectors and 1 part's vector, and read 2 files' text and 40 parts for connections in 301 s.",
    "4 jobs finished. 1 job isn't finished yet: the next run carries on where this one stopped.",
    "Stopped after 5 minutes, as each run does."]);
  assert.deepEqual(runLines({ ...base, done: 1, failed: 1, problems: ["The file was not read on this computer."], made: { files_read: 1 } }), [
    "Read 1 file's text in 0 s.", "1 job finished. 1 job failed.", "Nothing more waits for this computer.", "A job failed: The file was not read on this computer."]);
});

test("a run of jobs that make no vectors, text or connections says the jobs it finished and its time, and a run of failures counts each", async () => {
  const queue = jobs => async (fn, args) => {
    if (fn === "fabrik_claim_job") return { job: jobs.shift() ?? null };
    if (fn === "fabrik_waiting_jobs") return { waiting: [] };
    return {};
  };
  const two = [{ job_id: "j1", kind: "profile", payload: {} }, { job_id: "j2", kind: "profile", payload: {} }];
  const profiled = await work({ call: queue(two), handlers: { profile: async () => ({ rows: 10, fields: 3 }) }, battery: () => false });
  assert.deepEqual(runLines({ ...profiled, seconds: 3 }), ["2 jobs finished in 3 s.", "Nothing more waits for this computer."]);
  const three = ["j1", "j2", "j3"].map(job_id => ({ job_id, kind: "embed", payload: { file: "f" } }));
  const failing = await work({ call: queue(three), handlers: { embed: async () => { throw new Error("The model did not load."); } }, battery: () => false });
  assert.deepEqual(runLines({ ...failing, seconds: 0 }), ["Made nothing in 0 s.", "3 jobs failed.", "Nothing more waits for this computer.",
    "A job failed: The model did not load."]);
});

test("a run that goes onto battery between claims of parts hands the job back at once", async () => {
  const q = longFile([job(1)]);
  let looks = 0;
  // Mains when the run starts and when it claims the job, battery from the second claim of parts on.
  const result = await work({ call: q.call, handlers: { embed: embedHandler(slowModel) }, battery: () => ++looks > 2, timeLimitMs: 60_000 });
  assert.equal(result.stopped, "battery");
  assert.deepEqual([result.done, result.failed, result.released], [0, 0, 1]);
  assert.deepEqual(q.finished, []);
  assert.equal(q.recorded.length, 2, "the run claimed more parts after going onto battery");
});

test("a job whose handler fails is finished with its reason, and the run goes on", async () => {
  const { call, finished } = queue([job(1), job(2)]);
  let n = 0;
  const handlers = { embed: async () => { if (++n === 1) throw new Error("The model would not load"); return {}; } };
  const result = await work({ call, handlers, battery: () => false });
  assert.deepEqual(finished, [{ p_job: "job-1", p_error: "The model would not load" }, { p_job: "job-2", p_result: {} }]);
  assert.deepEqual([result.done, result.failed, result.stopped], [1, 1, "nothing waits"]);
});

test("a run stops when the computer goes onto battery, and none starts on battery", async () => {
  const { call, finished } = queue([job(1), job(2)]);
  let checks = 0;
  const result = await work({ call, handlers: { embed: async () => ({}) }, battery: () => ++checks > 1 });
  assert.equal(result.stopped, "battery");
  assert.deepEqual(finished.map(f => f.p_job), ["job-1"]);
  const dir = folder();
  const idle = queue([job(1)]);
  assert.equal(await runWork({ folder: dir, call: idle.call, handlers: { embed: async () => ({}) }, env: {}, battery: () => true }), 0);
  assert.deepEqual(idle.calls, []);
});

test("with work off in the plugin's settings, nothing is claimed and no lock is taken", async () => {
  for (const value of ["off", "OFF", " off ", "no", "false"]) assert.equal(workOff({ CLAUDE_PLUGIN_OPTION_WORK: value }), true, value);
  for (const value of [undefined, "", "on", "${work}"]) assert.equal(workOff({ CLAUDE_PLUGIN_OPTION_WORK: value }), false, String(value));
  const dir = folder();
  const { call, calls } = queue([job(1)]);
  const said = [];
  assert.equal(await runWork({ folder: dir, call, handlers: { embed: async () => ({}) }, env: { CLAUDE_PLUGIN_OPTION_WORK: "off" }, say: l => said.push(l), battery: () => false }), 0);
  assert.deepEqual(calls, []);
  assert.equal(existsSync(join(dir, LOCK_FILE)), false);
  assert.deepEqual(said, ["The fabrik plugin's work setting is off."]);
});

test("watch is on only when the plugin's setting says on, and only then does a run keep the person's systems current before its jobs", async () => {
  for (const value of ["on", "ON", " On "]) assert.equal(watchOn({ CLAUDE_PLUGIN_OPTION_WATCH: value }), true, value);
  for (const value of [undefined, "", "off", "yes", "true", "1", "${watch}", "on please"]) assert.equal(watchOn({ CLAUDE_PLUGIN_OPTION_WATCH: value }), false, String(value));
  const dir = folder();
  const order = [];
  const keepCurrent = async () => { order.push("watch"); };
  const handlers = { embed: async () => { order.push("job"); return {}; } };
  assert.equal(await runWork({ folder: dir, call: queue([job(1)]).call, handlers, keepCurrent, env: {}, battery: () => false }), 0);
  assert.deepEqual(order, ["job"]);
  order.length = 0;
  assert.equal(await runWork({ folder: dir, call: queue([job(1)]).call, handlers, keepCurrent, env: { CLAUDE_PLUGIN_OPTION_WATCH: "on" }, battery: () => false }), 0);
  assert.deepEqual(order, ["watch", "job"]);
  // A failure there is said, and the jobs still run.
  order.length = 0;
  const said = [];
  const failing = async () => { throw new Error("no private scope"); };
  assert.equal(await runWork({ folder: dir, call: queue([job(1)]).call, handlers, keepCurrent: failing, env: { CLAUDE_PLUGIN_OPTION_WATCH: "on" }, say: l => said.push(l), battery: () => false }), 0);
  assert.deepEqual(order, ["job"]);
  assert.ok(said.includes("Keeping your systems current stopped: no private scope"), said.join("\n"));
  // With work off, watch does nothing either.
  order.length = 0;
  await runWork({ folder: dir, call: queue([]).call, handlers, keepCurrent, env: { CLAUDE_PLUGIN_OPTION_WATCH: "on", CLAUDE_PLUGIN_OPTION_WORK: "off" }, battery: () => false });
  assert.deepEqual(order, []);
});

test("while a run works, its lock names how many jobs it is helping with, and the lock goes when it ends", async () => {
  const dir = folder();
  const { call } = queue([job(1), job(2)]);
  const seen = [];
  const handlers = { embed: async () => { seen.push(lockOf(dir).jobs); return {}; } };
  assert.equal(await runWork({ folder: dir, call, handlers, env: {}, battery: () => false }), 0);
  assert.deepEqual(seen, [2, 1]);
  assert.equal(existsSync(join(dir, LOCK_FILE)), false);
  // A second run beside one that holds the lock claims nothing.
  takeLock(dir);
  const beside = queue([job(3)]);
  assert.equal(await runWork({ folder: dir, call: beside.call, handlers, env: {}, battery: () => false }), 0);
  assert.deepEqual(beside.calls, []);
});

test("the lock names the jobs waiting of each kind and those done so far, for the dashboard's pane", async () => {
  const dir = folder();
  const { call } = queue([job(1), job(2)]);
  const seen = [];
  const handlers = { embed: async () => { const l = lockOf(dir); seen.push([l.jobs, l.kinds, l.done]); return {}; } };
  assert.equal(await runWork({ folder: dir, call, handlers, env: {}, battery: () => false }), 0);
  assert.deepEqual(seen, [[2, { embed: 2 }, 0], [1, { embed: 1 }, 1]]);
});

test("the lock counts an embed job that fell back to the hosted lane, which a computer claims, and no other hosted job", async () => {
  const dir = folder();
  const waiting = [job(1), job(2), job(3)], seen = [];
  const call = async fn => {
    if (fn === "fabrik_claim_job") return { job: waiting.shift() ?? null };
    if (fn === "fabrik_waiting_jobs") return { waiting: [{ lane: "device", kind: "embed", jobs: 1 },
      { lane: "hosted", kind: "embed", jobs: waiting.length }, { lane: "hosted", kind: "triage", jobs: 4 }] };
    if (fn === "fabrik_finish_job") return { job: {} };
    throw new Error(`unexpected ${fn}`);
  };
  const handlers = { embed: async () => { const l = lockOf(dir); seen.push([l.jobs, l.kinds]); return {}; } };
  assert.equal(await runWork({ folder: dir, call, handlers, env: {}, battery: () => false }), 0);
  assert.deepEqual(seen, [[3, { embed: 3 }], [2, { embed: 2 }], [1, { embed: 1 }]]);
});

test("the lock names the job held, its file and the step it is on, and the jobs ended last, for the dashboard's pane", async () => {
  const dir = folder();
  const named = n => ({ ...job(n), payload: { ...job(n).payload, name: `files/notes/file ${n}.pdf` } });
  const { call } = queue([named(1), named(2)]);
  const seen = [];
  const handlers = { embed: async ({ job: j, step }) => {
    seen.push(lockOf(dir).current?.stage);
    step({ stage: "vectors", made: 0 });
    step({ stage: "vectors", made: 7 });
    const l = lockOf(dir);
    seen.push([l.current.name, l.current.stage]);
    if (j.job_id === "job-2") throw new Error("A part could not be read.");
    return {};
  } };
  assert.equal(await runWork({ folder: dir, call, handlers, env: {}, battery: () => false }), 0);
  assert.deepEqual(seen, ["start", ["files/notes/file 1.pdf", "vectors"], "start", ["files/notes/file 2.pdf", "vectors"]]);
  const ended = [];
  const watch = await work({ call: queue([named(3), named(4)]).call, battery: () => false,
    handlers: { embed: async ({ step }) => { step({ stage: "vectors", made: 5 }); return {}; } },
    note: (_, d) => ended.push(d) });
  assert.equal(watch.done, 2);
  const last = ended.at(-1);
  assert.equal(last.current, null);
  assert.deepEqual(last.recent.map(r => [r.name, r.ok, r.made]), [["files/notes/file 4.pdf", true, 5], ["files/notes/file 3.pdf", true, 5]]);
});

// The pane draws a job's steps in the order KIND_STEPS gives them. Each lock the run writes names a step no earlier
// than the one before. That holds for the job that loads the model and for the job after it.
test("each lock names a step no earlier than the last, so the pane's drawing never moves back", async () => {
  const { stepIndex } = await import("../hooks/folder.ts");
  const parts = { "file-1": 2, "file-2": 2 };
  const call = async (fn, args) => {
    if (fn === "fabrik_claim_embedding") {
      const n = parts[args.p_file] ?? 0;
      parts[args.p_file] = 0;
      return { claimed: Array.from({ length: n }, (_, i) => ({ kind: "chunk", id: `${args.p_file}-${i}`, body: "The rota changes each Monday." })) };
    }
    if (fn === "fabrik_record_embedding") return { recorded: true };
    if (fn === "fabrik_waiting_embedding") return { waiting: { chunks: 0, sentences: 0 } };
    // As PostgREST answers for a function the project does not have, such as fabrik_record_embeddings before fabrik's 0052.
    if (fn === "fabrik_record_embeddings") throw Object.assign(new Error(`Could not find the function fabrik.${fn}`), { code: "PGRST202", status: 404 });
    return q.call(fn, args);
  };
  const q = queue([job(1), job(2)]);
  const jobs = [];
  const result = await work({ call, battery: () => false, handlers: { embed: embedHandler(slowModel) },
    note: (_, d) => { if (d.current?.stage === "start") jobs.push([]); if (d.current) jobs.at(-1).push(d.current.stage); } });
  assert.equal(result.done, 2);
  assert.deepEqual(jobs, [["start", "model", "vectors"], ["start", "vectors"]]);
  for (const stages of jobs) {
    const at = stages.map(stage => stepIndex("embed", stage));
    assert.deepEqual(at, [...at].sort((x, y) => x - y), `the drawing moved back: ${stages.join(", ")}`);
  }
});

test("the dashboard's Stop button ends the run: the job it holds is handed back, and the next run starts afresh", async () => {
  const dir = folder();
  const q = longFile([job(1)]);
  let looks = 0;
  const stop = () => { if (++looks > 2) writeFileSync(join(dir, STOP_FILE), ""); return stopAsked(dir); };
  const result = await work({ call: q.call, handlers: { embed: embedHandler(slowModel) }, battery: () => false, stop, timeLimitMs: 60_000 });
  assert.equal(result.stopped, "asked");
  assert.deepEqual([result.done, result.failed, result.released], [0, 0, 1]);
  assert.deepEqual(q.finished, []);
  // A stop asked of an ended run is cleared when the next run takes the lock, and nothing is claimed while one is asked.
  assert.equal(stopAsked(dir), true);
  assert.equal(takeLock(dir), true);
  assert.equal(stopAsked(dir), false);
  writeFileSync(join(dir, STOP_FILE), "");
  const none = await work({ call: queue([job(2)]).call, handlers: { embed: async () => ({}) }, battery: () => false, stop: () => stopAsked(dir) });
  assert.equal(none.stopped, "asked");
  releaseLock(dir);
  assert.equal(stopAsked(dir), false);
});

test("the battery is read from pmset on macOS, /sys on Linux and Win32_Battery on Windows; a computer that says nothing counts as on mains", () => {
  const pmset = stdout => () => ({ status: 0, stdout });
  assert.equal(onBattery({ platform: "darwin", run: pmset("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging;\n") }), true);
  assert.equal(onBattery({ platform: "darwin", run: pmset("Now drawing from 'AC Power'\n") }), false);
  assert.equal(onBattery({ platform: "darwin", run: () => ({ status: 1, stdout: "" }) }), null);
  const sys = folder();
  const supply = (name, fields) => { mkdirSync(join(sys, name)); for (const [k, v] of Object.entries(fields)) writeFileSync(join(sys, name, k), `${v}\n`); };
  assert.equal(onBattery({ platform: "linux", sys }), null);
  supply("BAT0", { type: "Battery", status: "Discharging" });
  supply("AC", { type: "Mains", online: "0" });
  assert.equal(onBattery({ platform: "linux", sys }), true);
  writeFileSync(join(sys, "AC", "online"), "1\n");
  assert.equal(onBattery({ platform: "linux", sys }), false);
  const cim = stdout => () => ({ status: 0, stdout });
  assert.equal(onBattery({ platform: "win32", run: cim("1\r\n") }), true);
  assert.equal(onBattery({ platform: "win32", run: cim("2\r\n") }), false);
  assert.equal(onBattery({ platform: "win32", run: cim("\r\n") }), null);
  assert.equal(onBattery({ platform: "freebsd" }), null);
});

test("the Stop hook starts fabrik work in the agent folder, unless a run holds the lock or work is off; a session start never does", () => {
  const root = folder();
  const agent = join(root, "agent"), project = join(root, "project");
  mkdirSync(agent); mkdirSync(project);
  const transcript = join(project, "f3f32ac1-9ea0-4a5e-b4f5-abff4a7998f1.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId: "f3f32ac1", message: { role: "user", content: "hello" } })}\n`);
  const options = { CLAUDE_PLUGIN_OPTION_AGENT_FOLDER: agent };
  const started = [];
  const stop = (opts = options, event = "Stop") => run({ hook_event_name: event, cwd: agent, transcript_path: transcript }, opts, () => {}, at => started.push(at.folder));
  stop();
  assert.deepEqual(started, [agent]);
  stop(options, "SessionStart");
  assert.equal(started.length, 1);
  takeLock(agent);
  assert.equal(shouldWork(agent, options), false);
  stop();
  assert.equal(started.length, 1);
  releaseLock(agent);
  stop({ ...options, CLAUDE_PLUGIN_OPTION_WORK: "off" });
  assert.equal(started.length, 1);
});

test("the Stop hook, run as Claude Code runs it, returns while the run it started goes on, and with the lock held starts none", () => {
  const hook = fileURLToPath(new URL("../hooks/session-history.mjs", import.meta.url));
  const root = folder();
  const agent = join(root, "agent"), project = join(root, "project");
  mkdirSync(agent); mkdirSync(project);
  const transcript = join(project, "f3f32ac1-9ea0-4a5e-b4f5-abff4a7998f1.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId: "f3f32ac1", message: { role: "user", content: "hello" } })}\n`);
  const input = JSON.stringify({ hook_event_name: "Stop", cwd: agent, transcript_path: transcript });
  // The run started here has no sign-in in this home, so it ends at once; HOME keeps it from the person's own.
  const env = { ...process.env, HOME: root, CLAUDE_PLUGIN_OPTION_AGENT_FOLDER: agent, CLAUDE_PLUGIN_OPTION_WORK: "" };
  const time = () => { const t = process.hrtime.bigint(); const out = spawnSync(process.execPath, [hook], { input, env }); assert.equal(out.status, 0, String(out.stderr)); return Number(process.hrtime.bigint() - t) / 1e6; };
  const starting = time();
  writeFileSync(join(agent, LOCK_FILE), JSON.stringify({ pid: process.pid, started: Date.now(), jobs: 1 }));
  const held = time();
  console.log(`# the Stop hook took ${Math.round(starting)} ms starting fabrik work, and ${Math.round(held)} ms with the lock held`);
  assert.ok(starting < 2000 && held < 2000);
});

/** A stand-in for fabrik's job and text functions around one file waiting for its text: the claim gives it once, as
 * fabrik_claim_text gives a file its claimant may read, and each record is kept. */
function waitingText(jobs) {
  const waiting = [...jobs], finished = [], claims = [], recorded = [];
  let given = false;
  const call = async (fn, args) => {
    if (fn === "fabrik_claim_job") { claims.push(args); return { job: waiting.shift() ?? null }; }
    if (fn === "fabrik_waiting_jobs") return { waiting: [{ lane: "device", kind: "extract", jobs: waiting.length + 1 }] };
    if (fn === "fabrik_finish_job") { finished.push(args); return { job: { job_id: args.p_job } }; }
    if (fn === "fabrik_claim_text") {
      if (args.p_limit === 0 || given) return { claimed: [], waiting: { files: 0, at_least: false } };
      given = true;
      return { claimed: [{ version_id: "version-1", file: args.p_file, bucket: "general", name: "notes/viewings.md", size: 60, mimetype: "text/markdown" }] };
    }
    if (fn === "fabrik_record_text") { recorded.push(args); return { version_id: args.p_version_id, chunks: args.p_chunks?.length ?? 0, state: args.p_outcome }; }
    throw new Error(`unexpected ${fn}`);
  };
  return { call, finished, claims, recorded };
}

test("the extract handler reads the job's file on this computer with file search's own reader, and records its text", async () => {
  const text = "# Viewings\n\nA viewing is confirmed by email a day before.\n";
  const q = waitingText([{ job_id: "job-1", kind: "extract", payload: { file: "file-1" } }]);
  const downloads = [];
  const storage = { download: async (bucket, path) => { downloads.push(`${bucket}/${path}`); return new TextEncoder().encode(text); } };
  const result = await work({ call: q.call, handlers: { extract: extractHandler({ storage }) }, battery: () => false });
  assert.equal(result.done, 1);
  assert.deepEqual(downloads, ["general/notes/viewings.md"]);
  const { readForSearch, CHUNKER } = await import("../cli/lib/reader.mjs");
  const expected = await readForSearch(new TextEncoder().encode(text), "text/markdown", "notes/viewings.md");
  assert.deepEqual(q.recorded, [{ p_version_id: "version-1", p_outcome: "extracted", p_chunks: expected.chunks, p_sections: expected.sections, p_chunker: CHUNKER }]);
  assert.equal(q.finished[0].p_result.read, 1);
});

test("the extract handler records a file it could not download as failed, with the reason, and fails the job to be tried again", async () => {
  const q = waitingText([{ job_id: "job-1", kind: "extract", payload: { file: "file-1" } }]);
  const storage = { download: async () => { throw new Error("Storage answered 404"); } };
  const result = await work({ call: q.call, handlers: { extract: extractHandler({ storage }) }, battery: () => false });
  assert.equal(result.failed, 1);
  assert.equal(q.recorded[0].p_outcome, "failed");
  assert.match(q.recorded[0].p_error, /not read on this computer: Storage answered 404/);
  assert.match(q.finished[0].p_error, /Storage answered 404/);
});
