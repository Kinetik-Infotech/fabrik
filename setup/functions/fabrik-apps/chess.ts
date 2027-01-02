import { z } from "npm:zod@4.3.6";
import { Chess } from "../_shared/vendor/chess.js-1.4.0/chess.js";
import { answer, type Ctx, refused, type Result, type Tool, tool } from "./tool.ts";
import { issuePass, PASS_LIFE_MS, passFirstIssuedWithin } from "./connections.ts";
import { appTool, cardUri } from "./cards.ts";
import { ENGINE_JS, ENGINE_SOURCE, ENGINE_WASM, PART_CHARS } from "./chess-engine.ts";
import { PUZZLES } from "./chess-puzzles.ts";
import { engineSources, ownEngine, type PinnedFile, pinnedFile } from "./engine-fetch.ts";
import { openingOf, openingsAt, START_FEN, usualMove } from "./chess-book.ts";
import { OPENINGS } from "./chess-openings.ts";
import { answerToScore, chanceStands, didOf, factsOf, stillThere } from "./chess-coach.ts";
import { cpFor, GOOD_ANSWER_CP, isClaudes, MATE_CP, type Score, scored } from "./chess-score.ts";
import { ASSESSED_MOST, assessmentOf, countsAgain, type Drill, drillView, endReached, familyIn, type Figures, figuresOf, LESSON_IDS, type LessonId, lessonOf, type Lessons, lessonsView, nextLesson, nextPosition, NO_LESSONS, ownGames, outcomeOf,
  isSet, nextPuzzle, type Puzzle, type Setup, wasHelped, REASON_LONGEST, RECOMMENDED_MOST, shortGoal, type Recommended, storedDrill, storedFigures, storedLessons, WON_CP, withLesson, withPlayed } from "./chess-lessons.ts";
import { type Ahead, aheadAnswers, aheadOf, type Answers, boardAhead, endedSaid, placed, playable, savedAnswers, startedLater, treeOf, TRIED_MOST } from "./chess-ahead.ts";
export { cpFor, GOOD_ANSWER_CP, isClaudes, type Score };

const CARD = "chess";
export const CARD_LIFE_MS = 12 * 60 * 60_000;
const CARD_ONLY = "Only the chess card calls this, and its pass has run out. Show the chess card again with show_chess.";
function cardFirst(pass: unknown, person: string | undefined, now = Date.now()): Promise<number | null> {
  return passFirstIssuedWithin(pass, person, CARD_LIFE_MS, now, CARD);
}
async function renewedPass(person: string | undefined, now: number, first: number): Promise<string | null> {
  return now + PASS_LIFE_MS > first + CARD_LIFE_MS ? null : await issuePass(person, now, CARD, first);
}
export { openingOf, START_FEN };
export const LOWEST_RATING = 400, HIGHEST_RATING = 3190;
const NEWEST_READ = 10;
const REVIEW_MOST = 12;
const REVIEW_WORDS = 240;
const REPLAY_MOST = 8, REPLAY_WORDS = 160;
type Reviewed = { ply: number; words?: string; steps?: string[] };
const SAVE_TRIES = 8;
const ANOTHER_SAVE = /stale|changed by another save/i;
const afterAnotherSave = () => new Promise((r) => setTimeout(r, 40 + Math.random() * 200));


export type Line = Score & { uci: string[] };
export type MoveEntry = Score & {
  ply: number; uci: string; san: string; fen_after: string; by: "person" | "claude" | "engine" | "claude_for_person";
  lines?: Line[]; mark?: "blunder" | "missed";
  advice?: { uci: string; san?: string }; reason?: string; against?: string; against_id?: string;
};
export type ClaudeTurn = { ply: number; advice_uci: string; ready_at: string; think_ms?: number };
export type Lesson = { topic: string; question: string; accept: "best" | "good"; answer?: { uci: string; judged: "best" | "good" | "wrong" } };
export type ChessState = {
  version: 1; kind: "game" | "lesson"; rating: number; person_colour: "white" | "black"; start_fen: string;
  status: "playing" | "checkmate" | "stalemate" | "draw" | "resigned" | "time" | "done" | "waiting" | "answered";
  result?: "1-0" | "0-1" | "1/2-1/2"; draw_reason?: string; clock?: Clock; training?: boolean; draft?: boolean;
  moves: MoveEntry[]; side_lines: { from_ply: number; from_fen: string; taken_back_at: string; moves: MoveEntry[] }[]; hints: number[]; lesson?: Lesson; drill?: Drill;
  claude_turn?: ClaudeTurn; told?: Told; start_lines?: Line[];
};
export type Told = { moves: number; sides: number; status: string };
export type Clock = { base_s: number; increment_s: number; white_ms: number; black_ms: number; turn_started_at: string | null; ply: number };
type GameRecord = { record_id: string; version_id: string; version_number: number; title: string; payload: Record<string, any>; chess: ChessState };

const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

export function boardOf(state: Pick<ChessState, "start_fen" | "moves">): any {
  const board = new Chess(state.start_fen);
  for (const m of state.moves) board.move({ from: m.uci.slice(0, 2), to: m.uci.slice(2, 4), promotion: m.uci[4] });
  return board;
}

export function played(board: any, move: string): { uci: string; san: string; fen_after: string } | string {
  const said = move.trim();
  let got: any = null;
  try {
    got = UCI.test(said.toLowerCase())
      ? board.move({ from: said.slice(0, 2).toLowerCase(), to: said.slice(2, 4).toLowerCase(), promotion: said[4]?.toLowerCase() })
      : board.move(said, { strict: false });
  } catch { got = null; }
  if (!got) {
    const legal = board.moves().slice(0, 40).join(", ");
    return `${said} is not a legal move here. ${board.turn() === "w" ? "White" : "Black"} to move; the legal moves are ${legal}${board.moves().length > 40 ? ", and more" : ""}.`;
  }
  return { uci: got.from + got.to + (got.promotion ?? ""), san: got.san, fen_after: board.fen() };
}

const scoreArg = { score_cp: z.number().int().min(-100_000).max(100_000).optional(), mate: z.number().int().min(-500).max(500).optional() };
const lineArg = z.object({ uci: z.array(z.string().regex(UCI)).min(1).max(8), ...scoreArg });
export const REASON_MOST = 200;
export const THINK_MOST_MS = 60_000;
const habitId = z.string().regex(/^[a-z0-9-]{1,40}$/);
const storedMove = z.object({
  uci: z.string().regex(UCI), by: z.enum(["person", "claude", "engine", "claude_for_person"]), ...scoreArg,
  lines: z.array(lineArg).max(3).optional(),
  mark: z.enum(["blunder", "missed"]).optional(),
  advice: z.object({ uci: z.string().regex(UCI), san: z.string().max(12).optional() }).optional(), reason: z.string().max(REASON_MOST).optional(),
  against: z.string().max(REASON_MOST).optional(), against_id: habitId.optional(),
});
const storedState = z.object({
  version: z.literal(1), kind: z.enum(["game", "lesson"]), rating: z.number().int().min(LOWEST_RATING).max(HIGHEST_RATING),
  person_colour: z.enum(["white", "black"]), start_fen: z.string().max(100),
  status: z.enum(["playing", "checkmate", "stalemate", "draw", "resigned", "time", "done", "waiting", "answered"]),
  result: z.enum(["1-0", "0-1", "1/2-1/2"]).optional(), draw_reason: z.string().max(100).optional(),
  clock: z.object({
    base_s: z.number().int().min(60).max(10_800), increment_s: z.number().int().min(0).max(60),
    white_ms: z.number().int().min(0).max(200_000_000), black_ms: z.number().int().min(0).max(200_000_000),
    turn_started_at: z.string().max(40).nullable(), ply: z.number().int().min(0).max(2000),
  }).optional(),
  moves: z.array(storedMove).max(2000),
  side_lines: z.array(z.object({ from_ply: z.number().int().min(1).max(2000), from_fen: z.string().max(100), taken_back_at: z.string().max(40), moves: z.array(storedMove).max(2000) })).max(500),
  hints: z.array(z.number().int().min(0).max(2000)).max(2000),
  lesson: z.object({
    topic: z.string().max(120), question: z.string().max(500), accept: z.enum(["best", "good"]),
    answer: z.object({ uci: z.string().regex(UCI), judged: z.enum(["best", "good", "wrong"]) }).optional(),
  }).optional(),
  claude_turn: z.object({ ply: z.number().int().min(1).max(2000), advice_uci: z.string().regex(UCI), ready_at: z.string().max(40),
    think_ms: z.number().int().min(0).max(THINK_MOST_MS).optional() }).optional(),
  training: z.boolean().optional(), draft: z.boolean().optional(), drill: storedDrill.optional(),
  start_lines: z.array(lineArg).max(3).optional(),
  told: z.object({ moves: z.number().int().min(0).max(2000), sides: z.number().int().min(0).max(500), status: z.string().max(20) }).optional(),
});

function replayed(board: any, moves: z.infer<typeof storedMove>[], firstPly: number): MoveEntry[] | null {
  const out: MoveEntry[] = [];
  for (const [i, m] of moves.entries()) {
    const p = played(board, m.uci);
    if (typeof p === "string") return null;
    const { mark, ...rest } = m, wrong = board.isCheckmate() || (mark === "missed" && out[i - 1]?.lines?.[0]?.uci[0] === p.uci);
    out.push({ ...rest, ...(mark && !wrong ? { mark } : {}), ply: firstPly + i, ...p });
  }
  return out;
}

export function cleanState(stored: unknown): ChessState | null {
  const parsed = storedState.safeParse(stored);
  if (!parsed.success) return null;
  const s = parsed.data;
  let board: any;
  try { board = new Chess(s.start_fen); } catch { return null; }
  const start = board.fen(), moves = replayed(board, s.moves, 1);
  if (!moves) return null;
  const side_lines = [];
  for (const l of s.side_lines) {
    let from: any;
    try { from = new Chess(l.from_fen); } catch { return null; }
    const from_fen = from.fen(), taken = replayed(from, l.moves, l.from_ply);
    if (!taken) return null;
    side_lines.push({ ...l, from_fen, moves: taken });
  }
  const t = s.claude_turn, turnHolds = t && s.kind === "game" && s.status === "playing" && t.ply === moves.length + 1 &&
    turnOf(board, s.person_colour) === "claude" && typeof played(new Chess(board.fen()), t.advice_uci) !== "string";
  const { claude_turn: _turn, ...rest } = s;
  return { ...rest, start_fen: start, moves, side_lines, ...(turnHolds ? { claude_turn: t } : {}) } as ChessState;
}

export function statusOf(board: any, kind: ChessState["kind"]): Pick<ChessState, "status" | "result" | "draw_reason"> {
  if (kind === "lesson") return { status: "answered" };
  if (board.isCheckmate()) return { status: "checkmate", result: board.turn() === "w" ? "0-1" : "1-0" };
  if (board.isStalemate()) return { status: "stalemate", result: "1/2-1/2" };
  if (board.isInsufficientMaterial()) return { status: "draw", result: "1/2-1/2", draw_reason: "insufficient material" };
  if (board.isThreefoldRepetition()) return { status: "draw", result: "1/2-1/2", draw_reason: "threefold repetition" };
  if (board.isDrawByFiftyMoves()) return { status: "draw", result: "1/2-1/2", draw_reason: "the fifty-move rule" };
  return { status: "playing" };
}

export const turnOf = (board: any, colour: ChessState["person_colour"]) => (board.turn() === "w") === (colour === "white") ? "person" : "claude";

const finished = (s: ChessState) => !["playing", "waiting"].includes(s.status);

export const GRADES = ["best", "good", "inaccuracy", "mistake", "blunder"] as const;
const LEGAL_MOST = 250;
const draftGrade = {
  grade: z.enum(GRADES), ...scoreArg, lines: z.array(lineArg).max(3), mark: z.enum(["blunder", "missed"]).optional(),
  cost_cp: z.number().int().min(0).max(250_000).optional(), rank: z.number().int().min(1).max(LEGAL_MOST).optional(), of: z.number().int().min(1).max(LEGAL_MOST),
  better: z.array(lineArg).max(3).optional(),
};
const storedDraft = z.object({
  id: z.string().max(40), at: z.string().max(40), ply: z.number().int().min(0).max(2000), uci: z.string().regex(UCI), graded: z.object(draftGrade).optional(),
});
export type Draft = z.infer<typeof storedDraft> & { san: string; fen_after: string };
export const drafting = (s: ChessState) => s.kind === "game" && !!s.training && !!s.draft && !finished(s);
export function draftOf(payload: Record<string, any> | undefined, s: ChessState): Draft | null {
  if (!drafting(s)) return null;
  const d = storedDraft.safeParse(payload?.properties?.chess_draft);
  if (!d.success || d.data.ply !== s.moves.length) return null;
  const board = boardOf(s);
  if (turnOf(board, s.person_colour) !== "person") return null;
  const p = played(board, d.data.uci);
  return typeof p === "string" ? null : { ...d.data, ...p };
}


export const CLOCK_MINUTES = 15, CLOCK_INCREMENT_S = 10;
export const newClock = (minutes: number, increment_s: number): Clock =>
  ({ base_s: minutes * 60, increment_s, white_ms: minutes * 60_000, black_ms: minutes * 60_000, turn_started_at: null, ply: 0 });
