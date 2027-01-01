import { z } from "npm:zod@4.3.6";
import type { ChessState, MoveEntry } from "./chess.ts";
import { familyOf, openingOf, START_FEN } from "./chess-book.ts";
import { cpFor, GOOD_ANSWER_CP, isClaudes, scored } from "./chess-score.ts";
import { ENDINGS } from "./chess-endings.ts";
import { PLANS, PLAYED_ENDINGS } from "./chess-positions.ts";

export const LESSONS = [
  { id: "own-games", name: "Win from ahead", group: "Your games", wins: 1, goal: "Win this game",
    teaches: "This is one of their own games, from the move they were winning. Trade pieces when ahead, keep every piece guarded, and look at each check and capture first." },
  { id: "two-rooks", name: "Two rooks", group: "Checkmates", wins: 3, goal: "Checkmate",
    teaches: "The two rooks push the king to the edge by themselves, a row at a time: one holds a row, the other checks on the next. When the king comes close to a rook, move that rook to the far side of the board." },
  { id: "queen-and-king", name: "Queen and king", group: "Checkmates", wins: 3, goal: "Checkmate",
    teaches: "The queen shuts the king in a shrinking box, a knight's move away from it, until it is on the edge. Then bring your king up, and give checkmate with the queen guarded by it. Leave the king a square while your own king walks, or it is stalemate." },
  { id: "rook-and-king", name: "Rook and king", group: "Checkmates", wins: 3, goal: "Checkmate",
    teaches: "The rook cuts the king off along a row or a file, and your king walks up to face it. When the kings face each other, check from the side, and the king must step back a row. When it isn't your turn to gain, make a quiet rook move along the same line." },
  { id: "queening", name: "Queening a pawn", group: "Pawn endings", wins: 3, goal: "Queen the pawn",
    teaches: "The king goes ahead of the pawn and clears its way. When their king is too far off to step into the square between the pawn and its last rank, the pawn runs by itself. Look where their king gets to before each push." },
  { id: "opposition", name: "The opposition", group: "Pawn endings", wins: 3, goal: "Queen the pawn",
    teaches: "When the kings face each other with one square between them, the one who doesn't have to move has the opposition, and the other must give way. With the pawn, take it to get past. Without the pawn, take it to stay in the way." },
  { id: "passed-pawn", name: "Making a passed pawn", group: "Pawn endings", wins: 3, goal: "Queen a pawn",
    teaches: "On the side where you have more pawns, push the one with no enemy pawn in front of it, and trade until one is free to run. Their king must chase it, so yours can take the pawns left behind." },
  { id: "rook-in-front", name: "Win with a rook and pawn", group: "Rook endings", wins: 3, goal: "Queen the pawn",
    teaches: "The king stands in front of its pawn, and the rook keeps their king away. To let the king out, put the rook on the fourth rank, step out, and use the rook to block the checks." },
  { id: "rook-behind", name: "Hold with a rook", group: "Rook endings", wins: 3, goal: "Hold the draw", target: 25,
    teaches: "Keep the king in front of the pawn. Hold their king back with the rook on the rank in front of the pawn, until the pawn steps onto it. Then go behind the pawn and give check from far away." },
  { id: "development-white", name: "Development as White", group: "Development", wins: 2, goal: "Ten good moves", target: 10,
    teaches: "Put a pawn in the centre, bring out the knights before the bishops, and castle. Move each piece once, and leave the queen at home until the others are out." },
  { id: "development-black", name: "Development as Black", group: "Development", wins: 2, goal: "Ten good moves", target: 10,
    teaches: "Meet the first move with a pawn that fights for the centre, bring out the knights before the bishops, and castle. Answer each threat with a move that brings a piece out, when one does." },
  { id: "forks", name: "Forks", group: "Tactics", wins: 1, goal: "Find the best moves", set: 10,
    teaches: "One piece attacks two at once, and only one can get away. Look at each check first, above all with the knight and the queen." },
  { id: "pins", name: "Pins", group: "Tactics", wins: 1, goal: "Find the best moves", set: 10,
    teaches: "A piece that can't move, because something worth more stands behind it, is pinned. Attack it again, or take what it can no longer guard." },
  { id: "skewers", name: "Skewers", group: "Tactics", wins: 1, goal: "Find the best moves", set: 10,
    teaches: "Attack the piece worth more, and take the one behind it when it moves. Look for the king and the queen on a line with something else." },
  { id: "discovered-attacks", name: "Discovered attacks", group: "Tactics", wins: 1, goal: "Find the best moves", set: 10,
    teaches: "One piece moves away and opens the line of the piece behind it, so two threats come at once. The piece that moves can go anywhere, above all with check." },
  { id: "hanging-pieces", name: "Hanging pieces", group: "Tactics", wins: 1, goal: "Find the best moves", set: 10,
    teaches: "A piece nobody guards can be taken for nothing. Before each move, look at every piece of theirs and count who guards it." },
  { id: "back-rank-mate", name: "Back-rank mate", group: "Mating patterns", wins: 1, goal: "Give checkmate", set: 10,
    teaches: "A king behind its own pawns has no way out when a rook or a queen reaches its last rank. Count who guards that rank, and trade or draw the guards away." },
  { id: "smothered-mate", name: "Smothered mate", group: "Mating patterns", wins: 1, goal: "Give checkmate", set: 10,
    teaches: "A knight gives checkmate to a king shut in by its own pieces. A queen given up beside the king often shuts the last square." },
  { id: "mate-in-two", name: "Mate in two", group: "Mating patterns", wins: 1, goal: "Checkmate in 2 moves", set: 10,
    teaches: "Look at every check first, then at the squares the king could still go to. The first move takes those squares away." },
  { id: "mate-in-three", name: "Mate in three", group: "Mating patterns", wins: 1, goal: "Checkmate in 3 moves", set: 10,
    teaches: "Look at the moves they are forced to play. Checks and captures leave the fewest answers, so follow those to the end before you move." },
  { id: "open-files", name: "Open files", group: "Planning", wins: 2, goal: "Find the plan", target: 8,
    teaches: "A rook works on a file with no pawns on it. Find the open file, take it first, and use it to get in among their pieces." },
  { id: "weak-squares", name: "Weak squares", group: "Planning", wins: 2, goal: "Find the plan", target: 8,
    teaches: "A square that none of their pawns can guard is weak. A knight that sits on one, with a pawn of yours behind it, is hard to move." },
  { id: "good-and-bad", name: "Good and bad pieces", group: "Planning", wins: 2, goal: "Find the plan", target: 8,
    teaches: "A bishop shut in by its own pawns is bad, and a piece with open squares is good. Keep their bad piece on the board and bring your good one where it can't be reached." },
  { id: "trades", name: "When to trade", group: "Planning", wins: 2, goal: "Find the plan", target: 8,
    teaches: "When you are ahead, trade pieces and keep the pawns: each trade makes the extra pawn or piece count for more. When you are behind, trade pawns and keep the pieces." },
] as const;
export type LessonId = (typeof LESSONS)[number]["id"];
export const LESSON_IDS = LESSONS.map((l) => l.id) as [LessonId, ...LessonId[]];
export const lessonOf = (id: LessonId) => LESSONS.find((l) => l.id === id)!;
export const isSet = (id: LessonId) => "set" in lessonOf(id);
export const SET = 10, SET_RIGHT = 8;

