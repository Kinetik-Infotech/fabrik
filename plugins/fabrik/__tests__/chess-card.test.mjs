import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { Chess } from "../../../setup/functions/_shared/vendor/chess.js-1.4.0/chess.js";
import { readCards } from "../../../setup/build.mjs";

const CHESS_HTML = new URL("../cards/chess.html", import.meta.url);
const NOW = Date.parse("2026-12-22T12:00:00Z");
const plain = (x) => JSON.parse(JSON.stringify(x));

function cardParts(S) {
  const html = readFileSync(CHESS_HTML, "utf8");
  const take = (name) => new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const code = [/\nvar PIECE_NAMES[^\n]*\n/.exec(html)[0], /\nvar MISSES_SHOWN[^\n]*\nvar misses[^\n]*\n/.exec(html)[0], /\nfunction isClaudes[^\n]*\n/.exec(html)[0], /\nvar SHORT =[^\n]*\n/.exec(html)[0], /\nvar LOOKING[^\n]*\n/.exec(html)[0],
    ...["piecesOf", "personToMove", "choosing", "over", "step", "arrived", "replied", "advance", "owes", "tick", "missed", "landed", "resync", "lostBy", "lastSaid", "positionLine", "told", "stateLine", "linesBefore", "cpFor", "strayed", "playOn", "draftSync", "lookAhead", "poll"].map(take),
    ...["turnNow", "replyDue", "unscored", "shareBoard", "notify", "named", "rewound", "drafting", "mostMoves", "puzzle", "toDo"].map((name) => new RegExp(`\\nfunction ${name}\\([^\\n]*\\n`).exec(html)[0])].join("\n");
  const calls = [], said = [], reports = [], MARKS = { blunder: "Blunder", missed: "Missed chance" };
  const e5 = { ply: 2, uci: "e7e5", san: "e5", by: "claude", score_cp: 20, lines: [] };
  const sandbox = {
    S, calls, said, reports, clock: NOW, SKEW: 0, busy: false, SETUP: null, heardAt: NOW, startLines: [{ uci: ["e7e5"], score_cp: 30 }], GAME: "g1", PASS: "p", VERSION: 3, TAKE_BACKS: 0, document: { visibilityState: "visible" }, pointAt: () => false, drawBoard() {}, GOOD_CP: 50, MATE_CP: 100000, VIEW: null, noteStays: false, chosen: null, fresh: null, DRAFT: null, draftSaves: 0, drafts: [], ranksOf() {}, buttons() {},
    draftMove: (from, to, promotion, theirs) => { sandbox.drafts.push([from + to, theirs.id]); sandbox.DRAFT = { id: theirs.id, uci: from + to }; },
    board: { turn: () => (S.moves.length % 2 ? "b" : "w"), inCheck: () => false, fen: () => `fen after ${S.moves.length} moves`, move() {}, history: () => [{ color: "w", captured: "p" }, { color: "w", captured: "q" }, { color: "b" }], board: () => [[{ type: "k", color: "b", square: "e8" }], [{ type: "k", color: "w", square: "e1" }, { type: "p", color: "w", square: "e4" }]] },
    engineMove: (fen, rating) => { calls.push(["engineMove", fen, rating]); return Promise.resolve("e7e5"); },
    answer: () => ({ version_number: 4, count: 2, status: "playing", claude_turn: null, now: NOW, moves: [e5] }),
    read: (name, args) => { calls.push([name, plain(args)]); return new Promise((done) => done(sandbox.answer(name, args))); },
    reported: (action, done, words) => { reports.push(words); }, tell: (words) => said.push(words), counted: (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`,
    tookClock() {}, note() {}, draw() {}, rebuild() {}, drawClocks() {}, slide: () => Promise.resolve(), spoken: (san) => san, ENDS: {}, MARKS, PROGRESS: null, $: () => ({ textContent: "" }),
    analyse() { throw new Error("the position is scored already"); }, scoreAndSave() { throw new Error("the move is scored already"); },
  };
  sandbox.Date = class extends Date { static now() { return sandbox.clock; } };
  vm.runInNewContext(`${code}\nObject.assign(this, { step, advance, tick, resync, stateLine, strayed, playOn, told, poll, choosing, lookAhead });`, sandbox);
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
  assert.equal(card.reports.at(-1), "The person played e4. Claude played e5. The board now, after 2 moves. White: king e1, pawn e4. Black: king e8. Taken from White: nothing. Taken from Black: queen, pawn. It is the person's move. Position line: Position after 2 moves. White (you): Ke1, pawn e4. Black (me): Ke8. White to move.");
  card.calls.length = 0;
  card.tick();
  await settled();
  assert.equal(card.calls.length, 0, "nothing is asked for on the person's turn");
});

const replied = (S) => { S.moves.push({ ply: 2, uci: "e7e5", san: "e5", by: "claude", score_cp: 20, lines: [] }); return S; };
const looking = (S) => {
  const card = cardParts(S), searches = [], after = { d2d4: ["d7d5", "g8f6"], d7d5: ["c2c4"], g8f6: ["c2c4", "g1f3"] };
  const q = { id: "q1", fen: "start" };
  Object.assign(card, { Chess: class { constructor(fen) { this.at = fen; } fen() { return this.at; } }, moved: (b, uci) => { b.at = uci; },
    analyse: (fen) => { const at = fen === "start" ? "d2d4" : fen; searches.push(at); return new Promise((done) => setTimeout(() => done({ score: { score_cp: 5 }, lines: after[at].map((uci) => ({ uci: [uci], score_cp: 5 })) }), 5)); },
    answer: (name) => name === "card_chess_ahead" ? { version_number: 5, hints: [2] } : { version_number: 3, count: 2, status: "playing", moves: [], claude_turn: null, ahead: q } });
  return { card, searches };
};
const savedLooks = (card) => plain(card.calls).filter(([name]) => name === "card_chess_ahead");

test("a what-if the poll brings is worked out once, answer by answer, and saved with what follows each, while the card says it is looking ahead", async () => {
  const { card, searches } = looking(replied(afterE4()));
  card.poll();
  await settled();
  assert.equal(card.stateLine(), "Looking ahead…");
  card.poll();
  await new Promise((done) => setTimeout(done, 60));
  assert.deepEqual(searches, ["d2d4", "d7d5", "g8f6"]);
  assert.deepEqual(savedLooks(card), [["card_chess_ahead", { game_id: "g1", id: "q1", pass: "p", answers: [
    { uci: ["d7d5"], score_cp: 5, lines: [{ uci: ["c2c4"], score_cp: 5 }] },
    { uci: ["g8f6"], score_cp: 5, lines: [{ uci: ["c2c4"], score_cp: 5 }, { uci: ["g1f3"], score_cp: 5 }] }] }]]);
  assert.deepEqual([card.VERSION, plain(card.S.hints), card.stateLine(), card.reports, card.said], [5, [2], "Claude played e5. Your move.", [], []]);
});

test("a move made while the card looks ahead drops the rest of the look, and nothing is saved for it", async () => {
  const { card, searches } = looking(replied(afterE4()));
  card.poll();
  await settled();
  card.S.moves.push({ ply: 3, uci: "g1f3", san: "Nf3", by: "person" });
  assert.notEqual(card.stateLine(), "Looking ahead…");
  await new Promise((done) => setTimeout(done, 40));
  assert.deepEqual([searches, savedLooks(card), card.LOOKING, card.said], [["d2d4"], [], null, []]);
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

test("a move of the person's that never reached fabrik leaves the board, and the card asks for it again; a move fabrik kept and has no more leaves the board with no such message", async () => {
  const gone = () => ({ version_number: 3, count: 0, status: "playing", moves: [], claude_turn: null });
  const S = afterE4();
  S.moves[0] = { ply: 1, uci: "e2e4", san: "e4", by: "person", unsaved: true };
  const card = cardParts(S);
  card.answer = gone;
  await card.resync();
  assert.deepEqual([card.S.moves.length, card.said], [0, ["Your move wasn't saved. Make it again."]]);
  const kept = afterE4();
  kept.moves[0] = { ply: 1, uci: "e2e4", san: "e4", by: "person", unsaved: false };
  const other = cardParts(kept);
  other.answer = gone;
  await other.resync();
  assert.deepEqual([other.S.moves.length, other.said], [0, []]);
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
  assert.match(card.told(), /The person chooses between taking the move back and playing on\. Position line: Position after 1 move\. White \(you\): Ke1, pawn e4\. Black \(me\): Ke8\. Black to move\.$/);
  card.S.training = false;
  assert.equal(card.stateLine(), "Claude is thinking…", "a rated game never asks");
});

test("in draft mode a marked move never asks, and a poll brings draft mode and a move drafted elsewhere to the card", async () => {
  const S = afterE4();
  Object.assign(S, { training: true, draft: true, claude_turn: { ply: 2, ready_at: new Date(NOW).toISOString(), think_ms: 0 } });
  S.moves[0].mark = "blunder";
  const asks = cardParts(S);
  assert.equal(asks.choosing(), false);
  const twoMoves = afterE4();
  twoMoves.training = true;
  twoMoves.moves.push({ ply: 2, uci: "e7e5", san: "e5", by: "claude", score_cp: 20, lines: [] });
  const card = cardParts(twoMoves), polled = (more) => ({ version_number: 3, count: 2, status: "playing", moves: [], claude_turn: null, ...more });
  const after = async (more) => { card.answer = () => polled(more); card.poll(); await settled(); return [card.S.draft, card.DRAFT?.id ?? null, card.stateLine()]; };
  assert.deepEqual(await after({}), [undefined, null, "Claude played e5. Your move."]);
  assert.deepEqual(await after({ draft_mode: true, draft: null }), [true, null, "Claude played e5. Draft a move."]);
  assert.deepEqual(await after({ draft_mode: true, draft: { id: "d1", uci: "g1f3", graded: false } }), [true, "d1", "Ranking your move…"]);
  assert.deepEqual(card.drafts, [["g1f3", "d1"]]);
  assert.deepEqual(await after({ draft_mode: true, draft: { id: "d1", uci: "g1f3", graded: false } }), [true, "d1", "Ranking your move…"]);
  assert.deepEqual(card.drafts.length, 1, "a draft the card already shows is not drafted again");
  assert.deepEqual(await after({ draft_mode: true, draft: null }), [true, null, "Claude played e5. Draft a move."]);
  assert.deepEqual(await after({ draft_mode: false, draft: null }), [false, null, "Claude played e5. Your move."]);
});

test("a card showing a draft fabrik has kept takes another card's graded draft of another move, keeps a draft of its own that isn't kept yet, and takes nothing while its own draft is being saved", async () => {
  const twoMoves = afterE4();
  Object.assign(twoMoves, { training: true, draft: true });
  twoMoves.moves.push({ ply: 2, uci: "e7e5", san: "e5", by: "claude", score_cp: 20, lines: [] });
  const card = cardParts(twoMoves), theirs = { id: "d2", uci: "d2d4", graded: true };
  const after = async () => { card.answer = () => ({ version_number: 3, count: 2, status: "playing", moves: [], claude_turn: null, draft_mode: true, draft: theirs }); card.poll(); await settled(); return card.DRAFT && [card.DRAFT.uci, card.DRAFT.id]; };
  card.DRAFT = { id: "d1", uci: "g1f3", graded: {} };
  assert.deepEqual(await after(), ["d2d4", "d2"]);
  card.DRAFT = { id: null, uci: "b1c3", graded: null };
  assert.deepEqual(await after(), ["b1c3", null]);
  card.DRAFT = null;
  card.draftSaves = 1;
  assert.equal(await after(), null);
  card.draftSaves = 0;
  assert.deepEqual(await after(), ["d2d4", "d2"]);
  assert.deepEqual(card.drafts, [["d2d4", "d2"], ["d2d4", "d2"]]);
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
  assert.match(guide, /After a training game, a game that counts has 15 minutes each/);
  for (const words of [guide, skill]) assert.doesNotMatch(words, /starts a training game at once/);
  assert.match(guide, /New game opens with Training set, and Start begins it/);
  assert.match(skill, /Then the agent saves its notes on the person, as section 9 says, and assesses how they play, as section 12 says\. It does neither after a training game/);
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

function pageOf(shell, read) {
  const { kit, chess } = readCards(fileURLToPath(new URL("../cards/", import.meta.url)));
  const part = (page) => page.replaceAll("{{product}}", "fabrik").replace("<script>", "<script>/*own*/").split("<script>/*own*/");
  const [kitHead, kitScript] = part(kit), [head, script] = part(chess);
  return `<!doctype html><meta charset="utf-8">${kitHead}${head}<script>${shell}</script><script>(function () {\n${kitScript.replace("</script>", "")}\n${script.replace("</script>", "")}\n})();</script><script>${read}</script>`;
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

async function playedBy(shell, read, within = 90_000) {
  const work = mkdtempSync(join(tmpdir(), "fabrik-chess-")), profile = join(work, "profile");
  writeFileSync(join(work, "page.html"), pageOf(shell, read));
  const chrome = spawn(BROWSER, ["--headless=new", "--mute-audio", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${profile}`, "--allow-file-access-from-files",
    "--disable-features=MacAppCodeSignClone", "--remote-debugging-port=0", "--window-size=900,1300", "--hide-scrollbars", `file://${join(work, "page.html")}`], { stdio: "ignore" });
  try {
    const until = Date.now() + within;
    let socket = null;
    while (!socket && Date.now() < until) {
      await pause(100);
      try {
        const [port] = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n");
        const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page" && t.url.endsWith("page.html"));
        if (target) socket = new WebSocket(target.webSocketDebuggerUrl);
      } catch { socket = null; }
    }
    assert.ok(socket, "Chrome opened no page");
    await new Promise((done, failed) => { socket.addEventListener("open", done); socket.addEventListener("error", failed); });
    const waiting = new Map();
    let asked = 0, out = null;
    socket.addEventListener("message", (e) => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m.result); waiting.delete(m.id); });
    const value = (expression) => new Promise((done) => {
      waiting.set(++asked, (r) => done(r?.result?.value ?? null));
      socket.send(JSON.stringify({ id: asked, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
    });
    while (out === null && Date.now() < until) { await pause(200); out = await value('document.getElementById("out") ? document.getElementById("out").textContent : null'); }
    socket.close();
    assert.ok(out, "the card wrote no result in time");
    return JSON.parse(out);
  } finally {
    chrome.kill();
    if (chrome.exitCode === null) await new Promise((done) => chrome.once("exit", done));
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function shownBy(shell, read) {
  const work = mkdtempSync(join(tmpdir(), "fabrik-chess-"));
  writeFileSync(join(work, "page.html"), pageOf(shell, read));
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
      menu: document.getElementById("fk-acts").offsetHeight > 0, note: (text("cb-note") || "").slice(0, 60), calls: calls.slice(), asks: asks.slice(), told: (reports[reports.length - 1] || "").slice(0, 120) }; }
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

test("New game on the real card asks for the settings first, starts at Start, shows the button busy meanwhile, and sends nothing to the chat", { skip: !BROWSER }, () => {
  const [asked, , , waiting, started] = pressed([["New game", 50], ["Cancel", 50, "New game"], ["New game", 50], ["Start", 50, "New game"], ["New game", 1000, "Hint"]]);
  assert.deepEqual([asked.calls, asked.state], [[], "Claude played pawn to e5. Your move."], "nothing starts until Start is pressed");
  assert.deepEqual([waiting.busy, waiting.state, waiting.calls, waiting.asks], [true, "Setting up the board…", ["card_chess_new"], []]);
  assert.doesNotMatch(started.state, /Setting up/);
  assert.deepEqual([started.calls, started.asks], [["card_chess_new"], []], "a second press while it starts asks for nothing more");
  assert.match(started.told, /^On the chess card, New game was done: The card started a new game, game_id g2/);
});

test("Dashboard and Help draw on the real card, Resign turns red and ends the game at its second press, and none of them sends to the chat", { skip: !BROWSER }, () => {
  const [reading, progress, help, armed, resigned] = pressed([["Dashboard", 50], ["Dashboard", 600], ["Help", 50], ["Resign", 50], ["Resign", 100, "Review the game"]]);
  assert.deepEqual([reading.menu, resigned.menu], [false, false], "the menu is shut in a game and once it ends");
  assert.deepEqual([reading.busy, reading.note, reading.calls], [true, "Your progress Close Reading your progress…", ["card_chess_progress"]]);
  assert.deepEqual([progress.busy, progress.note], [false, "Your progress Close Rating 784 Automatic: your next game is "]);
  assert.match(progress.told, /^On the chess card, Dashboard was done: The card shows the person's chess progress: rating 784/);
  assert.match(help.note, /^How to play Close Drag a piece to its square/);
  assert.deepEqual([armed.armed, armed.calls, armed.state], [true, ["card_chess_progress"], "Claude played pawn to e5. Your move."]);
  assert.deepEqual([resigned.calls, resigned.state], [["card_chess_progress", "card_chess_save"], "Game over. You resigned. Claude won. Your rating is 772."]);
  assert.deepEqual(resigned.asks, []);
});

test("a button drawn again on the real card while its press is at work stays busy, and Resign's line goes when the buttons are drawn again", { skip: !BROWSER }, () => {
  const [, drawnAgain] = pressed([["New game", 50], ["Start", 20], ["Show score", 50, "New game"]]).slice(1);
  assert.deepEqual([drawnAgain.busy, drawnAgain.calls], [true, ["card_chess_new"]]);
  const [asked, disarmed] = pressed([["Resign", 50], ["Show score", 50, "Resign"]]);
  assert.deepEqual([asked.armed, asked.said], [true, "Press Resign again to end the game."]);
  assert.deepEqual([disarmed.armed, disarmed.said, disarmed.calls], [false, "", []]);
});

test("a resignation answered after New game on the real card leaves the new game in play", { skip: !BROWSER }, () => {
  const [, , , started] = pressed([["Resign", 50], ["Resign", 20], ["New game", 20], ["Start", 1500, "Hint"]], { newMs: 300, saveMs: 900 });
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

const ENGINE = new URL("../../../setup/functions/_shared/vendor/stockfish-19.0.2/", import.meta.url);

test("on the real card a drafted move is ranked by the engine and not played, a blunder is marked with Claude's answer to it, and Confirm plays the draft with its score", { skip: !BROWSER }, async () => {
  const wasm = readFileSync(new URL("stockfish-19-lite-single.wasm", ENGINE)), js = readFileSync(new URL("stockfish-19-lite-single.js", ENGINE), "utf8");
  const game = { kind: "game", status: "playing", person_colour: "white", rating: 2500, start_fen: "r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3", side_lines: [], training: true, draft: true, moves: [] };
  const shell = `var heard = {}, reports = [], calls = [], G = { moves: [], mode: true, draft: null, version: 3 };
    function ok(x) { return Promise.resolve({ structuredContent: x }); }
    function seen() { return G.draft ? { id: G.draft.id, uci: G.draft.uci, graded: true } : null; }
    window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
      call: function (tool, args) {
        if (tool === "card_chess_engine") return ok({ part: 0, parts: 1, bytes: ${wasm.length}, wasm: ${JSON.stringify(wasm.toString("base64"))}, js: ${JSON.stringify(js)} });
        if (tool === "card_chess_poll") return ok({ count: G.moves.length, version_number: G.version, status: "playing", now: Date.now(), claude_turn: null, moves: G.moves.slice(args.since_ply), draft_mode: G.mode, draft: seen() });
        calls.push([tool, JSON.parse(JSON.stringify(args))]);
        G.version++;
        if (tool === "card_chess_draft") {
          if (args.clear) G.draft = null;
          if (args.draft) G.draft = { id: "d" + G.version, uci: args.draft.uci };
          return ok({ version_number: G.version, draft_mode: G.mode, draft: seen() });
        }
        if (tool === "card_chess_save") {
          var m = G.moves[args.move.ply - 1];
          if (m) Object.assign(m, args.move); else { m = Object.assign({ by: "person" }, args.move); G.moves.push(m); G.draft = null; }
          return ok({ version_number: G.version, count: G.moves.length, status: "playing", now: Date.now(), last: m });
        }
        if (tool === "card_chess_reply") {
          var r = { ply: args.ply, uci: args.uci, san: args.uci, by: "claude" };
          G.moves.push(r);
          return ok({ version_number: G.version, count: G.moves.length, status: "playing", now: Date.now(), claude_turn: null, moves: [r] });
        }
        return new Promise(function () {}); } };`;
  const read = `var out = [];
    function text(id) { var el = document.getElementById(id); return el && !el.hidden ? el.innerText.replace(/\\s+/g, " ").trim() : null; }
    function press(sq, type) { var r = document.querySelector('[data-sq="' + sq + '"]').getBoundingClientRect(), p = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true };
      document.elementFromPoint(p.clientX, p.clientY).dispatchEvent(new PointerEvent(type, p)); }
    function click(label) { [].slice.call(document.querySelectorAll("#cb-acts button")).filter(function (b) { return b.textContent.trim() === label; })[0].click(); }
    function snap() { out.push({ state: text("cb-state"), draft: text("cb-draft"), buttons: [].slice.call(document.querySelectorAll("#cb-acts button")).map(function (b) { return b.textContent.trim(); }).join("|"),
      marked: [].slice.call(document.querySelectorAll(".cb-sq.draft")).map(function (e) { return e.getAttribute("data-sq") + (e.classList.contains("bad") ? "!" : ""); }).sort().join(","),
      arrows: [].slice.call(document.querySelectorAll(".cb-arrows g")).map(function (g) { return g.getAttribute("class"); }).join(","),
      calls: calls.splice(0), played: G.moves.length, reports: reports.splice(0) }); }
    function when(ready, then) { var timer = setInterval(function () { var is = false; try { is = ready(); } catch (e) { is = false; } if (is) { clearInterval(timer); then(); } }, 100); }
    function graded() { return /Blunder|Mistake|Poor|Good|Best/.test(text("cb-draft") || "") && calls.some(function (c) { return c[1].draft; }) && reports.length > 0; }
    function drag(from, to) { press(from, "pointerdown"); press(to, "pointerup"); }
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(game)}, levels: [{ name: "Expert", rating: 2500 }], now: Date.now() } } });
    when(function () { return text("cb-state") === "Draft a move." && !text("fk-said") && document.querySelector('[data-sq="h5"]'); }, function () {
      drag("h5", "f7");
      when(graded, function () {
        snap(); click("Change");
        when(function () { return !text("cb-draft") && calls.length; }, function () {
          snap(); drag("f1", "c4");
          when(graded, function () {
            snap(); click("Confirm");
            when(function () { return G.moves.length === 2 && /Draft a move\\.$/.test(text("cb-state")) && reports.length > 0; }, function () {
              snap(); var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify(out); document.body.appendChild(p);
            });
          });
        });
      });
    });`;
  const [blunder, changed, fine, confirmed] = await playedBy(shell, read);
  const drafted = (snap) => snap.calls.filter(([tool, args]) => tool === "card_chess_draft" && args.draft).at(-1)?.[1].draft;
  const lost = drafted(blunder), kept = drafted(fine);
  assert.match(blunder.draft, /^Draft: queen takes f7, check Blunder Costs \d+\.\d pawns · \d+(st|nd|rd|th) of 39 Better moves .+ Claude's answers king takes f7 −\d+\.\d$/);
  assert.deepEqual([blunder.state, blunder.buttons, blunder.marked, blunder.arrows, blunder.played], ["Confirm it, or try another move.", "Confirm|Change", "f7!,h5!", "better,reply bad", 0]);
  assert.deepEqual([lost.ply, lost.uci, lost.grade, lost.mark, lost.of, lost.lines[0].uci[0]], [1, "h5f7", "blunder", "blunder", 39, "e8f7"]);
  assert.ok(lost.cost_cp >= 300 && lost.rank > 1 && lost.rank <= 39 && lost.score_cp < -300, JSON.stringify(lost));
  assert.match(blunder.reports.at(-1), /^On the chess card, a draft was done: The person drafted queen takes f7, check and hasn't played it\. The card grades it blunder: costs \d+\.\d pawns, \d+(st|nd|rd|th) of 39 legal moves\. Better moves: .+\. Claude's answers to it: king takes f7, −\d+\.\d\. The board now, after 0 moves\. .* Position line: Position after 0 moves\. .* White to move\.$/);
  assert.deepEqual([changed.state, changed.draft, changed.buttons, changed.marked, changed.arrows, changed.played, changed.calls.map(([tool, args]) => [tool, args.clear])],
    ["Draft a move.", null, "Hint|Redo move|Resign", "", "", 0, [["card_chess_draft", true]]]);
  assert.match(fine.draft, /^Draft: bishop to c4 (Best 1st of 39|Good \d+(st|nd|rd|th) of 39 Better moves? .+) Claude's answers /);
  assert.deepEqual([fine.marked, fine.played, kept.mark, /^(better,)?reply(,reply){0,2}$/.test(fine.arrows), ["best", "good"].includes(kept.grade)], ["c4,f1", 0, undefined, true, true]);
  const [[firstTool, first], ...rest] = confirmed.calls;
  assert.deepEqual([firstTool, first.move.ply, first.move.uci, first.move.mark, first.move.score_cp, first.move.lines], ["card_chess_save", 1, "f1c4", undefined, kept.score_cp, kept.lines]);
  assert.equal(rest[0][0], "card_chess_reply");
  assert.equal(confirmed.calls.some(([tool]) => tool === "card_chess_draft"), false);
  assert.deepEqual([confirmed.played, confirmed.draft, confirmed.buttons, /^Claude played .+\. Draft a move\.$/.test(confirmed.state)], [2, null, "Hint|Redo move|Resign", true]);
  assert.match(confirmed.reports.at(-1), /a move was done: The person played bishop to c4\. Claude played .* White: .*bishop c4.* Position line: Position after 2 moves\. /);
});

function draftCard(game, play, { clearMs = 0, engineRefusals = 0 } = {}) {
  const wasm = readFileSync(new URL("stockfish-19-lite-single.wasm", ENGINE)), js = readFileSync(new URL("stockfish-19-lite-single.js", ENGINE), "utf8");
  const shell = `var heard = {}, reports = [], calls = [], refusals = ${engineRefusals}, G = { moves: ${JSON.stringify(game.moves ?? [])}, mode: true, draft: null, version: 3 };
    function ok(x) { return Promise.resolve({ structuredContent: x }); }
    function later(ms, work) { return new Promise(function (done) { setTimeout(function () { done({ structuredContent: work() }); }, ms); }); }
    function seen() { return G.draft ? { id: G.draft.id, uci: G.draft.uci, graded: true } : null; }
    window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
      call: function (tool, args) {
        if (tool === "card_chess_engine") return refusals-- > 0 ? Promise.resolve({ isError: true, content: [{ type: "text", text: "The chess engine couldn't be fetched: offline. Try again in a minute." }] })
          : ok({ part: 0, parts: 1, bytes: ${wasm.length}, wasm: ${JSON.stringify(wasm.toString("base64"))}, js: ${JSON.stringify(js)} });
        if (tool === "card_chess_poll") return ok({ count: G.moves.length, version_number: G.version, status: "playing", now: Date.now(), claude_turn: null, moves: G.moves.slice(args.since_ply), draft_mode: G.mode, draft: seen() });
        calls.push([tool, JSON.parse(JSON.stringify(args))]);
        if (tool === "card_chess_draft") return later(args.clear ? ${clearMs} : 0, function () {
          G.version++;
          if (args.on !== undefined) G.mode = args.on;
          if (args.clear) G.draft = null;
          if (args.draft) G.draft = { id: "d" + G.version, uci: args.draft.uci };
          return { version_number: G.version, draft_mode: G.mode, draft: seen() };
        });
        return new Promise(function () {}); } };`;
  const read = `var out = [];
    function text(id) { var el = document.getElementById(id); return el && !el.hidden ? el.innerText.replace(/\\s+/g, " ").trim() : null; }
    function press(sq, type) { var r = document.querySelector('[data-sq="' + sq + '"]').getBoundingClientRect(), p = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true };
      document.elementFromPoint(p.clientX, p.clientY).dispatchEvent(new PointerEvent(type, p)); }
    function click(label) { [].slice.call(document.querySelectorAll("#cb-acts button")).filter(function (b) { return b.textContent.trim() === label; })[0].click(); }
    function snap() { out.push({ state: text("cb-state"), said: text("fk-said"), draft: text("cb-draft"), buttons: [].slice.call(document.querySelectorAll("#cb-acts button")).map(function (b) { return b.textContent.trim(); }).join("|"),
      marked: [].slice.call(document.querySelectorAll(".cb-sq.draft")).map(function (e) { return e.getAttribute("data-sq") + (e.classList.contains("bad") ? "!" : ""); }).sort().join(","),
      chosen: [].slice.call(document.querySelectorAll(".cb-sq.chosen")).map(function (e) { return e.getAttribute("data-sq"); }).join(","),
      arrows: [].slice.call(document.querySelectorAll(".cb-arrows g")).map(function (g) { return g.getAttribute("class"); }).join(","),
      calls: calls.splice(0), played: G.moves.length, reports: reports.splice(0) }); }
    function when(ready, then) { var timer = setInterval(function () { var is = false; try { is = ready(); } catch (e) { is = false; } if (is) { clearInterval(timer); then(); } }, 100); }
    function graded() { return /Blunder|Mistake|Poor|Good|Best/.test(text("cb-draft") || "") && calls.some(function (c) { return c[1].draft; }) && reports.length > 0; }
    function drag(from, to) { press(from, "pointerdown"); press(to, "pointerup"); }
    function tap(sq) { press(sq, "pointerdown"); press(sq, "pointerup"); }
    function done() { var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify(out); document.body.appendChild(p); }
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify({ kind: "game", status: "playing", rating: 2500, side_lines: [], training: true, draft: true, moves: [], ...game })}, levels: [{ name: "Expert", rating: 2500 }], now: Date.now() } } });
    ${play}`;
  return playedBy(shell, read);
}
const lastDraft = (snap) => snap.calls.filter(([tool, args]) => tool === "card_chess_draft" && args.draft).at(-1)?.[1].draft;
const ready = `text("cb-state") === "Draft a move." && !text("fk-said") && document.querySelector('[data-sq="a1"]')`;

test("on the real card a draft of black's is graded from black's side: giving the queen away is a blunder, and taking a free pawn is not", { skip: !BROWSER }, async () => {
  const [lost, fine] = await draftCard({ person_colour: "black", start_fen: "rnb1kbnr/pppp1ppp/8/4p3/4P2q/5N2/PPPP1PPP/RNBQKB1R b KQkq - 0 1" }, `
    when(function () { return ${ready}; }, function () {
      drag("h4", "f2");
      when(graded, function () { snap(); click("Change");
        when(function () { return !text("cb-draft") && calls.length; }, function () { calls.splice(0); drag("h4", "e4"); when(graded, function () { snap(); done(); }); });
      });
    });`);
  const kept = lastDraft(lost), keptFine = lastDraft(fine);
  assert.match(lost.draft, /^Draft: queen takes f2, check Blunder Costs \d+\.\d pawns · \d+(st|nd|rd|th) of 39 Better moves .+ Claude's answers king takes f2 /);
  assert.deepEqual([kept.uci, kept.grade, kept.mark, kept.of, kept.rank > 1, kept.cost_cp >= 300, lost.marked], ["h4f2", "blunder", "blunder", 39, true, true, "f2!,h4!"]);
  assert.match(lost.reports.at(-1), /^On the chess card, a draft was done: The person drafted queen takes f2, check and hasn't played it\. The card grades it blunder: costs \d+\.\d pawns, \d+(st|nd|rd|th) of 39 legal moves\. Better moves: .+\. Claude's answers to it: king takes f2, /);
  assert.match(fine.draft, /^Draft: queen takes e4, check (Best|Good) /);
  assert.deepEqual([keptFine.uci, ["best", "good"].includes(keptFine.grade), keptFine.mark, keptFine.cost_cp <= 50, fine.marked], ["h4e4", true, undefined, true, "e4,h4"]);
});

test("on the real card a promotion that mates is drafted as the best move, a move that lets a mate in one go is a mistake marked in red, and a slower mate is said as one", { skip: !BROWSER }, async () => {
  const [[mate, slow], [slower]] = await Promise.all([
    draftCard({ person_colour: "white", start_fen: "6k1/P4ppp/8/8/8/8/8/K7 w - - 0 1" }, `
      when(function () { return ${ready}; }, function () {
        drag("a7", "a8");
        when(graded, function () { snap(); click("Change");
          when(function () { return !text("cb-draft") && calls.length; }, function () { calls.splice(0); drag("a1", "b1"); when(graded, function () { snap(); done(); }); });
        });
      });`),
    draftCard({ person_colour: "white", start_fen: "7k/R7/8/8/8/8/8/1R4K1 w - - 0 1" }, `
      when(function () { return ${ready}; }, function () { drag("b1", "b6"); when(graded, function () { snap(); done(); }); });`),
  ]);
  const mated = lastDraft(mate), missed = lastDraft(slow), delayed = lastDraft(slower);
  assert.deepEqual([mate.draft, mated.uci, mated.grade, mated.rank, mated.cost_cp, mate.marked, mate.arrows], ["Draft: pawn to a8, promoting to a queen, checkmate Best 1st of 7", "a7a8q", "best", 1, 0, "a7,a8", ""]);
  assert.match(slow.draft, /^Draft: king to b1 Mistake Misses a forced mate · \d(st|nd|rd|th) of 7 /);
  assert.deepEqual([missed.uci, missed.grade, missed.mark, missed.rank > 1, slow.marked, slow.arrows.split(",").slice(0, 2).join(",")], ["a1b1", "mistake", "missed", true, "a1!,b1!", "better,reply bad"]);
  assert.match(slower.draft, /^Draft: rook to b6 (Good|Poor) A slower forced mate · \d+(st|nd|rd|th) of 31 /);
  assert.deepEqual([delayed.uci, delayed.grade !== "best", delayed.rank > 1, delayed.cost_cp > 0, slower.marked], ["b1b6", true, true, true, "b1,b6"]);
  assert.match(slower.reports.at(-1), /The card grades it (good|poor): a slower forced mate, \d+(st|nd|rd|th) of 31 legal moves\./);
});

test("on the real card a draft dropped with Change stays dropped while fabrik is still saving that, and the next piece tapped is drafted", { skip: !BROWSER }, async () => {
  const [dropped, again] = await draftCard({ person_colour: "white", start_fen: "r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3" }, `
    when(function () { return ${ready}; }, function () {
      drag("h5", "f7");
      when(graded, function () { calls.splice(0); click("Change"); tap("f1");
        setTimeout(function () { snap(); press("c4", "pointerdown"); press("c4", "pointerup");
          setTimeout(function () { snap(); done(); }, 4000); }, 1300);
      });
    });`, { clearMs: 2500 });
  assert.deepEqual([dropped.draft, dropped.chosen, /Confirm/.test(dropped.buttons), dropped.calls.map(([tool, args]) => [tool, args.clear])], [null, "f1", false, [["card_chess_draft", true]]]);
  assert.match(again.draft, /^Draft: bishop to c4 /);
  assert.deepEqual([again.buttons, lastDraft(again)?.uci, again.played], ["Confirm|Change", "f1c4", 0]);
});

test("on the real card a draft made after the engine could not be fetched is ranked once it can, and one confirmed while it cannot stays a draft and isn't played", { skip: !BROWSER }, async () => {
  const [[before, ranked], [stuck, pressed]] = await Promise.all([
    draftCard({ person_colour: "white", start_fen: "r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3" }, `
      when(function () { return /^Draft a move/.test(text("cb-state") || "") && document.querySelector('[data-sq="a1"]'); }, function () {
        setTimeout(function () { out.push({ before: text("fk-said") }); drag("h5", "f7"); when(graded, function () { snap(); done(); }); }, 1500);
      });`, { engineRefusals: 2 }),
    draftCard({ person_colour: "white", start_fen: "r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3" }, `
      when(function () { return /^Draft a move/.test(text("cb-state") || "") && document.querySelector('[data-sq="a1"]'); }, function () {
        setTimeout(function () { drag("f1", "c4");
          setTimeout(function () { snap(); click("Confirm"); setTimeout(function () { snap(); done(); }, 2500); }, 2500); }, 1500);
      });`, { engineRefusals: 1000 }),
  ]);
  assert.equal(before.before, "Getting the board ready…");
  assert.match(ranked.draft, /^Draft: queen takes f7, check Blunder Costs \d+\.\d pawns · \d+(st|nd|rd|th) of 39 Better moves .+ Claude's answers king takes f7 /);
  assert.deepEqual([lastDraft(ranked).uci, lastDraft(ranked).rank > 1, ranked.said], ["h5f7", true, ""]);
  assert.deepEqual([stuck.said, stuck.draft, stuck.calls], ["The chess engine couldn't be fetched: offline. Try again in a minute.", "Draft: bishop to c4", []]);
  assert.deepEqual([pressed.draft, pressed.played, pressed.calls], ["Draft: bishop to c4", 0, []]);
});

test("on the real card a move is saved before the engine scores it, stays on the board while the engine can't be fetched, and Claude answers once it can", { skip: !BROWSER }, async () => {
  const wasm = readFileSync(new URL("stockfish-19-lite-single.wasm", ENGINE)), js = readFileSync(new URL("stockfish-19-lite-single.js", ENGINE), "utf8");
  const game = { kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", side_lines: [], training: false, draft: false, moves: [] };
  const shell = `var heard = {}, reports = [], calls = [], refused = true, asked = 0, G = { moves: [], version: 3 };
    function ok(x) { return Promise.resolve({ structuredContent: x }); }
    window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
      call: function (tool, args) {
        if (tool === "card_chess_engine") {
          asked++;
          if (refused) return Promise.resolve({ isError: true, content: [{ type: "text", text: "The chess engine couldn't be fetched: it gave HTTP 503. Try again in a minute." }] });
          return ok({ part: 0, parts: 1, bytes: ${wasm.length}, wasm: ${JSON.stringify(wasm.toString("base64"))}, js: ${JSON.stringify(js)} });
        }
        if (tool === "card_chess_poll") return ok({ count: G.moves.length, version_number: G.version, status: "playing", now: Date.now(), claude_turn: null, moves: G.moves.slice(args.since_ply) });
        calls.push([tool, JSON.parse(JSON.stringify(args))]);
        G.version++;
        if (tool === "card_chess_save") {
          var m = G.moves[args.move.ply - 1];
          if (m) Object.assign(m, args.move); else { m = Object.assign({ by: "person" }, args.move); G.moves.push(m); }
          return ok({ version_number: G.version, count: G.moves.length, status: "playing", now: Date.now(), last: m });
        }
        if (tool === "card_chess_reply") {
          var r = { ply: args.ply, uci: args.uci, san: args.uci, by: "claude" };
          G.moves.push(r);
          return ok({ version_number: G.version, count: G.moves.length, status: "playing", now: Date.now(), claude_turn: null, moves: [r] });
        }
        return new Promise(function () {}); } };`;
  const read = `var out = [];
    function text(id) { var el = document.getElementById(id); return el && !el.hidden ? el.innerText.replace(/\\s+/g, " ").trim() : null; }
    function press(sq, type) { var r = document.querySelector('[data-sq="' + sq + '"]').getBoundingClientRect(), p = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true };
      document.elementFromPoint(p.clientX, p.clientY).dispatchEvent(new PointerEvent(type, p)); }
    function snap() { out.push({ state: text("cb-state"), last: [].slice.call(document.querySelectorAll(".cb-sq.last")).map(function (e) { return e.getAttribute("data-sq"); }).sort().join(","),
      calls: calls.splice(0), kept: JSON.parse(JSON.stringify(G.moves)), reports: reports.splice(0), asked: asked }); }
    function when(ready, then) { var timer = setInterval(function () { var is = false; try { is = ready(); } catch (e) { is = false; } if (is) { clearInterval(timer); then(); } }, 100); }
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(game)}, levels: [{ name: "Casual", rating: 900 }], now: Date.now() } } });
    when(function () { return text("cb-state") === "Your move." && document.querySelector('[data-sq="e2"]'); }, function () {
      var before = asked;
      press("e2", "pointerdown"); press("e4", "pointerup");
      when(function () { return calls.length && asked >= before + 2; }, function () {
        snap(); refused = false;
        when(function () { return G.moves.length === 2 && /Your move\\.$/.test(text("cb-state")); }, function () {
          snap(); var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify(out); document.body.appendChild(p);
        });
      });
    });`;
  const [waiting, answered] = await playedBy(shell, read);
  assert.deepEqual(waiting.calls, [["card_chess_save", { move: { ply: 1, uci: "e2e4" }, moved_ms_ago: waiting.calls[0][1].moved_ms_ago, game_id: "g1", pass: "p" }]]);
  assert.ok(waiting.calls[0][1].moved_ms_ago < 1000, JSON.stringify(waiting.calls));
  assert.deepEqual([waiting.state, waiting.last, waiting.kept.map((m) => m.uci), waiting.kept[0].lines], ["Claude is thinking…", "e2,e4", ["e2e4"], undefined]);
  assert.match(waiting.reports.at(-1), /^On the chess card, a move was done: The person played pawn to e4\. The board now, after 1 move\. .* Claude's move comes next\. Position line: Position after 1 move\. .* Black to move\.$/);
  const [scored, reply] = answered.calls;
  assert.deepEqual([scored[0], scored[1].move.ply, scored[1].move.uci, Array.isArray(scored[1].move.lines), scored[1].moved_ms_ago], ["card_chess_save", 1, "e2e4", true, undefined]);
  assert.deepEqual([reply[0], reply[1].ply, answered.kept.length, answered.kept[1].by], ["card_chess_reply", 2, 2, "claude"]);
  assert.match(answered.state, /^Claude played .*\. Your move\.$/);
});

test("the real card asks again for a move whose save fabrik never took; the score of a move taken back while the card scored it is sent once as the score of a kept move, plays no move, and the card doesn't say the move wasn't saved", { skip: !BROWSER }, async () => {
  const wasm = readFileSync(new URL("stockfish-19-lite-single.wasm", ENGINE)), js = readFileSync(new URL("stockfish-19-lite-single.js", ENGINE), "utf8");
  const game = { kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", side_lines: [], training: false, draft: false,
    moves: [{ ply: 1, uci: "e2e4", san: "e4", by: "person", score_cp: 30, lines: [{ uci: ["e7e5"], score_cp: 30 }] }, { ply: 2, uci: "e7e5", san: "e5", by: "claude", score_cp: 20, lines: [{ uci: ["g1f3"], score_cp: 20 }] }] };
  const shell = `var heard = {}, reports = [], calls = [], lost = true, kept = 0, G = { moves: ${JSON.stringify(game.moves)}, version: 3, sides: 0 };
    function ok(x) { return Promise.resolve({ structuredContent: x }); }
    function no(text) { return Promise.resolve({ isError: true, content: [{ type: "text", text: text }] }); }
    window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
      call: function (tool, args) {
        if (tool === "card_chess_engine") return ok({ part: 0, parts: 1, bytes: ${wasm.length}, wasm: ${JSON.stringify(wasm.toString("base64"))}, js: ${JSON.stringify(js)} });
        if (tool === "card_chess_poll") return ok({ count: G.moves.length, version_number: G.version, side_lines: G.sides, status: "playing", now: Date.now(), claude_turn: null, moves: G.moves.slice(args.since_ply) });
        calls.push([tool, JSON.parse(JSON.stringify(args))]);
        if (tool === "card_chess_save") {
          var m = G.moves[args.move.ply - 1];
          if (lost) return no("offline");
          if (args.kept && args.move.ply !== G.moves.length) return no("Ply " + args.move.ply + " isn't the last move any more, so its score isn't saved.");
          G.version++;
          if (m) Object.assign(m, args.move); else { m = Object.assign({ by: "person" }, args.move); G.moves.push(m); }
          if (!args.move.lines) { kept = G.moves.length; setTimeout(function () { G.moves.pop(); G.sides = 1; G.version++; }, 50); }
          return ok({ version_number: G.version, count: G.moves.length, status: "playing", now: Date.now(), last: m });
        }
        return new Promise(function () {}); } };`;
  const read = `function text(id) { var el = document.getElementById(id); return el && !el.hidden ? el.innerText.replace(/\\s+/g, " ").trim() : null; }
    function press(sq, type) { var r = document.querySelector('[data-sq="' + sq + '"]').getBoundingClientRect(), p = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true };
      document.elementFromPoint(p.clientX, p.clientY).dispatchEvent(new PointerEvent(type, p)); }
    function scores() { return calls.filter(function (c) { return c[0] === "card_chess_save" && c[1].move.lines; }); }
    function when(ready, then) { var timer = setInterval(function () { var is = false; try { is = ready(); } catch (e) { is = false; } if (is) { clearInterval(timer); then(); } }, 100); }
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(game)}, levels: [{ name: "Casual", rating: 900 }], now: Date.now() } } });
    var yours = "Claude played pawn to e5. Your move.";
    function knight() { return ["g1", "f3"].filter(function (sq) { return document.querySelector('[data-pc="' + sq + '"]'); }).join(","); }
    when(function () { return text("cb-state") === yours && document.querySelector('[data-sq="g1"]'); }, function () {
      press("g1", "pointerdown"); press("f3", "pointerup");
      when(function () { return text("fk-said") === "Your move wasn't saved. Make it again." && text("cb-state") === yours; }, function () {
        var unsaved = { knight: knight(), saves: calls.splice(0).map(function (c) { return [c[0], c[1].kept, c[1].move.uci]; }) };
        lost = false;
        press("g1", "pointerdown"); press("f3", "pointerup");
        when(function () { return scores().length; }, function () {
          setTimeout(function () {
            var p = document.createElement("p"); p.id = "out";
            p.textContent = JSON.stringify({ unsaved: unsaved, kept: kept, knight: knight(), state: text("cb-state"), said: text("fk-said"), moves: G.moves.length, tools: calls.map(function (c) { return c[0]; }),
              scores: scores().map(function (c) { return [c[1].kept, c[1].move.ply, c[1].move.uci, c[1].moved_ms_ago]; }) });
            document.body.appendChild(p);
          }, 3500);
        });
      });
    });`;
  const seen = await playedBy(shell, read);
  const save = ["card_chess_save", null, "g1f3"];
  assert.deepEqual(seen.unsaved, { knight: "g1", saves: [save, save, save, save] });
  assert.deepEqual({ ...seen, unsaved: null }, { unsaved: null, kept: 3, knight: "g1", state: "Claude played pawn to e5. Your move.", said: "", moves: 2, tools: ["card_chess_save", "card_chess_save"], scores: [[true, 3, "g1f3", null]] });
});

const shownOn = `function text(id) { var el = document.getElementById(id); return el && !el.hidden ? el.innerText.replace(/\\s+/g, " ").trim() : null; }
  function when(ready, then) { var timer = setInterval(function () { var is = false; try { is = ready(); } catch (e) { is = false; } if (is) { clearInterval(timer); then(); } }, 20); }
  function done(out) { var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify(out); document.body.appendChild(p); }`;

test("on the real card neither of two moves that mate is marked, whichever the engine finds first", { skip: !BROWSER }, async () => {
  const wasm = readFileSync(new URL("stockfish-19-lite-single.wasm", ENGINE)), js = readFileSync(new URL("stockfish-19-lite-single.js", ENGINE), "utf8");
  const mated = (from, to) => {
    const game = { kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: "6k1/5ppp/8/8/8/8/5PPP/RR4K1 w - - 0 1", side_lines: [], training: true, moves: [] };
    const shell = `var heard = {}, saves = [], G = { moves: [], version: 3, over: false };
      function ok(x) { return Promise.resolve({ structuredContent: Object.assign({ count: G.moves.length, version_number: G.version, status: G.over ? "checkmate" : "playing", result: G.over ? "1-0" : undefined, now: Date.now(), claude_turn: null }, x) }); }
      window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function () { return Promise.resolve(true); },
        call: function (tool, args) {
          if (tool === "card_chess_engine") return ok({ part: 0, parts: 1, bytes: ${wasm.length}, wasm: ${JSON.stringify(wasm.toString("base64"))}, js: ${JSON.stringify(js)} });
          if (tool === "card_chess_poll") return ok({ moves: G.moves.slice(args.since_ply) });
          if (tool !== "card_chess_save") return new Promise(function () {});
          saves.push(JSON.parse(JSON.stringify(args.move)));
          G.version++; G.over = true;
          G.moves[0] = Object.assign(G.moves[0] || { by: "person", san: "${to === "a8" ? "Ra8#" : "Rb8#"}" }, args.move);
          return ok({ last: G.moves[0] }); } };`;
    return playedBy(shell, `${shownOn}
      function press(sq, type) { var r = document.querySelector('[data-sq="' + sq + '"]').getBoundingClientRect(), p = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, bubbles: true };
        document.elementFromPoint(p.clientX, p.clientY).dispatchEvent(new PointerEvent(type, p)); }
      heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(game)}, now: Date.now() } } });
      when(function () { return text("cb-state") === "Your move." && !text("fk-said") && document.querySelector('[data-sq="a1"]'); }, function () {
        press("${from}", "pointerdown"); press("${to}", "pointerup");
        when(function () { return saves.length === 2 && /Game over/.test(text("cb-state")); }, function () { done({ saves: saves, state: text("cb-state"), marks: document.querySelectorAll(".cb-mark").length }); });
      });`);
  };
  for (const ran of await Promise.all([mated("a1", "a8"), mated("b1", "b8")])) {
    assert.deepEqual([ran.saves[1].score_cp, ran.saves[1].mark, ran.marks, ran.state], [100000, undefined, 0, "Game over. Checkmate. You won."], JSON.stringify(ran.saves));
  }
});

test("a card opened again on an old board plays random legal moves until the game is read, then shows the game and tells Claude the board; a fresh one shows its game at once", { skip: !BROWSER }, async () => {
  const old = inPlay(), now = [...old.moves, { ply: 3, uci: "g1f3", san: "Nf3", by: "person", score_cp: 20, lines: [{ uci: ["b8c6"], score_cp: 20 }] }, { ply: 4, uci: "b8c6", san: "Nc6", by: "claude", score_cp: 20, lines: [{ uci: ["f1c4"], score_cp: 20 }] }];
  const opened = (age, moves) => playedBy(`var heard = {}, reports = [], answered = false; window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
      call: function (tool, args) { if (tool !== "card_chess_poll") return new Promise(function () {});
        return new Promise(function (done) { setTimeout(function () { answered = true; done({ structuredContent: { count: ${moves.length}, version_number: ${moves.length + 1}, status: "playing", now: Date.now(), claude_turn: null, moves: ${JSON.stringify(moves)}.slice(args.since_ply) } }); }, answered ? 20 : 3500); }); } };`, `${shownOn}
    var seen = [], drawn = [], dice = 7;
    Math.random = function () { dice = (dice * 16807) % 2147483647; return dice / 2147483647; };
    function squares() { return [].slice.call(document.querySelectorAll("#cb-board [data-sq]")); }
    function placed() { return squares().map(function (e) { var pc = e.querySelector("svg"); if (!pc) return 0; if (drawn.indexOf(pc.outerHTML) < 0) drawn.push(pc.outerHTML); return drawn.indexOf(pc.outerHTML) + 1; }); }
    function look() { var at = placed(); if (!seen.length || String(seen[seen.length - 1][1]) !== String(at)) seen.push([text("cb-state"), at, document.querySelectorAll(".cb-sq.last").length]); }
    function names() { var of = {}; squares().forEach(function (e, i) { var n = placed()[i]; if (n) { var w = e.getAttribute("aria-label").split(" "); of[n] = w[1] === "white" ? w[2].toUpperCase() : w[2]; } }); return of; }
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(old)}, now: Date.now() - ${age} } } });
    look();
    new MutationObserver(look).observe(document.getElementById("cb-board"), { childList: true });
    when(function () { return answered && /Your move\\.$/.test(text("cb-state")); }, function () { look(); done({ seen: seen, names: names(), state: text("cb-state"), told: reports[reports.length - 1] || "", setting: document.getElementById("cb").classList.contains("setting") }); });`);
  const [stale, fresh] = await Promise.all([opened(60_000, now), opened(0, old.moves)]);
  const placement = (of, at) => Array.from({ length: 8 }, (_, r) => at.slice(r * 8, r * 8 + 8).map((n) => (n ? of[n] : "1")).join("").replace(/1+/g, (ones) => ones.length)).join("/");
  const after = (moves) => { const b = new Chess(); moves.forEach((m) => b.move(m.san)); return b.fen().split(" ")[0]; };
  const boards = stale.seen.map(([state, at, marked]) => [state, placement(stale.names, at), marked]);
  const setting = boards.filter(([state]) => state === "Setting up the board…");
  assert.ok(setting.length >= 3, JSON.stringify(boards));
  assert.deepEqual([setting.length, boards.at(-1)[1]], [boards.length - 1, after(now)], "the old board is never shown");
  for (const [i, [, at, marked]] of setting.entries()) {
    assert.equal(marked, 0);
    if (!i) continue;
    const from = setting[i - 1][1], turn = i % 2 ? "b" : "w";
    const next = ["-", ..."abcdefgh"].flatMap((f) => { try { return new Chess(`${from} ${turn} KQkq ${f === "-" ? "-" : f + (turn === "w" ? 6 : 3)} 0 9`).moves({ verbose: true }).map((m) => m.after.split(" ")[0]); } catch { return []; } });
    assert.ok(next.includes(at), `${from} to ${at} is no legal move`);
  }
  assert.deepEqual([stale.state, stale.setting], ["Claude played knight to c6. Your move.", false]);
  assert.match(stale.told, /Claude played knight to c6\. The board now, after 4 moves\./);
  assert.deepEqual([fresh.seen.length, fresh.seen[0][0], placement(fresh.names, fresh.seen[0][1])], [1, "Claude played pawn to e5. Your move.", after(old.moves)]);
});

test("in draft mode on the real card the draft's box stands in the place of the moves, with the last move played, and the moves come back when it is turned off", { skip: !BROWSER }, async () => {
  const played = (ply, uci, san, by) => ({ ply, uci, san, by, score_cp: 30, lines: [{ uci: ["g1f3"], score_cp: 30 }] });
  const moves = [played(1, "e2e4", "e4", "person"), played(2, "e7e5", "e5", "claude")];
  const boxes = `function boxes() { out.push({ box: text("cb-draftbox"), moves: text("cb-movebox"), follows: document.getElementById("cb-movebox").previousElementSibling.id }); }`;
  const [before, drafted, off] = await draftCard({ person_colour: "white", start_fen: new Chess().fen(), moves }, `${boxes}
    when(function () { return /Draft a move\\.$/.test(text("cb-state")) && !text("fk-said"); }, function () {
      boxes(); drag("g1", "f3");
      when(graded, function () {
        boxes(); click("Change");
        when(function () { return !text("cb-draft") && !G.draft; }, function () {
          document.getElementById("cb-burger").click();
          document.getElementById("cb-set-draft").click();
          when(function () { return text("cb-movebox"); }, function () { boxes(); done(); });
        });
      });
    });`);
  assert.deepEqual(before, { box: "Claude's last move pawn to e5", moves: null, follows: "cb-draftbox" });
  assert.match(drafted.box, /^Claude's last move pawn to e5 Draft: knight to f3 (Best|Good|Poor) /);
  assert.equal(drafted.moves, null);
  assert.equal(off.box, null);
  assert.match(off.moves, /^Moves \(2\) White Black 1\. e4 e5$/);
});

test("on the real card the draft's box and the moves change places while a piece is held", { skip: !BROWSER }, async () => {
  const moves = [{ ply: 1, uci: "e2e4", san: "e4", by: "person", score_cp: 30, lines: [{ uci: ["e7e5"], score_cp: 30 }] }, { ply: 2, uci: "e7e5", san: "e5", by: "claude", score_cp: 30, lines: [{ uci: ["g1f3"], score_cp: 30 }] }];
  const [on, off] = await draftCard({ person_colour: "white", start_fen: new Chess().fen(), moves }, `
    function boxes() { out.push([!!text("cb-draftbox"), !!text("cb-movebox"), document.querySelectorAll(".cb-pc.lifted").length]); }
    when(function () { return /Draft a move\\.$/.test(text("cb-state")) && !text("fk-said"); }, function () {
      press("g1", "pointerdown"); G.mode = false; G.version++;
      when(function () { return /Your move\\.$/.test(text("cb-state")); }, function () {
        boxes(); G.mode = true; G.version++;
        when(function () { return /Draft a move\\.$/.test(text("cb-state")); }, function () { boxes(); done(); });
      });
    });`);
  assert.deepEqual([on, off], [[false, true, 1], [true, false, 1]]);
});

test("on the real card a draft with a long name and its grade stay inside the card", { skip: !BROWSER }, async () => {
  const [fits] = await draftCard({ person_colour: "white", start_fen: "3r2k1/P3Pppp/8/8/8/8/8/K7 w - - 0 1" }, `
    when(function () { return ${ready}; }, function () { drag("e7", "d8"); when(graded, function () {
      var box = document.getElementById("cb-draftbox").getBoundingClientRect(), side = document.querySelector(".cb-side").getBoundingClientRect(), mark = document.querySelector("#cb-draft .cb-mark").getBoundingClientRect();
      out.push({ draft: text("cb-draft"), box: box.right <= side.right + 1, mark: mark.right <= box.right, page: document.documentElement.scrollWidth <= innerWidth }); done(); }); });`);
  assert.deepEqual(fits, { draft: "Draft: pawn takes d8, promoting to a queen, checkmate Best 1st of 15", box: true, mark: true, page: true });
});

test("on the real card a puzzle's answer stays inside its box when the card is narrow", { skip: !BROWSER }, async () => {
  const b = new Chess("6k1/5ppp/8/8/8/8/r4PPP/1R4K1 b - - 0 1"), fen = b.fen();
  b.move("Ra5");
  const asked = b.fen();
  b.move("h3");
  const [fits] = await draftCard({ status: "done", draft: undefined, person_colour: "white", start_fen: fen, moves: [{ ply: 1, uci: "a2a5", san: "Ra5", by: "claude", fen_after: asked }, { ply: 2, uci: "h2h3", san: "h3", by: "person", score_cp: 0, lines: [{ uci: ["b1b8"], mate: 1 }], fen_after: b.fen() }],
    drill: { lesson: "back-rank-mate", position: "x", line: ["a2a5", "b1b8"], name: "Back rank mate", says: "Find the best moves", outcome: { passed: false, moves: 1, why: "missed" }, answer: ["b1b8"], answer_from: asked } }, `
    document.body.style.width = "700px";
    when(function () { return [].slice.call(document.querySelectorAll("#cb-acts button")).some(function (b) { return b.textContent.trim() === "Answer"; }); }, function () { click("Answer"); when(function () { return text("cb-note"); }, function () {
      var right = function (q) { return document.querySelector(q).getBoundingClientRect().right; };
      out.push({ note: text("cb-note"), button: right("#cb-note-close") <= right("#cb-note"), box: right("#cb-note") <= right(".cb-play") + 1 }); done(); }); });`);
  assert.deepEqual(fits, { note: "The answer Back to the game", button: true, box: true });
});

test("on the real card a draft lists the better moves with why, draws the best in green and tells Claude; a best move lists none", { skip: !BROWSER }, async () => {
  const play = (from, to) => `when(function () { return ${ready}; }, function () { drag("${from}", "${to}"); when(graded, function () { snap(); done(); }); });`;
  const after = { person_colour: "black", start_fen: "r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3" };
  const [[hung], [lost], [best]] = await Promise.all([
    draftCard({ person_colour: "white", start_fen: "r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3" }, play("h5", "f7")),
    draftCard(after, play("a7", "a6")),
    draftCard({ person_colour: "white", start_fen: "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1" }, play("a1", "a8")),
  ]);
  const better = lastDraft(hung).better;
  assert.equal(better.length, 3);
  assert.ok(better.every((l, i) => l.uci[0] !== "h5f7" && l.score_cp > lastDraft(hung).score_cp && (!i || better[i - 1].score_cp >= l.score_cp)), JSON.stringify(better));
  assert.match(hung.draft, / Better moves .+ [+−]?\d\.\d \d\.\d pawns better: keeps [789] points of material your move loses.* Claude's answers king takes f7 /);
  assert.deepEqual([hung.arrows.split(",")[0], hung.arrows.split(",").filter((c) => c === "better").length], ["better", 1]);
  assert.match(hung.reports.at(-1), / Better moves: .+, \d\.\d pawns better: keeps [789] points of material your move loses.*\. Claude's answers to it: king takes f7/);
  assert.match(lost.draft, / Better moves .+ Stops the forced mate your move allows\. .*Claude's answers queen takes f7, checkmate /);
  assert.deepEqual([lastDraft(best).grade, lastDraft(best).better, /Better/.test(best.draft), best.arrows], ["best", undefined, false, ""]);
});

test("a card opened again on a game New game left shows the game it went on to, and tells Claude that game's board", { skip: !BROWSER }, async () => {
  const later = { ...inPlay(), moves: [{ ply: 1, uci: "d2d4", san: "d4", by: "person", score_cp: 30, lines: [{ uci: ["d7d5"], score_cp: 30 }] }, { ply: 2, uci: "d7d5", san: "d5", by: "claude", score_cp: 20, lines: [{ uci: ["c2c4"], score_cp: 20 }] }] };
  const ended = { ...inPlay(), status: "resigned", result: "0-1" };
  const shell = `var heard = {}, reports = [], polls = []; window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
    call: function (tool, args) { if (tool !== "card_chess_poll") return new Promise(function () {});
      polls.push([args.game_id, args.shown_at]);
      return Promise.resolve({ structuredContent: { count: 2, version_number: args.game_id === "g2" ? 7 : 4, status: args.game_id === "g2" ? "playing" : "resigned", result: args.game_id === "g2" ? undefined : "0-1", now: Date.now(), claude_turn: null,
        moves: (args.game_id === "g2" ? ${JSON.stringify(later.moves)} : ${JSON.stringify(ended.moves)}).slice(args.since_ply), moved_on: args.shown_at ? { game_id: "g2", version_number: 7, game: ${JSON.stringify(later)}, now: Date.now() } : undefined } }); } };`;
  const ran = await playedBy(shell, `${shownOn}
    var shown = Date.now() - 60000;
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(ended)}, now: shown } } });
    var first = text("cb-state");
    when(function () { return polls.length > 1 && !document.getElementById("cb").classList.contains("setting"); }, function () { done({ first: first, asked: polls[0][1] === shown, polls: polls.map(function (p) { return p[0]; }), state: text("cb-state"), told: reports[reports.length - 1] || "", board: document.querySelector('[data-sq="d4"]').getAttribute("aria-label") }); });`);
  assert.deepEqual([ran.first, ran.asked, ran.polls[0], ran.polls[1], ran.state, ran.board], ["Setting up the board…", true, "g1", "g2", "Claude played pawn to d5. Your move.", "d4 white p"]);
  assert.match(ran.told, /Claude played pawn to d5\. The board now, after 2 moves\. White: .*pawn d4/);
});

const reviewable = () => ({ kind: "game", status: "resigned", result: "0-1", person_colour: "white", rating: 900, training: true, draft: true, start_fen: inPlay().start_fen, side_lines: [], moves: [
  ["e2e4", "e4", 30, ["e7e5"]], ["e7e5", "e5", 30, ["g1f3"]], ["f1c4", "Bc4", 10, ["g8f6"]], ["b8c6", "Nc6", 20, ["g1f3"]], ["d1h5", "Qh5", -20, ["g7g6"]], ["g8f6", "Nf6", null, ["h5f7"]],
  ["d2d3", "d3", -500, ["f6h5"], "missed"], ["g7g6", "g6", 0, ["h5f3"]], ["h5g6", "Qxg6", -700, ["h7g6"], "blunder"], ["f7g6", "fxg6", -700, ["g1f3"]],
].map(([uci, san, cp, line, mark], i) => { const score = cp === null ? { mate: 1 } : { score_cp: cp }; return { ply: i + 1, uci, san, by: i % 2 ? "claude" : "person", ...score, lines: [{ uci: line, ...score }], ...(mark ? { mark } : {}) }; }) });
const AROUND = "8 7 6 5 4 3 2 1 a b c d e f g h", STEPS = "Back Next move Start again", TURN_STEPS = "Replay Back Next move";
const reviewCard = (review, steps, { game = reviewable(), progress = { level: "Casual", rating: 800 } } = {}) => playedBy(`var heard = {}, reports = [], calls = []; window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
    call: function (tool, args) { if (tool === "card_chess_new") calls.push(args);
      if (tool === "card_chess_progress") return Promise.resolve({ structuredContent: { progress: { level: "Automatic", rating: 784, plays_at: "Casual", won: 1, lost: 2, drawn: 0, games: [] } } });
      if (tool !== "card_chess_poll") return new Promise(function () {});
      return Promise.resolve({ structuredContent: { count: ${game.moves.length}, version_number: 3, status: ${JSON.stringify(game.status)}, result: ${JSON.stringify(game.result)}, now: Date.now(), claude_turn: null, moves: ${JSON.stringify(game.moves)}.slice(args.since_ply) } }); } };`, `${shownOn}
    function button(label) { return [].slice.call(document.querySelectorAll("button")).filter(function (b) { return b.textContent.trim() === label; })[0]; }
    function moments() { return [].slice.call(document.querySelectorAll(".cb-moments li")).map(function (li) { return { said: li.innerText.replace(/\\s+/g, " ").trim(), pieces: li.querySelectorAll(".cb-pc").length, arrows: [].slice.call(li.querySelectorAll(".cb-arrows g")).map(function (g) { return g.getAttribute("class") || "best"; }) }; }); }
    function play() { return document.querySelector(".cb-play").offsetHeight > 0; }
    var shown = Date.now();
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(game)}, now: shown, review: ${JSON.stringify(review)}, progress: ${JSON.stringify(progress)},
      levels: [{ name: "Casual", rating: 900 }, { name: "Club", rating: 1400 }] } } });
    ${steps}`);

const turnOf = `function turn() { var t = document.querySelector(".cb-turn"); return !t ? null : { said: t.innerText.replace(/\\s+/g, " ").trim(), pieces: t.querySelectorAll(".cb-pc").length, arrows: [].slice.call(t.querySelectorAll(".cb-arrows g")).map(function (g) { return g.getAttribute("class") || "best"; }), words: t.querySelector(".cb-words").textContent }; }`;

test("a review on the real card shows one board at a time with Claude's words beside it, whole at 280 pixels high, and steps through the best line with the move bordered", { skip: !BROWSER }, async () => {
  const words = (n) => `${n} `.repeat(120).trim();
  const ran = await reviewCard([{ ply: 9, words: words(1) }, { ply: 6, words: words(2) }, { ply: 7 }], `${turnOf}
    function tall() { return Math.ceil(document.documentElement.getBoundingClientRect().height); }
    function beside() { var b = document.querySelector(".cb-mini").getBoundingClientRect(), w = document.querySelector(".cb-words").getBoundingClientRect(); return w.left >= b.right && w.top >= b.top && w.bottom <= b.bottom; }
    function inside() { var t = document.querySelector(".cb-turn").getBoundingClientRect(); return [].slice.call(document.querySelectorAll(".cb-told, .cb-told > *, .cb-steps button")).every(function (e) { return e.getBoundingClientRect().right <= t.right + 1; }); }
    var tall1 = tall(), seen = [turn()], next, again; document.body.style.width = "512px"; var tall2 = tall(), side = beside() && inside(); document.body.style.width = "";
    button("Move 3, mine").click(); seen.push(turn()); button("Move 4").click(); seen.push(turn());
    function look() { var t = document.querySelector(".cb-turn"); return { said: t.querySelector(".cb-said").innerText, off: [].slice.call(t.querySelectorAll(".cb-steps button")).map(function (b) { return b.disabled; }), arrows: turn().arrows,
      squares: [].slice.call(t.querySelectorAll(".cb-mini i.from, .cb-mini i.to")).map(function (i) { return [i.className.trim(), [].indexOf.call(i.parentNode.querySelectorAll("i"), i), getComputedStyle(i).boxShadow !== "none"]; }) }; }
    button("Next move").click(); next = look(); button("Back").click(); again = look();
    var whole = play(); button("Open game").click();
    done({ tall: [tall1, tall2], side: side, seen: seen, next: next, again: again, play: [whole, play()], left: turn() });`);
  const around = `Move 5 Move 3, mine Move 4 Open game ${AROUND}`;
  assert.ok(ran.tall.every((h) => h > 200 && h <= 280), JSON.stringify(ran.tall));
  assert.equal(ran.side, true);
  assert.deepEqual(ran.seen, [
    { said: `${around} Blunder 7.0 pawns lost queen takes g6 queen to f3 ${words(1)} ${TURN_STEPS}`, pieces: 32, arrows: ["best", "played"], words: words(1) },
    { said: `${around} Allowed a forced mate knight to f6 pawn to g6 ${words(2)} ${TURN_STEPS}`, pieces: 32, arrows: ["best", "played"], words: words(2) },
    { said: `${around} Missed chance Mate in 1 pawn to d3 queen takes f7 ${TURN_STEPS}`, pieces: 32, arrows: ["best", "played"], words: "" },
  ]);
  assert.deepEqual(ran.next, { said: "You: queen takes f7, checkmate", off: [false, false, true, false], arrows: [], squares: [["to", 13, true], ["from", 31, true]] });
  assert.deepEqual([ran.again.off, ran.again.arrows, ran.again.squares], [[false, true, false, false], ["best", "played"], []]);
  assert.deepEqual([ran.play, ran.left], [[false, true], null]);
});

test("Review the game on the real card shows a board for the turning point and each marked move, and New game is filled in from the last game", { skip: !BROWSER }, async () => {
  const ran = await reviewCard(undefined, `button("Review the game").click();
    when(function () { return moments().length; }, function () {
      var seen = { moments: moments().map(function (m) { return m.said; }), play: play() };
      button("New game").click();
      var level = document.getElementById("cb-new-level"), train = document.getElementById("cb-new-training"), draft = document.getElementById("cb-new-draft");
      function on(b) { return b.getAttribute("aria-checked") === "true"; }
      seen.filled = [document.getElementById("cb-new").open, level.querySelector("small").textContent, on(train), on(draft)];
      train.click(); seen.trainingOff = [on(train), on(draft)];
      draft.click(); seen.draftOn = [on(train), on(draft)];
      level.click(); document.querySelector('#cb-new-levels [data-level="Club"]').click(); seen.picked = [level.querySelector("small").textContent, document.getElementById("cb-new-levels").offsetHeight]; button("Start").click();
      when(function () { return calls.length; }, function () { seen.sent = Object.assign({}, calls[0], { shown_at: calls[0].shown_at === shown }); done(seen); });
    });`);
  assert.deepEqual([ran.moments, ran.play], [[`1. Move 4, mate in 1 Turning point, missed chance You played: pawn to d3 You missed: queen takes f7 ${AROUND} Your turn ${STEPS}`, `2. Move 5, 7.0 pawns lost Blunder You played: queen takes g6 Best: queen to f3 ${AROUND} Your turn ${STEPS}`], true]);
  assert.deepEqual([ran.filled, ran.trainingOff, ran.draftOn, ran.picked], [[true, "Casual", true, true], [false, false], [true, true], ["Club", 0]]);
  assert.deepEqual(ran.sent, { game_id: "g1", pass: "p", shown_at: true, level: "Club", training: true, draft: true });
});

const stubVoice = (ends) => `var spoken = []; window.SpeechSynthesisUtterance = function (t) { this.text = t; };
    Object.defineProperty(window, "speechSynthesis", { value: { getVoices: function () { return [{ name: "Zarvox", lang: "en-US", localService: true, default: true }, { name: "Far", lang: "en-GB", localService: false }, { name: "Near", lang: "en-GB", localService: true }]; },
      cancel: function () {}, speak: function (u) { spoken.push((u.voice && u.voice.name) + ": " + u.text); setTimeout(function () { ${ends} }, 50); } } });`;
const narratable = () => { const g = reviewable(); g.moves[7].lines = [{ uci: ["h5f3", "f8g7", "g1e2", "e8g8"], score_cp: 0 }]; return g; };
const NARRATED = [{ ply: 9, words: "You took on g6.", steps: ["Queen to f3 is safe.", "Bishop to g7 guards my knight."] }, { ply: 7 }];

test("Replay on the real card plays each step of the best line, its sentence on the card and read by a voice kept on the computer, and stops at the last step, on Stop, and when the card moves on", { skip: !BROWSER }, async () => {
  const ran = await reviewCard(NARRATED, `${turnOf} ${stubVoice("u.onstart(); u.onend();")}
    function at() { return [document.querySelector(".cb-said").textContent, turn().words, document.querySelector(".cb-replay").textContent]; }
    var seen = [], last = "", timer = setInterval(function () { var now = JSON.stringify(at()); if (now !== last) { last = now; seen.push(JSON.parse(now)); } }, 20);
    document.querySelector(".cb-replay").click();
    when(function () { return seen.length > 2 && document.querySelector(".cb-replay").textContent === "Replay"; }, function () { clearInterval(timer);
      var whole = spoken.splice(0); document.querySelector(".cb-replay").click(); document.querySelector(".cb-replay").click(); var stopped = spoken.splice(0);
      button("Move 4").click(); document.querySelector(".cb-replay").click(); button("Move 5").click();
      setTimeout(function () { done({ seen: seen, whole: whole, stopped: stopped, left: spoken, end: at() }); }, 900); });`, { game: narratable() });
  const lines = ["You took on g6.", "Queen to f3 is safe.", "Bishop to g7 guards my knight."];
  assert.deepEqual(ran.seen.slice(0, 3), [["Your turn", lines[0], "Stop"], ["You: queen to f3", lines[1], "Stop"], ["Me: bishop to g7", lines[2], "Stop"]]);
  assert.deepEqual(ran.whole, lines.map((l) => `Near: ${l}`));
  assert.deepEqual([ran.stopped, ran.left, ran.end], [[`Near: ${lines[0]}`], ["Near: The best move was queen takes f7."], ["Your turn", lines[0], "Replay"]]);
});

test("a review of twelve moves on a narrow real card shows part of the next move's button after each press, so every move can be reached by pressing", { skip: !BROWSER }, async () => {
  const game = reviewable(), ran = await reviewCard(game.moves.map((m) => ({ ply: m.ply, words: "One." })), `document.body.style.width = "512px"; button("Move 1").click();
    function tabs() { return [].slice.call(document.querySelectorAll(".cb-tabs button")); }
    var shown = []; for (var i = 1; i < tabs().length; i++) { var t = tabs()[i], r = t.getBoundingClientRect(), row = t.parentNode.getBoundingClientRect(); shown.push(Math.min(r.right, row.right) - Math.max(r.left, row.left) > 8); t.click(); }
    done({ shown: shown, last: tabs()[i - 1].getAttribute("aria-selected") });`, { game });
  assert.deepEqual(ran, { shown: Array(9).fill(true), last: "true" });
});

test("a replay never sends its words to a voice that isn't kept on the computer, and a voice turned off mid-sentence leaves the subtitle up long enough to read", { skip: !BROWSER }, async () => {
  const far = stubVoice("").replace(/, \{ name: "Near"[^}]*\}/, ""), cut = stubVoice("u.onstart();").replace("cancel: function () {}", "cancel: function () { if (window.now) window.now.onend(); }").replace("speak: function (u) {", "speak: function (u) { window.now = u;");
  const steps = (voice, then) => `${turnOf} ${voice} var from = Date.now(); document.querySelector(".cb-replay").click(); ${then}
    when(function () { return turn().words === "Queen to f3 is safe."; }, function () { done({ ms: Date.now() - from, spoken: spoken }); });`;
  const [remote, off] = await Promise.all([reviewCard(NARRATED, steps(far, ""), { game: narratable() }), reviewCard(NARRATED, steps(cut, 'setTimeout(function () { document.querySelector(".cb-sound").click(); }, 300);'), { game: narratable() })]);
  assert.deepEqual([remote.spoken, off.spoken], [[], ["Near: You took on g6."]]);
  assert.ok(remote.ms >= 2100 && off.ms >= 2100, JSON.stringify([remote, off]));
});

test("the large board's pieces slide for 450 milliseconds on the real card, not as slowly as a review's replay", { skip: !BROWSER }, async () => {
  const slides = `[].slice.call(document.getAnimations()).filter(function (a) { return a.effect.target && a.effect.target.matches("#cb-board .sliding"); })`;
  const ran = await playedBy(`window.card = { name: "chess", on: function () {}, ask: function () { return Promise.resolve(true); }, report: function () { return Promise.resolve(true); }, call: function () { return new Promise(function () {}); } };`,
    `${shownOn} when(function () { return ${slides}.length; }, function () { done(${slides}[0].effect.getTiming().duration); });`);
  assert.equal(ran, 450);
});

test("a replay with its sound off, or with a voice that never starts, keeps each subtitle up long enough to read", { skip: !BROWSER }, async () => {
  const steps = (off) => `${turnOf} ${stubVoice("u.onend();")} var from = Date.now(); ${off ? 'document.querySelector(".cb-sound").click();' : ""} document.querySelector(".cb-replay").click();
    when(function () { return turn().words === "Queen to f3 is safe."; }, function () { done({ ms: Date.now() - from, spoken: spoken.length, sound: document.querySelector(".cb-sound").getAttribute("aria-pressed") }); });`;
  const [quiet, silent] = await Promise.all([reviewCard(NARRATED, steps(true), { game: narratable() }), reviewCard(NARRATED, steps(false), { game: narratable() })]);
  assert.ok(quiet.ms >= 2100 && silent.ms >= 2100, JSON.stringify([quiet, silent]));
  assert.deepEqual([quiet.spoken, quiet.sound, silent.sound], [0, "false", "true"]);
  assert.ok(silent.spoken >= 1);
});

test("Open game on a real card that shows a review brings back the game with its menu, Dashboard and Help, and the card doesn't ask Claude for the review again", { skip: !BROWSER }, async () => {
  const steps = `${turnOf} function seen(id) { var el = document.getElementById(id); return el.offsetHeight > 0; }
    function look() { return [seen("cb-note") && text("cb-note").slice(0, 24), seen("cb-board"), seen("cb-burger"), !!turn()]; }
    var out = [look()]; if (button("Open game")) button("Open game").click(); button("Help").click(); out.push(look());
    button("Dashboard").click();
    when(function () { return /Rating 784/.test(text("cb-note") || "") && reports.length > 1; }, function () {
      out.push(look()); document.querySelector("#cb-note .cb-note-head button").click(); out.push(look());
      button("Review the game").click();
      when(function () { return /Review the game was done/.test(reports[reports.length - 1]); }, function () { done({ out: out, told: reports[reports.length - 1] }); }); });`;
  const [review, over] = await Promise.all([reviewCard([{ ply: 7, words: "Mate was there." }], steps), reviewCard(undefined, steps)]);
  assert.deepEqual(review.out, [[false, false, false, true], ["How to play Close Drag a", true, true, false], ["Your progress Close Rati", true, true, false], [false, true, true, false]]);
  assert.match(review.told, /The game is over\. Position line: /);
  assert.match(over.told, /The game is over\. If you haven't reviewed it, review it now without being asked/);
});

test("the real card's review never says a move that mates missed one: another checkmate says so, a slower mate is called slower, and neither is the turning point", { skip: !BROWSER }, async () => {
  const start_fen = "7k/5ppp/8/8/8/8/5PPP/RR4K1 b - - 0 1", scored = (ply, uci, san, by, score, line) => ({ ply, uci, san, by, ...score, lines: line ? [{ uci: line, ...score }] : [] });
  const opened = scored(1, "h8g8", "Kg8", "claude", { mate: 1 }, ["b1b8"]);
  const other = { ...reviewable(), start_fen, status: "checkmate", result: "1-0", moves: [opened, scored(2, "a1a8", "Ra8#", "person", { score_cp: 100000 })] };
  const slow = { ...reviewable(), start_fen, result: "1-0", moves: [opened, scored(2, "h2h3", "h3", "person", { mate: 3 }, ["f7f6"])] };
  const steps = `${turnOf} var t = turn(), first = [document.querySelector(".cb-cost").innerText.trim(), document.querySelector(".cb-key").innerText.replace(/\\s+/g, " ").trim(), t.arrows]; document.getElementById("cb-review-close").click(); button("Review the game").click();
    when(function () { return text("cb-review"); }, function () { done({ first: first, own: text("cb-review") }); });`;
  const [mated, slower] = await Promise.all([reviewCard([{ ply: 2 }], steps, { game: other }), reviewCard([{ ply: 2 }], steps, { game: slow })]);
  assert.deepEqual(mated.first, ["Checkmate", "rook to a8", ["played"]]);
  assert.deepEqual(slower.first, ["A slower mate", "pawn to h3 rook to b8", ["best", "played"]]);
  for (const own of [mated.own, slower.own]) assert.match(own, /with 0 blunders and 0 missed chances\. You kept within half a pawn of my best move all game\.$/);
});

test("New game on a real card with no progress yet reads it first, so the level kept is filled in, and its box opens near the top of a long card", { skip: !BROWSER }, async () => {
  const ran = await reviewCard(undefined, `document.body.style.minHeight = "4000px"; button("New game").click();
    when(function () { return document.getElementById("cb-new").open; }, function () {
      var seen = { level: document.querySelector("#cb-new-level small").textContent, top: document.getElementById("cb-new").getBoundingClientRect().top }; button("Start").click();
      when(function () { return calls.length; }, function () { seen.sent = calls[0].level; done(seen); }); });`, { progress: null });
  assert.deepEqual(ran, { level: "Automatic", top: 72, sent: "Automatic" });
});

test("Explain on the real card names each arrow by the colour it is drawn in", { skip: !BROWSER }, async () => {
  const ran = await reviewCard(undefined, `document.querySelector(".cb-explain").click(); done({ note: text("cb-note"), arrows: [].slice.call(document.querySelectorAll("#cb-board .cb-arrows g, .cb-left .cb-arrows g")).map(function (g) { return g.getAttribute("class") || "best"; }).filter(function (c, i, all) { return all.indexOf(c) === i; }) });`);
  assert.match(ran.note, /The green arrow is the best move; the dashed orange arrow, the move played\.$/);
  assert.deepEqual(ran.arrows, ["best", "played"]);
});

test("the real card keeps its settings, Dashboard and Help in a menu that opens from its button, in a game and after one, and closes at a choice, a press outside or Escape", { skip: !BROWSER }, async () => {
  const steps = `var menu = document.getElementById("cb-menu"), acts = menu.querySelectorAll("#fk-acts button"), burger = document.getElementById("cb-burger"), out = [];
    function see() { out.push([menu.offsetHeight > 0, burger.getAttribute("aria-expanded")]); }
    var labels = [].slice.call(acts).map(function (b) { return b.textContent.trim(); }), icons = [].slice.call(acts).every(function (b) { return b.querySelector("svg"); });
    see(); burger.click(); see(); button("Help").click(); see();
    burger.click(); document.getElementById("cb-title").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); see();
    burger.click(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); see();
    done({ labels: labels, icons: icons, out: out, focused: document.activeElement === burger });`;
  const over = await reviewCard(undefined, steps), shut = [false, "false"];
  assert.deepEqual(over, { labels: ["New game", "Lessons", "Review the game", "Dashboard", "Help"], icons: true, out: [shut, [true, "true"], shut, shut, shut], focused: true });
});

const settingsCard = (game, steps, progress = { level: "Automatic", rating: 784, plays_at: "Casual", next_game_rating: 784 }) => playedBy(`var heard = {}, reports = [], calls = []; window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
    call: function (tool, args) { if (tool === "card_chess_engine") return new Promise(function () {});
      if (tool === "card_chess_poll") return Promise.resolve({ structuredContent: { count: ${game.moves.length}, version_number: 3, status: ${JSON.stringify(game.status)}, now: Date.now(), claude_turn: null, moves: ${JSON.stringify(game.moves)}.slice(args.since_ply) } });
      if (tool === "card_chess_progress") return window.keptNow ? Promise.resolve({ structuredContent: { progress: window.keptNow } }) : new Promise(function () {});
      calls.push([tool, args]);
      if (tool === "card_chess_coach") return window.coachFails ? Promise.reject(new Error("No answer came.")) : Promise.resolve({ structuredContent: { progress: { level: "Automatic", rating: 784, plays_at: "Casual", next_game_rating: 784, coach: args.on } } });
      if (tool === "card_chess_level") return Promise.resolve({ structuredContent: { progress: { level: args.level, rating: 784, plays_at: args.level, next_game_rating: 1400 } } });
      if (tool === "card_chess_draft") return Promise.resolve({ structuredContent: { version_number: 4, count: ${game.moves.length}, draft_mode: args.on, draft: null } });
      return new Promise(function () {}); } };`, `${shownOn}
    function el(id) { return document.getElementById(id); }
    function set() { return ["cb-set-training", "cb-set-draft", "cb-set-score"].map(function (id) { return el(id).getAttribute("aria-checked"); }); }
    function list() { return [].slice.call(document.querySelectorAll("#cb-levels button")).map(function (b) { return b.innerText.replace(/\\s+/g, " ").trim(); }); }
    function esc() { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return [el("cb-levels").offsetHeight > 0, el("cb-menu").offsetHeight > 0, document.activeElement.id]; }
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(game)}, now: Date.now(), progress: ${JSON.stringify(progress)}, levels: [{ name: "Casual", rating: 900 }, { name: "Club", rating: 1400 }] } } });
    ${steps}`);

test("the real card shows no line about the mode in a game, and its menu holds the level, training, draft and the score as settings", { skip: !BROWSER }, async () => {
  const ran = await settingsCard({ ...inPlay(), rating: 1400 }, `var seen = { line: el("cb-sub").offsetHeight }; el("cb-burger").click();
    seen.level = el("cb-set-level").innerText.replace(/\\s+/g, " ").trim(); seen.set = set(); el("cb-set-score").click(); seen.score = [set()[2], el("cb-menu").offsetHeight > 0];
    el("cb-set-level").click(); seen.about = document.querySelector("#cb-levels p").textContent; seen.list = list(); seen.esc = [esc(), esc()];
    el("cb-burger").click(); el("cb-set-level").click(); document.querySelector('#cb-levels [data-level="Club"]').click();
    when(function () { return /next game/.test(text("fk-said")); }, function () {
      seen.said = text("fk-said"); seen.shut = el("cb-menu").offsetHeight; seen.kept = el("cb-set-level").querySelector("small").textContent; seen.calls = calls; done(seen); });`);
  assert.deepEqual(ran, { line: 0, level: "Level Automatic", set: ["false", "false", "true"], score: ["false", true], about: "This game is at Club.", list: ["Automatic 784 ✓", "Casual 900", "Club 1400"],
    esc: [[false, true, "cb-set-level"], [false, false, "cb-burger"]], said: "Your next game is at Club.", shut: 0, kept: "Club", calls: [["card_chess_level", { game_id: "g1", level: "Club", pass: "p" }]] });
});

test("Training and Draft in the real card's menu open New game filled in for a game that counts, and Draft switches at once in a training game", { skip: !BROWSER }, async () => {
  const box = `function box() { return [el("cb-new").open, el("cb-new-training").getAttribute("aria-checked"), el("cb-new-draft").getAttribute("aria-checked")]; }`;
  const [counts, training] = await Promise.all([settingsCard(inPlay(), `${box} var seen = {}; el("cb-burger").click(); el("cb-set-training").click(); seen.training = box(); el("cb-new-cancel").click(); seen.cancelled = [box()[0], set()[0], calls.length];
      el("cb-burger").click(); el("cb-set-draft").click(); seen.draft = box(); el("cb-new-start").click(); when(function () { return calls.length; }, function () { seen.sent = [calls[0][0], calls[0][1].training, calls[0][1].draft, calls[0][1].level]; done(seen); });`),
    settingsCard({ ...inPlay(), training: true, draft: false }, `${box} el("cb-burger").click(); el("cb-set-draft").click(); var at = set()[1];
      when(function () { return /Draft mode is on/.test(text("fk-said")); }, function () { done({ at: at, box: box()[0], open: el("cb-menu").offsetHeight > 0, sent: [calls[0][0], calls[0][1].on] }); });`)]);
  assert.deepEqual(counts, { training: [true, "true", "false"], cancelled: [false, "false", 0], draft: [true, "true", "true"], sent: ["card_chess_new", true, true, "Automatic"] });
  assert.deepEqual(training, { at: "true", box: false, open: true, sent: ["card_chess_draft", true] });
});

test("Coach in the real card's menu turns on at once, shows the button busy, is kept, sends nothing to the chat and fills in New game; when it can't be saved it goes back", { skip: !BROWSER }, async () => {
  const at = `function coach() { var b = el("cb-set-coach"); return [b.getAttribute("aria-checked"), b.getAttribute("aria-busy"), text("fk-said")]; } var asks = 0; window.card.ask = function () { asks++; return Promise.resolve(true); };`;
  const [on, fails, toldElsewhere] = await Promise.all([settingsCard(inPlay(), `${at} var seen = {}; el("cb-burger").click(); seen.before = coach().slice(0, 2); el("cb-set-coach").click(); seen.pressed = coach(); el("cb-set-coach").click();
      when(function () { return /Coach is on/.test(text("fk-said")); }, function () { setTimeout(function () { seen.after = coach(); seen.open = el("cb-menu").offsetHeight > 0; seen.calls = calls.slice(); seen.asks = asks; seen.told = reports.filter(function (r) { return /Coach is on/.test(r); }).length;
        el("cb-set-training").click(); seen.box = [el("cb-new").open, el("cb-new-coach").getAttribute("aria-checked")]; el("cb-new-coach").click(); el("cb-new-start").click();
        when(function () { return calls.length > 1; }, function () { seen.sent = [calls[1][0], calls[1][1].coach]; done(seen); }); }, 50); });`),
    settingsCard(inPlay(), `${at} window.coachFails = true; el("cb-burger").click(); el("cb-set-coach").click(); when(function () { return /No answer came/.test(text("fk-said")); }, function () { setTimeout(function () { done(coach()); }, 50); });`),
    settingsCard(inPlay(), `${at} window.keptNow = { level: "Automatic", rating: 784, plays_at: "Casual", next_game_rating: 784, coach: true }; var first = coach()[0]; el("cb-burger").click(); when(function () { return coach()[0] === "true"; }, function () { done([first, calls.length]); });`)]);
  assert.deepEqual(on, { before: ["false", null], pressed: ["true", "true", "Turning Coach on…"], after: ["true", null, "Coach is on."], open: true, calls: [["card_chess_coach", { on: true, pass: "p" }]], asks: 0, told: 1, box: [true, "true"], sent: ["card_chess_new", false] });
  assert.deepEqual(fails, ["false", null, "No answer came."]);
  assert.deepEqual(toldElsewhere, ["false", 0], "opening the menu shows a switch the person turned on by asking Claude");
});

test("the card sends the starting position's lines with the person's first move only", () => {
  const code = /\nfunction withStart\([^\n]*\n/.exec(readFileSync(CHESS_HTML, "utf8"))[0], lines = [{ uci: ["e2e4"], score_cp: 30 }];
  const made = (startLines) => vm.runInNewContext(`${code}[withStart(1, {}), withStart(3, {})]`, { startLines });
  assert.deepEqual(plain(made(lines)), [{ start_lines: lines }, {}]);
  assert.deepEqual(plain(made(null)), [{}, {}]);
});

test("the real card gives the score as one number above its bar, from the person's side, and stops at 10 so a forced mate is never told", { skip: !BROWSER }, async () => {
  const scored = (score, colour = "white") => ({ ...inPlay(), person_colour: colour, moves: inPlay().moves.map(({ score_cp, ...m }) => ({ ...m, ...score })) });
  const look = `var n = el("cb-score").getBoundingClientRect(), bar = el("cb-eval").getBoundingClientRect(), board = el("cb-board").getBoundingClientRect();
    done({ score: text("cb-score"), heard: el("cb-score").getAttribute("aria-label"), above: n.bottom <= bar.top && n.top >= 0 && n.left >= 0 && n.right <= board.left, level: Math.abs(bar.top - board.top) <= 1, aside: /ahead|Level/.test(document.querySelector(".cb-side").innerText) });`;
  const shown = await Promise.all([[{ score_cp: 67 }], [{ score_cp: 67 }, "black"], [{ score_cp: -3 }], [{ score_cp: -1240 }], [{ mate: 2 }]].map(([score, colour]) => settingsCard(scored(score, colour), look)));
  assert.deepEqual(shown.map((s) => s.score), ["+0.7", "−0.7", "0.0", "−10", "+10"]);
  assert.deepEqual(shown.map((s) => s.heard), ["Score: You're slightly ahead, 0.7 pawns from your side", "Score: Claude is slightly ahead, minus 0.7 pawns from your side", "Score: Level, 0.0 pawns from your side", "Score: Claude is winning, minus 10 or more pawns from your side", "Score: You're winning"]);
  for (const s of shown) assert.deepEqual([s.above, s.level, s.aside], [true, true, false]);
});

test("the real card's menu holds no settings until it has a game, nor after an error, and pressing it then fails nothing", { skip: !BROWSER }, async () => {
  const ran = await playedBy(`var heard = {}, errors = [], calls = []; window.addEventListener("error", function (e) { errors.push(e.message); });
    window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function () { return Promise.resolve(true); }, call: function (tool) { calls.push(tool); return new Promise(function () {}); } };`, `${shownOn}
    function menu() { document.getElementById("cb-burger").click(); var shown = text("cb-menu"); [].slice.call(document.querySelectorAll("#cb-set button")).filter(function (b) { return b.offsetHeight; }).forEach(function (b) { b.click(); }); document.getElementById("cb-burger").click(); return shown; }
    when(function () { return heard["ui/notifications/tool-result"] && text("cb-state"); }, function () {
      var early = menu(); heard["ui/notifications/tool-result"]({ isError: true, content: [{ type: "text", text: "Sign in again." }] }); done([early, menu(), errors, calls]); });`);
  assert.deepEqual(ran, ["Dashboard Help", "Dashboard Help", [], []]);
});

test("the real card's level lists take the focus and the arrow keys, and no choice, close or redraw in the menu or New game loses the focus", { skip: !BROWSER }, async () => {
  const keys = `function at() { var a = document.activeElement; return a.id || a.dataset.level || a.textContent.trim(); }
    function key(k) { document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); return at(); }
    function walk(row, list) { el(row).focus(); el(row).click(); return [at(), key("ArrowDown"), key("End"), key("ArrowDown"), key("ArrowUp"), key("Home"), key("Tab"), el(list).offsetHeight]; }`;
  const [counts, training] = await Promise.all([settingsCard(inPlay(), `${keys} var seen = {}; el("cb-burger").click(); seen.menu = walk("cb-set-level", "cb-levels");
      var fresh = document.querySelector("#fk-acts button"); fresh.focus(); el("cb-set-score").click(); seen.redrawn = [document.activeElement.textContent.trim(), fresh.isConnected];
      el("cb-set-level").click(); document.querySelector('#cb-levels [data-level="Club"]').click(); seen.chosen = at();
      el("cb-burger").click(); el("cb-set-training").focus(); el("cb-set-training").click(); seen.box = walk("cb-new-level", "cb-new-levels"); el("cb-new-cancel").focus(); el("cb-new-cancel").click();
      when(function () { return at() === "cb-burger"; }, function () { seen.closed = el("cb-new").open; done(seen); }); setTimeout(function () { seen.closed = at(); done(seen); }, 3000);`),
    settingsCard({ ...inPlay(), training: true, draft: false }, `${keys} el("cb-burger").click(); el("cb-set-draft").focus(); el("cb-set-draft").click(); el("cb-set-draft").click(); var during = at();
      when(function () { return /Draft mode is on/.test(text("fk-said")); }, function () { done([during, at(), calls.length]); });`)]);
  const walked = (row) => ["Automatic", "Casual", "Club", "Automatic", "Club", "Automatic", row, 0];
  assert.deepEqual(counts, { menu: walked("cb-set-level"), redrawn: ["New game", false], chosen: "cb-burger", box: walked("cb-new-level"), closed: false });
  assert.deepEqual(training, ["cb-set-draft", "cb-set-draft", 1]);
});

test("the material a better move keeps is counted where the first exchange ends, not where the engine's line stops", () => {
  const html = readFileSync(CHESS_HTML, "utf8"), take = (name) => new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const box = { Chess };
  vm.runInNewContext(`${/\nvar WORTH[^\n]*\n/.exec(html)[0]}${/\nfunction moved\([^\n]*\n/.exec(html)[0]}${take("netOf")}\nthis.netOf = netOf;`, box);
  const fen = "r1bqkbnr/pppp1ppp/2n5/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR w KQkq - 2 3";
  assert.equal(box.netOf(fen, ["h5f7", "e8f7", "g1f3", "g8f6", "f3e5", "c6e5", "d2d4"], "w"), -8, "the queen for a pawn");
  assert.equal(box.netOf(fen, ["h5f7", "e8f7"], "w"), 0, "an exchange the line cuts off is not counted");
  assert.equal(box.netOf(fen, ["f1c4", "g7g6", "h5f3", "g8f6"], "w"), 0);
});

test("a draft's better moves come best first when the engine stops between depths and gives its lines out of order", () => {
  const html = readFileSync(CHESS_HTML, "utf8"), take = (name) => new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const box = {};
  vm.runInNewContext(`${/\nvar BLUNDER_CP[^\n]*\nvar MATE_CP[^\n]*\n/.exec(html)[0]}${["cpFor", "markOf", "cpFromBefore", "gradeOf"].map(take).join("\n")}\nthis.gradeOf = gradeOf;`, box);
  const order = (scores, colour, mine) => plain(box.gradeOf(scores.map((score_cp, i) => ({ uci: [["a1", "b1", "c1"][i] + "d4"], score_cp })), "h2h3", { score: { score_cp: mine }, lines: [] }, colour, null, 30).better.map((l) => l.score_cp));
  assert.deepEqual(order([-26, -88, -81], "w", -900), [-26, -81, -88]);
  assert.deepEqual(order([26, 88, 81], "b", 900), [26, 81, 88]);
});

test("a position's lines come from the last depth the engine finished, best first, with no bound taken for a score", async () => {
  const html = readFileSync(CHESS_HTML, "utf8"), take = (name) => new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const info = (depth, k, score, uci) => `info depth ${depth} seldepth 20 multipv ${k} score ${score} nodes 900 pv ${uci} g8f6`;
  const box = { Chess, said: [], send() {}, startEngine: () => Promise.resolve(), queued: (job) => job(), untilLine: (command, pattern, heard) => { box.said.forEach(heard); return Promise.resolve(); } };
  vm.runInNewContext(`${/\nvar SCORE_MS[^\n]*\n/.exec(html)[0]}${/\nvar MATE_CP[^\n]*\n/.exec(html)[0]}${/\nfunction wholeDepth[^\n]*\n/.exec(html)[0]}${["whiteSide", "cpFor", "analyse"].map(take).join("\n")}\nthis.analyse = analyse;`, box);
  const after = async (...said) => { box.said = said; const a = plain(await box.analyse(new Chess().fen())); return [a.score, a.lines.map((l) => [l.uci[0], l.score_cp])]; };
  const whole = [info(10, 1, "cp -30", "e2e4"), info(10, 2, "cp -37", "d2d4"), info(10, 3, "cp -45", "c2c4")];
  const best = [{ score_cp: -30 }, [["e2e4", -30], ["d2d4", -37], ["c2c4", -45]]];
  assert.deepEqual(await after(...whole, info(11, 1, "cp -39", "e2e4"), info(10, 2, "cp -37", "d2d4"), info(10, 3, "cp -45", "c2c4")), best);
  assert.deepEqual(await after(...whole, info(11, 1, "cp -39", "e2e4"), info(11, 2, "cp -41", "d2d4"), info(11, 3, "cp -60 upperbound", "c2c4")), best);
  assert.deepEqual(await after(info(1, 1, "cp 12", "e2e4")), [{ score_cp: 12 }, [["e2e4", 12]]]);
});

const LESSONS = [["own-games", "Win from ahead", "Your games", 1], ["two-rooks", "Two rooks", "Checkmates", 3], ["queen-and-king", "Queen and king", "Checkmates", 3], ["rook-and-king", "Rook and king", "Checkmates", 3]]
  .map(([lesson, name, group, needs]) => ({ lesson, name, group, needs, in_a_row: 0, passed: false, due: false, open: true }));
const withLessons = (changes = {}, recommended = []) => ({ level: "Automatic", rating: 784, plays_at: "Casual", next_game_rating: 784, won: 1, lost: 2, drawn: 0, games: [], recommended, lessons: LESSONS.map((l) => ({ ...l, ...changes[l.lesson] })) });
const rookLesson = (more = {}) => ({ kind: "game", status: "playing", person_colour: "white", rating: 3190, training: true, start_fen: "8/8/1R6/1K6/8/8/4k3/8 w - - 0 1", side_lines: [], hints: [], moves: [], drill: { lesson: "rook-and-king", name: "Rook and king", position: "x", least: 13, says: "Checkmate in 20 moves" }, ...more });
const lessonCard = (game, steps, { progress = withLessons(), polled = {}, answers = {} } = {}) => playedBy(`var heard = {}, reports = [], calls = [], asks = [], polled = ${JSON.stringify(polled)}; window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function (t) { asks.push(t); return Promise.resolve(true); }, report: function (text) { reports.push(text); return Promise.resolve(true); },
    call: function (tool, args) { if (tool === "card_chess_engine") return new Promise(function () {});
      if (tool === "card_chess_poll") return Promise.resolve({ structuredContent: Object.assign({ count: ${game.moves.length}, version_number: 3, status: ${JSON.stringify(game.status)}, result: ${JSON.stringify(game.result)}, now: Date.now(), claude_turn: null, moves: [] }, args.lessons ? polled : {}) });
      calls.push([tool, args]);
      var answers = ${JSON.stringify(answers)};
      return answers[tool] ? Promise.resolve({ structuredContent: answers[tool] }) : new Promise(function () {}); } };`, `${shownOn}
    function el(id) { return document.getElementById(id); }
    function button(label) { return [].slice.call(document.querySelectorAll("button")).filter(function (b) { return b.textContent.trim() === label && b.offsetHeight; })[0]; }
    function row() { return [].slice.call(document.querySelectorAll("#cb-acts button")).map(function (b) { return b.textContent.trim() + (b.classList.contains("main") ? ", main" : ""); }); }
    var shown = Date.now();
    heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: ${JSON.stringify(game)}, now: shown, progress: ${JSON.stringify(progress)}, levels: [{ name: "Casual", rating: 900 }, { name: "Master", rating: 2500 }] } } });
    ${steps}`);

test("Lessons in the real card's menu lists the recommended ones with their reasons, those due, then the rest, and a press sets one up at once with nothing sent to the chat", { skip: !BROWSER }, async () => {
  const progress = withLessons({ "own-games": { open: false }, "two-rooks": { passed: true }, "queen-and-king": { passed: true, due: true }, "rook-and-king": { in_a_row: 2 } }, [{ lesson: "rook-and-king", name: "Rook and king", reason: "You took 30 moves to mate." }]);
  const ran = await lessonCard(inPlay(), `el("cb-burger").click(); button("Lessons").click();
    when(function () { return calls.length; }, function () {
      var seen = { open: el("cb-lessons").open, list: el("cb-list").innerText.split("\\n").filter(Boolean), passed: [].slice.call(document.querySelectorAll('#cb-list [aria-label="Passed"]')).map(function (x) { return x.parentNode.dataset.lesson; }) };
      document.querySelector('[data-lesson="rook-and-king"]').click(); seen.busy = [el("cb-lessons").open, text("cb-state")];
      when(function () { return text("cb-title") === "Rook and king"; }, function () { seen.title = text("cb-title"); var made = calls.filter(function (c) { return c[0] !== "card_chess_progress"; }); seen.sent = [made[0][0], made[0][1].lesson, made[0][1].game_id, made[0][1].shown_at === shown]; seen.asks = asks; done(seen); });
    });`, { progress, answers: { card_chess_progress: { progress }, card_chess_lesson: { game_id: "g2", version_number: 1, game: rookLesson(), now: 0, progress } } });
  assert.deepEqual(ran, { open: true, list: ["Recommended", "Rook and king", "2 of 3", "You took 30 moves to mate.", "Due", "Queen and king", "Checkmates", "Two rooks", "\u2713"], passed: ["two-rooks"],
    busy: [false, "Setting up the board…"], title: "Rook and king", sent: ["card_chess_lesson", "rook-and-king", "g1", true], asks: [] });
});

test("a lesson on the real card shows its name, its goal and the move the person is on, and no clock, and New game isn't filled in from it", { skip: !BROWSER }, async () => {
  const moves = [["b6f6", "Rf6", "person"], ["e2e3", "Ke3", "claude"]].map(([uci, san, by], i) => ({ ply: i + 1, uci, san, by, score_cp: 9000, lines: [{ uci: [i ? "b5c4" : "e2e3"], score_cp: 9000 }] }));
  const ran = await lessonCard(rookLesson({ moves }), `var seen = { title: text("cb-title"), goal: text("cb-sub") };
    when(function () { return text("cb-count"); }, function () { seen.count = text("cb-count"); seen.state = text("cb-state"); seen.clock = el("cb-clocks").hidden; seen.row = row();
      el("cb-burger").click(); seen.menu = [].slice.call(document.querySelectorAll("#fk-acts button")).map(function (b) { return b.textContent.trim(); }); el("cb-set-level").click(); seen.about = !!document.querySelector("#cb-levels p");
      button("New game").click(); seen.box = [el("cb-new-training").getAttribute("aria-checked"), el("cb-new-draft").getAttribute("aria-checked")]; done(seen); });`, { progress: withLessons({ "rook-and-king": { in_a_row: 1 } }) });
  assert.deepEqual(ran, { title: "Rook and king", goal: "Checkmate in 20 moves", count: "Move 2 1 of 3 in a row", state: "Claude played king to e3. Your move.", clock: true, row: ["Hint, main", "Redo move", "Resign"],
    menu: ["New game", "Lessons", "Back to my game", "Dashboard", "Help"], about: false, box: ["false", "false"] });
});

test("a lesson that ends on the real card gives the person's moves beside the fewest possible, and Next and Again set the board up with nothing sent to the chat", { skip: !BROWSER }, async () => {
  const ended = (why, moves = 15) => rookLesson({ status: "checkmate", result: "1-0", start_fen: "7k/5K2/7R/8/8/8/8/8 b - - 0 1", drill: { ...rookLesson().drill, outcome: { passed: why === "won", moves, why } } });
  const next = { game_id: "g2", version_number: 1, game: rookLesson(), now: 0, intro: "Give the goal and this idea." };
  const steps = (press) => `var seen = { state: text("cb-state"), count: text("cb-count"), row: row() }; button("${press}").click();
    when(function () { return reports.length; }, function () { seen.sent = [calls[0][0], calls[0][1].again === true, "lesson" in calls[0][1]]; seen.told = /Give the goal and this idea\\. The board now/.test(reports[0]); seen.asks = asks; done(seen); });`;
  const [won, slow] = await Promise.all([lessonCard(ended("won"), steps("Next"), { progress: withLessons({ "rook-and-king": { in_a_row: 3, passed: true } }), answers: { card_chess_lesson: next } }),
    lessonCard(ended("slow", 31), steps("Again"), { answers: { card_chess_lesson: next } })]);
  assert.deepEqual(won, { state: "Checkmate. 15 moves. Fewest possible: 13.", count: "Passed", row: ["Next, main", "Again"], sent: ["card_chess_lesson", false, false], told: true, asks: [] });
  assert.deepEqual(slow, { state: "Checkmate, over 20 moves. 31 moves. Fewest possible: 13.", count: "0 of 3 in a row", row: ["Next, main", "Again"], sent: ["card_chess_lesson", true, false], told: true, asks: [] });
});

const FORK = ["g7h6", "e5f7", "h6g7", "f7d8"], FORK_START = "3r4/6k1/6pR/1b2Np2/8/1P1p4/P2K1PP1/8 b - - 0 1", FORK_AT = "3r4/8/6pk/1b2Np2/8/1P1p4/P2K1PP1/8 w - - 0 2";
const forkPuzzle = (more = {}, drill = {}) => rookLesson({ start_fen: FORK_START, moves: [{ ply: 1, uci: FORK[0], san: "Kxh6", by: "claude", fen_after: FORK_AT }],
  drill: { lesson: "forks", name: "Forks", position: "p", line: FORK, rating: 800, says: "Find the best moves", ...drill }, ...more });
const inSet = (more) => { const p = withLessons(); return { ...p, lessons: [...p.lessons, { lesson: "forks", name: "Forks", group: "Tactics", needs: 1, in_a_row: 0, passed: false, due: false, open: true, set: 10, tried: 2, right: 1, ...more }] }; };

test("in a puzzle the real card counts the set, offers no take-back, and plays Claude's answer before the engine has loaded", { skip: !BROWSER }, async () => {
  const saved = { version_number: 4, count: 2, status: "playing", now: 0, drill: { ...forkPuzzle().drill, reply: FORK[2] } };
  const ran = await lessonCard(forkPuzzle(), `var seen = { sub: text("cb-sub"), count: text("cb-count-moves"), right: text("cb-count-row"), row: row() };
    ["e5", "f7"].forEach(function (q) { var e = document.querySelector('[data-sq="' + q + '"]'), r = e.getBoundingClientRect(); ["pointerdown", "pointerup"].forEach(function (n) { e.dispatchEvent(new PointerEvent(n, { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, button: 0, pointerId: 1, isPrimary: true })); }); });
    when(function () { return calls.filter(function (c) { return c[0] === "card_chess_reply"; }).length; }, function () { seen.sent = calls.map(function (c) { return [c[0], c[1].uci || (c[1].move || {}).uci]; }); done(seen); });`, { progress: inSet({}), answers: { card_chess_save: saved } });
  assert.deepEqual(ran, { sub: "Find the best moves", count: "Puzzle 3 of 10", right: "1 right", row: ["Hint, main", "Resign"], sent: [["card_chess_save", "e5f7"], ["card_chess_reply", "h6g7"]] });
});

test("after a wrong move in a puzzle the real card says the right one, and Answer plays it on the board and brings the game back", { skip: !BROWSER }, async () => {
  const moves = [...forkPuzzle().moves, { ply: 2, uci: "a2a3", san: "a3", by: "person", score_cp: -500, lines: [], fen_after: "3r4/8/6pk/1b2Np2/8/PP1p4/3K1PP1/8 b - - 0 2" }];
  const missed = forkPuzzle({ status: "done", moves }, { outcome: { passed: false, moves: 1, why: "missed" }, answer: FORK.slice(1), answer_from: FORK_AT });
  const ran = await lessonCard(missed, `var at = function (q) { return document.querySelector('[data-sq="' + q + '"]').getAttribute("aria-label"); }, seen = { state: text("cb-state"), count: text("cb-count-moves"), row: row() };
    button("Answer").click();
    when(function () { return /d8/.test(text("cb-note")); }, function () { seen.answer = [].slice.call(document.querySelectorAll("#cb-note p")).map(function (p) { return p.textContent; }).join(""); seen.shown = [at("d8"), at("a2")]; button("Back to the game").click(); seen.back = [at("d8"), at("a3")]; done(seen); });`, { progress: inSet({ tried: 3 }) });
  assert.deepEqual(ran, { state: "Not that move. It was knight to f7, check.", count: "Puzzle 3 of 10", row: ["Next, main", "Again", "Answer"],
    answer: "Knight to f7, check. King to g7. Knight takes d8.", shown: ["d8 white n", "a2 white p"], back: ["d8 black r", "a3 white p"] });
});

test("when a development or planning lesson ends the card says what was missing, and an ending says what became of the pawn", () => {
  const ended = (drill, more = {}) => /The lesson is over\. (.*?) It (?:counts|doesn't count as a pass)\./.exec(cardParts({ ...afterE4(), status: "done", training: true, drill, ...more }).told())?.[1];
  const played = { lesson: "development-white", goal: "play", target: 10 }, win = { lesson: "queening", goal: "win" };
  assert.deepEqual([ended({ ...played, outcome: { passed: false, moves: 10, why: "short", missed: ["pieces", "castled"], lost_cp: 0 } }), ended({ ...played, outcome: { passed: true, moves: 10, why: "played" } }),
    ended({ ...win, outcome: { passed: true, moves: 9, why: "won" } }), ended({ ...win, outcome: { passed: false, moves: 9, why: "drawn" } }), ended({ lesson: "rook-behind", goal: "hold", target: 25, outcome: { passed: true, moves: 25, why: "held" } })],
  ["Not yet: a knight or bishop is still at home, you haven't castled.", "Well played.", "The pawn queens. 9 moves.", "The pawn is lost: a draw.", "You held the draw. 25 moves."]);
});

test("once Claude has assessed a finished game, the real card shows a button with the lesson's name, and a press starts that lesson", { skip: !BROWSER }, async () => {
  const over = { ...inPlay(), status: "resigned", result: "0-1" };
  const ran = await lessonCard(over, `var before = row(); when(function () { return row().length; }, function () { var seen = { before: before, row: row() }; button("Two rooks").click();
    when(function () { return calls.length; }, function () { seen.sent = [calls[0][0], calls[0][1].lesson]; seen.asks = asks; done(seen); }); });`, { polled: { recommended: [{ lesson: "two-rooks", name: "Two rooks", reason: "You were two rooks up." }] } });
  assert.deepEqual(ran, { before: [], row: ["Two rooks, main"], sent: ["card_chess_lesson", "two-rooks"], asks: [] });
});

test("on a phone's width the real card names the recommended lesson, Next and Again on their buttons, and keeps three buttons in play to their icons", { skip: !BROWSER }, async () => {
  const over = { ...inPlay(), status: "resigned", result: "0-1" }, ended = rookLesson({ status: "checkmate", result: "1-0", start_fen: "7k/5K2/7R/8/8/8/8/8 b - - 0 1", drill: { ...rookLesson().drill, outcome: { passed: true, moves: 15, why: "won" } } });
  const shown = `document.body.style.width = "375px"; when(function () { return row().length; }, function () { done([].slice.call(document.querySelectorAll("#cb-acts button")).map(function (b) {
    var s = b.querySelector("span:not(.cb-fallen)"), r = s.getBoundingClientRect(), w = b.getBoundingClientRect(); return [s.textContent.trim(), r.width > 20 && r.left >= w.left && r.right <= w.right]; })); });`;
  const ran = await Promise.all([lessonCard(over, shown, { polled: { recommended: [{ lesson: "queen-and-king", name: "Queen and king", reason: "You were a queen up." }] } }), lessonCard(ended, shown), lessonCard(rookLesson(), shown)]);
  assert.deepEqual(ran, [[["Queen and king", true]], [["Next", true], ["Again", true]], [["Hint", false], ["Redo move", false], ["Resign", false]]]);
});

test("Next lesson in a lesson of one move sets the next lesson up on the real card, and sends nothing to the chat", { skip: !BROWSER }, async () => {
  const one = { ...inPlay(), kind: "lesson", moves: [], lesson: { topic: "Forks", question: "White to move.", accept: "best" } };
  const ran = await lessonCard(one, `button("Next lesson").click(); when(function () { return calls.length; }, function () { done({ sent: calls[0][0], asks: asks }); });`);
  assert.deepEqual(ran, { sent: "card_chess_lesson", asks: [] });
});

test("when a lesson ends the card tells Claude how it went, and doesn't ask for a review", () => {
  const S = { ...afterE4(), status: "checkmate", result: "1-0", training: true, drill: { lesson: "rook-and-king", least: 13, outcome: { passed: false, moves: 31, why: "slow" } } };
  const words = cardParts(S).told();
  assert.match(words, /The lesson is over\. Checkmate, over 20 moves\. 31 moves\. Fewest possible: 13\. It doesn't count as a pass\./);
  assert.doesNotMatch(words, /review/);
});

test("in a lesson a move that stays far ahead isn't marked when the engine loses sight of the mate, and one that throws the win away is", async () => {
  const html = readFileSync(CHESS_HTML, "utf8"), take = (name) => new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const marked = async (drill, after) => {
    const saves = [], sandbox = { startLines: null, S: { ...rookLesson({ moves: [{ ply: 1, uci: "b6f6" }] }), drill }, WON_CP: 500, BLUNDER_CP: 300, MISSED_CP: 200, MATE_CP: 100000, GAME: "g1", MARKS: {}, board: { fen: () => "x" }, over: () => false, draw() {}, drawBoard() {}, pause: () => Promise.resolve(),
      linesBefore: () => [{ uci: ["b5c4"], mate: 12 }], analyse: () => Promise.resolve({ score: after, lines: [{ uci: ["e2e3"], ...after }] }), save: (args) => { saves.push(args); return Promise.resolve({ count: 1, version_number: 2 }); }, moveSaved: () => () => {} };
    vm.runInNewContext(`${take("markOf")}${take("cpFor")}${take("entry")}${take("saveMove")}${/\nfunction withStart[^\n]*\n/.exec(html)[0]}${take("scoreAndSave")}${/\nfunction playedOut[^\n]*\n/.exec(html)[0]}\nthis.run = scoreAndSave;`, sandbox);
    await sandbox.run(1, "b6f6", "w", true);
    return saves[0].move.mark ?? null;
  };
  assert.deepEqual([await marked(rookLesson().drill, { score_cp: 9000 }), await marked(rookLesson().drill, { score_cp: 0 }), await marked(undefined, { score_cp: 9000 })], [null, "blunder", "missed"]);
});

test("a lesson the engine's score ends is told to Claude as over, and the same position again as not counting", async () => {
  const html = readFileSync(CHESS_HTML, "utf8"), take = (name) => new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n}\\n`).exec(html)[0];
  const ended = async (status) => {
    let shared = 0;
    const sandbox = { startLines: null, S: { kind: "game", person_colour: "white", status: "playing", drill: { lesson: "queening", goal: "win" }, moves: [{ ply: 1, uci: "a7a8q" }] }, WON_CP: 500, board: { fen: () => "x" }, draw() {}, resync() {}, shareBoard() { shared++; },
      over: () => sandbox.S.status !== "playing", playedOut: () => true, cpFor: () => 900, linesBefore: () => null, markOf: () => null, entry: () => ({}), analyse: () => Promise.resolve({ score: {}, lines: [] }), saveMove: () => Promise.resolve({ count: 1, status, last: {} }) };
    vm.runInNewContext(`${/\nfunction withStart[^\n]*\n/.exec(html)[0]}${take("scoreAndSave")}${take("moveSaved")}\nthis.run = scoreAndSave;`, sandbox);
    await sandbox.run(1, "a7a8q", "w", true);
    return shared;
  };
  assert.deepEqual([await ended("done"), await ended("playing")], [1, 0]);
  const S = { ...afterE4(), status: "done", drill: { lesson: "queening", goal: "win", again: true, outcome: { passed: true, moves: 1, why: "won" } } };
  assert.match(cardParts(S).told(), /The lesson is over\. The pawn queens\. 1 move\. It doesn't count: it was the same position again\./);
  S.drill = { ...S.drill, again: undefined };
  assert.match(cardParts(S).told(), /The pawn queens\. 1 move\. It counts\./);
});
