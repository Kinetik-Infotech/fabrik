import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chessSaid, listen, QUIET_MS, RUN_MS, UNREAD_MS } from "../cli/listen.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "fabrik.mjs");
const REF = "abcdefghijklmnopqrst";
const EMAIL = "person@example.com";
const TOKEN = "access-token-of-person";
const ID = "11111111-2222-4333-8444-555555555555";

const by = i => (i % 2 ? "claude" : "person");
const chess = (plies, more = {}) => ({ kind: "game", status: "playing", side_lines: [], moves: Array.from({ length: plies }, (_, i) => ({ ply: i + 1, uci: `m${i + 1}`, by: by(i) })), ...more });
const thinking = (ply, more = {}) => ({ claude_turn: { ply, ready_at: "2026-01-01T00:00:00.000Z", advice_uci: "e7e5", ...more } });
const drafted = (id, uci, more = {}) => ({ props: { chess_draft: { id, at: "2026-01-01T00:00:00.000Z", uci, graded: { grade: "good" }, ...more } } });
const told = (state, after, draftId) => ({ say: state.moves.slice(after).map(m => `${m.by === "claude" ? "I" : "You"} played ${m.uci}.`).join(" "), next_after_ply: state.moves.length,
  ...(state.draft && state.props?.chess_draft?.graded && state.props.chess_draft.ply === state.moves.length && state.props.chess_draft.id !== draftId
    ? { draft: { id: state.props.chess_draft.id, move: state.props.chess_draft.uci, grade: "good" } } : {}),
  board: { last_move: `move ${state.moves.length}`, white: ["king e1"], black: ["king e8"], taken_from_white: ["knight", "pawn"], taken_from_black: [], rows: ["8: r n b q k b n r", "7: p p p p p p p p"], files: "a b c d e f g h", line: `Position after ${state.moves.length} moves. White (you): Ke1. Black (me): Ke8. White to move.` },
  advantage: "It's level.", clock: { said: "You have 14:00, and I have 13:00." }, act: "Say the moves aloud." });
const poker = (number, seats, street = "preflop", status = "playing") => ({ kind: "game", status, seats: [{ kind: "person" }, { kind: "claude" }, { kind: "computer" }],
  hands: [{ number, street, actions: seats.map(seat => typeof seat === "number" ? { seat, by: "card" } : seat) }] });
const claudes = claimed => ({ kind: "claude", turn: { claimed } });

async function listenOnce(state) {
  const lines = [];
  let clock = 0;
  const { props, ...game } = state;
  listen({ kind: "chess", id: ID, now: () => clock, say: line => lines.push(line), sleep: async wait => { clock += wait; if (clock > 5_000) await new Promise(() => {}); },
    call: async () => ({ version_id: "v", payload: { properties: { chess: game, ...props } } }), connector: async (_name, args) => told(game, args.after_ply, args.draft_id) });
  await new Promise(done => setTimeout(done, 100));
  return lines;
}

async function heard(kind, steps, { ms = 60_000, toAct = [], sleeps = {}, limit, real = 100, known, sides } = {}) {
  let clock = 0;
  const lines = [], asked = [];
  const at = list => list.filter(([from]) => from <= clock).at(-1)?.[1];
  const ran = listen({
    kind, id: ID, limit, known, sides, now: () => clock, say: line => lines.push([clock, line]),
    sleep: async wait => { clock = sleeps[clock] ?? clock + wait; if (clock > ms) await new Promise(() => {}); },
    call: async (fn, args) => {
      asked.push([fn, args.p_record]);
      const state = at(steps);
      if (state instanceof Error) throw state;
      if (state === "hangs") await new Promise(() => {});
      const { props, ...game } = state;
      return { version_id: JSON.stringify(state), payload: { properties: { [kind]: game, ...props } } };
    },
    connector: async (name, args) => { asked.push([name, args.game_id, args.after_ply, args.draft_id]); if (kind === "chess") return told(at(steps), args.after_ply, args.draft_id); const next = at(toAct);
      return { hand: { to_act: next ? { kind: next.kind ?? next } : null }, ...(next?.kind ? { claude_turn: next.turn } : {}) }; },
  });
  const ended = await Promise.race([ran.then(() => true), new Promise(done => setTimeout(() => done(false), real))]);
  return { lines, asked, ended };
}

