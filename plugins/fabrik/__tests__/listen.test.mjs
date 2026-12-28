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

const chess = (plies, more = {}) => ({ kind: "game", status: "playing", moves: Array.from({ length: plies }, (_, i) => ({ ply: i + 1 })), ...more });
const waitingAt = (ply, more = {}) => ({ claude_turn: { ply, ready_at: "2026-01-01T00:00:00.000Z", advice_uci: "e7e5", ...more } });
const poker = (number, seats, street = "preflop", status = "playing") => ({ kind: "game", status, seats: [{ kind: "person" }, { kind: "claude" }, { kind: "computer" }],
  hands: [{ number, street, actions: seats.map(seat => typeof seat === "number" ? { seat, by: "card" } : seat) }] });
const claudes = claimed => ({ kind: "claude", turn: { claimed } });

async function heard(kind, steps, { ms = 60_000, toAct = [], sleeps = {}, limit, real = 100 } = {}) {
  let clock = 0;
  const lines = [], asked = [];
  const at = list => list.filter(([from]) => from <= clock).at(-1)?.[1];
  const ran = listen({
    kind, id: ID, limit, now: () => clock, say: line => lines.push([clock, line]),
    sleep: async wait => { clock = sleeps[clock] ?? clock + wait; if (clock > ms) await new Promise(() => {}); },
    call: async (fn, args) => {
      asked.push([fn, args.p_record]);
      const state = at(steps);
      if (state instanceof Error) throw state;
      if (state === "hangs") await new Promise(() => {});
      return { version_id: JSON.stringify(state), payload: { properties: { [kind]: state } } };
    },
    connector: async (name, args) => { asked.push([name, args.game_id]); const next = at(toAct);
      return { hand: { to_act: next ? { kind: next.kind ?? next } : null }, ...(next?.kind ? { claude_turn: next.turn } : {}) }; },
  });
  const ended = await Promise.race([ran.then(() => true), new Promise(done => setTimeout(() => done(false), real))]);
  return { lines, asked, ended };
}

test("fabrik listen reads the game as the signed-in person and prints one line when Claude's turn stands unclaimed", async t => {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url, token: req.headers.authorization, body: JSON.parse(body) });
    const reads = seen.length;
    const state = reads < 2 ? chess(2) : reads < 5 ? chess(3, waitingAt(4)) : chess(4, { status: "resigned" });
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
  assert.deepEqual(out.trim().split("\n"), [
    `It's your turn in the chess game. Call chess_wait with game_id ${ID} and the last after_ply you had, do what its next says, then end your turn. This listener is still running.`,
    `The chess game is over, so this listener stopped. If you haven't said how it ended, call chess_wait with game_id ${ID} and the last after_ply you had.`,
  ]);
  assert.ok(seen.every(r => r.path === "/rest/v1/rpc/fabrik_show_record" && r.token === `Bearer ${TOKEN}` && r.body.p_record === ID), JSON.stringify(seen[0]));
});

test("each of Claude's chess turns gives one line, and a turn claimed within 2 seconds gives none", async () => {
  const { lines, ended } = await heard("chess", [
    [0, chess(2)], [5_000, chess(3, waitingAt(4))], [15_000, chess(4)],
    [20_000, chess(5, waitingAt(6))], [21_000, chess(5, waitingAt(6, { claimed_at: "2026-01-01T00:00:01.000Z" }))], [25_000, chess(6)],
    [30_000, chess(7, waitingAt(8))], [40_000, chess(6)], [45_000, chess(7, waitingAt(8, { ready_at: "2026-01-01T00:01:00.000Z" }))],
  ]);
  assert.deepEqual(lines.map(([at]) => at), [7_000, 32_000, 47_000]);
  assert.ok(lines.every(([, line]) => line.startsWith("It's your turn in the chess game.")));
  assert.equal(ended, false);
});

test("the listener stays silent while Claude thinks, and speaks once the person plays on after a marked move", async () => {
  const turn = more => chess(3, waitingAt(4, { ready_at: new Date(5_000).toISOString(), ...more }));
  const { lines } = await heard("chess", [[0, chess(2)], [5_000, turn({ think_ms: 20_000 })], [28_000, turn({ think_ms: 20_000, claimed_at: "x" })],
    [40_000, turn({ ready_at: new Date(40_000).toISOString(), play_on: true, think_ms: 0 })]]);
  assert.deepEqual(lines.map(([at]) => at), [27_000, 42_000]);
});