type Side = "white" | "black";
const other = (side: Side): Side => side === "white" ? "black" : "white";
export const sideAt = (start_fen: string, ply: number): Side => {
  const first: Side = start_fen.split(" ")[1] === "b" ? "black" : "white";
  return ply % 2 === 0 ? first : other(first);
};
export const CLAUDE_TURN_MOST_MS = 30_000;
const usedOf = (s: ChessState, side: Side, since: string, now: number) => {
  const used = Math.max(0, now - Date.parse(since));
  return side === s.person_colour ? used : Math.min(used, CLAUDE_TURN_MOST_MS + (s.claude_turn?.think_ms ?? 0));
};
export function clockAt(s: ChessState, now: number): { white_ms: number; black_ms: number; running: Side | null } | null {
  const c = s.clock;
  if (!c) return null;
  const running = finished(s) || !c.turn_started_at ? null : sideAt(s.start_fen, c.ply);
  const used = running ? usedOf(s, running, c.turn_started_at!, now) : 0;
  return {
    white_ms: Math.max(0, c.white_ms - (running === "white" ? used : 0)), black_ms: Math.max(0, c.black_ms - (running === "black" ? used : 0)), running,
  };
}
export const THINK_PACE: Record<LevelName, number> = { Beginner: 0.4, Casual: 0.55, Club: 0.75, Strong: 0.95, Expert: 1.1, Master: 1.3 };
const MOVES_TO_COME = 35, INCREMENT_SPENT = 0.8, LEAD_SPENT = 1 / 6, OPENING_PLIES = 10, ANSWER_MS = 2000;
export function thinkMs(s: ChessState, now: number, chance = Math.random()): number {
  const at = clockAt(s, now);
  if (!at || !s.clock || s.training) return 0;
  const white = s.person_colour === "white", claude = white ? at.black_ms : at.white_ms, person = white ? at.white_ms : at.black_ms;
  const board = boardOf(s), side = board.turn() as "w" | "b", lines = s.moves[s.moves.length - 1]?.lines ?? [];
  if (board.moves().length === 1) return 0;
  const behind = (i: number) => lines[i] ? cpFor(lines[0], side) - cpFor(lines[i], side) : null;
  const clear = (behind(1) ?? 0) >= 150, close = behind(2) !== null && behind(2)! <= 40;
  const shape = s.moves.length < OPENING_PLIES ? 0.5 : clear ? 0.6 : close ? 1.3 : 1;
  const share = (claude / MOVES_TO_COME + s.clock.increment_s * 1000 * INCREMENT_SPENT) * THINK_PACE[levelOf(s.rating)] * shape;
  const whole = (share + Math.max(0, claude - person) * LEAD_SPENT) * (0.7 + 0.6 * chance);
  return Math.round(Math.max(0, Math.min(whole, THINK_MOST_MS, claude / 6) - ANSWER_MS));
}
export const offerStands = (s: ChessState) => !!s.training && !s.draft && !!s.claude_turn && !!s.moves[s.moves.length - 1]?.mark;
const dueAt = (s: ChessState) => s.claude_turn ? Date.parse(s.claude_turn.ready_at) + (s.claude_turn.think_ms ?? 0) : 0;
export const thinkLeft = (s: ChessState, now: number) => Math.max(0, dueAt(s) - now);
export function clockMoved(s: ChessState, now: number): Clock | null | undefined {
  const c = s.clock;
  if (!c) return undefined;
  const mover = sideAt(s.start_fen, s.moves.length), key = mover === "white" ? "white_ms" : "black_ms";
  const left = c.turn_started_at ? c[key] - usedOf(s, mover, c.turn_started_at, now) : c[key];
  if (left <= 0) return null;
  return { ...c, [key]: Math.min(200_000_000, Math.round(left) + c.increment_s * 1000), turn_started_at: new Date(now).toISOString(), ply: s.moves.length + 1 };
}
export function clockTakenBack(s: ChessState, keep: number, now: number): Clock | null | undefined {
  const c = s.clock;
  if (!c) return undefined;
  const ms: Record<Side, number> = { white: c.white_ms, black: c.black_ms };
  const running = c.turn_started_at ? sideAt(s.start_fen, c.ply) : null;
  if (running === s.person_colour) ms[running] -= usedOf(s, running, c.turn_started_at!, now);
  for (let ply = keep; ply < s.moves.length; ply++) ms[sideAt(s.start_fen, ply)] -= c.increment_s * 1000;
  if (ms[s.person_colour] <= 0) return null;
  return { ...c, white_ms: Math.max(0, Math.round(ms.white)), black_ms: Math.max(0, Math.round(ms.black)), turn_started_at: c.turn_started_at && new Date(now).toISOString(), ply: keep };
}
export function lostOnTime(s: ChessState): ChessState {
  const loser = sideAt(s.start_fen, s.moves.length), winner = other(loser), mine = winner === "white" ? "w" : "b";
  const pieces = (boardOf(s).board() as ({ type: string; color: string } | null)[][]).flat().filter((p) => p && p.color === mine && p.type !== "k") as { type: string }[];
  const tooLittle = pieces.length === 0 || (pieces.length === 1 && (pieces[0].type === "b" || pieces[0].type === "n"));
  const clock = s.clock && { ...s.clock, [loser === "white" ? "white_ms" : "black_ms"]: 0 };
  return tooLittle ? { ...s, clock, status: "draw", result: "1/2-1/2", draw_reason: "time running out against too little material to mate" }
    : { ...s, clock, status: "time", result: winner === "white" ? "1-0" : "0-1" };
}
export const clockText = (ms: number) => { const t = Math.ceil(Math.max(0, ms) / 1000); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
const clockSaid = (ms: number) => {
  const t = Math.ceil(Math.max(0, ms) / 1000), m = Math.floor(t / 60), sec = t % 60;
  return [m ? `${m} minute${m === 1 ? "" : "s"}` : "", sec || !m ? `${sec} second${sec === 1 ? "" : "s"}` : ""].filter(Boolean).join(" ");
};
export function clockView(s: ChessState, now: number) {
  const at = clockAt(s, now);
  if (!at || !s.clock) return null;
  const mine: Side = s.person_colour, you = at[mine === "white" ? "white_ms" : "black_ms"], claude = at[mine === "white" ? "black_ms" : "white_ms"];
  return {
    control: `${s.clock.base_s / 60} minute${s.clock.base_s === 60 ? "" : "s"} each, plus ${s.clock.increment_s} second${s.clock.increment_s === 1 ? "" : "s"} a move`,
    you: clockText(you), claude: clockText(claude), you_s: Math.ceil(you / 1000), claude_s: Math.ceil(claude / 1000),
    running: at.running === null ? null : at.running === mine ? "you" : "claude",
    said: `You have ${clockSaid(you)}, and I have ${clockSaid(claude)}.`,
  };
}


const cardMove = z.object({
  ply: z.number().int().min(1).max(2000), uci: z.string().regex(UCI),
  ...scoreArg, lines: z.array(lineArg).max(3).optional(), mark: z.enum(["blunder", "missed"]).optional(),
});


async function rpcOf(ctx: Ctx, fn: string, args: Record<string, unknown>): Promise<any> {
  const { data, error } = await ctx.fabrik.rpc(fn, args);
  if (error) throw new Error(error.message);
  if (data && typeof data === "object" && data.refused === true) throw new Error(String(data.problem ?? "fabrik refused."));
  return data;
}

export async function privateScope(ctx: Ctx): Promise<{ scope_id: string; name: string } | string> {
  const me = await rpcOf(ctx, "fabrik_get_actor", {});
  const mine: any[] = [];
  let cursor: string | null = null;
  do {
    const page = await rpcOf(ctx, "fabrik_get_scopes", { p_cursor: cursor, p_limit: 100 });
    for (const s of page?.items ?? []) if (s.is_private && s.owner_actor_id === me?.actor_id && s.enabled !== false) mine.push(s);
    cursor = page?.next_cursor ?? null;
  } while (cursor);
  if (!mine.length) return "You have no private scope in fabrik, so your games have nowhere to go. An administrator adds one for you, as section 20 of fabrik's records skill describes.";
  mine.sort((a, b) => String(a.code).localeCompare(String(b.code)));
  return { scope_id: mine[0].scope_id, name: mine[0].display_name };
}

export async function readGame(ctx: Ctx, id: string, own?: { scope_id: string }, known?: GameRecord): Promise<GameRecord | string> {
  let r: any;
  try { r = await rpcOf(ctx, "fabrik_show_record", { p_record: id }); } catch (err) { return (err as Error).message; }
  const scope = own ?? await privateScope(ctx);
  if (typeof scope === "string") return scope;
  if (r?.scope_id !== scope.scope_id) return `"${r?.title ?? id}" is not one of your chess games: they are kept in your private scope.`;
  if (known && known.record_id === r.record_id && known.version_id === r.version_id) return known;
  const chess = cleanState(r?.payload?.properties?.chess);
  if (!chess) return `"${r?.title ?? id}" is not a chess game or lesson.`;
  return { record_id: r.record_id, version_id: r.version_id, version_number: r.version_number, title: r.title, payload: r.payload, chess };
}

async function newestItems(ctx: Ctx, scope: { scope_id: string }, title = "Chess"): Promise<{ record_id: string }[]> {
  return (await rpcOf(ctx, "fabrik_find_records", { p_kind: "evidence", p_scope_id: scope.scope_id, p_title: title, p_cutoff: null, p_cursor: null, p_limit: NEWEST_READ }))?.items ?? [];
}
async function newestRead(ctx: Ctx, scope: Exclude<Awaited<ReturnType<typeof privateScope>>, string>): Promise<GameRecord[]> {
  const read = await Promise.all((await newestItems(ctx, scope)).map((item) => readGame(ctx, item.record_id, scope)));
  return read.filter((g): g is GameRecord => typeof g !== "string");
}

const storedNext = z.object({ game_id: z.string().uuid(), at: z.number().int().min(0), lesson: z.string().max(1500).optional(), moves: z.number().int().min(0).optional() });
const nextOf = (g: GameRecord): string | null => storedNext.safeParse(g.payload?.properties?.chess_next).data?.game_id ?? null;
const NEXT_MOST = 50;
async function onCardNow(ctx: Ctx, g: GameRecord): Promise<GameRecord | null> {
  const seen = new Set([g.record_id]);
  let now = g;
  for (let id = nextOf(g); id && !seen.has(id) && seen.size <= NEXT_MOST; id = nextOf(now)) {
    const next = await readGame(ctx, id);
    if (typeof next === "string") break;
    seen.add(id); now = next;
  }
  return now === g ? null : now;
}
const leftFor = (to: GameRecord) => `The person left the game you named, and the card now shows another one, game_id ${to.record_id}. Use that game_id from now on.`;
async function markLeft(ctx: Ctx, from: string, to: string, moves = 0, lesson?: string): Promise<GameRecord | null> {
  if (from === to) return null;
  const left = await saveGame(ctx, from, "The person went on to another game on the chess card", (g) => g.chess, () => ({ chess_next: { game_id: to, at: Date.now(), moves, ...(lesson ? { lesson } : {}) } }));
  return typeof left === "string" ? null : left.game;
}
async function cardWentOn(ctx: Ctx, from: string, to: string, moves = 0, lesson?: string): Promise<void> {
  const left = await markLeft(ctx, from, to, moves, lesson), scope = left?.chess.kind === "lesson" ? await privateScope(ctx) : null;
  if (!scope || typeof scope === "string") return;
  const before = (await newestRead(ctx, scope)).find((g) => g.chess.kind === "game" && g.record_id !== to && !nextOf(g));
  if (before) await markLeft(ctx, before.record_id, to, moves, lesson);
}
async function putOnCard(ctx: Ctx, g: GameRecord, moves = g.chess.moves.length): Promise<GameRecord | string> {
  if (g.chess.kind === "lesson" && !nextOf(g)) return g;
  const then = nextOf(g) ? await onCardNow(ctx, g) : await newestGame(ctx, "game");
  let now = g;
  if (nextOf(g)) {
    const back = await saveGame(ctx, g.record_id, "The person went back to this on the chess card", (x) => x.chess, () => ({ chess_next: null }));
    if (typeof back === "string") return back;
    now = back.game;
  }
  if (then && typeof then !== "string" && g.chess.kind === "game") await markLeft(ctx, then.record_id, g.record_id, moves);
  return now;
}
async function actedOnCard(ctx: Ctx, g: GameRecord, moves: number): Promise<GameRecord> {
  if (!nextOf(g)) return g;
  const on = await putOnCard(ctx, g, moves);
  return typeof on === "string" ? g : on;
}

async function newestGame(ctx: Ctx, kind?: "game" | "lesson", training = false): Promise<GameRecord | string | null> {
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  let newest: GameRecord | null = null, left: GameRecord | null = null;
  for (const item of await newestItems(ctx, scope, kind === "game" ? "Chess game" : "Chess")) {
    const g = await readGame(ctx, item.record_id, scope);
    if (typeof g === "string" || (kind && (g.chess.kind !== kind || g.chess.drill)) || (training && !g.chess.training)) continue;
    newest ??= g;
    if (g.chess.status !== "playing" && g.chess.status !== "waiting") continue;
    if (!nextOf(g)) return g;
    left ??= g;
  }
  return kind ? left ?? newest : newest;
}

export function summaryOf(s: ChessState): string {
  if (s.kind === "lesson") {
    const a = s.lesson?.answer;
    return `Chess lesson on ${s.lesson?.topic}: ${s.lesson?.question} ${a ? `Answered ${a.uci}, judged ${a.judged}.` : "Not answered yet."}`;
  }
  const moves = Math.ceil(s.moves.length / 2);
  if (s.drill) {
    const v = lessonView(s);
    return `Chess lesson: ${v.name}. ${v.goal} ${v.outcome ? `${v.outcome.said} They made ${v.moves_made} move${v.moves_made === 1 ? "" : "s"}.` : "In play."}`;
  }
  const end = s.status === "playing" ? "In play." : s.status === "resigned" ? `The person resigned, ${s.result}.`
    : s.status === "time" ? `Ended on time, ${s.result}.`
    : s.status === "draw" ? `Drawn by ${s.draw_reason}.` : `${s.status === "checkmate" ? "Checkmate" : "Stalemate"}, ${s.result}.`;
  return `Chess ${s.training ? "training " : ""}game against Claude at ${levelOf(s.rating)}, rated ${s.rating}. The person plays ${s.person_colour}. ${moves} move${moves === 1 ? "" : "s"}. ${end}`;
}

async function savedVersion(ctx: Ctx, rec: { record_id: string; version_id: string }, reason: string | undefined, fields: Record<string, unknown>): Promise<any | null> {
  const change = await ctx.fabrik.rpc("fabrik_change_record", { p_record: rec.record_id, p_reason: reason, p_fields: fields, p_title: null, p_preview: true });
  const saved = change.error || change.data?.refused === true ? change
    : await ctx.fabrik.rpc("fabrik_save_version", { p_request: { ...change.data.request, expected_previous_version_id: rec.version_id }, p_authorisation_id: change.data.authorisation_id ?? null });
  if (saved.error && ANOTHER_SAVE.test(saved.error.message)) { await afterAnotherSave(); return null; }
  if (saved.error) throw new Error(saved.error.message);
  if (saved.data?.refused === true) throw new Error(String(saved.data.problem ?? "fabrik refused the save."));
  return saved.data ?? {};
}

function drilled(s: ChessState): ChessState {
  if (!s.drill) return s;
  const drill = s.draft ? { ...s.drill, helped: true } : s.drill;
  if (endReached(s)) {
    const { claude_turn: _turn, ...rest } = s, done = { ...rest, drill, status: "done" as const };
    return { ...done, drill: { ...drill, outcome: outcomeOf(done) } };
  }
  return { ...s, drill: finished(s) && !drill.outcome ? { ...drill, outcome: outcomeOf({ ...s, drill }) } : drill };
}

async function saveGame(ctx: Ctx, id: string, reason: string, change: (g: GameRecord) => ChessState | string, props?: (g: GameRecord) => Record<string, unknown>): Promise<{ game: GameRecord } | string> {
  for (let attempt = 0; attempt < SAVE_TRIES; attempt++) {
    const g = await readGame(ctx, id);
    if (typeof g === "string") return g;
    const changed = change(g);
    if (typeof changed === "string") return changed;
    const next = drilled(changed);
    const properties: Record<string, any> = { ...(g.payload.properties ?? {}), ...(props?.(g) ?? {}), chess: next };
    if (properties.chess_draft != null && !draftOf({ properties }, next)) properties.chess_draft = null;
    const fields = { summary: summaryOf(next), properties };
    let data: any;
    try { data = await savedVersion(ctx, g, reason, fields); } catch (err) { return (err as Error).message; }
    if (data) return { game: { ...g, payload: { ...g.payload, properties }, version_id: data.version_id ?? g.version_id, version_number: data.version_number ?? g.version_number + 1, chess: next } };
  }
  return "The game kept changing while this move was saved. Try the move again.";
}

const today = () => new Date().toISOString().slice(0, 10);

async function newRecord(ctx: Ctx, title: string, type: string, state: ChessState, reason: string, from?: CameFrom[]): Promise<GameRecord | string> {
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  let saved: any;
  try {
    saved = await rpcOf(ctx, "fabrik_add_record", {
      p_scope: scope.scope_id, p_kind: "evidence", p_title: title, p_reason: reason,
      p_fields: { summary: summaryOf(state), standing: "observed", type, properties: { chess: state, ...(from ? { chess_from: from } : {}) } }, p_parent: null, p_preview: false,
    });
  } catch (err) { return (err as Error).message; }
  return readGame(ctx, saved.record_id);
}


export const LEVELS = [
  { name: "Beginner", rating: 600 }, { name: "Casual", rating: 900 }, { name: "Club", rating: 1200 },
  { name: "Strong", rating: 1600 }, { name: "Expert", rating: 2000 }, { name: "Master", rating: 2500 },
] as const;
export type LevelName = typeof LEVELS[number]["name"];
const LEVEL_CHOICES = ["Automatic", ...LEVELS.map((l) => l.name)] as ["Automatic", ...LevelName[]];
export const FIRST_RATING = 800;
export const RATING_STEP = 32;
const GAMES_KEPT = 500;
const PROGRESS_TITLE = "Chess progress";

export function levelOf(rating: number): LevelName {
  let near: typeof LEVELS[number] = LEVELS[0];
  for (const l of LEVELS) if (Math.abs(l.rating - rating) < Math.abs(near.rating - rating)) near = l;
  return near.name;
}

export function ratingAfter(rating: number, opponent: number, score: 0 | 0.5 | 1): number {
  const expected = 1 / (1 + 10 ** ((opponent - rating) / 400));
  return Math.min(HIGHEST_RATING, Math.max(LOWEST_RATING, Math.round(rating + RATING_STEP * (score - expected))));
}

export type Progress = {
  version: 1; level: (typeof LEVEL_CHOICES)[number]; rating: number; won: number; lost: number; drawn: number;
  games: { game_id: string; date: string; result: "won" | "lost" | "drawn"; opponent: number; rating_after: number; figures?: Figures | null }[];
  review_owed?: string[]; lessons?: Lessons; coach?: boolean;
};
export const REVIEW_OWED_MOST = 10;
const FIGURES_KEPT = 50;
const storedProgress = z.object({
  version: z.literal(1), level: z.enum(LEVEL_CHOICES), rating: z.number().int().min(LOWEST_RATING).max(HIGHEST_RATING),
  won: z.number().int().min(0), lost: z.number().int().min(0), drawn: z.number().int().min(0),
  games: z.array(z.object({
    game_id: z.string().uuid(), date: z.string().max(10), result: z.enum(["won", "lost", "drawn"]),
    opponent: z.number().int().min(LOWEST_RATING).max(HIGHEST_RATING), rating_after: z.number().int().min(LOWEST_RATING).max(HIGHEST_RATING),
    figures: storedFigures.nullable().optional().catch(undefined),
  })).max(GAMES_KEPT),
  review_owed: z.array(z.string().uuid()).max(REVIEW_OWED_MOST).optional(),
  lessons: storedLessons.optional().catch(undefined), coach: z.boolean().optional().catch(undefined),
});
export const FIRST_PROGRESS: Progress = { version: 1, level: "Automatic", rating: FIRST_RATING, won: 0, lost: 0, drawn: 0, games: [] };

export const ratingFor = (p: Progress) => p.level === "Automatic" ? p.rating : LEVELS.find((l) => l.name === p.level)!.rating;

const lessonsIn = (p: Progress): Lessons => p.lessons ?? NO_LESSONS;
export const withDrill = (p: Progress, recordId: string, d: Drill, date: string): Progress => {
  const was = lessonsIn(p), lessons = withLesson(was, recordId, d, date, p.rating);
  return lessons === was ? p : { ...p, lessons };
};
export function withRecommended(p: Progress, recommended: Recommended[], now = Date.now()): Progress | string {
  const enough = !assessmentOf(p.games).too_few, named = new Set<string>();
  for (const x of recommended) {
    if (named.has(x.lesson)) return `The lesson ${x.lesson} is there twice.`;
    named.add(x.lesson);
    if (!x.game_id && enough) return `Give game_id with ${x.lesson}: the finished game the reason comes from.`;
    if (x.game_id && !p.games.some((g) => g.game_id === x.game_id)) return `${x.game_id} is not a finished game in the person's chess progress.`;
    if (x.lesson === "own-games" && !ownGames(p.games, lessonsIn(p)).length) return "No won position of the person's waits to be played out, so leave out own-games.";
  }
  return { ...p, lessons: { ...lessonsIn(p), recommended, assessed_at: new Date(now).toISOString() } };
}

export function withResult(p: Progress, gameId: string, s: ChessState, date: string): Progress {
  if (s.kind !== "game" || s.training || !s.result) return p;
  const listed = p.games.find((x) => x.game_id === gameId);
  if (listed) {
    const figures = listed.figures === undefined ? undefined : figuresOf(s);
    return JSON.stringify(figures) === JSON.stringify(listed.figures) ? p : { ...p, games: p.games.map((x) => x === listed ? { ...x, figures } : x) };
  }
  const result: Progress["games"][number]["result"] = s.result === "1/2-1/2" ? "drawn" : s.result === (s.person_colour === "white" ? "1-0" : "0-1") ? "won" : "lost";
  const rating = ratingAfter(p.rating, s.rating, result === "won" ? 1 : result === "drawn" ? 0.5 : 0);
  return {
    ...p, rating, won: p.won + (result === "won" ? 1 : 0), lost: p.lost + (result === "lost" ? 1 : 0), drawn: p.drawn + (result === "drawn" ? 1 : 0),
    games: [...p.games, { game_id: gameId, date, result, opponent: s.rating, rating_after: rating, figures: figuresOf(s) }].slice(-GAMES_KEPT)
      .map((x, i, all) => i < all.length - FIGURES_KEPT && x.figures !== undefined ? { ...x, figures: undefined } : x),
    review_owed: [...(p.review_owed ?? []), gameId].slice(-REVIEW_OWED_MOST),
  };
}

async function readProgress(ctx: Ctx, scope: { scope_id: string }): Promise<{ record_id: string; version_id: string; payload: Record<string, any>; progress: Progress } | null> {
  const found = await rpcOf(ctx, "fabrik_find_records", { p_kind: "evidence", p_scope_id: scope.scope_id, p_title: PROGRESS_TITLE, p_cutoff: null, p_cursor: null, p_limit: 5 });
  for (const item of found?.items ?? []) {
    const r = await rpcOf(ctx, "fabrik_show_record", { p_record: item.record_id });
    if (r?.scope_id !== scope.scope_id) continue;
    const p = storedProgress.safeParse(r?.payload?.properties?.chess_progress);
    if (p.success) return { record_id: r.record_id, version_id: r.version_id, payload: r.payload, progress: p.data as Progress };
  }
  return null;
}

const progressSummary = (p: Progress) => `Chess level ${p.level}${p.level === "Automatic" ? `, playing at ${levelOf(p.rating)}` : ""}. ` +
  `Rated ${p.rating}. Won ${p.won}, lost ${p.lost}, drawn ${p.drawn}.`;

async function progressOf(ctx: Ctx, reason?: string, change?: (p: Progress) => Progress, make = false): Promise<Progress | string> {
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  for (let attempt = 0; attempt < SAVE_TRIES; attempt++) {
    const rec = await readProgress(ctx, scope);
    const before = rec?.progress ?? FIRST_PROGRESS;
    const next = change ? change(before) : before;
    if (next === before && (rec || !make)) return before;
    const fields = { summary: progressSummary(next), properties: { ...(rec?.payload?.properties ?? {}), chess_progress: next } };
    if (!rec) {
      await rpcOf(ctx, "fabrik_add_record", {
        p_scope: scope.scope_id, p_kind: "evidence", p_title: PROGRESS_TITLE, p_reason: reason ?? "The person's chess progress",
        p_fields: { ...fields, standing: "observed", type: PROGRESS_TITLE }, p_parent: null, p_preview: false,
      });
      return next;
    }
    if (await savedVersion(ctx, rec, reason, fields)) return next;
  }
  throw new Error("Your chess progress kept changing while it was saved. Try again.");
}


export type Tendency = { id: string; said: string; seen: number; last_game_id: string; evidence: { game_id: string; ply: number }[] };
export type Notes = { version: 1; updated_at: string; tendencies: Tendency[] };
export const NOTES_MOST = 12, EVIDENCE_MOST = 5;
const tendencyArg = z.object({
  id: habitId.describe("A short id of lower-case letters, digits and hyphens, such as early-queen. Keep a habit's id from one save to the next."),
  said: z.string().min(5).max(REASON_MOST).describe("The habit in one plain sentence, such as \"Brings the queen out early as white\"."),
  seen: z.number().int().min(1).max(GAMES_KEPT).describe("How many games showed it."),
  last_game_id: z.string().uuid().describe("The newest finished game that showed it."),
  evidence: z.array(z.object({ game_id: z.string().uuid(), ply: z.number().int().min(1).max(2000) })).min(1).max(EVIDENCE_MOST)
    .describe(`At most ${EVIDENCE_MOST} moves that showed it, each a finished game and the ply of the person's move.`),
});
const storedNotes = z.object({ version: z.literal(1), updated_at: z.string().max(40), tendencies: z.array(tendencyArg).max(NOTES_MOST) });
const NO_NOTES: Notes = { version: 1, updated_at: "", tendencies: [] };

const notesIn = (payload: Record<string, any> | undefined): Notes => {
  const n = storedNotes.safeParse(payload?.properties?.chess_opponent);
  return n.success ? n.data as Notes : NO_NOTES;
};
export const notesView = (n: Notes) => ({ updated_at: n.updated_at || null, tendencies: n.tendencies.map((t) => ({ id: t.id, said: t.said, seen: t.seen })) });

export function notesProblem(p: Progress, tendencies: Tendency[]): string | null {
  const known = new Set(p.games.map((x) => x.game_id));
  const ids = new Set<string>();
  for (const t of tendencies) {
    if (ids.has(t.id)) return `Two habits have the id ${t.id}.`;
    ids.add(t.id);
    for (const id of [t.last_game_id, ...t.evidence.map((e) => e.game_id)]) {
      if (!known.has(id)) return `${id} is not a finished game in the person's chess progress, so it can't be a habit's evidence.`;
    }
  }
  return null;
}

async function notesOf(ctx: Ctx, reason?: string, change?: (p: Progress, n: Notes) => { progress: Progress; notes: Notes } | string): Promise<{ progress: Progress; notes: Notes } | string> {
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  for (let attempt = 0; attempt < SAVE_TRIES; attempt++) {
    const rec = await readProgress(ctx, scope);
    const progress = rec?.progress ?? FIRST_PROGRESS, notes = notesIn(rec?.payload);
    if (!change) return { progress, notes };
    if (!rec) return "The person has no chess progress yet: notes follow a finished game.";
    const next = change(progress, notes);
    if (typeof next === "string") return next;
    const fields = { summary: progressSummary(next.progress), properties: { ...(rec.payload?.properties ?? {}), chess_progress: next.progress, chess_opponent: next.notes } };
    if (await savedVersion(ctx, rec, reason, fields)) return next;
  }
  return "Your chess progress kept changing while it was saved. Try again.";
}

const ASSESS_NEXT = "Then assess their game with chess_progress and assess true, and recommend lessons, as the chess skill's section 12 says.";
export const owedWords = (p: Progress) => p.review_owed?.length ? {
  review_owed: {
    games: p.review_owed,
    next: `Review ${p.review_owed.length === 1 ? "that game" : "each of those games"} with chess_game: what the person did well and badly, and which of your habits notes it bears out. ` +
      "Then save your notes on how the person plays with chess_progress, notes and game_id, and tell the person in one line what you noted. " + ASSESS_NEXT,
  },
} : {};

async function counted(ctx: Ctx, g: GameRecord): Promise<Progress | string> {
  const d = g.chess.drill;
  if (d) {
    try { return await progressOf(ctx, `The chess lesson "${g.title}" ended`, (p) => withDrill(p, g.record_id, d, today())); }
    catch (err) { return (err as Error).message; }
  }
  try { return await progressOf(ctx, `The chess game "${g.title}" finished, ${g.chess.result}`, (p) => withResult(p, g.record_id, g.chess, today())); }
  catch (err) { return (err as Error).message; }
}

async function levelSet(ctx: Ctx, level: Progress["level"], game_id?: string): Promise<{ progress: Progress; game?: GameRecord } | string> {
  let progress: Progress;
  try { progress = await progressOf(ctx, `The person chose the chess level ${level}`, (p) => p.level === level ? p : { ...p, level }) as Progress; }
  catch (err) { return (err as Error).message; }
  if (typeof progress === "string") return progress;
  const g = await gameNamed(ctx, game_id);
  if (typeof g === "string" || g.chess.kind !== "game" || g.chess.drill || g.chess.status !== "playing" || g.chess.moves.length) return { progress };
  const rating = ratingFor(progress);
  if (g.chess.rating === rating) return { progress, game: g };
  const saved = await saveGame(ctx, g.record_id, `The game moved to the level ${level}`, (x) => x.chess.moves.length ? "A move has been played." : { ...x.chess, rating });
  return typeof saved === "string" ? { progress } : { progress, game: saved.game };
}

const withCoach = (p: Progress, on: boolean): Progress => {
  if (!!p.coach === on) return p;
  const { coach: _coach, ...rest } = p;
  return on ? { ...rest, coach: true } : rest;
};
const coachSet = (ctx: Ctx, on: boolean) => progressOf(ctx, `The person turned coach mode ${on ? "on" : "off"}`, (p) => withCoach(p, on));
const coachOn = async (ctx: Ctx): Promise<boolean> => {
  const p = await progressOf(ctx).catch(() => null);
  return !!p && typeof p !== "string" && !!p.coach;
};

export const progressView = (p: Progress, last = 20) => ({
  coach: !!p.coach,
  level: p.level, rating: p.rating, plays_at: levelOf(ratingFor(p)), next_game_rating: ratingFor(p),
  won: p.won, lost: p.lost, drawn: p.drawn, games: (last ? p.games.slice(-last) : p.games).map(({ figures: _figures, ...g }) => g),
  ...(p.lessons?.assessed_at ? { assessed_at: p.lessons.assessed_at } : {}), ...lessonsView(p.games, lessonsIn(p), today()),
});

const unfigured = (g: Progress["games"][number]) => g.figures === undefined || (!!g.figures && g.figures.opening.name === undefined);
async function withFigures(ctx: Ctx): Promise<Progress | string> {
  const p = await progressOf(ctx), missing = typeof p === "string" ? [] : p.games.slice(-ASSESSED_MOST).filter(unfigured);
  if (typeof p === "string" || !missing.length) return p;
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  const found = new Map(await Promise.all(missing.map(async ({ game_id, figures }) => {
    const g = await readGame(ctx, game_id, scope);
    return [game_id, typeof g === "string" ? figures ? { ...figures, opening: { ...figures.opening, name: "" } } : null : figuresOf(g.chess)] as const;
  })));
  return progressOf(ctx, "The figures of the person's finished chess games", (x) => ({ ...x, games: x.games.map((g) => unfigured(g) && found.has(g.game_id) ? { ...g, figures: found.get(g.game_id) } : g) }));
}


function sanLine(fen: string, uci: string[]): string[] {
  const board = new Chess(fen), out: string[] = [];
  for (const u of uci) {
    try { out.push(board.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san); } catch { break; }
  }
  return out;
}

const scoreText = (s: Score) => s.mate !== undefined && s.mate !== null ? `mate in ${Math.abs(s.mate)} for ${s.mate > 0 ? "white" : "black"}`
  : s.score_cp !== undefined && s.score_cp !== null ? `${s.score_cp >= 0 ? "+" : ""}${(s.score_cp / 100).toFixed(2)}` : null;

export const ADVANTAGE_CP = [30, 100, 300] as const;

export function advantageOf(s: ChessState): { score: string | null; you_cp: number | null; who: "you" | "claude" | null; size: string; said: string } {
  if (s.status === "checkmate" && (s.result === "1-0" || s.result === "0-1")) {
    const won = (s.result === "1-0") === (s.person_colour === "white") ? "you" : "claude";
    return { score: null, you_cp: null, who: won, size: "won", said: won === "you" ? "You won." : "I won." };
  }
  const scored = [...s.moves].reverse().find((m) => m.score_cp !== undefined || m.mate !== undefined);
  if (!scored) return { score: null, you_cp: null, who: null, size: "level", said: "The game is level." };
  const sign = s.person_colour === "white" ? 1 : -1, raw = scored.score_cp ?? 0;
  const mated = scored.mate !== undefined && scored.mate !== null && scored.mate !== 0 ? scored.mate : Math.abs(raw) >= MATE_CP ? raw : null;
  const mate = mated !== null ? sign * mated : null;
  const cp = mate !== null ? null : sign * raw;
  const who = mate !== null ? (mate > 0 ? "you" : "claude") : Math.abs(cp!) < ADVANTAGE_CP[0] ? null : cp! > 0 ? "you" : "claude";
  const size = mate !== null || Math.abs(cp!) >= ADVANTAGE_CP[2] ? "winning" : who === null ? "level" : Math.abs(cp!) >= ADVANTAGE_CP[1] ? "ahead" : "slightly ahead";
  const pawns = cp === null ? 0 : Math.round(Math.abs(cp) / 10) / 10;
  const by = cp === null ? "" : `, by ${pawns.toFixed(1)} ${pawns > 1 ? "pawns" : pawns === 1 ? "pawn" : "of a pawn"}`;
  const said = who === null ? "The game is level." : `${who === "you" ? "You're" : "I'm"} ${size}${by}.`;
  return { score: mate !== null ? null : scoreText(scored), you_cp: cp, who, size, said };
}

export function materialOf(board: any, colour: ChessState["person_colour"]): { you: number; claude: number; said: string } {
  const worth: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  const sum = { w: 0, b: 0 };
  for (const rank of board.board() as ({ type: string; color: "w" | "b" } | null)[][]) for (const sq of rank) if (sq) sum[sq.color] += worth[sq.type];
  const you = colour === "white" ? sum.w : sum.b, claude = colour === "white" ? sum.b : sum.w, d = you - claude;
  const said = d === 0 ? "Material is level." : `${d > 0 ? "You have" : "I have"} ${Math.abs(d)} ${Math.abs(d) === 1 ? "point" : "points"} more material.`;
  return { you, claude, said };
}

const dropSaid = (cp: number) => cp >= MATE_CP / 2 ? "a forced mate" : `${(Math.round(cp / 10) / 10).toFixed(1)} pawns`;

export function strayedOf(s: ChessState) {
  const claude: "w" | "b" = s.person_colour === "white" ? "b" : "w", you: "w" | "b" = claude === "w" ? "b" : "w";
  const out = [];
  for (const [i, m] of s.moves.entries()) {
    if (m.by !== "claude" || !m.advice || m.advice.uci === m.uci) continue;
    const best = s.moves[i - 1]?.lines?.[0], cost = best && scored(m) ? Math.max(0, cpFor(best, claude) - cpFor(m, claude)) : null;
    if (!m.against && (cost === null || cost < GOOD_ANSWER_CP)) continue;
    const next = s.moves[i + 1], answer = m.lines?.[0];
    const punished = next && answer && scored(next) ? answer.uci[0] === next.uci || cpFor(answer, you) - cpFor(next, you) <= GOOD_ANSWER_CP : null;
    const before = i ? s.moves[i - 1].fen_after : s.start_fen;
    out.push({
      ply: m.ply, move: m.san, engine_move: sanLine(before, [m.advice.uci])[0] ?? m.advice.uci, ...(m.reason ? { reason: m.reason } : {}),
      ...(m.against ? { against: m.against } : {}), ...(m.against_id ? { against_id: m.against_id } : {}),
      cost_cp: cost, cost: cost === null ? null : dropSaid(cost), punished,
    });
  }
  return out;
}

export function gameView(g: GameRecord, hint = false, hint_problem?: string) {
  const s = g.chess, board = boardOf(s), over = finished(s), whole = hint || over;
  const view = (m: MoveEntry, i: number, upTo: number) => ({
    ply: m.ply, move: m.san, uci: m.uci, by: m.by,
    ...(m.mark ? { mark: m.mark } : {}),
    score: scoreText(m), ...(m.score_cp !== undefined ? { score_cp: m.score_cp } : {}), ...(m.mate !== undefined ? { mate: m.mate } : {}),
    ...(upTo > 0 ? { lines: (m.lines ?? []).map((l) => ({ moves: sanLine(m.fen_after, l.uci.slice(0, upTo)), score: scoreText(l) })) } : {}),
    ...(m.lines === undefined && m.score_cp === undefined && m.mate === undefined ? { scored: false } : {}),
    ...(i >= 0 && s.hints.includes(m.ply) ? { hint_given: true } : {}),
    ...(over && m.advice && i >= 0 ? { engine_move: sanLine(i > 0 ? s.moves[i - 1].fen_after : s.start_fen, [m.advice.uci])[0] ?? m.advice.uci } : {}),
    ...((over || s.training) && m.reason ? { reason: m.reason } : {}), ...(over && m.against ? { against: m.against } : {}), ...(over && m.against_id ? { against_id: m.against_id } : {}),
  });
  const last = s.moves.length - 1;
  const upTo = (m: MoveEntry, i: number) => whole ? Infinity : isClaudes(m) ? last - i : 0;
  return {
    game_id: g.record_id, title: g.title, kind: s.kind, rating: s.rating, ...(s.kind === "game" ? { level: levelOf(s.rating) } : {}), ...(s.training ? { training: true } : {}), ...(drafting(s) ? { draft_mode: true } : {}), person_colour: s.person_colour, status: s.status,
    ...(s.result ? { result: s.result } : {}), ...(s.draw_reason ? { draw_reason: s.draw_reason } : {}),
    turn: over ? null : turnOf(board, s.person_colour), board: boardWords(board, s.moves[last], s), clock: clockView(s, Date.now()), fen: board.fen(), start_fen: s.start_fen,
    opening: s.start_fen === START_FEN ? openingOf(s.moves.map((m) => m.fen_after), s.moves.map((m) => m.san)) : null,
    advantage: advantageOf(s), material: materialOf(board, s.person_colour),
    moves: s.moves.map((m, i) => view(m, i, upTo(m, i))),
    side_lines: s.side_lines.map((l) => ({ from_ply: l.from_ply, from_fen: l.from_fen, taken_back_at: l.taken_back_at, moves: l.moves.map((m) => view(m, -1, Infinity)) })),
    hints: s.hints,
    ...(s.lesson ? { lesson: s.lesson } : {}), ...(s.drill ? { lesson: lessonView(s) } : {}),
    ...(over && s.kind === "game" ? { claude_play: strayedOf(s) } : {}),
    ...(() => { const d = draftOf(g.payload, s); return d ? { draft: draftView(d, s) } : {}; })(),
    ...(hint_problem ? { hint_problem } : {}),
  };
}

const cardDrill = (s: Pick<ChessState, "drill" | "start_fen" | "moves" | "person_colour" | "status">) => s.drill ? { drill: { ...s.drill, name: lessonOf(s.drill.lesson).name, says: shortGoal(s.drill), ...toPlay(s), ...missedLine(s) } } : {};
const toPlay = (s: Pick<ChessState, "drill" | "start_fen" | "moves" | "person_colour" | "status">) => {
  const reply = s.status === "playing" && turnOf(boardOf(s), s.person_colour) === "claude" ? usualReply(s as ChessState) : null;
  return reply ? { reply } : {};
};
const lineFrom = (d: Drill, moves: MoveEntry[]) => d.line!.findIndex((u, i) => moves[i]?.uci !== u);
const missedLine = (s: Pick<ChessState, "drill" | "start_fen" | "moves">) => {
  const d = s.drill!;
  if (!d.line || d.outcome?.passed !== false) return {};
  const from = lineFrom(d, s.moves);
  return from < 0 ? {} : { answer: d.line.slice(from), answer_from: s.moves[from - 1]?.fen_after ?? s.start_fen };
};
function lessonView(s: ChessState) {
  const d = s.drill!, m = missedLine(s);
  return { ...drillView(s), ...("answer" in m ? { answer: sanLine(m.answer_from!, m.answer!) } : d.line && d.outcome ? { answer: sanLine(s.start_fen, d.line) } : {}) };
}
export function cardState(s: ChessState) {
  if (finished(s)) return { ...s, ...cardDrill(s) };
  const plain = (m: MoveEntry): MoveEntry => { const { advice: _a, reason: _r, against: _g, against_id: _i, ...rest } = m; return rest; };
  const { claude_turn, ...rest } = s;
  return { ...rest, ...cardDrill(s), moves: s.moves.map(plain), side_lines: s.side_lines.map((l) => ({ ...l, moves: l.moves.map(plain) })),
    ...(claude_turn ? { claude_turn: cardTurn(claude_turn) } : {}) };
}
const cardTurn = (t: ClaudeTurn) => ({ ply: t.ply, ready_at: t.ready_at, think_ms: t.think_ms ?? 0 });


const LISTENING = " In Claude Code, with the listener running, end your turn instead: it tells you each move and the board.";
const ratingArg = z.number().int().min(LOWEST_RATING).max(HIGHEST_RATING);
const gameIdArg = z.string().uuid();
const SKILL = "Read the chess skill first: read_skill {\"name\": \"chess\"}. " +
  "Name a move, or say what is on the board, only from what chess_game, chess_wait or chess_move returned, never from memory. " +
  "When the person says their board shows something else, read chess_game again. " +
  "You are Claude, the person's opponent, and Claude's moves on the board are your own. Each is played for you at the game's level, right after the person's, so never enter one. " +
  "Say them, explain them and answer for them in the first person, as in I played knight to f6. Never mention an engine, or that you were told a move, unless the person asks how you find your moves. " +
  "Each result gives the board after your move, so you can always see the board. In a training game, a lesson, or any game with coach mode on, you also coach, as coaching and act say. " +
  "Judge the person's moves only from the scores and lines the card saved, never from your own reading of the board. ";

async function shown(ctx: Ctx, g: GameRecord, text: string, progress?: Progress, review?: Reviewed[]): Promise<Result> {
  const pass = await issuePass(ctx.person, Date.now(), CARD);
  return {
    content: [{ type: "text", text }],
    structuredContent: { card: CARD, game_id: g.record_id, kind: g.chess.kind, status: g.chess.status, ...(progress ? owedWords(progress) : {}) },
    _meta: { card_data: { ...await cardData(ctx, g, progress), ...(review ? { review } : {}) }, ...(pass ? { pass } : {}) },
  };
}

async function cardData(ctx: Ctx, g: GameRecord, progress?: Progress) {
  if (!progress && g.chess.kind === "game") { const p = await progressOf(ctx).catch(() => null); if (p && typeof p !== "string") progress = p; }
  return { game: cardState(g.chess), game_id: g.record_id, version_number: g.version_number, levels: LEVELS, now: Date.now(),
    ...(progress ? { progress: progressView(progress, 0) } : {}) };
}

async function newGame(ctx: Ctx, o: { progress?: Progress; rating?: number; colour?: "white" | "black" | "random"; minutes?: number; increment_s?: number; training?: boolean; draft?: boolean; from?: CameFrom[] }): Promise<{ g: GameRecord; progress: Progress } | string> {
  let progress = o.progress;
  if (!progress) { const p = await progressOf(ctx, "The person's first chess game", undefined, true); if (typeof p === "string") return p; progress = p; }
  const rating = o.rating ?? ratingFor(progress);
  const colour = o.colour === "random" ? (crypto.getRandomValues(new Uint8Array(1))[0] & 1 ? "white" : "black") : o.colour ?? "white";
  const minutes = o.training ? 0 : o.minutes ?? CLOCK_MINUTES;
  const state: ChessState = { version: 1, kind: "game", rating, person_colour: colour, start_fen: START_FEN, status: "playing", moves: [], side_lines: [], hints: [], ...(o.training ? { training: true } : {}), ...(o.training && o.draft ? { draft: true } : {}),
    ...(minutes > 0 ? { clock: newClock(minutes, o.increment_s ?? CLOCK_INCREMENT_S) } : {}) };
  const g = await newRecord(ctx, `Chess ${o.training ? "training " : ""}game, ${today()}, at ${levelOf(rating)}`, "Chess game", state, o.from ? "A new chess game, started on the chess card" : "A new chess game, started with show_chess", o.from);
  return typeof g === "string" ? g : { g, progress };
}

let puzzles: Promise<Record<string, Puzzle[]>> | null = null;
function puzzlesOnce(): Promise<Record<string, Puzzle[]>> {
  puzzles ??= pinnedFile(PUZZLES, ownEngine("chess-engine")).then((bytes) => JSON.parse(new TextDecoder().decode(bytes)));
  puzzles.catch(() => { puzzles = null; });
  return puzzles;
}

async function newLesson(ctx: Ctx, o: { lesson?: LessonId; after?: LessonId; again?: GameRecord; from?: CameFrom[] }): Promise<{ g: GameRecord; progress: Progress } | string> {
  const progress = await withFigures(ctx);
  if (typeof progress === "string") return progress;
  const lessons = lessonsIn(progress), again = o.again?.chess.drill ? o.again.chess : null;
  const lesson = again?.drill!.lesson ?? o.lesson ?? nextLesson(progress.games, lessons, today(), o.after);
  let at: { fen: string; colour: ChessState["person_colour"]; rating: number; drill: Drill };
  if (again) {
    const { helped: _helped, outcome: _outcome, ...drill } = again.drill!;
    at = { fen: again.start_fen, colour: again.person_colour, rating: again.rating, drill: countsAgain(lessons, drill) ? drill : { ...drill, again: true } };
  }
  else if (lesson === "own-games") {
    const own = ownGames(progress.games, lessons)[0];
    if (!own) return "No won position of yours waits to be played out. Play a game first.";
    const was = await readGame(ctx, own.game_id);
    if (typeof was === "string") return was;
    at = { fen: was.chess.moves[own.figures!.finishing!.ply - 1].fen_after, colour: was.chess.person_colour, rating: was.chess.rating, drill: { lesson, position: own.game_id } };
  } else {
    let set: Setup;
    try { set = isSet(lesson) ? nextPuzzle(lesson, lessons, (await puzzlesOnce())[lesson], progress.rating) : nextPosition(lesson, lessons, progress.games)!; }
    catch (err) { return `The puzzles couldn't be fetched: ${(err as Error).message}. Try again in a minute.`; }
    at = { ...set, rating: HIGHEST_RATING };
  }
  const state: ChessState = { version: 1, kind: "game", rating: at.rating, person_colour: at.colour, start_fen: new Chess(at.fen).fen(), status: "playing",
    moves: at.drill.line ? [{ ply: 1, ...played(new Chess(at.fen), at.drill.line[0]) as Exclude<ReturnType<typeof played>, string>, by: "claude" }] : [], side_lines: [], hints: [], training: true, drill: at.drill };
  const g = await newRecord(ctx, `Chess lesson, ${today()}: ${lessonOf(lesson).name}`, "Chess lesson", state, "A chess lesson to play out", o.from);
  if (typeof g === "string") return g;
  const kept = await progressOf(ctx, `The chess lesson ${lessonOf(lesson).name} was started`, (p) => ({ ...p, lessons: withPlayed(lessonsIn(p), lesson, at.drill.position) }));
  return typeof kept === "string" ? kept : { g, progress: kept };
}

const boardSaid = (s: ChessState) => {
  const b = boardWords(boardOf(s), s.moves[s.moves.length - 1]);
  return `The board now: white has ${b.white.join(", ")}; black has ${b.black.join(", ")}. Taken from white: ${b.taken_from_white.join(", ") || "nothing"}. Taken from black: ${b.taken_from_black.join(", ") || "nothing"}.${b.last_move ? ` The last move: ${b.last_move}.` : ""}`;
};

const LISTEN_ON = (s: ChessState) => ` then call chess_wait with game_id and after_ply ${s.moves.length}, for the moves on the board. In Claude Code, start the listener instead, as the chess skill's section 4 says, and end your turn; when it can't start, call chess_wait.`;
const lessonIntro = (s: ChessState, progress?: Progress) => {
  const v = lessonView(s), nth = progress?.lessons?.state[s.drill!.lesson]?.tries?.length ?? 0;
  return s.drill!.line && s.drill!.again ? "It is the same puzzle again, and it doesn't count towards the set. Say nothing about it unless they ask, and never name the move" : nth ? `It is puzzle ${nth + 1} of the set "${v.name}". Say nothing about it unless they ask, and never name the move` : `Give the goal and this idea, in two or three sentences of your own. The goal: ${v.goal} The idea: ${v.idea} ${v.plan_to_keep_back ? `The plan, which you keep back until the lesson ends or they ask for it: ${v.plan_to_keep_back} ` : ""}Don't name a move to play`;
};
const COACH_SAID = " Coach is on: react to each move the person makes, as coaching and act say.";
function lessonSaid(g: GameRecord, coach = false): string {
  const s = g.chess, v = lessonView(s);
  return `The chess card shows the lesson "${v.name}", game_id ${g.record_id}: the person plays ${s.person_colour}. The goal: ${v.goal} Moves played: ${s.moves.length}. It doesn't count towards their rating.${coach ? COACH_SAID : ""} ${boardSaid(s)}` +
    (v.outcome ? ` ${lessonEndAct(s)} lesson: ${JSON.stringify(v)}.` : ` ${s.moves.some((m) => !isClaudes(m)) ? "Say where the lesson stands," : `${lessonIntro(s)},`}${LISTEN_ON(s)} ` +
      `While the lesson is in play, end each reply with the position line from the latest board, copied exactly, on a line of its own. It is now: ${positionLine(boardOf(s), s)}`);
}

const showChess = tool({
  name: "show_chess",
  description: SKILL + "Show the chess card, where the person plays chess against you, Claude, at their level. A chess engine on the card, " +
    "in the person's own browser, scores every position and plays your moves. With game_id it opens that game or lesson. Without it, it opens the person's newest game in play, " +
    "or starts a new one; new_game true starts a new one anyway. A new game is played at the person's level, kept in their chess progress: Automatic, " +
    "their own rating, until they choose Beginner, Casual, Club, Strong, Expert or Master. level sets it and keeps it for later games. " +
    "The person plays white unless colour says otherwise. A new game has a chess clock of 15 minutes each, plus 10 seconds a move. " +
    "minutes and increment_s set another, and minutes 0 plays untimed. training true gives a training game: no clock, you coach the person as they play, " +
    "and it doesn't count towards their rating. draft true gives a training game in draft mode: each move the person makes is a draft, which the card ranks and you explain, and it is played once they confirm it. " +
    "coach true turns coach mode on for every game and lesson, and false turns it off. " +
    "lesson sets up one of fabrik's lessons, played out against you on the board, only when the person asks you for it: they start one themselves with Lessons on the card. " +
    "review with game_id shows a finished game's review in place of the board: a small board for each move your review talks about, beside your own words about it, with the move played and the best one drawn on it, and the best line to step through. Use it for every review, without being asked. " +
    "A side whose time runs out loses. Games are kept in the person's private scope. Say in one line what the card shows, then wait for the person's move or question.",
  input: z.object({
    level: z.enum(LEVEL_CHOICES).optional().describe("The person's level, when they name one: kept for later games too, as chess_progress keeps it."),
    rating: ratingArg.optional().describe("A rating from 400 to 3190 for this new game alone, only when the person names a number."),
    colour: z.enum(["white", "black", "random"]).optional().describe("The person's colour in a new game. White when left out."),
    game_id: gameIdArg.optional().describe("A game or lesson to open, as chess_game or this tool gave it. For a game the person left for another on the card, it opens the one they went on to."),
    reopen: z.boolean().optional().describe("True with game_id, only when the person asks to go back to a game they left for another one."),
    new_game: z.boolean().optional().describe("True to start a new game even when one is in play."),
    minutes: z.number().int().min(0).max(180).optional().describe(`Each side's time in a new game, in minutes, when the person names one. ${CLOCK_MINUTES} when left out; 0 for no clock.`),
    increment_s: z.number().int().min(0).max(60).optional().describe(`Seconds added to a side's time with each of its moves in a new game. ${CLOCK_INCREMENT_S} when left out.`),
    training: z.boolean().optional().describe("True when the person asks for a training or practice game. It opens the training game in play, or starts one."),
    draft: z.boolean().optional().describe("True when the person asks for draft mode. It opens the training game in play, or starts one, with draft mode on."),
    coach: z.boolean().optional().describe("True when the person asks you to coach them in their games, false when they ask you to stop. Kept for later games and lessons too."),
    lesson: z.enum(LESSON_IDS).optional().describe("The lesson to set up, only when the person asks you for one. chess_progress lists the lessons. Give it alone."),
    review: z.array(z.union([
      z.object({ ply: z.number().int().min(1).max(2000), words: z.string().trim().min(1).max(REVIEW_WORDS),
        steps: z.array(z.object({ move: z.string().trim().min(2).max(12), words: z.string().trim().min(1).max(REPLAY_WORDS) })).min(1).max(REPLAY_MOST).optional() }),
      z.number().int().min(1).max(2000),
    ])).min(1).max(REVIEW_MOST).optional().describe("Your review of a finished game: each move it talks about, in order, with its ply from chess_game and your words about that move, which the card shows beside the board. " +
      `Write two or three sentences for each, at most ${REVIEW_WORDS} characters. steps narrates the card's replay, which plays the best line on the board: each move of that line in SAN, from its first, with one sentence on what it does, at most ${REPLAY_WORDS} characters. ` +
      `The best line is the first of the lines of the move before, or the move itself when it gave checkmate. Give 2 to 6 steps, ending where the gain is plain. Give game_id with it.`),
  }),
  meta: { ui: { resourceUri: cardUri(CARD) } },
  run: async (ctx, given) => {
    const a = { ...given, training: given.training || given.draft };
    if (a.lesson) {
      if (Object.values(given).filter((x) => x !== undefined).length > 1) return refused("Give lesson alone.");
      try {
        const made = await newLesson(ctx, { lesson: a.lesson });
        if (typeof made === "string") return refused(made);
        return await shown(ctx, made.g, lessonSaid(made.g, !!made.progress.coach), made.progress);
      } catch (err) { return refused((err as Error).message); }
    }
    if (a.training && (a.minutes || a.increment_s)) return refused("A training game has no clock: leave out minutes and increment_s.");
    if (a.review) {
      if (!a.game_id) return refused("Give game_id with review: the finished game you review.");
      const g = await readGame(ctx, a.game_id);
      if (typeof g === "string") return refused(g);
      if (g.chess.kind !== "game" || !finished(g.chess)) return refused("Only a finished game's review is shown. In a game in play, explain a move in words.");
      const last = g.chess.moves.length, off: string[] = [], unsaved: number[] = [], given = a.review.map((x): Reviewed => {
        if (typeof x === "number") return { ply: x };
        const { steps, ...rest } = x, line = steps && x.ply <= last ? sanLine(...bestLine(g.chess, x.ply)) : [];
        if (steps && x.ply <= last && !line.length) unsaved.push(x.ply);
        else if (steps && x.ply <= last && steps.some((t, i) => bare(t.move) !== bare(line[i] ?? ""))) off.push(`At ply ${x.ply} the best line is ${line.join(" ")}.`);
        return { ...rest, ...(steps ? { steps: steps.map((t) => t.words) } : {}) };
      });
      const review = given.filter((x, i) => given.findIndex((y) => y.ply === x.ply) === i), plies = review.map((x) => x.ply), wrong = plies.filter((ply) => ply > last);
      if (wrong.length) return refused(`The game has ${last} moves, so it has no ply ${wrong.join(" or ")}. Read each move's ply with chess_game.`);
      if (off.length || unsaved.length) return refused([...off, ...(off.length ? ["Give steps in that order, from the first move, and stop where you like."] : []), ...unsaved.map((ply) => `Ply ${ply} has no saved best line: leave out its steps.`)].join(" "));
      const said = plies.map((ply) => `${Math.ceil(ply / 2)}, ${isClaudes(g.chess.moves[ply - 1]) ? "your" : "their"} ${spokenMove(g.chess.moves[ply - 1].san)}`).join("; ");
      return await shown(ctx, g, `The chess card shows the board before each of these moves of "${g.title}", one at a time, ${review.every((x) => x.words) ? "with your words beside it" : "with no words beside a move you gave none for"}. The move played is a dashed orange arrow and the best move a green one. Replay plays the best line on the board, with your steps as subtitles and spoken by the computer's own voice. The moves: ${said}. Don't repeat those words in your reply.${review.every((x) => x.words) ? "" : " Explain each move you gave no words for, naming it by its number."} Say how the game ended, and one thing to practise.`, undefined, review);
    }
    try {
      let progress: Progress | undefined;
      let g: GameRecord | string | null = null;
      let left = "";
      if (a.game_id) {
        g = await readGame(ctx, a.game_id);
        if (typeof g === "string") return refused(g);
        const then = g.chess.status === "playing" && !a.reopen ? await onCardNow(ctx, g) : null;
        if (then) { left = `${leftFor(then)} `; g = then; }
        else if (!finished(g.chess)) g = await putOnCard(ctx, g);
        if (typeof g === "string") return refused(g);
      }
      if (a.level) {
        const set = await levelSet(ctx, a.level, g?.record_id);
        if (typeof set === "string") return refused(set);
        progress = set.progress;
        if (g && set.game) g = set.game;
      }
      if (a.coach !== undefined) {
        const set = await coachSet(ctx, a.coach);
        if (typeof set === "string") return refused(set);
        progress = set;
      }
      if (!a.game_id && !a.new_game) {
        const newest = await newestGame(ctx, "game", a.training);
        if (typeof newest === "string") return refused(newest);
        g = newest && newest.chess.status === "playing" ? nextOf(newest) ? await putOnCard(ctx, newest) : newest : null;
      }
      if (typeof g === "string") return refused(g);
      let ended = "";
      if (g && !a.game_id && g.chess.clock) {
        const at = clockAt(g.chess, Date.now());
        if (at?.running && at[at.running === "white" ? "white_ms" : "black_ms"] === 0) {
          const out = await saveGame(ctx, g.record_id, "Time ran out on the chess clock while the board was closed", (x) => {
            const now = clockAt(x.chess, Date.now());
            return now?.running && now[now.running === "white" ? "white_ms" : "black_ms"] === 0 ? lostOnTime(x.chess) : "Time is left on the clock.";
          });
          if (typeof out !== "string") { await counted(ctx, out.game); ended = `The last game, "${out.game.title}", ended on time: ${endSaid(out.game.chess)} `; g = null; }
        }
      }
      if (!g) {
        const made = await newGame(ctx, { progress, rating: a.rating, colour: a.colour, minutes: a.minutes, increment_s: a.increment_s, training: a.training, draft: a.draft });
        if (typeof made === "string") return refused(made);
        g = made.g; progress = made.progress;
      }
      if (a.draft && g.chess.kind === "game" && g.chess.training && !g.chess.draft && g.chess.status === "playing") {
        const on = await saveGame(ctx, g.record_id, "The person turned draft mode on", (x) => x.chess.training ? { ...x.chess, draft: true } : "Only a training game has draft mode.");
        if (typeof on === "string") return refused(on);
        g = on.game;
      }
      const s = g.chess, stands = draftOf(g.payload, s);
      if (!progress && s.kind === "game") { const p = await progressOf(ctx).catch(() => null); if (p && typeof p !== "string") progress = p; }
      const coach = !!progress?.coach, standing = stands?.graded ? draftView(stands, s, coach) : null;
      const clock = clockView(s, Date.now());
      const owed = progress?.review_owed?.length ? ` You owe a review of ${progress.review_owed.length} finished game${progress.review_owed.length === 1 ? "" : "s"} for your notes on the person: review_owed says how.` : "";
      const text = left + ended + (s.drill ? lessonSaid(g, !!progress?.coach) : s.kind === "lesson" ? `The chess card shows the lesson on ${s.lesson?.topic}, game_id ${g.record_id}.`
        : `The chess card shows "${g.title}", game_id ${g.record_id}: the person plays ${s.person_colour} against Claude at ${levelOf(s.rating)}, rated ${s.rating}, ${s.moves.length} moves played, ${s.status === "playing" ? "in play" : s.status}.` +
          (clock ? ` The clock: ${clock.control}; ${clock.said}` : " No clock.") + (s.training ? " It is a training game: you coach, and it doesn't count towards the person's rating." : "") +
          (coach ? COACH_SAID : "") +
          (drafting(s) ? " Draft mode is on: each move the person makes is a draft. The card ranks it, you explain it as draft and act say, and it is played once they confirm it." : "") + ` ${boardSaid(s)}` +
          (standing ? ` draft: ${JSON.stringify(standing)}. ${coach ? draftCoached(standing) : ""}${DRAFT_ACT}` : "") +
          (s.status === "playing" ? ` Say what the card shows, then call chess_wait with game_id and after_ply ${s.moves.length}${standing && stands ? ` and draft_id ${stands.id}` : ""}, for the moves on the board. In Claude Code, start the listener instead, as the chess skill's section 4 says, and end your turn; when it can't start, call chess_wait.` : "") + owed +
          (s.kind === "game" && s.status === "playing" ? ` While the game is in play, end each reply with the position line from the latest board, copied exactly, on a line of its own. It is now: ${positionLine(boardOf(s), s)}` : ""));
      return await shown(ctx, g, text, progress);
    } catch (err) { return refused((err as Error).message); }
  },
});

export function noHint(s: ChessState): string | null {
  if (s.kind !== "game") return "A lesson's answer is the person's to find: no hint is given in a lesson.";
  if (finished(s)) return null;
  if (turnOf(boardOf(s), s.person_colour) !== "person") return "It is Claude's turn: no hint is given until Claude has moved.";
  if (!s.moves.length && s.drill) return "This position has no saved lines until the first move. Give the lesson's idea, or ask them to press Hint on the card.";
  if (!s.moves.length) return "No position is scored before the first move. Opening principles give the first move.";
  if (!s.moves[s.moves.length - 1].lines) return "The card has not scored this position yet: open the chess card, and ask again in a few seconds.";
  return null;
}

async function gameNamed(ctx: Ctx, id?: string): Promise<GameRecord | string> {
  if (id) return readGame(ctx, id);
  const g = await newestGame(ctx);
  if (g && typeof g !== "string") return await onCardNow(ctx, g) ?? g;
  return g ?? "The person has no chess game yet. Start one with show_chess.";
}

const REPLY_WAIT_MS = 12_000;
function costSaid(best: Score, after: Score, colour: "w" | "b"): string {
  const from = cpFor(best, colour), to = cpFor(after, colour), cost = Math.max(0, from - to);
  if (cost < GOOD_ANSWER_CP) return "little or nothing";
  if (to >= MATE_CP / 2) return "a slower forced mate";
  if (from <= -MATE_CP / 2) return "a quicker forced mate against them";
  return dropSaid(cost);
}
export function coachingOf(s: ChessState) {
  const at = isClaudes(s.moves[s.moves.length - 1]) ? s.moves.length - 2 : s.moves.length - 1, move = s.moves[at];
  if (!s.training || !move || isClaudes(move)) return null;
  const you: "w" | "b" = s.person_colour === "white" ? "w" : "b", from = s.moves[at - 1], best = from?.lines?.[0];
  const unseen = !!s.drill && !!best && cpFor(best, you) >= MATE_CP / 2 && cpFor(move, you) >= WON_CP && cpFor(move, you) < MATE_CP / 2;
  const cost = best && scored(move) ? unseen ? 0 : Math.max(0, cpFor(best, you) - cpFor(move, you)) : null, offer = offerStands(s);
  return {
    move: spokenMove(move.san), ...(move.mark ? { mark: move.mark } : {}), cost: best && cost !== null ? unseen ? "little or nothing" : costSaid(best, move, you) : null,
    ...(best && cost !== null && cost >= GOOD_ANSWER_CP ? { better_move: spokenMove(sanLine(from.fen_after, best.uci)[0] ?? best.uci[0]) } : {}),
    offer_take_back: offer,
    ...(offer ? { lets_me: (move.lines ?? []).map((l) => ({ moves: sanLine(move.fen_after, l.uci), score: scoreText(l) })) } : {}),
  };
}
export function coachedOf(s: ChessState) {
  const at = isClaudes(s.moves[s.moves.length - 1]) ? s.moves.length - 2 : s.moves.length - 1, facts = factsOf(s, at) as Record<string, any> | null;
  if (!facts) return null;
  const { better_move, cost, mark: _mark, ...base } = coachingOf(s) ?? { move: spokenMove(s.moves[at].san) } as Record<string, any>, { found, my_answer, ...rest } = facts;
  return {
    ...base, ...(cost !== undefined && !(better_move && chanceStands(s, at)) ? { cost } : {}), ...(better_move && !stillThere(s, at) ? { better_move } : {}), ...rest,
    ...(found ? { found: { ...found, ...(found.answers_my_mistake ? { answers_my_mistake: spokenMove(found.answers_my_mistake) } : {}) } } : {}),
    ...(my_answer ? { my_answer: { ...my_answer, move: spokenMove(my_answer.move) } } : {}),
  };
}
const REACT = "Coach is on, so react first to the person's last move, in one or two short sentences, warmly and honestly, from coaching alone. " +
  "When its grade is best or good, praise it, and say why from did and found, such as \"Good move, that puts my queen under pressure\" or \"Well played, nothing else held there\". A good move that did nothing special gets a few words. " +
  "When it is poor, say it wasn't their best. When it is a mistake or a blunder, say so plainly, such as \"That was silly, you missed a forced mate\", with what missed gives. Silly is the move, never the person. " +
  "When it is forced, or has no grade, say nothing of how good it was. When good_moves_in_a_row is there, say it. Vary your words from move to move. ";
const MINE = "Then say your own move in the first person, and what it does, from my_answer. ";
const HOLD_BACK = "Say nothing about the board that coaching, say and board don't give, and never say there is a better move to find now.";
const COACHED_ACT = REACT + MINE + "Don't name a better move unless they ask. " + HOLD_BACK;
const COACHED_TRAINING_ACT = REACT + "It is a training game, so when the move cost something, say what it cost, and why better_move was better when it is there. " +
  MINE + "Explain what it threatens, from board. Point at the squares you name with chess_point. Don't name the best move for the person's turn. " + HOLD_BACK;
const COACHED_LESSON_ACT = REACT + "It is a lesson, so say it with lesson.goal and lesson.idea in mind. " + MINE +
  "Never name a move for them to play unless they ask for a hint. When lesson.so_far is there, say what is still to do. Keep lesson.plan_to_keep_back to yourself until the lesson ends or they ask for the plan. " + HOLD_BACK;
const COACHED_PUZZLE = "Coach is on, so praise it, and say what it does, from coaching's did. ";
const COACHED_OFFER = "Coach is on: say plainly that the move was silly, never that the person was, and what missed gives when it is there. ";
const COACHED_DRAFT = "Coach is on: when the grade is best or good, praise the draft first, and say why from draft.did. When it isn't, say so plainly. ";
const COACHED_ONLY_DRAFT = "It is the only legal move, so don't praise it. ";
const COACHED_KEPT_ACT = "You have reacted to the person's move already, when it waited for their choice, so say nothing more of it. " + MINE + "Explain what it threatens, from board. Don't name the best move for the person's turn. " + HOLD_BACK;
const COACHED_END = "Coach is on: first react to their last move, from coaching, in a few words. Praise it only when its grade is best or good. ";
const draftCoached = (d: { legal_moves?: number }) => d.legal_moves === 1 ? COACHED_ONLY_DRAFT : COACHED_DRAFT;
const COACH_ACT = "It is a training game, so coach. Say in a sentence or two of plain words what the person's last move did, from coaching: " +
  "what it cost, and better_move with why when it cost something. Then say your own move in the first person, and explain what it does and what it threatens, from board. " +
  "Point at the squares you name with chess_point. Don't name the best move for the person's turn.";
const LESSON_ACT = "It is a lesson, so coach towards lesson.goal. Say in a sentence what the person's last move did for the goal, from coaching and lesson.idea, and say so when it cost something. " +
  "Then say your own move in the first person. Never name a move for them to play unless they ask for a hint. When lesson.so_far is there, say what is still to do. Keep lesson.plan_to_keep_back to yourself until the lesson ends or they ask for the plan.";
const LESSON_END_ACT = "The lesson is over. Say how it ended, from lesson.outcome: the moves they took and the fewest possible, when it gives them, and what they gave away. When lesson.plan is there, tell them the plan, and how their moves followed it. When it doesn't count, say in a sentence what cost them, from the moves chess_game gives, and the idea again. " +
  "Next and Again are on the card, so start nothing yourself. Don't review it with show_chess.";
const MIDDLE_ACT = " Then give them the plan for the middle of the game in two or three sentences, from the lines chess_game gives and the pawns on the board.";
const lessonEndAct = (s: ChessState) => s.drill!.line ? PUZZLE_END_ACT : LESSON_END_ACT + (familyIn(s.drill!) && s.drill!.outcome?.why !== "stopped" ? MIDDLE_ACT : "");
const PUZZLE_ACT = "It is a puzzle, and the person found the right move. Your answer to it is on the board. Say so in a few words, and that there is more to find. Never name the next move unless they ask for a hint.";
const PUZZLE_END_ACT = "The puzzle is over. Say in a sentence whether they found it, from lesson.outcome. When they didn't, say what the right move does, from lesson.answer, and why theirs doesn't work. Next, Again and Answer are on the card, so start nothing yourself. Don't review it with show_chess.";
const LESSON_OFFER = " A move taken back means this try doesn't count: say so.";
const DRAFT_ACT = "The person drafted a move in the training game and hasn't played it. Explain it from draft, in plain words: what the move does, its grade, what it costs and where it ranks among their legal moves. " +
  "Say a blunder or a mistake plainly, and what it loses. Then name each move in draft.better_moves, best first, and explain why it is better than theirs: what it does that their move doesn't, read from its moves and from the first of your answers to theirs. " +
  "When there is none, say theirs is the best. Then say what each of your answers in draft.my_replies does to them, since those answers decide the grade, and show them with chess_point. " +
  "Don't play the move. They press Confirm on the card, or tell you to play it, and then you call chess_move with confirm true. They may draft another move instead.";
const CONFIRMED_ACT = "The person confirmed the move they drafted, which you have explained already, so don't explain it again. Say your own move in the first person, and explain what it does and what it threatens, from board.";
export function draftView(d: Draft, s: ChessState, coach = false) {
  const g = d.graded, you: "w" | "b" = s.person_colour === "white" ? "w" : "b", best = s.moves[s.moves.length - 1]?.lines?.[0];
  if (!g) return { move: spokenMove(d.san), graded: false };
  const cost = g.cost_cp === undefined ? best ? costSaid(best, g, you) : null
    : g.cost_cp < GOOD_ANSWER_CP ? "little or nothing"
    : cpFor(g, you) >= MATE_CP / 2 ? "a slower forced mate"
    : best && cpFor(best, you) <= -MATE_CP / 2 ? "a quicker forced mate against them"
    : dropSaid(g.cost_cp);
  return {
    id: d.id, move: spokenMove(d.san), ...(coach ? { did: didOf(s.moves[s.moves.length - 1]?.fen_after ?? s.start_fen, d.uci, s.moves.length + 1, "your") } : {}), grade: g.grade === "inaccuracy" ? "poor" : g.grade, cost, ...(g.rank ? { rank: g.rank } : {}), legal_moves: g.of, score_after: scoreText(g),
    better_moves: (g.better ?? []).map((l) => {
      const moves = sanLine(s.moves[s.moves.length - 1]?.fen_after ?? s.start_fen, l.uci), a = cpFor(l, you), b = cpFor(g, you);
      return { move: spokenMove(moves[0] ?? l.uci[0]), moves, score: scoreText(l), ...(Math.max(Math.abs(a), Math.abs(b)) < MATE_CP / 2 ? { better_by: dropSaid(a - b) } : {}) };
    }),
    my_replies: g.lines.map((l) => ({ moves: sanLine(d.fen_after, l.uci), score: scoreText(l) })),
  };
}
const OPEN_ACT = "You opened the training game. Say your move, and explain in plain words what it does and what it threatens, from board.";
const offerAct = (s: ChessState, coached = false) => "It is a training game, and the person's last move was a serious mistake, so your answer waits. " +
  `First look at where it leads: call chess_move with what_if ${JSON.stringify([s.moves[s.moves.length - 1].san])} and from_ply ${s.moves.length - 1}. ` +
  `Then ${coached ? "" : "say so kindly, and "}say in plain words what it lets you do, from ahead, or from coaching.lets_me when nothing was looked at. ` +
  "Show it with chess_point. Don't name the better move unless they ask. Then ask whether they want to take the move back or play on. " +
  "To take it back, call chess_move with take_back true. To play on, call chess_move with play_on true. They can also press Redo move or Play on on the card.";
const CARD_CLOSED_SAY = "Open the chess board so I can move.";

const WAIT_READ_MS = 1000, WAIT_MOST_S = 10, WAIT_USUAL_S = 5, CLOSED_AFTER_MS = 4000;
const QUIET_STOP_S = 120;
async function movesAfter(ctx: Ctx, id: string, after: number, seconds: number, o: { offerTold?: boolean; unlessThinking?: boolean; draftTold?: string | null } = {}): Promise<{ g: GameRecord; waited_out: boolean; card_closed?: boolean } | string> {
  const began = Date.now(), until = began + seconds * 1000, answerUntil = began + WAIT_MOST_S * 1000;
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  let known: GameRecord | undefined;
  for (;;) {
    const g = await readGame(ctx, id, scope, known);
    if (typeof g === "string") return g;
    known = g;
    const s = g.chess, last = s.moves[s.moves.length - 1];
    if (s.kind !== "game") return "chess_wait waits in a game. Read a lesson's answer with chess_game.";
    const offer = offerStands(s), draft = o.draftTold === undefined ? null : draftOf(g.payload, s);
    if (draft?.graded && draft.id !== o.draftTold) return { g, waited_out: false };
    if (finished(s) || s.moves.length < after || (s.moves.length > after && isClaudes(last)) || (offer && (!o.offerTold || s.moves.length > after))) return { g, waited_out: false };
    const stuck = turnOf(boardOf(s), s.person_colour) === "claude" && !offer && thinkLeft(s, Date.now()) === 0;
    if (o.unlessThinking && Date.now() + thinkLeft(s, Date.now()) > until) return { g, waited_out: true };
    if (Date.now() + WAIT_READ_MS > (stuck ? Math.max(until, answerUntil) : until)) return { g, waited_out: true, ...(stuck && Date.now() - Math.max(began, dueAt(s)) >= CLOSED_AFTER_MS ? { card_closed: true } : {}) };
    await new Promise((r) => setTimeout(r, WAIT_READ_MS));
  }
}
const ANSWER_SCORED_MS = 4000, ANSWER_READ_MS = 500;
async function coachedGame(ctx: Ctx, g: GameRecord): Promise<{ g: GameRecord; coach: boolean }> {
  const coach = await coachOn(ctx), until = Date.now() + ANSWER_SCORED_MS, moves = g.chess.moves.length, sides = g.chess.side_lines.length;
  let now = g;
  while (coach && answerToScore(now.chess) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, ANSWER_READ_MS));
    const read = await readGame(ctx, g.record_id);
    if (typeof read === "string" || read.chess.moves.length !== moves || read.chess.side_lines.length !== sides) break;
    now = read;
  }
  return { g: now, coach };
}
const sameMate = (a: number, b: number) => Math.min(a, b) >= MATE_CP / 2 || Math.max(a, b) <= -MATE_CP / 2;
export function reviewPlies(s: ChessState): number[] {
  const you: "w" | "b" = s.person_colour === "white" ? "w" : "b";
  const drops = s.moves.flatMap((m, i) => {
    const best = s.moves[i - 1]?.lines?.[0];
    return isClaudes(m) || !best || !scored(m) ? [] : [{ ply: m.ply, mark: m.mark, drop: sameMate(cpFor(best, you), cpFor(m, you)) ? 0 : cpFor(best, you) - cpFor(m, you) }];
  }).sort((a, b) => b.drop - a.drop);
  return drops.filter((x, i) => x.mark || (i === 0 && x.drop >= GOOD_ANSWER_CP)).slice(0, REVIEW_MOST).map((x) => x.ply).sort((a, b) => a - b);
}
const bare = (san: string) => san.replace(/[+#!?]/g, "").replaceAll("0", "O");
function bestLine(s: ChessState, ply: number): [string, string[]] {
  const m = s.moves[ply - 1], before = s.moves[ply - 2], best = before?.lines?.[0], fen = before?.fen_after ?? s.start_fen;
  const side: "w" | "b" = fen.split(" ")[1] === "b" ? "b" : "w", mates = best?.uci[0] !== m.uci && scored(m) && cpFor(m, side) >= MATE_CP;
  return [fen, mates ? [m.uci] : best?.uci ?? []];
}
function reviewAct(s: ChessState): string {
  if (!s.moves.length) return "Say how the game ended. No move was played, so there is nothing to review.";
  const plies = s.kind === "game" ? reviewPlies(s) : [];
  return "Say how the game ended. Then review it at once, without being asked. " + (plies.length
    ? `Call show_chess with this game_id and review: the moves at ply ${plies.join(", ")}, which cost the person most, and any other move your review talks about, each with your words about it and steps that narrate its best line. The card shows the board at each move with your words beside it. In your reply, don't repeat them: give one thing to practise, as the chess skill's section 8 says.`
    : "No move of theirs cost much: say so, and give one thing to practise.") + " Review a game once: if you have reviewed this one already, don't do it again.";
}
export function toldOf(s: ChessState, after: number, o: { now?: number; draft?: Draft | null; coach?: boolean } = {}) {
  const { now = Date.now(), draft, coach = false } = o;
  const fresh = s.moves.slice(Math.min(after, s.moves.length)), offer = offerStands(s), thinking = thinkLeft(s, now);
  const say = fresh.map((m) => isClaudes(m) ? `I played ${spokenMove(m.san)}.` : `You played ${spokenMove(m.san)}.`);
  if (finished(s)) say.push(endSaid(s));
  const drafted = draft?.graded && !finished(s) ? draftView(draft, s, coach) : null;
  if (drafted) say.push(`You drafted ${drafted.move}, and haven't played it.`);
  const replied = isClaudes(fresh[fresh.length - 1]), ended = finished(s) && fresh.length > 0 && !["resigned", "time"].includes(s.status), coaching = coach ? replied || offer || ended ? coachedOf(s) : null : replied || offer ? coachingOf(s) : null;
  const coached = coach && !!coaching, kept = coached && !!s.training && !s.draft && replied && fresh.length === 1 && !!s.moves[s.moves.length - 2].mark;
  const moved = finished(s) ? (coached && ended ? COACHED_END : "") + (s.drill ? lessonEndAct(s) : reviewAct(s))
    : offer ? (coached ? COACHED_OFFER : "") + offerAct(s, coached) + (s.drill ? LESSON_OFFER : "")
    : s.drill?.line && replied && !s.draft ? s.moves.length > 1 ? (coached && !coaching.forced ? COACHED_PUZZLE : "") + PUZZLE_ACT : "It is a puzzle, and your move is on the board. Ask what they would play."
    : kept ? COACHED_KEPT_ACT
    : s.drill && replied && !s.draft ? coached ? COACHED_LESSON_ACT : LESSON_ACT
    : s.training && replied ? !coaching ? OPEN_ACT : s.draft ? CONFIRMED_ACT : coached ? COACHED_TRAINING_ACT : COACH_ACT
    : coached ? COACHED_ACT
    : fresh.length ? "Say the moves aloud, yours in the first person."
    : null;
  const act = [moved, drafted ? (coach ? draftCoached(drafted) : "") + DRAFT_ACT : null].filter(Boolean).join(" ") || null;
  return {
    status: s.status, ...(s.result ? { result: s.result } : {}), moves: s.moves.length,
    played: fresh.map((m) => ({ ply: m.ply, by: isClaudes(m) ? "claude" : "person", move: m.san, said: spokenMove(m.san) })),
    say: say.join(" "), turn: finished(s) ? null : turnOf(boardOf(s), s.person_colour), board: boardWords(boardOf(s), s.moves[s.moves.length - 1], s),
    ...(s.drill ? { lesson: lessonView(s) } : {}), advantage: advantageOf(s).said, clock: clockView(s, now), ...(coaching ? { coaching } : {}), ...(drafted ? { draft: drafted } : {}), ...(thinking ? { thinking_s: Math.ceil(thinking / 1000) } : {}), act,
  };
}
function endSaid(s: ChessState): string {
  if (s.status === "resigned") return "You resigned.";
  if (s.status === "done") return "That ends the lesson.";
  if (s.status === "time") return s.result === (s.person_colour === "white" ? "1-0" : "0-1") ? "My time ran out, so you won." : "Your time ran out, so I won.";
  if (s.result === "1/2-1/2") return s.status === "stalemate" ? "Stalemate, a draw." : `A draw${s.draw_reason ? ` by ${s.draw_reason}` : ""}.`;
  return s.result === (s.person_colour === "white" ? "1-0" : "0-1") ? "You won." : "I won.";
}

const PIECE_WORDS: Record<string, string> = { K: "king", Q: "queen", R: "rook", B: "bishop", N: "knight" };
const PIECE_ORDER = "kqrbnp";
const PIECE_NAMES: Record<string, string> = { k: "king", q: "queen", r: "rook", b: "bishop", n: "knight", p: "pawn" };
export function lostBy(board: any, colour: "w" | "b"): string[] {
  return (board.history({ verbose: true }) as { color: "w" | "b"; captured?: string }[]).filter((m) => m.captured && m.color !== colour).map((m) => m.captured!)
    .sort((a, b) => PIECE_ORDER.indexOf(a) - PIECE_ORDER.indexOf(b)).map((t) => PIECE_NAMES[t]);
}
const PIECE_LETTERS = "KQRBN";
export function positionLine(board: any, s: ChessState): string {
  const sides: Record<"w" | "b", { pieces: string[]; pawns: string[] }> = { w: { pieces: [], pawns: [] }, b: { pieces: [], pawns: [] } };
  for (const sq of (board.board() as ({ type: string; color: "w" | "b"; square: string } | null)[][]).flat()) {
    if (!sq) continue;
    if (sq.type === "p") sides[sq.color].pawns.push(sq.square);
    else sides[sq.color].pieces.push(sq.type.toUpperCase() + sq.square);
  }
  const side = (c: "w" | "b", name: "White" | "Black") => {
    const who = s.kind === "game" ? (s.person_colour === name.toLowerCase() ? " (you)" : " (me)") : "";
    const pieces = sides[c].pieces.sort((a, b) => PIECE_LETTERS.indexOf(a[0]) - PIECE_LETTERS.indexOf(b[0]) || a.localeCompare(b)).join(" ");
    const pawns = sides[c].pawns.sort();
    return `${name}${who}: ${pieces}${pawns.length ? `, pawn${pawns.length === 1 ? "" : "s"} ${pawns.join(" ")}` : ""}.`;
  };
  const over = s.kind === "game" && finished(s);
  return `Position after ${s.moves.length} move${s.moves.length === 1 ? "" : "s"}. ${side("w", "White")} ${side("b", "Black")} ${over ? "The game is over." : `${board.turn() === "w" ? "White" : "Black"} to move.`}`;
}
const endedWithLine = (act: string | null, s: ChessState) =>
  act ? `${act} End your reply with this position line, copied exactly, on a line of its own: ${positionLine(boardOf(s), s)}` : act;
export function boardWords(board: any, lastMove?: MoveEntry, s?: ChessState) {
  const sides: Record<"w" | "b", { order: number; text: string }[]> = { w: [], b: [] };
  const rows = (board.board() as ({ type: string; color: "w" | "b"; square: string } | null)[][]).map((rank, i) =>
    `${8 - i}: ` + rank.map((sq) => {
      if (!sq) return ".";
      sides[sq.color].push({ order: PIECE_ORDER.indexOf(sq.type), text: `${PIECE_NAMES[sq.type]} ${sq.square}` });
      return sq.color === "w" ? sq.type.toUpperCase() : sq.type;
    }).join(" "));
  const listed = (c: "w" | "b") => sides[c].sort((a, b) => a.order - b.order || a.text.localeCompare(b.text)).map((p) => p.text);
  const by = isClaudes(lastMove) ? "Claude played" : "You played";
  return {
    last_move: lastMove ? `${by} ${spokenMove(lastMove.san)}` : null,
    white: listed("w"), black: listed("b"), taken_from_white: lostBy(board, "w"), taken_from_black: lostBy(board, "b"), rows, files: "a b c d e f g h",
    ...(s ? { line: positionLine(board, s) } : {}),
  };
}

export function spokenMove(san: string): string {
  const tail = /#$/.test(san) ? ", checkmate" : /\+$/.test(san) ? ", check" : "";
  if (/^O-O-O/.test(san)) return `castles queenside${tail}`;
  if (/^O-O/.test(san)) return `castles kingside${tail}`;
  const m = /^([KQRBN])?([a-h]?[1-8]?)(x?)([a-h][1-8])(?:=([QRBN]))?[+#]?$/.exec(san.replace(/[!?]+$/, ""));
  if (!m) return san;
  return `${m[1] ? PIECE_WORDS[m[1]] : "pawn"}${m[3] ? " takes " : " to "}${m[4]}${m[5] ? `, promoting to a ${PIECE_WORDS[m[5]]}` : ""}${tail}`;
}

export function replyPlayed(s: ChessState, now = Date.now()): ChessState | string {
  const { claude_turn: turn, ...rest } = s, board = boardOf(s), m = played(board, turn!.advice_uci);
  if (typeof m === "string") return m;
  const clock = clockMoved(s, now);
  if (clock === null) return lostOnTime(rest);
  return { ...rest, moves: [...s.moves, { ply: s.moves.length + 1, ...m, by: "claude" }], ...(clock ? { clock } : {}), ...statusOf(board, s.kind) };
}

function usualReply(s: ChessState): string | null {
  if (s.drill?.line) return s.drill.line[s.moves.length] ?? null;
  const family = s.drill ? familyIn(s.drill) : null, san = family && usualMove(s.moves.map((m) => m.san), family);
  if (!san) return null;
  const m = boardOf(s).move(san);
  return m.from + m.to + (m.promotion ?? "");
}

export function withReply(s: ChessState, ply: number, uci?: string, now = Date.now()): ChessState | string {
  if (s.kind !== "game") return "A lesson has no move of Claude's.";
  if (isClaudes(s.moves[ply - 1])) return s;
  if (finished(s)) return `The game is over: ${s.status}.`;
  if (ply !== s.moves.length + 1) return `The next ply is ${s.moves.length + 1}, not ${ply}.`;
  const board = boardOf(s);
  if (turnOf(board, s.person_colour) !== "claude") return "It is the person's turn, not Claude's.";
  let next = s;
  if (!s.claude_turn) {
    if (!uci) return "Give uci, the engine's move.";
    const p = played(board, usualReply(s) ?? uci);
    if (typeof p === "string") return p;
    next = { ...s, claude_turn: { ply, advice_uci: p.uci, ready_at: new Date(now).toISOString(), think_ms: thinkMs(s, now) } };
  }
  return offerStands(next) || thinkLeft(next, now) ? next : replyPlayed(next, now);
}

export function playedOn(s: ChessState, now = Date.now()): ChessState | string {
  if (!s.training) return "Only a training game asks whether to play on.";
  if (finished(s)) return `The game is over: ${s.status}.`;
  return offerStands(s) ? replyPlayed(s, now) : "There is no move to choose about now.";
}

const AHEAD_READ_MS = 500;
const AHEAD_CLOSED_SAY = "Open the board so I can look ahead.";
const aheadAct = (view: ReturnType<typeof aheadView>) => "You looked ahead. Say in a few plain words how it turns out, from ahead: " +
  ("ended" in view ? "the moves tried end the game, as ended says. " : `${view.answers[0]?.by === "person" ? "the person's best answer" : "your likeliest answer"}, which comes first, what follows, and who stands better at the end. `) +
  "Say you looked ahead, in the first person, and name only moves and pieces ahead gives. Draw the first moves with chess_point.";
const AHEAD_NOW_ACT = " It is their turn, so don't name a better move unless they ask for one.";
const AHEAD_OFFER_ACT = " Don't name the better move unless they ask. Then ask whether they want to take the move back or play on.";
const AHEAD_AGREE_ACT = "Nothing is looked at yet. Say that looking ahead is help, so this try at the lesson won't count, and ask whether to look. Once they agree, call chess_move again with agreed true.";
const standingSaid = (score: Score, s: ChessState) => advantageOf({ ...s, status: "playing", moves: [score as MoveEntry] }).said;
const piecesSaid = (lost: string[]) => lost.length ? [...lost].sort((a, b) => PIECE_ORDER.indexOf(a) - PIECE_ORDER.indexOf(b)).map((t) => PIECE_NAMES[t]) : [];
const aheadScore = (score: Score) => Math.abs(score.score_cp ?? 0) >= MATE_CP ? "checkmate" : scoreText(score);
export function aheadView(s: ChessState, from: number, uci: string[], answers: Answers | null) {
  const you: "w" | "b" = s.person_colour === "white" ? "w" : "b", board = boardAhead(s, from, uci), whose = (c: string) => c === you ? "person" : "claude";
  const tried = (board.history({ verbose: true }) as { san: string; color: string }[]).slice(from);
  const head = { after_ply: from, tried: tried.map((m) => ({ by: whose(m.color), move: spokenMove(m.san) })), position: positionLine(board, { ...s, status: "playing", moves: Array(from + uci.length).fill(null) }) };
  if (!answers) return { ...head, ended: endedSaid(board)!, answers: [] };
  const hide = !finished(s) && from < s.moves.length && turnOf(boardOf(s), s.person_colour) === "person", tree = treeOf(s, from, uci, answers, hide);
  const best = s.moves[from - 1]?.lines?.[0];
  return {
    ...head, score: aheadScore(tree.score), standing: standingSaid(tree.score, s),
    ...(best && uci.length === 1 && tried[0].color === you ? { cost: costSaid(best, tree.score, you) } : {}),
    answers: tree.answers.map((a) => ({
      by: whose(board.turn()), move: spokenMove(a.san), ...(a.over ? { ends_the_game: a.over } : { score: scoreText(a), standing: standingSaid(a, s) }),
      lines: a.lines.map((l) => ({ moves: l.san, ...(l.over ? { ends_the_game: l.over } : { score: scoreText(l) }),
        person_loses: piecesSaid(l.taken[you]), claude_loses: piecesSaid(l.taken[you === "w" ? "b" : "w"]) })),
    })),
  };
}
const givesHint = (s: ChessState, from: number) => s.kind === "game" && !finished(s) && from === s.moves.length && turnOf(boardOf(s), s.person_colour) === "person";

async function lookedAhead(ctx: Ctx, id: string, moves: string[], fromPly: number | undefined, agreed: boolean): Promise<Result> {
  const named = await readGame(ctx, id);
  if (typeof named === "string") return refused(named);
  const then = await onCardNow(ctx, named);
  if (then) return refused(finished(named.chess) ? `The card shows another game, game_id ${then.record_id}, so nothing was looked at. Open this one on the card with show_chess and its game_id, then look again.`
    : `${leftFor(then)} Nothing was looked at. ${boardSaid(then.chess)}`);
  let g = named;
  const claudes = (s: ChessState) => s.kind === "game" && !finished(s) && !offerStands(s) && turnOf(boardOf(s), s.person_colour) === "claude";
  const waits = (s: ChessState) => `call chess_wait with game_id and after_ply ${s.moves.length}`;
  if (claudes(g.chess)) {
    const count = g.chess.moves.length, got = await movesAfter(ctx, id, count, REPLY_WAIT_MS / 1000, { unlessThinking: true });
    if (typeof got === "string") return refused(got);
    g = got.g;
    const moved = g.chess.moves.length > count, withScore = moved ? await coachedGame(ctx, g) : { g, coach: false }, coach = withScore.coach;
    g = withScore.g;
    if (claudes(g.chess) || moved) return answer({ game_id: id, ...toldOf(g.chess, count, { coach }), ...(got.card_closed ? { say: CARD_CLOSED_SAY, card_closed: true } : {}),
      act: endedWithLine(got.card_closed ? "Say the words in say." : moved ? `${finished(g.chess) ? toldOf(g.chess, count, { coach }).act : "Your own move came first: say it, from say."} Nothing is looked at yet. Look again, with what_if, when the question still fits the board.` : "It is your move, and you are still thinking. Nothing is looked at yet.", g.chess),
      next: moved ? null : `First ${waits(g.chess)}, which gives your move. Then look again.` });
  }
  const s = g.chess, asked = fromPly ?? s.moves.length;
  if (asked > s.moves.length) return refused(`The game has ${s.moves.length} moves, so from_ply can't be ${asked}.`);
  if (!finished(s) && (s.kind === "lesson" || s.drill?.line)) return refused("The answer is the person's to find, so nothing is looked at until it is in. Give the lesson's idea instead.");
  const board = boardAhead(s, asked), tried: string[] = [];
  for (const m of moves) {
    const p = played(board, m);
    if (typeof p === "string") return refused(`Nothing was looked at. ${p}`);
    tried.push(p.uci);
  }
  const { from, uci } = startedLater(s, asked, tried), hints = givesHint(s, from);
  if (from < s.moves.length && givesHint(s, s.moves.length) && placed(board) === placed(boardOf(s))) return refused("Those moves lead to the position on the board now, where it is the person's turn. Give what_if a move they could play from it. When they ask for a hint, read chess_game with hint true.");
  if (hints && s.drill && s.drill.lesson !== "own-games" && !wasHelped(s) && !agreed) return answer({ game_id: id, looked: false, act: AHEAD_AGREE_ACT, next: null });
  const hintKept = async () => {
    const noted = hints ? await saveGame(ctx, id, "Looked ahead on the person's turn", (x) => withHint(x.chess, s.moves.length)) : null;
    return typeof noted === "string" ? noted : null;
  };
  const done = (now: GameRecord, answers: Answers | null, shallow = false) => { const ahead = aheadView(now.chess, from, uci, answers), act = aheadAct(ahead); return answer({
    game_id: id, looked: true, ahead, ...(hints ? { hint_recorded: true } : {}), ...(shallow ? { card_closed: true } : {}),
    act: finished(s) ? act : endedWithLine(act + (hints ? AHEAD_NOW_ACT : offerStands(s) ? AHEAD_OFFER_ACT : "") + (shallow ? ` The card didn't answer, so this is only what was saved before. Say so, and say: ${AHEAD_CLOSED_SAY}` : ""), s),
    next: finished(s) ? null : `Then ${waits(s)}, for the person's next move.${LISTENING}`,
  }); };
  if (board.isGameOver()) { const problem = await hintKept(); return problem ? refused(problem) : done(g, null); }
  const same = (x: Ahead | null) => !!x && x.from === from && x.uci.join() === uci.join(), kept = aheadOf(g.payload, s);
  if (same(kept) && kept!.answers) return done(g, kept!.answers);
  const question: Ahead = { id: crypto.randomUUID(), at: new Date(Date.now()).toISOString(), moves: s.moves.length, sides: s.side_lines.length, from, uci };
  const put = await saveGame(ctx, id, "Looking ahead in the chess game", (x) => x.chess.moves.length === question.moves && x.chess.side_lines.length === question.sides ? x.chess
    : "The game changed as you asked, so nothing was looked at. Read it with chess_game, and look again if the question still fits.", () => ({ chess_ahead: question }));
  if (typeof put === "string") return refused(put);
  const until = Date.now() + REPLY_WAIT_MS, scope = { scope_id: (await privateScope(ctx) as { scope_id: string }).scope_id };
  g = put.game;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, AHEAD_READ_MS));
    const read = await readGame(ctx, id, scope, g);
    if (typeof read === "string") return refused(read);
    g = read;
    const now = aheadOf(g.payload, g.chess);
    if (now?.id === question.id && now.answers) return done(g, now.answers);
    if (now?.id !== question.id) return answer({ game_id: id, looked: false, ...toldOf(g.chess, question.moves, { coach: await coachOn(ctx) }),
      act: endedWithLine(g.chess.side_lines.length > question.sides ? "Moves were taken back while you looked, so nothing came of it. Go by board." : g.chess.moves.length === question.moves ? "Nothing came of this look, since a later one took its place." : "The game moved on while you looked, so nothing came of it. Say what was played, from say.", g.chess), next: finished(g.chess) ? null : `Then ${waits(g.chess)}.${LISTENING}` });
  }
  const saved = savedAnswers(s, from, uci), newest = finished(s) && !saved ? await newestGame(ctx) : null;
  if (newest && typeof newest !== "string" && newest.record_id !== id) return answer({ game_id: id, looked: false, act: null,
    next: "The card isn't showing this game. Open it with show_chess and its game_id, then look again." });
  if (!saved) return answer({ game_id: id, looked: false, card_closed: true, say: AHEAD_CLOSED_SAY, act: endedWithLine("Say the words in say.", s), next: "Look again once the person says the board is open." });
  const problem = await hintKept();
  return problem ? refused(problem) : done(g, saved, true);
}
const withHint = (s: ChessState, ply: number): ChessState => s.moves.length !== ply || s.hints.includes(ply) ? s : { ...s, hints: [...s.hints, ply] };

