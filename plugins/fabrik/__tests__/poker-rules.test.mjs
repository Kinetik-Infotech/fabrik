import { test } from "node:test";
import assert from "node:assert/strict";
import {
  act,
  chipsNow,
  cryptoRandom,
  dealBoard,
  legal,
  nextStep,
  pot,
  rank,
  settle,
  shuffled,
  snapshot,
  startHand,
  toAct,
} from "../../../setup/functions/fabrik-apps/poker-rules.ts";

const seat = (name, chips = 2000) => ({ name, kind: "computer", chips, out: false });
const table = (...chips) => chips.map((c, i) => seat("ABCDEF"[i], c));

function deck(seats, button, holes, board = []) {
  const order = [];
  for (let k = 1; k <= seats.length; k++) {
    const i = (button + k) % seats.length;
    if (holes[i]) order.push(...holes[i]);
  }
  order.push(...board);
  for (const card of shuffled(() => 0)) if (!order.includes(card)) order.push(card);
  return order;
}

function play(seats, holes, board) {
  const button = seats.findIndex((s) => !s.out && s.chips > 0);
  const started = startHand(seats, null, deck(seats, button, holes, board));
  assert.equal(typeof started, "object", started);
  const game = { hand: started.hand, hidden: started.hidden, rest: started.rest };
  game.move = (s, action, to) => {
    const out = act(seats, game.hand, { seat: s, action, to }, "card");
    assert.equal(typeof out, "object", `${action} by seat ${s} was refused: ${out}`);
    game.hand = out.hand;
    return out.next;
  };
  game.refuse = (s, action, to) => {
    const out = act(seats, game.hand, { seat: s, action, to }, "card");
    assert.equal(typeof out, "string", `${action} by seat ${s} was allowed`);
    return out;
  };
  game.deal = () => {
    const k = game.hand.street === "preflop" ? 3 : 1;
    game.hand = dealBoard(game.hand, game.rest.slice(0, k));
    game.rest = game.rest.slice(k);
    return nextStep(seats, game.hand);
  };
  game.settle = () => settle(seats, game.hand, game.hidden);
  game.turn = () => toAct(seats, game.hand);
  return game;
}


test("rank names every category and orders them", () => {
  const ladder = [
    [["As", "Kd", "9c", "7h", "3s"], "ace high"],
    [["Ks", "Kd", "9c", "7h", "3s"], "a pair of kings"],
    [["Ks", "Kd", "7c", "7h", "3s"], "two pair, kings and sevens"],
    [["6s", "6d", "6c", "Ah", "3s"], "three of a kind, sixes"],
    [["As", "2d", "3c", "4h", "5s"], "a straight, five high"],
    [["Ts", "Jd", "Qc", "Kh", "As"], "a straight, ace high"],
    [["Ah", "Th", "8h", "4h", "2h"], "a flush, ace high"],
    [["Ks", "Kd", "Kc", "7h", "7s"], "a full house, kings full of sevens"],
    [["9s", "9d", "9c", "9h", "2s"], "four of a kind, nines"],
    [["As", "2s", "3s", "4s", "5s"], "a straight flush, five high"],
    [["9d", "Td", "Jd", "Qd", "Kd"], "a straight flush, king high"],
    [["Tc", "Jc", "Qc", "Kc", "Ac"], "a royal flush"],
  ];
  const values = ladder.map(([cards, name]) => {
    const r = rank(cards);
    assert.equal(r.name, name);
    return r.value;
  });
  for (let i = 1; i < values.length; i++) assert.ok(values[i] > values[i - 1], `${ladder[i][1]} beats ${ladder[i - 1][1]}`);
});

test("rank breaks ties on kickers, and equal hands tie", () => {
  const better = (a, b) => assert.ok(rank(a).value > rank(b).value, `${a} beats ${b}`);
  better(["Ks", "Kd", "Ac", "7h", "3s"], ["Kh", "Kc", "Qc", "7d", "3d"]);
  better(["Ks", "Kd", "Ac", "7h", "4s"], ["Kh", "Kc", "Ad", "7d", "3d"]);
  better(["Ks", "Kd", "7c", "7h", "Qs"], ["Kh", "Kc", "7d", "7s", "Js"]);
  better(["Ks", "Kd", "8c", "8h", "2s"], ["Kh", "Kc", "7d", "7s", "As"]);
  better(["Ah", "Th", "8h", "4h", "3h"], ["As", "Ts", "8s", "4s", "2s"]);
  better(["2s", "3d", "4c", "5h", "6s"], ["As", "2d", "3c", "4h", "5d"]);
  better(["3s", "3d", "3c", "2h", "2s"], ["2c", "2d", "2h", "Ac", "Ad"]);
  assert.equal(rank(["As", "Kd", "9c", "7h", "3s"]).value, rank(["Ad", "Ks", "9h", "7c", "3d"]).value);
});

