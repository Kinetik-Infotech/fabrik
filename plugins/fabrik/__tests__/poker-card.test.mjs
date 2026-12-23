import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import vm from "node:vm";
import { QRCODE_JS, qrcodeLibrary, readCards } from "../../../setup/build.mjs";
import { CARDS } from "../../../setup/functions/fabrik-apps/card.ts";

const FOLDER = dirname(QRCODE_JS);
const POKER_HTML = new URL("../cards/poker.html", import.meta.url);

test("card.ts holds poker.html as readCards builds it", () => {
  assert.equal(CARDS.poker, readCards().poker);
});

test("the built poker card holds the QR code library in place of its marker", () => {
  assert.ok(readFileSync(POKER_HTML, "utf8").includes("/*QRCODE_JS*/"));
  assert.ok(!CARDS.poker.includes("/*QRCODE_JS*/"));
  assert.ok(CARDS.poker.includes(readFileSync(QRCODE_JS, "utf8")));
});

test("each vendored file of the QR code library matches its folder's SHA256SUMS", () => {
  const sums = readFileSync(join(FOLDER, "SHA256SUMS"), "utf8").trim().split("\n").map((line) => line.split("  "));
  assert.deepEqual(sums.map(([, name]) => name).sort(), ["LICENSE", "SOURCE", "qrcode.js"]);
  for (const [sum, name] of sums) assert.equal(createHash("sha256").update(readFileSync(join(FOLDER, name))).digest("hex"), sum, name);
  assert.match(readFileSync(join(FOLDER, "LICENSE"), "utf8"), /MIT License/);
  assert.match(readFileSync(join(FOLDER, "SOURCE"), "utf8"), /qrcode-generator-1\.4\.4\.tgz/);
});

test("the build refuses the QR code library when one byte of it changes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "poker-card-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FOLDER, dir, { recursive: true });
  const file = join(dir, "qrcode.js");
  const bytes = readFileSync(file);
  bytes[bytes.length >> 1] ^= 0x01;
  writeFileSync(file, bytes);
  assert.throws(() => qrcodeLibrary(file), /qrcode\.js does not match SHA256SUMS/);
  assert.equal(qrcodeLibrary(join(FOLDER, "qrcode.js")), readFileSync(QRCODE_JS, "utf8"));
});

test("the QR code library, run in strict mode as the card runs it, draws a seat link's code", () => {
  const url = `https://table.fabrik.tech/abcdefghijklmnopqrst/${"a1".repeat(32)}`;
  const sandbox = {};
  vm.runInNewContext(`"use strict"; (function () { ${qrcodeLibrary()}\n this.made = (function () { var q = qrcode(0, "M"); q.addData(${JSON.stringify(url)}); q.make();
    var n = q.getModuleCount(), corner = []; for (var i = 0; i < 7; i++) corner.push(q.isDark(0, i), q.isDark(i, 0), q.isDark(6, i), q.isDark(i, 6));
    return { n: n, corner: corner.every(Boolean), middle: q.isDark(1, 1) }; })(); }).call(this);`, sandbox);
  assert.equal((sandbox.made.n - 17) % 4, 0);
  assert.ok(sandbox.made.n >= 37, `a ${url.length}-character link needs version 5 or more at level M`);
  assert.deepEqual([sandbox.made.corner, sandbox.made.middle], [true, false]);
});

test("every button the poker card draws carries an icon", () => {
  const html = readFileSync(POKER_HTML, "utf8");
  const made = [...html.matchAll(/actButton\(\{[^}]*?label:[^}]*?press/g)].map((m) => m[0]);
  assert.ok(made.length >= 4);
  for (const m of made) assert.match(m, /icon: /, m);
  const pushed = [...html.matchAll(/list\.push\(\{[^}]*\}\)/g)].map((m) => m[0]);
  for (const m of pushed) assert.match(m, /icon: /, m);
  const written = [...html.matchAll(/'<button type="button"[^']*'[^;]*;/g)].map((m) => m[0]);
  assert.ok(written.length >= 5);
  for (const m of written) assert.match(m, /icon\(/, m);
});

test("the poker card pays an amount in stacks of chips that add up to it", () => {
  const html = readFileSync(POKER_HTML, "utf8");
  const code = /var CHIP_VALUES = [\s\S]*?\n}\n/.exec(html)[0];
  const sandbox = {};
  vm.runInNewContext(`${code}; this.stacks = chipStacks;`, sandbox);
  const value = { gold: 1000, purple: 500, black: 100, green: 25, red: 5, white: 1 };
  const worth = (n) => [...sandbox.stacks(n).matchAll(/pk-chip (\w+)/g)].reduce((s, m) => s + value[m[1]], 0);
  assert.equal(worth(30), 30, "30 is six red chips");
  assert.equal(worth(100), 100, "100 is four green chips, not one black");
  assert.equal(worth(20), 20);
  assert.equal(worth(0), 0);
  assert.ok(worth(1980) <= 1980 && worth(1980) >= 1900, "a large amount shows its three largest values");
});