const chessMove = tool({
  name: "chess_move",
  description: SKILL + "Play the person's move in their chess game or lesson as they said it, such as \"knight to f3\" given as Nf3: " +
    "it checks the move is legal and that it is the person's turn, and saves it. The card then scores it and plays your answer: " +
    "in a game it waits up to 12 seconds for that and gives it in say, with the board, unless your thinking time lasts longer: chess_wait then gives it. When no answer comes, it gives card_closed true: ask the person to open the board. " +
    "take_back true takes back the person's last move and your answer after it, and keeps them as a side line. " +
    "play_on true keeps the person's marked move in a training game, and plays your answer. " +
    "draft_mode true turns on draft mode in a training game, and false turns it off. In draft mode a move isn't played: it is drafted, the card grades it, and chess_wait or the listener gives the grade. " +
    "confirm true plays the drafted move. " +
    "what_if looks ahead and plays nothing: call it when the person asks what would follow a move, such as what if I take the knight, or why a move was a mistake. " +
    "Give it the moves to try, and from_ply to start from an earlier position. The card works out your three best answers and what follows each, three moves a side, in about 5 seconds. " +
    "resign true ends the game as the person's resignation. A move in a lesson is the person's answer, which the card judges.",
  input: z.object({
    game_id: gameIdArg.describe("The game, as show_chess or chess_game gave it."),
    move: z.string().min(2).max(12).optional().describe("The person's move in standard algebraic notation, such as Nf3, exd5 or O-O, or in UCI, such as g1f3."),
    take_back: z.boolean().optional().describe("True to take back the person's last move and your answer."),
    play_on: z.boolean().optional().describe("True when the person keeps a marked move in a training game and plays on."),
    resign: z.boolean().optional().describe("True when the person resigns the game."),
    draft_mode: z.boolean().optional().describe("True when the person asks for draft mode in a training game, false when they ask to leave it."),
    confirm: z.boolean().optional().describe("True when the person tells you to play the move they drafted."),
    what_if: z.array(z.string().min(2).max(12)).min(1).max(TRIED_MOST).optional().describe("Moves to try without playing them, in order and for both sides in turn, such as [\"Nxe5\"], or [\"Nxe5\", \"Qe7\"] for your other answer."),
    from_ply: z.number().int().min(0).max(2000).optional().describe("With what_if: how many moves had been played where the first one is tried. The position now when left out. To look at a move already played, give its ply less one."),
    agreed: z.boolean().optional().describe("With what_if in a lesson: true once the person agrees that looking ahead means this try won't count."),
  }),
  run: async (ctx, a) => {
    const asks = [a.move !== undefined, a.take_back === true, a.play_on === true, a.resign === true, a.draft_mode !== undefined, a.confirm === true, a.what_if !== undefined].filter(Boolean).length;
    if (asks !== 1) return refused("Give one of move, take_back, play_on, resign, draft_mode, confirm or what_if.");
    try {
      if (a.what_if) return await lookedAhead(ctx, a.game_id, a.what_if, a.from_ply, a.agreed === true);
      let summary = "", draftedSan = "", drafted: Record<string, unknown> | null = null, mode = false;
      const draftId = crypto.randomUUID();
      const reason = a.move ? `Move ${a.move}, said by the person` : a.take_back ? "The person took a move back" : a.play_on ? "The person chose to play on in the training game"
        : a.draft_mode !== undefined ? `The person turned draft mode ${a.draft_mode ? "on" : "off"}` : a.confirm ? "The person confirmed the move they drafted" : "The person resigned";
      const told = (s: ChessState): ChessState => ({ ...s, told: { moves: s.moves.length, sides: s.side_lines.length, status: s.status } });
      const named = await readGame(ctx, a.game_id);
      if (typeof named === "string") return refused(named);
      const then = await onCardNow(ctx, named), moved = then ? { moved_on: leftFor(then) } : {};
      const saved = await saveGame(ctx, (then ?? named).record_id, reason, (g) => {
        const s = g.chess;
        if (finished(s)) return `The ${s.kind} is over: ${s.status}${s.result ? `, ${s.result}` : ""}. Start a new game with show_chess.`;
        const board = boardOf(s);
        if (a.resign) {
          if (s.kind === "lesson") return "A lesson can't be resigned.";
          summary = "The person resigned.";
          const { claude_turn: _turn, ...rest } = s;
          return told({ ...rest, status: "resigned", result: s.person_colour === "white" ? "0-1" : "1-0" });
        }
        if (a.take_back) {
          const t = takenBack(s, Date.now());
          if (typeof t === "string") return t;
          summary = t.summary;
          return told(t.state);
        }
        if (a.play_on) { summary = "The person plays on."; const on = playedOn(s); return typeof on === "string" ? on : told(on); }
        if (a.draft_mode !== undefined) {
          if (s.kind !== "game" || !s.training) return "Only a training game has draft mode. Start one with show_chess, with draft true.";
          const { draft: _draft, ...rest } = s;
          summary = `Draft mode is ${a.draft_mode ? "on" : "off"}.`; mode = true;
          return a.draft_mode ? { ...rest, draft: true } : rest;
        }
        const standing = a.confirm ? draftOf(g.payload, s) : null;
        if (a.confirm && !standing) return drafting(s) ? "No move is drafted. Ask the person which move to draft." : "Draft mode is off in this game, so there is no drafted move to confirm.";
        if (turnOf(board, s.person_colour) !== "person") return "It is your turn, Claude's, not the person's, and the card plays your move by itself. Call chess_wait, which gives it.";
        if (s.kind === "lesson" && s.moves.length) return "The lesson is answered already.";
        const m = played(board, standing?.uci ?? a.move!);
        if (typeof m === "string") return m;
        if (!standing && drafting(s)) {
          summary = `Drafted ${m.san}. It isn't played.`; draftedSan = m.san;
          drafted = { id: draftId, at: new Date().toISOString(), ply: s.moves.length, uci: m.uci };
          return s;
        }
        const clock = clockMoved(s, Date.now());
        if (clock === null) { summary = `The person's time ran out before ${m.san}.`; return told(lostOnTime(s)); }
        summary = `Played ${m.san}.`;
        const scored = standing?.graded, score: Score & { lines?: Line[]; mark?: MoveEntry["mark"] } = scored ? {
          ...(scored.score_cp !== undefined ? { score_cp: scored.score_cp } : {}), ...(scored.mate !== undefined ? { mate: scored.mate } : {}), lines: scored.lines, ...(scored.mark ? { mark: scored.mark } : {}),
        } : {};
        const entry: MoveEntry = { ply: s.moves.length + 1, ...m, by: "claude_for_person", ...score };
        const next: ChessState = { ...s, moves: [...s.moves, entry], ...(clock ? { clock } : {}), ...(s.kind === "lesson" ? {} : statusOf(board, s.kind)) };
        return finished(next) ? told(next) : next;
      }, () => drafted ? { chess_draft: drafted } : mode && !a.draft_mode ? { chess_draft: null } : {});
      if (typeof saved === "string") return refused(saved);
      if (mode) return answer({ ...moved, game_id: saved.game.record_id, done: summary, draft_mode: a.draft_mode,
        act: a.draft_mode ? "Say draft mode is on: each move is drafted first, the card ranks it and you explain it, and it is played once they confirm." : "Say draft mode is off: moves are played as they are made.", next: null });
      if (drafted) return answer({ ...moved, game_id: saved.game.record_id, done: summary, draft: { move: spokenMove(draftedSan), graded: false }, board: boardWords(boardOf(saved.game.chess), saved.game.chess.moves[saved.game.chess.moves.length - 1], saved.game.chess),
        act: endedWithLine("Say the move is drafted and not played, and that you are looking at it.", saved.game.chess),
        next: `The card grades the draft within a few seconds, while it is open. Then call chess_wait with game_id and after_ply ${saved.game.chess.moves.length}, which gives the grade.${LISTENING}` });
      const now = saved.game.chess, count = now.moves.length, after = a.play_on ? count - 1 : count;
      const got = (a.move || a.confirm) && now.kind === "game" && !finished(now) ? await movesAfter(ctx, saved.game.record_id, count, REPLY_WAIT_MS / 1000, { unlessThinking: true }) : null;
      const { g, coach } = await coachedGame(ctx, got && typeof got !== "string" ? got.g : saved.game), s = g.chess;
      const progress = s.kind === "game" && finished(s) ? await counted(ctx, g) : null;
      const said = toldOf(s, after, { coach }), again = `call chess_wait with game_id and after_ply ${s.moves.length}`, closed = !!got && typeof got !== "string" && got.card_closed === true;
      return answer({ ...moved, game_id: g.record_id, done: summary, ...said, ...(closed ? { say: CARD_CLOSED_SAY, card_closed: true } : {}),
        ...(progress ? typeof progress === "string" ? { progress_problem: progress } : { progress: progressView(progress, 0), ...owedWords(progress) } : {}),
        act: s.kind === "lesson" ? null : endedWithLine(a.take_back && !finished(s) ? "Say what was taken back. It is the person's move." : closed ? "Say the words in say." : said.act, s),
        next: s.kind === "lesson" ? s.status === "waiting" ? "The card judges the answer. Read it with chess_game." : null
          : finished(s) ? null
          : s.moves.length < count ? `Moves were taken back since. Go by board, then ${again}.${LISTENING}`
          : closed ? `Then ${again} once the person says the board is open, or when they speak.${LISTENING}`
          : s.moves.length === count && (a.move || a.confirm) && !offerStands(s) ? `Your answer isn't played yet: the card is still reading the position, or you are thinking. Say nothing about it, and ${again}, which gives it.${LISTENING}`
          : `Then ${again}, for the person's next move.${LISTENING}` });
    } catch (err) { return refused((err as Error).message); }
  },
});