const WHYS = ["won", "held", "played", "solved", "missed", "short", "slow", "helped", "lost", "drawn", "stopped"] as const;
const MISSES = ["pieces", "castled", "centre", "pawn"] as const;
export type Outcome = { passed: boolean; moves: number; why: (typeof WHYS)[number]; missed?: (typeof MISSES)[number][]; lost_cp?: number };
export type Drill = { lesson: LessonId; position: string; least?: number; goal?: "win" | "hold" | "play"; target?: number; line?: string[]; rating?: number; again?: boolean; helped?: boolean; outcome?: Outcome };
const day = z.string().regex(/^\d{4}-\d\d-\d\d$/);
export const storedDrill = z.object({
  lesson: z.enum(LESSON_IDS), position: z.string().max(100), least: z.number().int().min(1).max(200).optional(),
  goal: z.enum(["win", "hold", "play"]).optional(), target: z.number().int().min(1).max(200).optional(), helped: z.boolean().optional(),
  line: z.array(z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/)).min(2).max(10).optional(), rating: z.number().int().min(0).max(4000).optional(), again: z.boolean().optional(),
  outcome: z.object({ passed: z.boolean(), moves: z.number().int().min(0).max(2000), why: z.enum(WHYS), missed: z.array(z.enum(MISSES)).max(MISSES.length).optional(), lost_cp: z.number().int().min(0).max(1_000_000).optional() }).optional(),
});

