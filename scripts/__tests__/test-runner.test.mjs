// scripts/test.mjs: a test run's temporary folders go when the run ends, and its exit code is kept.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

const RUNNER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "test.mjs");

/** A folder with a space in its name, holding one test file. The test makes a folder in its temporary folder, writes
 * both paths and its process id as JSON to the file WHERE names, then passes, fails, or waits. */
function testFile(t, end) {
  const dir = mkdtempSync(join(tmpdir(), "test runner "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "made.test.mjs"), where = join(dir, "where.json");
  writeFileSync(file, `import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
test("makes a folder", async () => {
  writeFileSync(process.env.WHERE, JSON.stringify({ temp: tmpdir(), made: mkdtempSync(join(tmpdir(), "made-")), pid: process.pid }));
  ${end}
});
`);
  return { dir, file, where };
}

test("a passing run exits 0, and its temporary folder and what the test made there are gone", t => {
  const { file, where } = testFile(t, "");
  assert.equal(spawnSync(process.execPath, [RUNNER, file], { env: { ...process.env, WHERE: where } }).status, 0);
  const { temp, made } = JSON.parse(readFileSync(where, "utf8"));
  assert.match(basename(temp), /^fabrik-test-/);
  assert.ok(made.startsWith(temp));
  assert.equal(existsSync(temp), false);
});

test("a failing run exits 1, and its temporary folder is gone", t => {
  const { file, where } = testFile(t, `throw new Error("fails on purpose");`);
  assert.equal(spawnSync(process.execPath, [RUNNER, file], { env: { ...process.env, WHERE: where } }).status, 1);
  assert.equal(existsSync(JSON.parse(readFileSync(where, "utf8")).temp), false);
});

for (const [name, args] of [["no files named", []], ["only options and no files", ["--test-concurrency=1"]], ["an option's value and no files", ["--test-name-pattern", "foo"]]]) test(`a run with ${name} exits 1 at once and starts no test run`, t => {
  const dir = mkdtempSync(join(tmpdir(), "test runner "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [RUNNER, ...args], { cwd: dir, env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir }, encoding: "utf8", timeout: 10_000 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Name the test files/);
  assert.doesNotMatch(run.stdout, /ℹ tests/);
  assert.deepEqual(readdirSync(dir), []);
});

/** True once the process has ended, within 5 seconds of the run's end; false if it still runs then. */
async function ended(pid) {
  for (const stop = Date.now() + 5_000; Date.now() < stop; await new Promise(r => setTimeout(r, 50))) {
    try { process.kill(pid, 0); } catch { return true; }
  }
  return false;
}

// Ctrl+C, a kill, and a closed terminal. Windows has no such signals to send.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  test(`a run stopped by ${signal} exits 1, and its temporary folder is gone`, { skip: process.platform === "win32" }, async t => {
    const { dir, file, where } = testFile(t, "await new Promise(r => setTimeout(r, 60_000));");
    const outer = mkdtempSync(join(dir, "outer-"));
    const runner = spawn(process.execPath, [RUNNER, file], { env: { ...process.env, WHERE: where, TMPDIR: outer, TMP: outer, TEMP: outer }, stdio: "ignore" });
    // writeFileSync makes the file before it writes to it, so the file may be there, empty, for a moment.
    const written = () => { try { return JSON.parse(readFileSync(where, "utf8")); } catch { return null; } };
    while (!written()) await new Promise(r => setTimeout(r, 50));
    runner.kill(signal);
    const [code] = await once(runner, "exit");
    assert.equal(code, 1);
    assert.deepEqual(readdirSync(outer), []);
    assert.ok(await ended(written().pid), "the test file's process is still running");
  });
}
