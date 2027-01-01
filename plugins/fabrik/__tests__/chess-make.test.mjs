import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENGINE_FOLDER, ENGINE_TS, made as madeEngine } from "../cards/make-chess.ts";
import { made as madeOpenings, OPENINGS_FOLDER, OPENINGS_TS } from "../cards/make-openings.ts";
import { ENGINES, madeFiles } from "../cards/make-engines.ts";

function copyOf(t, folder) {
  const dir = mkdtempSync(join(tmpdir(), "chess-make-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(folder, dir, { recursive: true });
  return dir;
}
function flipOneByte(file) {
  const bytes = readFileSync(file);
  bytes[bytes.length >> 1] ^= 0x01;
  writeFileSync(file, bytes);
}

test("make-chess.ts makes the committed chess-engine.ts from the engine's files", () => {
  assert.equal(madeEngine(), readFileSync(ENGINE_TS, "utf8"));
});

test("make-chess.ts refuses the engine when one byte of its WebAssembly changes", (t) => {
  const dir = copyOf(t, ENGINE_FOLDER);
  flipOneByte(join(dir, "stockfish-19-lite-single.wasm"));
  assert.throws(() => madeEngine(dir), /stockfish-19-lite-single\.wasm does not match SHA256SUMS/);
});

test("make-chess.ts refuses the engine when one byte of its script changes", (t) => {
  const dir = copyOf(t, ENGINE_FOLDER);
  flipOneByte(join(dir, "stockfish-19-lite-single.js"));
  assert.throws(() => madeEngine(dir), /stockfish-19-lite-single\.js does not match SHA256SUMS/);
});

test("make-chess.ts refuses a file SHA256SUMS does not list", (t) => {
  const dir = copyOf(t, ENGINE_FOLDER);
  writeFileSync(join(dir, "extra.js"), "1");
  assert.throws(() => madeEngine(dir), /extra\.js is not listed in SHA256SUMS/);
});

test("make-openings.ts makes the committed chess-openings.ts from the list", () => {
  assert.equal(madeOpenings(), readFileSync(OPENINGS_TS, "utf8"));
});

test("make-openings.ts refuses the list when one byte of a table changes", (t) => {
  const dir = copyOf(t, OPENINGS_FOLDER);
  flipOneByte(join(dir, "c.tsv"));
  assert.throws(() => madeOpenings(dir), /c\.tsv does not match SHA256SUMS/);
});

test("make-engines.ts makes the committed files.ts of the chess-engine and poker-engine functions, each holding the vendored engine's two files whole", () => {
  assert.deepEqual(ENGINES.map((e) => e.to.split("/").slice(-2).join("/")), ["chess-engine/files.ts", "poker-engine/files.ts"]);
  for (const e of ENGINES) {
    const text = readFileSync(e.to, "utf8");
    assert.equal(madeFiles(e.folders, e.files, e.notice), text);
    for (const name of e.files) {
      const kept = new RegExp(`^  ${JSON.stringify(name).replace(/[.]/g, "\\.")}: "([A-Za-z0-9+/=]+)",$`, "m").exec(text)?.[1];
      assert.ok(kept && Buffer.from(kept, "base64").equals(readFileSync(e.folders.map((f) => join(f, name)).find(existsSync))), name);
    }
  }
});

test("make-engines.ts refuses an engine when one byte of its WebAssembly changes", (t) => {
  const [chess, poker] = ENGINES;
  const dir = copyOf(t, poker.folders[0]);
  flipOneByte(join(dir, "poker_engine_bg.wasm"));
  assert.throws(() => madeFiles([dir], poker.files, poker.notice), /poker_engine_bg\.wasm does not match SHA256SUMS/);
  const other = copyOf(t, chess.folders[0]);
  flipOneByte(join(other, "stockfish-19-lite-single.wasm"));
  assert.throws(() => madeFiles([other], chess.files, chess.notice), /stockfish-19-lite-single\.wasm does not match SHA256SUMS/);
});