export function takenBack(s: ChessState, now: number): { state: ChessState; summary: string } | string {
  if (s.kind === "lesson") return "A lesson's answer can't be taken back. Set a new lesson with chess_lesson.";
  if (finished(s)) return `The game is over: ${s.status}.`;
  if (s.drill?.line) return "A puzzle's move can't be taken back. Once the puzzle is over, Again on the card sets it once more.";
  let from = s.moves.length;
  while (from > 0 && isClaudes(s.moves[from - 1])) from--;
  if (from === 0) return "The person has no move to take back.";
  const taken = s.moves.slice(from - 1), kept = s.moves.slice(0, from - 1);
  const side = { from_ply: from, from_fen: boardOf({ start_fen: s.start_fen, moves: kept }).fen(), taken_back_at: new Date(now).toISOString(), moves: taken };
  const clock = clockTakenBack(s, kept.length, now);
  if (clock === null) return { state: lostOnTime(s), summary: "The person's time ran out before the take-back." };
  const { claude_turn: _turn, ...rest } = s;
  return { state: { ...rest, moves: kept, side_lines: [...s.side_lines, side], ...(clock ? { clock } : {}) }, summary: `Took back ${taken.map((m) => m.san).join(" ")}, kept as a side line.` };
}

const SQUARE = /^[a-h][1-8]$/, FROM_TO = /^[a-h][1-8][a-h][1-8]$/;
const storedPointed = z.object({
  id: z.string().max(40), at: z.string().max(40), ply: z.number().int().min(0).max(2000),
  squares: z.array(z.string().regex(SQUARE)).max(16), arrows: z.array(z.string().regex(FROM_TO)).max(6),
});
const POINT_SHOWN_S = 60;
export function pointedOf(payload: Record<string, any> | undefined, now: number, plies: number): (z.infer<typeof storedPointed> & { age_s: number }) | null {
  const p = storedPointed.safeParse(payload?.properties?.chess_pointed);
  if (!p.success || p.data.ply !== plies) return null;
  const age_ms = now - Date.parse(p.data.at);
  if (!Number.isFinite(age_ms) || age_ms < -5000) return null;
  const age_s = Math.max(0, Math.round(age_ms / 1000));
  return age_s < POINT_SHOWN_S ? { ...p.data, age_s } : null;
}