test("every custom property of its own the poker card's style reads without a fallback is set", () => {
  const style = /<style>([\s\S]*?)<\/style>/.exec(readFileSync(POKER_HTML, "utf8"))[1];
  const set = new Set([...style.matchAll(/(--pk-[\w-]+)\s*:/g)].map((m) => m[1]));
  const read = [...style.matchAll(/var\((--pk-[\w-]+)\)/g)].map((m) => m[1]);
  assert.ok(read.length >= 10);
  for (const name of read) assert.ok(set.has(name), `${name} is read and never set`);
  assert.match(/\.pk-spot \{[^}]*\}/.exec(style)[0], /color: var\(--pk-on-felt\)/, "the lesson's spot on the felt takes the felt's text colour");
});

test("a card or bet drawn again while it arrives goes on from where it got to, and stops once its animation ends", () => {
  const html = readFileSync(POKER_HTML, "utf8");
  const code = /var ARRIVE_MS = [\s\S]*?\nfunction arrival[\s\S]*?\n}\n/.exec(html)[0];
  const sandbox = { still: false };
  vm.runInNewContext(`function moving() { return !still; }\n${code}; this.arrival = arrival;`, sandbox);
  assert.deepEqual({ ...sandbox.arrival("flip", 1000, 1000) }, { name: "flip", delay: 0 });
  assert.deepEqual({ ...sandbox.arrival("deal", 1200, 1000) }, { name: "deal", delay: 200 });
  assert.deepEqual({ ...sandbox.arrival("flip", 1000, 1300) }, { name: "flip", delay: -300 }, "drawn again 300 ms in, it starts 300 ms into the flip");
  assert.equal(sandbox.arrival("flip", 1000, 1500), null, "a flip of 500 ms has ended");
  assert.equal(sandbox.arrival("", 1000, 1000), null);
  sandbox.still = true;
  assert.equal(sandbox.arrival("deal", 1000, 1000), null, "nothing moves where the person asked for less motion");
});

