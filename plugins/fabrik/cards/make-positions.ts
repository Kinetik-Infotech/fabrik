import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Chess } from "../../../setup/functions/_shared/vendor/chess.js-1.4.0/chess.js";
import { OPENINGS } from "../../../setup/functions/fabrik-apps/chess-openings.ts";
import { dice } from "./make-endings.ts";

const ENGINE = fileURLToPath(new URL("../../../setup/functions/_shared/vendor/stockfish-19.0.2/stockfish-19-lite-single.js", import.meta.url));
export const POSITIONS_TS = fileURLToPath(new URL("../../../setup/functions/fabrik-apps/chess-positions.ts", import.meta.url));
export const EACH = 60, PLANS_EACH = 10;
const WON = 500, HELD = 60, LOST = -400, LAST_LOOK_MS = 10_000, ENGINES = Number(process.env.ENGINES ?? 10);

// deno-lint-ignore no-explicit-any
type Board = any;
type Line = { cp: number; uci: string };
export type Ending = [fen: string, goal: "win" | "hold"];
export type Plan = [fen: string, cp: number, uci: string, plan: string];

const FILES = "abcdefgh";
const square = (sq: number) => FILES[sq & 7] + ((sq >> 3) + 1);
const near = (a: number, b: number) => Math.max(Math.abs((a & 7) - (b & 7)), Math.abs((a >> 3) - (b >> 3)));
const steps = Array.from({ length: 64 }, (_, a) => Array.from({ length: 64 }, (_, b) => b).filter((b) => a !== b && near(a, b) === 1));
const guards = (pawn: number, sq: number) => (sq >> 3) === (pawn >> 3) + 1 && Math.abs((sq & 7) - (pawn & 7)) === 1;

export function fenOf(men: [string, number][], turn: "w" | "b"): string {
  const on = new Map(men.map(([p, sq]) => [sq, p]));
  const ranks = Array.from({ length: 8 }, (_, i) => Array.from({ length: 8 }, (_, f) => on.get((7 - i) * 8 + f) ?? "1").join("").replace(/1+/g, (x) => String(x.length)));
  return `${ranks.join("/")} ${turn} - - 0 1`;
}
export function swapped(fen: string): string {
  const [men, turn] = fen.split(" ");
  const other = men.split("/").reverse().join("/").replace(/[a-zA-Z]/g, (p) => p === p.toUpperCase() ? p.toLowerCase() : p.toUpperCase());
  return `${other} ${turn === "w" ? "b" : "w"} - - 0 1`;
}

export type PawnTable = { white: (k: number, p: number, b: number) => boolean; black: (k: number, p: number, b: number) => boolean };
export function pawnTable(): PawnTable {
  const at = (k: number, p: number, b: number) => (k * 64 + p) * 64 + b, white = new Uint8Array(64 ** 3), black = new Uint8Array(64 ** 3);
  const places: [number, number, number][] = [];
  for (let p = 8; p < 56; p++) for (let k = 0; k < 64; k++) for (let b = 0; b < 64; b++) if (k !== p && b !== p && k !== b && near(k, b) > 1) places.push([k, p, b]);
  for (let more = true; more;) {
    more = false;
    for (const [k, p, b] of places) {
      const i = at(k, p, b);
      if (!white[i] && !guards(p, b)) {
        const up = p + 8, free = up !== k && up !== b;
        const queens = up >= 56 && free && (near(b, up) > 1 || near(k, up) === 1);
        const pushes = up < 56 && free && (black[at(k, up, b)] || (p < 16 && up + 8 !== k && up + 8 !== b && black[at(k, up + 8, b)]));
        if (queens || pushes || steps[k].some((to) => to !== p && near(to, b) > 1 && black[at(to, p, b)])) { white[i] = 1; more = true; }
      }
      if (!black[i]) {
        const moves = steps[b].filter((to) => near(to, k) > 1 && !guards(p, to));
        if (moves.length && moves.every((to) => to !== p && white[at(k, p, to)])) { black[i] = 1; more = true; }
      }
    }
  }
  return { white: (k, p, b) => !!white[at(k, p, b)], black: (k, p, b) => !!black[at(k, p, b)] };
}