test("fabrik listen reads the game as the signed-in person and prints Claude's move with the board, then how the game ended", async t => {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const asked = JSON.parse(body);
    seen.push({ path: req.url, token: req.headers.authorization, body: asked });
    if (!req.url.startsWith("/rest/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: asked.id, result: { content: [{ type: "text", text: JSON.stringify(told(chess(4), asked.params.arguments.after_ply)) }] } }));
    }
    const reads = seen.filter(r => r.path.startsWith("/rest/")).length;
    const state = reads < 2 ? chess(2) : reads < 5 ? chess(4) : chess(4, { status: "resigned" });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ record_id: ID, version_id: `v${Math.min(reads, 2)}${state.status}`, payload: { properties: { chess: state } } }));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-listen-")));
  const home = join(dir, "home"), folder = join(dir, "folder"), sessions = join(home, ".config", "supabase-auth", REF);
  mkdirSync(folder);
  mkdirSync(sessions, { recursive: true, mode: 0o700 });
  chmodSync(join(home, ".config", "supabase-auth"), 0o700);
  writeFileSync(join(folder, ".fabrik-actor.json"), JSON.stringify({ project_ref: REF, auth_email: EMAIL }));
  writeFileSync(join(sessions, `${EMAIL}.json`), JSON.stringify({ version: 1, projectRef: REF, url: `http://127.0.0.1:${server.address().port}`,
    publishableKey: "publishable-key", email: EMAIL, refreshToken: "refresh", accessToken: TOKEN, expiresAt: Date.now() + 3600_000 }), { mode: 0o600 });
  const child = spawn(process.execPath, [CLI, "listen", "chess", ID, "2-0"], { cwd: folder, env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir() } });
  let out = "", err = "";
  child.stdout.on("data", d => { out += d; });
  child.stderr.on("data", d => { err += d; });
  const closed = new Promise(done => child.on("close", done)), until = Date.now() + 20_000;
  while (!/reads the next game/.test(out) && child.exitCode === null && Date.now() < until) await new Promise(done => setTimeout(done, 50));
  assert.equal(child.exitCode, null, err);
  child.kill();
  await closed;
  assert.match(out, /^Chess: You played m3\. I played m4\.\nWhite: king e1\.\nBlack: king e8\.\nTaken from White: knight, pawn\. Taken from Black: nothing\.\n8: r n b q k b n r\n/);
  assert.match(out, /Then end your turn\. This listener is still running\.\n/);
  assert.match(out, /This listener is still running, and reads the next game when the person starts one on the card\. Then end your turn\.\n$/);
  assert.ok(seen.every(r => r.token === `Bearer ${TOKEN}`), JSON.stringify(seen[0]));
  assert.ok(seen.filter(r => r.path.startsWith("/rest/")).every(r => r.path === "/rest/v1/rpc/fabrik_show_record" && r.body.p_record === ID));
});

test("each move of Claude's gives one notice with both moves and the board, a second after it is played, and Claude needs no other call", async () => {
  const { lines, asked, ended } = await heard("chess", [
    [0, chess(2)], [5_000, chess(3, thinking(4))], [15_000, chess(4)], [20_000, chess(5)], [30_000, chess(6)],
  ]);
  assert.deepEqual(lines.map(([at]) => at), [16_000, 31_000]);
  assert.equal(lines[0][1], ["Chess: You played m3. I played m4.", "White: king e1.", "Black: king e8.", "Taken from White: knight, pawn. Taken from Black: nothing.", "8: r n b q k b n r", "7: p p p p p p p p", "   a b c d e f g h",
    "It's level. You have 14:00, and I have 13:00.", "Position line: Position after 4 moves. White (you): Ke1. Black (me): Ke8. White to move.", "Say the moves aloud.", "Then end your turn. This listener is still running."].join("\n"));
  assert.match(lines[1][1], /^Chess: You played m5\. I played m6\.\n/);
  assert.deepEqual(asked.filter(([name]) => name === "chess_wait").map(([, , after]) => after), [2, 4]);
  assert.equal(ended, false);
});

