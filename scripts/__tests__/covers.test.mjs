import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { covering, index } from "../covers.mjs";

const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function repository(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "covers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  for (const f of ["test.mjs", "covers.mjs"]) { mkdirSync(join(root, "scripts"), { recursive: true }); copyFileSync(join(SCRIPTS, f), join(root, "scripts", f)); }
  put("lib/a.mjs", "export const a = 1;\n");
  put("lib/b.mjs", 'import { a } from "./a.mjs";\nexport const b = a + 1;\n');
  put("tests/b.test.mjs", 'import { test } from "node:test";\nimport { b } from "../lib/b.mjs";\ntest("b", () => { if (b !== 2) throw new Error("b"); });\n');
  put("tests/name.test.mjs", 'import { test } from "node:test";\nconst table = "data/table.csv";\ntest("name", () => {});\n');
  put("tests/other.test.mjs", 'import { test } from "node:test";\ntest("other", () => {});\n');
  put("data/table.csv", "a,b\n");
  put("docs/guide.md", "A guide.\n");
  put("test/tests.map", "docs/*  tests/other.test.mjs\nscripts/*  none\ntest/*  none\n");
  for (const [path, text] of Object.entries(extra)) put(path, text);
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "empty");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "main");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const run = (...args) => spawnSync(process.execPath, [join(root, "scripts/test.mjs"), "--changed", ...args], { cwd: root, encoding: "utf8" });
  const remove = path => rmSync(join(root, path));
  return { put, remove, run };
}

test("a change to a file runs the test files that import it, however many imports away, and no other", t => {
  const { put, run } = repository(t);
  put("lib/a.mjs", "export const a = 1; // changed\n");
  const listed = run("--list");
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.stdout.trim().split("\n"), ["tests/b.test.mjs"]);
  const ran = run();
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /the test files that cover the files changed against origin\/main: tests\/b\.test\.mjs/);
  assert.match(ran.stdout, /ℹ tests 1\n/);
});

test("a .tsx test file, which node --test cannot load, is never run, though it imports the changed file", t => {
  const { put, run } = repository(t, { "tests/card.test.tsx": 'import { b } from "../lib/b.mjs";\n' });
  put("lib/a.mjs", "export const a = 1; // changed\n");
  const listed = run("--list");
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.stdout.trim().split("\n"), ["tests/b.test.mjs"]);
  const ran = run();
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
});

test("a change to a file a test file names by its path runs that test file", t => {
  const { put, run } = repository(t);
  put("data/table.csv", "a,b\n1,2\n");
  assert.deepEqual(run("--list").stdout.trim().split("\n"), ["tests/name.test.mjs"]);
});

test("a name in a comment, or a file name other files share, names no file", t => {
  const { put, run } = repository(t, {
    "tests/comment.test.mjs": 'import { test } from "node:test";\n// Run with: node scripts/test.mjs, after docs/guide.md.\ntest("comment", () => {});\n',
    "tests/skill.test.mjs": 'import { test } from "node:test";\nconst name = "SKILL.md";\ntest("skill", () => {});\n',
    "one/SKILL.md": "One.\n",
    "two/SKILL.md": "Two.\n",
    "test/tests.map": "docs/*  tests/other.test.mjs\none/*  tests/other.test.mjs\ntwo/*  none\nscripts/*  none\ntest/*  none\n",
  });
  put("docs/guide.md", "A changed guide.\n");
  put("one/SKILL.md", "One, changed.\n");
  assert.deepEqual(run("--list").stdout.trim().split("\n"), ["tests/other.test.mjs"]);
});

test("a changed file no test file names runs the test files its line of test/tests.map gives", t => {
  const { put, run } = repository(t);
  put("docs/guide.md", "A changed guide.\n");
  assert.deepEqual(run("--list").stdout.trim().split("\n"), ["tests/other.test.mjs"]);
});

test("a new file no test file names and no line of test/tests.map matches fails the run, naming it, and runs nothing", t => {
  const { put, run } = repository(t);
  put("notes/new.md", "A note.\n");
  const ran = run();
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /^FAIL notes\/new\.md is named by no test file and is in no line of test\/tests\.map/m);
  assert.doesNotMatch(ran.stdout, /ℹ tests/);
});

test("a change no test file covers, by its line's none, runs nothing and passes", t => {
  const { put, run } = repository(t);
  put("test/tests.map", "docs/*  none\nscripts/*  none\ntest/*  none\n");
  put("docs/guide.md", "A changed guide.\n");
  const ran = run();
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^ok - no test file covers the files changed/);
});

test("a deleted file runs the test files that name it, or its line of test/tests.map gives", t => {
  const { remove, run } = repository(t);
  remove("docs/guide.md");
  assert.deepEqual(run("--list").stdout.trim().split("\n"), ["tests/other.test.mjs"]);
  const named = repository(t);
  named.remove("data/table.csv");
  assert.deepEqual(named.run("--list").stdout.trim().split("\n"), ["tests/name.test.mjs"]);
});

test("every file of this repository is covered by a test file or a line of test/tests.map", () => {
  const idx = index(resolve(SCRIPTS, ".."));
  assert.deepEqual(covering(idx, [...idx.files]).uncovered, []);
});

test("a line of test/tests.map that says only decides alone, though other test files name or import the file", t => {
  const { put, run } = repository(t, { "test/tests.map": "data/*  only tests/other.test.mjs\nlib/a.mjs  only none\ndocs/*  none\nscripts/*  none\ntest/*  none\n" });
  put("data/table.csv", "a,b\n1,2\n");
  put("lib/a.mjs", "export const a = 1; // changed\n");
  assert.deepEqual(run("--list").stdout.trim().split("\n"), ["tests/other.test.mjs"]);
});

test("a changed test file, or a file it imports, runs that test file, not one that only names it", t => {
  const { put, run } = repository(t, { "tests/names.test.mjs": 'import { test } from "node:test";\nconst other = "tests/other.test.mjs";\ntest("names", () => {});\n' });
  put("tests/other.test.mjs", 'import { test } from "node:test";\nimport "../lib/c.mjs";\ntest("other, changed", () => {});\n');
  assert.deepEqual(run("--list").stdout.trim().split("\n"), ["tests/other.test.mjs"]);
  put("lib/c.mjs", "export const c = 1;\n");
  assert.deepEqual(run("--list").stdout.trim().split("\n"), ["tests/other.test.mjs"]);
});
