import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PUZZLES_FILE, PUZZLES_FOLDER } from "./make-puzzles.ts";
import { checkedFiles, ENGINE_FOLDER, ENGINE_JS_FILE, ENGINE_WASM_FILE } from "./make-chess.ts";

const functions = (name: string) => fileURLToPath(new URL(`../../../setup/functions/${name}`, import.meta.url));

export const ENGINES = [
  { folders: [ENGINE_FOLDER, PUZZLES_FOLDER], files: [ENGINE_JS_FILE, ENGINE_WASM_FILE, PUZZLES_FILE], to: functions("chess-engine/files.ts"),
    notice: "// Stockfish is under the GNU GPL version 3: see _shared/vendor/stockfish-19.0.2/Copying.txt and SOURCE. The puzzles are in the public domain: see _shared/vendor/lichess-puzzles/COPYING.txt and SOURCE." },
  { folders: [functions("_shared/vendor/rs_poker-5.0.0/")], files: ["poker_engine.js", "poker_engine_bg.wasm"], to: functions("poker-engine/files.ts"),
    notice: "// rs_poker 5.0.0 is under the Apache License 2.0: see _shared/vendor/rs_poker-5.0.0/LICENSE and THIRD-PARTY-NOTICES." },
];

export function madeFiles(folders: string[], names: string[], notice: string): string {
  const files = new Map(folders.flatMap((f) => [...checkedFiles(f)]));
  const rows = names.map((name) => {
    const bytes = files.get(name);
    if (!bytes) throw new Error(`${folders.join(" and ")} holds no ${name}.`);
    return `  ${JSON.stringify(name)}: ${JSON.stringify(bytes.toString("base64"))},\n`;
  });
  return `${notice}\nexport const FILES: Record<string, string> = {\n${rows.join("")}};\n`;
}

if (import.meta.main) {
  for (const e of ENGINES) {
    writeFileSync(e.to, madeFiles(e.folders, e.files, e.notice));
    console.log(`${e.to} written`);
  }
}