const both = (fens: string[], goal: Ending[1]): Ending[] => fens.map((fen, i) => [i % 2 ? swapped(fen) : fen, goal]);

export function pawnEndings(table = pawnTable()): { queening: Ending[]; opposition: Ending[] } {
  const roll = dice(412), some = () => Math.floor(roll() * 64), queening = new Set<string>(), take = new Set<string>(), hold = new Set<string>();
  while (queening.size < EACH || take.size < EACH / 2 || hold.size < EACH / 2) {
    const k = some(), b = some(), p = 8 + Math.floor(roll() * 40);
    if (k === p || b === p || near(k, b) < 2 || guards(p, b)) continue;
    const facing = (king: number, other: number) => (king & 7) === (other & 7) && Math.abs((king >> 3) - (other >> 3)) === 2;
    if (table.white(k, p, b)) {
      const walks = steps[k].filter((to) => to !== p && near(to, b) > 1), good = walks.filter((to) => table.black(to, p, b));
      const up = p + 8, push = up < 56 && up !== k && up !== b && table.black(k, up, b), jump = p < 16 && up !== k && up !== b && up + 8 !== k && up + 8 !== b && table.black(k, up + 8, b);
      const ways = good.length + Number(push) + Number(jump), fen = fenOf([["K", k], ["P", p], ["k", b]], "w");
      if (ways === 1 && good.length === 1 && facing(good[0], b)) { if (take.size < EACH / 2) take.add(fen); }
      else if (ways <= 2 && walks.length >= 4 && near(b, p) <= 4 && queening.size < EACH) queening.add(fen);
    }
    if (!table.black(k, p, b) && hold.size < EACH / 2) {
      const walks = steps[b].filter((to) => near(to, k) > 1 && !guards(p, to)), good = walks.filter((to) => to === p || !table.white(k, p, to));
      if (walks.length >= 3 && good.length === 1 && good[0] !== p && facing(good[0], k)) hold.add(fenOf([["K", k], ["P", p], ["k", b]], "b"));
    }
  }
  return { queening: both([...queening], "win"), opposition: [...both([...take], "win"), ...both([...hold], "hold")] };
}

type Look = (fen: string, ms: number, lines: number) => Promise<Line[]>;
export function engines(n = ENGINES): { look: Look; stop: () => void } {
  const waiting: { fen: string; ms: number; lines: number; done: (l: Line[]) => void }[] = [], idle: ((job: typeof waiting[number]) => void)[] = [];
  const all = Array.from({ length: n }, () => {
    const p = spawn("node", [ENGINE], { stdio: ["pipe", "pipe", "inherit"] });
    let rest = "", found: Line[] = [], job: typeof waiting[number] | null = null;
    const run = (next: typeof waiting[number]) => { job = next; found = []; p.stdin.write(`setoption name MultiPV value ${next.lines}\nposition fen ${next.fen}\ngo movetime ${next.ms}\n`); };
    p.stdout.on("data", (d) => {
      const text = (rest + d).split("\n");
      rest = text.pop()!;
      for (const line of text) {
        const m = / multipv (\d+) score (cp|mate) (-?\d+) .*? pv (\S+)/.exec(line);
        if (m && !/bound/.test(line)) found[Number(m[1]) - 1] = { cp: m[2] === "cp" ? Number(m[3]) : Number(m[3]) > 0 ? 100_000 - Number(m[3]) : -100_000 - Number(m[3]), uci: m[4] };
        if (!line.startsWith("bestmove") || !job) continue;
        const { done } = job;
        job = null;
        done(found);
        const next = waiting.shift();
        if (next) run(next); else idle.push(run);
      }
    });
    p.stdin.write("uci\nsetoption name Hash value 64\n");
    idle.push(run);
    return p;
  });
  return {
    look: (fen, ms, lines) => new Promise((done) => { const job = { fen, ms, lines, done }, run = idle.shift(); if (run) run(job); else waiting.push(job); }),
    stop: () => all.forEach((p) => p.kill()),
  };
}

