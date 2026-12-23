import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkedFiles } from "./make-chess.ts";
import { Chess } from "../../../setup/functions/_shared/vendor/chess.js-1.4.0/chess.js";

export const positionKey = (fen: string) => fen.split(" ").slice(0, 3).join(" ");

export const OPENINGS_FOLDER = fileURLToPath(new URL("../../../setup/functions/_shared/vendor/chess-openings/", import.meta.url));
export const OPENINGS_TS = fileURLToPath(new URL("../../../setup/functions/fabrik-apps/chess-openings.ts", import.meta.url));
const TABLES = ["a.tsv", "b.tsv", "c.tsv", "d.tsv", "e.tsv"];

export function openingsOf(folder = OPENINGS_FOLDER): [string, string, string, string][] {
  const files = checkedFiles(folder);
  const rows: [string, string, string, string][] = [];
  for (const table of TABLES) {
    const text = files.get(table)?.toString("utf8");
    if (text === undefined) throw new Error(`${folder} holds no ${table}.`);
    const [head, ...lines] = text.split("\n");
    if (head.trim() !== "eco\tname\tpgn") throw new Error(`${table}'s first line is not eco, name and pgn.`);
    for (const line of lines) {
      if (!line.trim()) continue;
      const [code, name, pgn] = line.split("\t");
      if (!/^[A-E]\d\d$/.test(code ?? "") || !name || !pgn) throw new Error(`${table} has a row that is not a code, a name and moves: ${line}`);
      const moves = pgn.replace(/\d+\.(\.\.)?\s*/g, "").trim().replace(/\s+/g, " ");
      const board = new Chess();
      for (const san of moves.split(" ")) {
        try { board.move(san); } catch { throw new Error(`${table} has a row whose moves are not legal: ${line}`); }
      }
      rows.push([code, name, moves, positionKey(board.fen())]);
    }
  }
  return rows;
}

export function made(folder = OPENINGS_FOLDER): string {
  const rows = openingsOf(folder);
  return `// The list of openings is in the public domain, under CC0 1.0.
export const OPENINGS: [string, string, string, string][] = [
${rows.map((r) => `  ${JSON.stringify(r)},`).join("\n")}
];
`;
}

if (import.meta.main) {
  writeFileSync(OPENINGS_TS, made());
  console.log(`${OPENINGS_TS} written`);
}
