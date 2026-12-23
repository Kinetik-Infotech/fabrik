export const TEXT_CLAIM_SIZE = 5;
export const TEXT_TIME_LIMIT_MS = 10 * 60 * 1000;

const message = err => err instanceof Error ? err.message : String(err);

let readerModule;
export async function loadReader() {
  readerModule ??= await import("./lib/reader.mjs");
  return readerModule;
}

export async function extractWaiting({ call, download, reader = null, file = null, limit = TEXT_CLAIM_SIZE, timeLimitMs = TEXT_TIME_LIMIT_MS,
  clock = Date.now, stop = () => null, onStage = () => {} }) {
  const started = clock();
  let read = 0, failed = 0, passedOver = 0, stopped = "nothing waits";
  const files = [];
  const over = () => clock() - started >= timeLimitMs;
  outer: for (;;) {
    if (over()) { stopped = "time limit"; break; }
    const why = stop();
    if (why) { stopped = why; break; }
    const claim = await call("fabrik_claim_text", { p_limit: limit, ...(file ? { p_file: file } : {}) });
    const rows = Array.isArray(claim?.claimed) ? claim.claimed : [];
    if (!rows.length) break;
    for (const row of rows) {
      if (over()) { stopped = "time limit"; break outer; }
      const kept = await readOne(call, download, reader ?? await loadReader(), row, onStage);
      files.push({ file: `${row.bucket}/${row.name}`, outcome: kept.outcome, ...(kept.problem ? { problem: kept.problem } : {}) });
      if (kept.outcome === "passed over") passedOver++;
      else if (kept.outcome === "failed") failed++;
      else read++;
    }
    if (file) break;
  }
  const left = await call("fabrik_claim_text", { p_limit: 0 });
  return { read, failed, passed_over: passedOver, files, waiting: left?.waiting ?? null, stopped, seconds: Math.round((clock() - started) / 1000) };
}

async function readOne(call, download, reader, row, onStage = () => {}) {
  let got = null, problem = null;
  try {
    onStage({ stage: "download" });
    const bytes = await download(row.bucket, row.name);
    onStage({ stage: "read", bytes: bytes.byteLength ?? bytes.length ?? null });
    got = await reader.readForSearch(new Uint8Array(bytes), row.mimetype ?? null, row.name);
    onStage({ stage: "save", made: (got.chunks?.length ?? 0) });
  } catch (err) {
    problem = `The file was not read on this computer: ${message(err)}`;
  }
  const args = got
    ? { p_version_id: row.version_id, p_outcome: got.outcome, p_chunks: got.chunks, p_sections: got.sections, p_chunker: got.chunker }
    : { p_version_id: row.version_id, p_outcome: "failed", p_error: problem, p_chunker: reader.CHUNKER };
  try {
    const kept = await call("fabrik_record_text", args);
    if (kept?.state === "waiting" && got) return { outcome: "passed over" };
    return got ? { outcome: kept?.state ?? got.outcome } : { outcome: "failed", problem };
  } catch (err) {
    return { outcome: "passed over", problem: message(err) };
  }
}

export function describeText(result) {
  const files = n => `${n} ${n === 1 ? "file" : "files"}`;
  const lines = [result.read ? `Read ${files(result.read)} on this computer in ${result.seconds} s.` : "Read no files: none was waiting."];
  if (result.failed) lines.push(`${files(result.failed)} could not be read, and wait to be tried again.`);
  if (result.passed_over) lines.push(`${files(result.passed_over)} were passed over, because fabrik did not take their text; they wait to be tried again in 10 minutes.`);
  const left = result.waiting?.files ?? 0;
  if (result.stopped === "time limit") lines.push(`Stopped after 10 minutes. ${result.waiting?.at_least ? "At least " : ""}${files(left)} still wait.`);
  else if (left) lines.push(`${result.waiting?.at_least ? "At least " : ""}${files(left)} still wait, held by another computer or over 50 MB, which fabrik's hosted worker reads.`);
  return lines;
}
