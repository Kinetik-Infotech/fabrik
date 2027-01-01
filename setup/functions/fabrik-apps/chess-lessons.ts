import { z } from "npm:zod@4.3.6";
import type { ChessState, MoveEntry } from "./chess.ts";
import { cpFor, GOOD_ANSWER_CP, isClaudes, scored } from "./chess-score.ts";
import { ENDINGS } from "./chess-endings.ts";

export const LESSONS = [
  { id: "own-games", name: "Win from ahead", group: "Your games", wins: 1, goal: "Win this game",
    teaches: "This is one of their own games, from the move they were winning. Trade pieces when ahead, keep every piece guarded, and look at each check and capture first." },
  { id: "two-rooks", name: "Two rooks", group: "Checkmates", wins: 3, goal: "Checkmate",
    teaches: "The two rooks push the king to the edge by themselves, a row at a time: one holds a row, the other checks on the next. When the king comes close to a rook, move that rook to the far side of the board." },
  { id: "queen-and-king", name: "Queen and king", group: "Checkmates", wins: 3, goal: "Checkmate",
    teaches: "The queen shuts the king in a shrinking box, a knight's move away from it, until it is on the edge. Then bring your king up, and give checkmate with the queen guarded by it. Leave the king a square while your own king walks, or it is stalemate." },
  { id: "rook-and-king", name: "Rook and king", group: "Checkmates", wins: 3, goal: "Checkmate",
    teaches: "The rook cuts the king off along a row or a file, and your king walks up to face it. When the kings face each other, check from the side, and the king must step back a row. When it isn't your turn to gain, make a quiet rook move along the same line." },
] as const;
export type LessonId = (typeof LESSONS)[number]["id"];
export const LESSON_IDS = LESSONS.map((l) => l.id) as [LessonId, ...LessonId[]];
export const lessonOf = (id: LessonId) => LESSONS.find((l) => l.id === id)!;

export type Outcome = { passed: boolean; moves: number; why: "won" | "slow" | "helped" | "lost" | "drawn" | "stopped" };
export type Drill = { lesson: LessonId; position: string; least?: number; helped?: boolean; outcome?: Outcome };
const day = z.string().regex(/^\d{4}-\d\d-\d\d$/);
export const storedDrill = z.object({
  lesson: z.enum(LESSON_IDS), position: z.string().max(100), least: z.number().int().min(1).max(200).optional(), helped: z.boolean().optional(),
  outcome: z.object({ passed: z.boolean(), moves: z.number().int().min(0).max(2000), why: z.enum(["won", "slow", "helped", "lost", "drawn", "stopped"]) }).optional(),
});

export const movesAllowed = (least: number) => Math.ceil(least * 1.5);
export const personMoves = (s: Pick<ChessState, "moves">) => s.moves.filter((m) => !isClaudes(m)).length;
const wonBy = (s: Pick<ChessState, "person_colour" | "result">) => s.result === "1/2-1/2" ? "drawn" : s.result === (s.person_colour === "white" ? "1-0" : "0-1") ? "won" : "lost";
export const wasHelped = (s: ChessState) => !!s.drill?.helped || !!s.draft || s.hints.length > 0 || s.side_lines.length > 0;

export function outcomeOf(s: ChessState): Outcome {
  const d = s.drill!, moves = personMoves(s), result = wonBy(s);
  const why = s.status === "resigned" ? "stopped" : result !== "won" ? result
    : d.least === undefined ? "won" : wasHelped(s) ? "helped" : moves > movesAllowed(d.least) ? "slow" : "won";
  return { passed: why === "won", moves, why };
}

export const OPENING_PLIES = 20, WON_CP = 500, COST_MOST = 1000, SLOW_WIN_MOVES = 15;
const count = z.number().int().min(0).max(2000), total = z.number().int().min(0).max(1_000_000);
export const storedFigures = z.object({
  opening: z.object({ lost_cp: total, castled: z.boolean(), pieces_out: count, queen_early: z.boolean() }),
  tactics: z.object({ blunders: z.array(count).max(100), missed: z.array(count).max(100) }),
  middle: z.object({ lost_cp: total, slow: count }),
  ending: z.object({ moves: count, lost_cp: total }).optional(),
  finishing: z.object({ ply: count, moves: count, won: z.boolean() }).optional(),
  lost_cp: total,
});
export type Figures = z.infer<typeof storedFigures>;