const legal = (fen: string): Board | null => {
  try { const b = new Chess(fen), other = new Chess(fen.replace(/ ([wb]) /, (_, t) => ` ${t === "w" ? "b" : "w"} `)); return other.isCheck() || b.isGameOver() ? null : b; } catch { return null; }
};
type Maker = { lesson: string; goal: Ending[1]; seed: number; draw: (roll: () => number) => string | null; first: (l: Line[]) => boolean; last: (l: Line[], b: Board) => boolean };
const spot = (roll: () => number, from = 0, to = 64) => from + Math.floor(roll() * (to - from));

export const MAKERS: Maker[] = [
  { lesson: "passed-pawn", goal: "win", seed: 1, draw: (roll) => {
    const [more, same] = roll() < 0.5 ? [[0, 1, 2], [5, 6, 7]] : [[5, 6, 7], [0, 1, 2]], men: [string, number][] = [];
    const some = (from: number[], n: number) => [...from].sort(() => roll() - 0.5).slice(0, n), three = roll() < 0.5, level = 1 + Math.floor(roll() * 2);
    for (const f of some(more, three ? 3 : 2)) men.push(["P", spot(roll, 1, 5) * 8 + f]);
    for (const f of some(more, three ? 2 : 1)) men.push(["p", spot(roll, 4, 7) * 8 + f]);
    const wing = some(same, level);
    for (const f of wing) { const at = spot(roll, 1, 4); men.push(["P", at * 8 + f], ["p", spot(roll, at + 1, 7) * 8 + f]); }
    men.push(["K", spot(roll, 1, 4) * 8 + spot(roll, 2, 6)], ["k", spot(roll, 4, 7) * 8 + spot(roll, 2, 6)]);
    if (new Set(men.map((m) => m[1])).size !== men.length) return null;
    const mine = men.filter((m) => m[0] === "P"), his = men.filter((m) => m[0] === "p");
    const passed = mine.some(([, p]) => !his.some(([, q]) => Math.abs((p & 7) - (q & 7)) < 2 && q >> 3 > p >> 3));
    return passed ? null : fenOf(men, "w");
  }, first: (l) => l.length > 3 && l[0].cp >= 250 && l[3].cp < 250, last: (l, b) => l[0].cp >= WON && l[3].cp < 200 && !b.get(l[0].uci.slice(2, 4)) },
  { lesson: "rook-in-front", goal: "win", seed: 2, draw: (roll) => {
    const f = spot(roll, 1, 7), rank = roll() < 0.7 ? 6 : 5, king = rank * 8 + 8 + f;
    const men: [string, number][] = [["P", rank * 8 + f], ["K", king], ["R", spot(roll)], ["k", spot(roll)], ["r", spot(roll)]];
    const away = Math.abs((men[3][1] & 7) - f);
    return new Set(men.map((m) => m[1])).size < 5 || away < 2 || away > 4 || near(king, men[3][1]) < 2 || near(king, men[3][1]) > 4 ? null : fenOf(men, "w");
  }, first: (l) => l.length > 3 && l[0].cp >= 250 && l[3].cp < 200, last: (l, b) => l[0].cp >= WON && l[3].cp < 200 && !b.isCheck() && !b.get(l[0].uci.slice(2, 4)) },
  { lesson: "rook-behind", goal: "hold", seed: 3, draw: (roll) => {
    const f = spot(roll, 0, 8), rank = spot(roll, 3, 6), pawn = rank * 8 + f;
    const men: [string, number][] = [["P", pawn], ["K", spot(roll)], ["R", spot(roll)], ["k", spot(roll)], ["r", spot(roll)]];
    const k = men[3][1];
    return new Set(men.map((m) => m[1])).size < 5 || near(men[1][1], k) < 2 || near(men[1][1], pawn) > 2 || Math.abs((k & 7) - f) > 2 || k >> 3 <= rank ? null : fenOf(men, "b");
  }, first: (l) => l.length > 7 && Math.abs(l[0].cp) <= 120 && l[6].cp <= -200, last: (l, b) => {
    const to = l[0].uci.slice(2, 4), pawn = (b.board().flat() as Board[]).find((p) => p?.type === "p"), up = Number(pawn.square[1]);
    return Math.abs(l[0].cp) <= HELD && l[6].cp <= LOST && !b.get(to) && b.get(l[0].uci.slice(0, 2)).type === "r" && ((to[0] === pawn.square[0] && Number(to[1]) < up) || Number(to[1]) === up + 1);
  } },
];

