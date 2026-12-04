// fabrik embed's run: each part it claims gets its vector or its reason, even when the run's time is up.
import test from "node:test";
import assert from "node:assert/strict";
import { embedWaiting } from "../cli/embed.mjs";

const unit = () => { const v = new Array(384).fill(0); v[0] = 1; return v; };

test("a run whose time is up part-way through a claim keeps each part it claimed, then claims no more", async () => {
  let now = 0, claims = 0;
  const recorded = [];
  const call = async (fn, args) => {
    if (fn === "fabrik_claim_embedding") {
      claims++;
      return { claimed: claims === 1 ? ["a", "b", "c", "d", "e"].map(id => ({ kind: "chunk", id, body: `Part ${id}.` })) : [{ kind: "chunk", id: "f", body: "Part f." }] };
    }
    if (fn === "fabrik_record_embedding") { recorded.push(args.p_id); return { recorded: true }; }
    return { waiting: { chunks: 1, sentences: 0 } };
  };
  const model = { runtime: "stand-in", embed: async () => { now += 30_000; return unit(); } };
  const result = await embedWaiting({ call, model, timeLimitMs: 60_000, clock: () => now });
  assert.deepEqual(recorded, ["a", "b", "c", "d", "e"]);
  assert.equal(claims, 1);
  assert.equal(result.stopped, "time limit");
  assert.equal(result.embedded.chunk, 5);
});