test("the chess notice gives the position line once: in act when the function put it there, on a row of its own when act has none, and never from a function that gives none", () => {
  const got = told(chess(2), 0), { line, ...older } = got.board, ended = `Say the moves aloud. End your reply with this position line, copied exactly, on a line of its own: ${line}`;
  const rows = said => said.split("\n").filter(row => row.includes("Position after"));
  assert.deepEqual(rows(chessSaid({ ...got, act: ended })), [ended]);
  assert.deepEqual(rows(chessSaid(got)), [`Position line: ${line}`]);
  assert.deepEqual(rows(chessSaid({ ...got, board: older })), []);
  assert.match(chessSaid({ ...got, board: older }), /\nIt's level\. You have 14:00, and I have 13:00\.\nSay the moves aloud\.$/);
});

test("moves played before the listener started are told when it is given the count Claude knows, and none is told twice", async () => {
  const late = await heard("chess", [[0, chess(4)]], { known: 2 });
  assert.match(late.lines[0][1], /^Chess: You played m3\. I played m4\.\n/);
  assert.equal(late.lines.length, 1);
  assert.deepEqual((await heard("chess", [[0, chess(4)]], { known: 4 })).lines, []);
});

test("a marked move in a training game is told once, before Claude's answer, and the answer is told when the person plays on", async () => {
  const marked = chess(3, { training: true, ...thinking(4) });
  marked.moves[2].mark = "blunder";
  const { lines } = await heard("chess", [[0, chess(2, { training: true })], [5_000, marked], [30_000, chess(4, { training: true })]]);
  assert.deepEqual(lines.map(([at, line]) => [at, line.split("\n")[0]]), [[6_000, "Chess: You played m3."], [31_000, "Chess: I played m4."]]);
});

test("in draft mode each graded draft is told once, with no move played, and a confirmed draft is told as a move with Claude's answer", async () => {
  const mode = { training: true, draft: true };
  const { lines, asked } = await heard("chess", [[0, chess(2, mode)], [5_000, chess(2, { ...mode, ...drafted("d1", "e2e4", { ply: 2, graded: undefined }) })],
    [8_000, chess(2, { ...mode, ...drafted("d1", "e2e4", { ply: 2 }) })], [20_000, chess(2, mode)], [25_000, chess(2, { ...mode, ...drafted("d2", "d2d4", { ply: 2 }) })],
    [40_000, chess(3, mode)], [41_000, chess(4, mode)]]);
  assert.deepEqual(lines.map(([at, line]) => [at, line.split("\n")[0], line.split("\n").find(l => l.startsWith("draft: ")) ?? null]), [
    [8_000, "Chess: move 2.", 'draft: {"id":"d1","move":"e2e4","grade":"good"}'], [25_000, "Chess: move 2.", 'draft: {"id":"d2","move":"d2d4","grade":"good"}'], [42_000, "Chess: You played m3. I played m4.", null]]);
  assert.match(lines[0][1], /\nThen end your turn\. This listener is still running\.$/);
  assert.deepEqual(asked.filter(([name]) => name === "chess_wait").map(([, , after, draft]) => [after, draft]), [[2, undefined], [2, "d1"], [2, "d2"]]);
});

test("a draft a listener is started on with a count is taken as told, one started with none tells it, and a draft dropped before the wait answers gives no line", async () => {
  const mode = { training: true, draft: true }, standing = chess(2, { ...mode, ...drafted("d1", "e2e4", { ply: 2 }) });
  assert.deepEqual((await heard("chess", [[0, standing]], { known: 2, sides: 0 })).lines, []);
  assert.equal((await heard("chess", [[0, standing]])).lines.length, 1);
  const marked = chess(3, { training: true, draft: true, ...thinking(4) });
  marked.moves[2].mark = "blunder";
  assert.deepEqual((await heard("chess", [[0, chess(2, mode)], [5_000, marked], [30_000, chess(4, mode)]])).lines.map(([at, line]) => [at, line.split("\n")[0]]), [[31_000, "Chess: You played m3. I played m4."]]);
  const gone = { ...chess(2, mode), props: { chess_draft: { id: "d3", uci: "e2e4", ply: 2, graded: { grade: "good" } } } };
  const quiet = await listenOnce(gone);
  assert.deepEqual(quiet, []);
});

test("a move the person said gives no notice when chess_move told Claude's answer, and one when the answer took longer", async () => {
  const said = plies => { const game = chess(plies); game.moves[2].by = "claude_for_person"; return game; };
  assert.deepEqual((await heard("chess", [[0, chess(2)], [5_000, said(3)], [8_000, said(4)]])).lines, []);
  assert.deepEqual((await heard("chess", [[0, chess(2)], [5_000, said(3)], [30_000, said(4)]])).lines.map(([at]) => at), [31_000]);
});

test("a take-back is told with the board as it now is", async () => {
  const { lines } = await heard("chess", [[0, chess(4)], [5_000, chess(2, { side_lines: [{ from_ply: 3 }] })]]);
  assert.deepEqual(lines.map(([at, line]) => [at, line.split("\n")[0]]), [[6_000, "Chess: Moves were taken back."]]);
});

const spokenAt = (plies, ply, more) => { const game = chess(plies, more); game.moves[ply - 1].by = "claude_for_person"; return game; };
const toldBy = (moves, sides = 0, status = "playing") => ({ told: { moves, sides, status } });

test("what chess_move told Claude itself, a take-back, a play-on, a resignation or a mate, is not told again by the listener", async () => {
  const back = { side_lines: [{ from_ply: 3 }] };
  assert.deepEqual((await heard("chess", [[0, chess(4)], [5_000, chess(2, { ...back, ...toldBy(2, 1) })]])).lines, []);
  const marked = chess(3, { training: true, ...thinking(4) });
  marked.moves[2].mark = "blunder";
  const on = await heard("chess", [[0, chess(2, { training: true })], [5_000, marked], [30_000, chess(4, { training: true, ...toldBy(4) })]]);
  assert.deepEqual(on.lines.map(([at]) => at), [6_000]);
  for (const status of ["resigned", "checkmate"]) {
    const over = await heard("chess", [[0, chess(4)], [5_000, chess(4, { status, ...toldBy(4, 0, status) })]]);
    assert.deepEqual([over.ended, over.lines.map(([, line]) => line)], [false, []]);
  }
  const mated = await heard("chess", [[0, chess(2)], [5_000, spokenAt(3, 3)], [8_000, spokenAt(4, 3, { status: "checkmate" })]]);
  assert.deepEqual(mated.lines, []);
  const unplayed = await heard("chess", [[0, chess(4)], [5_000, chess(4, { status: "resigned" })]], { ms: RUN_MS });
  assert.deepEqual([unplayed.ended, unplayed.lines.map(([at]) => at)], [true, [5_000, 5_000 + QUIET_MS]]);
  assert.match(unplayed.lines[1][1], /^This listener stopped, since no new chess game was started\. Say nothing about it\. When the person next speaks about chess, start it on chess game 11111111-2222-4333-8444-555555555555 again, with 4-0-ended as its moves\.$/);
  const later = await heard("chess", [[0, chess(4)], [5_000, chess(2, { ...back, ...toldBy(2, 1) })], [20_000, chess(2, { ...back, ...toldBy(2, 1), status: "resigned" })]]);
  assert.match(later.lines[0][1], /^Chess: move 2\.\n[\s\S]*reads the next game when the person starts one on the card\. Then end your turn\.$/, "a resignation on the card after a take-back said to Claude is told");
});

test("a move said again at the same place after a take-back gives no second notice, and an answer chess_move may or may not have told says so", async () => {
  const back = { side_lines: [{ from_ply: 1 }] };
  const again = await heard("chess", [[0, chess(0)], [5_000, spokenAt(1, 1)], [6_000, spokenAt(2, 1)], [20_000, chess(0, { ...back, ...toldBy(0, 1) })], [40_000, spokenAt(1, 1, back)], [43_000, spokenAt(2, 1, back)]]);
  assert.deepEqual(again.lines, []);
  const spoken = more => { const game = spokenAt(more ? 2 : 4, 1, more); if (!more) game.moves[2].by = "claude_for_person"; return game; };
  const onCard = await heard("chess", [[0, spoken()], [5_000, spoken(back)]]);
  assert.match(onCard.lines[0][1], /^Chess: Moves were taken back\./, "a take-back on the card, down to a move the person said, is told");
  const unsure = await heard("chess", [[0, chess(2)], [5_000, spokenAt(3, 3)], [16_000, spokenAt(4, 3)]]);
  assert.match(unsure.lines[0][1], /You may have said this already, after chess_move\. If so, say nothing\.\nThen end your turn/);
  const sure = await heard("chess", [[0, chess(2)], [5_000, spokenAt(3, 3)], [30_000, spokenAt(4, 3)]]);
  assert.doesNotMatch(sure.lines[0][1], /You may have said this already/);
});

test("a listener started again with the count its last line gave tells moves taken back and played again meanwhile, though the count is the same", async () => {
  const stopped = await heard("chess", [[0, chess(4)]], { ms: RUN_MS });
  assert.match(stopped.lines[0][1], /with 4-0 as its moves/);
  const replayed = chess(4, { side_lines: [{ from_ply: 3 }] });
  const { lines } = await heard("chess", [[0, replayed]], { known: 4, sides: 0 });
  assert.match(lines[0][1], /^Chess: Moves were taken back\. You played m3\. I played m4\.\n/);
  assert.deepEqual((await heard("chess", [[0, replayed]], { known: 4, sides: 1 })).lines, []);
});

test("in poker the listener speaks on Claude's turn, on a person's turn another player's action led to, and when another player ends the hand", async () => {
  const { lines, asked } = await heard("poker", [
    [0, poker(1, [0, 2])], [5_000, poker(1, [0, 2, 0])], [15_000, poker(1, [0, 2, 0, 1])], [20_000, poker(1, [0, 2, 0, 1, 2])],
    [30_000, poker(1, [0, 2, 0, 1, 2, 0], "done")], [40_000, poker(2, [])], [45_000, poker(2, [0, 1], "done")],
  ], { toAct: [[0, "person"], [5_000, claudes(false)], [8_000, claudes(true)], [15_000, "computer"], [20_000, "person"], [40_000, "person"]] });
  assert.deepEqual(lines.map(([at, line]) => [at, line.split(".")[0]]), [
    [7_000, "It's your turn in the poker game"], [22_000, "Something was played in the poker game"], [32_000, "Something was played in the poker game"],
  ]);
  assert.match(lines[0][1], /Call poker_wait with game_id \S+ and the last next_after you had/);
  assert.equal(asked.filter(([name]) => name === "poker_game").length, 14, "the connector is asked once for each action, each second of Claude's turn, and not between hands");
});

test("in poker a turn gives no line before the card's advice, nor once Claude has claimed it", async () => {
  const waiting = await heard("poker", [[0, poker(1, [])], [5_000, poker(1, [0])]], { toAct: [[0, "person"], [5_000, { kind: "claude", turn: null }], [20_000, claudes(false)]] });
  assert.deepEqual(waiting.lines.map(([at]) => at), [22_000]);
  const claimed = await heard("poker", [[0, poker(1, [])], [5_000, poker(1, [0])]], { toAct: [[0, "person"], [5_000, claudes(false)], [6_000, claudes(true)]] });
  assert.deepEqual(claimed.lines, []);
});

test("in poker an action the person said gives no line, and Claude has 10 seconds to claim the turn it leads to", async () => {
  const said = { seat: 0, by: "voice" };
  const over = await heard("poker", [[0, poker(1, [])], [5_000, poker(1, [said], "done")]], { toAct: [[0, "person"]] });
  assert.deepEqual(over.lines, []);
  const turn = await heard("poker", [[0, poker(1, [])], [5_000, poker(1, [said])]], { toAct: [[0, "person"], [5_000, claudes(false)]] });
  assert.deepEqual(turn.lines.map(([at]) => at), [15_000]);
});

test("the listener stops after 20 minutes with nothing played, and asks to be started again after 29 minutes of play", async () => {
  const quiet = await heard("chess", [[0, chess(2)]], { ms: RUN_MS });
  assert.deepEqual([quiet.ended, quiet.lines.length, quiet.lines[0][0]], [true, 1, QUIET_MS]);
  assert.match(quiet.lines[0][1], /Nothing was played for 20 minutes/);
  const long = await heard("chess", [[0, chess(2)], [15 * 60_000, chess(4)]], { ms: RUN_MS + 5_000 });
  assert.deepEqual([long.ended, long.lines.map(([at]) => at)], [true, [15 * 60_000 + 1_000, RUN_MS]]);
  assert.match(long.lines[1][1], /Start this listener on chess game 11111111-2222-4333-8444-555555555555 again, with 4-0 as its moves/);
  const cards = await heard("poker", [[0, poker(1, [])], [15 * 60_000, poker(1, [0])]], { ms: RUN_MS + 5_000, toAct: [[0, "person"]] });
  assert.match(cards.lines.at(-1)[1], /Start this listener on the poker game again.* Then call poker_wait once/);
});

test("a read that fails for a while is tried again, and one that fails for a minute ends the listener with the reason", async () => {
  const back = await heard("chess", [[0, chess(2)], [5_000, new Error("offline")], [30_000, chess(4)]]);
  assert.deepEqual([back.ended, back.lines.map(([at]) => at)], [false, [31_000]]);
  const gone = await heard("chess", [[0, chess(2)], [5_000, new Error("Your sign-in has ended.")]], { ms: 90_000 });
  assert.equal(gone.ended, true);
  assert.equal(gone.lines[0][0], 5_000 + UNREAD_MS);
  assert.match(gone.lines[0][1], /couldn't be read: Your sign-in has ended\. Wait with chess_wait instead/);
  const bare = await heard("chess", [[0, chess(2)], [5_000, new Error("fetch failed")]], { ms: 90_000 });
  assert.match(bare.lines[0][1], /couldn't be read: fetch failed\. Wait with chess_wait instead/);
});

test("one failed read after the computer wakes doesn't end the listener, and reads that never answer do", async () => {
  const woke = await heard("chess", [[0, chess(2)], [600_000, new Error("fetch failed")], [602_000, chess(4)]], { ms: 620_000, sleeps: { 10_000: 600_000 } });
  assert.deepEqual([woke.ended, woke.lines.map(([at]) => at)], [false, [603_000]]);
  const hung = await heard("chess", [[0, chess(2)], [5_000, "hangs"]], { ms: 90_000, limit: 2, real: 5_000 });
  assert.equal(hung.ended, true);
  assert.match(hung.lines[0][1], /couldn't be read: fabrik didn't answer in/);
});

test("the listener goes on to the game the person starts on the card, says its game_id, and tells each move played there", async () => {
  const NEXT = "66666666-7777-4888-8999-000000000000", THIRD = "77777777-7777-4888-8999-000000000000", to = id => ({ props: { chess_next: { game_id: id, at: 1 } } });
  const games = { [ID]: [[0, chess(2)], [5_000, chess(2, to(NEXT))]], [NEXT]: [[0, chess(0)], [20_000, chess(2)], [40_000, chess(2, { status: "resigned" })], [60_000, chess(2, { status: "resigned", ...to(THIRD) })]], [THIRD]: [[0, chess(0)], [80_000, chess(2)], [100_000, chess(2, to(ID))]] };
  const back = [[0, chess(2)], [120_000, chess(4)]];
  let clock = 0;
  const lines = [], waits = [], at = id => (id === ID && clock >= 100_000 ? back : games[id]).filter(([from]) => from <= clock).at(-1)[1];
  await Promise.race([listen({ kind: "chess", id: ID, known: 2, sides: 0, now: () => clock, say: line => lines.push([clock, line]), sleep: async wait => { clock += wait; if (clock > 130_000) await new Promise(() => {}); },
    call: async (_fn, { p_record }) => { const { props, ...game } = at(p_record); return { version_id: JSON.stringify(at(p_record)), payload: { properties: { chess: game, ...props } } }; },
    connector: async (_name, args) => { waits.push([args.game_id, args.after_ply]); return told(at(args.game_id), args.after_ply); } }), new Promise(done => setTimeout(done, 200))]);
  assert.deepEqual(lines.map(([when, line]) => [when, line.split("\n")[0].replace(/ Use that.*/, "")]), [
    [5_000, `Chess: the person went on to another game on the card, game_id ${NEXT}.`], [21_000, "Chess: You played m1. I played m2."], [40_000, "Chess: move 2."],
    [60_000, `Chess: the person went on to another game on the card, game_id ${THIRD}.`], [81_000, "Chess: You played m1. I played m2."],
    [100_000, `Chess: the person went on to another game on the card, game_id ${ID}.`], [121_000, "Chess: You played m3. I played m4."]]);
  assert.match(lines[2][1], /This listener is still running, and reads the next game when the person starts one on the card\. Then end your turn\.$/);
  assert.deepEqual(waits.map(([id]) => id), [NEXT, NEXT, THIRD, ID]);
});

async function follows(games, { ms = 60_000, answers, ...given } = {}) {
  let clock = 0;
  const lines = [], at = id => games[id].filter(([from]) => from <= clock).at(-1)[1];
  const ran = listen({ kind: "chess", id: ID, now: () => clock, say: line => lines.push([clock, line.split("\n")[0]]), ...given, sleep: async wait => { clock += wait; if (clock > ms) await new Promise(() => {}); },
    call: async (_fn, { p_record }) => { const { props, ...game } = at(p_record); return { version_id: JSON.stringify(at(p_record)), payload: { properties: { chess: game, ...props } } }; },
    connector: async (_name, args) => ({ game_id: args.game_id, ...told(at(args.game_id), args.after_ply), ...answers?.(args, clock) }) });
  const ended = await Promise.race([ran.then(() => true), new Promise(done => setTimeout(() => done(false), 200))]);
  return { lines, ended };
}
const OTHER = "66666666-7777-4888-8999-000000000000", LATER = "77777777-7777-4888-8999-000000000000";
const leftFor = (game_id, moves) => ({ props: { chess_next: { game_id, at: 1, ...(moves === undefined ? {} : { moves }) } } });
const wentTo = id => `Chess: the person went on to another game on the card, game_id ${id}. Use that game_id from now on, never the last one. This listener now reads that game, so start no other. Say nothing about it, and end your turn.`;

test("a game gone back to is told from where the person went back to it, and a game that ended before the last one on the way is passed over", async () => {
  const older = await follows({ [ID]: [[0, chess(2)], [5_000, chess(2, leftFor(OTHER, 10))]], [OTHER]: [[0, chess(10)], [20_000, chess(12)]] });
  assert.deepEqual(older.lines, [[5_000, wentTo(OTHER)], [21_000, "Chess: You played m11. I played m12."]]);
  const moved = await follows({ [ID]: [[0, chess(2, leftFor(OTHER, 10))]], [OTHER]: [[0, chess(12)]] });
  assert.deepEqual(moved.lines, [[0, wentTo(OTHER)], [1_000, "Chess: You played m11. I played m12."]]);
  const passed = await follows({ [ID]: [[0, chess(2, leftFor(OTHER, 0))]], [OTHER]: [[0, chess(40, { status: "resigned", ...leftFor(LATER, 0) })]], [LATER]: [[0, chess(0)]] });
  assert.deepEqual(passed.lines, [[0, wentTo(OTHER)], [0, wentTo(LATER)]]);
});

test("a listener whose 29 minutes end after the game has ended is started again, says the ending no more, and still follows the card", async () => {
  const over = chess(4, { status: "resigned" });
  const first = await follows({ [ID]: [[0, chess(2)], [15 * 60_000, chess(4)], [28 * 60_000, over]] }, { ms: RUN_MS + 5_000 });
  assert.equal(first.ended, true);
  assert.deepEqual(first.lines.at(-1), [RUN_MS, `Start this listener on chess game ${ID} again, with 4-0-ended as its moves: it runs for 29 minutes at a time. Say nothing about it.`]);
  const again = await follows({ [ID]: [[0, over], [30_000, { ...over, ...leftFor(OTHER, 0) }]], [OTHER]: [[0, chess(0)], [40_000, chess(2)]] }, { known: 4, sides: 0, ended: true });
  assert.deepEqual(again.lines, [[30_000, wentTo(OTHER)], [41_000, "Chess: You played m1. I played m2."]]);
  const quiet = await follows({ [ID]: [[0, over]] }, { known: 4, sides: 0, ended: true, ms: RUN_MS });
  assert.deepEqual(quiet.lines, [[QUIET_MS, `This listener stopped, since no new chess game was started. Say nothing about it. When the person next speaks about chess, start it on chess game ${ID} again, with 4-0-ended as its moves.`]]);
  assert.equal((await follows({ [ID]: [[0, over]] }, { known: 4, sides: 0 })).lines.length, 1, "an ending Claude wasn't told is told once");
  const run = (...args) => spawnSync(process.execPath, [CLI, "listen", "chess", ID, ...args], { cwd: mkdtempSync(join(tmpdir(), "fabrik-listen-")), encoding: "utf8", env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), "fabrik-home-")) } }).stdout;
  assert.match(run("4-ended"), /^This listener didn't start: Usage: /);
  assert.doesNotMatch(run("4-0-ended"), /Usage: /);
});

