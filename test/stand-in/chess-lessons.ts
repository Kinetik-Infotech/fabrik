import postgres from "npm:postgres@3.4.9";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "npm:jose@6.2.17";
import { Chess } from "../../setup/functions/_shared/vendor/chess.js-1.4.0/chess.js";
import { ENDINGS_TS, made, positionsOf, solved } from "../../plugins/fabrik/cards/make-endings.ts";
import { ENDINGS } from "../../setup/functions/fabrik-apps/chess-endings.ts";
import { answerEngine } from "../../setup/functions/_shared/engine-serve.ts";
import { FILES as ENGINE_FILES } from "../../setup/functions/chess-engine/files.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
const sql = postgres(DB, { max: 4, prepare: false, onnotice() {} });
let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen).slice(0, 2500)}`}`);
  if (!ok) failed++;
}

const { publicKey, privateKey } = await generateKeyPair("ES256");
const jwk = { ...(await exportJWK(publicKey)), kid: "stand-in", alg: "ES256", use: "sig" };
const tokenOf = (user: string) => new SignJWT({ role: "authenticated", aal: "aal1" })
  .setProtectedHeader({ alg: "ES256", kid: "stand-in" }).setSubject(user).setIssuedAt().setExpirationTime("10m").sign(privateKey);
const SERVICE_KEY = "stand-in-service-key";
const api = Deno.serve({ port: 0, onListen() {} }, async (req) => {
  if (new URL(req.url).pathname.startsWith("/functions/v1/chess-engine/")) return answerEngine(req, ENGINE_FILES, SERVICE_KEY);
  let claims: { sub?: string; aal?: string };
  try { claims = (await jwtVerify((req.headers.get("Authorization") ?? "").replace(/^Bearer /, ""), publicKey)).payload; }
  catch { return Response.json({ code: "PGRST301", message: "JWT could not be verified" }, { status: 401 }); }
  const path = new URL(req.url).pathname, fn = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path)?.[1];
  if (path === "/auth/v1/user") return Response.json({ id: claims.sub });
  if (!fn) return Response.json({ message: "Not found" }, { status: 404 });
  const body: Record<string, unknown> = await req.json().catch(() => ({})), keys = Object.keys(body);
  const procs = await sql`select p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'fabrik' and p.proname = ${fn}`;
  const proc = procs.filter((p) => keys.every((k) => (p.names ?? []).includes(k)))[0];
  if (!proc) return Response.json({ code: "PGRST202", message: `No fabrik.${fn} takes these arguments` }, { status: 404 });
  const cast = (k: string, i: number) => {
    const type = proc.types[proc.names.indexOf(k)] as string, value = `$${i + 1}::text::jsonb`;
    return /^jsonb?$/.test(type) ? `${value}::${type}` : type.endsWith("[]") ? `array(select jsonb_array_elements_text(${value}))::${type}` : `(${value} #>> '{}')::${type}`;
  };
  try {
    const [{ v }] = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: claims.sub, role: "authenticated", aal: claims.aal })}, true)`;
      await tx`set local role authenticated`;
      return await tx.unsafe(`select fabrik.${fn}(${keys.map((k, i) => `${k} => ${cast(k, i)}`).join(", ")}) as v`, keys.map((k) => body[k] == null ? null : JSON.stringify(body[k])));
    });
    return Response.json(v);
  } catch (err) {
    const e = err as { code?: string; message: string; detail?: string; hint?: string };
    return Response.json({ code: e.code, message: e.message, details: e.detail ?? null, hint: e.hint ?? null }, { status: 400 });
  }
});
for (const [k, x] of Object.entries({ SUPABASE_URL: `http://127.0.0.1:${api.addr.port}`, SUPABASE_PUBLISHABLE_KEY: "publishable-key", SUPABASE_ANON_KEY: "publishable-key",
  SUPABASE_JWKS: JSON.stringify({ keys: [jwk] }), SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, SUPABASE_FUNCTION_SLUG: "fabrik-apps", SUPABASE_DB_URL: DB })) Deno.env.set(k, x);

let handler: ((req: Request) => Promise<Response>) | undefined;
const serve = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = (h: typeof handler) => { handler = h; return { finished: Promise.resolve(), shutdown() {} }; };
await import(new URL("../../setup/functions/fabrik-apps/index.ts", import.meta.url).href);
(Deno as unknown as { serve: unknown }).serve = serve;

// deno-lint-ignore no-explicit-any
type Any = any;
let rpcId = 1, pass = "", skipped = 0;
const realNow = Date.now;
Date.now = () => realNow() + skipped;

