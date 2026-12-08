// A change runs only the checks that cover what it changed: `sh test/stand-in/run.sh --changed` picks its stand-in
// steps with test/stand-in/steps.py, and `node scripts/test.mjs --changed` its node test files. Each case copies this
// repository as it stands into a folder of its own, makes one made-up change there, and asks both runners which checks
// they would run, against the copy as it was before the change. Neither runner runs a check here.
// Run with: node scripts/test.mjs scripts/__tests__/changed-only.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const run = (command, args, options = {}) => {
  const ran = spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  assert.equal(ran.status, 0, `${command} ${args.join(" ")}: ${ran.stdout}${ran.stderr}`);
  return ran.stdout;
};
const git = (cwd, ...args) => run("git", ["-C", cwd, "-c", "user.name=Stand In", "-c", "user.email=stand-in@example.com", ...args]);

/** A copy of this repository as it stands, committed changes, changes not committed and new files alike, committed in
 * the copy, which is the base each case's change is compared with. */
function copyOfRepository() {
  const copy = join(mkdtempSync(join(tmpdir(), "changed-only-")), "repository");
  const now = git(ROOT, "stash", "create").trim() || git(ROOT, "rev-parse", "HEAD").trim();
  git(ROOT, "clone", "-q", "--shared", "--no-checkout", ROOT, copy);
  git(copy, "checkout", "-q", now);
  for (const path of git(ROOT, "ls-files", "--others", "--exclude-standard").split("\n").filter(Boolean)) {
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    copyFileSync(join(ROOT, path), join(copy, path));
  }
  git(copy, "add", "-A");
  git(copy, "commit", "-q", "--allow-empty", "--no-verify", "-m", "the repository as it stands");
  const base = git(copy, "rev-parse", "HEAD").trim();
  // The copy's origin/main is the base, and it has no origin to fetch another from, for a runner that ignores CHANGED_BASE.
  git(copy, "remote", "remove", "origin");
  git(copy, "update-ref", "refs/remotes/origin/main", base);
  return { copy, base };
}

const { copy, base } = copyOfRepository();
const STEPS = run("sh", [join(copy, "test/stand-in/run.sh"), "--list"]).split("\n").filter(Boolean);
const env = { ...process.env, CHANGED_BASE: base };

/** The stand-in steps and the node test files each runner picks for one made-up change, made and then undone. */
function picked(path, change) {
  const file = join(copy, path);
  const before = readFileSync(file, "utf8");
  writeFileSync(file, change(before));
  try {
    const steps = run("python3", [join(copy, "test/stand-in/steps.py"), "changed", copy, ...STEPS], { env }).split("\n").filter(Boolean);
    // A runner with no --list would run the test files rather than name them, so it is not asked.
    const listed = readFileSync(join(copy, "scripts/test.mjs"), "utf8").includes("--list");
    const tests = listed ? run(process.execPath, [join(copy, "scripts/test.mjs"), "--list", "--changed"], { env }).split("\n").filter(l => /\.test\.\w+$/.test(l)) : null;
    return { steps, tests: () => tests ?? assert.fail("scripts/test.mjs has no --list, so it cannot name the test files it would run without running them") };
  } finally {
    writeFileSync(file, before);
  }
}

test("a change to one function in setup.sql runs the steps and test files that name it or a function that calls it, not every step", () => {
  const { steps, tests: listed } = picked("setup/setup.sql", text => {
    const at = text.indexOf("create or replace function fabrik.fabrik_save_term(");
    assert.ok(at >= 0, "setup.sql has no fabrik.fabrik_save_term");
    const body = text.indexOf("begin", at);
    return `${text.slice(0, body)}begin\n  -- a made-up change\n${text.slice(body + 5)}`;
  });
  // The stored checks, the steps whose files name the function or a caller, the upgrades checked against the new build,
  // and the plugin's version, which a change under setup/ raises. intake.sql calls fabrik_add_record, which saves
  // through fabrik_task.save, which calls the function.
  for (const step of ["versions", "stored-checks", "drawings", "file-search", "upgrades", "intake"]) assert.ok(steps.includes(step), `${step} is not among ${steps.join(" ")}`);
  // Steps whose files never name fabrik_save_term or a function that calls it.
  for (const step of ["claim-once", "own-records-times", "mail", "relay", "public-agent"]) assert.ok(!steps.includes(step), `${step} ran: ${steps.join(" ")}`);
  const tests = listed();
  assert.ok(tests.includes("plugins/fabrik/__tests__/skills.test.mjs"), tests.join(" "));
  assert.ok(tests.length <= 3, `${tests.length} test files: ${tests.join(" ")}`);
});

test("a change to a trigger's function in setup.sql runs the steps that write its table, though no function calls it", () => {
  // guard_version runs on each insert into fabrik.record, which every save makes, and no function names it.
  const { steps } = picked("setup/setup.sql", text => {
    const at = text.indexOf("create function fabrik_private.guard_version()");
    assert.ok(at >= 0, "setup.sql has no fabrik_private.guard_version");
    const body = text.indexOf("begin", at);
    return `${text.slice(0, body)}begin\n  -- a made-up change\n${text.slice(body + 5)}`;
  });
  for (const step of ["stored-checks", "saves-side-by-side", "sources", "upgrades"]) assert.ok(steps.includes(step), `${step} is not among ${steps.join(" ")}`);
});

test("a change to a function a step's own file calls runs that step, though only steps.map's file-named line gives it the file", () => {
  // permission-times.sql, test/stand-in/* in steps.map, times reads through fabrik_private.readable_records.
  const { steps } = picked("setup/setup.sql", text => {
    const at = text.lastIndexOf("create or replace function fabrik_private.readable_records() returns setof uuid");
    assert.ok(at >= 0, "setup.sql has no fabrik_private.readable_records()");
    const body = text.indexOf("$$\n", at) + 3;
    return `${text.slice(0, body)} -- a made-up change\n${text.slice(body)}`;
  });
  for (const step of ["permission-times", "own-records-times", "stored-checks"]) assert.ok(steps.includes(step), `${step} is not among ${steps.join(" ")}`);
});

test("a change to the runner's own lines in run.sh runs no step, and the runner's own test", () => {
  const { steps, tests: listed } = picked("test/stand-in/run.sh", text => {
    const line = '  for name in $ORDER; do ended "$name"; done';
    assert.ok(text.includes(line), "run.sh has no such runner line");
    return text.replace(line, `${line}  # a made-up change`);
  });
  assert.deepEqual(steps, []);
  const tests = listed();
  assert.ok(tests.includes("scripts/__tests__/stand-in-runner.test.mjs"), tests.join(" "));
  assert.ok(tests.length <= 2, `${tests.length} test files: ${tests.join(" ")}`);
});

test("a change to one step's part of run.sh runs that step alone", () => {
  const { steps } = picked("test/stand-in/run.sh", text => text.replace('  echo "== slack"', '  echo "== slack, a made-up change"'));
  assert.deepEqual(steps, ["slack"]);
});

test("a change to one skill runs the versions step, which checks the plugin's version, and the skills' test", () => {
  // The path is built from its parts, so this file does not name the skill, and so cover it, itself.
  const { steps, tests: listed } = picked(join("plugins/fabrik/skills", "research", "SKILL.md"), text => `${text}\nA made-up line.\n`);
  assert.deepEqual(steps, ["versions"]);
  assert.deepEqual(listed(), ["plugins/fabrik/__tests__/skills.test.mjs"]);
});
