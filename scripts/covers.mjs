import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";

const TEST = /\.test\.(mjs|cjs|js|ts)$/;
const CODE = /\.(mjs|cjs|js|ts|tsx)$/;
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'`]([^"'`\n]+)["'`]/g;

const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").filter(Boolean);

export function repositoryFiles(root) {
  return [...new Set([...git(root, "ls-files"), ...git(root, "ls-files", "--others", "--exclude-standard")])]
    .filter(f => !f.split("/").includes("node_modules") && existsSync(join(root, f))).sort();
}

export function changedFiles(root) {
  let base = process.env.CHANGED_BASE;
  if (!base) {
    spawnSync("git", ["-C", root, "fetch", "-q", "origin", "main"], { stdio: "ignore", timeout: 20_000 });
    [base] = git(root, "merge-base", "origin/main", "HEAD");
  }
  return [...new Set([...git(root, "diff", "--name-only", base), ...git(root, "ls-files", "--others", "--exclude-standard")])].sort();
}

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
    .filter(([, words]) => words.length).map(([number, [pattern, ...words]]) => ({ number, pattern, only: words[0] === "only", tests: words[0] === "only" ? words.slice(1) : words,
      match: new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`) }));
}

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

function withoutComments(text) {
  return text.replace(/^\s*(\/\/|\/\*|\*).*$/gm, "").replace(/\s\/\/ .*$/gm, "");
}

function withImporters(idx, file) {
  const seen = new Set([file]);
  for (const f of seen) for (const by of idx.importers.get(f) ?? []) seen.add(by);
  return seen;
}

function names(body, file, unique) {
  if (body.includes(file)) return true;
  if (!unique(file)) return false;
  const name = basename(file);
  const at = new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w.-])`);
  return at.test(body);
}

export function covering(idx, changed) {
  const covered = new Map(), uncovered = [];
  for (const file of changed) {
    const found = new Set();
    const line = idx.map.find(l => l.match.test(file));
    if (line?.only) { covered.set(file, new Set(line.tests.filter(t => t !== "none"))); continue; }
    if (TEST.test(file) && idx.files.has(file)) found.add(file);
    const chain = withImporters(idx, file);
    for (const t of idx.tests) {
      if (chain.has(t)) { found.add(t); continue; }
      if (TEST.test(file)) continue;
      const body = idx.text.get(t) ?? "";
      for (const f of chain) if (names(body, f, idx.unique)) { found.add(t); break; }
    }
    if (!found.size) {
      if (!line) { uncovered.push(file); continue; }
      for (const t of line.tests) if (t !== "none") found.add(t);
    }
    covered.set(file, found);
  }
  return { covered, uncovered };
}

export function mapProblems(idx) {
  return idx.map.flatMap(l => l.tests.filter(t => t !== "none" && !idx.files.has(t))
    .map(t => `test/tests.map line ${l.number}, ${l.pattern}, names ${t}, which is not a file of the repository`));
}

