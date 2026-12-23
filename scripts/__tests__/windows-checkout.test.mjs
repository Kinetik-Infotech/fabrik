import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();

function windowsClone({ before = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fabrik-crlf-"));
  const commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-c", "core.autocrlf=true", "clone", "-q", "--no-checkout", `file://${root}`, dir]);
  execFileSync("git", ["-C", dir, "config", "core.autocrlf", "true"]);
  if (before) writeFileSync(join(dir, ".git", "info", "attributes"), "* text\n");
  execFileSync("git", ["-C", dir, "checkout", "-q", commit]);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a checkout with core.autocrlf on passes fabrik update's signature checks", async () => {
  const clone = windowsClone();
  try {
    const setup = join(clone.dir, "setup");
    const { checkFunctions, upgradesOf, SERIES, contentOf } = await import(pathToFileURL(join(clone.dir, "plugins/fabrik/cli/update.mjs")).href);
    const build = await import(pathToFileURL(join(setup, "build.mjs")).href);

    assert.doesNotThrow(() => checkFunctions(build.functions(setup), setup));

    const raw = /^export const UPGRADE_PUBLIC_KEY = "([A-Za-z0-9+/]{43}=)";$/m.exec(readFileSync(join(setup, "functions/fabrik-upgrade/upgrade-key.ts"), "utf8"))[1];
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw, "base64").toString("base64url") }, format: "jwk" });
    const signedOver = (text, signature) => verify(null, Buffer.from(text, "utf8"), key, Buffer.from(signature, "base64"));

    const failed = SERIES.flatMap(({ series }) => upgradesOf(series, setup).signed).filter(u => !signedOver(u.sql, u.signature)).map(u => u.id);
    assert.deepEqual(failed, []);

    const bundle = contentOf(setup);
    if (bundle?.signature) assert.ok(signedOver(bundle.text, bundle.signature), "content.json doesn't match its signature");
    assert.ok(existsSync(join(setup, "functions/FUNCTIONS.sha256")));
  } finally {
    clone.done();
  }
});

test("a checkout made before .gitattributes gets update's refusal with the commands that check it out again", async () => {
  const clone = windowsClone({ before: true });
  const folder = mkdtempSync(join(tmpdir(), "fabrik-crlf-folder-"));
  try {
    const setup = join(clone.dir, "setup");
    const { update, checkFunctions, lineEndings, PROJECT_FILE } = await import(pathToFileURL(join(clone.dir, "plugins/fabrik/cli/update.mjs")).href)
      .then(async u => ({ ...u, PROJECT_FILE: (await import(pathToFileURL(join(clone.dir, "plugins/fabrik/cli/owner-setup.mjs")).href)).PROJECT_FILE }));
    const build = await import(pathToFileURL(join(setup, "build.mjs")).href);
    assert.ok(readFileSync(join(setup, "functions/FUNCTIONS.sha256")).includes("\r\n"), "the clone was not checked out with CRLF");

    writeFileSync(join(folder, PROJECT_FILE), JSON.stringify({ ref: "abcdefghijklmnopqrst", name: "fabrik", functions: {} }));
    const call = async () => { throw new Error("update called fabrik-upgrade from a checkout whose signatures fail"); };
    for (const flag of ["--check", "--apply"]) assert.deepEqual(await update([flag], folder, call, { setup }), { ok: false, problem: lineEndings(setup) });
    assert.throws(() => checkFunctions(build.functions(setup), setup), { message: lineEndings(setup) });

    unlinkSync(join(clone.dir, ".git", "info", "attributes"));
    const commands = [...lineEndings(setup).matchAll(/git -C "([^"]+)" ([a-z .-]+?)(?= and then| then|,)/g)].map(m => [m[1], m[2].split(" ")]);
    assert.equal(commands.length, 2);
    for (const [repo, args] of commands) execFileSync("git", ["-C", repo, ...args]);
    assert.doesNotThrow(() => checkFunctions(build.functions(setup), setup));
  } finally {
    clone.done();
    rmSync(folder, { recursive: true, force: true });
  }
});
