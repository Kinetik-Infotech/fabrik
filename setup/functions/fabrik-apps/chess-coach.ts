import { Chess } from "../_shared/vendor/chess.js-1.4.0/chess.js";
import { cpFor, GOOD_ANSWER_CP, isClaudes, MATE_CP, type Score, scored } from "./chess-score.ts";
import { OPENING_PLIES, WON_CP } from "./chess-lessons.ts";
import type { ChessState, Line } from "./chess.ts";

export const ONLY_MOVE_CP = 200, RUN_LEAST = 3;
const LEVEL_CP = 30, AHEAD_CP = 100, HELD_CP = 200, PUNISHED_CP = 200, SLOWER_CP = 200, OPENING_MEN = 24, LINE_PLIES = 5;
const WORTH: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const NAMES: Record<string, string> = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
type Colour = "w" | "b";
type Whose = "my" | "your";
type Played = { color: Colour; piece: string; from: string; to: string; captured?: string; promotion?: string; san: string };
type Game = Pick<ChessState, "start_fen" | "moves" | "person_colour" | "start_lines" | "drill" | "status">;
export type Grade = "best" | "good" | "poor" | "mistake" | "blunder";

const other = (c: Colour): Colour => c === "w" ? "b" : "w";
const step = (board: any, uci: string): Played | null => {
  try { return board.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); } catch { return null; }
};
const fenBefore = (s: Game, at: number): string => at ? s.moves[at - 1].fen_after : s.start_fen;
const linesBefore = (s: Game, at: number): Line[] | undefined => at ? s.moves[at - 1].lines : s.start_lines;
const mates = (sc: Score, c: Colour) => cpFor(sc, c) >= MATE_CP / 2;
const fromBefore = (sc: Score, c: Colour) => {
  const cp = cpFor(sc, c);
  return sc.mate !== undefined ? cp > 0 ? cp - 100 : cp : Math.min(cp, MATE_CP - 100);
};
const fine = (g: Grade | null) => g === "best" || g === "good";