const inReach = (cp: number) => Math.max(-COST_MOST, Math.min(COST_MOST, cp));
function isEnding(fen: string): boolean {
  const men = fen.split(" ")[0];
  return [/[QRBN]/g, /[qrbn]/g].every((side) => {
    const own = (men.match(side) ?? []).map((p) => p.toLowerCase());
    return !own.includes("q") && (own.includes("r") ? own.length === 1 : own.length <= 2);
  });
}

export function figuresOf(s: ChessState): Figures | null {
  const you: "w" | "b" = s.person_colour === "white" ? "w" : "b", home = you === "w" ? "1" : "8", own = new Set(["b", "c", "f", "g"].map((f) => f + home));
  const mine = s.moves.flatMap((m, i) => isClaudes(m) ? [] : [{ m, i, before: s.moves[i - 1] as MoveEntry | undefined }]);
  const costs = mine.flatMap(({ m, i, before }) => {
    const best = before?.lines?.[0];
    return best && scored(m) ? [{ m, i, cost: Math.min(COST_MOST, Math.max(0, inReach(cpFor(best, you)) - inReach(cpFor(m, you)))) }] : [];
  });
  if (!mine.length || costs.length * 2 < mine.length) return null;
  const endsAt = s.moves.findIndex((m, i) => i >= OPENING_PLIES && isEnding(m.fen_after)), ending = (i: number) => endsAt >= 0 && i > endsAt;
  const lost = (of: typeof costs) => Math.round(of.reduce((sum, x) => sum + x.cost, 0));
  const opening = costs.filter((x) => x.i < OPENING_PLIES), middle = costs.filter((x) => x.i >= OPENING_PLIES && !ending(x.i) && !x.m.mark), last = costs.filter((x) => ending(x.i));
  const out = new Set<string>();
  let queen_early = false, castled = false;
  for (const { m, i } of mine) {
    if (i >= OPENING_PLIES) break;
    if (/^O-O/.test(m.san)) castled = true;
    else if (/^[NB]/.test(m.san) && own.has(m.uci.slice(0, 2))) { own.delete(m.uci.slice(0, 2)); out.add(m.uci.slice(0, 2)); }
    else if (/^Q/.test(m.san) && out.size < 2) queen_early = true;
  }
  const wonAt = s.moves.findIndex((m) => isClaudes(m) && scored(m) && cpFor(m, you) >= WON_CP);
  const marked = (mark: string) => mine.filter((x) => x.m.mark === mark).map((x) => x.m.ply).slice(0, 100);
  return {
    opening: { lost_cp: lost(opening), castled, pieces_out: out.size, queen_early },
    tactics: { blunders: marked("blunder"), missed: marked("missed") },
    middle: { lost_cp: lost(middle), slow: middle.filter((x) => x.cost >= GOOD_ANSWER_CP).length },
    ...(last.length ? { ending: { moves: last.length, lost_cp: lost(last) } } : {}),
    ...(wonAt >= 0 ? { finishing: { ply: s.moves[wonAt].ply, moves: mine.filter((x) => x.i > wonAt).length, won: wonBy(s) === "won" } } : {}),
    lost_cp: lost(costs),
  };
}