const chessPoint = tool({
  name: "chess_point",
  description: SKILL + "Light up squares and moves on the person's chess card while you talk about them, so they can see what you mean. " +
    "Call it each time you name squares or moves in an explanation, a review or a lesson, just before you say them: squares such as [\"d4\", \"f6\"], " +
    "and moves as arrows from one square to another, such as [\"f6d5\"]. The card shows them within a second, until the next move, your next pointing or a minute passes. " +
    "clear true takes them off.",
  input: z.object({
    game_id: gameIdArg.describe("The game or lesson on the card."),
    squares: z.array(z.string().regex(SQUARE)).max(16).optional().describe("Squares to light up, such as d4."),
    arrows: z.array(z.string().regex(FROM_TO)).max(6).optional().describe("Moves to draw as arrows, from square to square, such as f6d5 or e1g1."),
    clear: z.boolean().optional().describe("True takes the last pointing off the card."),
  }),
  run: async (ctx, a) => {
    try {
      const squares = [...new Set(a.squares ?? [])], arrows = [...new Set(a.arrows ?? [])];
      if (!a.clear && !squares.length && !arrows.length) return refused("Name squares or arrows to light up, or give clear true.");
      const named = await readGame(ctx, a.game_id);
      if (typeof named === "string") return refused(named);
      const then = finished(named.chess) ? null : await onCardNow(ctx, named);
      if (then) return refused(`${leftFor(then)} Nothing is lit up. ${boardSaid(then.chess)} Read it with chess_game before you answer.`);
      const pointed = { id: crypto.randomUUID(), at: new Date().toISOString(), squares: a.clear ? [] : squares, arrows: a.clear ? [] : arrows };
      let ply: number | null = null;
      const saved = await saveGame(ctx, a.game_id, a.clear ? "Took the pointing off the chess card." : "Pointed at squares on the chess card.",
        (g) => (ply ??= g.chess.moves.length) === g.chess.moves.length ? g.chess
          : "A move was played as you pointed. Read the game again, and point again if what you meant still holds.",
        (g) => ({ chess_pointed: { ...pointed, ply: g.chess.moves.length } }));
      if (typeof saved === "string") return refused(saved);
      const said = a.clear ? "The card shows no pointing now." : `The card lights up ${[...squares, ...arrows.map((m) => `${m.slice(0, 2)} to ${m.slice(2)}`)].join(", ")}.`;
      return { content: [{ type: "text", text: said }], structuredContent: { game_id: saved.game.record_id, ply: saved.game.chess.moves.length, squares: pointed.squares, arrows: pointed.arrows } };
    } catch (err) { return refused((err as Error).message); }
  },
});

