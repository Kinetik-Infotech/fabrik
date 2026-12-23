#!/usr/bin/env node
import process from "node:process";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { changedFiles, covering, index, mapProblems } from "./covers.mjs";

let args = process.argv.slice(2);
if (args.includes("--changed")) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const list = args.includes("--list");
  args = args.filter(a => a !== "--changed" && a !== "--list");
  const idx = index(root);
  const changed = changedFiles(root);
  const { covered, uncovered } = covering(idx, changed);
  const problems = [...mapProblems(idx), ...uncovered.map(f => `${f} is named by no test file and is in no line of test/tests.map. Add the test files that cover it, or none.`)];
  if (problems.length) { for (const p of problems) console.error(`FAIL ${p}`); process.exit(1); }
  const tests = [...new Set([...covered.values()].flatMap(s => [...s]))].sort();
  if (list) { for (const t of tests) console.log(t); process.exit(0); }
  if (!tests.length) { console.log("ok - no test file covers the files changed against origin/main, so none runs"); process.exit(0); }
  console.log(`== the test files that cover the files changed against origin/main: ${tests.join(" ")}`);
  args = [...args, ...tests.map(t => join(root, t))];
}
const names = arg => !arg.startsWith("-") && (existsSync(arg) || /[*?[{]/.test(arg));
if (!args.some(names)) {
  console.error("Name the test files or folders to run, as in: node scripts/test.mjs plugins/fabrik/__tests__/");
  process.exit(1);
}

const folder = mkdtempSync(join(tmpdir(), "fabrik-test-"));
const remove = () => {
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 5 }); }
  catch (err) { console.error(`The run's temporary folder ${folder} could not be removed: ${err.message}`); }
};

const { NODE_TEST_CONTEXT, ...env } = process.env;
const run = spawn(process.execPath, ["--test", ...args], {
  stdio: "inherit",
  env: { ...env, TMPDIR: folder, TMP: folder, TEMP: folder },
});
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => { if (process.platform !== "win32") run.kill(signal === "SIGHUP" ? "SIGTERM" : signal); });
}
run.on("error", err => { remove(); console.error(err.message); process.exit(1); });
run.on("exit", code => { remove(); process.exit(code ?? 1); });