export function gradeOf(s: Game, at: number): Grade | null {
  const m = s.moves[at], best = linesBefore(s, at)?.[0], colour = fenBefore(s, at).split(" ")[1] as Colour;
  if (/#$/.test(m.san)) return "best";
  if (!best || !scored(m)) return null;
  if (best.uci[0] === m.uci) return "best";
  if (m.mark) return m.mark === "blunder" ? "blunder" : "mistake";
  const cost = cpFor(best, colour) - fromBefore(m, colour);
  if (cost <= 0) return "best";
  if (cost <= GOOD_ANSWER_CP || (mates(best, colour) && mates(m, colour) && cost <= SLOWER_CP) || (s.drill && mates(best, colour) && !mates(m, colour) && cpFor(m, colour) >= WON_CP)) return "good";
  return "poor";
}

const captures = (fen: string, by: Colour, from: string): Played[] => {
  const f = fen.split(" ");
  f[1] = by; f[3] = "-";
  try { return (new Chess(f.join(" ")) as any).moves({ square: from, verbose: true }).filter((m: Played) => m.captured); } catch { return []; }
};
const inDanger = (board: any, square: string): boolean => {
  const p = board.get(square), by = board.attackers(square, other(p.color)).map((q: string) => board.get(q).type);
  return p.type !== "k" && by.length > 0 && (!board.attackers(square, p.color).length || by.some((t: string) => t !== "k" && WORTH[t] < WORTH[p.type]));
};

export function didOf(fen: string, uci: string, ply: number, whose: Whose): Record<string, unknown> {
  const was: any = new Chess(fen), board: any = new Chess(fen), m = step(board, uci), theirs = whose === "my" ? "your" : "my";
  if (!m) return {};
  const home = m.color === "w" ? "1" : "8", before = new Set(captures(fen, m.color, m.from).map((x) => x.to));
  const attacked = captures(board.fen(), m.color, m.to).filter((x) => x.captured !== "k" && !before.has(x.to))
    .filter((x) => WORTH[x.captured!] > WORTH[m.promotion ?? m.piece] || !board.attackers(x.to, other(m.color)).length)
    .sort((a, b) => WORTH[b.captured!] - WORTH[a.captured!]).map((x) => `${theirs} ${NAMES[x.captured!]} on ${x.to}`);
  const early = ply <= OPENING_PLIES && was.board().flat().filter(Boolean).length >= OPENING_MEN;
  return {
    ...(board.isCheckmate() ? { checkmate: true } : board.inCheck() ? { gives_check: true } : {}),
    ...(m.captured ? { takes: `${theirs} ${NAMES[m.captured]}` } : {}), ...(m.promotion ? { promotes_to: NAMES[m.promotion] } : {}),
    ...(attacked.length ? { attacks: [...new Set(attacked)].slice(0, 2) } : {}),
    ...(m.piece !== "k" && inDanger(was, m.from) && !inDanger(board, m.to) ? { moves_out_of_danger: `${whose} ${NAMES[m.piece]}` } : {}),
    ...(early && /^O-O/.test(m.san) ? { castles: true } : {}),
    ...(early && (m.piece === "n" || m.piece === "b") && m.from[1] === home && m.to[1] !== home ? { brings_out: `${whose} ${NAMES[m.piece]}` } : {}),
    ...(early && m.piece === "p" && /^[de][45]$/.test(m.to) ? { takes_the_centre: true } : {}),
  };
}

function piecesWon(fen: string, line: string[], colour: Colour): { wins: string[]; loses: string[]; net: number } {
  const board = new Chess(fen), wins: string[] = [], loses: string[] = [];
  let net = 0;
  for (const [i, uci] of line.entries()) {
    const m = step(board, uci);
    if (!m || (i >= LINE_PLIES && !m.captured)) break;
    if (!m.captured) continue;
    (m.color === colour ? wins : loses).push(NAMES[m.captured]);
    net += m.color === colour ? WORTH[m.captured] : -WORTH[m.captured];
  }
  return { wins, loses, net };
}

export function runOf(s: Game, at: number): number {
  let run = 0;
  for (let i = at; i >= 0; i--) {
    if (isClaudes(s.moves[i]) || new Chess(fenBefore(s, i)).moves().length === 1) continue;
    if (!fine(gradeOf(s, i))) break;
    run++;
  }
  return run;
}
const worthSaying = (run: number) => run === RUN_LEAST || (run > 0 && run % 5 === 0);

export function stillThere(s: Game, at: number): boolean {
  const best = linesBefore(s, at)?.[0], answer = s.moves[at + 1];
  if (!best || s.status !== "playing" || !isClaudes(answer) || !step(new Chess(answer.fen_after), best.uci[0])) return false;
  const you: Colour = s.person_colour === "white" ? "w" : "b";
  return !scored(answer) || !!answer.lines?.some((l) => l.uci[0] === best.uci[0]) || cpFor(answer, you) >= cpFor(best, you) - GOOD_ANSWER_CP;
}

export function chanceStands(s: Game, at: number): boolean {
  const best = linesBefore(s, at)?.[0], answer = s.moves[at + 1];
  if (!best || s.status !== "playing" || !isClaudes(answer)) return false;
  if (!scored(answer)) return true;
  const you: Colour = s.person_colour === "white" ? "w" : "b", now = answer.lines?.[0] ?? answer;
  return mates(best, you) ? mates(now, you) : stillThere(s, at) || cpFor(now, you) >= cpFor(best, you) - GOOD_ANSWER_CP;
}

export function answerToScore(s: Game): boolean {
  const at = s.moves.length - 2, answer = s.moves[at + 1];
  if (at < 0 || s.status !== "playing" || !isClaudes(answer) || scored(answer) || isClaudes(s.moves[at])) return false;
  const grade = gradeOf(s, at);
  return !!grade && !fine(grade);
}

const without = (pieces: string[], taken: string[]): string[] => {
  const left = [...taken];
  return pieces.filter((p) => { const i = left.indexOf(p); if (i >= 0) left.splice(i, 1); return i < 0; });
};

function foundBy(s: Game, at: number, you: Colour): Record<string, unknown> {
  const m = s.moves[at], [best, second] = linesBefore(s, at)!, answered = isClaudes(s.moves[at - 1]) ? s.moves[at - 1] : null;
  const prior = answered && at >= 2 ? s.moves[at - 2] : null, earlier = answered ? linesBefore(s, at - 1)?.[0] : undefined;
  if (mates(m, you)) return {};
  const retakes = !!answered && answered.san.includes("x") && answered.uci.slice(2, 4) === m.uci.slice(2, 4);
  const holds = cpFor(best, you) >= -LEVEL_CP || (cpFor(best, you) >= -HELD_CP && !!prior && scored(prior) && cpFor(prior, you) - cpFor(best, you) <= GOOD_ANSWER_CP);
  const alone = best.uci[0] === m.uci && !!second && cpFor(best, you) - cpFor(second, you) >= ONLY_MOVE_CP && cpFor(second, you) <= -AHEAD_CP;
  return {
    ...(holds && alone && !retakes ? { only_move: true } : {}),
    ...(earlier && !mates(earlier, you) && cpFor(best, you) - cpFor(earlier, you) >= PUNISHED_CP ? { answers_my_mistake: answered!.san } : {}),
  };
}

function missedBy(s: Game, at: number, you: Colour): Record<string, unknown> {
  const m = s.moves[at], best = linesBefore(s, at)![0], fen = fenBefore(s, at);
  if (chanceStands(s, at)) return {};
  if (mates(best, you)) return mates(m, you) ? {} : { forced_mate: best.mate !== undefined ? `mate in ${Math.abs(best.mate)}` : "checkmate" };
  const would = piecesWon(fen, best.uci, you), did = piecesWon(fen, [m.uci, ...(m.lines?.[0]?.uci ?? [])], you), more = would.net - did.net;
  if (would.net <= 0 || more <= 0 || cpFor(best, you) - cpFor(m, you) < more * AHEAD_CP / 2) return {};
  const wins = without(would.wins, did.wins), loses = without(would.loses, did.loses);
  return wins.length ? { wins: wins.map((p) => `my ${p}`), ...(loses.length ? { in_exchange_for: loses.map((p) => `your ${p}`) } : {}) } : {};
}

export function factsOf(s: Game, at: number): Record<string, unknown> | null {
  const m = s.moves[at];
  if (!m || isClaudes(m)) return null;
  const you: Colour = s.person_colour === "white" ? "w" : "b", fen = fenBefore(s, at), answer = s.moves[at + 1];
  const forced = new Chess(fen).moves().length === 1, grade = forced ? null : gradeOf(s, at);
  const found = fine(grade) ? foundBy(s, at, you) : {}, missed = grade && !fine(grade) ? missedBy(s, at, you) : {}, run = fine(grade) ? runOf(s, at) : 0;
  return {
    ...(forced ? { forced: true } : { grade }), did: didOf(fen, m.uci, at + 1, "your"),
    ...(Object.keys(found).length ? { found } : {}), ...(Object.keys(missed).length ? { missed } : {}), ...(worthSaying(run) ? { good_moves_in_a_row: run } : {}),
    ...(isClaudes(answer) ? { my_answer: { move: answer.san, did: didOf(m.fen_after, answer.uci, at + 2, "my") } } : {}),
  };
}
