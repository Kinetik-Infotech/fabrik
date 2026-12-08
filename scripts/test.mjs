#!/usr/bin/env node
// Runs `node --test` on the files given, inside a temporary folder of the run's own:
//
//   node scripts/test.mjs <test files>
//   node scripts/test.mjs --changed            the test files that cover the files changed against origin/main
//   node scripts/test.mjs --changed --list     names them, and runs nothing
//
// --changed takes the files committed on this branch since it left origin/main, changed and not committed, or new, and
// runs only the test files that cover them, as scripts/covers.mjs says: a test file that imports a changed file, names
// its path or file name, or does either for a file that imports it. A changed file no test file covers is in a line of
// test/tests.map, or the run fails naming it. Other options, such as --test-reporter=tap, go on to node --test.
//
// The run's tests, and every program they start, make their temporary folders and files there: TMPDIR, TMP and TEMP
// all name it. The folder is removed when the run ends, whether the tests pass, fail or are stopped by Ctrl+C,
// SIGTERM or the terminal closing. The exit code is the test run's.
import process from "node:process";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { changedFiles, covering, index, mapProblems } from "./covers.mjs";

// With no files, `node --test` would look for test files itself, and its search takes this script, named test.mjs,
// for one. It would then run this script with no files again, without end: a new test run, and its browsers, every
// few seconds. So the runner needs the files named, and stops before starting anything when none are. An argument names
// a file when it is a path that exists or a glob pattern. Options name none, and neither does an option's value, such
// as foo in --test-name-pattern foo.
let args = process.argv.slice(2);
if (args.includes("--changed")) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const list = args.includes("--list");
  args = args.filter(a => a !== "--changed" && a !== "--list");
  const idx = index(root);
  // A deleted file stays in: a test file that names it, or its line of test/tests.map, still covers it.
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

// NODE_TEST_CONTEXT, set when the runner is itself started by a test, would make the run report to that test's runner.
const { NODE_TEST_CONTEXT, ...env } = process.env;
const run = spawn(process.execPath, ["--test", ...args], {
  stdio: "inherit",
  env: { ...env, TMPDIR: folder, TMP: folder, TEMP: folder },
});
// The runner passes a stop on to the test run, waits for it to end, then removes the folder. SIGHUP comes when the
// terminal closes. node --test ends its test files' processes on SIGINT and SIGTERM, but leaves them running on
// SIGHUP, so SIGHUP goes on as SIGTERM. On Windows, Ctrl+C reaches the test run from the console itself.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => { if (process.platform !== "win32") run.kill(signal === "SIGHUP" ? "SIGTERM" : signal); });
}
run.on("error", err => { remove(); console.error(err.message); process.exit(1); });
run.on("exit", code => { remove(); process.exit(code ?? 1); });
