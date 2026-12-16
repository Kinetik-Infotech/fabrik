// The stand-in's runner, test/stand-in/run.sh, takes each step's result from the status file the step's own subshell
// writes, never from the shell's wait. /bin/sh forgets a finished step's job when a later child of the run takes its
// process id, and wait then answers 127, "not a child of this shell", so a step that passed was reported as failed.
// STAND_IN_FORGET_JOBS=1 makes the run forget every step's job once they are started, as a reused process id does.
// The versions step needs no build, so each run takes seconds.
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

// At most STAND_IN_JOBS steps run at once. A run names the limit it took, and refuses one that is not a number of steps
// before it builds anything.
test("a run names how many steps run at once, and refuses a STAND_IN_JOBS that is not a number of steps", { skip: process.platform === "win32" && "run.sh runs under a POSIX shell" }, () => {
  const run = (jobs) => {
    const ran = spawnSync("sh", [join(ROOT, "test/stand-in/run.sh"), "versions"], { cwd: ROOT, encoding: "utf8", env: { ...process.env, STAND_IN_JOBS: jobs }, timeout: 120_000 });
    return { status: ran.status, out: ran.stdout + ran.stderr };
  };
  const one = run("1");
  assert.match(one.out, /^== steps side by side: at most 1$/m, one.out);
  assert.match(one.out, /^PASS: every step passed: versions$/m, one.out);
  assert.equal(one.status, 0, one.out);
  // A number larger than the steps named runs them all at once: one place for each line a pipe would have to hold, past
  // what it holds, stopped the run before it began.
  const many = run("100000");
  assert.match(many.out, /^== steps side by side: at most 1$/m, many.out);
  assert.equal(many.status, 0, many.out);
  for (const [jobs, said] of [["many", "FAIL STAND_IN_JOBS is many, not a number of steps."], ["0", "FAIL STAND_IN_JOBS is 0, so no step could run."]]) {
    const refused = run(jobs);
    assert.equal(refused.status, 2, refused.out);
    assert.equal(refused.out.trim(), said);
  }
});