export type Counted = { game_id: string; date: string; result: "won" | "lost" | "drawn"; figures?: Figures | null };
export const ASSESSED_MOST = 20, TOO_FEW = 3;
const pawns = (cp: number) => Math.round(cp / 10) / 10;
export function assessmentOf(games: Counted[]) {
  const last = games.slice(-ASSESSED_MOST), known = last.flatMap((g) => g.figures ? [{ ...g, figures: g.figures }] : []), n = known.length;
  const each = (of: number) => n ? Math.round(of / n * 10) / 10 : 0, sum = (of: (f: Figures) => number) => known.reduce((t, g) => t + of(g.figures), 0);
  const ended = known.filter((g) => g.figures.ending), won = known.filter((g) => g.figures.finishing), finished = won.filter((g) => g.figures.finishing!.won);
  return {
    games: last.length, games_with_figures: n, ...(n < TOO_FEW ? { too_few: true } : {}),
    opening: { pawns_lost_a_game: pawns(each(sum((f) => f.opening.lost_cp))), castled_in: known.filter((g) => g.figures.opening.castled).length,
      pieces_out_a_game: each(sum((f) => f.opening.pieces_out)), queen_early_in: known.filter((g) => g.figures.opening.queen_early).length },
    tactics: { blunders_a_game: each(sum((f) => f.tactics.blunders.length)), missed_chances_a_game: each(sum((f) => f.tactics.missed.length)) },
    middle: { pawns_lost_a_game: pawns(each(sum((f) => f.middle.lost_cp))), slow_moves_a_game: each(sum((f) => f.middle.slow)) },
    ending: { games_reached: ended.length, pawns_lost_a_game: ended.length ? pawns(ended.reduce((t, g) => t + g.figures.ending!.lost_cp, 0) / ended.length) : null },
    finishing: { games_with_a_won_position: won.length, won: finished.length, lost: won.filter((g) => g.result === "lost").length, drawn: won.filter((g) => g.result === "drawn").length,
      moves_to_win: finished.length ? Math.round(finished.reduce((t, g) => t + g.figures.finishing!.moves, 0) / finished.length) : null,
      not_won: won.filter((g) => !g.figures.finishing!.won).map((g) => g.game_id) },
    cost_most: [...known].sort((a, b) => b.figures.lost_cp - a.figures.lost_cp).slice(0, 3).map((g) => ({ game_id: g.game_id, date: g.date, result: g.result, pawns_lost: pawns(g.figures.lost_cp),
      blunders_at_ply: g.figures.tactics.blunders, missed_chances_at_ply: g.figures.tactics.missed, ...(g.figures.finishing ? { won_position_at_ply: g.figures.finishing.ply } : {}) })),
  };
}

export const REASON_LONGEST = 200, RECOMMENDED_MOST = 3, PLAYED_KEPT = 50, COUNTED_KEPT = 60;
const recommended = z.object({ lesson: z.enum(LESSON_IDS), reason: z.string().min(5).max(REASON_LONGEST), game_id: z.string().uuid().optional() });
export const storedLessons = z.object({
  assessed_at: z.string().max(40).optional(), recommended: z.array(recommended).max(RECOMMENDED_MOST),
  state: z.partialRecord(z.enum(LESSON_IDS), z.object({ streak: count, stage: count, passed_at: day.optional(), last_at: day, due_at: day.optional() })),
  played: z.array(z.object({ lesson: z.enum(LESSON_IDS), position: z.string().max(100), won: z.boolean().optional() })).max(PLAYED_KEPT * LESSONS.length),
  counted: z.array(z.string().uuid()).max(COUNTED_KEPT),
});
export type Lessons = z.infer<typeof storedLessons>;
export type Recommended = z.infer<typeof recommended>;
export const NO_LESSONS: Lessons = { recommended: [], state: {}, played: [], counted: [] };
type LessonState = NonNullable<Lessons["state"][LessonId]>;