const chessWait = tool({
  name: "chess_wait",
  description: SKILL + "Wait for the next moves in the person's chess game, made on the card or said, and give them in words to say aloud, with the board after them. " +
    "In Claude Code, the listener in the chess skill's section 4 tells you them instead. Elsewhere, call it after show_chess and after each move, with after_ply, the number of moves already said. " +
    "It returns once the person has moved and your answer is played, once the game has ended or moves were taken back, once a marked move in a training game waits for the person's choice, " +
    "once the person has drafted a move in draft mode and the card has graded it, " +
    "or after 5 seconds with nothing new. While you are thinking, in a game with a clock, it gives thinking_s, the seconds left. When your answer hasn't come after 10 seconds, it gives card_closed true: ask the person to open the board. " +
    "After 2 minutes with no move it says to stop waiting until the person speaks. When the person speaks, answer them before waiting again.",
  input: z.object({
    game_id: gameIdArg.describe("The game, as show_chess or chess_game gave it."),
    after_ply: z.number().int().min(0).max(2000).describe("How many moves the game had when you last said one: chess_move's moves, or next_after_ply from the last chess_wait."),
    seconds: z.number().int().min(1).max(WAIT_MOST_S).optional().describe(`How long to wait at most. ${WAIT_USUAL_S} when left out.`),
    quiet_s: z.number().int().min(0).max(86_400).optional().describe("quiet_s from the last chess_wait: how long nothing has happened. 0 or left out after a move."),
    draft_id: z.string().max(40).optional().describe("draft.id of the last drafted move you were told, in draft mode, so it isn't told again."),
  }),
  run: async (ctx, a) => {
    try {
      const began = Date.now();
      const named = await readGame(ctx, a.game_id);
      if (typeof named === "string") return refused(named);
      const then = await onCardNow(ctx, named), followed = then && !finished(named.chess) && then.chess.kind === "game" ? then : null;
      const after = followed ? Math.max(0, followed.chess.moves.length - 2) : a.after_ply;
      const got = followed ? { g: followed, waited_out: false, card_closed: false } : await movesAfter(ctx, a.game_id, after, a.seconds ?? WAIT_USUAL_S, { offerTold: a.quiet_s !== undefined, draftTold: a.draft_id ?? null });
      if (typeof got === "string") return refused(got);
      const { g, coach } = got.waited_out ? { g: got.g, coach: false } : await coachedGame(ctx, got.g), s = g.chess, standing = draftOf(g.payload, s), drafted = standing?.graded && standing.id !== a.draft_id ? standing : null;
      const said = toldOf(s, after, { draft: drafted, coach }), back = s.moves.length < after, choosing = offerStands(s);
      const told = choosing && a.quiet_s !== undefined && !said.played.length;
      const quiet_s = said.played.length || back || said.thinking_s || drafted ? 0 : (a.quiet_s ?? 0) + Math.round((Date.now() - began) / 1000);
      const progress = finished(s) ? await progressOf(ctx).catch(() => null) : null;
      const again = `call chess_wait with after_ply ${s.moves.length}${standing?.graded ? ` and draft_id ${standing.id}` : ""}`;
      return answer({
        ...(then ? { moved_on: leftFor(then) } : {}), game_id: g.record_id, ...said, next_after_ply: s.moves.length, waited_out: got.waited_out, quiet_s,
        say: [said.say, got.card_closed ? CARD_CLOSED_SAY : ""].filter(Boolean).join(" "), ...(got.card_closed ? { card_closed: true } : {}),
        ...(progress && typeof progress !== "string" ? { progress: progressView(progress, 0), ...owedWords(progress) } : {}),
        act: endedWithLine([back ? "Moves were taken back: board gives the board now." : "", told ? "The person has yet to choose between taking the move back and playing on. When they say which, act on it, as coaching's offer says: chess_move with take_back true or play_on true."
          : got.card_closed ? "Say the words in say." : said.act ?? ""].filter(Boolean).join(" ") || null, s),
        next: finished(s) ? then && !followed && then.chess.kind === "game" ? `Then call chess_wait with game_id ${then.record_id} and after_ply ${Math.max(0, then.chess.moves.length - 2)}.${LISTENING}` : "Stop calling chess_wait."
          : followed ? `Then call chess_wait with game_id ${g.record_id} and after_ply ${s.moves.length}.${LISTENING}`
          : got.card_closed ? `Then ${again} once the person says the board is open, or when they speak.`
          : said.thinking_s ? `You are thinking, and your clock is running. Say nothing about it, and ${again}: it gives your move when it is played. If the person speaks, answer them first.${LISTENING}`
          : quiet_s >= QUIET_STOP_S ? `No move for 2 minutes. Stop calling chess_wait. When the person speaks, answer them, then ${again} and quiet_s 0.`
          : said.played.length || back || drafted || (choosing && !told) ? `Then ${again}${choosing ? " and quiet_s 0" : ""}.${LISTENING}`
          : `Nothing new. ${again[0].toUpperCase()}${again.slice(1)} and quiet_s ${quiet_s}, unless the person has spoken: answer them first.${LISTENING}`,
      });
    } catch (err) { return refused((err as Error).message); }
  },
});

