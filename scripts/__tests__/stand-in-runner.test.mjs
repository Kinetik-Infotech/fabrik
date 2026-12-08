// The stand-in's runner, test/stand-in/run.sh, takes each step's result from the status file the step's own subshell
// writes, never from the shell's wait. /bin/sh forgets a finished step's job when a later child of the run takes its
// process id, and wait then answers 127, "not a child of this shell", so a step that passed was reported as failed.
// STAND_IN_FORGET_JOBS=1 makes the run forget every step's job once they are started, as a reused process id does.
// The versions step needs no build, so the run takes seconds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("a step that passed is reported as passed when the shell has forgotten its job", { skip: process.platform === "win32" && "run.sh runs under a POSIX shell" }, () => {
  const ran = spawnSync("sh", [join(ROOT, "test/stand-in/run.sh"), "versions"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, STAND_IN_FORGET_JOBS: "1" }, timeout: 120_000 });
  const out = ran.stdout + ran.stderr;
  assert.doesNotMatch(out, /not a child of this shell/, out);
  assert.match(out, /^-- versions: \d+ s$/m, out);
  assert.match(out, /^PASS: every step passed: versions$/m, out);
  assert.doesNotMatch(out, /^FAIL/m, out);
  assert.equal(ran.status, 0, out);
});
