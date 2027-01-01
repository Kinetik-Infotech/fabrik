import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ENDINGS_TS = fileURLToPath(new URL("../../../setup/functions/fabrik-apps/chess-endings.ts", import.meta.url));
export const POSITIONS_EACH = 150;

const FILES = "abcdefgh";
const ROOK_WAYS = [[1, 0], [-1, 0], [0, 1], [0, -1]], QUEEN_WAYS = [...ROOK_WAYS, [1, 1], [1, -1], [-1, 1], [-1, -1]];
const kingSteps = Array.from({ length: 64 }, (_, sq) => QUEEN_WAYS.flatMap(([f, r]) => {
  const file = (sq & 7) + f, rank = (sq >> 3) + r;
  return file >= 0 && file < 8 && rank >= 0 && rank < 8 ? [rank * 8 + file] : [];
}));
const nextTo = Array.from({ length: 64 }, (_, a) => Array.from({ length: 64 }, (_, b) => a === b || kingSteps[a].includes(b)));
const raysOf = (ways: number[][]) => Array.from({ length: 64 }, (_, sq) => ways.map(([f, r]) => {
  const out: number[] = [];
  for (let file = (sq & 7) + f, rank = (sq >> 3) + r; file >= 0 && file < 8 && rank >= 0 && rank < 8; file += f, rank += r) out.push(rank * 8 + file);
  return out;
}));
const RAYS = { q: raysOf(QUEEN_WAYS), r: raysOf(ROOK_WAYS) };
type Piece = keyof typeof RAYS;

const attacks = (piece: Piece, from: number, to: number, block: (sq: number) => boolean) => {
  for (const ray of RAYS[piece][from]) for (const sq of ray) {
    if (sq === to) return true;
    if (block(sq)) break;
  }
  return false;
};

export type Table = { longest: number; movesToMate: (k: number, men: number[], b: number) => number };

const turned = (flip: number, sq: number) => {
  const file = flip & 1 ? 7 - (sq & 7) : sq & 7, rank = flip & 2 ? 7 - (sq >> 3) : sq >> 3;
  return flip & 4 ? file * 8 + rank : rank * 8 + file;
};
const TURNED = Array.from({ length: 8 }, (_, flip) => Uint8Array.from({ length: 64 }, (_, sq) => turned(flip, sq)));
const CORNER = Array.from({ length: 64 }, (_, sq) => TURNED.findIndex((t) => (t[sq] & 7) < 4 && t[sq] >> 3 <= (t[sq] & 7)));
const KINGS = Array.from({ length: 64 }, (_, sq) => sq).filter((sq) => CORNER[sq] === 0);

export function solve(pieces: Piece[], captured: (k: number, left: number[], b: number) => number): Table {
  const two = pieces.length === 2, size = 64 ** (pieces.length + 2), white = new Uint8Array(size), black = new Uint8Array(size);
  const at = (k: number, p: number, q: number, b: number) => {
    const t = TURNED[CORNER[b]], x = t[p], y = two ? t[q] : 0;
    return two ? ((((t[b] * 64 + t[k]) * 64) + Math.min(x, y)) * 64) + Math.max(x, y) : (t[b] * 64 + t[k]) * 64 + x;
  };
  const answers = (k: number, p: number, q: number, b: number): number[] | null => {
    const out: number[] = [];
    let held = true;
    for (const to of kingSteps[b]) {
      if (nextTo[k][to]) continue;
      const tookP = to === p, tookQ = two && to === q, still = (sq: number) => sq === k || (!tookP && sq === p) || (two && !tookQ && sq === q);
      if (!tookP && attacks(pieces[0], p, to, still)) continue;
      if (two && !tookQ && attacks(pieces[1], q, to, still)) continue;
      held = false;
      out.push(tookP || tookQ ? captured(k, two ? [tookP ? q : p] : [], to) : white[at(k, p, q, to)]);
    }
    return held ? null : out;
  };
  const checked = (k: number, p: number, q: number, b: number) => {
    const block = (sq: number) => sq === k || sq === p || (two && sq === q);
    return attacks(pieces[0], p, b, block) || (two && attacks(pieces[1], q, b, block));
  };
  const places: number[] = [], toWin: number[] = [];
  for (const b of KINGS) for (let k = 0; k < 64; k++) {
    if (nextTo[k][b]) continue;
    for (let p = 0; p < 64; p++) for (let q = two ? p + 1 : 0; q < (two ? 64 : 1); q++) {
      if (p === k || p === b || (two && (q === k || q === b))) continue;
      const i = ((b * 64 + k) * 64 + p) * 64 + q, inCheck = checked(k, p, q, b);
      if (!inCheck) toWin.push(i);
      if (inCheck && answers(k, p, q, b) === null) black[at(k, p, q, b)] = 1;
      else places.push(i);
    }
  }
  const openWhite = Int32Array.from(toWin), openBlack = Int32Array.from(places);
  let whites = openWhite.length, blacks = openBlack.length, longest = 0;
  const wins = (k: number, p: number, q: number, b: number, round: number) => {
    const by = (next: number) => black[next] === round;
    for (const to of kingSteps[k]) if (to !== p && !(two && to === q) && !nextTo[to][b] && by(at(to, p, q, b))) return true;
    for (let n = 0; n < pieces.length; n++) for (const ray of RAYS[pieces[n]][n ? q : p]) for (const to of ray) {
      if (to === k || to === b || to === p || (two && to === q)) break;
      if (by(n ? at(k, p, to, b) : at(k, to, q, b))) return true;
    }
    return false;
  };
  for (let round = 1; ; round++) {
    let kept = 0;
    for (let n = 0; n < whites; n++) {
      const i = openWhite[n], q = i & 63, p = (i >> 6) & 63, k = (i >> 12) & 63, b = i >> 18;
      if (wins(k, p, q, b, round)) white[at(k, p, q, b)] = round;
      else openWhite[kept++] = i;
    }
    if (kept === whites) return { longest, movesToMate: (k, men, b) => white[at(k, men[0], men[1] ?? 0, b)] };
    longest = round; whites = kept; kept = 0;
    for (let n = 0; n < blacks; n++) {
      const i = openBlack[n], q = i & 63, p = (i >> 6) & 63, k = (i >> 12) & 63, b = i >> 18, after = answers(k, p, q, b);
      if (after?.every((x) => x && x <= round)) black[at(k, p, q, b)] = round + 1;
      else openBlack[kept++] = i;
    }
    blacks = kept;
  }
}

