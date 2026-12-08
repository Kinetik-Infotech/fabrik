// Every Cloudflare deploy of this repository goes to fabrik's own account with fabrik's own API token, through
// scripts/deploy-worker.sh, so a `wrangler login` for another project on this computer never moves where it lands.
// This file checks that each Worker's wrangler.toml names the account, that no file a person reads gives a bare
// `wrangler deploy`, and runs the script itself with a made-up `security` and `npx` in front of the real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts", "deploy-worker.sh");
const ACCOUNT = "39fedf2a4d187eb433a593ace0656637";
const KEYCHAIN = "cloudflare-fabrik";

const files = spawnSync("git", ["-C", ROOT, "ls-files", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
  .stdout.split("\n").filter(Boolean);

/** The problems in one wrangler.toml's text: a Worker's must name the account; a Pages project's may not, as Pages refuses it. */
function accountProblems(path, text) {
  if (/^pages_build_output_dir\s*=/m.test(text)) return [];
  const named = text.match(/^account_id\s*=\s*"([0-9a-f]+)"/m)?.[1];
  return named === ACCOUNT ? [] : [`${path} must name account_id = "${ACCOUNT}"${named ? `, not "${named}"` : ""}`];
}

/** The lines of a text that give a Wrangler deploy which does not go through scripts/deploy-worker.sh. */
function bareDeploys(path, text) {
  return text.split("\n").flatMap((line, i) =>
    /\bwrangler(@[\d.]+)?\s+(pages\s+)?deploy\b/.test(line) && !line.includes("deploy-worker.sh") ? [`${path}:${i + 1}: ${line.trim()}`] : []);
}

// The files a person reads or runs a deploy from. The plugins are what people install: a deploy they give runs on the
// person's own Cloudflare account, never this one.
const readable = path => !path.startsWith("plugins/") && (/\.(md|toml)$/.test(path) || /(^|\/)package\.json$/.test(path));

test("each Worker's wrangler.toml names fabrik's account", () => {
  const tomls = files.filter(p => /(^|\/)wrangler\.toml$/.test(p));
  assert.ok(tomls.length >= 1, `found ${tomls.join(", ")}`);
  assert.deepEqual(tomls.flatMap(p => accountProblems(p, readFileSync(join(ROOT, p), "utf8"))), []);
});

test("no file a person reads gives a bare wrangler deploy", () => {
  assert.deepEqual(files.filter(readable).flatMap(p => bareDeploys(p, readFileSync(join(ROOT, p), "utf8"))), []);
});

test("the checks find what they look for", () => {
  assert.deepEqual(accountProblems("w/wrangler.toml", 'name = "x"\nmain = "a.ts"\n'), [`w/wrangler.toml must name account_id = "${ACCOUNT}"`]);
  assert.equal(accountProblems("w/wrangler.toml", 'account_id = "0123abcd"\n').length, 1);
  assert.deepEqual(accountProblems("p/wrangler.toml", 'pages_build_output_dir = "../site"\n'), []);
  assert.equal(bareDeploys("a.md", "cd workers/x && npx wrangler@4 deploy").length, 1);
  assert.equal(bareDeploys("a.md", "npx wrangler pages deploy site").length, 1);
  assert.deepEqual(bareDeploys("a.md", "sh scripts/deploy-worker.sh workers/x"), []);
});

/** Runs scripts/deploy-worker.sh with a made-up `security` that has the token or not, and a made-up `npx` that writes
 * down its arguments, folder and Cloudflare variables. A made-up `env` writes down its arguments too, since another
 * process on the computer can read any command's arguments while it runs. */
function run(args, { token, cwd = ROOT, env = {} } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "deploy-bin-"));
  const log = join(bin, "npx.json");
  writeFileSync(join(bin, "security"), token
    ? `#!/bin/sh\n[ "$1 $2 $3 $4" = "find-generic-password -s ${KEYCHAIN} -w" ] || exit 9\necho '${token}'\n`
    : "#!/bin/sh\necho 'security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.' >&2\nexit 44\n");
  writeFileSync(join(bin, "npx"), `#!/usr/bin/env node\nconst e = process.env;\nrequire("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), account: e.CLOUDFLARE_ACCOUNT_ID, token: e.CLOUDFLARE_API_TOKEN, key: e.CLOUDFLARE_API_KEY ?? null }));\n`);
  const envArgs = join(bin, "env.args");
  writeFileSync(join(bin, "env"), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${envArgs}'\nexec /usr/bin/env "$@"\n`);
  for (const f of ["security", "npx", "env"]) chmodSync(join(bin, f), 0o755);
  const ran = spawnSync("sh", [SCRIPT, ...args], { cwd, encoding: "utf8", env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` } });
  let npx = null;
  try { npx = JSON.parse(readFileSync(log, "utf8")); } catch {}
  let env_ = "";
  try { env_ = readFileSync(envArgs, "utf8"); } catch {}
  return { status: ran.status, stderr: ran.stderr, npx, envArgs: env_ };
}

test("without the token it stops, runs nothing and prints the one command that stores it", () => {
  const r = run(["workers/connector-front"]);
  assert.equal(r.status, 1);
  assert.equal(r.npx, null);
  assert.ok(r.stderr.includes(`  security add-generic-password -U -a "$USER" -s ${KEYCHAIN} -w\n`), r.stderr);
  assert.ok(r.stderr.includes(ACCOUNT));
});

test("with the token it deploys the Worker on fabrik's account and that token alone", () => {
  const r = run(["workers/connector-front"], { token: "made-up-token", env: { CLOUDFLARE_API_KEY: "someone-else", CLOUDFLARE_ACCOUNT_ID: "0".repeat(32) } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.npx, { args: ["wrangler@4", "deploy"], cwd: join(ROOT, "workers", "connector-front"), account: ACCOUNT, token: "made-up-token", key: null });
});

test("the token never reaches a command's arguments, where another process could read it", () => {
  const r = run(["workers/connector-front"], { token: "made-up-token" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.envArgs.includes("made-up-token"), `env was given the token as an argument:\n${r.envArgs}`);
  assert.ok(!r.npx.args.join(" ").includes("made-up-token"));
});

test("a Pages project deploys to its main branch, and any other Wrangler command passes through", () => {
  const pages = mkdtempSync(join(tmpdir(), "deploy-pages-"));
  writeFileSync(join(pages, "wrangler.toml"), 'name = "site"\npages_build_output_dir = "../site"\n');
  assert.deepEqual(run([pages], { token: "t" }).npx.args, ["wrangler@4", "pages", "deploy", "--branch", "main"]);
  assert.deepEqual(run(["workers/connector-front", "deployments", "list"], { token: "t" }).npx.args, ["wrangler@4", "deployments", "list"]);
});

test("a Worker whose wrangler.toml names another account, or none, is refused before the token is read", () => {
  const dir = mkdtempSync(join(tmpdir(), "deploy-worker-"));
  for (const [name, text] of [["other", 'name = "x"\naccount_id = "0123456789abcdef0123456789abcdef"\n'], ["none", 'name = "x"\n']]) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "wrangler.toml"), text);
    const r = run([join(dir, name)], { token: "t" });
    assert.equal(r.status, 1);
    assert.equal(r.npx, null);
    assert.match(r.stderr, new RegExp(`must name fabrik's account: account_id = "${ACCOUNT}"`));
  }
});
