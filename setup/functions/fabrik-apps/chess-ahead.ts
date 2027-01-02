import { z } from "npm:zod@4.3.6";
import { Chess } from "../_shared/vendor/chess.js-1.4.0/chess.js";
import { cpFor, isClaudes, type Score } from "./chess-score.ts";
import type { ChessState, Line } from "./chess.ts";

export const TRIED_MOST = 6;
const ANSWERS_MOST = 3, PLIES_AFTER = 5;
const UCI = z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/);
const scoreArg = { score_cp: z.number().int().min(-100_000).max(100_000).optional(), mate: z.number().int().min(-500).max(500).optional() };
const line = z.object({ uci: z.array(UCI).min(1).max(8), ...scoreArg });
export const aheadAnswers = z.array(line.extend({ lines: z.array(line).max(ANSWERS_MOST) })).min(1).max(ANSWERS_MOST);
export type Answers = z.infer<typeof aheadAnswers>;
const storedAhead = z.object({
  id: z.string().max(40), at: z.string().max(40), moves: z.number().int().min(0).max(2000), sides: z.number().int().min(0).max(500),
  from: z.number().int().min(0).max(2000), uci: z.array(UCI).min(1).max(TRIED_MOST), answers: aheadAnswers.optional(),
});
export type Ahead = z.infer<typeof storedAhead>;
type Game = Pick<ChessState, "start_fen" | "moves">;

const step = (board: any, uci: string): any => {
  try { return board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); } catch { return null; }
};
export function boardAhead(s: Game, from: number, uci: string[] = []): any {
  const board = new Chess(s.start_fen);
  for (const u of [...s.moves.slice(0, from).map((m) => m.uci), ...uci]) step(board, u);
  return board;
}
export function aheadOf(payload: Record<string, any> | undefined, s: ChessState): Ahead | null {
  const a = storedAhead.safeParse(payload?.properties?.chess_ahead);
  return a.success && a.data.moves === s.moves.length && a.data.sides === s.side_lines.length ? a.data : null;
}
export function startedLater(s: Game, from: number, uci: string[]): { from: number; uci: string[] } {
  while (uci.length > 1 && s.moves[from]?.uci === uci[0]) { from++; uci = uci.slice(1); }
  return { from, uci };
}
export function playable(fen: string, answers: Answers): boolean {
  return answers.every((a) => {
    const board = new Chess(fen);
    return !!step(board, a.uci[0]) && a.lines.every((l) => !!step(new Chess(board.fen()), l.uci[0]));
  });
}

export function savedAnswers(s: Game, from: number, uci: string[]): Answers | null {
  for (let played = s.moves[from]?.uci === uci[0] && uci.length === 1 ? 1 : 0; played >= 0; played--) {
    const rest = uci.slice(played), lines = s.moves[from + played - 1]?.lines ?? [];
    const found = lines.filter((l) => l.uci.length > rest.length && rest.every((u, i) => l.uci[i] === u)).map((l) => ({ ...l, uci: l.uci.slice(rest.length), lines: [] }));
    if (found.length) return found;
  }
  return null;
}

export const endedSaid = (board: any): string | null => !board.isGameOver() ? null : board.isCheckmate() ? "Checkmate." : board.isStalemate() ? "Stalemate, a draw." : "A draw.";
export const placed = (board: any): string => board.fen().split(" ").slice(0, 4).join(" ");
function kept(board: any, moves: string[], hidden: { at: string; best?: string; colour: "w" | "b" } | null): any[] {
  const out: any[] = [];
  for (const uci of moves) {
    if (hidden && (placed(board) === hidden.at || (board.turn() === hidden.colour && uci === hidden.best))) break;
    const m = step(board, uci);
    if (!m || (out.length >= PLIES_AFTER && !m.captured)) break;
    out.push(m);
  }
  return out;
}

export type LineAhead = Score & { san: string[]; taken: { w: string[]; b: string[] }; over: string | null };
export type AnswerAhead = Score & { san: string; over: string | null; lines: LineAhead[] };
export function treeOf(s: Pick<ChessState, "start_fen" | "moves" | "person_colour">, from: number, uci: string[], answers: Answers, hide: boolean): { score: Score; answers: AnswerAhead[] } {
  const start = boardAhead(s, from, uci), fen = start.fen(), side = start.turn() as "w" | "b";
  const last = s.moves[s.moves.length - 1], hidden = hide ? { at: placed(boardAhead(s, s.moves.length)), best: isClaudes(last) ? last?.lines?.[0]?.uci[0] : undefined, colour: s.person_colour === "white" ? "w" as const : "b" as const } : null;
  const tried = start.history({ verbose: true }).slice(from), score = ({ score_cp, mate }: Score): Score => mate === undefined ? { score_cp: score_cp ?? 0 } : { mate };
  const best = [...answers].sort((a, b) => cpFor(b, side) - cpFor(a, side));
  return {
    score: score(best[0]),
    answers: best.flatMap((a) => {
      const first = kept(new Chess(fen), a.uci.slice(0, 1), hidden)[0];
      if (!first) return [];
      const lines = (a.lines.length ? a.lines.map((l) => ({ score: score(l), moves: [a.uci[0], ...l.uci] })) : [{ score: score(a), moves: a.uci }]).map((l) => {
        const board = new Chess(fen), moves = kept(board, l.moves, hidden), taken = { w: [] as string[], b: [] as string[] };
        for (const m of [...tried, ...moves]) if (m.captured) taken[m.color === "w" ? "b" as const : "w" as const].push(m.captured);
        return { ...l.score, san: moves.map((m: any) => m.san), taken, over: endedSaid(board) };
      });
      const after = new Chess(fen);
      step(after, a.uci[0]);
      return [{ ...score(a), san: first.san, over: endedSaid(after), lines }];
    }),
  };
}
