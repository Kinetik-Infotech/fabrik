import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FOLDER = join(import.meta.dirname, "../../../setup/functions/_shared/vendor/rs_poker-5.0.0");
const engine = await import(join(FOLDER, "poker_engine.js"));
engine.initSync({ module: readFileSync(join(FOLDER, "poker_engine_bg.wasm")) });

const seat = (o = {}) => ({ start: 2000, chips: 2000, bet: 0, total: 0, folded: false, all_in: false, dealt: true, ...o });

const PREFLOP = {
  small_blind: 10, big_blind: 20, button: 0, street: "preflop", board: [],
  seats: [seat({ chips: 1990, bet: 10, total: 10 }), seat({ chips: 1980, bet: 20, total: 20 })],
  to_act: 0, to_call: 10, min_raise_to: 40, max_to: 2000, pot: 30, last_raise: 20, acted: [false, false],
};
const FLOP = {
  small_blind: 10, big_blind: 20, button: 0, street: "flop", board: ["As", "Kd", "7c"],
  seats: [seat({ chips: 1940, total: 60 }), seat({ chips: 1940, total: 60 })],
  to_act: 1, to_call: 0, min_raise_to: 20, max_to: 1940, pot: 120, last_raise: 20, acted: [false, false],
};
const THREE = {
  small_blind: 10, big_blind: 20, button: 0, street: "flop", board: ["9h", "8h", "2c"],
  seats: [seat({ chips: 1980, total: 20 }), seat({ chips: 1980, total: 20 }), seat({ chips: 1980, total: 20 })],
  to_act: 1, to_call: 0, min_raise_to: 20, max_to: 1980, pot: 60, last_raise: 20, acted: [false, false, false],
};
const RIVER = {
  small_blind: 10, big_blind: 20, button: 0, street: "river", board: ["As", "Kd", "7c", "7h", "2s"],
  seats: [seat({ chips: 1500, bet: 300, total: 500 }), seat({ chips: 1800, total: 200 })],
  to_act: 1, to_call: 300, min_raise_to: 600, max_to: 1800, pot: 700, last_raise: 300, acted: [true, false],
};

const PLAYERS = [
  { kind: "random" },
  { kind: "calling" },
  { kind: "pot", percent_call: [0.5, 0.3] },
  { kind: "search", counts: [32], chart: "heads_up" },
  { kind: "chart_then_pot", chart: "tight", percent_call: [0.6, 0.4] },
];

function decide(snapshot, cards, player, seed = 1) {
  return JSON.parse(engine.decide(JSON.stringify(snapshot), JSON.stringify(cards), JSON.stringify(player), seed));
}

function assertLegal(snap, answer) {
  const { to_call, min_raise_to, max_to } = snap;
  const where = JSON.stringify(answer);
  switch (answer.action) {
    case "fold":
    case "call":
      assert.ok(to_call > 0, `${where} with nothing to call`);
      assert.equal(answer.to, undefined, where);
      break;
    case "check":
      assert.equal(to_call, 0, `${where} facing a bet`);
      break;
    case "raise":
      assert.ok(Number.isInteger(answer.to), where);
      assert.ok(answer.to <= max_to, `${where} is above max_to ${max_to}`);
      assert.ok(answer.to >= Math.min(min_raise_to, max_to), `${where} is below min_raise_to ${min_raise_to}`);
      break;
    default:
      assert.fail(`not an action: ${where}`);
  }
}

test("each player kind decides a legal action before the flop", () => {
  for (const player of PLAYERS) {
    for (const cards of [["Ah", "Qs"], ["7c", "2d"]]) {
      for (let seed = 0; seed < 10; seed++) assertLegal(PREFLOP, decide(PREFLOP, cards, player, seed));
    }
  }
});

test("each player kind decides a legal action on the flop and facing a river bet", () => {
  for (const player of PLAYERS) {
    for (let seed = 0; seed < 5; seed++) {
      assertLegal(FLOP, decide(FLOP, ["Ac", "Qh"], player, seed));
      assertLegal(RIVER, decide(RIVER, ["Ks", "Qs"], player, seed));
    }
  }
});