test("when the person goes on to another game as chess_wait is asked, its board isn't told as the last game's", async () => {
  const swapped = await follows({ [ID]: [[0, chess(2)], [5_000, chess(4)], [7_000, chess(4, leftFor(OTHER, 0))]], [OTHER]: [[0, chess(0)]] }, { answers: ({ game_id }) => game_id === ID ? { game_id: OTHER } : {} });
  assert.deepEqual(swapped.lines, [[7_000, wentTo(OTHER)]]);
});

test("a listener that stops after 20 minutes names the game the card went on to", async () => {
  const { lines } = await follows({ [ID]: [[0, chess(2)], [5_000, chess(2, leftFor(OTHER, 0))]], [OTHER]: [[0, chess(0)]] }, { ms: RUN_MS });
  assert.match(lines.at(-1)[1], new RegExp(`Start it on chess game ${OTHER} again, with 0-0 as its moves, when the person next speaks\\.$`));
});

test("the skills move the listener to a new game and name each call of the wait tool, and no guide says a move starts it again", () => {
  const text = path => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  for (const kind of ["chess", "poker"]) {
    const skill = text(`setup/skills/${kind}/SKILL.md`);
    assert.match(skill, kind === "chess" ? /The listener follows the card\. .* new `game_id`, and reads that game from then on\./ : /The listener reads one game\. When the card says .* new `game_id`/);
    assert.match(skill, new RegExp(`While the listener runs, the agent never calls \`${kind}_wait\``));
    assert.doesNotMatch(skill, /never waits with/);
  }
  assert.doesNotMatch(text("docs/guides/27-chess.md"), /until you play/);
  for (const guide of ["27-chess", "28-poker"]) assert.match(text(`docs/guides/${guide}.md`), /after 20 minutes with no.* To start (it|Claude) listening again/);
});

test("a lesson, or a game of the other kind, stops the listener at once", async () => {
  const lesson = await heard("chess", [[0, { kind: "lesson", status: "waiting", moves: [] }]]);
  assert.deepEqual([lesson.ended, lesson.lines.length, lesson.lines[0][0]], [true, 1, 0]);
});

test("when the person starts a lesson on the card, the listener gives the agent its goal and idea and then follows the lesson", async () => {
  const intro = "Give the goal and this idea, in two or three sentences of your own. The goal: Checkmate in 9 moves or fewer.";
  const ran = await follows({ [ID]: [[0, chess(2)], [5_000, chess(2, { props: { chess_next: { game_id: OTHER, at: 1, moves: 0, lesson: intro } } })]], [OTHER]: [[0, chess(0)], [20_000, chess(2)]] });
  assert.equal(ran.ended, false);
  assert.equal(ran.lines[0][0], 5_000);
  assert.ok(ran.lines[0][1].includes(OTHER) && ran.lines[0][1].includes(intro), ran.lines[0][1]);
  assert.doesNotMatch(ran.lines[0][1], /Say nothing about it/);
  assert.deepEqual(ran.lines.slice(1), [[21_000, "Chess: You played m1. I played m2."]]);
});