export async function checkedEndings(look: Look, m: Maker, each = EACH): Promise<Ending[]> {
  const roll = dice(m.seed), got = new Map<string, number>(), seen = new Set<string>(), lines = m.goal === "hold" ? 12 : 4;
  let n = 0;
  const worker = async () => {
    while (got.size < each) {
      const fen = m.draw(roll), b = fen && !seen.has(fen) ? legal(fen) : null;
      if (!fen || !b) continue;
      seen.add(fen);
      const at = n++, quick = await look(fen, 40, lines);
      if (!quick.length || !m.first(quick) || !m.last(await look(fen, 800, lines), b)) continue;
      const sure = await look(fen, LAST_LOOK_MS, lines);
      if (got.size < each && m.last(sure, b)) { got.set(fen, at); console.log(m.lesson, got.size, n, fen, sure.map((x) => `${x.uci} ${x.cp}`).join(", ")); }
    }
  };
  await Promise.all(Array.from({ length: ENGINES }, worker));
  return both([...got].sort((a, b) => a[1] - b[1]).map(([fen]) => fen), m.goal);
}

const WORTH: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const NAMES: Record<string, string> = { p: "pawn", n: "knight", b: "bishop", r: "rook", q: "queen", k: "king" };
type Man = { type: string; color: "w" | "b"; square: string };
const menOf = (b: Board): Man[] => b.board().flat().filter(Boolean);
const shade = (sq: string) => (FILES.indexOf(sq[0]) + Number(sq[1])) % 2;
const listed = (names: string[]) => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

