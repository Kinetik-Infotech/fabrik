import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listen, QUIET_MS, RUN_MS, UNREAD_MS } from "../cli/listen.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "fabrik.mjs");
const REF = "abcdefghijklmnopqrst";
const EMAIL = "person@example.com";
const TOKEN = "access-token-of-person";
const ID = "11111111-2222-4333-8444-555555555555";

const by = i => (i % 2 ? "claude" : "person");
const chess = (plies, more = {}) => ({ kind: "game", status: "playing", side_lines: [], moves: Array.from({ length: plies }, (_, i) => ({ ply: i + 1, uci: `m${i + 1}`, by: by(i) })), ...more });
const thinking = (ply, more = {}) => ({ claude_turn: { ply, ready_at: "2026-01-01T00:00:00.000Z", advice_uci: "e7e5", ...more } });
const told = (state, after) => ({ say: state.moves.slice(after).map(m => `${m.by === "claude" ? "I" : "You"} played ${m.uci}.`).join(" "), next_after_ply: state.moves.length,
  board: { last_move: `move ${state.moves.length}`, white: ["king e1"], black: ["king e8"], taken_from_white: ["knight", "pawn"], taken_from_black: [], rows: ["8: r n b q k b n r", "7: p p p p p p p p"], files: "a b c d e f g h" },
  advantage: "It's level.", clock: { said: "You have 14:00, and I have 13:00." }, act: "Say the moves aloud." });
const poker = (number, seats, street = "preflop", status = "playing") => ({ kind: "game", status, seats: [{ kind: "person" }, { kind: "claude" }, { kind: "computer" }],
  hands: [{ number, street, actions: seats.map(seat => typeof seat === "number" ? { seat, by: "card" } : seat) }] });
const claudes = claimed => ({ kind: "claude", turn: { claimed } });

async function heard(kind, steps, { ms = 60_000, toAct = [], sleeps = {}, limit, real = 100, known } = {}) {
  let clock = 0;
  const lines = [], asked = [];
  const at = list => list.filter(([from]) => from <= clock).at(-1)?.[1];
  const ran = listen({
    kind, id: ID, limit, known, now: () => clock, say: line => lines.push([clock, line]),
    sleep: async wait => { clock = sleeps[clock] ?? clock + wait; if (clock > ms) await new Promise(() => {}); },
    call: async (fn, args) => {
      asked.push([fn, args.p_record]);
      const state = at(steps);
      if (state instanceof Error) throw state;
      if (state === "hangs") await new Promise(() => {});
      return { version_id: JSON.stringify(state), payload: { properties: { [kind]: state } } };
    },
    connector: async (name, args) => { asked.push([name, args.game_id, args.after_ply]); if (kind === "chess") return told(at(steps), args.after_ply); const next = at(toAct);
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
  const child = spawn(process.execPath, [CLI, "listen", "chess", ID], { cwd: folder, env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir() } });
  let out = "", err = "";
  child.stdout.on("data", d => { out += d; });
  child.stderr.on("data", d => { err += d; });
  const code = await new Promise(done => child.on("close", done));
  assert.equal(code, 0, err);
  assert.match(out, /^Chess: You played m3\. I played m4\.\nWhite: king e1\.\nBlack: king e8\.\nTaken from White: knight, pawn\. Taken from Black: nothing\.\n8: r n b q k b n r\n/);
  assert.match(out, /Then end your turn\. This listener is still running\.\n/);
  assert.match(out, /This listener stopped\.\n$/);
  assert.ok(seen.every(r => r.token === `Bearer ${TOKEN}`), JSON.stringify(seen[0]));
  assert.ok(seen.filter(r => r.path.startsWith("/rest/")).every(r => r.path === "/rest/v1/rpc/fabrik_show_record" && r.body.p_record === ID));
});

test("each move of Claude's gives one notice with both moves and the board, a second after it is played, and Claude needs no other call", async () => {
  const { lines, asked, ended } = await heard("chess", [
    [0, chess(2)], [5_000, chess(3, thinking(4))], [15_000, chess(4)], [20_000, chess(5)], [30_000, chess(6)],
  ]);
  assert.deepEqual(lines.map(([at]) => at), [16_000, 31_000]);
  assert.equal(lines[0][1], ["Chess: You played m3. I played m4.", "White: king e1.", "Black: king e8.", "Taken from White: knight, pawn. Taken from Black: nothing.", "8: r n b q k b n r", "7: p p p p p p p p", "   a b c d e f g h",
    "It's level. You have 14:00, and I have 13:00.", "Say the moves aloud.", "Then end your turn. This listener is still running."].join("\n"));
  assert.match(lines[1][1], /^Chess: You played m5\. I played m6\.\n/);
  assert.deepEqual(asked.filter(([name]) => name === "chess_wait").map(([, , after]) => after), [2, 4]);
  assert.equal(ended, false);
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

test("a move the person said gives no notice when chess_move told Claude's answer, and one when the answer took longer", async () => {
  const said = plies => { const game = chess(plies); game.moves[2].by = "claude_for_person"; return game; };
  assert.deepEqual((await heard("chess", [[0, chess(2)], [5_000, said(3)], [8_000, said(4)]])).lines, []);
  assert.deepEqual((await heard("chess", [[0, chess(2)], [5_000, said(3)], [30_000, said(4)]])).lines.map(([at]) => at), [31_000]);
});

test("a take-back is told with the board as it now is", async () => {
  const { lines } = await heard("chess", [[0, chess(4)], [5_000, chess(2, { side_lines: [{ from_ply: 3 }] })]]);
  assert.deepEqual(lines.map(([at, line]) => [at, line.split("\n")[0]]), [[6_000, "Chess: Moves were taken back."]]);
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
  assert.match(long.lines[1][1], /Start this listener on the chess game again, with 4 as its moves/);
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

test("the skills move the listener to a new game and name each call of the wait tool, and no guide says a move starts it again", () => {
  const text = path => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  for (const kind of ["chess", "poker"]) {
    const skill = text(`setup/skills/${kind}/SKILL.md`);
    assert.match(skill, /The listener reads one game\. When the card says .* new `game_id`/);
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
