// fabrik embed's run: each part it claims gets its vector or its reason, even when the run's time is up, and each
// claim's vectors are kept in one call, or one at a time on a project without fabrik_record_embeddings.
import test from "node:test";
import assert from "node:assert/strict";
import { describe, embedWaiting } from "../cli/embed.mjs";

const unit = () => { const v = new Array(384).fill(0); v[0] = 1; return v; };

test("a run whose time is up part-way through a claim keeps each part it claimed, then claims no more", async () => {
  let now = 0, claims = 0;
  const recorded = [];
  const call = async (fn, args) => {
    if (fn === "fabrik_claim_embedding") {
      claims++;
      return { claimed: claims === 1 ? ["a", "b", "c", "d", "e"].map(id => ({ kind: "chunk", id, body: `Part ${id}.` })) : [{ kind: "chunk", id: "f", body: "Part f." }] };
    }
    if (fn === "fabrik_record_embeddings") return { recorded: args.p_rows.map(r => { recorded.push(r.id); return { kind: r.kind, id: r.id, outcome: "kept" }; }) };
    return { waiting: { chunks: 1, sentences: 0 } };
  };
  const model = { runtime: "stand-in", embed: async () => { now += 30_000; return unit(); } };
  const result = await embedWaiting({ call, model, timeLimitMs: 60_000, clock: () => now });
  assert.deepEqual(recorded, ["a", "b", "c", "d", "e"]);
  assert.equal(claims, 1);
  assert.equal(result.stopped, "time limit");
  assert.equal(result.embedded.chunk, 5);
});

/** fabrik's vector functions over a list of waiting parts, and every call in the order it came. Without batches, the
 * project has no fabrik_record_embeddings, and the Data API refuses it. */
function standIn(parts, log, { batches = true } = {}) {
  const waiting = [...parts];
  return async (fn, args) => {
    log.push([fn, args.p_limit ?? args.p_id ?? args.p_rows?.map(r => r.id).join(" ")]);
    if (fn === "fabrik_record_embeddings") {
      // As the real call throws PostgREST's answer for a function the project does not have.
      if (!batches) throw Object.assign(new Error("Could not find the function fabrik.fabrik_record_embeddings(p_rows) in the schema cache"), { code: "PGRST202", status: 404 });
      return { recorded: args.p_rows.map(r => ({ kind: r.kind, id: r.id, outcome: r.embedding ? "kept" : "failed" })) };
    }
    if (fn === "fabrik_claim_embedding") return { claimed: waiting.splice(0, args.p_limit) };
    if (fn === "fabrik_record_embedding") return { recorded: true };
    if (fn === "fabrik_waiting_embedding") return { waiting: { chunks: waiting.length, sentences: 0 } };
    throw new Error(`unexpected ${fn}`);
  };
}

test("each claim's vectors are kept in one call, after the claim's parts are embedded", async () => {
  const log = [];
  const call = standIn([{ kind: "chunk", id: "c1", body: "one" }, { kind: "sentence", id: "s1", body: "two" }, { kind: "sentence", id: "s2", body: "three" }], log);
  const model = { embed: async text => { log.push(["embed", text]); return unit(); } };
  const result = await embedWaiting({ call, model, limit: 2 });
  assert.deepEqual(log, [
    ["fabrik_claim_embedding", 2], ["embed", "one"], ["embed", "two"], ["fabrik_record_embeddings", "c1 s1"],
    ["fabrik_claim_embedding", 2], ["embed", "three"], ["fabrik_record_embeddings", "s2"],
    ["fabrik_claim_embedding", 2], ["fabrik_waiting_embedding", undefined]]);
  assert.deepEqual(result.embedded, { chunk: 1, sentence: 2 });
  assert.equal(result.stopped, "nothing waits");
});

test("a project without fabrik_record_embeddings keeps each vector in a call of its own, and is asked once", async () => {
  const log = [];
  const call = standIn([{ kind: "chunk", id: "c1", body: "one" }, { kind: "chunk", id: "c2", body: "two" }, { kind: "sentence", id: "s1", body: "three" }], log,
    { batches: false });
  const result = await embedWaiting({ call, model: { embed: async () => unit() }, limit: 2 });
  assert.deepEqual(log.filter(([fn]) => fn.startsWith("fabrik_record")), [
    ["fabrik_record_embeddings", "c1 c2"], ["fabrik_record_embedding", "c1"], ["fabrik_record_embedding", "c2"], ["fabrik_record_embedding", "s1"]]);
  assert.deepEqual(result.embedded, { chunk: 2, sentence: 1 });
});

