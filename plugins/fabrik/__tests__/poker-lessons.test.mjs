import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSpot, dealtLesson, exactChance, judge, outs, priceOf, rangeHands, SHOWDOWNS_MOST } from "../../../setup/functions/fabrik-apps/poker-lessons.ts";
import { rank } from "../../../setup/functions/fabrik-apps/poker-rules.ts";

const FLUSH_DRAW = { cards: ["Ah", "5h"], board: ["Kh", "9h", "2c"], against: { hand: ["Ks", "Qd"] } };

test("a range names every pair of cards it holds, leaving out the cards already seen", () => {
  assert.deepEqual(rangeHands(["AA"], ["As"]), [["Ac", "Ad"], ["Ac", "Ah"], ["Ad", "Ah"]]);
  assert.equal((rangeHands(["AKs", "T9o"], [])).length, 16);
  assert.match(String(rangeHands(["AKx"], [])), /"AKx" names no hand/);
});

test("outs are the cards still to come that make the hand the winner", () => {
  const got = outs(FLUSH_DRAW.cards, FLUSH_DRAW.board, FLUSH_DRAW.against.hand);
  assert.deepEqual(got, ["2h", "3h", "4h", "6h", "7h", "8h", "Th", "Jh", "Qh", "Ac", "Ad", "As"]);
  assert.equal(judge({ kind: "outs", ...FLUSH_DRAW }, "12").judged, "right");
  assert.equal(judge({ kind: "outs", ...FLUSH_DRAW }, "9").judged, "wrong");
});

test("the chance of winning counts every board still to come", () => {
  assert.equal(Math.round(exactChance(FLUSH_DRAW.cards, FLUSH_DRAW.board, [FLUSH_DRAW.against.hand]) * 990), 454);
});

test("a decision is a call when the chance of winning is above the price of the call", () => {
  const turn = { kind: "decision", ...FLUSH_DRAW, board: [...FLUSH_DRAW.board, "3d"] };
  const cheap = judge({ ...turn, pot: 100, to_call: 50 }, "call");
  assert.deepEqual(cheap, { judged: "right", right: "call", why: { chance: 0.341, price: 0.333, opponent_hands: 1 } });
  assert.deepEqual(judge({ ...turn, pot: 100, to_call: 100 }, "call"), { judged: "wrong", right: "fold", why: { chance: 0.341, price: 0.5, opponent_hands: 1 } });
  const range = judge({ kind: "decision", ...FLUSH_DRAW, against: { range: ["KK", "AK", "KQ"] }, pot: 100, to_call: 20 }, "fold");
  assert.equal(range.judged, "wrong");
  assert.equal(range.why.opponent_hands, 24);
});

test("a decision against the widest range counts at most SHOWDOWNS_MOST showdowns, within a second of CPU time", () => {
  const range = ["AKo", "AQo", "AJo", "ATo", "KQo", "KJo", "KTo", "QJo", "QTo", "JTo", "T8o", "98o"];
  const spot = { kind: "decision", cards: ["2d", "2s"], board: ["3c", "4c", "6d"], against: { range }, pot: 100, to_call: 50 };
  const from = process.cpuUsage();
  const got = judge(spot, "call");
  const used = process.cpuUsage(from);
  const ms = (used.user + used.system) / 1000;
  assert.equal(got.why.opponent_hands, 144);
  assert.ok(ms < 1000, `judged in ${Math.round(ms)} ms of CPU time`);
  assert.equal(SHOWDOWNS_MOST, 4000);
});

test("a winner lesson names the best hand, or each hand that splits the pot", () => {
  const board = ["As", "Kd", "7c", "7h", "2s"];
  const full = judge({ kind: "winner", board, hands: [["Ah", "Qd"], ["Kh", "Kc"]] }, "1");
  assert.equal(full.judged, "wrong");
  assert.equal(full.right, "hand 2");
  assert.equal(full.why.hands[1].name, "a full house, kings full of sevens");
  const split = judge({ kind: "winner", board, hands: [["Ah", "Qd"], ["Ac", "Qh"]] }, "1");
  assert.equal(split.judged, "right");
  assert.equal(split.right, "hand 1 and hand 2");
  assert.equal(judge({ kind: "winner", board, hands: [["Ah", "Qd"], ["Kh", "Kc"]] }, "banana"), "Answer with the winning hand's number, 1 to 2.");
});

test("a spot is refused when it can't be judged", () => {
  assert.equal(checkSpot({ kind: "outs", ...FLUSH_DRAW, board: [...FLUSH_DRAW.board, "3d", "4s"] }), "An outs lesson is on the flop or the turn: three or four board cards.");
  assert.equal(checkSpot({ kind: "decision", cards: FLUSH_DRAW.cards, board: FLUSH_DRAW.board, pot: 100, to_call: 20 }), "Give the opponent's hand or a range of hands, one of the two.");
  assert.match(String(checkSpot({ kind: "winner", board: ["As", "Kd", "7c", "7h", "2s"], hands: [["As", "Qd"], ["Kh", "Kc"]] })), /twice/);
});

function seeded(seed) {
  let x = seed;
  return (bound) => { x = (x * 1103515245 + 12345) % 2147483648; return x % bound; };
}

test("the card deals each kind of lesson itself, and every spot it deals is one fabrik accepts and can judge", () => {
  const random = seeded(7);
  for (let i = 0; i < 8; i++) {
    const w = dealtLesson("winner", random);
    assert.equal(checkSpot(w.spot), null);
    const values = w.spot.hands.map((h) => rank([...h, ...w.spot.board]).value);
    assert.equal(values.filter((x) => x === Math.max(...values)).length, 1, "one hand wins");
    assert.equal(w.topic, "Hand rankings");

    const o = dealtLesson("outs", random);
    assert.equal(checkSpot(o.spot), null);
    const n = outs(o.spot.cards, o.spot.board, o.spot.against.hand).length;
    assert.ok(n >= 2 && n <= 15, `${n} outs`);
    assert.equal(judge(o.spot, String(n)).judged, "right");

    const d = dealtLesson("decision", random);
    assert.equal(checkSpot(d.spot), null);
    const chance = exactChance(d.spot.cards, d.spot.board, [d.spot.against.hand]);
    assert.ok(Math.abs(chance - priceOf(d.spot.pot, d.spot.to_call)) >= 0.05, "the answer isn't a close one");
    assert.match(d.question, new RegExp(`They bet ${d.spot.to_call} into a pot of ${d.spot.pot - d.spot.to_call}, so the pot holds ${d.spot.pot}\\.`));
  }
});