test("the calling player calls a bet and checks when nothing is bet", () => {
  assert.deepEqual(decide(RIVER, ["4c", "3c"], { kind: "calling" }), { action: "call" });
  assert.deepEqual(decide(FLOP, ["4c", "3c"], { kind: "calling" }), { action: "check" });
});

test("a searching player follows its chart before the flop", () => {
  const strong = { kind: "search", counts: [32], chart: "heads_up" };
  assert.deepEqual(decide(PREFLOP, ["Ad", "Ac"], strong), { action: "raise", to: 50 });
  const facingOpen = {
    ...PREFLOP, seats: [seat({ chips: 1950, bet: 50, total: 50 }), seat({ chips: 1980, bet: 20, total: 20 })],
    to_act: 1, to_call: 30, min_raise_to: 80, pot: 70, last_raise: 30, acted: [true, false],
  };
  assert.deepEqual(decide(facingOpen, ["Ad", "Ac"], strong), { action: "raise", to: 150 });
  assert.deepEqual(decide(facingOpen, ["7d", "2c"], strong), { action: "fold" });
});

test("a heads-up flop search at counts [32] answers within 2 seconds", () => {
  const strong = { kind: "search", counts: [32], chart: "heads_up" };
  for (let seed = 0; seed < 5; seed++) {
    const started = performance.now();
    assertLegal(FLOP, decide(FLOP, ["Ac", "Qh"], strong, seed));
    assert.ok(performance.now() - started < 2000);
  }
});

test("a three-seat flop search at counts [1] decides a legal action", () => {
  for (let seed = 0; seed < 5; seed++) assertLegal(THREE, decide(THREE, ["Th", "Js"], { kind: "search", counts: [1], chart: "tight" }, seed));
});

test("a raise the seat cannot make in full becomes all-in at max_to", () => {
  const short = {
    ...PREFLOP, seats: [seat({ chips: 1950, bet: 50, total: 50 }), seat({ chips: 45, bet: 20, total: 20 })],
    to_act: 1, to_call: 30, min_raise_to: 80, max_to: 65, pot: 70, last_raise: 30, acted: [true, false],
  };
  assert.deepEqual(decide(short, ["Ad", "Ac"], { kind: "search", counts: [32], chart: "heads_up" }), { action: "raise", to: 65 });
});

test("a seat that has acted and faces only a short all-in never raises", () => {
  const snap = {
    small_blind: 10, big_blind: 20, button: 0, street: "flop", board: ["As", "Kd", "7c"],
    seats: [seat({ chips: 1800, bet: 100, total: 160 }), seat({ chips: 0, bet: 130, total: 190, all_in: true }), seat({ chips: 1840, bet: 100, total: 160 })],
    to_act: 0, to_call: 30, min_raise_to: 230, max_to: 1900, pot: 510, last_raise: 100, acted: [true, true, true],
  };
  for (let seed = 0; seed < 40; seed++) {
    const answer = decide(snap, ["Ac", "Ah"], { kind: "random" }, seed);
    assertLegal(snap, answer);
    assert.notEqual(answer.action, "raise", JSON.stringify(answer));
  }
});

test("decide takes the acting seat's two cards and no other seat's", () => {
  assert.equal(engine.decide.length, 4);
  assert.match(decide(FLOP, ["Ac", "Qh", "Ks"], { kind: "calling" }).error, /two cards/);
  assert.match(decide(FLOP, ["Ac", "Qh", "Ks", "Kh"], { kind: "calling" }).error, /two cards/);
  for (const key of ["cards", "hand", "hands", "hole", "hole_cards", "hidden", "shown", "deck"]) {
    const top = { ...FLOP, [key]: { 0: ["Ks", "Kh"] } };
    assert.match(decide(top, ["Ac", "Qh"], { kind: "calling" }).error, new RegExp(`'${key}' is refused`));
    const inSeat = structuredClone(FLOP);
    inSeat.seats[0][key] = ["Ks", "Kh"];
    assert.match(decide(inSeat, ["Ac", "Qh"], { kind: "calling" }).error, new RegExp(`'${key}' is refused`));
  }
  const named = structuredClone(FLOP);
  named.seats[0].name = "Ada";
  named.note = "a field the engine does not read";
  assert.deepEqual(decide(named, ["Ac", "Qh"], { kind: "calling" }), { action: "check" });
});