test("a computer whose clock is 30 seconds ahead or behind waits out Claude's thinking time all the same", async () => {
  for (const ahead of [30_000, -30_000]) {
    const { lines } = await heard("chess", [[0, chess(2)], [5_000, chess(3, waitingAt(4, { ready_at: new Date(5_000 - ahead).toISOString(), think_ms: 20_000 }))]]);
    assert.deepEqual(lines.map(([at]) => at), [27_000]);
  }
});

test("a listener started while Claude thinks waits only for the time left", async () => {
  const { lines } = await heard("chess", [[0, chess(3, waitingAt(4, { ready_at: new Date(-15_000).toISOString(), think_ms: 20_000 }))]]);
  assert.deepEqual(lines.map(([at]) => at), [7_000]);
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
  assert.deepEqual([long.ended, long.lines.length, long.lines[0][0]], [true, 1, RUN_MS]);
  assert.match(long.lines[0][1], /Start this listener on the chess game again/);
  const cards = await heard("poker", [[0, poker(1, [])], [15 * 60_000, poker(1, [0])]], { ms: RUN_MS + 5_000, toAct: [[0, "person"]] });
  assert.match(cards.lines.at(-1)[1], /Start this listener on the poker game again.* Then call poker_wait once/);
});

test("a read that fails for a while is tried again, and one that fails for a minute ends the listener with the reason", async () => {
  const back = await heard("chess", [[0, chess(2)], [5_000, new Error("offline")], [30_000, chess(3, waitingAt(4))]]);
  assert.deepEqual([back.ended, back.lines.map(([at]) => at)], [false, [32_000]]);
  const gone = await heard("chess", [[0, chess(2)], [5_000, new Error("Your sign-in has ended.")]], { ms: 90_000 });
  assert.equal(gone.ended, true);
  assert.equal(gone.lines[0][0], 5_000 + UNREAD_MS);
  assert.match(gone.lines[0][1], /couldn't be read: Your sign-in has ended\. Wait with chess_wait instead/);
  const bare = await heard("chess", [[0, chess(2)], [5_000, new Error("fetch failed")]], { ms: 90_000 });
  assert.match(bare.lines[0][1], /couldn't be read: fetch failed\. Wait with chess_wait instead/);
});

test("one failed read after the computer wakes doesn't end the listener, and reads that never answer do", async () => {
  const woke = await heard("chess", [[0, chess(2)], [600_000, new Error("fetch failed")], [602_000, chess(3, waitingAt(4))]], { ms: 620_000, sleeps: { 10_000: 600_000 } });
  assert.deepEqual([woke.ended, woke.lines.map(([at]) => at)], [false, [604_000]]);
  const hung = await heard("chess", [[0, chess(2)], [5_000, "hangs"]], { ms: 90_000, limit: 2, real: 5_000 });
  assert.equal(hung.ended, true);
  assert.match(hung.lines[0][1], /couldn't be read: fabrik didn't answer in/);
});

test("the skills move the listener to a new game and name each call of the wait tool, and no guide says a move starts it again", () => {
  const text = path => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  for (const kind of ["chess", "poker"]) {
    const skill = text(`setup/skills/${kind}/SKILL.md`);
    assert.match(skill, /The listener reads one game\. When the card says .* new `game_id`/);
    assert.match(skill, new RegExp(`While the listener runs, the agent never calls \`${kind}_wait\` to wait for .* It calls it after a line`));
    assert.doesNotMatch(skill, /never waits with/);
  }
  assert.doesNotMatch(text("docs/guides/27-chess.md"), /until you play/);
  for (const guide of ["27-chess", "28-poker"]) assert.match(text(`docs/guides/${guide}.md`), /after 20 minutes with no.* To start it listening again/);
});

test("a lesson, or a game of the other kind, stops the listener at once", async () => {
  const lesson = await heard("chess", [[0, { kind: "lesson", status: "waiting", moves: [] }]]);
  assert.deepEqual([lesson.ended, lesson.lines.length, lesson.lines[0][0]], [true, 1, 0]);
});