async function setUp() {
  const owner = crypto.randomUUID(), pat = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${owner}, 'owner@lessons.example'), (${pat}, 'pat@lessons.example')`;
  const [first] = await sql`select actor_id from fabrik.actor where authority_class='administrator' and actor_kind='human' and enabled order by actor_id limit 1`;
  const h = first ? first.actor_id : (await sql`select fabrik_private.provision_first_administrator(${owner}::uuid, 'Lessons owner') as h`)[0].h;
  const [{ p }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${pat}::uuid, 'Pat Player', 'human', null, 'restricted', false) as p`;
  await sql`select fabrik_private.add_scope('lessons_pat', 'Pat private', 'Stand-in private scope', true, ${p}::uuid, ${h}::uuid, 'Stand-in')`;
  return await tokenOf(pat);
}
const token = await setUp();
async function ask(method: string, params: Record<string, unknown>): Promise<Any> {
  const res = await handler!(new Request("http://127.0.0.1/fabrik-apps", { method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Forwarded-Host": "abcdefghijklmnopqrst.supabase.co", "X-Forwarded-Proto": "https", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }) }));
  const text = await res.text(), json = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") || text;
  return JSON.parse(json)?.result ?? { isError: true, content: [{ text }] };
}
const call = (name: string, args: Record<string, unknown>) => ask("tools/call", { name, arguments: args });
const v = (r: Any): Any => r.structuredContent, textOf = (r: Any): string => r.content?.map((c: { text: string }) => c.text).join(" ") ?? "";
const card = async (name: string, args: Record<string, unknown>) => {
  const r = await call("card_call", { card: "chess", name, arguments: { ...args, pass } });
  if (v(r)?.pass) pass = v(r).pass;
  return r;
};

async function rpc(fn: string, args: Record<string, unknown>): Promise<Any> {
  const res = await fetch(`http://127.0.0.1:${api.addr.port}/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args), headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  if (!res.ok) throw new Error(await res.text());
  return await res.json();
}

const tables = solved();
type Score = { score_cp?: number; mate?: number };
const line = (uci: string, s: Score) => ({ uci: [uci], ...s });
async function play(id: string, ply: number, uci: string, by: "person" | "claude", score: Score, best: string, mark?: string): Promise<Any> {
  const over = score.score_cp !== undefined && Math.abs(score.score_cp) >= 100_000, scored = { ...score, lines: over ? [] : [line(best, score)], ...(mark ? { mark } : {}) };
  if (by === "person") return card("card_chess_save", { game_id: id, move: { ply, uci, ...scored }, moved_ms_ago: 0 });
  let reply = await card("card_chess_reply", { game_id: id, ply, uci });
  const think = v(reply)?.count < ply ? v(reply)?.claude_turn?.think_ms ?? 0 : 0;
  if (think) { skipped += think; reply = await card("card_chess_reply", { game_id: id, ply }); }
  const saved = await card("card_chess_save", { game_id: id, move: { ply, uci, ...scored }, kept: true, moved_ms_ago: 0 });
  return v(reply)?.progress ? reply : saved;
}
const sq = (s: string) => "abcdefgh".indexOf(s[0]) + (Number(s[1]) - 1) * 8;
function leftTo(lesson: string, b: Any): number {
  const men: number[] = [];
  let k = 0, black = 0;
  for (const row of b.board()) for (const p of row) if (p) { if (p.type !== "k") men.push(sq(p.square)); else if (p.color === "w") k = sq(p.square); else black = sq(p.square); }
  return men.length < (lesson === "two-rooks" ? 2 : 1) ? 0 : tables[lesson].movesToMate(k, men.sort((x, y) => x - y), black);
}
const ucis = (b: Any): string[] => b.moves({ verbose: true }).map((m: Any) => m.from + m.to);
function after<T>(b: Any, uci: string, fn: () => T): T { b.move({ from: uci.slice(0, 2), to: uci.slice(2, 4) }); const r = fn(); b.undo(); return r; }
const longest = (lesson: string, b: Any) => Math.max(...ucis(b).map((u) => after(b, u, () => leftTo(lesson, b) || 99)));
const bestOf = (lesson: string, b: Any): string => ucis(b).map((u) => [u, after(b, u, () => b.isCheckmate() ? 0 : b.isGameOver() ? 999 : longest(lesson, b))] as const).sort((x, y) => x[1] - y[1])[0][0];
const defence = (lesson: string, b: Any): string => ucis(b).map((u) => [u, after(b, u, () => leftTo(lesson, b) || -1)] as const).sort((x, y) => y[1] - x[1])[0][0];
async function mate(data: Any, lesson: string, stray = 0): Promise<{ last: Any; moves: number }> {
  const b = new Chess(data.game.start_fen), id = data.game_id;
  let last: Any, moves = 0, ply = 1;
  const waits = ["a1a2"];
  while (!b.isGameOver()) {
    const wander = moves < stray ? ucis(b).find((u) => after(b, u, () => !b.isGameOver() && longest(lesson, b) < 99 && longest(lesson, b) >= leftTo(lesson, b))) : undefined;
    const mine = wander ?? bestOf(lesson, b);
    b.move({ from: mine.slice(0, 2), to: mine.slice(2, 4) }); moves++;
    last = await play(id, ply++, mine, "person", b.isCheckmate() ? { score_cp: 100_000 } : { mate: longest(lesson, b) }, b.isGameOver() ? waits[0] : defence(lesson, b));
    if (last.isError) throw new Error(textOf(last));
    if (b.isGameOver()) break;
    const his = defence(lesson, b);
    b.move({ from: his.slice(0, 2), to: his.slice(2, 4) });
    last = await play(id, ply++, his, "claude", { mate: leftTo(lesson, b) }, bestOf(lesson, b));
    if (last.isError) throw new Error(textOf(last));
  }
  return { last, moves };
}

type Ply = [uci: string, score: number, mark?: "blunder" | "missed"];
async function gameOf(plies: Ply[]): Promise<{ id: string; ended: Any }> {
  const shown = await call("show_chess", { new_game: true });
  pass = shown._meta?.pass ?? pass;
  const id = v(shown).game_id as string;
  for (const [i, [uci, score, mark]] of plies.entries()) {
    const r = await play(id, i + 1, uci, i % 2 ? "claude" : "person", { score_cp: score }, "a2a3", mark);
    if (r.isError) throw new Error(`${uci}: ${textOf(r)}`);
  }
  const ended = await card("card_chess_save", { game_id: id, resign: true });
  if (ended.isError) throw new Error(textOf(ended));
  return { id, ended };
}
const THROWN_AWAY: Ply[] = [
  ["e2e4", 30], ["e7e5", 30], ["g1f3", 30], ["b8c6", 30], ["f1c4", 10], ["f8c5", 10], ["e1g1", 10], ["g8f6", 10], ["d2d3", 10], ["d7d6", 10],
  ["c2c3", -10], ["a7a6", -10], ["c4b3", -10], ["c5a7", -10], ["h2h3", -40], ["e8g8", -40], ["b1d2", -40], ["c8e6", -40], ["f1e1", -40], ["d8d7", -40],
  ["d2f1", -100], ["f8e8", 520], ["f1g3", 120, "blunder"], ["h7h6", 120], ["f3h4", 120], ["d6d5", 120], ["h4f5", 100]];
const STALEMATED: Ply[] = [
  ["e2e3", 20], ["a7a5", 20], ["d1h5", 0], ["a8a6", 100], ["h5a5", 100], ["h7h5", 100], ["h2h4", 100], ["a6h6", 100], ["a5c7", 100], ["f7f6", 400],
  ["c7d7", 400], ["e8f7", 500], ["d7b7", 500], ["d8d3", 900], ["b7b8", 900], ["d3h7", 1200], ["b8c8", 1200], ["f7g6", 1500]];
const open = async (lesson: string) => {
  const r = await call("show_chess", { lesson }), data = r._meta?.card_data;
  if (!data) throw new Error(textOf(r));
  pass = r._meta.pass;
  return { id: data.game_id as string, game: data.game, text: textOf(r) };
};
const moved = (fen: string, uci: string) => { const b = new Chess(fen); b.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); return b; };
async function answered(id: string, ply: number, uci: string): Promise<Any> {
  let reply = await card("card_chess_reply", { game_id: id, ply, uci });
  const think = v(reply)?.count < ply ? v(reply)?.claude_turn?.think_ms ?? 0 : 0;
  if (think) { skipped += think; reply = await card("card_chess_reply", { game_id: id, ply }); }
  const made = v(reply)?.moves?.find((m: Any) => m.ply === ply);
  if (!made) throw new Error(`Claude played nothing at ply ${ply}: ${textOf(reply)}`);
  return made;
}
async function puzzle(at: Any, id: string, miss: boolean): Promise<Any> {
  const line = at.drill.line as string[];
  let last: Any, b = moved(at.start_fen, line[0]);
  for (let ply = 2; ply <= line.length; ply += 2) {
    const wrong = miss ? ucis(b).find((u) => u !== line[ply - 1].slice(0, 4) && after(b, u, () => !b.isGameOver())) : undefined;
    last = await play(id, ply, wrong ?? line[ply - 1], "person", { score_cp: 300 }, "a2a3");
    if (last.isError) throw new Error(textOf(last));
    if (wrong) return last;
    b = moved(b.fen(), line[ply - 1]);
    if (ply === line.length) return last;
    const reply = await answered(id, ply + 1, ucis(b).find((u) => u !== line[ply].slice(0, 4)) ?? line[ply]);
    if (reply.uci !== line[ply]) throw new Error(`The puzzle's answer is ${line[ply]}, and Claude played ${reply.uci}`);
    b = moved(b.fen(), line[ply]);
  }
  return last;
}
async function playedLessons() {
  const { PLANS, PLAYED_ENDINGS } = await import("../../setup/functions/fabrik-apps/chess-positions.ts");
  const { endReached, outcomeOf } = await import("../../setup/functions/fabrik-apps/chess-lessons.ts"), { OPENINGS } = await import("../../setup/functions/fabrik-apps/chess-openings.ts");
  const maker = await import("../../plugins/fabrik/cards/make-positions.ts"), puzzles = await import("../../plugins/fabrik/cards/make-puzzles.ts");
  const turns = (rows: [string, ...unknown[]][]) => rows.filter(([fen]) => fen.includes(" w ")).length;
  check("chess-positions.ts is what make-positions.ts writes, and its king and pawn positions are the ones its table gives",
    Deno.readTextFileSync(maker.POSITIONS_TS) === maker.made(PLAYED_ENDINGS as Any, PLANS as Any) && Object.entries(maker.pawnEndings()).every(([l, rows]) => same(rows, PLAYED_ENDINGS[l])), maker.POSITIONS_TS);
  check("each ending lesson holds 60 different legal positions, half of them as white",
    same(Object.keys(PLAYED_ENDINGS).sort(), ["opposition", "passed-pawn", "queening", "rook-behind", "rook-in-front"]) &&
      Object.values(PLAYED_ENDINGS).every((rows) => rows.length === 60 && new Set(rows.map((x) => x[0])).size === 60 && turns(rows) === 30 && rows.every(([fen]) => !new Chess(fen).isGameOver())), Object.entries(PLAYED_ENDINGS).map(([l, rows]) => [l, rows.length, turns(rows)]));
  const untrue = Object.entries(PLANS).flatMap(([l, rows]) => rows.filter(([fen, , uci, plan]) => maker.planAt(l, fen, uci) !== plan).map(([fen]) => `${l} ${fen}`));
  check("each planning lesson holds ten positions, and each plan is true of its own", same(Object.keys(PLANS).sort(), ["good-and-bad", "open-files", "trades", "weak-squares"]) && Object.values(PLANS).every((r) => r.length === 10) && !untrue.length, untrue);
  const dark = (square: string) => (square.charCodeAt(0) + Number(square[1])) % 2 === 0;
  const misread = Object.entries(PLANS).flatMap(([l, rows]) => rows.filter(([fen, cp, uci, plan]) => {
    const b = new Chess(fen), us = b.turn(), to = uci.slice(2, 4), men = b.board().flat().filter(Boolean) as Any[], bad = /^The bishop on (\w\d)/.exec(plan)?.[1];
    if (cp === 0 || /shut it in/.test(plan)) return true;
    if (l === "open-files") return men.some((m) => m.color === us && "rq".includes(m.type) && m.square[0] === to[0]);
    if (l === "weak-squares") return us === "w" ? Number(to[1]) < 5 : Number(to[1]) > 4;
    return l === "good-and-bad" && /can't reach/.test(plan) && dark(bad!) === dark(to);
  }).map(([fen, , uci]) => `${l} ${uci} ${fen}`));
  check("no plan takes a file the person already holds, calls a square in their own half weak, says a bishop can't reach a square of its own colour, or starts from a forced draw", !misread.length, misread);
  const shipped = JSON.parse(Deno.readTextFileSync(`${puzzles.PUZZLES_FOLDER}${puzzles.PUZZLES_FILE}`)) as Record<string, Any[]>;
  const unsound = Object.entries(shipped).flatMap(([l, rows]) => rows.filter((r) => !puzzles.sound(l, r) || r.length !== 4 || r[3] < 400 || r[3] >= 2200).map((r) => `${l} ${r[0]}`));
  check("each tactics lesson ships 558 puzzles whose moves are legal, and end in checkmate in a mating lesson, and chess-puzzles.ts pins their file",
    Object.keys(shipped).length === 9 && Object.values(shipped).every((r) => r.length === 558) && !unsound.length && Deno.readTextFileSync(puzzles.PUZZLES_TS) === puzzles.made(), unsound.slice(0, 5));

  const first = await open("forks");
  SHOW("a puzzle", first.text);
  check("a puzzle opens with Claude's move on the board, and the agent is given the idea and never the answer",
    first.game.moves.length === 1 && first.game.moves[0].by === "claude" && first.game.drill.says === "Find the best moves" && /The idea: One piece attacks two/.test(first.text) && !first.text.includes(first.game.drill.line[1]), first.text);
  const wrong = v(await puzzle(first.game, first.id, true)), after1 = lessonIn(wrong.progress, "forks");
  const readEnd = v(await call("chess_wait", { game_id: first.id, after_ply: 1, seconds: 1 }));
  SHOW("a wrong move", { drill: wrong.drill, after1, readEnd });
  check("a wrong move ends the puzzle, and the card and the agent are given the right moves",
    wrong.status === "done" && wrong.drill.outcome.why === "missed" && same(wrong.drill.answer, first.game.drill.line.slice(1)) && wrong.drill.answer_from === first.game.moves[0].fen_after && after1.tried === 1 && after1.right === 0 && !!readEnd.lesson.answer, { wrong, readEnd });
  const retry = v(await card("card_chess_lesson", { game_id: first.id, again: true })), redone = v(await puzzle(retry.game, retry.game_id, false));
  check("the same puzzle again can be solved, and doesn't count towards the set", redone.drill.outcome.why === "solved" && lessonIn(redone.progress, "forks").tried === 1 && lessonIn(redone.progress, "forks").right === 0, redone);
  const redoneEnd = v(await call("chess_wait", { game_id: retry.game_id, after_ply: 1, seconds: 1 })).lesson;
  SHOW("the same puzzle again", { told: retry.intro, redoneEnd });
  check("the agent is told the same puzzle again isn't the set's next, and that it doesn't count", /the same puzzle again/.test(retry.intro) && !/puzzle \d+ of the set/.test(retry.intro) && redoneEnd.outcome.counts === false && /doesn't count/.test(redoneEnd.outcome.said), { told: retry.intro, redoneEnd });
  let id = retry.game_id as string, last: Any;
  const seen = new Set<string>([first.game.start_fen]), ratings: number[] = [first.game.drill.rating];
  for (let n = 2; n <= 10; n++) {
    const at = v(await card("card_chess_lesson", { game_id: id }));
    id = at.game_id; seen.add(at.game.start_fen); ratings.push(at.game.drill.rating);
    if (n === 2) {
      const back = await card("card_chess_take_back", { game_id: id }), spoken = await call("chess_move", { game_id: id, take_back: true });
      check("a move in a puzzle can't be taken back", back.isError && spoken.isError && /puzzle/.test(textOf(back)) && !/show_chess/.test(textOf(spoken)) && /Again on the card/.test(textOf(spoken)), { back, spoken });
    }
    last = v(await puzzle(at.game, id, n === 2));
  }
  const set = lessonIn(last.progress, "forks"), nextDay = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  SHOW("a set", { set, ratings });
  check("eight right of ten different puzzles pass the set, the two misses bring it back the next day, and the puzzles get harder as they are solved",
    seen.size === 10 && set.passed && set.last_set === 8 && set.tried === 0 && set.due_at === nextDay && ratings[9] > ratings[2], { set, ratings });

  const table = maker.pawnTable();
  const queenIt = async (id: string, start: string) => {
    const b = new Chess(start), you = b.turn();
    const winning = () => {
      const men = b.board().flat().filter(Boolean) as Any[], at = (type: string, mine: boolean) => { const m = men.find((p) => p.type === type && (p.color === you) === mine); return m ? sq(m.square) ^ (you === "w" ? 0 : 56) : -1; };
      return at("q", true) >= 0 ? !b.isGameOver() && ucis(b).every((u) => after(b, u, () => b.board().flat().some((p: Any) => p?.type === "q"))) : table.black(at("k", true), at("p", true), at("k", false));
    };
    for (let ply = 1; ply < 60; ply++) {
      const all = b.moves({ verbose: true }) as Any[], mine = b.turn() === you;
      const m = mine ? all.find((x) => { if (x.promotion && x.promotion !== "q") return false; b.move(x); const ok = winning(); b.undo(); return ok && (x.promotion || x.piece === "p"); }) ?? all.find((x) => { b.move(x); const ok = !x.promotion && winning(); b.undo(); return ok; }) : all[0];
      b.move(m);
      const r = await play(id, ply, m.from + m.to + (m.promotion ?? ""), mine ? "person" : "claude", { score_cp: you === "w" ? 900 : -900 }, "a2a3");
      if (r.isError) throw new Error(textOf(r));
      if (m.promotion) return v(r);
    }
    throw new Error("The pawn never queened");
  };
  const pawn = await open("queening"), queened = await queenIt(pawn.id, pawn.game.start_fen);
  SHOW("queened", { drill: queened.drill });
  check("a pawn ending ends as soon as the pawn queens safely, and counts one of the three", queened.status === "done" && queened.drill.outcome.why === "won" && lessonIn(queened.progress, "queening").in_a_row === 1, queened);
  const sameWon = v(await card("card_chess_lesson", { game_id: pawn.id, again: true })), wonTwice = await queenIt(sameWon.game_id, sameWon.game.start_fen);
  const wonTwiceEnd = v(await call("chess_wait", { game_id: sameWon.game_id, after_ply: 0, seconds: 1 })).lesson;
  SHOW("the same position won again", { drill: wonTwice.drill, wonTwiceEnd });
  check("a position already won counts nothing when it is played again, and the agent is told so",
    sameWon.game.start_fen === pawn.game.start_fen && wonTwice.drill.outcome.why === "won" && lessonIn(wonTwice.progress, "queening").in_a_row === 1 && wonTwiceEnd.outcome.counts === false && /doesn't count/.test(wonTwiceEnd.outcome.said), { wonTwice, wonTwiceEnd });
  const left = v(await card("card_chess_lesson", { game_id: pawn.id, lesson: "queening" }));
  await card("card_chess_save", { game_id: left.game_id, resign: true });
  const mended = v(await card("card_chess_lesson", { game_id: left.game_id, again: true })), won = await queenIt(mended.game_id, mended.game.start_fen);
  check("a position that was missed counts when it is played again and won", won.drill.outcome.why === "won" && lessonIn(won.progress, "queening").in_a_row === 1, won);

  const state = (more: Any) => ({ version: 1, kind: "game", rating: 3190, person_colour: "white", start_fen: "x", status: "playing", side_lines: [], hints: [], training: true, ...more }) as Any;
  const shuffled = (n: number, fen: string, cp: number) => Array.from({ length: n }, (_, i) => ({ ply: i + 1, uci: "a1a2", san: "Ra2", by: i % 2 ? "claude" : "person", score_cp: cp, lines: [], fen_after: fen }));
  const ends = (drill: Any, moves: Any[]) => { const s = state({ drill, moves }); return endReached(s) ? outcomeOf({ ...s, status: "done" }).why : null; };
  const hold = { lesson: "rook-behind", position: "x", goal: "hold", target: 25 }, win = { lesson: "queening", position: "x", goal: "win" };
  const withPawn = "4k3/8/8/8/8/8/4P3/4K3 b - - 0 1", bareKings = "4k3/8/8/8/8/8/8/4K3 b - - 0 1";
  const endings = [ends(hold, shuffled(47, withPawn, 0)), ends(hold, shuffled(49, withPawn, 0)), ends(hold, shuffled(49, withPawn, -700)), ends(win, shuffled(5, withPawn, 900)), ends(win, shuffled(5, bareKings, 0)), ends(win, shuffled(5, bareKings, -700))];
  check("a draw is held at the 25th move and not before, and a lesson to win ends when the pawn is gone", same(endings, [null, "held", "lost", null, "drawn", "lost"]), endings);

  const book = new Set((OPENINGS as Any[]).map((o) => o[2].split(" ").slice(0, 2).join(" ")));
  const developed = async (order: string[]) => {
    const at = await open("development-white"), g = new Chess(at.game.start_fen), plan = [...order];
    for (let ply = 1; ply < 20; ply++) {
      const legal = ucis(g);
      const uci = ply % 2 ? plan.splice(Math.max(0, plan.findIndex((u) => legal.includes(u))), 1)[0] : (await answered(at.id, ply, legal[0])).uci;
      g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: "q" });
      if (ply % 2) { const r = await play(at.id, ply, uci, "person", { score_cp: 20 }, "a2a3"); if (r.isError) throw new Error(`${uci} ${g.fen()}: ${textOf(r)}`); if (ply === 19) return { id: at.id, end: v(r), first: g.history().slice(0, 2).join(" "), says: at.game.drill.says }; }
      else if (ply === 2) { const so = v(await call("chess_wait", { game_id: at.id, after_ply: 0, seconds: 1 })); check("in a development lesson the agent has what is done so far", so.lesson.so_far.knights_and_bishops_out === 0 && so.lesson.so_far.castled === false, so.lesson); }
    }
    throw new Error("The lesson did not end");
  };
  const well = await developed(["e2e3", "g1f3", "f1e2", "e1g1", "b2b3", "c1b2", "d2d3", "b1d2", "h2h3", "a2a3", "g2g3", "c2c3", "f1e1", "a1c1", "d1c2"]);
  const badly = await developed(["a2a3", "h2h3", "b2b3", "g2g3", "a1a2", "a2a1", "h1h2", "h2h1", "a3a4", "h3h4", "f2f3", "b3b4", "g3g4", "a1a2", "h1h2"]);
  SHOW("development", { well, badly });
  check("ten developing moves pass a try, ten that develop nothing don't, and the lesson says what is missing",
    well.end.drill.outcome.why === "played" && well.end.drill.outcome.moves === 10 && badly.end.drill.outcome.why === "short" && same(badly.end.drill.outcome.missed.slice(0, 2), ["pieces", "castled"]), { well, badly });
  const afterwards = v(await call("chess_wait", { game_id: well.id, after_ply: 18, seconds: 1 }));
  check("after a development lesson the agent is asked for the plan for the middle of the game, from the engine's lines and the pawns", /plan for the middle of the game/.test(afterwards.act) && /pawns/.test(afterwards.act) && /knights before the bishops/.test(afterwards.lesson.idea), afterwards);
  check("Claude opens with a move of a named opening, whatever move the card suggests", [well, badly].every((x) => [...book].some((l) => l === x.first)), [well.first, badly.first]);

  const plan = await open("trades"), row = PLANS.trades.find(([fen]) => fen === plan.game.start_fen)!;
  check("a planning lesson gives the agent the plan to keep back", plan.text.includes(row[3]) && /keep back/.test(plan.text) && plan.game.drill.says === "8 moves: find the plan" && !JSON.stringify(plan.game.drill).includes(row[3]), plan.text);
  const quit = v(await card("card_chess_save", { game_id: plan.id, resign: true })), over = v(await call("chess_game", { game_id: plan.id }));
  SHOW("a plan", { text: plan.text, over: over.lesson });
  check("once it is over the agent has the plan to tell", quit.drill.outcome.why === "stopped" && over.lesson.plan === row[3] && !over.lesson.plan_to_keep_back, over.lesson);
}
const SHORT: Ply[] = [["d2d4", 20], ["d7d5", 20], ["d1d3", -40], ["g8f6", -40], ["c1f4", -40], ["e7e6", -40]];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const lessonIn = (p: Any, id: string) => p.lessons.find((l: Any) => l.lesson === id);
const SHOW = Deno.env.get("SHOW_RUN") ? (n: string, x: unknown) => console.log(`## ${n}\n${typeof x === "string" ? x : JSON.stringify(x)}`) : () => {};

try {
  const { assessmentOf, figuresOf, nextPosition, NO_LESSONS, outcomeOf, ownGames, scheduled, withLesson, withPlayed } = await import("../../setup/functions/fabrik-apps/chess-lessons.ts");
  const { FIRST_PROGRESS, summaryOf, withRecommended } = await import("../../setup/functions/fabrik-apps/chess.ts");
  const positions = positionsOf(tables);
  check("chess-endings.ts is what make-endings.ts writes", Deno.readTextFileSync(ENDINGS_TS) === made(positions), ENDINGS_TS);
  check("the longest checkmates are 7 moves with two rooks, 10 with the queen and 16 with the rook",
    same(Object.entries(tables).map(([k, t]) => [k, t.longest]), [["two-rooks", 7], ["queen-and-king", 10], ["rook-and-king", 16]]), Object.entries(tables).map(([k, t]) => [k, t.longest]));
  const wrong = Object.entries(ENDINGS).flatMap(([lesson, rows]) => rows.filter(([fen, least]) => {
    const b = new Chess(fen);
    return b.turn() !== "w" || b.isGameOver() || leftTo(lesson, b) !== least || least < Math.ceil(tables[lesson].longest / 2);
  }));
  check("each shipped checkmate position is legal, has White to move, and holds the fewest moves the table gives, 150 to a lesson",
    !wrong.length && Object.values(ENDINGS).every((r) => r.length === 150 && new Set(r.map((x) => x[0])).size === 150), wrong);

  const unplayed = await call("chess_progress", { assess: true });
  check("with no game played, the assessment says there are too few games, and every lesson is open but the one from their own games",
    v(unplayed).assessment.too_few === true && v(unplayed).lessons.length === 24 && same(v(unplayed).lessons.filter((l: Any) => !l.open).map((l: Any) => l.lesson), ["own-games"]), v(unplayed));
  const early = await call("chess_progress", { recommend: [{ lesson: "rook-and-king", reason: "A good first checkmate to learn." }] });
  check("with too few games a lesson is recommended without a game", v(early)?.recommended?.[0]?.lesson === "rook-and-king", early);

  const lost = await gameOf(THROWN_AWAY), short = await gameOf(SHORT);
  const bare = await gameOf(SHORT);
  const poll = await card("card_chess_poll", { game_id: bare.id, since_ply: 6, lessons: true });
  check("once a game is over the card is given the lessons recommended", same(v(poll).recommended?.map((x: Any) => x.name), ["Rook and king"]), v(poll));
  const assessed = v(await call("chess_progress", { assess: true }));
  SHOW("assessment", assessed.assessment);
  const a = assessed.assessment;
  check("the assessment's figures are the ones worked out by hand from the three games' scores", same(a, {
    games: 3, games_with_figures: 3,
    opening: { pawns_lost_a_game: 0.6, castled_in: 1, pieces_out_a_game: 1.7, queen_early_in: 2,
      met_most: [{ opening: "Amazon Attack", as: "white", games: 2, pawns_lost_a_game: 0.6 }, { opening: "Italian Game", as: "white", games: 1, pawns_lost_a_game: 0.7 }] },
    tactics: { blunders_a_game: 0.3, missed_chances_a_game: 0 },
    middle: { pawns_lost_a_game: 0.3, slow_moves_a_game: 0.3 },
    ending: { games_reached: 0, pawns_lost_a_game: null },
    finishing: { games_with_a_won_position: 1, won: 0, lost: 1, drawn: 0, moves_to_win: null, not_won: [lost.id] },
    cost_most: [
      { game_id: lost.id, date: a.cost_most[0].date, result: "lost", pawns_lost: 5.5, blunders_at_ply: [23], missed_chances_at_ply: [], won_position_at_ply: 22 },
      { game_id: short.id, date: a.cost_most[0].date, result: "lost", pawns_lost: 0.6, blunders_at_ply: [], missed_chances_at_ply: [] },
      { game_id: bare.id, date: a.cost_most[0].date, result: "lost", pawns_lost: 0.6, blunders_at_ply: [], missed_chances_at_ply: [] }],
  }), a);

  const [kept] = await sql`select v.record_id, v.payload from fabrik.record_version v join fabrik.record r using (record_id) join fabrik.scope s using (scope_id)
    where s.code = 'lessons_pat' and v.title = 'Chess progress' order by v.change_no desc limit 1`;
  const older = { ...kept.payload.properties, chess_progress: { ...kept.payload.properties.chess_progress, games: kept.payload.properties.chess_progress.games.map((g: Any) => ({ ...g, figures: undefined })) } };
  const change = await rpc("fabrik_change_record", { p_record: kept.record_id, p_reason: "Games saved before figures were kept", p_fields: { properties: older }, p_title: null, p_preview: true });
  await rpc("fabrik_save_version", { p_request: change.request, p_authorisation_id: change.authorisation_id ?? null });
  const bareCard = v(await call("chess_progress", {})), filled = v(await call("chess_progress", { assess: true }));
  check("games saved before figures were kept get them at the next assessment, and it gives the same figures",
    bareCard.lessons.find((l: Any) => l.lesson === "own-games").open === false && same(filled.assessment, a), { bareCard, filled });

  const refusals = await Promise.all([
    [{ lesson: "castling", reason: "You left your king in the centre." }], [{ lesson: "own-games", reason: "You were winning and it was lost.", game_id: crypto.randomUUID() }],
    [{ lesson: "own-games", reason: "You were winning and it was lost." }], [1, 2].map(() => ({ lesson: "own-games", reason: "You were winning and it was lost.", game_id: lost.id })),
  ].map((recommend) => call("chess_progress", { recommend })));
  SHOW("refusals", refusals.map(textOf));
  check("a lesson fabrik doesn't have, a game that isn't listed, no game at all and the same lesson twice are each refused",
    refusals.every((r) => r.isError) && /Invalid option/.test(textOf(refusals[0])) && /not a finished game/.test(textOf(refusals[1])) && /Give game_id/.test(textOf(refusals[2])) && /there twice/.test(textOf(refusals[3])), refusals.map(textOf));
  await call("chess_progress", { recommend: [{ lesson: "own-games", reason: "You were winning by move 11 and then resigned.", game_id: lost.id }, { lesson: "rook-and-king", reason: "You have no practice at this checkmate.", game_id: short.id }] });
  const told = v(await card("card_chess_progress", {})).progress;
  check("a good recommendation is given back by the card, with its reason", same(told.recommended, [{ lesson: "own-games", name: "Win from ahead", reason: "You were winning by move 11 and then resigned." }, { lesson: "rook-and-king", name: "Rook and king", reason: "You have no practice at this checkmate." }]), told);
  const noted = await call("chess_progress", { game_id: lost.id, notes: [{ id: "early-castle", said: "Castles early and brings both knights out.", seen: 1, last_game_id: lost.id, evidence: [{ game_id: lost.id, ply: 7 }] }] });
  SHOW("notes saved", textOf(noted));
  check("the answer that saves the agent's notes says to assess next", /assess true/.test(textOf(noted)), noted);

  const own = await card("card_chess_lesson", { game_id: bare.id, lesson: "own-games" }), ownGame = v(own).game;
  const ownStart = new Chess();
  for (const [uci] of THROWN_AWAY.slice(0, 22)) ownStart.move({ from: uci.slice(0, 2), to: uci.slice(2, 4) });
  check("your own game starts again from the move it was won, with the person's colour and that game's rating, and no clock",
    ownGame.start_fen === ownStart.fen() && ownGame.person_colour === "white" && ownGame.rating === 800 && !ownGame.clock && ownGame.training && ownGame.drill.name === "Win from ahead", ownGame);
  const quit = await card("card_chess_save", { game_id: v(own).game_id, resign: true });
  const stopped = v(quit);
  SHOW("stopped", stopped);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  check("a lesson that is stopped isn't passed, comes back the next day, and doesn't count as a game",
    stopped.drill.outcome.why === "stopped" && lessonIn(stopped.progress, "own-games").due_at === tomorrow && stopped.progress.lost === 3 && stopped.progress.games.length === 3, stopped);

  const began = await card("card_chess_lesson", { game_id: v(own).game_id, lesson: "rook-and-king" });
  let at = v(began), rows: unknown[] = [];
  const starts = new Set<string>([at.game.start_fen]);
  const mine = await card("card_chess_open", { game_id: at.game_id }), shown = await call("show_chess", {});
  check("with a lesson in play, Back to my game and a plain request for chess open a game, never the lesson",
    !v(mine).game.drill && !shown._meta.card_data.game.drill, { mine: v(mine), shown: shown._meta.card_data });
  for (let n = 1; n <= 3; n++) {
    const done = await mate(at, "rook-and-king"), end = v(done.last);
    rows.push([end.drill.outcome, lessonIn(end.progress, "rook-and-king"), end.progress.rating]);
    if (n === 1) {
      const waited = v(await call("chess_wait", { game_id: at.game_id, after_ply: end.count - 1, seconds: 1 }));
      SHOW("waited", waited);
      check("after one of the three checkmates the agent is told it counts and how many the lesson needs, never that it is passed",
        waited.lesson.outcome.counts === true && !("passed" in waited.lesson.outcome) && /so it counts\. The lesson is passed after 3 in a row\./.test(waited.lesson.outcome.said), waited.lesson);
      check("the agent is told how the lesson ended, its goal, its fewest moves, and not to review it", waited.lesson.outcome.moves === done.moves && waited.lesson.fewest_moves === at.game.drill.least && /The lesson is over/.test(waited.act) && /Don't review it/.test(waited.act), waited);
      const again = await card("card_chess_poll", { game_id: at.game_id, since_ply: 0 });
      check("a lesson's end is counted once, however often it is read", v(again).status === "checkmate" && lessonIn(v(await call("chess_progress", {})), "rook-and-king").in_a_row === 1, again);
    }
    if (n < 3) { at = v(await card("card_chess_lesson", { game_id: at.game_id })); starts.add(at.game.start_fen); }
  }
  SHOW("three wins", rows);
  const inTwoDays = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10), [, , last] = rows as Any[];
  check("Rook and king won three times in a row within its moves is passed, is due two days on, and leaves the rating alone",
    (rows as Any[]).every((r, i) => r[0].passed && r[1].in_a_row === i + 1 && r[2] === (rows as Any[])[0][2]) && last[1].passed && last[1].due_at === inTwoDays && starts.size === 3, rows);
  const [left] = await sql`select payload from fabrik.record_version where record_id = ${v(own).game_id}::uuid order by change_no desc limit 1`;
  check("a listener on the game the card left is given the lesson's goal and idea", /The goal: Checkmate in \d+ moves or fewer/.test(left.payload.properties.chess_next.lesson), left.payload.properties.chess_next);
  const next = v(await card("card_chess_lesson", { game_id: at.game_id }));
  check("Next after a passed lesson goes on to another lesson", next.game.drill.lesson !== "rook-and-king", next.game);

  const helpedStart = v(await card("card_chess_lesson", { game_id: at.game_id, lesson: "queen-and-king" }));
  const b = new Chess(helpedStart.game.start_fen), firstMove = bestOf("queen-and-king", b);
  await play(helpedStart.game_id, 1, firstMove, "person", { mate: 9 }, "a1a2");
  const back = await card("card_chess_take_back", { game_id: helpedStart.game_id });
  const helped = await mate(helpedStart, "queen-and-king"), helpedEnd = v(helped.last);
  SHOW("with a move taken back", { back: v(back), end: helpedEnd.drill, state: lessonIn(helpedEnd.progress, "queen-and-king") });
  check("a lesson won after a move was taken back ends, and doesn't count towards the three", helpedEnd.status === "checkmate" && helpedEnd.drill.outcome.why === "helped" && lessonIn(helpedEnd.progress, "queen-and-king").in_a_row === 0, helpedEnd);
  const repeated = v(await card("card_chess_lesson", { game_id: helpedStart.game_id, again: true }));
  check("Again sets up the same position", repeated.game.start_fen === helpedStart.game.start_fen && repeated.game_id !== helpedStart.game_id && !repeated.game.drill.outcome, repeated.game);
  const slow = v((await mate(repeated, "queen-and-king", Math.ceil(repeated.game.drill.least * 0.5) + 2)).last);
  SHOW("slow", slow.drill);
  check("a lesson won in more than one and a half times the fewest moves isn't passed", slow.drill.outcome.why === "slow" && slow.drill.outcome.moves > Math.ceil(slow.drill.least * 1.5), slow.drill);

  const asked = await call("show_chess", { lesson: "two-rooks" });
  SHOW("asked for", textOf(asked));
  check("the agent sets up a lesson the person asks for, and is told its goal and its idea and never a move to play",
    asked._meta.card_data.game.drill.lesson === "two-rooks" && /The goal: Checkmate in \d+ moves or fewer/.test(textOf(asked)) && /Don't name a move to play/.test(textOf(asked)), textOf(asked));
  const mid = asked._meta.card_data, mb = new Chess(mid.game.start_fen), m1 = bestOf("two-rooks", mb);
  pass = asked._meta.pass;
  mb.move({ from: m1.slice(0, 2), to: m1.slice(2, 4) });
  await play(mid.game_id, 1, m1, "person", { mate: 5 }, defence("two-rooks", mb));
  await play(mid.game_id, 2, defence("two-rooks", mb), "claude", { mate: 5 }, "a1a2");
  const midway = v(await call("chess_wait", { game_id: mid.game_id, after_ply: 0, seconds: 1 }));
  SHOW("midway", midway);
  check("after each move of a lesson the agent has the board, the goal and the moves made", midway.lesson.moves_made === 1 && !!midway.board.line && /It is a lesson/.test(midway.act) && !midway.lesson.outcome, midway);

  const moves = Array.from({ length: 24 }, (_, i) => ({ ply: i + 1, uci: "a1a2", san: "Ra2", by: i % 2 ? "claude" : "person", score_cp: i % 2 ? 600 : 560, lines: [{ uci: ["a2a1"], score_cp: 600 }],
    fen_after: i < 21 ? "r3k2r/8/8/8/8/8/8/R2QK2R w - - 0 1" : "4k2r/p7/8/8/8/8/P7/R3K3 w - - 0 1" }));
  const ended = figuresOf({ version: 1, kind: "game", rating: 800, person_colour: "white", start_fen: "x", status: "checkmate", result: "1-0", moves, side_lines: [], hints: [] } as Any);
  SHOW("an ending", ended);
  check("moves after the board comes down to a rook each are the ending's, and the moves to win count from the first won position",
    same([ended!.ending, ended!.finishing, ended!.middle, ended!.lost_cp], [{ moves: 1, lost_cp: 40 }, { ply: 2, moves: 11, won: true }, { lost_cp: 40, slow: 0 }, 440]), ended);
  check("a game with under half its moves scored has no figures", figuresOf({ version: 1, kind: "game", rating: 800, person_colour: "white", start_fen: "x", status: "resigned", result: "0-1", moves: moves.map((m, i) => i > 8 ? { ...m, score_cp: undefined, lines: undefined } : m), side_lines: [], hints: [] } as Any) === null, null);

  let st: Any, day = "2027-03-01";
  const days: unknown[] = [];
  for (let i = 0; i < 3; i++) st = scheduled(st, "rook-and-king", true, day);
  for (let i = 0; i < 4 && st.due_at; i++) { days.push([day, st.due_at]); const early = scheduled(st, "rook-and-king", true, day); if (!same([early.due_at, early.stage], [st.due_at, st.stage])) days.push("moved early"); day = st.due_at; st = scheduled(st, "rook-and-king", true, day); }
  check("a passed lesson comes back after 2, 7 and 21 days, then no more, and a win before it is due moves nothing",
    same(days, [["2027-03-01", "2027-03-03"], ["2027-03-03", "2027-03-10"], ["2027-03-10", "2027-03-31"]]) && !st.due_at, { days, st });
  const missed = scheduled({ streak: 3, stage: 1, passed_at: "2027-03-01", last_at: "2027-03-01", due_at: "2027-03-03" }, "rook-and-king", false, "2027-03-03");
  check("a miss starts the count again and comes back the next day", same([missed.streak, missed.due_at, missed.passed_at], [0, "2027-03-04", "2027-03-01"]), missed);
  const wanted = (tries: boolean[], more: Any, passed: boolean) => withLesson({ ...NO_LESSONS, recommended: [{ lesson: "forks", reason: "You missed three forks." }], state: { forks: { streak: 0, stage: 0, last_at: "2027-03-01", tries, ...more } } },
    crypto.randomUUID(), { lesson: "forks", position: "x", line: ["a1a2", "a2a1"], rating: 800, outcome: { passed, moves: 1, why: passed ? "solved" : "missed" } }, "2027-03-02").recommended.length;
  const eight = Array.from({ length: 9 }, (_, i) => i < 8), three = Array.from({ length: 9 }, (_, i) => i < 2);
  const kept10 = [wanted(eight, {}, false), wanted(three, { passed_at: "2027-02-01", stage: 1 }, true), wanted(eight, {}, true)];
  check("a set that passes takes its recommendation off, whatever the tenth puzzle did, and a set that doesn't keeps it", same(kept10, [0, 1, 0]), kept10);

  const shownNew = await call("show_chess", { new_game: true }), drawnId = v(shownNew).game_id as string;
  pass = shownNew._meta?.pass ?? pass;
  for (const [i, [uci, score]] of STALEMATED.entries()) await play(drawnId, i + 1, uci, i % 2 ? "claude" : "person", { score_cp: score }, "a2a3");
  const bareSave = v(await card("card_chess_save", { game_id: drawnId, move: { ply: 19, uci: "c8e6" }, moved_ms_ago: 0 }));
  const scoredSave = await card("card_chess_save", { game_id: drawnId, move: { ply: 19, uci: "c8e6", score_cp: 0, lines: [], mark: "blunder" }, kept: true });
  const judged = v(await call("chess_progress", { assess: true })).assessment, thrown = judged.cost_most.find((g: Any) => g.game_id === drawnId);
  SHOW("a last move scored after it was saved", { bareSave, scoredSave: v(scoredSave), judged });
  check("a last move that throws a won game away is in the assessment, though its score is saved after the game ends",
    bareSave.status === "stalemate" && judged.finishing.drawn === 1 && same([thrown?.blunders_at_ply, thrown?.won_position_at_ply], [[19], 12]) && thrown.pawns_lost >= 10, { bareSave, judged });

  const versions = async () => (await sql`select count(*)::int as n from fabrik.record_version where record_id = ${kept.record_id}::uuid`)[0].n as number, savedSoFar = await versions();
  await card("card_chess_save", { game_id: drawnId, move: { ply: 19, uci: "c8e6", score_cp: 0, lines: [], mark: "blunder" }, kept: true });
  check("a game's end read again with the same scores saves no new chess progress", await versions() === savedSoFar, { savedSoFar, now: await versions() });

  const won = { finishing: { ply: 22, moves: 3, won: false } } as Any, wonId = crypto.randomUUID(), positionsOfRook = ENDINGS["rook-and-king"].slice(0, 20).map(([fen]) => fen);
  let practised = withLesson(withPlayed(NO_LESSONS, "own-games", wonId), crypto.randomUUID(), { lesson: "own-games", position: wonId, outcome: { passed: true, moves: 3, why: "won" } }, "2027-03-01");
  for (const fen of positionsOfRook) practised = withPlayed(practised, "rook-and-king", fen);
  for (const [fen] of ENDINGS["queen-and-king"]) practised = withPlayed(practised, "queen-and-king", fen);
  const drawn = Array.from({ length: 150 }, (_, i) => nextPosition("rook-and-king", practised, [], i / 150)!.fen);
  check("practice at one lesson never brings back another lesson's last 20 positions, or the person's own game already won",
    !drawn.some((fen) => positionsOfRook.includes(fen)) && !ownGames([{ game_id: wonId, date: "2027-03-01", result: "lost", figures: won }], practised).length, { repeats: drawn.filter((fen) => positionsOfRook.includes(fen)).length, kept: practised.played.length });

  const listed = (figures: Any) => ({ game_id: crypto.randomUUID(), date: "2027-03-01", result: "lost" as const, opponent: 800, rating_after: 800, figures });
  const manyUnscored = { ...FIRST_PROGRESS, games: [...Array.from({ length: 3 }, () => listed(ended)), ...Array.from({ length: 20 }, () => listed(null))] };
  const noGame = withRecommended(manyUnscored, [{ lesson: "rook-and-king", reason: "A good first checkmate to learn." }]);
  check("when the assessment says there are too few games, a lesson is recommended without a game", assessmentOf(manyUnscored.games).too_few === true && typeof noGame !== "string", noGame);

  await playedLessons();

  const tools = (await ask("tools/list", {})).tools, topic = tools.find((t: Any) => t.name === "chess_lesson").inputSchema.properties.topic.description;
  const skill = Deno.readTextFileSync(new URL("../../setup/skills/chess/SKILL.md", import.meta.url)), section = /section (\d+)/.exec(topic)?.[1];
  check("chess_lesson's topic names the skill's section that lists the topics", !!section && (skill.split(`\n## ${section}. `)[1] ?? "").split("\n## ")[0].includes("The topics that suit one move"), topic);
  const oneMove = summaryOf({ status: "resigned", person_colour: "white", moves: [{ ply: 1, uci: "a1a2", by: "person" }], side_lines: [], hints: [], drill: { lesson: "rook-and-king", position: "x", least: 9, outcome: { passed: false, moves: 1, why: "stopped" } } } as Any);
  check("a lesson stopped after one move says one move", oneMove.endsWith("They made 1 move."), oneMove);
  check("a lesson that ends in stalemate isn't passed", outcomeOf({ status: "stalemate", result: "1/2-1/2", person_colour: "white", moves: [], side_lines: [], hints: [], drill: { lesson: "queen-and-king", position: "x", least: 5 } } as Any).why === "drawn", null);
} finally {
  Date.now = realNow;
  await sql.end();
  await api.shutdown();
}
if (failed) { console.log(`FAIL ${failed} chess lesson check(s)`); Deno.exit(1); }