test("decide answers bad input with an error, and keeps working after it", () => {
  const errors = [
    engine.decide("{}", '["Ah","Qs"]', '{"kind":"random"}', 1),
    engine.decide("not json", '["Ah","Qs"]', '{"kind":"random"}', 1),
    engine.decide(JSON.stringify(FLOP), '["As","Qs"]', '{"kind":"calling"}', 1),
    engine.decide(JSON.stringify(FLOP), '["Ax","Qs"]', '{"kind":"calling"}', 1),
    engine.decide(JSON.stringify({ ...FLOP, board: ["As"] }), '["Ac","Qs"]', '{"kind":"calling"}', 1),
    engine.decide(JSON.stringify({ ...FLOP, to_act: 7 }), '["Ac","Qs"]', '{"kind":"calling"}', 1),
    engine.decide(JSON.stringify(FLOP), '["Ac","Qs"]', '{"kind":"search","counts":[],"chart":"tight"}', 1),
    engine.decide(JSON.stringify(FLOP), '["Ac","Qs"]', '{"kind":"search","counts":[32],"chart":"wild"}', 1),
    engine.decide(JSON.stringify(FLOP), '["Ac","Qs"]', '{"kind":"pot","percent_call":[1.5]}', 1),
    engine.decide(JSON.stringify(FLOP), '["Ac","Qs"]', '{"kind":"chess"}', 1),
  ];
  for (const e of errors) assert.equal(typeof JSON.parse(e).error, "string", e);
  assertLegal(FLOP, decide(FLOP, ["Ac", "Qh"], { kind: "search", counts: [4], chart: "tight" }));
});

test("chance gives the known chances of winning", () => {
  const near = (got, want, by) => assert.ok(Math.abs(got - want) <= by, `${got} is not within ${by} of ${want}`);
  near(engine.chance('["As","Ad"]', "[]", '{"players":1}', 20000), 0.852, 0.02);
  near(engine.chance('["As","Ad"]', "[]", '{"players":5}', 20000), 0.492, 0.025);
  near(engine.chance('["Ah","Th"]', '["Kh","7h","2c","3d"]', '{"hands":[["Qs","Qd"]]}', 20000), 12 / 44, 0.02);
  near(engine.chance('["Ks","Kd"]', "[]", '{"range":["AA"]}', 20000), 0.18, 0.02);
  assert.equal(engine.chance('["2c","3d"]', '["As","Ks","Qs","Js","Ts"]', '{"hands":[["4c","5d"]]}', 100), 0.5);
  assert.equal(engine.chance('["Ah","Th"]', '["Kh","7h","2h","3d","9c"]', '{"hands":[["Qs","Qd"]]}', 100), 1);
});

test("chance answers bad input with an error string", () => {
  for (const r of [
    engine.chance('["Ax","Ad"]', "[]", '{"players":1}', 10),
    engine.chance('["Ah","Ad"]', '["Ac","As","2c"]', '{"range":["AA"]}', 10),
    engine.chance('["Ah","Kh"]', "[]", '{"players":1}', 0),
    engine.chance('["Ah","Kh"]', "[]", '{"players":0}', 10),
    engine.chance('["Ah","Kh"]', '["2c"]', '{"players":1}', 10),
  ]) {
    assert.equal(typeof r, "string");
    assert.equal(typeof JSON.parse(r).error, "string", r);
  }
});

test("SHA256SUMS matches the engine, its script and the patch", () => {
  const sums = readFileSync(join(FOLDER, "SHA256SUMS"), "utf8").trim().split("\n").map((l) => l.split(/\s+/));
  const named = sums.map(([, file]) => file);
  for (const file of ["poker_engine_bg.wasm", "poker_engine.js", "rs_poker-5.0.0.patch"]) assert.ok(named.includes(file), file);
  for (const [hash, file] of sums) {
    assert.equal(createHash("sha256").update(readFileSync(join(FOLDER, file))).digest("hex"), hash, file);
  }
  assert.equal(
    readFileSync(join(FOLDER, "rs_poker-5.0.0.patch"), "utf8"),
    readFileSync(join(import.meta.dirname, "../patches/rs_poker-5.0.0.patch"), "utf8"),
  );
});