export const movesAllowed = (least: number) => Math.ceil(least * 1.5);
export const personMoves = (s: Pick<ChessState, "moves">) => s.moves.filter((m) => !isClaudes(m)).length;
const wonBy = (s: Pick<ChessState, "person_colour" | "result">) => s.result === "1/2-1/2" ? "drawn" : s.result === (s.person_colour === "white" ? "1-0" : "0-1") ? "won" : "lost";
export const wasHelped = (s: ChessState) => !!s.drill?.helped || !!s.draft || s.hints.length > 0 || s.side_lines.length > 0;

const sideOf = (s: Pick<ChessState, "person_colour">) => s.person_colour === "white" ? "w" as const : "b" as const;
const at = (fen: string, square: string) => {
  const row = fen.split(" ")[0].split("/")[8 - Number(square[1])].replace(/\d/g, (n) => ".".repeat(Number(n)));
  return row["abcdefgh".indexOf(square[0])];
};
const promoted = (s: ChessState) => s.moves.some((m) => !isClaudes(m) && m.uci.length === 5);
export function endReached(s: ChessState): boolean {
  const d = s.drill, last = s.moves[s.moves.length - 1];
  if (d?.line) return s.status === "playing" && !!last && !isClaudes(last) && (last.uci !== d.line[s.moves.length - 1] || s.moves.length === d.line.length);
  if (!d?.goal || s.status !== "playing" || !last || isClaudes(last) || !scored(last)) return false;
  if (d.goal !== "win") return personMoves(s) >= d.target!;
  const pawn = s.person_colour === "white" ? "P" : "p";
  return !last.fen_after.split(" ")[0].includes(pawn) && !promoted(s) || promoted(s) && cpFor(last, sideOf(s)) >= WON_CP;
}

type Cost = { m: MoveEntry; i: number; cost: number };
function costsOf(s: ChessState, start?: number): Cost[] {
  const you = sideOf(s);
  return s.moves.flatMap((m, i) => {
    const best = (s.moves[i - 1] as MoveEntry | undefined)?.lines?.[0], from = best ? cpFor(best, you) : i ? undefined : start;
    return isClaudes(m) || from === undefined || !scored(m) ? [] : [{ m, i, cost: Math.min(COST_MOST, Math.max(0, inReach(from) - inReach(cpFor(m, you)))) }];
  });
}
export const planOf = (d: Pick<Drill, "lesson" | "position">) => PLANS[d.lesson]?.find(([fen]) => fen === d.position);
export function standingOf(s: ChessState) {
  const white = s.person_colour === "white", fen = s.moves[s.moves.length - 1]?.fen_after ?? s.start_fen, home = white ? "1" : "8", own = (p: string) => white ? p.toUpperCase() : p;
  const in_ = [["b", "n"], ["g", "n"], ["c", "b"], ["f", "b"]].filter(([f, p]) => at(fen, f + home) === own(p)).length, [low, near, far] = white ? ["3", "4", "5"] : ["6", "5", "4"];
  const holds = [`d${far}`, `e${far}`, ...["c", "d", "e", "f"].flatMap((f) => [f + near, f + low])].some((sq) => at(fen, sq) === own("p"));
  return { pieces_out: 4 - in_, castled: s.moves.some((m) => !isClaudes(m) && /^O-O/.test(m.san)), centre: holds,
    lost_cp: Math.round(costsOf(s, planOf(s.drill!)?.[1]).filter((x) => x.cost >= GOOD_ANSWER_CP).reduce((t, x) => t + x.cost, 0)) };
}
const PAWN_CP = 100;
function missedIn(s: ChessState): { missed: NonNullable<Outcome["missed"]>; lost_cp: number } {
  const now = standingOf(s), opening = familyIn(s.drill!) !== null;
  return { lost_cp: now.lost_cp, missed: [...(opening && now.pieces_out < 4 ? ["pieces" as const] : []), ...(opening && !now.castled ? ["castled" as const] : []),
    ...(opening && !now.centre ? ["centre" as const] : []), ...(now.lost_cp >= PAWN_CP ? ["pawn" as const] : [])] };
}