const SEES: Record<string, (b: Board, m: Board) => string | null> = {
  "open-files": (b, m) => {
    const file = m.to[0];
    if (m.piece !== "r" || m.captured || m.from[0] === file || !["1", "8"].includes(m.to[1]) || m.from[1] !== m.to[1] || menOf(b).some((p) => p.square[0] === file && (p.type === "p" || p.color === m.color && (p.type === "r" || p.type === "q")))) return null;
    const closed = menOf(b).some((p) => p.type === "p" && p.square[0] === m.from[0]);
    const theirs = menOf(b).some((p) => (p.type === "r" || p.type === "q") && p.color !== m.color && p.square[0] === file);
    return closed ? `No pawn stands on the ${file}-file, so it is open. Put a rook on ${m.to}, ${theirs ? "to fight for the file" : "before the other side takes the file"}. Then use the file to get in among their pieces.` : null;
  },
  "weak-squares": (b, m) => {
    const rank = m.color === "w" ? Number(m.to[1]) : 9 - Number(m.to[1]), f = FILES.indexOf(m.to[0]), ahead = (sq: string) => m.color === "w" ? sq[1] > m.to[1] : sq[1] < m.to[1];
    const was = m.color === "w" ? Number(m.from[1]) : 9 - Number(m.from[1]);
    if (m.piece !== "n" || m.captured || rank < 5 || rank > 6 || was >= rank || was === 1) return null;
    const pawns = menOf(b).filter((p) => p.type === "p"), next = (sq: string) => Math.abs(FILES.indexOf(sq[0]) - f) === 1;
    const guard = pawns.find((p) => p.color === m.color && next(p.square) && Number(p.square[1]) === Number(m.to[1]) + (m.color === "w" ? -1 : 1));
    if (!guard || pawns.some((p) => p.color !== m.color && next(p.square) && ahead(p.square))) return null;
    return `None of their pawns can move up to attack ${m.to}, so it is a weak square. Put the knight there, where your pawn on ${guard.square} guards it. Then bring your other pieces to work around it.`;
  },
  "good-and-bad": (b, m) => {
    const men = menOf(b), his = men.filter((p) => p.color !== m.color), bishops = his.filter((p) => p.type === "b");
    if (!["n", "b"].includes(m.piece) || bishops.length !== 1) return null;
    const bad = bishops[0], shut = his.filter((p) => p.type === "p" && shade(p.square) === shade(bad.square)), free = his.filter((p) => p.type === "p").length - shut.length;
    const minor = (c: string) => men.filter((p) => p.color === c && (p.type === "n" || p.type === "b")), takes = m.captured === "n" || m.captured === "b";
    if (shut.length < 4 || free > 2 || minor(m.color).length > 3 || (m.captured && !takes) || m.to === bad.square) return null;
    b.move(m);
    const open = b.moves({ square: bad.square, verbose: true }) as Board[], back = (b.moves({ verbose: true }) as Board[]).some((r) => r.to === m.to), at = [FILES.indexOf(bad.square[0]), Number(bad.square[1])];
    const blocked = [[1, 1], [1, -1], [-1, 1], [-1, -1]].filter(([x, y]) => {
      for (let i = 1; ; i++) {
        const square = `${FILES[at[0] + i * x]}${at[1] + i * y}`, man = /^[a-h][1-8]$/.test(square) ? b.get(square) : null;
        if (man || !/^[a-h][1-8]$/.test(square)) return man?.type === "p" && man.color === bad.color;
      }
    }).length;
    b.undo();
    const forward = m.color === "w" ? m.to[1] > m.from[1] : m.to[1] < m.from[1];
    const forced = takes && menOf(b).some((p) => p.color === m.color && (p.type === "q" || p.type === "r") && b.attackers(p.square, bad.color).includes(m.to));
    if (open.length > 3 || !blocked || forced || (!takes && (!forward || open.some((r) => r.captured))) || (takes && !back) || (!takes && shade(m.to) === shade(bad.square))) return null;
    const why = `The bishop on ${bad.square} is their bad piece: their own pawns on ${listed(shut.map((p) => p.square).sort())} stand on its colour.`;
    return takes ? `${why} Trade your ${NAMES[m.piece]} for the ${NAMES[m.captured]} on ${m.to}, and leave them with that bishop.` : `${why} Leave it on the board, and bring your ${NAMES[m.piece]} to ${m.to}, which that bishop can't reach.`;
  },
  trades: (b, m) => {
    const sum = (c: string) => menOf(b).filter((p) => p.color === c).reduce((t, p) => t + WORTH[p.type], 0), up = sum(m.color) - sum(m.color === "w" ? "b" : "w");
    if (up < 1 || up > 3 || !m.captured || m.captured === "p" || WORTH[m.captured] !== WORTH[m.piece]) return null;
    b.move(m);
    const back = (b.moves({ verbose: true }) as Board[]).some((r) => r.to === m.to);
    b.undo();
    return back ? `You are ahead by ${up} ${up === 1 ? "point" : "points"} of material, so trade pieces and keep your pawns. Start by trading your ${NAMES[m.piece]} for the ${NAMES[m.captured]} on ${m.to}.` : null;
  },
};
export const PLAN_LESSONS = Object.keys(SEES);
export const planAt = (lesson: string, fen: string, uci: string) => { const b = new Chess(fen), m = b.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); b.undo(); return SEES[lesson](b, m); };

export const stillTrue = (all: Record<string, Plan[]>): Record<string, Plan[]> => Object.fromEntries(Object.entries(all).map(([lesson, rows]) => [lesson, rows.flatMap(([fen, cp, uci]) => {
  const plan = cp === 0 ? null : planAt(lesson, fen, uci);
  return plan ? [[fen, cp, uci, plan] as Plan] : [];
})]));

