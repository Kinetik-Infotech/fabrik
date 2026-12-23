import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { embedWaiting } from "./embed.mjs";
import { extractWaiting } from "./extract.mjs";
import { claudeReady, ConnectionsStopped, DEFAULT_CALLS, readConnections, runClaude } from "./connections.mjs";
import { openDatabase, sqlFile } from "./lib/duckdb.mjs";
import { loadNormalisers } from "./lib/normalise.mjs";
import { openCopies, sourceScope } from "./query.mjs";

export const WORK_USAGE = `Usage: node fabrik.mjs work [--project <ref> --email <email>]

work runs fabrik's device jobs on this computer, signed in as you, one at a time, such as reading your files' text,
making file search's vectors, and reading your files' parts for connections with Claude Code under your own Claude
sign-in, up to 3 calls side by side, or as many as the fabrik plugin's connections setting says, 1 to 5. It takes jobs
only in the scopes where you may open files and add or change them.
It stops when nothing waits, after 5 minutes, or when the computer goes onto battery. fabrik starts it after each of
your turns, unless the fabrik plugin's work setting is off.`;

export const LOCK_FILE = ".fabrik-work.json";
export const STOP_FILE = ".fabrik-work.stop";
export const RUN_LIMIT_MS = 5 * 60 * 1000;
export const STALE_MS = RUN_LIMIT_MS + 5 * 60 * 1000;

const message = err => err instanceof Error ? err.message : String(err);

export const workOff = (env = process.env) => /^(off|no|false)$/i.test(String(env.CLAUDE_PLUGIN_OPTION_WORK ?? "").trim());

export const watchOn = (env = process.env) => /^on$/i.test(String(env.CLAUDE_PLUGIN_OPTION_WATCH ?? "").trim());

const alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === "EPERM"; }
};

export function readLock(folder, now = Date.now()) {
  let lock;
  try { lock = JSON.parse(readFileSync(join(folder, LOCK_FILE), "utf8")); } catch { return null; }
  if (!lock || typeof lock.started !== "number" || now - lock.started > STALE_MS || !alive(lock.pid)) return null;
  return lock;
}

