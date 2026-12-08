// Which node test files cover a change, for `node scripts/test.mjs --changed`.
//
// A test file covers a file when it is that file, imports it, or names its path from the repository's root or its file
// name, outside a comment, or does any of these for a file that imports it, however many imports away. A file name
// counts only when no other file of the repository has it: SKILL.md, plugin.json or index.ts names none of the files that share it. A file no test file names is
// covered by its line in test/tests.map, the first line whose pattern matches its path; a file with no line there is
// uncovered, and the run fails naming it.
//
// test/tests.map holds lines of a shell pattern, where * also matches a slash, then the test files that cover the files
// it matches, or none: a choice made there that no test file covers them.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";

// A .tsx test file is a Claude Code plugin test, run with `claude plugin test`, which node --test cannot load.
const TEST = /\.test\.(mjs|cjs|js|ts)$/;
const CODE = /\.(mjs|cjs|js|ts|tsx)$/;
// import ... from "x", import "x", import("x"), export ... from "x", require("x").
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'`]([^"'`\n]+)["'`]/g;

const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").filter(Boolean);

/** Every file of the repository: tracked, and new and not ignored. Without node_modules. */
export function repositoryFiles(root) {
  return [...new Set([...git(root, "ls-files"), ...git(root, "ls-files", "--others", "--exclude-standard")])]
    .filter(f => !f.split("/").includes("node_modules") && existsSync(join(root, f))).sort();
}

/** The files changed against where this branch left origin/main: committed since, changed and not committed, or new. */
export function changedFiles(root) {
  // CHANGED_BASE, a commit, replaces where the branch left origin/main, as the runners' own test sets it.
  let base = process.env.CHANGED_BASE;
  if (!base) {
    spawnSync("git", ["-C", root, "fetch", "-q", "origin", "main"], { stdio: "ignore", timeout: 20_000 });
    [base] = git(root, "merge-base", "origin/main", "HEAD");
  }
  return [...new Set([...git(root, "diff", "--name-only", base), ...git(root, "ls-files", "--others", "--exclude-standard")])].sort();
}

/** The repository file a relative import from `from` names, or null. */
function resolveImport(files, from, spec) {
  if (!spec.startsWith(".")) return null;
  const bare = normalize(join(dirname(from), spec));
  for (const f of [bare, ...[".mjs", ".js", ".ts", ".tsx", ".cjs", ".json"].map(e => bare + e), ...["mjs", "js", "ts"].map(e => `${bare}/index.${e}`)]) {
    if (files.has(f)) return f;
  }
  return null;
}

function readMap(root) {
  const path = join(root, "test/tests.map");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").map((line, i) => [i + 1, line.split("#")[0].trim().split(/\s+/).filter(Boolean)])
    .filter(([, words]) => words.length).map(([number, [pattern, ...tests]]) => ({ number, pattern, tests,
      match: new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`) }));
}

/** The repository's files, its test files, who imports each file, and each test file's text. */
export function index(root) {
  const all = repositoryFiles(root), files = new Set(all);
  const tests = all.filter(f => TEST.test(f));
  const importers = new Map();
  const text = new Map();
  for (const f of all.filter(f => CODE.test(f))) {
    const body = readFileSync(join(root, f), "utf8");
    text.set(f, withoutComments(body));
    for (const [, spec] of body.matchAll(SPECIFIER)) {
      const to = resolveImport(files, f, spec);
      if (to && to !== f) importers.set(to, new Set([...(importers.get(to) ?? []), f]));
    }
  }
  const shared = new Map();
  for (const f of all) shared.set(basename(f), (shared.get(basename(f)) ?? 0) + 1);
  return { files, tests, importers, text, map: readMap(root), unique: f => shared.get(basename(f)) === 1 };
}

/** Code without its comments, so a test file's "Run with: node scripts/test.mjs" names no file it runs. */
function withoutComments(text) {
  return text.replace(/^\s*(\/\/|\/\*|\*).*$/gm, "").replace(/\s\/\/ .*$/gm, "");
}

/** The file and every file that imports it, however many imports away. */
function withImporters(idx, file) {
  const seen = new Set([file]);
  for (const f of seen) for (const by of idx.importers.get(f) ?? []) seen.add(by);
  return seen;
}

/** Whether a test file's text names a file, by its path from the root or by its file name, when no other file has it. */
function names(body, file, unique) {
  if (body.includes(file)) return true;
  if (!unique(file)) return false;
  const name = basename(file);
  const at = new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w.-])`);
  return at.test(body);
}

/** The test files that cover each file: { covered: Map<file, Set<test>>, uncovered: [file] }. */
export function covering(idx, changed) {
  const covered = new Map(), uncovered = [];
  for (const file of changed) {
    const found = new Set();
    if (TEST.test(file) && idx.files.has(file)) found.add(file);
    const chain = withImporters(idx, file);
    for (const t of idx.tests) {
      if (chain.has(t)) { found.add(t); continue; }
      const body = idx.text.get(t) ?? "";
      for (const f of chain) if (names(body, f, idx.unique)) { found.add(t); break; }
    }
    if (!found.size) {
      const line = idx.map.find(l => l.match.test(file));
      if (!line) { uncovered.push(file); continue; }
      for (const t of line.tests) if (t !== "none") found.add(t);
    }
    covered.set(file, found);
  }
  return { covered, uncovered };
}

/** Problems with test/tests.map: a test file a line names that the repository does not hold. */
export function mapProblems(idx) {
  return idx.map.flatMap(l => l.tests.filter(t => t !== "none" && !idx.files.has(t))
    .map(t => `test/tests.map line ${l.number}, ${l.pattern}, names ${t}, which is not a file of the repository`));
}

