import { asVector, DIMENSIONS, firstDownload, megabytes } from "./lib/embedding.mjs";

export const EMBED_USAGE = () => `Usage: node fabrik.mjs embed [--project <ref> --email <email>]
       node fabrik.mjs embed --check

embed makes the vectors file search compares a question with, on this computer. It makes them for the parts of your
files that wait for one. It works in the scopes where you may open files and add or change them, signed in
as you. The first run downloads the gte-small model and what runs it, about ${megabytes(firstDownload())} on this
computer, once.

It stops when nothing waits, or after 10 minutes. It says how many vectors it made, how many failed and how many still
wait. Until a part has its vector, search finds it by its words. fabrik makes any vector still waiting after an hour itself.

SUPABASE_PROJECT_REF and SUPABASE_AUTH_EMAIL, set together, stand in for --project and --email. Without --project, a
folder holding an actor file works as the person the file names.

--check makes one vector on this computer, signed in or not, and says which runtime made it, or that the model is not
here yet. It downloads nothing.`;

export const CLAIM_SIZE = 50;
export const TIME_LIMIT_MS = 10 * 60 * 1000;
export const UPLOAD_WAIT_MS = 2 * 60 * 1000;
export const UPLOAD_CLAIM_SIZE = 10;
export const UPLOAD_EMBED_MS = 60 * 1000;
export const UPLOAD_POLL_MS = 3000;

const message = err => err instanceof Error ? err.message : String(err);
const waitingCount = w => (Number(w?.chunks) || 0) + (Number(w?.sentences) || 0);

export async function embedWaiting({ call, model, file = null, limit = CLAIM_SIZE, timeLimitMs = TIME_LIMIT_MS, waitMs = 0,
  pollMs = UPLOAD_POLL_MS, clock = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), stop = () => null, onMade = () => {} }) {
  const started = clock();
  let embedding = file ? null : started;
  const made = { chunk: 0, sentence: 0 };
  let failed = 0, passedOver = 0, stopped = "nothing waits", fileState;
  const batches = { on: true };
  const over = () => embedding !== null && clock() - embedding >= timeLimitMs;
  for (;;) {
    if (over()) { stopped = "time limit"; break; }
    const why = stop();
    if (why) { stopped = why; break; }
    const claim = await call("fabrik_claim_embedding", { p_limit: limit, ...(file ? { p_file: file } : {}) });
    const rows = Array.isArray(claim?.claimed) ? claim.claimed : [];
    if (file) fileState = claim?.file ?? null;
    if (!rows.length) {
      if (file && fileState?.state === "waiting" && clock() - started < waitMs) { await sleep(pollMs); continue; }
      if (file && fileState?.state === "waiting") stopped = "text not taken yet";
      break;
    }
    embedding ??= clock();
    const done = [];
    for (const row of rows) {
      let vector = null, problem = null;
      try {
        vector = Array.from(await model.embed(row.body));
        if (vector.length !== DIMENSIONS || !vector.every(Number.isFinite)) throw new Error(`The model gave ${vector.length} numbers, not ${DIMENSIONS}.`);
      } catch (err) {
        vector = null;
        problem = `The vector was not made on this computer: ${message(err)}`;
      }
      done.push({ row, vector, problem });
    }
    for (const [i, kept] of (await keepAll(call, done, batches)).entries()) {
      const { kind } = done[i].row;
      if (kept === "kept") made[kind] = (made[kind] ?? 0) + 1;
      else if (kept === "failed") failed++;
      else passedOver++;
    }
    onMade(made.chunk + made.sentence);
  }
  const left = await call("fabrik_waiting_embedding", {});
  return { embedded: made, failed, passed_over: passedOver, waiting: left?.waiting ?? null, waiting_for_others: left?.waiting_for_others ?? null,
    ...(file ? { file: fileState } : {}), runtime: model.runtime ?? null,
    stopped, seconds: Math.round((clock() - started) / 1000) };
}

const MISSING = new Set(["PGRST202", "42883", "55000"]);

async function keepAll(call, done, batches) {
  if (!done.length) return [];
  if (batches.on) {
    try {
      const got = await call("fabrik_record_embeddings", { p_rows: done.map(({ row, vector, problem }) => ({ kind: row.kind, id: row.id,
        ...(vector ? { embedding: asVector(vector) } : { error: problem }) })) });
      const outcome = new Map((Array.isArray(got?.recorded) ? got.recorded : []).map(r => [`${r.kind} ${r.id}`, r.outcome]));
      return done.map(({ row }) => { const o = outcome.get(`${row.kind} ${row.id}`); return o === "kept" || o === "failed" ? o : "passed over"; });
    } catch (err) {
      if (MISSING.has(err?.code)) batches.on = false;
      else if (!String(err?.code ?? "").startsWith("22")) return done.map(() => "passed over");
    }
  }
  const kept = [];
  for (const { row, vector, problem } of done) kept.push(await keep(call, row, vector, problem));
  return kept;
}

