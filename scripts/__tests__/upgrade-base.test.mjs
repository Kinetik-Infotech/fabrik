// The upgrades step builds each upgrade's base from test/stand-in/bases/, through test/stand-in/upgrade-base.sh, never
// from a commit, so a fresh clone, which holds none of the history the bases came from, passes it. The check copies the
// upgrades and the stored bases into a folder with no git repository at all, and requires every upgrade whose header
// names a commit, and 0014's chat box check, to get a stored base whose content matches its name. It also requires
// every stored base to be used, and a header whose commit the map does not name to fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SETS = [["fabrik", "setup/upgrades"], ["file-search", "setup/file-search-upgrades"]];

function freshCopy() {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-base-"));
  for (const p of ["test/stand-in/upgrade-base.sh", "test/stand-in/bases.map", "test/stand-in/bases", ...SETS.map(s => s[1])])
    cpSync(join(ROOT, p), join(dir, p), { recursive: true });
  return dir;
}
const resolve = (dir, key, id, commit) => {
  const ran = spawnSync("sh", [join(dir, "test/stand-in/upgrade-base.sh"), key, id, commit], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_DIR: join(dir, "no-repository") } });
  return { status: ran.status, out: (ran.stdout + ran.stderr).trim() };
};

test("every upgrade's base is kept in the repository, so a fresh clone with no history builds it", { skip: process.platform === "win32" && "upgrade-base.sh runs under a POSIX shell" }, () => {
  const dir = freshCopy();
  const used = new Set();
  const asked = [["agent", "0014-public-agents", "682e03d"]];
  for (const [key, folder] of SETS) for (const name of readdirSync(join(dir, folder)).filter(n => /^\d{4}-.*\.sql$/.test(n)).sort()) {
    const base = readFileSync(join(dir, folder, name), "utf8").match(/^-- base: (\S+)/m)?.[1];
    assert.ok(base, `${name} names no base`);
    if (base !== "new") asked.push([key, name.replace(/\.sql$/, ""), base]);
  }
  assert.ok(asked.length > 1, "no upgrade names a base commit, so the check proves nothing");
  for (const [key, id, commit] of asked) {
    const r = resolve(dir, key, id, commit);
    assert.equal(r.status, 0, `${key} ${id}: ${r.out}`);
    used.add(r.out.split("/").pop());
  }
  assert.deepEqual(readdirSync(join(dir, "test/stand-in/bases")).filter(f => !used.has(f)), [], "stored bases no upgrade uses");

  const [key, id] = asked[1];
  const stale = resolve(dir, key, id, "0000000");
  assert.equal(stale.status, 1);
  assert.match(stale.out, /header names base 0000000, and bases\.map's line names/);
  const file = join(dir, "test/stand-in/bases", [...used][0]);
  writeFileSync(file, readFileSync(file, "utf8") + "\n-- changed\n");
  assert.ok(asked.some(([k, i, c]) => resolve(dir, k, i, c).out.includes("does not hold the content its name says")));
});