export function localTime(ms) {
  const d = new Date(ms), h = d.getHours();
  return `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

export function takeLock(folder, { pid = process.pid, now = Date.now() } = {}) {
  const file = join(folder, LOCK_FILE);
  for (let tries = 0; tries < 2; tries++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid, started: now, started_at: localTime(now), jobs: 0, kinds: {}, done: 0, failed: 0 }));
      closeSync(fd);
      rmSync(join(folder, STOP_FILE), { force: true });
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      if (readLock(folder, now)) return false;
      rmSync(file, { force: true });
    }
  }
  return false;
}

export function noteJobs(folder, jobs, { pid = process.pid, detail = {} } = {}) {
  const file = join(folder, LOCK_FILE);
  let lock;
  try { lock = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
  if (lock?.pid !== pid) return;
  const next = `${file}.${pid}`;
  writeFileSync(next, JSON.stringify({ ...lock, ...detail, jobs }));
  renameSync(next, file);
}

export function releaseLock(folder, { pid = process.pid } = {}) {
  const file = join(folder, LOCK_FILE);
  try { if (JSON.parse(readFileSync(file, "utf8"))?.pid !== pid) return; } catch { return; }
  rmSync(file, { force: true });
  rmSync(join(folder, STOP_FILE), { force: true });
}

export function stopAsked(folder) {
  return existsSync(join(folder, STOP_FILE));
}

export function onBattery({ platform = process.platform, run = spawnSync, sys = "/sys/class/power_supply" } = {}) {
  try {
    if (platform === "darwin") {
      const out = run("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 3000 });
      if (out.status !== 0) return null;
      if (/'Battery Power'/.test(out.stdout)) return true;
      if (/'AC Power'/.test(out.stdout)) return false;
      return null;
    }
    if (platform === "linux") {
      const read = (name, field) => { try { return readFileSync(join(sys, name, field), "utf8").trim(); } catch { return ""; } };
      let mains = false, discharging = false, seen = false;
      for (const name of readdirSync(sys)) {
        const type = read(name, "type");
        if (type === "Mains" || type === "USB") { seen = true; if (read(name, "online") === "1") mains = true; }
        if (type === "Battery") { seen = true; if (read(name, "status") === "Discharging") discharging = true; }
      }
      if (!seen) return null;
      return mains ? false : discharging;
    }
    if (platform === "win32") {
      const out = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "(Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1).BatteryStatus"], { encoding: "utf8", timeout: 10000, windowsHide: true });
      const status = Number.parseInt(String(out.stdout ?? "").trim(), 10);
      if (out.status !== 0 || !Number.isFinite(status)) return null;
      return status === 1;
    }
  } catch { return null; }
  return null;
}

export class Unfinished extends Error {
  constructor(reason, progress = {}) {
    super(`The run stopped before the job was done: ${reason}.`);
    this.reason = reason;
    this.progress = progress;
  }
}

export function extractHandler({ storage, reader = null }) {
  return async ({ job, call, timeLimitMs, battery = () => null, step = () => {} }) => {
    const file = job.payload?.file;
    if (!file) throw new Error("The job names no file.");
    const result = await extractWaiting({ call, download: (bucket, path) => storage.download(bucket, path), reader, file, limit: 1,
      timeLimitMs, stop: () => battery() === true ? "battery" : null, onStage: step });
    const made = { read: result.read, failed: result.failed, passed_over: result.passed_over, seconds: result.seconds };
    if (result.stopped === "time limit" || result.stopped === "battery") throw new Unfinished(result.stopped, made);
    if (result.failed) throw new Error(result.files.find(f => f.problem)?.problem ?? "The file was not read on this computer.");
    return made;
  };
}

export function embedHandler(loadModel) {
  let model;
  return async ({ job, call, timeLimitMs, battery = () => null, step = () => {} }) => {
    if (!model) { step({ stage: "model" }); model = await loadModel({ say: () => {} }); }
    step({ stage: "vectors", made: 0 });
    const file = job.payload?.file;
    if (!file) throw new Error("The job names no file.");
    const result = await embedWaiting({ call, model, file, timeLimitMs, stop: () => battery() === true ? "battery" : null,
      onMade: made => step({ stage: "vectors", made }) });
    const made = { embedded: result.embedded, failed: result.failed, passed_over: result.passed_over, runtime: result.runtime, seconds: result.seconds };
    if (result.stopped === "time limit" || result.stopped === "battery") throw new Unfinished(result.stopped, made);
    return made;
  };
}

export function connectionsHandler({ ready = () => claudeReady(), claude = runClaude, calls = DEFAULT_CALLS } = {}) {
  let checked = null;
  return async ({ job, call, timeLimitMs, battery = () => null, step = () => {} }) => {
    if (!checked) { step({ stage: "check" }); checked = ready(); }
    if (!checked.ok) throw new ConnectionsStopped(checked.reason);
    const file = job.payload?.file;
    if (!file) throw new Error("The job names no file.");
    step({ stage: "connections", made: 0, calls });
    const result = await readConnections({ call, file, claude, timeLimitMs, calls, stop: () => battery() === true ? "battery" : null,
      onMade: made => step({ stage: "connections", made, calls }) });
    const made = { saved: result.saved, failed: result.failed, passed_over: result.passed_over, calls: result.calls,
      side_by_side: result.side_by_side, seconds: result.seconds };
    if (result.stopped === "time limit" || result.stopped === "battery") throw new Unfinished(result.stopped, made);
    return made;
  };
}

export const JUDGE_BATCH = 50;
export const SAVE_BATCH = 200;

const profileTitle = (source, object) => `Profile: ${source} ${object}`;

async function profileObject({ call, storage, db, source, object }) {
  if (!source || !object) throw new Error("The job names no source and object.");
  const scope = await sourceScope(call, source);
  const copies = await openCopies(db, storage, scope, object);
  if (!copies.files) throw new Error(`${source} has no copy of ${object} yet, so there is nothing to profile.`);
  const fields = await db.all(sqlFile("profile.sql"));
  return { scope, profile: { source, object, rows: fields[0]?.rows ?? 0, files: copies.files,
    fields: fields.map(({ rows: _rows, ...f }) => f), profiled_at: new Date().toISOString() } };
}

async function lastProfile(call, source, object) {
  const title = profileTitle(source, object);
  const found = await call("fabrik_find_records", { p_kind: "evidence", p_title: title });
  const hit = (found?.items ?? []).find(x => String(x.title).trim().toLowerCase() === title.toLowerCase());
  return hit ? call("fabrik_show_record", { p_record: hit.record_id }) : null;
}

async function saveProfile(call, scope, profile, before) {
  const reason = `Profiled ${profile.rows} rows of ${profile.object} on this computer.`;
  if (before?.record_id) {
    const changed = await call("fabrik_change_properties", { p_record: before.record_id, p_reason: reason, p_properties: { profile } });
    if (changed?.refused) throw new Error(changed.problem);
    return before.record_id;
  }
  const system = scope.system ?? profile.source;
  const added = await call("fabrik_add_record", { p_scope: scope.scope, p_kind: "evidence", p_title: profileTitle(profile.source, profile.object), p_reason: reason,
    p_fields: { summary: `${profile.rows} rows and ${profile.fields.length} fields of ${system}'s ${profile.object}: each field's type, empty and distinct values, likely keys and 5 sample values.`,
      source_reference: null, source_date: profile.profiled_at.slice(0, 10), standing: "observed", type: "profile",
      limitations: "Counted from the copies in Storage when the profile ran. Sample values are the 5 most common, each cut to 200 characters.",
      properties: { profile } } });
  if (added?.refused) throw new Error(added.problem);
  const id = added?.record_id ?? added?.version?.record_id;
  if (!id) throw new Error("fabrik saved the profile but gave no record id.");
  const linked = await call("fabrik_link", { p_record: id, p_target: `Source: ${profile.source}`, p_relation: "describes", p_reason: "The profile describes the source's object." });
  if (linked?.refused) throw new Error(linked.problem);
  return id;
}

async function addJob(call, source, kind, payload, object) {
  const added = await call("fabrik_add_source_job", { p_source: source, p_kind: kind, p_payload: payload, ...(object ? { p_object: object } : {}) });
  if (added?.refused) throw new Error(added.problem);
  return added?.job_id ?? null;
}

export function profileHandler({ storage, open = openDatabase }) {
  return async ({ job, call }) => {
    const { source, object } = job.payload ?? {};
    const db = await open();
    try {
      const { scope, profile } = await profileObject({ call, storage, db, source, object });
      const evidence = await saveProfile(call, scope, profile, await lastProfile(call, source, object));
      await addJob(call, source, "propose_terms", { object, profile }, object);
      return { rows: profile.rows, fields: profile.fields.length, evidence };
    } finally { db.close(); }
  };
}

export function driftHandler({ storage, open = openDatabase }) {
  return async ({ job, call }) => {
    const { source, object } = job.payload ?? {};
    const db = await open();
    try {
      const { scope, profile } = await profileObject({ call, storage, db, source, object });
      const before = await lastProfile(call, source, object);
      const old = before?.payload?.properties?.profile?.fields ?? [];
      await db.run("CREATE OR REPLACE TEMP TABLE before (field VARCHAR, type VARCHAR)");
      await db.run("CREATE OR REPLACE TEMP TABLE now (field VARCHAR, type VARCHAR)");
      for (const f of old) await db.run("INSERT INTO before VALUES ($1, $2)", [String(f.field), String(f.type)]);
      for (const f of profile.fields) await db.run("INSERT INTO now VALUES ($1, $2)", [String(f.field), String(f.type)]);
      const changes = await db.all(sqlFile("drift.sql"));
      if (!changes.length) return { rows: profile.rows, fields: profile.fields.length, changes: [], proposed: false };
      const evidence = await saveProfile(call, scope, profile, before);
      await addJob(call, source, "propose_terms", { object, profile, drift: changes }, object);
      return { rows: profile.rows, fields: profile.fields.length, changes, proposed: true, evidence };
    } finally { db.close(); }
  };
}

const ROLES = ["email", "phone", "name", "company", "company_number", "postcode", "address", "code"];

export function matchHandler({ storage, open = openDatabase, normalisers = loadNormalisers }) {
  return async ({ job, call }) => {
    const objects = job.payload?.objects;
    if (!Array.isArray(objects) || objects.length < 1) throw new Error("The job names no objects to match.");
    const clean = await normalisers();
    const db = await open();
    try {
      const records = [];
      for (const [i, o] of objects.entries()) {
        if (!o?.source || !o?.object || !o?.key) throw new Error("Each object of the job names its source, object and key field.");
        const scope = await sourceScope(call, o.source);
        const view = `src_${i}`;
        const copies = await openCopies(db, storage, scope, o.object, view);
        if (!copies.files) continue;
        const roles = Object.fromEntries(ROLES.filter(r => typeof o.fields?.[r] === "string").map(r => [r, o.fields[r]]));
        const rows = await db.all(`SELECT * FROM "${view}"`);
        for (const row of rows) {
          const value = role => roles[role] === undefined ? null : row[roles[role]];
          const key = row[o.key];
          if (key === null || key === undefined || key === "") continue;
          const address = clean.address(value("address"));
          const name = clean.name(value("name")) ?? clean.company(value("company"));
          const words = [...new Set([...clean.words(value("name")), ...clean.words(value("company"))])];
          const label = (o.label ? row[o.label] : null) ?? value("name") ?? value("company") ?? value("email") ?? String(key);
          records.push({ id: records.length, scope: scope.scope, source: o.source, object: o.object, key: String(key), label: String(label), name, words,
            email: clean.email(value("email")), phone: clean.phone(value("phone"), o.country),
            company_number: value("company_number") === null ? null : String(value("company_number")).replace(/\s+/g, "").toUpperCase() || null,
            code: value("code") === null ? null : String(value("code")).trim() || null,
            postcode: clean.postcode(value("postcode")) ?? address?.postcode ?? null, row });
        }
      }
      await db.run(`CREATE OR REPLACE TEMP TABLE clean (id INTEGER, source VARCHAR, object VARCHAR, key VARCHAR, name VARCHAR, words VARCHAR[],
        email VARCHAR, phone VARCHAR, company_number VARCHAR, code VARCHAR, postcode VARCHAR)`);
      for (const r of records)
        await db.run("INSERT INTO clean VALUES ($1, $2, $3, $4, $5, list_filter(string_split($6, ' '), lambda w: w <> ''), $7, $8, $9, $10, $11)",
          [r.id, r.source, r.object, r.key, r.name, r.words.join(" "), r.email, r.phone, r.company_number, r.code, r.postcode]);
      const pairs = await db.script(sqlFile("match.sql"));
      const side = (r, fields = false) => ({ source: r.source, object: r.object, key: r.key, label: r.label, ...(fields ? { fields: r.row } : {}) });
      const sure = pairs.filter(p => p.confidence >= 0.9), doubtful = pairs.filter(p => p.confidence < 0.9);
      const judged = doubtful.filter(p => records[p.a].scope === records[p.b].scope);
      const totals = { records: records.length, saved: 0, already: 0, skipped_banned: 0, to_judge: judged.length,
        across_scopes: doubtful.length - judged.length, judge_jobs: [] };
      for (let at = 0; at < sure.length; at += SAVE_BATCH) {
        const matches = sure.slice(at, at + SAVE_BATCH).map(p => ({ a: side(records[p.a]), b: side(records[p.b]), confidence: p.confidence,
          reason: { rule: p.rule, values: p.values } }));
        const out = await call("fabrik_save_matches", { p_job: job.job_id, p_matches: matches });
        if (out?.refused) throw new Error(out.problem);
        for (const k of ["saved", "already", "skipped_banned"]) totals[k] += Number(out?.[k] ?? 0);
      }
      const byScope = new Map();
      for (const p of judged) byScope.set(records[p.a].scope, [...(byScope.get(records[p.a].scope) ?? []), p]);
      for (const pairsIn of byScope.values()) {
        for (let at = 0; at < pairsIn.length; at += JUDGE_BATCH) {
          const batch = pairsIn.slice(at, at + JUDGE_BATCH).map(p => ({ a: side(records[p.a], true), b: side(records[p.b], true), confidence: p.confidence,
            reason: { rule: p.rule, values: p.values } }));
          totals.judge_jobs.push(await addJob(call, batch[0].a.source, "match_judge", { pairs: batch }));
        }
      }
      return totals;
    } finally { db.close(); }
  };
}

export const RECENT = 6;

export function jobName(job) {
  const p = job?.payload ?? {};
  if (typeof p.name === "string" && p.name) return p.name.slice(0, 300);
  return [p.source, p.object].filter(x => typeof x === "string" && x).join(" ").slice(0, 300) || "";
}

async function waiting(call, kinds) {
  const byKind = {};
  try {
    const w = await call("fabrik_waiting_jobs", {});
    for (const x of w?.waiting ?? []) {
      const claimed = x.lane === "device" || (x.lane === "hosted" && x.kind === "embed");
      if (!claimed || !kinds.includes(x.kind)) continue;
      byKind[x.kind] = (byKind[x.kind] ?? 0) + (Number(x.jobs) || 0);
    }
  } catch {}
  return { total: Object.values(byKind).reduce((n, c) => n + c, 0), kinds: byKind };
}

export async function work({ call, handlers, note = () => {}, battery = () => onBattery(), stop = () => false, clock = Date.now, timeLimitMs = RUN_LIMIT_MS }) {
  const started = clock();
  let kinds = Object.keys(handlers);
  let done = 0, failed = 0, released = 0, stopped = "nothing waits";
  const problems = [], results = [], progress = [], skipped = [];
  const made = { parts: 0, sentences: 0, files_read: 0, connections: 0 };
  const tally = (kind, r) => {
    if (!r) return;
    if (kind === "embed") { made.parts += Number(r.embedded?.chunk) || 0; made.sentences += Number(r.embedded?.sentence) || 0; }
    if (kind === "extract") made.files_read += Number(r.read) || 0;
    if (kind === "connections") made.connections += Number(r.saved) || 0;
  };
  const recent = [];
  let w = { total: 0, kinds: {} }, current = null, noted = 0;
  const tell = () => { noted = clock(); note(Math.max(current ? 1 : 0, w.total), { kinds: w.total ? w.kinds : current ? { [current.kind]: 1 } : {}, done, failed, current, recent }); };
  for (;;) {
    const left = timeLimitMs - (clock() - started);
    if (left <= 0) { stopped = "time limit"; break; }
    if (battery() === true) { stopped = "battery"; break; }
    if (stop()) { stopped = "asked"; break; }
    if (!kinds.length) break;
    const claim = await call("fabrik_claim_job", { p_lane: "device", p_kinds: kinds });
    const job = claim?.job;
    if (!job) break;
    w = await waiting(call, kinds);
    const began = clock();
    current = { kind: job.kind, name: jobName(job), stage: "start", since: began };
    tell();
    const step = detail => {
      const was = current?.stage;
      current = { ...current, ...detail };
      if (current.stage !== was || clock() - noted >= 500) tell();
    };
    const halt = () => (stop() ? true : battery());
    let result = null, problem = null;
    try { result = await handlers[job.kind]({ job, call, timeLimitMs: left, battery: halt, step }); }
    catch (err) {
      if (err instanceof ConnectionsStopped) {
        try { await call("fabrik_release_job", { p_job: job.job_id, p_progress: {} }); released++; } catch {}
        tally(job.kind, err.made);
        if (!skipped.some(x => x.kind === job.kind && x.reason === err.reason)) skipped.push({ kind: job.kind, reason: err.reason });
        kinds = kinds.filter(k => k !== job.kind);
        current = null;
        continue;
      }
      if (err instanceof Unfinished) {
        try {
          const back = await call("fabrik_release_job", { p_job: job.job_id, p_progress: err.progress ?? {} });
          if (back?.refused) { failed++; if (!problems.includes(back.problem)) problems.push(back.problem); }
          else { released++; progress.push(err.progress ?? {}); tally(job.kind, err.progress); }
        } catch (e) { failed++; const p = message(e); if (!problems.includes(p)) problems.push(p); }
        stopped = stop() ? "asked" : err.reason;
        current = null;
        break;
      }
      problem = message(err) || "The job failed on this computer.";
    }
    try {
      const ended = await call("fabrik_finish_job", { p_job: job.job_id, ...(problem ? { p_error: problem } : { p_result: result ?? {} }) });
      if (ended?.refused) problem ??= ended.problem;
    } catch (err) { problem ??= message(err); }
    if (problem) { failed++; if (!problems.includes(problem)) problems.push(problem); } else { done++; results.push(result ?? {}); tally(job.kind, result); }
    recent.unshift({ kind: job.kind, name: current.name, ok: !problem, made: current.made ?? null, seconds: Math.round((clock() - began) / 1000) });
    recent.length = Math.min(recent.length, RECENT);
    current = null;
  }
  current = null;
  w = { total: 0, kinds: {} };
  tell();
  return { done, failed, released, stopped, problems, results, progress, skipped, made, time_limit_ms: timeLimitMs,
    seconds: Math.round((clock() - started) / 1000) };
}

const n = x => x.toLocaleString("en-GB");
const plural = (x, one, many) => `${n(x)} ${x === 1 ? one : many}`;

const span = ms => ms >= 60_000 ? plural(Math.round(ms / 60_000), "minute", "minutes")
  : ms >= 1000 ? plural(Math.round(ms / 1000), "second", "seconds") : plural(ms, "millisecond", "milliseconds");

const STOPPED = {
  "nothing waits": () => "Nothing more waits for this computer.",
  "time limit": r => `Stopped after ${span(r.time_limit_ms ?? RUN_LIMIT_MS)}, as each run does.`,
  battery: () => "Stopped because this computer went onto its battery.",
  asked: () => "Stopped because you asked.",
};

export function runLines(result) {
  const m = result.made ?? {};
  const vectors = [m.sentences ? plural(m.sentences, "sentence's vector", "sentences' vectors") : null,
    m.parts ? plural(m.parts, "part's vector", "parts' vectors") : null].filter(Boolean);
  const reads = [m.files_read ? `${plural(m.files_read, "file's", "files'")} text` : null,
    m.connections ? `${plural(m.connections, "part", "parts")} for connections` : null].filter(Boolean);
  const clauses = [vectors.length ? `made ${vectors.join(" and ")}` : null, reads.length ? `read ${reads.join(" and ")}` : null].filter(Boolean);
  const lines = [];
  const worked = result.done + result.failed + (result.progress?.length ?? 0);
  const took = `in ${n(result.seconds)} s`;
  if (clauses.length) { const said = clauses.join(", and "); lines.push(`${said[0].toUpperCase()}${said.slice(1)} ${took}.`); }
  else if (worked && !result.done) lines.push(`Made nothing ${took}.`);
  const jobs = [];
  if (result.done) jobs.push(`${plural(result.done, "job", "jobs")} finished${clauses.length ? "" : ` ${took}`}.`);
  if (result.progress?.length) jobs.push(`${plural(result.progress.length, "job isn't", "jobs aren't")} finished yet: the next run carries on where this one stopped.`);
  if (result.failed) jobs.push(`${plural(result.failed, "job", "jobs")} failed.`);
  if (jobs.length) lines.push(jobs.join(" "));
  const idle = result.stopped === "nothing waits";
  lines.push(idle && result.skipped?.length ? "Nothing more waits that this computer can do." : idle && !worked ? "Nothing waits for this computer."
    : STOPPED[result.stopped]?.(result) ?? `Stopped: ${result.stopped}.`);
  for (const s of result.skipped ?? []) {
    const hint = /not signed in/.test(s.reason) ? " Sign in with claude auth login in a terminal, and the next run reads them." : "";
    lines.push(`Connections are left for another computer or the graph reader. ${s.reason.replace(/[.\s]+$/, "")}.${hint}`);
  }
  for (const problem of result.problems) lines.push(`A job failed: ${problem}`);
  return lines;
}

export async function runWork({ folder, call, handlers, env = process.env, say = () => {}, battery = () => onBattery(), keepCurrent = null, timeLimitMs = RUN_LIMIT_MS }) {
  if (workOff(env)) { say("The fabrik plugin's work setting is off."); return 0; }
  if (battery() === true) { say("This computer runs on its battery, so fabrik runs no jobs."); return 0; }
  if (!takeLock(folder)) { say("fabrik work already runs for this folder."); return 0; }
  try {
    if (keepCurrent && watchOn(env)) {
      try { await keepCurrent(); } catch (err) { say(`Keeping your systems current stopped: ${message(err)}`); }
    }
    const result = await work({ call, handlers, battery, timeLimitMs, stop: () => stopAsked(folder), note: (n, detail) => noteJobs(folder, n, { detail }) });
    for (const line of runLines(result)) say(line);
    return 0;
  } catch (err) {
    say(`fabrik work stopped: ${message(err)}`);
    return 1;
  } finally {
    releaseLock(folder);
  }
}