export function outcomeOf(s: ChessState): Outcome {
  const d = s.drill!, moves = personMoves(s), last = s.moves[s.moves.length - 1];
  const made = (why: Outcome["why"], more: Partial<Outcome> = {}): Outcome => ({ passed: ["won", "held", "played", "solved"].includes(why), moves, why, ...more });
  const unaided = (why: Outcome["why"], more?: Partial<Outcome>) => made(wasHelped(s) ? "helped" : why, more);
  if (s.status === "resigned") return made("stopped");
  const result = s.status === "done" ? null : wonBy(s);
  if (d.line) return result === "won" || (last?.uci === d.line[s.moves.length - 1] && s.moves.length === d.line.length) ? unaided("solved") : made("missed");
  if (d.goal === "hold") return result === "lost" || (!result && last && cpFor(last, sideOf(s)) <= -WON_CP) ? made("lost") : unaided("held");
  if (d.goal === "play" && !result) {
    const { missed, lost_cp } = missedIn(s);
    return missed.length ? made("short", { missed, lost_cp }) : unaided("played", { lost_cp });
  }
  if (result && result !== "won") return made(result);
  if (!result && d.goal === "win" && cpFor(last, sideOf(s)) < WON_CP) return made(cpFor(last, sideOf(s)) <= -WON_CP ? "lost" : "drawn");
  if (d.lesson === "own-games") return made("won");
  return d.least !== undefined && !wasHelped(s) && moves > movesAllowed(d.least) ? made("slow") : unaided("won");
}