test("each part of a claim keeps fabrik's outcome: kept, failed, or passed over when fabrik passed it over or refused it, and a part the model could not embed is sent as its reason", async () => {
  let claims = 0, rows;
  const call = async (fn, args) => {
    if (fn === "fabrik_claim_embedding") return { claimed: claims++ === 0
      ? [{ kind: "chunk", id: "a", body: "a" }, { kind: "chunk", id: "b", body: "broken" }, { kind: "sentence", id: "c", body: "c" }, { kind: "sentence", id: "d", body: "d" }] : [] };
    if (fn === "fabrik_waiting_embedding") return { waiting: { chunks: 0, sentences: 0 } };
    rows = args.p_rows;
    return { recorded: [{ kind: "chunk", id: "a", outcome: "kept" }, { kind: "chunk", id: "b", outcome: "failed" }, { kind: "sentence", id: "c", outcome: "passed over" },
      { kind: "sentence", id: "d", outcome: "refused", problem: "Refused: this sentence is not claimed by you, or its claim is over 10 minutes old. Claim it again" }] };
  };
  const model = { embed: async text => { if (text === "broken") throw new Error("no numbers"); return unit(); } };
  const result = await embedWaiting({ call, model });
  assert.deepEqual(rows[0], { kind: "chunk", id: "a", embedding: `[${unit().join(",")}]` });
  assert.deepEqual(rows[1], { kind: "chunk", id: "b", error: "The vector was not made on this computer: no numbers" });
  assert.deepEqual([result.embedded.chunk, result.failed, result.passed_over], [1, 1, 2]);
});

test("a batch that times out passes its claim over and the run keeps batching; one fabrik refuses as not described is kept one at a time", async () => {
  const log = [];
  let claims = 0, batch = 0;
  const call = async (fn, args) => {
    log.push([fn, args.p_limit ?? args.p_id ?? args.p_rows?.map(r => r.id).join(" ")]);
    if (fn === "fabrik_claim_embedding") {
      const n = claims++;
      return { claimed: n < 3 ? [{ kind: "chunk", id: `a${n}`, body: "a" }, { kind: "chunk", id: `b${n}`, body: "b" }] : [] };
    }
    if (fn === "fabrik_record_embeddings") {
      batch++;
      if (batch === 1) throw Object.assign(new Error("HTTP 504"), { status: 504 });
      if (batch === 2) throw Object.assign(new Error("Each embedding is 384 numbers"), { code: "22023", status: 400 });
      return { recorded: args.p_rows.map(r => ({ kind: r.kind, id: r.id, outcome: "kept" })) };
    }
    if (fn === "fabrik_waiting_embedding") return { waiting: { chunks: 0, sentences: 0 } };
    return { recorded: true };
  };
  const result = await embedWaiting({ call, model: { embed: async () => unit() } });
  assert.deepEqual(log.filter(([fn]) => fn.startsWith("fabrik_record")), [
    ["fabrik_record_embeddings", "a0 b0"],
    ["fabrik_record_embeddings", "a1 b1"], ["fabrik_record_embedding", "a1"], ["fabrik_record_embedding", "b1"],
    ["fabrik_record_embeddings", "a2 b2"]]);
  assert.deepEqual([result.embedded.chunk, result.passed_over], [4, 2]);
});

test("a count fabrik stopped at 10,000 is said as at least that many", () => {
  const result = { embedded: { chunk: 50, sentence: 0 }, seconds: 3, runtime: "native", failed: 0, passed_over: 0,
    waiting: { chunks: 10000, sentences: 10000, at_least: true }, waiting_for_others: { chunks: 5, sentences: 0, at_least: false } };
  const lines = describe(result);
  assert.ok(lines.includes("At least 20000 still wait, held by another computer or waiting to be tried again."), lines.join("\n"));
  assert.ok(lines.some(line => line.startsWith("5 more wait in scopes")), lines.join("\n"));
  assert.ok(describe({ ...result, stopped: "time limit" }).includes("Stopped after 10 minutes. At least 20000 still wait: run fabrik embed again to make them."));
});
