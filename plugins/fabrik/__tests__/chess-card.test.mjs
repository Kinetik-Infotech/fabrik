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
  const code = [/\nvar TURN_UNCLAIMED_MS[^\n]*\n/.exec(html)[0], /\nfunction isClaudes[^\n]*\n/.exec(html)[0],
    ...["turnNow", "turnWaits", "piecesOf", "personToMove", "choosing", "over", "step", "stateLine", "linesBefore", "cpFor", "strayed", "playOn"].map(take)].join("\n");
  const calls = [], MARKS = { blunder: "Blunder", missed: "Missed chance" };
  const sandbox = {
    S, calls, clock: NOW, SKEW: 0, busy: false, startLines: [{ uci: ["e7e5"], score_cp: 30 }], GAME: "g1", PASS: "p", VERSION: 3, GOOD_CP: 50, MATE_CP: 100000,
    board: { turn: () => (S.moves.length % 2 ? "b" : "w"), inCheck: () => false, fen: () => `fen after ${S.moves.length} moves` },
    engineMove: (fen, rating) => { calls.push(["engineMove", fen, rating]); return Promise.resolve("e7e5"); },
    read: (name, args) => { calls.push([name, args]); return Promise.resolve({ version_number: 4, claude_turn: { ply: args.ply, ready_at: new Date(NOW).toISOString() }, now: NOW }); },
    tookClock() {}, tell() {}, spoken: (san) => san, ENDS: {}, MARKS, PROGRESS: null, $: () => ({ textContent: "" }),
    analyse() { throw new Error("the position is scored already"); }, scoreAndSave() { throw new Error("the move is scored already"); },
  };
  sandbox.Date = class extends Date { static now() { return sandbox.clock; } };
  vm.runInNewContext(`${code}\nthis.step = step; this.turnWaits = turnWaits; this.stateLine = stateLine; this.strayed = strayed; this.playOn = playOn;`, sandbox);
  return sandbox;
}

const afterE4 = () => ({ kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: "x",
  moves: [{ ply: 1, uci: "e2e4", san: "e4", by: "person", score_cp: 30, lines: [{ uci: ["e7e5"], score_cp: 30 }] }] });

test("on Claude's turn the card saves the engine's move at the game's rating as advice, once, and plays no move", async () => {
  const card = cardParts(afterE4());
  await card.step();
  assert.deepEqual(plain(card.calls), [["engineMove", "fen after 1 moves", 900], ["card_chess_advice", { game_id: "g1", ply: 2, uci: "e7e5", pass: "p" }]]);
  assert.equal(card.S.moves.length, 1);
  assert.deepEqual(plain(card.S.claude_turn), { ply: 2, ready_at: "2026-12-22T12:00:00.000Z" });
  assert.equal(card.VERSION, 4);
  card.calls.length = 0;
  await card.step();
  assert.equal(card.calls.length, 0, "advice saved for this ply is not found again");
});

test("Claude's turn button shows after 15 seconds unclaimed, or 60 seconds claimed, and the card says Claude is thinking meanwhile", async () => {
  const card = cardParts(afterE4());
  await card.step();
  assert.deepEqual([card.turnWaits(), card.stateLine()], [false, "Claude's move."]);
  card.clock = NOW + 14_999;
  assert.equal(card.turnWaits(), false);
  card.clock = NOW + 15_000;
  assert.deepEqual([card.turnWaits(), card.stateLine()], [true, "Claude isn't answering. Press Claude's turn to tell Claude it's its move."]);
  card.S.claude_turn.claimed_at = new Date(NOW + 15_500).toISOString();
  card.clock = NOW + 16_000;
  assert.deepEqual([card.turnWaits(), card.stateLine()], [false, "Claude is thinking…"]);
  card.clock = NOW + 75_499;
  assert.equal(card.turnWaits(), false);
  card.clock = NOW + 75_500;
  assert.equal(card.turnWaits(), true);
  card.S.moves.push({ ply: 2, uci: "e7e5", san: "e5", by: "claude" });
  assert.deepEqual([card.turnWaits(), card.stateLine()], [false, "Claude played e5. Your move."], "Claude's move ends its turn");
});

test("the card counts 15 seconds from the end of Claude's thinking time, and says Claude is thinking until then", async () => {
  const card = cardParts(afterE4());
  await card.step();
  card.S.claude_turn.think_ms = 20_000;
  card.clock = NOW + 34_999;
  assert.deepEqual([card.turnWaits(), card.stateLine()], [false, "Claude is thinking…"]);
  card.clock = NOW + 35_000;
  assert.equal(card.turnWaits(), true);
});

test("in a training game, a marked move of the person's asks to take it back or play on, until they play on", async () => {
  const S = afterE4();
  S.training = true;
  S.moves[0].mark = "blunder";
  const card = cardParts(S);
  await card.step();
  card.S.claude_turn.claimed_at = new Date(NOW).toISOString();
  card.clock = NOW + 300_000;
  assert.deepEqual([card.turnWaits(), card.stateLine()], [false, "Blunder. Redo the move, or play on?"]);
  card.S.claude_turn = { ply: 2, ready_at: new Date(card.clock).toISOString(), play_on: true };
  assert.deepEqual([card.turnWaits(), card.stateLine()], [false, "Claude's move."]);
  card.S.training = false;
  delete card.S.claude_turn.play_on;
  assert.equal(card.stateLine(), "Claude's move.", "a rated game never asks");
});