test("no poker button but Claude's turn puts a request in the person's message box: Dashboard and Help are the card's own", () => {
  const html = readFileSync(POKER_HTML, "utf8");
  const script = html.slice(html.lastIndexOf("<script>"));
  assert.doesNotMatch(script, /\bask:\s/, "a button asks Claude through the message box");
  assert.doesNotMatch(script, /\bsends\(\w+, "(?!Dashboard"|Help")/, "the card sends a request of its own");
  assert.match(script, /\nfooter\(\{ dashboard: openDashboard, help: openHelp \}\);\nonResult\(/);
});

function cardParts(S, page, behind) {
  const html = readFileSync(POKER_HTML, "utf8");
  const take = (name) => new RegExp(`\\nfunction ${name}\\(\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const els = {};
  const sandbox = { S, PAGE: page, BEHIND: behind, drawn: [], els };
  vm.runInNewContext(`var buttonsDrawn = "", linksDrawn = "", DASH = null, DASH_REFUSED = "", LINKS = [], URLS = {}, NOTES = null, LEVELS = ["Beginner", "Casual", "Club", "Strong"];
    function $(id) { return els[id] ??= { hidden: false, innerHTML: "", querySelectorAll: function () { return []; }, addEventListener: function () {} }; }
    function lastHand() { return S.hands && S.hands.length ? S.hands[S.hands.length - 1] : null; }
    function people() { return S.seats.filter(function (x) { return x.kind === "person"; }).length; }
    function actions(list) { drawn = list.map(function (a) { return a.label + (a.main ? "*" : ""); }); }
    function esc(s) { return String(s); } function icon() { return ""; } function qrSvg() { return ""; } function chips(n) { return String(n); }
    function newGame() {} function lessonOnCard() {} function backToTable() {} function backToGame() {} function deal() {}
    function day(d) { return d; } function signed(n) { return String(n); } var RESULT_WORDS = {};
    ${take("buttons")}${take("drawLinks")}${take("drawDash")}${take("notesHtml")}
    this.buttons = buttons; this.drawLinks = drawLinks; this.drawDash = drawDash; this.refuse = function (said) { DASH_REFUSED = said; };
    this.show = function (dash, notes) { DASH = dash; NOTES = notes; };`, sandbox);
  return sandbox;
}
const SEATS = [{ name: "You", kind: "person" }, { name: "Claude", kind: "claude" }];
const TABLE = [{ name: "Ana", kind: "person" }, { name: "Bo", kind: "person" }, { name: "Claude", kind: "claude" }];
const IN_PLAY = [{ number: 3, street: "flop" }];

test("Dashboard offers New match only when no game is in play on the card or behind its lesson, since it leaves that game", () => {
  const dash = (S, behind = null) => { const c = cardParts(S, "dashboard", behind); c.buttons(); return [...c.drawn]; };
  assert.deepEqual(dash({ kind: "game", format: "heads_up", status: "over", seats: SEATS, hands: IN_PLAY }), ["New match*", "Lesson", "Back to the game"]);
  assert.deepEqual(dash({ kind: "game", format: "heads_up", status: "playing", seats: SEATS, hands: IN_PLAY }), ["Lesson", "Back to the game*"]);
  assert.deepEqual(dash({ kind: "lesson", status: "playing", seats: [], hands: [] }, "g1"), ["Lesson", "Back to the lesson*", "Back to the game"],
    "a lesson dealt over a game in play offers no New match, which would leave that game");
  assert.deepEqual(dash({ kind: "lesson", status: "playing", seats: [], hands: [] }), ["New match", "Lesson", "Back to the lesson*"]);
  assert.deepEqual(dash({ kind: "game", format: "table", status: "playing", seats: TABLE, hands: IN_PLAY }), ["Back to the game*"],
    "at a table in play, neither New match, which would end the table, nor Lesson, which would stop the players this card plays");
});

test("a table's seat links stay off Dashboard and Help, and Dashboard keeps a refusal to read the progress", () => {
  const S = { kind: "game", format: "table", status: "playing", seats: TABLE, hands: IN_PLAY };
  for (const page of ["dashboard", "help"]) {
    const c = cardParts(S, page, null);
    c.drawLinks();
    assert.equal(c.els["pk-links"].hidden, true, `the seat links show over ${page}`);
  }
  const t = cardParts(S, "table", null);
  t.drawLinks();
  assert.equal(t.els["pk-links"].hidden, false);
  const d = cardParts(S, "dashboard", null);
  d.refuse("Your poker progress couldn't be read.");
  d.drawDash();
  assert.match(d.els["pk-dash"].innerHTML, /couldn't be read/, "a new version of the game drew Dashboard again over its refusal");
});

test("Dashboard shows Claude's notes on the person between matches, each with Forget, and Forget all, and says during a match that they show when it ends", () => {
  const dash = { level: "Automatic", plays_at: "Club", stats: {}, matches: [] };
  const S = { kind: "game", format: "heads_up", status: "over", seats: SEATS, hands: IN_PLAY };
  const between = cardParts(S, "dashboard", null);
  between.show(dash, { you: [{ id: "folds-to-river-bets", said: "Folds to a big bet on the river." }, { id: "slow-plays", said: "Slow plays big pairs." }], players: [] });
  between.drawDash();
  const html = between.els["pk-dash"].innerHTML;
  assert.match(html, /Folds to a big bet on the river\.[\s\S]*data-forget="folds-to-river-bets"/);
  assert.match(html, /Slow plays big pairs\.[\s\S]*data-forget="slow-plays"/);
  assert.match(html, /data-forget="all"><span>Forget all</);
  const none = cardParts(S, "dashboard", null);
  none.show(dash, { you: [], players: [] });
  none.drawDash();
  assert.match(none.els["pk-dash"].innerHTML, /no notes on how you play yet/);
  assert.doesNotMatch(none.els["pk-dash"].innerHTML, /data-forget/);
  const during = cardParts({ ...S, status: "playing" }, "dashboard", null);
  during.show(dash, null);
  during.drawDash();
  assert.match(during.els["pk-dash"].innerHTML, /Claude's notes on you show when this match ends\./);
  assert.doesNotMatch(during.els["pk-dash"].innerHTML, /data-forget/);
});

function claudeParts(decided) {
  const html = readFileSync(POKER_HTML, "utf8");
  const take = (name) => new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const consts = /\nvar UNCLAIMED_MS = [^\n]*\n/.exec(html)[0];
  const sandbox = { calls: [], decided: JSON.stringify(decided) };
  vm.runInNewContext(`${consts} var ENGINE_TRIES = 3, DEALS = 2000, TURN = null, SKEW = 0, acting = null, tries = {}, GAME = "g", PASS = "p";
    var S = { status: "playing", format: "heads_up", me: 0, seats: [{ name: "You", kind: "person" }, { name: "Claude", kind: "claude" }],
      hands: [{ number: 2, street: "flop", actions: [{}, {}, {}, {}], board: ["As", "Kd", "7c"] }] };
    var ST = { hidden: { "1": ["Qs", "Qd"] }, players: { "1": { kind: "search" } }, position: { "1": "the big blind" },
      snapshot: { pot: 40, to_call: 20, board: ["As", "Kd", "7c"], seats: [{ dealt: true, folded: false }, { dealt: true, folded: false }] },
      to_act: { seat: 1, kind: "claude", call: 20, raise: { min_to: 40, max_to: 1980 } } };
    function lastHand() { return S.hands[S.hands.length - 1]; }
    function whoOf(i) { return i === 0 ? "You" : S.seats[i].name; }
    function actionWords() { return ""; } function overWords() { return ""; } function potWords() { return ""; } function chips(n) { return String(n); }
    function keyNow() { var h = lastHand(); return h.number + "." + h.actions.length; }
    function round3(x) { return Math.round(x * 1000) / 1000; }
    function drawState() {} function tell() {} function resync() { calls.push(["resync"]); }
    function engineRun(fn, args) { calls.push(["engine", fn, args]); return Promise.resolve(fn === "decide" ? decided : 0.6543); }
    function read(name, args) { calls.push(["read", name, args]); return Promise.resolve({ claude_turn: { hand: 2, index: 4, seat: 1, ready_at: 1000 }, now: 1000 }); }
    ${take("turnHere")}${take("claudeTurn")}${take("claudeLate")}${take("statusParts")}
    this.run = function () { claudeTurn(lastHand(), ST.to_act, "2.4"); };
    this.at = function (turn) { TURN = turn; SKEW = 0; return { late: claudeLate(lastHand()), status: statusParts() }; };`, sandbox);
  return sandbox;
}

test("on Claude's turn the card works out the engine's advice for Claude's cards, with the chance, price, players and position, and saves it once", async () => {
  const c = claudeParts({ action: "raise", to: 5000 });
  c.run();
  await new Promise((r) => setTimeout(r, 10));
  const [decide, chance, saved] = c.calls;
  assert.deepEqual([decide[0], decide[1], JSON.parse(decide[2][1])], ["engine", "decide", ["Qs", "Qd"]], "the engine decides from Claude's two cards");
  assert.deepEqual([chance[1], JSON.parse(chance[2][2])], ["chance", { players: 1 }]);
  assert.equal(saved[1], "card_poker_advice");
  assert.deepEqual(JSON.parse(JSON.stringify(saved[2])), { game_id: "g", hand: 2, index: 4, pass: "p",
    advice: { action: "raise", to: 1980, chance: 0.654, price: 0.333, players: 2, position: "the big blind" } }, "a raise past Claude's chips is advised as all its chips");
  c.run();
  assert.equal(c.calls.length, 3, "once the advice for this action is saved, the card works out none again");
});

test("the card shows Claude's turn once the advice has stood unclaimed for 5 seconds, or claimed with no action for 60", () => {
  const c = claudeParts({ action: "check" });
  const now = Date.now(), turn = { hand: 2, index: 4, seat: 1 };
  assert.deepEqual(JSON.parse(JSON.stringify(c.at({ ...turn, ready_at: now - 4000 }).status)), { said: "", now: "Claude is thinking", cost: "", mine: false, thinking: true });
  const late = c.at({ ...turn, ready_at: now - 6000 });
  assert.equal(late.late, true);
  assert.equal(late.status.claude, true);
  assert.equal(c.at({ ...turn, ready_at: now - 90000, claimed_at: now - 30000 }).late, false, "claimed 30 seconds ago, Claude is still thinking");
  assert.equal(c.at({ ...turn, ready_at: now - 90000, claimed_at: now - 61000 }).late, true);
  assert.equal(c.at({ ...turn, index: 3, ready_at: now - 90000 }).late, false, "a turn kept for an action past is no turn now");
  assert.equal(c.at(null).status.now, "Claude is thinking", "before the advice is saved");
});

test("Claude's turn puts It's your move in the message box", () => {
  const html = readFileSync(POKER_HTML, "utf8");
  assert.match(html, /\nvar YOUR_MOVE = "It's your move";\n/);
  assert.match(html, /\$\("pk-claude"\)\.addEventListener\("click", function \(\) \{ sends\(this, YOUR_MOVE\); \}\)/);
});