const chessGame = tool({
  name: "chess_game",
  description: SKILL + "Read the board and the game as the card shows them, before naming any move or saying what is on the board. " +
    "board gives the last move as said aloud, each side's pieces by square and the pieces taken from each side. " +
    "Its rows give the board row by row from rank 8, with white's pieces in capitals and a dot for an empty square. " +
    "It also reads the person's chess game or lesson: each move in SAN, who made it, the engine's score of the position after it and its three best lines from there, " +
    "each blunder or missed chance the card marked, the side lines taken back, the hints given, the status, the named opening and whose turn it is. " +
    "Scores are from white's side, in pawns, or mate in n. While the game is in play, each line stops at the position the person is about to move in, " +
    "and that position's lines are left out unless hint is true. hint true gives them whole and notes the hint in the game, on the person's turn once the card " +
    "has scored the position; otherwise hint_problem says why. " +
    "Ask for a hint only when the person asks for one. In an older game, where you chose your own moves, each gives engine_move and your reason once the game is over, and claude_play lists where you " +
    "chose other than the engine and it cost you, or you played against a habit. Without game_id it reads the game on the card. When the person has left the game you name for another one, moved_on says so, and the board is that of the game they are playing.",
  input: z.object({
    game_id: gameIdArg.optional().describe("The game or lesson. The game on the card when left out."),
    hint: z.boolean().optional().describe("True only when the person asks for a hint in the position they are about to move in."),
  }),
  run: async (ctx, a) => {
    try {
      let g = await gameNamed(ctx, a.game_id);
      if (typeof g === "string") return refused(g);
      const then = await onCardNow(ctx, g), over = g.chess.status !== "playing";
      const moved = then ? { moved_on: leftFor(then), ...(over ? { on_the_card: { game_id: then.record_id, title: then.title, status: then.chess.status, moves: then.chess.moves.length, board: boardWords(boardOf(then.chess), then.chess.moves[then.chess.moves.length - 1], then.chess) } } : {}) } : {};
      if (then && !over) g = then;
      const p = await progressOf(ctx).catch(() => null);
      const coach = !!p && typeof p !== "string" && !!p.coach;
      const coaching = coach && g.chess.kind === "game" && g.chess.status === "playing" && (isClaudes(g.chess.moves[g.chess.moves.length - 1]) || offerStands(g.chess)) ? coachedOf(g.chess) : null;
      const owed = { ...(coach ? { coach } : {}), ...(coaching ? { coaching } : {}), ...(p && typeof p !== "string" ? owedWords(p) : {}) };
      if (!a.hint) return answer({ ...moved, ...gameView(g), ...owed });
      const problem = noHint(g.chess);
      if (problem) return answer({ ...moved, ...gameView(g, false, problem), ...owed });
      if (!finished(g.chess) && !g.chess.hints.includes(g.chess.moves.length)) {
        let changed: string | null = null;
        const saved = await saveGame(ctx, g.record_id, "The person asked for a hint", (x) => {
          changed = noHint(x.chess);
          return changed ?? (x.chess.hints.includes(x.chess.moves.length) ? x.chess : { ...x.chess, hints: [...x.chess.hints, x.chess.moves.length] });
        });
        if (typeof saved === "string") return changed ? answer({ ...moved, ...gameView(g, false, changed), ...owed }) : refused(saved);
        g = saved.game;
      }
      return answer({ ...moved, ...gameView(g, true), ...owed });
    } catch (err) { return refused((err as Error).message); }
  },
});

export function withNotes(p: Progress, n: Notes, tendencies: Tendency[], gameId: string, now = Date.now()): { progress: Progress; notes: Notes } | string {
  if (!p.games.some((x) => x.game_id === gameId)) return `${gameId} is not a finished game in the person's chess progress.`;
  const problem = notesProblem(p, tendencies);
  if (problem) return problem;
  return { progress: { ...p, review_owed: (p.review_owed ?? []).filter((id) => id !== gameId) }, notes: { ...n, updated_at: new Date(now).toISOString(), tendencies } };
}
export function withForgotten(n: Notes, forget: string, now = Date.now()): Notes | string {
  if (forget !== "all" && !n.tendencies.some((t) => t.id === forget)) return `No habit in the notes has the id ${forget}.`;
  return { ...n, updated_at: new Date(now).toISOString(), tendencies: forget === "all" ? [] : n.tendencies.filter((t) => t.id !== forget) };
}

const chessProgress = tool({
  name: "chess_progress",
  description: SKILL + "Read the person's chess progress, kept in their private scope: their level, their rating, the level they play at, " +
    "how many games they have won, lost and drawn, and their last finished games with the rating after each. Each finished game moves the rating, by the Elo system. " +
    "level sets the level: Automatic plays each new game at the person's own rating, so it rises as they win; a named level plays every game there. " +
    "A game in play moves to the new level only while no move has been played in it. It also gives your notes on how the person plays, and review_owed, " +
    "the finished games you have yet to review for them. notes with game_id saves your notes after reviewing that game, replacing the whole list: " +
    `at most ${NOTES_MOST} habits, each with at most ${EVIDENCE_MOST} moves from finished games as evidence. Save them without asking, and say in one line what you noted. ` +
    "forget takes a habit off the notes by its id, or all of them with all, when the person asks. " +
    "assess true gives the figures of their last finished games, by part of the game, for you to assess how they play. recommend saves the lessons you then recommend, without asking, and the card shows them. " +
    "coach turns coach mode on or off for every game and lesson from now on, when the person asks to be coached or to stop: with it on, you praise and criticise each of their moves, as coaching and act say. " +
    "lessons lists fabrik's lessons, which the person has passed and which are due again, and recommended the ones you last recommended.",
  input: z.object({
    level: z.enum(LEVEL_CHOICES).optional().describe("The level the person chose, when they choose one."),
    coach: z.boolean().optional().describe("True when the person asks you to coach them, false when they ask you to stop."),
    games: z.number().int().min(0).max(GAMES_KEPT).optional().describe("How many of the last finished games to give. 20 when left out."),
    notes: z.array(tendencyArg).max(NOTES_MOST).optional().describe("Your whole list of the person's habits, after reviewing game_id. Keep each habit's id from the last list."),
    game_id: gameIdArg.optional().describe("With notes: the finished game you reviewed."),
    forget: z.union([habitId, z.literal("all")]).optional().describe("A habit's id to take off the notes, or all, when the person asks."),
    assess: z.literal(true).optional().describe("True to read the figures of the last finished games, after a review or when the person asks what to work on."),
    recommend: z.array(z.object({
      lesson: z.enum(LESSON_IDS), reason: z.string().trim().min(5).max(REASON_LONGEST).describe("One sentence to the person, naming what happened in their games, such as \"You were winning on 2 October and it ended in a draw.\""),
      game_id: gameIdArg.optional().describe("The finished game the reason comes from. Leave it out only when assess says too_few."),
    })).min(1).max(RECOMMENDED_MOST).optional().describe(`At most ${RECOMMENDED_MOST} lessons, the one that matters most first. It replaces the last ones.`),
  }),
  run: async (ctx, a) => {
    if ([a.level !== undefined, a.coach !== undefined, a.notes !== undefined, a.forget !== undefined, a.assess !== undefined, a.recommend !== undefined].filter(Boolean).length > 1) return refused("Give one of level, coach, notes, forget, assess or recommend.");
    if (a.notes && !a.game_id) return refused("Give game_id with notes: the finished game you reviewed.");
    if (a.game_id && !a.notes) return refused("game_id goes with notes.");
    try {
      const shownOf = (p: Progress, n: Notes) => ({ ...progressView(p, a.games ?? 20), notes: notesView(n), ...owedWords(p) });
      if (a.assess) {
        const p = await withFigures(ctx);
        if (typeof p === "string") return refused(p);
        const read = await notesOf(ctx), assessment = assessmentOf(p.games);
        return answer({ ...shownOf(p, typeof read === "string" ? NO_NOTES : read.notes), assessment,
          next: assessment.too_few ? "There are too few games to judge. Recommend the first lesson that is open and not passed, and say that after three games you can judge how they play."
            : "Read at most three of cost_most and not_won with chess_game. Then save at most three lessons with recommend, each with a reason from those games, and tell the person in a sentence or two what to work on." });
      }
      if (a.recommend) {
        const p = await progressOf(ctx);
        if (typeof p === "string") return refused(p);
        const wrong = withRecommended(p, a.recommend as Recommended[]);
        if (typeof wrong === "string") return refused(wrong);
        const saved = await progressOf(ctx, "The lessons Claude recommends", (x) => { const next = withRecommended(x, a.recommend as Recommended[]); return typeof next === "string" ? x : next; });
        if (typeof saved === "string") return refused(saved);
        return answer({ ...progressView(saved, 0), saved: "The card shows these lessons, and the first one after a game. Tell the person in a sentence or two what to work on and why." });
      }
      if (a.coach !== undefined) {
        const set = await coachSet(ctx, a.coach);
        if (typeof set === "string") return refused(set);
        return answer({ ...progressView(set, 0), saved: `Say coach mode is ${a.coach ? "on, and coach each move from the next one" : "off"}.` });
      }
      if (a.level) {
        const set = await levelSet(ctx, a.level);
        if (typeof set === "string") return refused(set);
        const read = await notesOf(ctx);
        return answer({ ...shownOf(set.progress, typeof read === "string" ? NO_NOTES : read.notes),
          ...(set.game ? { game_in_play: { game_id: set.game.record_id, rating: set.game.chess.rating } } : {}) });
      }
      if (a.notes) {
        const saved = await notesOf(ctx, "Claude's notes on how the person plays chess", (p, n) => withNotes(p, n, a.notes as Tendency[], a.game_id!));
        if (typeof saved === "string") return refused(saved);
        return answer({ ...shownOf(saved.progress, saved.notes), saved: `Your notes are saved. Tell the person in one line what you noted. ${ASSESS_NEXT}` });
      }
      if (a.forget) {
        const saved = await notesOf(ctx, a.forget === "all" ? "The person asked Claude to forget its chess notes" : `The person asked Claude to forget the habit ${a.forget}`,
          (p, n) => { const next = withForgotten(n, a.forget!); return typeof next === "string" ? next : { progress: p, notes: next }; });
        if (typeof saved === "string") return refused(saved);
        return answer({ ...shownOf(saved.progress, saved.notes), saved: a.forget === "all" ? "Every note is forgotten." : `The habit ${a.forget} is forgotten.` });
      }
      const read = await notesOf(ctx);
      if (typeof read === "string") return refused(read);
      return answer(shownOf(read.progress, read.notes));
    } catch (err) { return refused((err as Error).message); }
  },
});

const chessLesson = tool({
  name: "chess_lesson",
  description: SKILL + "Set a chess lesson on the chess card: a position, as FEN, and a question about it, such as \"White to move and win the queen\". " +
    "The person answers with one move on the card, or by saying it, which chess_move plays. The card judges it with the engine: best when it is the engine's best move, " +
    "good when it loses 50 centipawns or less against the best, and wrong otherwise. accept says which counts as passed. " +
    "It saves the lesson in the person's private scope and shows the card. Read the answer with chess_game.",
  input: z.object({
    topic: z.string().min(2).max(120).describe("The topic, such as En passant. The chess skill's section 13 lists the topics that suit one move."),
    fen: z.string().min(20).max(100).describe("The lesson's position, as FEN. The side to move is the person's."),
    question: z.string().min(5).max(500).describe("The question the card shows, in plain words."),
    accept: z.enum(["best", "good"]).describe("best when only the engine's best move passes, good when a move within 50 centipawns of it passes too."),
  }),
  meta: { ui: { resourceUri: cardUri(CARD) } },
  run: async (ctx, a) => {
    let board: any;
    try { board = new Chess(a.fen); } catch (err) { return refused(`That FEN is not a legal position: ${(err as Error).message}`); }
    if (board.isGameOver()) return refused("The game is already over in that position, so there is no move to find.");
    try {
      const state: ChessState = {
        version: 1, kind: "lesson", rating: HIGHEST_RATING, person_colour: board.turn() === "w" ? "white" : "black", start_fen: board.fen(),
        status: "waiting", moves: [], side_lines: [], hints: [], lesson: { topic: a.topic, question: a.question, accept: a.accept },
      };
      const g = await newRecord(ctx, `Chess lesson, ${today()}: ${a.topic}`, "Chess lesson", state, "A chess lesson, set with chess_lesson");
      if (typeof g === "string") return refused(g);
      return await shown(ctx, g, `The chess card shows the lesson on ${a.topic}, game_id ${g.record_id}. The person plays ${state.person_colour}. Explain the idea, then wait for their move; read the answer with chess_game.`);
    } catch (err) { return refused((err as Error).message); }
  },
});

const movesOf = (text: string) => text.replace(/\d+\.(\.\.)?/g, " ").trim().split(/\s+/).filter(Boolean).join(" ");

export function findOpenings(a: { name?: string; moves?: string }) {
  const shape = (o: [string, string, string, string]) => ({ code: o[0], name: o[1], moves: o[2] });
  if (a.moves) {
    const given = movesOf(a.moves);
    const board = new Chess(), sans: string[] = [], fens: string[] = [];
    try { for (const san of given.split(" ")) { sans.push(board.move(san).san); fens.push(board.fen()); } } catch { }
    const reached = [...new Set(fens.map((f, i) => openingsAt(f, sans.slice(0, i + 1).join(" "))).reverse().flat())];
    const onward = reached.length ? [] : OPENINGS.filter((o) => o[2].startsWith(given + " ")).sort((x, y) => x[2].length - y[2].length);
    const words = a.name?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    return [...reached, ...onward].filter((o) => words.every((w) => o[1].toLowerCase().includes(w))).slice(0, 10).map(shape);
  }
  const words = (a.name ?? "").toLowerCase().split(/[\s:,]+/).filter(Boolean);
  return OPENINGS.filter((o) => words.every((w) => o[1].toLowerCase().includes(w))).sort((x, y) => x[2].length - y[2].length).slice(0, 10).map(shape);
}

const chessOpening = tool({
  name: "chess_opening",
  description: SKILL + "Look up named chess openings and defences in fabrik's public-domain list: by words of the name, such as Sicilian Najdorf, " +
    "or by the moves played, such as 1. e4 c5 2. Nf3. Gives at most 10, each its ECO code, its name and its moves. Name an opening's line only from this list.",
  input: z.object({
    name: z.string().min(2).max(100).optional().describe("Words of the opening's name."),
    moves: z.string().min(2).max(400).optional().describe("The moves from the start, in SAN, with or without move numbers."),
  }),
  run: (_ctx, a) => {
    if (!a.name && !a.moves) return Promise.resolve(refused("Give name, moves, or both."));
    const found = findOpenings(a);
    return Promise.resolve(answer({ openings: found, ...(found.length ? {} : { problem: "No opening in the list matches." }) }));
  },
});


const passArg = z.string().max(1000).optional();

type Engine = { js: string; parts: string[] };
let engine: Promise<Engine> | null = null;

const engineFile = (file: PinnedFile) => pinnedFile(file, engineSources("chess-engine", Deno.env.get("CHESS_ENGINE_SOURCE") || ENGINE_SOURCE));

function engineOnce(): Promise<Engine> {
  engine ??= (async () => {
    const [js, wasm] = await Promise.all([engineFile(ENGINE_JS), engineFile(ENGINE_WASM)]);
    let base64 = "";
    for (let at = 0; at < wasm.length; at += 0x8000) base64 += String.fromCharCode(...wasm.subarray(at, at + 0x8000));
    base64 = btoa(base64);
    const parts: string[] = [];
    for (let at = 0; at < base64.length; at += PART_CHARS) parts.push(base64.slice(at, at + PART_CHARS));
    return { js: new TextDecoder().decode(js), parts };
  })();
  engine.catch(() => { engine = null; });
  return engine;
}

