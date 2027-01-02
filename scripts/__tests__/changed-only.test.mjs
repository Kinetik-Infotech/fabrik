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
  git(copy, "remote", "remove", "origin");
  git(copy, "update-ref", "refs/remotes/origin/main", base);
  return { copy, base };
}

const { copy, base } = copyOfRepository();
const STEPS = run("sh", [join(copy, "test/stand-in/run.sh"), "--list"]).split("\n").filter(Boolean);
const env = { ...process.env, CHANGED_BASE: base };

function picked(path, change) {
  const file = join(copy, path);
  const before = readFileSync(file, "utf8");
  writeFileSync(file, change(before));
  try {
    const steps = run("python3", [join(copy, "test/stand-in/steps.py"), "changed", copy, ...STEPS], { env }).split("\n").filter(Boolean);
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
  for (const step of ["versions", "stored-checks", "drawings", "file-search", "upgrades", "intake"]) assert.ok(steps.includes(step), `${step} is not among ${steps.join(" ")}`);
  for (const step of ["claim-once", "own-records-times", "mail", "relay", "public-agent"]) assert.ok(!steps.includes(step), `${step} ran: ${steps.join(" ")}`);
  const tests = listed();
  assert.ok(tests.includes("plugins/fabrik/__tests__/skills.test.mjs"), tests.join(" "));
  assert.ok(tests.length <= 3, `${tests.length} test files: ${tests.join(" ")}`);
});

test("a change to a trigger's function in setup.sql runs the steps that write its table, though no function calls it", () => {
  const { steps } = picked("setup/setup.sql", text => {
    const at = text.indexOf("create function fabrik_private.guard_version()");
    assert.ok(at >= 0, "setup.sql has no fabrik_private.guard_version");
    const body = text.indexOf("begin", at);
    return `${text.slice(0, body)}begin\n  -- a made-up change\n${text.slice(body + 5)}`;
  });
  for (const step of ["stored-checks", "saves-side-by-side", "sources", "upgrades"]) assert.ok(steps.includes(step), `${step} is not among ${steps.join(" ")}`);
});

test("a change to a function a step's own file calls runs that step, though only steps.map's file-named line gives it the file", () => {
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
  const { steps, tests: listed } = picked(join("plugins/fabrik/skills", "research", "SKILL.md"), text => `${text}\nA made-up line.\n`);
  assert.deepEqual(steps, ["versions"]);
  assert.deepEqual(listed(), ["plugins/fabrik/__tests__/skills.test.mjs"]);
});

const file = (folder, name, type) => `${folder}/${name}.${type}`;

test("a change to chess runs the chess steps and the card's test, and no other feature's", () => {
  const code = picked(file("setup/functions/fabrik-apps", "chess", "ts"), text => `${text}\nexport const madeUp = 1;\n`);
  assert.deepEqual(code.steps, ["versions", "chess", "chess-lessons", "chess-ahead", "chess-coach"]);
  const card = picked(file("plugins/fabrik/cards", "chess", "html"), text => `${text}\n`);
  assert.deepEqual(card.steps, ["versions", "chess"]);
  assert.deepEqual(card.tests(), [file("plugins/fabrik/__tests__", "chess-card", "test.mjs")]);
});

test("a file rebuilt from others runs only the check that it is up to date", () => {
  for (const [path, check] of [
    [file("setup/functions/fabrik-apps", "card", "ts"), "update"],
    [file("setup/functions/fabrik-apps", "guides", "ts"), "skills"],
    [file("setup/functions/fabrik-apps", "skills", "ts"), "skills"],
    [file("setup/content", "content", "json"), "update"],
    [file("setup/functions", "FUNCTIONS", "sha256"), "update"],
  ]) {
    const { steps, tests } = picked(path, text => `${text}\n`);
    assert.deepEqual(steps, ["versions"], path);
    assert.deepEqual(tests(), [`plugins/fabrik/__tests__/${check}.test.mjs`], path);
  }
});

test("a tool's line in the annotations runs the steps that call the tool, and a line that gives none runs the connector's step", () => {
  const annotations = file("setup/functions/fabrik-apps", "annotations", "ts");
  const { steps } = picked(annotations, text => text.replace("  poker_act: {", "  poker_act:  {"));
  assert.deepEqual(steps, ["versions", "poker"]);
  assert.deepEqual(picked(annotations, text => text.replace(/^  poker_act: .*\n/m, "")).steps, ["versions", "poker"]);
  assert.deepEqual(picked(annotations, text => text.replace("    title: e.title,", "    title:  e.title,")).steps, ["versions", "fabrik-apps"]);
  assert.ok(!picked(annotations, text => text.replace("  search: {", "  search:  {")).steps.includes("jobs"), "a tool named by a common word ran a step that never calls it");
  assert.deepEqual(picked(annotations, text => `${text}\nexport const madeUp = 1;\n`).steps, ["versions", "fabrik-apps"]);
});

test("a change to the connector's shared code still runs the features served through it", () => {
  const { steps } = picked(file("setup/functions/fabrik-apps", "index", "ts"), text => `${text}\nexport const madeUp = 1;\n`);
  for (const step of ["fabrik-apps", "relay", "routines", "mail", "public-agent"]) assert.ok(steps.includes(step), `${step} is not among ${steps.join(" ")}`);
});

test("a file is checked by the step or test file that runs it", () => {
  const upgrade = picked(file("setup/upgrades", "0075-constitution-register", "sql"), text => `${text}\n`);
  assert.deepEqual(upgrade.steps, ["versions", "constitution", "upgrades"]);
  for (const [path, step] of [
    [file("setup/functions/file-search", "index", "ts"), "fabrik-apps"],
    [file("setup/functions/fabrik-upgrade", "index", "ts"), "fabrik-apps"],
    [file("setup/sign-in", "consent", "js"), "fabrik-apps"],
    [file("plugins/fabrik/cli/lib", "graph-read", "mjs"), "file-search"],
  ]) {
    const { steps } = picked(path, text => `${text}\n`);
    assert.ok(steps.includes(step), `${path} gave ${steps.join(" ")}`);
  }
  const { tests } = picked(file("setup/functions/booking", "index", "ts"), text => `${text}\n`);
  assert.deepEqual(tests(), [file("plugins/fabrik/__tests__", "function-files", "test.mjs")]);
});