const square = (sq: number) => FILES[sq & 7] + ((sq >> 3) + 1);
function fenOf(k: number, b: number, men: number[], pieces: Piece[]): string {
  const on = new Map<number, string>([[k, "K"], [b, "k"], ...men.map((m, i) => [m, pieces[i].toUpperCase()] as [number, string])]);
  const ranks = Array.from({ length: 8 }, (_, i) => {
    let text = "", empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = on.get((7 - i) * 8 + f);
      if (!p) { empty++; continue; }
      text += (empty || "") + p; empty = 0;
    }
    return text + (empty || "");
  });
  return `${ranks.join("/")} w - - 0 1`;
}

export const ENDINGS = [
  { lesson: "two-rooks", pieces: ["r", "r"] as Piece[] },
  { lesson: "queen-and-king", pieces: ["q"] as Piece[] },
  { lesson: "rook-and-king", pieces: ["r"] as Piece[] },
];

export function dice(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function solved(): Record<string, Table> {
  const rook = solve(["r"], () => 0), queen = solve(["q"], () => 0);
  return { "two-rooks": solve(["r", "r"], rook.movesToMate), "queen-and-king": queen, "rook-and-king": rook };
}

export function positionsOf(tables = solved()): Record<string, [string, number][]> {
  const out: Record<string, [string, number][]> = {};
  for (const { lesson, pieces } of ENDINGS) {
    const t = tables[lesson], roll = dice(412), from = Math.ceil(t.longest / 2), most = Math.ceil(POSITIONS_EACH / (t.longest - from + 1));
    const some = () => Math.floor(roll() * 64), got = new Map<string, number>(), held: Record<number, number> = {};
    for (let tries = 0; got.size < POSITIONS_EACH; tries++) {
      const k = some(), b = some(), men = pieces.map(some).sort((x, y) => x - y);
      if (nextTo[k][b] || new Set([k, b, ...men]).size < men.length + 2) continue;
      const least = t.movesToMate(k, men, b);
      if (least < from || ((held[least] ?? 0) >= most && tries < 500_000)) continue;
      const fen = fenOf(k, b, men, pieces);
      if (got.has(fen)) continue;
      got.set(fen, least); held[least] = (held[least] ?? 0) + 1;
    }
    out[lesson] = [...got];
  }
  return out;
}

export const made = (positions = positionsOf()) =>
  `export const ENDINGS: Record<string, [string, number][]> = {\n${Object.entries(positions).map(([lesson, rows]) => `  ${JSON.stringify(lesson)}: [\n${rows.map((r) => `    ${JSON.stringify(r)},`).join("\n")}\n  ],`).join("\n")}\n};\n`;

if (import.meta.main) {
  writeFileSync(ENDINGS_TS, made());
  console.log(`${ENDINGS_TS} written`);
}