export const OPENING_PLIES = 20, WON_CP = 500, COST_MOST = 1000, SLOW_WIN_MOVES = 15;
const count = z.number().int().min(0).max(2000), total = z.number().int().min(0).max(1_000_000);
export const storedFigures = z.object({
  opening: z.object({ lost_cp: total, castled: z.boolean(), pieces_out: count, queen_early: z.boolean(), name: z.string().max(100).optional(), as: z.enum(["white", "black"]).optional() }),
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
  const you = sideOf(s), home = you === "w" ? "1" : "8", own = new Set(["b", "c", "f", "g"].map((f) => f + home));
  const mine = s.moves.flatMap((m, i) => isClaudes(m) ? [] : [{ m, i }]), costs = costsOf(s);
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
  const named = s.start_fen === START_FEN ? openingOf(s.moves.map((m) => m.fen_after), s.moves.map((m) => m.san)) : null;
  return {
    opening: { lost_cp: lost(opening), castled, pieces_out: out.size, queen_early, name: named ? familyOf(named.name) : "", as: s.person_colour },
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
export function openingsMet(games: Counted[], as?: ChessState["person_colour"]) {
  const met = new Map<string, { name: string; as: ChessState["person_colour"]; games: number; lost_cp: number }>();
  for (const { figures } of games.slice(-ASSESSED_MOST)) {
    const o = figures?.opening;
    if (!o?.name || !o.as || (as && o.as !== as)) continue;
    const key = `${o.as} ${o.name}`, was = met.get(key) ?? { name: o.name, as: o.as, games: 0, lost_cp: 0 };
    met.set(key, { ...was, games: was.games + 1, lost_cp: was.lost_cp + o.lost_cp });
  }
  return [...met.values()].sort((a, b) => b.games - a.games);
}
export function assessmentOf(games: Counted[]) {
  const last = games.slice(-ASSESSED_MOST), known = last.flatMap((g) => g.figures ? [{ ...g, figures: g.figures }] : []), n = known.length;
  const each = (of: number) => n ? Math.round(of / n * 10) / 10 : 0, sum = (of: (f: Figures) => number) => known.reduce((t, g) => t + of(g.figures), 0);
  const ended = known.filter((g) => g.figures.ending), won = known.filter((g) => g.figures.finishing), finished = won.filter((g) => g.figures.finishing!.won);
  return {
    games: last.length, games_with_figures: n, ...(n < TOO_FEW ? { too_few: true } : {}),
    opening: { pawns_lost_a_game: pawns(each(sum((f) => f.opening.lost_cp))), castled_in: known.filter((g) => g.figures.opening.castled).length,
      pieces_out_a_game: each(sum((f) => f.opening.pieces_out)), queen_early_in: known.filter((g) => g.figures.opening.queen_early).length,
      met_most: openingsMet(last).slice(0, 3).map((o) => ({ opening: o.name, as: o.as, games: o.games, pawns_lost_a_game: pawns(o.lost_cp / o.games) })) },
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

export const REASON_LONGEST = 200, RECOMMENDED_MOST = 3, PLAYED_KEPT = 50, LAST_POSITIONS = 20, PUZZLES_KEPT = 100, COUNTED_KEPT = 60;
const recommended = z.object({ lesson: z.enum(LESSON_IDS), reason: z.string().min(5).max(REASON_LONGEST), game_id: z.string().uuid().optional() });
export const storedLessons = z.object({
  assessed_at: z.string().max(40).optional(), recommended: z.array(recommended).max(RECOMMENDED_MOST),
  state: z.partialRecord(z.enum(LESSON_IDS), z.object({ streak: count, stage: count, passed_at: day.optional(), last_at: day, due_at: day.optional(),
    tries: z.array(z.boolean()).max(SET).optional(), last_set: count.optional() })),
  played: z.array(z.object({ lesson: z.enum(LESSON_IDS), position: z.string().max(100), won: z.boolean().optional() })).max(PUZZLES_KEPT * LESSONS.length),
  counted: z.array(z.string().uuid()).max(COUNTED_KEPT), puzzle_level: z.number().int().min(0).max(4000).optional(),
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
  const played = [...l.played, { lesson, position }], kept = new Set(played.filter((p) => p.lesson === lesson).slice(lesson === "own-games" ? -PLAYED_KEPT : isSet(lesson) ? -PUZZLES_KEPT : -LAST_POSITIONS));
  return { ...l, played: played.filter((p) => p.lesson !== lesson || kept.has(p)) };
};
export const PUZZLE_LOWEST = 400, PUZZLE_HIGHEST = 2200, PUZZLE_STEP = 48;
export const puzzleLevel = (l: Lessons, rating: number) => Math.max(PUZZLE_LOWEST, Math.min(PUZZLE_HIGHEST, l.puzzle_level ?? rating));
const levelAfter = (level: number, puzzle: number, right: boolean) => Math.round(level + PUZZLE_STEP * (Number(right) - 1 / (1 + 10 ** ((puzzle - level) / 400))));
function tried(was: LessonState | undefined, lesson: LessonId, right: boolean, today: string): LessonState {
  const tries = [...(was?.tries ?? []), right], found = tries.filter(Boolean).length;
  if (tries.length < SET) return { ...(was ?? { streak: 0, stage: 0 }), last_at: today, tries };
  const next = scheduled(was, lesson, found >= SET_RIGHT, today);
  return { ...next, tries: [], last_set: found, ...(found < SET && next.due_at ? { due_at: daysOn(today, 1) } : {}) };
}
export function withLesson(l: Lessons, recordId: string, d: Drill, today: string, rating = PUZZLE_LOWEST): Lessons {
  if (!d.outcome || l.counted.includes(recordId)) return l;
  if (d.again) return { ...l, counted: [...l.counted, recordId].slice(-COUNTED_KEPT) };
  const state = d.line ? tried(l.state[d.lesson], d.lesson, d.outcome.passed, today) : scheduled(l.state[d.lesson], d.lesson, d.outcome.passed, today);
  const passed = d.line ? !state.tries!.length && state.last_set! >= SET_RIGHT : !!state.passed_at && d.outcome.passed;
  const at = l.played.findLastIndex((p) => p.lesson === d.lesson && p.position === d.position);
  return {
    ...l, ...(d.line ? { puzzle_level: puzzleLevel({ ...l, puzzle_level: levelAfter(puzzleLevel(l, rating), d.rating!, d.outcome.passed) }, rating) } : {}), state: { ...l.state, [d.lesson]: state }, counted: [...l.counted, recordId].slice(-COUNTED_KEPT),
    played: l.played.map((p, i) => i === at ? { ...p, won: d.outcome!.passed } : p),
    recommended: passed ? l.recommended.filter((r) => r.lesson !== d.lesson) : l.recommended,
  };
}

export function ownGames(games: Counted[], l: Lessons): Counted[] {
  const done = new Set(l.played.filter((p) => p.lesson === "own-games" && p.won).map((p) => p.position)), tried = l.played.filter((p) => p.lesson === "own-games").map((p) => p.position);
  const open = games.filter((g) => g.figures?.finishing && !done.has(g.game_id) && (!g.figures.finishing.won || g.figures.finishing.moves >= SLOW_WIN_MOVES));
  const lost = open.filter((g) => !g.figures!.finishing!.won).reverse(), slow = open.filter((g) => g.figures!.finishing!.won).sort((a, b) => b.figures!.finishing!.moves - a.figures!.finishing!.moves);
  return [...lost, ...slow].sort((a, b) => tried.lastIndexOf(a.game_id) - tried.lastIndexOf(b.game_id));
}
export const countsAgain = (l: Lessons, d: Drill) => !d.line && !d.again && (!!familyIn(d) || !l.played.some((p) => p.lesson === d.lesson && p.position === d.position && p.won));
const COMMON = { "development-white": ["Italian Game", "Ruy Lopez"], "development-black": ["Italian Game", "Queen's Gambit Declined"] } as const;
const colourIn = (lesson: LessonId): ChessState["person_colour"] | null => lesson === "development-white" ? "white" : lesson === "development-black" ? "black" : null;
export const familyIn = (d: Pick<Drill, "lesson" | "position">) => colourIn(d.lesson) ? d.position : null;

export type Setup = { fen: string; colour: ChessState["person_colour"]; drill: Drill };
export function nextPosition(lesson: LessonId, l: Lessons, games: Counted[] = [], chance = Math.random()): Setup | null {
  const before = l.played.filter((p) => p.lesson === lesson).map((p) => p.position), target = "target" in lessonOf(lesson) ? { target: (lessonOf(lesson) as { target: number }).target } : {};
  const colour = colourIn(lesson);
  if (colour) {
    const met = openingsMet(games, colour).map((o) => o.name), names = [...new Set([...met, ...COMMON[lesson as keyof typeof COMMON]])];
    const tries = (name: string) => before.filter((p) => p === name).length;
    const family = names.reduce((a, b) => tries(b) < tries(a) ? b : a);
    return { fen: START_FEN, colour, drill: { lesson, position: family, goal: "play", ...target } };
  }
  const rows: { fen: string; drill: Omit<Drill, "lesson" | "position"> }[] = [
    ...(ENDINGS[lesson] ?? []).map(([fen, least]) => ({ fen, drill: { least } })),
    ...(PLAYED_ENDINGS[lesson] ?? []).map(([fen, goal]) => ({ fen, drill: goal === "hold" ? { goal, target: HOLD_MOVES } : { goal } })),
    ...(PLANS[lesson] ?? []).map(([fen]) => ({ fen, drill: { goal: "play" as const, ...target } })),
  ];
  if (!rows.length) return null;
  const last = new Set(before.slice(-Math.min(LAST_POSITIONS, rows.length - 1))), open = rows.filter((r) => !last.has(r.fen));
  const { fen, drill } = open[Math.min(open.length - 1, Math.floor(chance * open.length))];
  return { fen, colour: fen.split(" ")[1] === "w" ? "white" : "black", drill: { lesson, position: fen, ...drill } };
}
export const HOLD_MOVES = 25;
export type Puzzle = [id: string, fen: string, moves: string, rating: number];
const NEAR_LEVEL = 12;
export function nextPuzzle(lesson: LessonId, l: Lessons, all: Puzzle[], rating: number, chance = Math.random()): Setup {
  const level = puzzleLevel(l, rating), had = new Set(l.played.filter((p) => p.lesson === lesson).map((p) => p.position));
  const near = all.filter(([id]) => !had.has(id)).sort((a, b) => Math.abs(a[3] - level) - Math.abs(b[3] - level)).slice(0, NEAR_LEVEL), [id, fen, moves, of] = near[Math.floor(chance * near.length)];
  return { fen, colour: fen.split(" ")[1] === "w" ? "black" : "white", drill: { lesson, position: id, line: moves.split(" "), rating: of } };
}

const open = (lesson: LessonId, games: Counted[], l: Lessons) => lesson !== "own-games" || ownGames(games, l).length > 0;
export function lessonsView(games: Counted[], l: Lessons, today: string) {
  const named = (id: LessonId) => ({ lesson: id, name: lessonOf(id).name });
  const all = LESSONS.map((x) => {
    const st = l.state[x.id];
    return { ...named(x.id), group: x.group, in_a_row: Math.min(st?.streak ?? 0, x.wins), needs: x.wins, passed: !!st?.passed_at, due: !!st?.due_at && st.due_at <= today, ...(st?.due_at ? { due_at: st.due_at } : {}), open: open(x.id, games, l),
      ...(isSet(x.id) ? { set: SET, tried: st?.tries?.length ?? 0, right: (st?.tries ?? []).filter(Boolean).length, ...(st?.last_set === undefined ? {} : { last_set: st.last_set }) } : {}) };
  });
  return { recommended: l.recommended.filter((r) => open(r.lesson, games, l)).map((r) => ({ ...named(r.lesson), reason: r.reason })), lessons: all };
}
export function nextLesson(games: Counted[], l: Lessons, today: string, after?: LessonId): LessonId {
  const { recommended, lessons } = lessonsView(games, l, today), can = lessons.filter((x) => x.open);
  if (after && can.some((x) => x.lesson === after && (!x.passed || ("tried" in x && x.tried)))) return after;
  return (recommended.find((x) => x.lesson !== after) ?? can.find((x) => x.due && x.lesson !== after) ?? can.find((x) => !x.passed && x.lesson !== after) ?? can.find((x) => x.lesson !== after) ?? can[0]).lesson;
}

const ENDED: Record<Exclude<Outcome["why"], "won" | "held" | "played" | "short" | "solved">, string> = {
  slow: "They won, but took more moves than the lesson allows, so it doesn't count.", helped: "They did it with a hint, a move taken back or draft mode, so it doesn't count.",
  missed: "That wasn't the move, so the puzzle is over.", lost: "They lost it.", drawn: "It ended in a draw, so it doesn't count.", stopped: "They stopped the lesson.",
};
const DID: Record<"won" | "held" | "played", string> = { won: "They won it", held: "They held the draw", played: "They played it well" };
const MISSED: Record<(typeof MISSES)[number], string> = { pieces: "not every knight and bishop was out", castled: "they hadn't castled", centre: "no pawn of theirs held the centre", pawn: "they gave away a pawn or more" };
const pawnsSaid = (cp: number) => `${pawns(cp).toFixed(1)} pawns`;
function endSaid(d: Drill, wins: number): string {
  const { why, missed = [] } = d.outcome!;
  if (d.again && d.outcome!.passed) return d.line ? "They found it. It was the same puzzle again, so it doesn't count towards the set." : `${why === "won" && d.least !== undefined ? "They gave checkmate within the lesson's moves" : DID[why as keyof typeof DID]}. They had won this position before, so it doesn't count.`;
  if (why === "short") return `They played the moves, but ${missed.map((m) => MISSED[m]).join(", ")}, so it doesn't count.`;
  if (why === "solved") return `They found it. A set is ${SET} puzzles, and ${SET_RIGHT} right pass the lesson.`;
  if (why !== "won" && why !== "held" && why !== "played") return ENDED[why];
  const did = why === "won" && d.least !== undefined ? "They gave checkmate within the lesson's moves" : DID[why];
  return wins > 1 ? `${did}, so it counts. The lesson is passed after ${wins} in a row.` : `${did}, so the lesson is passed.`;
}
export function shortGoal(d: Drill): string {
  const family = familyIn(d);
  if (d.line) return lessonOf(d.lesson).goal;
  return d.least !== undefined ? `Checkmate in ${movesAllowed(d.least)} moves` : d.goal === "hold" ? "Hold the draw" : family ? `${d.target} moves: ${family}` : d.goal === "play" ? `${d.target} moves: find the plan` : d.goal === "win" ? lessonOf(d.lesson).goal : "Win this game";
}
function goalSaid(d: Drill): string {
  const l = lessonOf(d.lesson), family = familyIn(d), rules = `with no hint and no move taken back, ${l.wins} times in a row.${d.again ? " They have won this position before, so it doesn't count this time." : ""}`;
  if (d.line && d.again) return `${l.goal}. It is the same puzzle again, so it doesn't count towards the set.`;
  if (d.line) return `${l.goal}. It is one puzzle of a set of ${SET}, and ${SET_RIGHT} right, with no hint, pass the lesson.`;
  if (d.least !== undefined) return `${l.goal} in ${movesAllowed(d.least)} moves or fewer, ${rules}`;
  if (family) return `Play the first ${d.target} moves from the ${family}. By then have every knight and bishop out, be castled, hold the centre with a pawn, and give away less than a pawn, ${rules}`;
  if (d.goal === "play") return `Play ${d.target} moves from here and give away less than a pawn, ${rules}`;
  if (d.goal === "hold") return `Hold the draw, for ${d.target} moves at most, ${rules}`;
  return d.goal === "win" ? `${l.goal} and keep it, ${rules}` : `${l.goal}.`;
}
export function drillView(s: ChessState) {
  const d = s.drill!, l = lessonOf(d.lesson), plan = planOf(d), o = d.outcome;
  const now = d.goal === "play" && !o ? standingOf(s) : null;
  return {
    lesson: d.lesson, name: l.name, goal: goalSaid(d), idea: l.teaches, moves_made: personMoves(s),
    ...(d.least === undefined ? {} : { fewest_moves: d.least, moves_allowed: movesAllowed(d.least) }), ...(d.target ? { moves_in_all: d.target } : {}),
    ...(now ? { so_far: { ...(familyIn(d) ? { knights_and_bishops_out: now.pieces_out, castled: now.castled, pawn_in_the_centre: now.centre } : {}), given_away: pawnsSaid(now.lost_cp) } } : {}),
    ...(plan && o ? { plan: plan[3] } : {}), ...(plan && !o ? { plan_to_keep_back: plan[3] } : {}),
    ...(o ? { outcome: { counts: o.passed && !d.again, moves: o.moves, why: o.why, ...(o.lost_cp === undefined ? {} : { given_away: pawnsSaid(o.lost_cp) }), said: endSaid(d, l.wins) } } : {}),
  };
}