export async function plans(look: Look, kept: Record<string, Plan[]> = {}, each = PLANS_EACH): Promise<Record<string, Plan[]>> {
  const roll = dice(5), out: Record<string, Plan[]> = Object.fromEntries(PLAN_LESSONS.map((l) => [l, kept[l] ?? []])), lines = OPENINGS.filter((o) => o[2].split(" ").length >= 6 && !/Gambit|Attack, /.test(o[1]));
  const short = () => PLAN_LESSONS.filter((l) => out[l].length < each);
  const worker = async () => {
    while (short().length) {
      const b = new Chess(), careless = roll() < 0.5 ? roll() < 0.5 ? "w" : "b" : null, mine = new Set<string>();
      for (const san of lines[Math.floor(roll() * lines.length)][2].split(" ")) b.move(san);
      while (!b.isGameOver() && b.history().length < 90 && short().length) {
        const fen = b.fen(), found = await look(fen, 60, 4);
        if (!found.length || Math.abs(found[0].cp) > 700) break;
        const moveOf = (uci: string) => { const m = b.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }); b.undo(); return m; };
        const lesson = b.history().length >= 16 && !b.isCheck() ? short().find((l) => !mine.has(l) && SEES[l](b, moveOf(found[0].uci))) : undefined;
        const fits = (l: Line[]) => l.length > 2 && l[0].cp !== 0 && l[0].cp >= (lesson === "trades" ? 80 : -20) && l[0].cp <= (lesson === "trades" ? 450 : 200) && l[0].cp - l[2].cp >= 15;
        if (lesson && fits(found) && fits(await look(fen, 500, 4))) {
          const sure = await look(fen, LAST_LOOK_MS, 4), m = fits(sure) ? moveOf(sure[0].uci) : null, plan = m && SEES[lesson](b, m);
          if (plan && Math.abs(sure[0].cp - found[0].cp) <= 60 && out[lesson].length < each && !out[lesson].some((p) => p[0] === fen)) {
            mine.add(lesson);
            out[lesson].push([fen, sure[0].cp, sure[0].uci, plan]);
            console.log(lesson, out[lesson].length, fen, sure.map((x) => `${x.uci} ${x.cp}`).join(", "), plan);
          }
        }
        const loose = b.turn() === careless && roll() < 0.25, can = found.filter((l) => l.cp >= found[0].cp - (loose ? 250 : 35));
        const uci = can[loose ? can.length - 1 : Math.floor(roll() * can.length)].uci;
        b.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      }
    }
  };
  await Promise.all(Array.from({ length: ENGINES }, worker));
  return out;
}

export const made = (endings: Record<string, Ending[]>, found: Record<string, Plan[]>) => {
  const table = (rows: Record<string, unknown[]>) => `{\n${Object.entries(rows).map(([lesson, all]) => `  ${JSON.stringify(lesson)}: [\n${all.map((r) => `    ${JSON.stringify(r)},`).join("\n")}\n  ],`).join("\n")}\n}`;
  return `export const PLAYED_ENDINGS: Record<string, [fen: string, goal: "win" | "hold"][]> = ${table(endings)};\nexport const PLANS: Record<string, [fen: string, cp: number, uci: string, plan: string][]> = ${table(found)};\n`;
};

if (import.meta.main) {
  const { PLANS, PLAYED_ENDINGS } = await import("../../../setup/functions/fabrik-apps/chess-positions.ts").catch(() => ({ PLANS: {}, PLAYED_ENDINGS: {} }));
  const began = Date.now(), { look, stop } = engines(), want = process.argv[2];
  const endings = want === "plans" ? PLAYED_ENDINGS : { ...pawnEndings(), ...Object.fromEntries(await Promise.all(MAKERS.map(async (m) => [m.lesson, await checkedEndings(look, m)]))) };
  const found = want === "endings" ? PLANS : await plans(look, want === "plans" ? stillTrue(PLANS) : {});
  stop();
  writeFileSync(POSITIONS_TS, made(endings as Record<string, Ending[]>, found as Record<string, Plan[]>));
  console.log(`${POSITIONS_TS} written, ${readFileSync(POSITIONS_TS).length} bytes, ${Math.round((Date.now() - began) / 1000)} s`);
}