export const COMES_BACK_DAYS = [2, 7, 21];
const daysOn = (from: string, days: number) => new Date(Date.parse(`${from}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
export function scheduled(was: LessonState | undefined, lesson: LessonId, passed: boolean, today: string): LessonState {
  const { due_at, ...now } = was ?? { streak: 0, stage: 0, last_at: today, due_at: undefined };
  if (!passed) return { ...now, streak: 0, last_at: today, due_at: daysOn(today, 1) };
  const streak = Math.min(2000, now.streak + 1), first = !now.passed_at && streak >= lessonOf(lesson).wins, back = !!now.passed_at && !!due_at && due_at <= today;
  if (!first && !back) return { ...now, streak, last_at: today, ...(now.passed_at && due_at ? { due_at } : {}) };
  const days = COMES_BACK_DAYS[now.stage];
  return { ...now, streak, stage: now.stage + 1, passed_at: now.passed_at ?? today, last_at: today, ...(days ? { due_at: daysOn(today, days) } : {}) };
}

export const withPlayed = (l: Lessons, lesson: LessonId, position: string): Lessons => {
  const played = [...l.played, { lesson, position }], kept = new Set(played.filter((p) => p.lesson === lesson).slice(-PLAYED_KEPT));
  return { ...l, played: played.filter((p) => p.lesson !== lesson || kept.has(p)) };
};
export function withLesson(l: Lessons, recordId: string, d: Drill, today: string): Lessons {
  if (!d.outcome || l.counted.includes(recordId)) return l;
  const state = scheduled(l.state[d.lesson], d.lesson, d.outcome.passed, today), done = !!state.passed_at;
  const at = l.played.findLastIndex((p) => p.lesson === d.lesson && p.position === d.position);
  return {
    ...l, state: { ...l.state, [d.lesson]: state }, counted: [...l.counted, recordId].slice(-COUNTED_KEPT),
    played: l.played.map((p, i) => i === at ? { ...p, won: d.outcome!.passed } : p),
    recommended: done && d.outcome.passed ? l.recommended.filter((r) => r.lesson !== d.lesson) : l.recommended,
  };
}

export const LAST_POSITIONS = 20;
export function ownGames(games: Counted[], l: Lessons): Counted[] {
  const done = new Set(l.played.filter((p) => p.lesson === "own-games" && p.won).map((p) => p.position)), tried = l.played.filter((p) => p.lesson === "own-games").map((p) => p.position);
  const open = games.filter((g) => g.figures?.finishing && !done.has(g.game_id) && (!g.figures.finishing.won || g.figures.finishing.moves >= SLOW_WIN_MOVES));
  const lost = open.filter((g) => !g.figures!.finishing!.won).reverse(), slow = open.filter((g) => g.figures!.finishing!.won).sort((a, b) => b.figures!.finishing!.moves - a.figures!.finishing!.moves);
  return [...lost, ...slow].sort((a, b) => tried.lastIndexOf(a.game_id) - tried.lastIndexOf(b.game_id));
}
export function nextPosition(lesson: LessonId, l: Lessons, chance = Math.random()): { fen: string; least: number } | null {
  const all = ENDINGS[lesson];
  if (!all) return null;
  const last = new Set(l.played.filter((p) => p.lesson === lesson).slice(-LAST_POSITIONS).map((p) => p.position)), open = all.filter(([fen]) => !last.has(fen));
  const [fen, least] = open[Math.min(open.length - 1, Math.floor(chance * open.length))];
  return { fen, least };
}

const open = (lesson: LessonId, games: Counted[], l: Lessons) => lesson !== "own-games" || ownGames(games, l).length > 0;
export function lessonsView(games: Counted[], l: Lessons, today: string) {
  const named = (id: LessonId) => ({ lesson: id, name: lessonOf(id).name });
  const all = LESSONS.map((x) => {
    const st = l.state[x.id];
    return { ...named(x.id), group: x.group, in_a_row: Math.min(st?.streak ?? 0, x.wins), needs: x.wins, passed: !!st?.passed_at, due: !!st?.due_at && st.due_at <= today, ...(st?.due_at ? { due_at: st.due_at } : {}), open: open(x.id, games, l) };
  });
  return { recommended: l.recommended.filter((r) => open(r.lesson, games, l)).map((r) => ({ ...named(r.lesson), reason: r.reason })), lessons: all };
}
export function nextLesson(games: Counted[], l: Lessons, today: string, after?: LessonId): LessonId {
  const { recommended, lessons } = lessonsView(games, l, today), can = lessons.filter((x) => x.open);
  if (after && can.some((x) => x.lesson === after && !x.passed)) return after;
  return (recommended.find((x) => x.lesson !== after) ?? can.find((x) => x.due && x.lesson !== after) ?? can.find((x) => !x.passed && x.lesson !== after) ?? can.find((x) => x.lesson !== after) ?? can[0]).lesson;
}

const ENDED: Record<Exclude<Outcome["why"], "won">, string> = {
  slow: "They won, but took more moves than the lesson allows, so it doesn't count.", helped: "They won with a hint, a move taken back or draft mode, so it doesn't count.",
  lost: "They lost it.", drawn: "It ended in a draw, so it doesn't count.", stopped: "They stopped the lesson.",
};
const endSaid = (why: Outcome["why"], wins: number) => why !== "won" ? ENDED[why]
  : wins > 1 ? `They gave checkmate within the lesson's moves, so it counts. The lesson is passed after ${wins} in a row.` : "They won it, so the lesson is passed.";
export function drillView(s: ChessState) {
  const d = s.drill!, l = lessonOf(d.lesson);
  return {
    lesson: d.lesson, name: l.name, goal: d.least === undefined ? `${l.goal}.` : `${l.goal} in ${movesAllowed(d.least)} moves or fewer, with no hint and no move taken back, ${l.wins} times in a row.`,
    idea: l.teaches, moves_made: personMoves(s), ...(d.least === undefined ? {} : { fewest_moves: d.least, moves_allowed: movesAllowed(d.least) }),
    ...(d.outcome ? { outcome: { counts: d.outcome.passed, moves: d.outcome.moves, why: d.outcome.why, said: endSaid(d.outcome.why, l.wins) } } : {}),
  };
}