test("rank takes the best five of seven", () => {
  assert.equal(rank(["2c", "7d", "As", "Ks", "Qs", "Js", "Ts"]).name, "a royal flush");
  assert.equal(rank(["Ah", "Ad", "Ac", "Kh", "Kd", "Kc", "2s"]).name, "a full house, aces full of kings");
  assert.equal(rank(["2c", "3d", "4h", "5s", "6c", "7d", "As"]).name, "a straight, seven high");
  const seven = rank(["9s", "9d", "4c", "4h", "Ks", "Qd", "2c"]);
  assert.equal(seven.name, "two pair, nines and fours");
  assert.equal(seven.value, rank(["9s", "9d", "4c", "4h", "Ks"]).value);
});

test("rank refuses what isn't five to seven real cards", () => {
  assert.throws(() => rank(["As", "Kd", "9c", "7h"]), /5 to 7 cards/);
  assert.throws(() => rank(["As", "As", "9c", "7h", "2d"]), /twice/);
  assert.throws(() => rank(["As", "1d", "9c", "7h", "2d"]), /isn't a card/);
});


test("shuffled gives 52 different cards, and cryptoRandom stays inside its bound", () => {
  const cards = shuffled(cryptoRandom);
  assert.equal(cards.length, 52);
  assert.equal(new Set(cards).size, 52);
  for (let i = 0; i < 2000; i++) {
    const n = cryptoRandom(7);
    assert.ok(Number.isInteger(n) && n >= 0 && n < 7);
  }
});


test("a hand needs two seats with chips, and the button moves to the next seat with chips", () => {
  assert.equal(typeof startHand(table(2000, 0), null, shuffled(cryptoRandom)), "string");
  const seats = table(2000, 2000, 2000);
  const first = startHand(seats, null, shuffled(cryptoRandom));
  assert.equal(first.hand.button, 0);
  assert.equal(first.rest.length, 52 - 6);
  assert.deepEqual(Object.keys(first.hidden).sort(), ["0", "1", "2"]);
  assert.equal(typeof startHand(seats, first.hand, shuffled(cryptoRandom)), "string", "the first hand isn't over");
  const done = { ...first.hand, street: "done" };
  const withOut = [seats[0], { ...seats[1], chips: 0, out: true }, seats[2]];
  const second = startHand(withOut, done, shuffled(cryptoRandom));
  assert.equal(second.hand.button, 2, "seat 1 is out, so the button skips it");
  assert.deepEqual(second.hand.dealt, [true, false, true]);
  assert.equal(second.hand.number, 2);
});

test("heads-up, the button posts the small blind and acts first before the flop, and last after it", () => {
  const seats = table(2000, 2000);
  const g = play(seats, {}, []);
  assert.deepEqual(g.hand.actions.map((a) => [a.seat, a.action, a.added]), [[0, "small_blind", 10], [1, "big_blind", 20]]);
  assert.equal(g.turn(), 0);
  assert.match(g.refuse(1, "check"), /It is A's turn, not B's/);
  assert.equal(g.move(0, "call"), "act");
  assert.equal(g.turn(), 1, "the big blind has its option");
  assert.equal(g.move(1, "check"), "flop");
  assert.equal(g.deal(), "act");
  assert.equal(g.turn(), 1, "after the flop the big blind acts first");
  g.move(1, "check");
  assert.equal(g.turn(), 0);
});

test("a short stack posts what it has and is all in", () => {
  const seats = table(2000, 15);
  const g = play(seats, {}, []);
  assert.deepEqual(g.hand.actions[1], { seat: 1, street: "preflop", action: "big_blind", to: 15, added: 15, all_in: true, by: "dealer" });
  assert.equal(snapshot(seats, g.hand).to_call, 5);
  assert.match(g.refuse(0, "raise", 100), /no one else has chips/);
  assert.equal(g.move(0, "all_in"), "flop", "all in with no one left to call it is a call");
  assert.equal(g.hand.actions.at(-1).added, 5);
  assert.equal(g.deal(), "turn");
  assert.equal(g.deal(), "river");
  assert.equal(g.deal(), "showdown");
});

test("six seats play in order: left of the big blind first before the flop, left of the button after it", () => {
  const seats = table(2000, 2000, 2000, 2000, 2000, 2000);
  const g = play(seats, {}, []);
  const order = [];
  for (const [s, action, to] of [[3, "call"], [4, "raise", 60], [5, "fold"], [0, "fold"], [1, "call"], [2, "call"], [3, "call"]]) {
    order.push(g.turn());
    g.move(s, action, to);
  }
  assert.deepEqual(order, [3, 4, 5, 0, 1, 2, 3]);
  assert.equal(nextStep(seats, g.hand), "flop");
  g.deal();
  const after = [];
  for (const s of [1, 2, 3, 4]) {
    after.push(g.turn());
    g.move(s, "check");
  }
  assert.deepEqual(after, [1, 2, 3, 4], "the folded seats 5 and 0 are skipped");
  assert.equal(nextStep(seats, g.hand), "turn");
});

test("the big blind keeps its option when everyone calls", () => {
  const seats = table(2000, 2000, 2000);
  const g = play(seats, {}, []);
  g.move(0, "call");
  g.move(1, "call");
  assert.equal(g.turn(), 2);
  assert.match(g.refuse(2, "raise", 30), /The smallest raise is to 40\. C can check or raise to between 40 and 2,000\./);
  assert.equal(g.move(2, "raise", 60), "act");
  assert.equal(g.turn(), 0);
});


test("a raise must be at least the last full raise, and refusals name the legal amounts", () => {
  const seats = table(2000, 2000);
  const g = play(seats, {}, []);
  assert.equal(snapshot(seats, g.hand).min_raise_to, 40);
  assert.match(g.refuse(0, "raise", 30), /The smallest raise is to 40/);
  g.move(0, "raise", 60);
  assert.match(g.refuse(1, "raise", 90), /^The smallest raise is to 100\. B can fold, call 40 or raise to between 100 and 2,000\.$/);
  assert.match(g.refuse(1, "raise", 5000), /at most 2,000/);
  assert.match(g.refuse(1, "raise"), /Say how much/);
  assert.match(g.refuse(1, "raise", 60), /isn't a raise/);
  g.move(1, "raise", 100);
  assert.equal(snapshot(seats, g.hand).min_raise_to, 140);
  g.move(0, "call");
  g.deal();
  assert.match(g.refuse(1, "bet", 10), /The smallest bet is 20\. B can check or bet between 20 and 1,900\./);
});

test("bet and raise are one action, recorded as a bet when nothing was bet on the street", () => {
  const seats = table(2000, 2000);
  const g = play(seats, {}, []);
  g.move(0, "bet", 60);
  assert.equal(g.hand.actions.at(-1).action, "raise", "before the flop the big blind is the bet");
  g.move(1, "call");
  g.deal();
  g.move(1, "raise", 40);
  assert.deepEqual(g.hand.actions.at(-1), { seat: 1, street: "flop", action: "bet", to: 40, added: 40, by: "card" });
});

test("a check facing a bet is refused", () => {
  const seats = table(2000, 2000, 2000);
  const g = play(seats, {}, []);
  assert.equal(g.refuse(0, "check"), "A can't check: there is 20 to call. A can fold, call 20 or raise to between 40 and 2,000.");
});

test("an all-in short of a full raise doesn't reopen the betting to a seat that already acted", () => {
  const seats = table(2000, 2000, 130, 2000);
  const g = play(seats, {}, []);
  for (const [s, a] of [[3, "call"], [0, "call"], [1, "call"], [2, "check"]]) g.move(s, a);
  g.deal();
  g.move(1, "bet", 100);
  g.move(2, "all_in");
  assert.deepEqual(g.hand.actions.at(-1), { seat: 2, street: "flop", action: "raise", to: 110, added: 110, all_in: true, by: "card" });
  assert.equal(snapshot(seats, g.hand).min_raise_to, 210);
  g.move(3, "call");
  g.move(0, "call");
  assert.equal(g.turn(), 1);
  assert.equal(snapshot(seats, g.hand).acted[1], true);
  assert.equal(g.refuse(1, "raise", 300), "B can't raise: an all-in short of a full raise doesn't reopen the betting. B can fold or call 10.");
  assert.match(g.refuse(1, "all_in"), /doesn't reopen/);
  assert.equal(g.move(1, "call"), "turn");
});

test("short all-ins that add up to a full raise reopen the betting", () => {
  const seats = table(2000, 2000, 170, 230);
  const g = play(seats, {}, []);
  for (const [s, a] of [[3, "call"], [0, "call"], [1, "call"], [2, "check"]]) g.move(s, a);
  g.deal();
  g.move(1, "bet", 100);
  g.move(2, "all_in");
  g.move(3, "all_in");
  g.move(0, "call");
  assert.equal(snapshot(seats, g.hand).acted[1], false);
  assert.match(g.refuse(1, "raise", 250), /The smallest raise is to 310/);
  assert.equal(g.move(1, "raise", 310), "act");
});

test("legal names what the seat to act may do, and null when no one is to act", () => {
  const seats = table(2000, 2000, 130, 2000);
  const g = play(seats, {}, []);
  assert.deepEqual(legal(seats, g.hand), {
    seat: 3, check: false, call: 20, call_all_in: false, raise: { min_to: 40, max_to: 2000 },
    said: "D can fold, call 20 or raise to between 40 and 2,000.",
  });
  for (const [s, a] of [[3, "call"], [0, "call"], [1, "call"]]) g.move(s, a);
  assert.deepEqual(legal(seats, g.hand), {
    seat: 2, check: true, call: 0, call_all_in: false, raise: { min_to: 40, max_to: 130 },
    said: "C can check or raise to between 40 and 130.",
  });
  g.move(2, "check");
  assert.equal(legal(seats, g.hand), null, "the flop is still to deal");
  g.deal();
  g.move(1, "bet", 100);
  g.move(2, "all_in");
  g.move(3, "call");
  g.move(0, "call");
  assert.deepEqual(legal(seats, g.hand), {
    seat: 1, check: false, call: 10, call_all_in: false, raise: null, said: "B can fold or call 10.",
  });
});

test("legal caps a call at the seat's chips and marks it all in", () => {
  const seats = table(2000, 2000, 130);
  const g = play(seats, {}, []);
  g.move(0, "raise", 500);
  g.move(1, "fold");
  assert.deepEqual(legal(seats, g.hand), {
    seat: 2, check: false, call: 110, call_all_in: true, raise: null, said: "C can fold or call 110, all in.",
  });
});


test("three all-ins of different sizes make a main pot and two side pots", () => {
  const seats = table(300, 700, 1500, 2000);
  const holes = { 0: ["Ah", "Ad"], 1: ["Kh", "Kd"], 2: ["Qh", "Qd"], 3: ["7c", "2d"] };
  const g = play(seats, holes, ["2c", "5d", "9h", "Js", "3c"]);
  g.move(3, "all_in");
  g.move(0, "all_in");
  g.move(1, "all_in");
  assert.equal(g.move(2, "all_in"), "flop");
  assert.equal(g.deal(), "turn");
  assert.equal(g.deal(), "river");
  assert.equal(g.deal(), "showdown");
  assert.equal(pot(g.hand), 4500);
  const { hand, seats: after } = g.settle();
  assert.deepEqual(hand.pots, [
    { amount: 1200, seats: [0, 1, 2, 3], winners: [0] },
    { amount: 1200, seats: [1, 2, 3], winners: [1] },
    { amount: 1600, seats: [2, 3], winners: [2] },
  ]);
  assert.deepEqual(after.map((s) => s.chips), [1200, 1200, 1600, 500], "D gets back the 500 no one could call");
  assert.deepEqual(Object.keys(hand.shown).sort(), ["0", "1", "2", "3"]);
  assert.equal(hand.street, "done");
  assert.deepEqual(chipsNow(after, hand), [1200, 1200, 1600, 500]);
});

test("a folded seat's chips stay in the pot, but it can't win them", () => {
  const seats = table(2000, 2000, 2000);
  const g = play(seats, { 0: ["Ah", "Ad"], 1: ["Kh", "Kd"], 2: ["7c", "2d"] }, ["3c", "8d", "9h", "Js", "4c"]);
  g.move(0, "raise", 100);
  g.move(1, "fold");
  g.move(2, "call");
  g.deal();
  for (const street of ["turn", "river", "showdown"]) {
    g.move(2, "check");
    g.move(0, "check");
    if (street !== "showdown") g.deal();
  }
  const { hand, seats: after } = g.settle();
  assert.deepEqual(hand.pots, [{ amount: 210, seats: [0, 2], winners: [0] }]);
  assert.deepEqual(Object.keys(hand.shown).sort(), ["0", "2"]);
  assert.deepEqual(after.map((s) => s.chips), [2110, 1990, 1900]);
});

test("everyone else folding wins the hand, returns the bet no one called and shows no cards", () => {
  const seats = table(2000, 2000);
  const g = play(seats, {}, []);
  assert.equal(g.move(0, "raise", 300), "act");
  assert.equal(g.move(1, "fold"), "won");
  assert.equal(g.turn(), null);
  assert.match(g.refuse(0, "check"), /won/);
  const { hand, seats: after } = g.settle();
  assert.deepEqual(hand.pots, [{ amount: 40, seats: [0], winners: [0] }]);
  assert.deepEqual(hand.shown, {});
  assert.deepEqual(after.map((s) => s.chips), [2020, 1980]);
});

test("a split pot's odd chip goes to the first winner left of the button", () => {
  const seats = table(2000, 2000, 2000);
  const holes = { 0: ["Tc", "2d"], 1: ["9s", "9d"], 2: ["Th", "4c"] };
  const g = play(seats, holes, ["Ah", "Kd", "Qc", "Js", "3h"]);
  g.move(0, "raise", 41);
  g.move(1, "call");
  g.move(2, "call");
  assert.equal(pot(g.hand), 123);
  g.deal();
  for (let street = 0; street < 3; street++) {
    for (const s of [1, 2, 0]) g.move(s, "check");
    if (street < 2) g.deal();
  }
  assert.equal(nextStep(seats, g.hand), "showdown");
  const { hand, seats: after } = g.settle();
  assert.deepEqual(hand.pots, [{ amount: 123, seats: [0, 1, 2], winners: [2, 0] }]);
  assert.deepEqual(after.map((s) => s.chips), [2020, 1959, 2021]);
});


test("a heads-up hand plays to a showdown and the better hand takes every chip", () => {
  const seats = table(2000, 2000);
  const g = play(seats, { 0: ["Jd", "3c"], 1: ["Js", "Td"] }, ["5c", "Jc", "7d", "2c", "6c"]);
  assert.equal(g.move(0, "call"), "act");
  assert.equal(g.move(1, "check"), "flop");
  assert.equal(g.deal(), "act");
  assert.deepEqual(snapshot(seats, g.hand), {
    small_blind: 10,
    big_blind: 20,
    button: 0,
    street: "flop",
    board: ["5c", "Jc", "7d"],
    seats: [
      { start: 2000, chips: 1980, bet: 0, total: 20, folded: false, all_in: false, dealt: true },
      { start: 2000, chips: 1980, bet: 0, total: 20, folded: false, all_in: false, dealt: true },
    ],
    to_act: 1,
    to_call: 0,
    min_raise_to: 20,
    max_to: 1980,
    pot: 40,
    last_raise: 20,
    acted: [false, false],
  });
  g.move(1, "bet", 40);
  g.move(0, "raise", 100);
  assert.equal(g.move(1, "call"), "turn");
  g.deal();
  g.move(1, "check");
  assert.equal(g.move(0, "check"), "river");
  g.deal();
  g.move(1, "all_in");
  assert.deepEqual(chipsNow(seats, g.hand), [1880, 0]);
  assert.equal(g.move(0, "call"), "showdown");
  assert.match(g.refuse(0, "check"), /turn the hands over/);
  const { hand, seats: after } = g.settle();
  assert.equal(rank([...hand.shown["0"], ...hand.board]).name, "a flush, jack high");
  assert.equal(rank([...hand.shown["1"], ...hand.board]).name, "a pair of jacks");
  assert.deepEqual(hand.pots, [{ amount: 4000, seats: [0, 1], winners: [0] }]);
  assert.deepEqual(after.map((s) => [s.chips, s.out]), [[4000, false], [0, true]]);
  assert.equal(typeof startHand(after, hand, shuffled(cryptoRandom)), "string", "one seat with chips can't start a hand");
});

test("the referee leaves its inputs unchanged", () => {
  const seats = table(2000, 2000);
  const g = play(seats, { 0: ["Ah", "Ad"], 1: ["Kh", "Kd"] }, ["2c", "5d", "9h", "Js", "3c"]);
  const before = JSON.stringify([seats, g.hand]);
  act(seats, g.hand, { seat: 0, action: "raise", to: 60 }, "card");
  snapshot(seats, g.hand);
  assert.equal(JSON.stringify([seats, g.hand]), before);
  g.move(0, "all_in");
  g.move(1, "call");
  g.deal();
  g.deal();
  g.deal();
  const held = JSON.stringify([seats, g.hand]);
  g.settle();
  assert.equal(JSON.stringify([seats, g.hand]), held);
  assert.throws(() => dealBoard(g.hand, ["4d"]), /board is complete/);
});
