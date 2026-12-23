import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ENGINE_FOLDER = fileURLToPath(new URL("../../../setup/functions/_shared/vendor/stockfish-19.0.2/", import.meta.url));
export const ENGINE_TS = fileURLToPath(new URL("../../../setup/functions/fabrik-apps/chess-engine.ts", import.meta.url));
export const ENGINE_JS_FILE = "stockfish-19-lite-single.js";
export const ENGINE_WASM_FILE = "stockfish-19-lite-single.wasm";
export const PART_CHARS = 512 * 1024;

export function checkedFiles(folder: string): Map<string, Buffer> {
  const sums = new Map<string, string>();
  for (const line of readFileSync(`${folder}/SHA256SUMS`, "utf8").split("\n")) {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
    if (m) sums.set(m[2], m[1]);
  }
  const files = new Map<string, Buffer>();
  for (const name of readdirSync(folder).filter((n) => n !== "SHA256SUMS").sort()) {
    const want = sums.get(name);
    if (!want) throw new Error(`${folder}/${name} is not listed in SHA256SUMS. List it there, with its SHA-256 hash, before it is used.`);
    const bytes = readFileSync(`${folder}/${name}`);
    const got = createHash("sha256").update(bytes).digest("hex");
    if (got !== want) throw new Error(`${folder}/${name} does not match SHA256SUMS: its SHA-256 hash is ${got}, and SHA256SUMS says ${want}.`);
    files.set(name, bytes);
  }
  for (const name of sums.keys()) if (!files.has(name)) throw new Error(`${folder}/${name} is listed in SHA256SUMS but is missing.`);
  return files;
}

export const ENGINE_SOURCE = "https://unpkg.com/stockfish@19.0.2/bin/";

export function made(folder = ENGINE_FOLDER): string {
  const files = checkedFiles(folder);
  const js = files.get(ENGINE_JS_FILE), wasm = files.get(ENGINE_WASM_FILE);
  if (!js || !wasm) throw new Error(`${folder} holds no ${!js ? ENGINE_JS_FILE : ENGINE_WASM_FILE}.`);
  const file = (name: string, bytes: Buffer) => `{ name: ${JSON.stringify(name)}, bytes: ${bytes.length}, sha256: ${JSON.stringify(createHash("sha256").update(bytes).digest("hex"))} }`;
  return `// Stockfish is under the GNU GPL version 3: see that folder's Copying.txt and SOURCE.
export const ENGINE_SOURCE = ${JSON.stringify(ENGINE_SOURCE)};
export const ENGINE_JS = ${file(ENGINE_JS_FILE, js)};
export const ENGINE_WASM = ${file(ENGINE_WASM_FILE, wasm)};
export const PART_CHARS = ${PART_CHARS};
`;
}

if (import.meta.main) {
  writeFileSync(ENGINE_TS, made());
  console.log(`${ENGINE_TS} written`);
}
