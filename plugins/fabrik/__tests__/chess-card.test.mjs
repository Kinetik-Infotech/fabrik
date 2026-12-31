import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { readCards } from "../../../setup/build.mjs";

const CHESS_HTML = new URL("../cards/chess.html", import.meta.url);
const NOW = Date.parse("2026-12-22T12:00:00Z");
const plain = (x) => JSON.parse(JSON.stringify(x));

function cardParts(S) {
  const html = readFileSync(CHESS_HTML, "utf8");
  const take = (name) => new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const code = [/\nvar PIECE_NAMES[^\n]*\n/.exec(html)[0], /\nvar MISSES_SHOWN[^\n]*\nvar misses[^\n]*\n/.exec(html)[0], /\nfunction isClaudes[^\n]*\n/.exec(html)[0],
    ...["piecesOf", "personToMove", "choosing", "over", "step", "arrived", "replied", "advance", "owes", "tick", "missed", "landed", "resync", "lostBy", "lastSaid", "positionLine", "told", "stateLine", "linesBefore", "cpFor", "strayed", "playOn", "poll"].map(take),
    ...["turnNow", "replyDue", "unscored", "shareBoard", "notify", "named", "rewound"].map((name) => new RegExp(`\\nfunction ${name}\\([^\\n]*\\n`).exec(html)[0])].join("\n");
  const calls = [], said = [], reports = [], MARKS = { blunder: "Blunder", missed: "Missed chance" };
  const e5 = { ply: 2, uci: "e7e5", san: "e5", by: "claude", score_cp: 20, lines: [] };
  const sandbox = {
    S, calls, said, reports, clock: NOW, SKEW: 0, busy: false, startLines: [{ uci: ["e7e5"], score_cp: 30 }], GAME: "g1", PASS: "p", VERSION: 3, TAKE_BACKS: 0, document: { visibilityState: "visible" }, pointAt: () => false, drawBoard() {}, GOOD_CP: 50, MATE_CP: 100000, VIEW: null, noteStays: false, chosen: null, fresh: null,
    board: { turn: () => (S.moves.length % 2 ? "b" : "w"), inCheck: () => false, fen: () => `fen after ${S.moves.length} moves`, move() {}, history: () => [{ color: "w", captured: "p" }, { color: "w", captured: "q" }, { color: "b" }], board: () => [[{ type: "k", color: "b", square: "e8" }], [{ type: "k", color: "w", square: "e1" }, { type: "p", color: "w", square: "e4" }]] },
    engineMove: (fen, rating) => { calls.push(["engineMove", fen, rating]); return Promise.resolve("e7e5"); },
    answer: () => ({ version_number: 4, count: 2, status: "playing", claude_turn: null, now: NOW, moves: [e5] }),
    read: (name, args) => { calls.push([name, plain(args)]); return new Promise((done) => done(sandbox.answer(name, args))); },
    reported: (action, done, words) => { reports.push(words); }, tell: (words) => said.push(words), counted: (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`,
    tookClock() {}, note() {}, draw() {}, rebuild() {}, drawClocks() {}, slide: () => Promise.resolve(), spoken: (san) => san, ENDS: {}, MARKS, PROGRESS: null, $: () => ({ textContent: "" }),
    analyse() { throw new Error("the position is scored already"); }, scoreAndSave() { throw new Error("the move is scored already"); },
  };
  sandbox.Date = class extends Date { static now() { return sandbox.clock; } };
  vm.runInNewContext(`${code}\nObject.assign(this, { step, advance, tick, resync, stateLine, strayed, playOn, told, poll });`, sandbox);
  sandbox.rebuild = () => {};
  return sandbox;
}

const afterE4 = () => ({ kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: "x",
  moves: [{ ply: 1, uci: "e2e4", san: "e4", by: "person", score_cp: 30, lines: [{ uci: ["e7e5"], score_cp: 30 }] }] });

const settled = () => new Promise((done) => setTimeout(done, 5));

test("on Claude's turn the card finds the move at the game's rating and plays it, and tells Claude both moves and the board", async () => {
  const card = cardParts(afterE4());
  await card.advance();
  assert.deepEqual(plain(card.calls), [["engineMove", "fen after 1 moves", 900], ["card_chess_reply", { game_id: "g1", ply: 2, uci: "e7e5", pass: "p" }]]);
  assert.deepEqual([card.S.moves.length, card.VERSION, card.stateLine()], [2, 4, "Claude played e5. Your move."]);
  assert.equal(card.reports.at(-1), "The person played e4. Claude played e5. The board now, after 2 moves. White: king e1, pawn e4. Black: king e8. Taken from White: nothing. Taken from Black: queen, pawn. It is the person's move. Position line: Position after 2 moves. White (you): Ke1, pawns e4. Black (me): Ke8. White to move.");
  card.calls.length = 0;
  card.tick();
  await settled();
  assert.equal(card.calls.length, 0, "nothing is asked for on the person's turn");
});

test("while Claude thinks the card says so and waits, and once the time is up it plays the kept move without finding it again", async () => {
  const card = cardParts(afterE4());
  card.S.claude_turn = { ply: 2, ready_at: new Date(NOW).toISOString(), think_ms: 20_000 };
  card.clock = NOW + 19_999;
  card.tick();
  await settled();
  assert.deepEqual([card.calls.length, card.stateLine()], [0, "Claude is thinking…"]);
  card.clock = NOW + 20_000;
  card.tick();
  await settled();
  assert.deepEqual(plain(card.calls), [["card_chess_reply", { game_id: "g1", ply: 2, pass: "p" }]]);
  assert.equal(card.S.moves.length, 2);
});

test("a clash with another save is tried again by the card, and shows the person nothing", async () => {
  const card = cardParts(afterE4()), answer = card.answer;
  let clashes = 4;
  card.answer = (name) => {
    if (name === "card_chess_poll") return { version_number: 3, count: 1, status: "playing", moves: afterE4().moves, claude_turn: null };
    if (clashes-- > 0) throw new Error("This record was changed by another save. Read it again, then save again.");
    return answer();
  };
  for (let i = 0; i < 5; i++) { card.tick(); await settled(); card.clock += 6000; }
  assert.equal(card.S.moves.length, 2);
  assert.deepEqual(card.said, []);
});

test("a poll that started before the last save is passed over, and one that finds moves taken back holds the board until the game is read again", async () => {
  const late = cardParts(afterE4());
  late.answer = () => ({ version_number: 2, count: 0, side_lines: 0, status: "playing", moves: [], claude_turn: null });
  late.poll();
  await settled();
  assert.deepEqual([late.calls.length, late.S.moves.length, late.reports], [1, 1, []]);
  const card = cardParts(afterE4());
  let polls = 0;
  card.answer = () => { if (++polls === 2) { assert.equal(card.busy, true, "no move can be made while the game is read again"); throw new Error("offline"); }
    return { version_number: 5, count: 0, side_lines: 1, status: "playing", moves: [], claude_turn: null }; };
  card.poll();
  await settled();
  assert.deepEqual([card.busy, polls, card.S.moves.length], [false, 2, 1]);
  card.poll();
  await settled();
  assert.deepEqual([card.busy, card.S.moves.length], [false, 0]);
  assert.match(card.reports.at(-1), /^Moves were taken back\. The board now, after 0 moves\./);
});

test("a move of the person's that never reached fabrik leaves the board, and the card asks for it again", async () => {
  const S = afterE4();
  S.moves[0] = { ply: 1, uci: "e2e4", san: "e4", by: "person" };
  const card = cardParts(S);
  card.answer = () => ({ version_number: 3, count: 0, status: "playing", moves: [], claude_turn: null });
  await card.resync();
  assert.deepEqual([card.S.moves.length, card.said], [0, ["Your move wasn't saved. Make it again."]]);
});

test("in a training game, a marked move of the person's asks to take it back or play on, and Claude's answer waits", async () => {
  const S = afterE4();
  S.training = true;
  S.moves[0].mark = "blunder";
  S.claude_turn = { ply: 2, ready_at: new Date(NOW).toISOString(), think_ms: 0 };
  const card = cardParts(S);
  card.clock = NOW + 300_000;
  card.tick();
  await settled();
  assert.deepEqual([card.calls.length, card.stateLine()], [0, "Blunder. Redo the move, or play on?"]);
  assert.match(card.told(), /The person chooses between taking the move back and playing on\. Position line: Position after 1 move\. White \(you\): Ke1, pawns e4\. Black \(me\): Ke8\. Black to move\.$/);
  card.S.training = false;
  assert.equal(card.stateLine(), "Claude is thinking…", "a rated game never asks");
});

test("Play on plays Claude's answer, and leaves the card free when neither it nor the read after it goes through", async () => {
  for (const [readFails, resyncFails] of [[true, true], [true, false], [false, false]]) {
    const S = afterE4();
    Object.assign(S, { training: true, claude_turn: { ply: 2, ready_at: new Date(NOW).toISOString() } });
    S.moves[0].mark = "blunder";
    const card = cardParts(S), b = { disabled: false };
    let advanced = 0;
    Object.assign(card, { advance: () => { advanced++; return Promise.resolve(); }, resync: () => resyncFails ? Promise.reject(new Error("offline")) : Promise.resolve() });
    if (readFails) card.answer = () => { throw new Error("offline"); };
    card.playOn(b);
    await settled();
    assert.deepEqual([card.busy, b.disabled, advanced, card.S.moves.length], [false, false, 1, readFails ? 1 : 2], `read fails: ${readFails}, resync fails: ${resyncFails}`);
  }
});

test("the chess guide and skill say Claude's moves are its own, come by themselves, and what a training game and the clock change", () => {
  const text = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const guide = text("docs/guides/27-chess.md"), skill = text("setup/skills/chess/SKILL.md");
  for (const words of [guide, skill]) assert.doesNotMatch(words, /your_turn|It's your move|`mine`|\*\*Claude's turn\*\*/);
  assert.match(skill, /never speaks to the person of an engine/);
  assert.match(skill, /The agent is told the board after every move/);
  assert.match(skill, /the agent ends every reply with the position line from the latest board/);
  assert.match(guide, /Claude ends each reply in a game with one line that gives every piece's square and whose move it is/);
  assert.match(guide, /Claude is told the whole board after every move/);
  assert.match(guide, /In a game with a clock, Claude takes time over its moves too/);
  assert.match(guide, /After a training game, New game starts a game that counts, with 15 minutes each/);
  assert.match(skill, /Then the agent saves its notes on the person, as section 9 says, except after a training game/);
});

test("the card's review lists Claude's f6 over the advice e5, which cost 0.9 pawns and which Pat punished, as chess.ts's claude_play does", () => {
  const card = cardParts({ kind: "game", status: "resigned", person_colour: "white", start_fen: "x", moves: [
    { ply: 1, uci: "e2e4", by: "person", score_cp: 30, lines: [{ uci: ["e7e5", "g1f3"], score_cp: 30 }, { uci: ["c7c5"], score_cp: 20 }] },
    { ply: 2, uci: "f7f6", by: "claude", advice: { uci: "e7e5" }, reason: "A loose pawn to tempt you.", score_cp: 120, lines: [{ uci: ["d2d4"], score_cp: 30 }] },
    { ply: 3, uci: "d2d4", by: "person", score_cp: 130, lines: [{ uci: ["e7e6"], score_cp: 20 }] },
    { ply: 4, uci: "e7e6", by: "claude", advice: { uci: "e7e6" }, score_cp: 140 },
    { ply: 5, uci: "g1f3", by: "person", score_cp: 140 },
    { ply: 6, uci: "a7a6", by: "engine", score_cp: 400 },
  ] });
  assert.deepEqual(plain(card.strayed().map((x) => ({ ply: x.m.ply, drop: x.drop, punished: x.punished }))), [{ ply: 2, drop: 90, punished: true }]);
});

test("the card's review gives no cost for Claude's first move as white, as chess.ts's claude_play has no lines before it", () => {
  const card = cardParts({ kind: "game", status: "resigned", person_colour: "black", start_fen: "x", moves: [
    { ply: 1, uci: "f2f3", by: "claude", advice: { uci: "e2e4" }, reason: "A quiet start.", against: "Attacks too early as black.", score_cp: -60 },
  ] });
  assert.deepEqual(plain(card.strayed().map((x) => ({ ply: x.m.ply, drop: x.drop, punished: x.punished }))), [{ ply: 1, drop: null, punished: null }]);
});

test("the card reads a move by claude as Claude's wherever it read one by engine", () => {
  const script = readFileSync(CHESS_HTML, "utf8").split("<script>").pop();
  assert.deepEqual([...script.matchAll(/by === "engine"|by !== "engine"/g)].length, 1, "only isClaudes reads by engine");
  assert.match(script, /\nfunction isClaudes\(m\) \{ return !!m && \(m\.by === "claude" \|\| m\.by === "engine"\); \}/);
});

const board = fileURLToPath(new URL("../pages/board/", import.meta.url));
const found = spawnSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(board)}); import page_check; print(page_check.browser() or "")`], { encoding: "utf-8" });
const BROWSER = found.status === 0 && found.stdout.trim() ? found.stdout.trim() : null;

function shownBy(shell, read) {
  const { kit, chess } = readCards(fileURLToPath(new URL("../cards/", import.meta.url)));
  const work = mkdtempSync(join(tmpdir(), "fabrik-chess-"));
  const part = (page) => page.replaceAll("{{product}}", "fabrik").replace("<script>", "<script>/*own*/").split("<script>/*own*/");
  const [kitHead, kitScript] = part(kit), [head, script] = part(chess);
  writeFileSync(join(work, "page.html"), `<!doctype html><meta charset="utf-8">${kitHead}${head}<script>${shell}</script><script>(function () {\n${kitScript.replace("</script>", "")}\n${script.replace("</script>", "")}\n})();</script><script>${read}</script>`);
  try {
    const ran = spawnSync(BROWSER, ["--headless=new", "--mute-audio", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", "--virtual-time-budget=6000", "--dump-dom", `file://${join(work, "page.html")}`], { encoding: "utf-8", timeout: 60_000, maxBuffer: 1 << 26 });
    const out = /<p id="out">(.*?)<\/p>/.exec(ran.stdout ?? "");
    assert.ok(out, `Chrome wrote no result: status ${ran.status}, ${(ran.stderr ?? "").slice(-500)}`);
    return JSON.parse(out[1]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("the real card plays Claude's kept move once its time is up, through a clash the person never sees, and tells Claude the board", { skip: !BROWSER }, () => {
  const game = { kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    moves: [{ ply: 1, uci: "e2e4", san: "e4", by: "person", score_cp: 30, lines: [{ uci: ["e7e5"], score_cp: 30 }] }] };
  const shell = `var heard = {}, reports = [], asked = 0; window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
    call: function (tool, args) { 
      if (tool === "card_chess_poll") return Promise.resolve({ structuredContent: { count: 1, version_number: 3, status: "playing", now: Date.now(), claude_turn: game.claude_turn, moves: args.since_ply ? [] : ${JSON.stringify(game.moves)} } });
      if (tool !== "card_chess_reply") return new Promise(function () {});
      if (++asked === 1) return Promise.resolve({ isError: true, content: [{ type: "text", text: "This record was changed by another save. Read it again, then save again." }] });
      return Promise.resolve({ structuredContent: { count: 2, version_number: 4, status: "playing", now: Date.now(), claude_turn: null, moves: [{ ply: 2, uci: "e7e5", san: "e5", by: "claude" }] } }); } };`;
  const read = `var out = [], game = ${JSON.stringify(game)};
    function shown() { out.push([document.getElementById("cb-state").textContent, /another save/.test(document.body.innerText)]); }
    setTimeout(function () {
      game.claude_turn = { ply: 2, ready_at: new Date().toISOString(), think_ms: 1000 };
      heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: game, now: Date.now() } } });
      setTimeout(shown, 500);
      setTimeout(shown, 1500);
      setTimeout(function () { shown(); var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify([out, asked, reports[reports.length - 1]]); document.body.appendChild(p); }, 3500);
    }, 0);`;
  const [states, asked, told] = shownBy(shell, read);
  assert.deepEqual(states, [["Claude is thinking…", false], ["Claude is thinking…", false], ["Claude played pawn to e5. Your move.", false]]);
  assert.equal(asked, 2);
  assert.match(told, /The person played pawn to e4\. Claude played pawn to e5\. The board now, after 2 moves\. White: .*pawn e4.* Black: .*pawn e5.*Taken from White: nothing\. Taken from Black: nothing\. It is the person's move\. Position line: Position after 2 moves\. White \(you\): Ke1 Qd1 Ra1 Rh1 Bc1 Bf1 Nb1 Ng1, pawns a2 b2 c2 d2 e4 f2 g2 h2\. Black \(me\): Ke8 Qd8 Ra8 Rh8 Bc8 Bf8 Nb8 Ng8, pawns a7 b7 c7 d7 e5 f7 g7 h7\. White to move\.$/);
});

test("the real card reads the whole game again when its moves were taken back and others played while it was hidden, and shows a lead no capture gave", { skip: !BROWSER }, () => {
  const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  const movesOf = (...ucis) => ucis.map(([uci, san], i) => ({ ply: i + 1, uci, san, by: i % 2 ? "claude" : "person", score_cp: 0, lines: [] }));
  const before = { kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: START, side_lines: [], moves: movesOf(["e2e4", "e4"], ["e7e5", "e5"], ["g1f3", "Nf3"], ["b8c6", "Nc6"]) };
  const now = movesOf(["e2e4", "e4"], ["e7e5", "e5"], ["d2d4", "d4"], ["e5d4", "exd4"], ["c2c3", "c3"], ["d4c3", "dxc3"]);
  const queened = { ...before, start_fen: "4k3/P7/8/8/8/8/8/4K3 w - - 0 1", moves: movesOf(["a7a8q", "a8=Q+"], ["e8e7", "Ke7"]) };
  const shell = `var heard = {}, reports = [], over = false; window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
    call: function (tool, args) { if (tool !== "card_chess_poll" || args.game_id !== "g1") return new Promise(function () {});
      return Promise.resolve({ structuredContent: { count: 6, version_number: over ? 10 : 9, side_lines: 1, status: over ? "resigned" : "playing", result: over ? "0-1" : undefined, now: Date.now(), claude_turn: null, moves: ${JSON.stringify(now)}.slice(args.since_ply) } }); } };`;
  const showing = `var out = [];
    function show(id, game, version) { heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: id, version_number: version, game: game, progress: { level: "Automatic", rating: 800 }, now: Date.now() } } }); }
    function shown() { out.push([document.getElementById("cb-state").textContent, document.getElementById("cb-taken-you").textContent.trim(), document.getElementById("cb-taken-claude").textContent.trim(), document.getElementById("cb-taken-claude").getAttribute("aria-label"), reports[reports.length - 1]]); }
    function finish() { shown(); var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify(out); document.body.appendChild(p); }`;
  const [replayed, ended] = shownBy(shell, `${showing}
    setTimeout(function () {
      show("g1", ${JSON.stringify(before)}, 3);
      setTimeout(function () { shown(); over = true; }, 2500);
      setTimeout(finish, 4500);
    }, 0);`);
  const [promoted] = shownBy(shell, `${showing} setTimeout(function () { show("g2", ${JSON.stringify(queened)}, 3); finish(); }, 0);`);
  assert.deepEqual(replayed.slice(0, 4), ["Claude played pawn takes c3. Your move.", "", "+2", "Claude has taken pawn, pawn, and is ahead by 2 points"]);
  assert.match(replayed[4], /Moves were taken back\. The board now, after 6 moves\./);
  assert.equal(ended[0], "Game over. You resigned. Claude won.", "the rating from before the game ended is not shown as the new one");
  assert.match(ended[4], /The game is over\.$/);
  assert.equal(promoted[1], "+9");
});

const inPlay = () => ({ kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", side_lines: [],
  moves: [{ ply: 1, uci: "e2e4", san: "e4", by: "person", score_cp: 30, lines: [{ uci: ["e7e5"], score_cp: 30 }] }, { ply: 2, uci: "e7e5", san: "e5", by: "claude", score_cp: 20, lines: [{ uci: ["g1f3"], score_cp: 20 }] }] });
function pressed(steps, { newMs = 800, saveMs = 0, game = inPlay() } = {}) {
  const progress = { level: "Automatic", rating: 784, plays_at: "Casual", won: 1, lost: 2, drawn: 0, games: [{ game_id: "x", date: "2026-12-30", result: "won", opponent: 900, rating_after: 800 }] };
  const later = (ms, answer) => `new Promise(function (done) { setTimeout(function () { done({ structuredContent: ${JSON.stringify(answer)} }); }, ${ms}); })`;
  const played = inPlay().moves, more = [...played, { ply: 3, uci: "g1f3", san: "Nf3", by: "person", score_cp: 20, lines: [{ uci: ["b8c6"], score_cp: 20 }] }, { ply: 4, uci: "b8c6", san: "Nc6", by: "claude", score_cp: 20, lines: [{ uci: ["f1c4"], score_cp: 20 }] }];
  const shell = `var heard = {}, reports = [], calls = [], asks = [], arrived = false; window.card = { name: "chess", on: function (m, f) { heard[m] = f; },
    ask: function (text) { asks.push(text); return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
    call: function (tool, args) {
      if (tool === "card_chess_poll") return Promise.resolve({ structuredContent: { count: arrived ? 4 : 2, version_number: arrived ? 5 : 3, status: "playing", now: Date.now(), claude_turn: null, moves: (arrived ? ${JSON.stringify(more)} : ${JSON.stringify(played)}).slice(args.since_ply) } });
      if (tool !== "card_chess_engine") calls.push(tool);
      if (tool === "card_chess_new") return ${later(newMs, { game_id: "g2", version_number: 1, game: { ...inPlay(), moves: [] }, now: 0 })};
      if (tool === "card_chess_progress") return ${later(400, { progress })};
      if (tool === "card_chess_save") return ${later(saveMs, { version_number: 4, count: 2, status: "resigned", result: "0-1", progress: { ...progress, rating: 772, lost: 3 } })};
      return new Promise(function () {}); } };`;
  const read = `var out = [], at = 300;
    function button(label) { return [].slice.call(document.querySelectorAll("button")).filter(function (b) { return b.textContent.trim() === label; })[0]; }
    function text(id) { var el = document.getElementById(id); return el ? el.innerText.replace(/\\s+/g, " ").trim() : null; }
    function seen(label) { var b = button(label); return { busy: !!b && b.disabled && b.classList.contains("is-busy"), armed: !!b && b.classList.contains("is-armed"), state: text("cb-state"), said: text("fk-said"),
      note: (text("cb-note") || "").slice(0, 60), calls: calls.slice(), asks: asks.slice(), told: (reports[reports.length - 1] || "").slice(0, 120) }; }
    setTimeout(function () {
      heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: ${JSON.stringify(game ? { game_id: "g1", version_number: 3, game, progress } : {})} } });
      ${JSON.stringify(steps)}.forEach(function (step) {
        setTimeout(function () { if (step[0] === "moves arrive") arrived = true; else button(step[0]).click(); }, at);
        at += step[1];
        setTimeout(function () { out.push(seen(step[2] || step[0])); }, at);
        at += 50;
      });
      setTimeout(function () { var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify(out); document.body.appendChild(p); }, at + 100);
    }, 0);`;
  return shownBy(shell, read);
}

test("New game on the real card starts a game at its first press with one in play, shows the button busy meanwhile, and sends nothing to the chat", { skip: !BROWSER }, () => {
  const [waiting, started] = pressed([["New game", 50], ["New game", 1000, "Hint"]]);
  assert.deepEqual([waiting.busy, waiting.calls, waiting.asks], [true, ["card_chess_new"], []]);
  assert.deepEqual([started.calls, started.asks], [["card_chess_new"], []], "a second press while it starts asks for nothing more");
  assert.match(started.told, /^On the chess card, New game was done: The card started a new game, game_id g2/);
});

test("Dashboard and Help draw on the real card, Resign turns red and ends the game at its second press, and none of them sends to the chat", { skip: !BROWSER }, () => {
  const [reading, progress, help, armed, resigned] = pressed([["Dashboard", 50], ["Dashboard", 600], ["Help", 50], ["Resign", 50], ["Resign", 100, "Review the game"]]);
  assert.deepEqual([reading.busy, reading.note, reading.calls], [true, "Your progress Close Reading your progress…", ["card_chess_progress"]]);
  assert.deepEqual([progress.busy, progress.note], [false, "Your progress Close Rating 784 Automatic: your next game is "]);
  assert.match(progress.told, /^On the chess card, Dashboard was done: The card shows the person's chess progress: rating 784/);
  assert.match(help.note, /^How to play Close Drag a piece to its square/);
  assert.deepEqual([armed.armed, armed.calls, armed.state], [true, ["card_chess_progress"], "Claude played pawn to e5. Your move."]);
  assert.deepEqual([resigned.calls, resigned.state], [["card_chess_progress", "card_chess_save"], "Game over. You resigned. Claude won. Your rating is 772."]);
  assert.deepEqual(resigned.asks, []);
});

test("a button drawn again on the real card while its press is at work stays busy, and Resign's line goes when the buttons are drawn again", { skip: !BROWSER }, () => {
  const [, drawnAgain] = pressed([["New game", 50], ["Hide the score", 50, "New game"]]);
  assert.deepEqual([drawnAgain.busy, drawnAgain.calls], [true, ["card_chess_new"]]);
  const [asked, disarmed] = pressed([["Resign", 50], ["Hide the score", 50, "Resign"]]);
  assert.deepEqual([asked.armed, asked.said], [true, "Press Resign again to end the game."]);
  assert.deepEqual([disarmed.armed, disarmed.said, disarmed.calls], [false, "", []]);
});

test("a resignation answered after New game on the real card leaves the new game in play", { skip: !BROWSER }, () => {
  const [, , started] = pressed([["Resign", 50], ["Resign", 20], ["New game", 1500, "Hint"]], { newMs: 300, saveMs: 900 });
  assert.deepEqual(started.calls, ["card_chess_save", "card_chess_new"]);
  assert.doesNotMatch(started.state, /Game over/);
  assert.match(started.told, /^On the chess card, New game was done: The card started a new game, game_id g2/);
});

test("Dashboard on the real card stays open when moves arrive, and gives way to Help pressed while it reads", { skip: !BROWSER }, () => {
  const [, kept] = pressed([["Dashboard", 600], ["moves arrive", 1800, "Dashboard"]]);
  assert.deepEqual([kept.state, kept.note], ["Claude played knight to c6. Your move.", "Your progress Close Rating 784 Automatic: your next game is "]);
  const [, help] = pressed([["Dashboard", 50], ["Help", 600]]);
  assert.match(help.note, /^How to play Close Drag a piece to its square/);
});

test("on a real card that has no game, Dashboard and Help each send their request to the chat once", { skip: !BROWSER }, () => {
  const [, dashboard, help] = pressed([["Dashboard", 20], ["Dashboard", 1500], ["Help", 100]], { game: null });
  assert.deepEqual(dashboard.asks, ["Dashboard"], "a second press within the rest sends nothing more");
  assert.deepEqual([help.asks, help.calls], [["Dashboard", "Help"], []]);
});
