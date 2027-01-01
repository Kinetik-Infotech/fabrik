import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Chess } from "../../../setup/functions/_shared/vendor/chess.js-1.4.0/chess.js";
import { checkedFiles } from "./make-chess.ts";

export const PUZZLES_FOLDER = fileURLToPath(new URL("../../../setup/functions/_shared/vendor/lichess-puzzles/", import.meta.url));
export const PUZZLES_TS = fileURLToPath(new URL("../../../setup/functions/fabrik-apps/chess-puzzles.ts", import.meta.url));
export const PUZZLES_FILE = "puzzles.json";
export const EACH = 558, LOWEST = 400, HIGHEST = 2200, BAND = 200;

export const THEMES: [theme: string, lesson: string][] = [
  ["smotheredMate", "smothered-mate"], ["backRankMate", "back-rank-mate"], ["mateIn3", "mate-in-three"], ["mateIn2", "mate-in-two"],
  ["skewer", "skewers"], ["pin", "pins"], ["fork", "forks"], ["discoveredAttack", "discovered-attacks"], ["hangingPiece", "hanging-pieces"],
];
const MATES = new Set(["smothered-mate", "back-rank-mate", "mate-in-three", "mate-in-two"]);
const MOVES: Record<string, number> = { "mate-in-two": 2, "mate-in-three": 3 };
export type Puzzle = [id: string, fen: string, moves: string, rating: number];

const idOf = (fen: string) => createHash("sha256").update(fen).digest("base64url").slice(0, 8);
export function lessonIn(themes: string): string | null {
  const all = new Set(themes.split(" ")), found = THEMES.find(([t]) => all.has(t))?.[1] ?? null;
  return found && !MATES.has(found) && all.has("mate") ? null : found;
}
export function sound(lesson: string, [, fen, moves]: Puzzle): boolean {
  const list = moves.split(" "), own = list.length / 2;
  if (!Number.isInteger(own) || own < 1 || own > 3 || (MOVES[lesson] && own !== MOVES[lesson])) return false;
  const b = new Chess(fen);
  try { for (const u of list) { if (b.isGameOver()) return false; b.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); } } catch { return false; }
  return !MATES.has(lesson) || b.isCheckmate();
}

export async function chosen(lines: AsyncIterable<string>, each = EACH): Promise<Record<string, Puzzle[]>> {
  const bands = (HIGHEST - LOWEST) / BAND, pool = new Map<string, Puzzle[][]>(THEMES.map(([, l]) => [l, Array.from({ length: bands }, () => [])]));
  for await (const line of lines) {
    const [, fen, moves, rating, deviation, popularity, plays, themes] = line.split(",", 8), r = Number(rating);
    if (!(r >= LOWEST && r < HIGHEST) || Number(deviation) > 90 || Number(popularity) < 90 || Number(plays) < 500) continue;
    const lesson = lessonIn(themes);
    if (lesson) pool.get(lesson)![Math.floor((r - LOWEST) / BAND)].push([idOf(fen), fen, moves, r]);
  }
  const out: Record<string, Puzzle[]> = {};
  for (const [, lesson] of [...THEMES].reverse()) {
    const rows = pool.get(lesson)!.map((b) => b.sort((x, y) => x[0] < y[0] ? -1 : 1)), got: Puzzle[] = [], at = rows.map(() => 0);
    for (let more = true; more && got.length < each;) {
      more = false;
      for (const [i, band] of rows.entries()) {
        while (at[i] < band.length && !sound(lesson, band[at[i]])) at[i]++;
        if (at[i] < band.length && got.length < each) { got.push(band[at[i]++]); more = true; }
      }
    }
    out[lesson] = got.sort((a, b) => a[3] - b[3] || (a[0] < b[0] ? -1 : 1));
  }
  return out;
}

export const written = (all: Record<string, Puzzle[]>) => `{\n${Object.entries(all).map(([lesson, rows]) => `${JSON.stringify(lesson)}: [\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]`).join(",\n")}\n}\n`;
export function made(folder = PUZZLES_FOLDER): string {
  const bytes = checkedFiles(folder).get(PUZZLES_FILE);
  if (!bytes) throw new Error(`${folder} holds no ${PUZZLES_FILE}.`);
  return `export const PUZZLES = { name: ${JSON.stringify(PUZZLES_FILE)}, bytes: ${bytes.length}, sha256: ${JSON.stringify(createHash("sha256").update(bytes).digest("hex"))} };\n`;
}

if (import.meta.main) {
  if (process.argv[2] === "choose") {
    const all = await chosen(createInterface({ input: process.stdin })), sums = `${PUZZLES_FOLDER}SHA256SUMS`, text = written(all);
    writeFileSync(`${PUZZLES_FOLDER}${PUZZLES_FILE}`, text);
    const others = existsSync(sums) ? readFileSync(sums, "utf8").split("\n").filter((l) => l && !l.endsWith(`  ${PUZZLES_FILE}`)) : [];
    writeFileSync(sums, `${[...others, `${createHash("sha256").update(text).digest("hex")}  ${PUZZLES_FILE}`].join("\n")}\n`);
    for (const [lesson, rows] of Object.entries(all)) console.log(lesson, rows.length, rows[0]?.[3], rows[rows.length - 1]?.[3]);
  }
  writeFileSync(PUZZLES_TS, made());
  console.log(`${PUZZLES_TS} written`);
}