test("Play on leaves the card free when neither it nor the read after it goes through, and goes on with the game when either does", async () => {
  for (const [readFails, resyncFails] of [[true, true], [true, false], [false, false]]) {
    const S = afterE4();
    Object.assign(S, { training: true, claude_turn: { ply: 2, ready_at: new Date(NOW).toISOString() } });
    S.moves[0].mark = "blunder";
    const card = cardParts(S), b = { disabled: false }, said = [];
    let advanced = 0;
    Object.assign(card, {
      read: () => readFails ? Promise.reject(new Error("offline")) : Promise.resolve({ version_number: 5, claude_turn: { ply: 2, ready_at: new Date(NOW).toISOString(), play_on: true } }),
      resync: () => resyncFails ? Promise.reject(new Error("offline")) : Promise.resolve(), advance: () => { advanced++; return Promise.resolve(); },
      draw() {}, reported: (action, done) => said.push([action, done]), tell() {},
    });
    card.playOn(b);
    await new Promise((done) => setTimeout(done, 5));
    assert.deepEqual([card.busy, b.disabled, advanced], [false, false, 1], `read fails: ${readFails}, resync fails: ${resyncFails}`);
    assert.deepEqual(said, readFails ? [] : [["Play on", true]]);
  }
});

test("the chess guide and skill say what a training game and Claude's thinking time change", () => {
  const text = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const guide = text("docs/guides/27-chess.md"), skill = text("setup/skills/chess/SKILL.md");
  for (const words of [guide, skill]) assert.match(words, /15 seconds after Claude's thinking time ends/);
  assert.match(guide, /While you play, Claude keeps its own reasons to itself, except in a training game/);
  assert.match(guide, /In a game with a clock, Claude takes time over its moves too/);
  assert.doesNotMatch(guide, /so the two clocks stay close/);
  assert.match(guide, /After a training game, New game starts a game that counts, with 15 minutes each/);
  assert.match(skill, /Then the agent saves its notes on the person, as section 9 says, except after a training game/);
  assert.match(skill, /refuses on the person's turn.*while Claude is still thinking/);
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

test("the card reads a move by claude as Claude's wherever it read one by engine, and Claude's turn button sends It's your move", () => {
  const script = readFileSync(CHESS_HTML, "utf8").split("<script>").pop();
  assert.deepEqual([...script.matchAll(/by === "engine"|by !== "engine"/g)].length, 1, "only isClaudes reads by engine");
  assert.match(script, /\nfunction isClaudes\(m\) \{ return !!m && \(m\.by === "claude" \|\| m\.by === "engine"\); \}/);
  assert.match(script, /\{ label: "Claude's turn", icon: "refresh", ask: "It's your move", id: "cb-turn", main: true, hidden: true \}/);
});

const board = fileURLToPath(new URL("../pages/board/", import.meta.url));
const found = spawnSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(board)}); import page_check; print(page_check.browser() or "")`], { encoding: "utf-8" });
const BROWSER = found.status === 0 && found.stdout.trim() ? found.stdout.trim() : null;

test("the card fills one button at a time: Hint while Claude's turn is hidden, and Claude's turn alone once it shows", { skip: !BROWSER }, () => {
  const { kit, chess } = readCards(fileURLToPath(new URL("../cards/", import.meta.url)));
  const work = mkdtempSync(join(tmpdir(), "fabrik-chess-"));
  const game = { kind: "game", status: "playing", person_colour: "white", rating: 900, start_fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    moves: [{ ply: 1, uci: "e2e4", san: "e4", by: "person", score_cp: 30, lines: [{ uci: ["e7e5"], score_cp: 30 }] }] };
  const shell = `var heard = {}; window.card = { name: "chess", on: function (m, f) { heard[m] = f; }, ask: function () { return Promise.resolve(true); }, report: function () { return Promise.resolve(true); },
    call: function (tool) { return tool === "card_chess_poll" ? Promise.resolve({ structuredContent: { count: 1, version_number: 3, moves: [] } }) : new Promise(function () {}); } };`;
  const read = `var out = [], game = ${JSON.stringify(game)};
    function filled() { out.push([].filter.call(document.querySelectorAll(".fk-btn.main"), function (b) { return b.getClientRects().length > 0; }).map(function (b) { return b.textContent.trim(); })); }
    setTimeout(function () {
      game.claude_turn = { ply: 2, ready_at: new Date(Date.now() - 14000).toISOString() };
      heard["ui/notifications/tool-result"]({ content: [], structuredContent: {}, _meta: { pass: "p", card_data: { game_id: "g1", version_number: 3, game: game } } });
      setTimeout(filled, 300);
      setTimeout(function () { filled(); var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify(out); document.body.appendChild(p); }, 2000);
    }, 0);`;
  const part = (page) => page.replaceAll("{{product}}", "fabrik").replace("<script>", "<script>/*own*/").split("<script>/*own*/");
  const [kitHead, kitScript] = part(kit), [head, script] = part(chess);
  writeFileSync(join(work, "page.html"), `<!doctype html><meta charset="utf-8">${kitHead}${head}<script>${shell}</script><script>(function () {\n${kitScript.replace("</script>", "")}\n${script.replace("</script>", "")}\n})();</script><script>${read}</script>`);
  try {
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", "--virtual-time-budget=4000", "--dump-dom", `file://${join(work, "page.html")}`], { encoding: "utf-8", timeout: 60_000, maxBuffer: 1 << 26 });
    const out = /<p id="out">(.*?)<\/p>/.exec(ran.stdout ?? "");
    assert.ok(out, `Chrome wrote no result: status ${ran.status}, ${(ran.stderr ?? "").slice(-500)}`);
    assert.deepEqual(JSON.parse(out[1]), [["Hint"], ["Claude's turn"]]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