async function keep(call, row, vector, problem) {
  const record = (p_embedding, p_error) => call("fabrik_record_embedding", { p_kind: row.kind, p_id: row.id, p_embedding, ...(p_error ? { p_error } : {}) });
  try {
    const kept = vector ? await record(asVector(vector), null) : await record(null, problem);
    return kept?.recorded !== true ? "passed over" : vector ? "kept" : "failed";
  } catch (err) {
    if (vector && err?.code === "22023") {
      try {
        const kept = await record(null, `fabrik refused the vector made on this computer: ${message(err)}`);
        return kept?.recorded === true ? "failed" : "passed over";
      } catch { return "passed over"; }
    }
    return "passed over";
  }
}

export function describe(result) {
  const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const made = result.embedded.chunk + result.embedded.sentence;
  const on = result.runtime === "native" ? "ONNX Runtime's native build" : result.runtime === "web" ? "ONNX Runtime Web" : result.runtime;
  const lines = [made
    ? `Made ${made} vectors on this computer in ${result.seconds} s, with ${on}: ${count(result.embedded.chunk, "part", "parts")} and ${count(result.embedded.sentence, "sentence", "sentences")}.`
    : "Made no vectors: nothing was waiting for one."];
  if (result.failed) lines.push(`${count(result.failed, "vector", "vectors")} could not be made, and ${result.failed === 1 ? "waits" : "wait"} to be tried again in 10 minutes.`);
  if (result.passed_over) lines.push(`${count(result.passed_over, "part was", "parts were")} passed over, because the file changed or fabrik did not take the vector. ${result.passed_over === 1 ? "It waits" : "They wait"} to be tried again in 10 minutes.`);
  const atLeast = w => (w?.at_least ? "At least " : "");
  const others = waitingCount(result.waiting_for_others);
  if (others) lines.push(`${atLeast(result.waiting_for_others)}${others} more wait in scopes where you may only read files. Someone who may add or change files there makes them, or fabrik itself within the hour.`);
  const left = waitingCount(result.waiting);
  if (result.stopped === "time limit") lines.push(`Stopped after 10 minutes. ${atLeast(result.waiting)}${left} still wait: run fabrik embed again to make them.`);
  else lines.push(left ? `${atLeast(result.waiting)}${left} still wait, held by another computer or waiting to be tried again.` : "Nothing else waits.");
  return lines;
}

export async function runEmbed({ call, loadModel, jobs = null, download = null, extract = null, say = line => process.stderr.write(`${line}\n`),
  print = line => process.stdout.write(`${line}\n`) }) {
  if (download) {
    try {
      const { extractWaiting, describeText } = extract ?? await import("./extract.mjs");
      const read = await extractWaiting({ call, download });
      if (read.read || read.failed || read.passed_over) for (const line of describeText(read)) print(line);
    } catch (err) {
      if (/0018-text-on-the-device|fabrik_claim_text/.test(message(err))) print("fabrik's hosted worker reads files' text: this project reads none on a computer yet.");
      else say(`Reading files' text on this computer stopped: ${message(err)}`);
    }
  }
  let model;
  try { model = await loadModel({ say }); }
  catch (err) { say(`The gte-small model could not be loaded: ${message(err)}`); return 1; }
  let ran = null;
  if (jobs) {
    try { ran = await jobs(model); }
    catch { }
  }
  let result;
  try { result = await embedWaiting({ call, model }); }
  catch (err) { say(`fabrik embed stopped: ${message(err)}`); return 1; }
  for (const r of [...(ran?.results ?? []), ...(ran?.progress ?? [])]) {
    result.embedded.chunk += r.embedded?.chunk ?? 0;
    result.embedded.sentence += r.embedded?.sentence ?? 0;
    result.failed += r.failed ?? 0;
    result.passed_over += r.passed_over ?? 0;
    result.seconds += r.seconds ?? 0;
  }
  const jobsRan = ran ? ran.done + ran.failed + (ran.released ?? 0) : 0;
  if (jobsRan) print(`Ran ${jobsRan} embed ${jobsRan === 1 ? "job" : "jobs"}: ${ran.done} done, ${ran.failed} failed${ran.released ? `, ${ran.released} handed back unfinished` : ""}.`);
  for (const problem of ran?.problems ?? []) say(`An embed job failed: ${problem}`);
  for (const line of describe(result)) print(line);
  return 0;
}

export async function checkEmbedding({ loadModel, embeddingReady, print = line => process.stdout.write(`${line}\n`), clock = Date.now }) {
  if (!embeddingReady()) {
    print(`The gte-small model is not on this computer yet. fabrik embed downloads it and its runtime once, about ${megabytes(firstDownload())}.`);
    return 0;
  }
  try {
    const started = clock();
    const model = await loadModel({ download: false });
    const vector = Array.from(await model.embed("Delivery charges apply to orders under fifty pounds."));
    if (vector.length !== DIMENSIONS) throw new Error(`The model gave ${vector.length} numbers, not ${DIMENSIONS}.`);
    const on = model.runtime === "native" ? "ONNX Runtime's native build" : model.runtime === "web" ? "ONNX Runtime Web, on one thread" : model.runtime;
    print(`gte-small made a vector of ${DIMENSIONS} numbers on this computer with ${on}, in ${clock() - started} ms.${model.why ? ` The native build was not used: ${model.why}.` : ""}`);
    return 0;
  } catch (err) {
    print(`gte-small could not make a vector on this computer: ${message(err)}`);
    return 1;
  }
}