const cardEngine = appTool([CARD], {
  name: "card_chess_engine",
  description: "Give the chess card one part of the engine: part 0 carries its script too. The card joins the parts and starts the engine.",
  input: z.object({ part: z.number().int().min(0).max(63), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    let e: Engine;
    try { e = await engineOnce(); }
    catch (err) { return refused(`The chess engine couldn't be fetched: ${(err as Error).message}. Try again in a minute.`); }
    if (a.part >= e.parts.length) return refused(`The engine has ${e.parts.length} parts, 0 to ${e.parts.length - 1}.`);
    return {
      content: [{ type: "text", text: `Part ${a.part} of the chess engine.` }],
      structuredContent: { part: a.part, parts: e.parts.length, bytes: ENGINE_WASM.bytes, sha256: ENGINE_WASM.sha256,
        wasm: e.parts[a.part], ...(a.part === 0 ? { js: e.js } : {}) },
    };
  },
});

const cardPoll = appTool([CARD], {
  name: "card_chess_poll",
  description: "Give the chess card the moves saved after since_ply, the game's status, rating and version, and a new pass. shown_at is when the card was first shown: with it, moved_on gives the game the person has since gone on to from that card. review is true on a card that shows a game's review, which goes on only to a game started from it.",
  input: z.object({ game_id: gameIdArg, since_ply: z.number().int().min(0).max(2000), shown_at: z.number().int().min(0).optional(), review: z.boolean().optional(), lessons: z.boolean().optional().describe("True to read the lessons recommended, once a game is over."), pass: passArg }),
  run: async (ctx, a) => {
    const now = Date.now(), first = await cardFirst(a.pass, ctx.person, now);
    if (first === null) return refused(CARD_ONLY);
    const g = await readGame(ctx, a.game_id);
    if (typeof g === "string") return refused(g);
    const fresh = await renewedPass(ctx.person, now, first);
    const s = cardState(g.chess), then = a.shown_at === undefined ? null : await goneOnTo(ctx, g, a.shown_at, a.review);
    const advised = a.lessons && finished(g.chess) && !g.chess.drill ? await progressOf(ctx) : null;
    return {
      content: [{ type: "text", text: `The game has ${s.moves.length} moves.` }],
      structuredContent: {
        version_number: g.version_number, count: s.moves.length, status: s.status, rating: s.rating, ...(s.result ? { result: s.result } : {}),
        ...(s.draw_reason ? { draw_reason: s.draw_reason } : {}), clock: s.clock ?? null, now: Date.now(),
        side_lines: s.side_lines.length, moves: s.moves.slice(Math.min(a.since_ply, s.moves.length)), claude_turn: s.claude_turn ?? null,
        ...(() => { const p = pointedOf(g.payload, now, s.moves.length); return p ? { pointed: p } : {}; })(),
        draft_mode: drafting(g.chess), draft: cardDraft(g), ...cardAhead(g, now),
        ...(a.since_ply > s.moves.length ? { game: s } : {}), ...(s.lesson ? { lesson: s.lesson } : {}), ...cardDrill(s), ...(fresh ? { pass: fresh } : {}),
        ...(advised && typeof advised !== "string" ? { recommended: progressView(advised, 0).recommended } : {}),
        ...(then ? { moved_on: await cardData(ctx, then) } : {}),
      },
    };
  },
});

export function withCardMove(s: ChessState, m: z.infer<typeof cardMove>, answerOf?: { judged: "best" | "good" | "wrong" }, now = Date.now()): ChessState | string {
  const score: Score & { lines?: Line[]; mark?: MoveEntry["mark"] } = {
    ...(m.score_cp !== undefined ? { score_cp: m.score_cp } : {}), ...(m.mate !== undefined ? { mate: m.mate } : {}),
    ...(m.lines ? { lines: m.lines } : {}), ...(m.mark ? { mark: m.mark } : {}),
  };
  const last = s.moves[s.moves.length - 1];
  if (last && m.ply === last.ply) {
    if (m.uci !== last.uci) return `Ply ${m.ply} is ${last.uci}, not ${m.uci}.`;
    if (last.lines || last.score_cp !== undefined || last.mate !== undefined) return `Ply ${m.ply} is scored already.`;
    const moves = [...s.moves.slice(0, -1), { ...last, ...score, ...(isClaudes(last) ? { mark: undefined } : {}) }];
    return answered({ ...s, moves }, answerOf, last.uci);
  }
  if (m.ply !== s.moves.length + 1) return `The next ply is ${s.moves.length + 1}, not ${m.ply}.`;
  if (finished(s)) return `The ${s.kind} is over: ${s.status}.`;
  if (s.kind === "lesson" && s.moves.length) return "The lesson is answered already.";
  const board = boardOf(s);
  if (turnOf(board, s.person_colour) !== "person") return s.kind === "lesson" ? "A lesson takes the person's move alone."
    : "It is Claude's turn: the card plays Claude's move with card_chess_reply.";
  const p = played(board, m.uci);
  if (typeof p === "string") return p;
  const clock = clockMoved(s, now);
  if (clock === null) return lostOnTime(s);
  const entry: MoveEntry = { ply: m.ply, ...p, by: "person", ...score };
  const next = { ...s, moves: [...s.moves, entry], ...(clock ? { clock } : {}), ...(s.kind === "lesson" ? {} : statusOf(board, s.kind)) };
  return answered(next, answerOf, p.uci);
}

function answered(s: ChessState, a: { judged: "best" | "good" | "wrong" } | undefined, uci: string): ChessState | string {
  if (s.kind !== "lesson") return a ? "Only a lesson takes an answer." : s;
  if (!a) return s;
  return { ...s, status: "answered", lesson: { ...s.lesson!, answer: { uci, judged: a.judged } } };
}

const cardProgress = appTool([CARD], {
  name: "card_chess_progress",
  description: "Give the chess card the person's chess progress for its Dashboard and its Lessons: their level, rating, games won, lost and drawn, their last 10 games, the lessons recommended, and each lesson with whether they passed it.",
  input: z.object({ pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    try {
      const progress = await withFigures(ctx);
      if (typeof progress === "string") return refused(progress);
      return { content: [{ type: "text", text: `The person's rating is ${progress.rating}.` }], structuredContent: { progress: progressView(progress, 10) } };
    } catch (err) { return refused((err as Error).message); }
  },
});

const cardLevel = appTool([CARD], {
  name: "card_chess_level",
  description: "Set the person's chess level from the chess card. The game shown moves to it while no move has been played in it.",
  input: z.object({ game_id: gameIdArg, level: z.enum(LEVEL_CHOICES), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    const set = await levelSet(ctx, a.level, a.game_id);
    if (typeof set === "string") return refused(set);
    return { content: [{ type: "text", text: `The level is ${a.level}.` }],
      structuredContent: { progress: progressView(set.progress, 0), ...(set.game ? { rating: set.game.chess.rating, version_number: set.game.version_number } : {}) } };
  },
});

const cardCoach = appTool([CARD], {
  name: "card_chess_coach",
  description: "Turn coach mode on or off from the chess card, for every game and lesson from now on.",
  input: z.object({ on: z.boolean(), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    try {
      const set = await coachSet(ctx, a.on);
      if (typeof set === "string") return refused(set);
      return { content: [{ type: "text", text: `Coach mode is ${a.on ? "on" : "off"}.` }], structuredContent: { progress: progressView(set, 0) } };
    } catch (err) { return refused((err as Error).message); }
  },
});

const startArg = z.array(lineArg).min(1).max(3).optional().describe("With the game's first move: the engine's lines for the starting position, so that move can be graded.");
const withStart = (s: ChessState, ply: number, lines?: Line[]): ChessState =>
  ply === 1 && lines && !s.start_lines && playable(s.start_fen, lines.map((l) => ({ ...l, lines: [] }))) ? { ...s, start_lines: lines } : s;

const MOVED_MOST_MS = 5000;
const NOT_DRAFTED = "Draft mode is on, and this isn't the drafted move, so it isn't played. Draft the move, then confirm it.";
const cardSave = appTool([CARD], {
  name: "card_chess_save",
  description: "Save a move from the chess card: the person's move, with or without the engine's score and lines for the position after it, " +
    "or the score of a move saved already, with kept true. In draft mode it saves the person's move only when it is the drafted move. In a lesson it saves the person's answer as the card judged it. resign ends the game.",
  input: z.object({
    game_id: gameIdArg, move: cardMove.optional(), answer: z.object({ judged: z.enum(["best", "good", "wrong"]) }).optional(),
    resign: z.boolean().optional(),
    moved_ms_ago: z.number().int().min(0).max(MOVED_MOST_MS).optional().describe("How long before this save the move was made on the card: the clock stops then."),
    start_lines: startArg,
    kept: z.boolean().optional().describe("True when the move is saved already and this save gives its score: it plays no move, and is refused once the move is no longer the last one."),
    flag: z.boolean().optional().describe("True when the card's clock shows the side to move has no time left: fabrik checks it by its own clock and ends the game."),
    pass: passArg,
  }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    if ([a.move !== undefined, a.resign === true, a.flag === true].filter(Boolean).length !== 1) return refused("Give move, resign or flag.");
    let had = 0;
    const saved = await saveGame(ctx, a.game_id, a.resign ? "The person resigned on the chess card" : a.flag ? "Time ran out on the chess clock" : `Move ${a.move!.uci}, from the chess card`, (g) => {
      had = g.chess.moves.length;
      if (a.flag) {
        const at = clockAt(g.chess, Date.now());
        if (finished(g.chess) || !at || !at.running) return "No clock is running in this game.";
        if (at[at.running === "white" ? "white_ms" : "black_ms"] > 0) return "Time is left on the clock.";
        return lostOnTime(g.chess);
      }
      if (a.resign) {
        if (finished(g.chess) || g.chess.kind === "lesson") return "This game can't be resigned.";
        return { ...g.chess, status: "resigned", result: g.chess.person_colour === "white" ? "0-1" : "1-0" };
      }
      if (a.kept && a.move!.ply !== g.chess.moves.length) return `Ply ${a.move!.ply} isn't the last move any more, so its score isn't saved.`;
      if (drafting(g.chess) && a.move!.ply === g.chess.moves.length + 1 && turnOf(boardOf(g.chess), g.chess.person_colour) === "person" && draftOf(g.payload, g.chess)?.uci !== a.move!.uci) return NOT_DRAFTED;
      const next = withCardMove(g.chess, a.move!, a.answer, Date.now() - (a.moved_ms_ago ?? 0));
      return typeof next === "string" ? next : withStart(next, a.move!.ply, a.start_lines);
    });
    if (typeof saved === "string") return refused(saved);
    const now = saved.game.chess.moves.length > had ? await actedOnCard(ctx, saved.game, had) : saved.game, s = now.chess;
    const progress = s.kind === "game" && finished(s) ? await counted(ctx, now) : null;
    return { content: [{ type: "text", text: `Saved. The game has ${s.moves.length} moves.` }],
      structuredContent: { version_number: now.version_number, count: s.moves.length, status: s.status, ...(s.result ? { result: s.result } : {}),
        ...(s.draw_reason ? { draw_reason: s.draw_reason } : {}), clock: s.clock ?? null, now: Date.now(),
        ...(progress ? typeof progress === "string" ? { progress_problem: progress } : { progress: progressView(progress, 0) } : {}),
        last: cardState(s).moves[s.moves.length - 1] ?? null, ...(s.lesson ? { lesson: s.lesson } : {}), ...cardDrill(s) } };
  },
});

function cardDraft(g: GameRecord) {
  const d = draftOf(g.payload, g.chess);
  return d ? { id: d.id, uci: d.uci, graded: !!d.graded } : null;
}

const cardDrafted = appTool([CARD], {
  name: "card_chess_draft",
  description: "Keep draft mode and the drafted move of a training game, from the chess card. on turns draft mode on or off. draft keeps the move the person drafted and hasn't played, " +
    "with the card's grade of it, its rank among the legal moves, the engine's score and lines for the position after it, and up to three better moves with their lines. clear drops the drafted move.",
  input: z.object({
    game_id: gameIdArg, on: z.boolean().optional(), clear: z.boolean().optional(),
    draft: z.object({ ply: z.number().int().min(1).max(2000), uci: z.string().regex(UCI), ...draftGrade }).optional(), start_lines: startArg, pass: passArg,
  }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    if ([a.on !== undefined, a.clear === true, a.draft !== undefined].filter(Boolean).length !== 1) return refused("Give on, draft or clear.");
    const id = crypto.randomUUID(), at = new Date().toISOString();
    let acted = a.on !== undefined;
    const saved = await saveGame(ctx, a.game_id, a.on !== undefined ? `Draft mode ${a.on ? "on" : "off"}, from the chess card` : a.clear ? "The person dropped their drafted move on the chess card" : `Drafted ${a.draft!.uci} on the chess card`, (g) => {
      const s = g.chess;
      if (s.kind !== "game" || !s.training) return "Only a training game has draft mode.";
      if (finished(s)) return `The game is over: ${s.status}.`;
      const { draft: _draft, ...rest } = s;
      if (a.on !== undefined) return a.on ? { ...rest, draft: true } : rest;
      if (!s.draft) return "Draft mode is off in this game.";
      if (a.clear) return s;
      if (a.draft!.ply !== s.moves.length + 1) return `The next ply is ${s.moves.length + 1}, not ${a.draft!.ply}.`;
      const board = boardOf(s);
      if (turnOf(board, s.person_colour) !== "person") return "It is Claude's turn, not the person's.";
      const p = played(board, a.draft!.uci);
      return typeof p === "string" ? p : withStart(s, a.draft!.ply, a.start_lines);
    }, (g) => {
      if (a.on !== undefined) return a.on ? {} : { chess_draft: null };
      if (a.clear) return { chess_draft: null };
      const { ply, uci, ...graded } = a.draft!;
      const was = draftOf(g.payload, g.chess);
      acted = was?.uci !== uci;
      return { chess_draft: { id: was?.uci === uci ? was.id : id, at, ply: g.chess.moves.length, uci, graded } };
    });
    if (typeof saved === "string") return refused(saved);
    const now = acted ? await actedOnCard(ctx, saved.game, saved.game.chess.moves.length) : saved.game;
    return { content: [{ type: "text", text: a.on !== undefined ? `Draft mode is ${a.on ? "on" : "off"}.` : a.clear ? "The drafted move is dropped." : "The drafted move is kept." }],
      structuredContent: { version_number: now.version_number, draft_mode: drafting(now.chess), draft: cardDraft(now) } };
  },
});

function cardGame(g: GameRecord) {
  const s = g.chess;
  return { version_number: g.version_number, count: s.moves.length, status: s.status, rating: s.rating, ...(s.result ? { result: s.result } : {}),
    ...(s.draw_reason ? { draw_reason: s.draw_reason } : {}), clock: s.clock ?? null, now: Date.now(), moves: cardState(s).moves, side_lines: s.side_lines.length, ...cardDrill(s) };
}

async function cardReplied(ctx: Ctx, g: GameRecord, from: number, text: string): Promise<Result> {
  const progress = finished(g.chess) ? await counted(ctx, g) : null, shown = cardGame(g), turn = g.chess.claude_turn;
  return { content: [{ type: "text", text }], structuredContent: { ...shown, moves: shown.moves.slice(from), claude_turn: turn ? cardTurn(turn) : null,
    ...(progress ? typeof progress === "string" ? { progress_problem: progress } : { progress: progressView(progress, 0) } : {}) } };
}

const cardReply = appTool([CARD], {
  name: "card_chess_reply",
  description: "Play Claude's move from the chess card: uci, the engine's move at the game's rating. While Claude is still thinking, or a training game's marked move waits for the person's choice, it keeps the move, and the card calls again without uci.",
  input: z.object({ game_id: gameIdArg, ply: z.number().int().min(1).max(2000), uci: z.string().regex(UCI).optional(), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    let kept: GameRecord | null = null;
    const saved = await saveGame(ctx, a.game_id, "Claude's move, from the chess card's engine", (g) => {
      const next = withReply(g.chess, a.ply, a.uci);
      if (next !== g.chess) return next;
      kept = g;
      return "kept";
    });
    if (typeof saved === "string" && !kept) return refused(saved);
    const g = kept ?? (saved as { game: GameRecord }).game;
    return cardReplied(ctx, g, a.ply - 1, g.chess.moves.length >= a.ply ? "Claude's move is played." : "Claude's move is kept until it is time to play it.");
  },
});

const cardPlayOn = appTool([CARD], {
  name: "card_chess_play_on",
  description: "Keep the person's marked move in a training game, from the chess card's Play on, and play Claude's answer.",
  input: z.object({ game_id: gameIdArg, pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    const saved = await saveGame(ctx, a.game_id, "The person chose to play on in the training game", (g) => playedOn(g.chess));
    if (typeof saved === "string") return refused(saved);
    const now = await actedOnCard(ctx, saved.game, saved.game.chess.moves.length - 1);
    return cardReplied(ctx, now, now.chess.moves.length - 1, "The person plays on.");
  },
});

const cardTakeBack = appTool([CARD], {
  name: "card_chess_take_back",
  description: "Take back the person's last move and Claude's answer after it, from the chess card's Redo move. They are kept as a side line.",
  input: z.object({ game_id: gameIdArg, pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    let done = "", had = 0;
    const saved = await saveGame(ctx, a.game_id, "The person took a move back on the chess card", (g) => {
      const t = takenBack(g.chess, Date.now());
      if (typeof t === "string") return t;
      done = t.summary; had = g.chess.moves.length;
      return t.state;
    });
    if (typeof saved === "string") return refused(saved);
    const now = await actedOnCard(ctx, saved.game, had);
    const progress = finished(now.chess) ? await counted(ctx, now) : null;
    return { content: [{ type: "text", text: done }], structuredContent: { ...cardGame(now), done,
      ...(progress ? typeof progress === "string" ? { progress_problem: progress } : { progress: progressView(progress, 0) } : {}) } };
  },
});

const cardHint = appTool([CARD], {
  name: "card_chess_hint",
  description: "Keep in the game that the person asked for a hint on the chess card, in the position after ply moves, where they are to move. The card shows the hint from the lines it scored.",
  input: z.object({ game_id: gameIdArg, ply: z.number().int().min(0).max(2000), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    const saved = await saveGame(ctx, a.game_id, "The person asked for a hint on the chess card", (g) => {
      const s = g.chess;
      if (s.kind !== "game") return "A lesson's answer is the person's to find: no hint is given in a lesson.";
      if (finished(s)) return `The game is over: ${s.status}.`;
      if (s.moves.length !== a.ply) return `The game has ${s.moves.length} moves, not ${a.ply}.`;
      if (turnOf(boardOf(s), s.person_colour) !== "person") return "It is Claude's turn, not the person's.";
      return s.hints.includes(a.ply) ? s : { ...s, hints: [...s.hints, a.ply] };
    });
    if (typeof saved === "string") return refused(saved);
    const now = await actedOnCard(ctx, saved.game, a.ply);
    return { content: [{ type: "text", text: `A hint at move ${a.ply} is kept.` }], structuredContent: { version_number: now.version_number, hints: now.chess.hints } };
  },
});

function cardAhead(g: GameRecord, now: number) {
  const q = aheadOf(g.payload, g.chess);
  return q && !q.answers && now - Date.parse(q.at) < REPLY_WAIT_MS ? { ahead: { id: q.id, fen: boardAhead(g.chess, q.from, q.uci).fen() } } : {};
}
const cardAheadSave = appTool([CARD], {
  name: "card_chess_ahead",
  description: "Save what the chess card found when Claude looked ahead: id, as card_chess_poll gave it, and up to three answers to the moves tried, each with its score and up to three lines after it. On the person's turn it counts as a hint. It plays no move.",
  input: z.object({ game_id: gameIdArg, id: z.string().max(40), answers: aheadAnswers, pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    let question: Ahead | null = null, kept: GameRecord | null = null;
    const saved = await saveGame(ctx, a.game_id, "Looked ahead on the chess card", (g) => {
      question = aheadOf(g.payload, g.chess);
      if (question?.id !== a.id) return "The game has moved on, so this look ahead isn't saved.";
      if (question.answers) { kept = g; return "kept"; }
      if (!playable(boardAhead(g.chess, question.from, question.uci).fen(), a.answers)) return "An answer isn't a legal move in the position looked at.";
      return givesHint(g.chess, question.from) ? withHint(g.chess, question.moves) : g.chess;
    }, () => ({ chess_ahead: { ...question!, answers: a.answers } }));
    if (typeof saved === "string" && !kept) return refused(saved);
    const g = kept ?? (saved as { game: GameRecord }).game;
    return { content: [{ type: "text", text: "The look ahead is saved." }], structuredContent: { version_number: g.version_number, hints: g.chess.hints } };
  },
});

async function cardMoved(ctx: Ctx, g: GameRecord, first: number, said: string, progress?: Progress): Promise<Result> {
  const pass = await renewedPass(ctx.person, Date.now(), first);
  return { content: [{ type: "text", text: said }], structuredContent: { ...await cardData(ctx, g, progress), ...(pass ? { pass } : {}) } };
}

const shownArg = z.number().int().min(0).optional();
const storedFrom = z.object({ game_id: gameIdArg, at: z.number().int().min(0), shown_at: shownArg });
type CameFrom = z.infer<typeof storedFrom>;
const FROM_KEPT = 10;
const linksOf = (g?: GameRecord): CameFrom[] => z.array(storedFrom).safeParse(g?.payload?.properties?.chess_from).data ?? [];
const cameFrom = (from: string, shownAt?: number, to?: GameRecord): CameFrom[] =>
  [...linksOf(to), { game_id: from, at: Date.now(), ...(shownAt === undefined ? {} : { shown_at: shownAt }) }].slice(-FROM_KEPT);
async function goneOnTo(ctx: Ctx, from: GameRecord, shownAt: number, review = false): Promise<GameRecord | null> {
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return null;
  const links = (await newestRead(ctx, scope)).flatMap((g) => linksOf(g).map((from) => ({ g, from })));
  let at = shownAt, g = from;
  for (let i = 0; i <= links.length; i++) {
    const next = links.filter((x) => x.from.at > at && ((i === 0 && x.from.shown_at === shownAt) || (x.from.game_id === g.record_id && !(review && i === 0)))).sort((a, b) => b.from.at - a.from.at)[0];
    if (!next) break;
    g = next.g; at = next.from.at;
  }
  return g.record_id === from.record_id ? null : g;
}

const cardNew = appTool([CARD], {
  name: "card_chess_new",
  description: "Start a new chess game from the chess card's New game, with the level, coaching, training and draft the person chose there, or from its Training, with no clock, or from its Draft, a training game in draft mode. It keeps the colour and clock of the game the card showed, with the usual clock after a training game. level and coach are kept for later games too. The game left keeps its state.",
  input: z.object({ game_id: gameIdArg, level: z.enum(LEVEL_CHOICES).optional(), coach: z.boolean().optional(), training: z.boolean().optional(), draft: z.boolean().optional(), shown_at: shownArg, pass: passArg }),
  run: async (ctx, a) => {
    const first = await cardFirst(a.pass, ctx.person);
    if (first === null) return refused(CARD_ONLY);
    const was = await readGame(ctx, a.game_id);
    if (typeof was === "string") return refused(was);
    const c = was.chess.kind === "game" ? was.chess : null;
    const timed = c && !c.training;
    let progress: Progress | undefined;
    if (a.level || a.coach !== undefined) {
      try {
        const set = await progressOf(ctx, "The level and coaching chosen in the chess card's New game", (p) => {
          const level = a.level ?? p.level, at = p.level === level ? p : { ...p, level };
          return a.coach === undefined ? at : withCoach(at, a.coach);
        }, true);
        if (typeof set === "string") return refused(set);
        progress = set;
      } catch (err) { return refused((err as Error).message); }
    }
    const made = await newGame(ctx, { progress, from: cameFrom(a.game_id, a.shown_at), training: a.training || a.draft, draft: a.draft, colour: c?.person_colour, minutes: timed ? c.clock ? Math.round(c.clock.base_s / 60) : 0 : undefined, increment_s: c?.clock?.increment_s });
    if (typeof made === "string") return refused(made);
    await cardWentOn(ctx, a.game_id, made.g.record_id);
    return cardMoved(ctx, made.g, first, `A new game, "${made.g.title}", game_id ${made.g.record_id}.`, made.progress);
  },
});

const cardLesson = appTool([CARD], {
  name: "card_chess_lesson",
  description: "Set up a chess lesson on the chess card: lesson names it, again sets the lesson shown up once more from the same position, and with neither it is the next one to work on. game_id is the game or lesson the card leaves.",
  input: z.object({ game_id: gameIdArg, lesson: z.enum(LESSON_IDS).optional(), again: z.boolean().optional(), shown_at: shownArg, pass: passArg }),
  run: async (ctx, a) => {
    const first = await cardFirst(a.pass, ctx.person);
    if (first === null) return refused(CARD_ONLY);
    const was = await readGame(ctx, a.game_id);
    if (typeof was === "string") return refused(was);
    if (a.again && !was.chess.drill) return refused("The card shows no lesson to set up again.");
    try {
      const made = await newLesson(ctx, { lesson: a.lesson as LessonId | undefined, after: was.chess.drill?.lesson, again: a.again ? was : undefined, from: cameFrom(a.game_id, a.shown_at) });
      if (typeof made === "string") return refused(made);
      const intro = `${lessonIntro(made.g.chess, made.progress)}.`;
      await cardWentOn(ctx, a.game_id, made.g.record_id, 0, intro);
      const moved = await cardMoved(ctx, made.g, first, `The lesson "${made.g.title}", game_id ${made.g.record_id}.`, made.progress);
      return { ...moved, structuredContent: { ...moved.structuredContent, intro } };
    } catch (err) { return refused((err as Error).message); }
  },
});

const cardOpen = appTool([CARD], {
  name: "card_chess_open",
  description: "Open the person's newest chess game in play on the chess card, from a lesson's Back to my game, or start a new one when none is in play. game_id is the lesson or game the card leaves.",
  input: z.object({ game_id: gameIdArg.optional(), shown_at: shownArg, pass: passArg }),
  run: async (ctx, a) => {
    const first = await cardFirst(a.pass, ctx.person);
    if (first === null) return refused(CARD_ONLY);
    const newest = await newestGame(ctx, "game");
    if (typeof newest === "string") return refused(newest);
    if (newest && newest.chess.status === "playing") {
      const from = a.game_id && a.game_id !== newest.record_id ? a.game_id : null;
      const kept = from ? await saveGame(ctx, newest.record_id, "The person went back to this game on the chess card", (g) => g.chess, (g) => ({ chess_from: cameFrom(from, a.shown_at, g), chess_next: null })) : null;
      if (typeof kept === "string") return refused(kept);
      if (from) await cardWentOn(ctx, from, newest.record_id, newest.chess.moves.length);
      return cardMoved(ctx, kept?.game ?? await actedOnCard(ctx, newest, newest.chess.moves.length), first, `The game "${newest.title}", game_id ${newest.record_id}.`);
    }
    const made = await newGame(ctx, a.game_id ? { from: cameFrom(a.game_id, a.shown_at) } : {});
    if (typeof made === "string") return refused(made);
    if (a.game_id) await cardWentOn(ctx, a.game_id, made.g.record_id);
    return cardMoved(ctx, made.g, first, `A new game, "${made.g.title}", game_id ${made.g.record_id}.`, made.progress);
  },
});

export const CHESS_TOOLS: Tool[] = [showChess, chessMove, chessWait, chessPoint, chessGame, chessProgress, chessLesson, chessOpening, cardEngine, cardPoll, cardProgress, cardLevel, cardCoach, cardSave,
  cardReply, cardTakeBack, cardPlayOn, cardHint, cardAheadSave, cardDrafted, cardNew, cardLesson, cardOpen];
