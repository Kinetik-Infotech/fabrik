import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { newestAddress, NEWEST_RELEASE, pluginState, runningVersion } from "../cli/lib/newest-release.mjs";
import { writeActorFile } from "../cli/lib/actor-file.mjs";
import { functionHash, PROJECT_FILE, SETUP_FOLDER } from "../cli/owner-setup.mjs";

const FABRIK = fileURLToPath(new URL("../cli/fabrik.mjs", import.meta.url));
const REF = "abcdefghijklmnopqrst";
const EMAIL = "person@example.com";
const HERE = runningVersion();
const NEWER = HERE.replace(/^(\d+)\.(\d+)\.\d+$/, (_, major, minor) => `${major}.${Number(minor) + 11}.0`);
const PLUGIN_FIRST = "Update the plugin first: run claude plugin marketplace update fabrik, then claude plugin update fabrik@fabrik. Then run this again.";

const build = await import(pathToFileURL(join(SETUP_FOLDER, "build.mjs")).href);
const functions = Object.fromEntries(build.functions(SETUP_FOLDER).map(f => [f.name, functionHash(f)]));
const ids = folder => readdirSync(join(SETUP_FOLDER, folder)).filter(f => /^\d{4}-.*\.sql$/.test(f)).sort().map(f => f.slice(0, -4));
const content = JSON.parse(readFileSync(join(SETUP_FOLDER, "content", "content.json"), "utf8")).serial;
const current = { fabrik: ids("upgrades"), file_search: ids("file-search-upgrades") };

async function serve(t, answer) {
  const server = createServer(async (req, res) => {
    for await (const _ of req);
    const [status, body] = answer(req) ?? [];
    if (!status) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  return `http://127.0.0.1:${server.address().port}`;
}

const release = async (t, version) => `${await serve(t, () => [200, { name: "fabrik", version }])}/plugin.json`;
const UNREACHABLE = "http://127.0.0.1:9/plugin.json";

function folder(t, name) {
  const made = realpathSync(mkdtempSync(join(tmpdir(), name)));
  t.after(() => rmSync(made, { recursive: true, force: true }));
  return made;
}

async function person(t, { ledgers = current, listed = null, online = true, joined = false } = {}) {
  const calls = [];
  const url = online ? await serve(t, req => {
    calls.push(req.url.split("?")[0]);
    if (req.url.startsWith("/auth/v1/token")) return [200, { access_token: "at-1", refresh_token: "rt-2", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "0b6c1f5e-0000-4000-8000-000000000001", email: EMAIL } }];
    return [200, { ok: true, ledgers, content }];
  }) : "http://127.0.0.1:9";
  const home = folder(t, "fabrik-newest-home-"), work = folder(t, "fabrik-newest-work-"), claude = join(home, ".claude");
  const session = join(home, ".config", "supabase-auth", REF);
  mkdirSync(session, { recursive: true, mode: 0o700 });
  writeFileSync(join(session, `${EMAIL}.json`), JSON.stringify({ version: 1, projectRef: REF, url, publishableKey: "sb_publishable_test", email: EMAIL, refreshToken: "rt-1" }), { mode: 0o600 });
  writeActorFile(work, { projectRef: REF, email: EMAIL });
  if (!joined) writeFileSync(join(work, PROJECT_FILE), JSON.stringify({ ref: REF, name: "fabrik", functions }));
  mkdirSync(join(claude, "plugins"), { recursive: true });
  if (listed) writeFileSync(join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "fabrik@fabrik": [{ scope: "user", version: listed }] } }));
  const update = async (flag, newest) => {
    const child = spawn(process.execPath, [FABRIK, "update", flag], { cwd: work, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude, FABRIK_TEST_NEWEST_RELEASE: newest } });
    let out = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { out += chunk; });
    return { code: await new Promise(done => child.on("close", done)), out };
  };
  return { update, calls };
}

test("fabrik update with a plugin eleven releases old says the plugin is behind, never that fabrik is up to date, and touches nothing in the project", async t => {
  const { update, calls } = await person(t);
  const newest = await release(t, NEWER);
  const checked = await update("--check", newest);
  assert.equal(checked.code, 0, checked.out);
  assert.deepEqual(JSON.parse(checked.out), { ok: true, behind: true, current: false, plugin: { installed: HERE, newest: NEWER, behind: true },
    first: false, ledgers: null, upgrades: null, unsigned: [], functions: null, content: null });
  const applied = await update("--apply", newest);
  assert.equal(applied.code, 1);
  assert.equal(applied.out, `The update stopped: The fabrik plugin on this computer is ${HERE}, and the newest release is ${NEWER}. ${PLUGIN_FIRST}\n`);
  assert.deepEqual(calls, []);
});

test("fabrik update says up to date when the plugin is the newest release and the project matches it", async t => {
  const { update } = await person(t, { listed: HERE });
  const newest = await release(t, HERE);
  const checked = JSON.parse((await update("--check", newest)).out);
  assert.equal(checked.current, true);
  assert.equal(checked.behind, false);
  assert.deepEqual(checked.plugin, { installed: HERE, newest: HERE, behind: false });
  assert.deepEqual(await update("--apply", newest), { code: 0, out: "fabrik is up to date. Nothing needed changing.\n" });
});

test("a folder that has deployed no hosted function is never called current, since what the project runs is unknown there", async t => {
  const { update } = await person(t, { joined: true });
  const checked = JSON.parse((await update("--check", await release(t, HERE))).out);
  assert.equal(checked.first, true);
  assert.equal(checked.behind, false);
  assert.ok(checked.functions.includes("fabrik-apps"));
  assert.equal(checked.current, false);
});

test("a project behind a plugin that is the newest release is behind and not current", async t => {
  const { update } = await person(t, { ledgers: { ...current, fabrik: current.fabrik.slice(0, -1) } });
  const checked = JSON.parse((await update("--check", await release(t, HERE))).out);
  assert.equal(checked.behind, true);
  assert.equal(checked.current, false);
  assert.deepEqual(checked.upgrades.map(u => u.id), current.fabrik.slice(-1));
});

test("a plugin Claude Code still lists at an older version is behind, though the marketplace's copy is the newest release", async t => {
  const { update } = await person(t, { listed: "0.9.0" });
  const checked = JSON.parse((await update("--check", await release(t, HERE))).out);
  assert.deepEqual(checked.plugin, { installed: "0.9.0", newest: HERE, behind: true });
});

test("with GitHub out of reach, the check compares the project alone and neither answer says up to date", async t => {
  const { update } = await person(t);
  const problem = `fabrik couldn't read its newest release from GitHub, so it can't say whether ${HERE} is the newest: `;
  const checked = JSON.parse((await update("--check", UNREACHABLE)).out);
  assert.equal(checked.ok, true);
  assert.equal(checked.behind, false);
  assert.equal(checked.current, false);
  assert.equal(checked.plugin.newest, null);
  assert.ok(checked.plugin.problem.startsWith(problem), checked.plugin.problem);
  const applied = await update("--apply", UNREACHABLE);
  assert.equal(applied.code, 0, applied.out);
  assert.ok(applied.out.startsWith(`Your project matches the fabrik plugin on this computer, ${HERE}. Nothing needed changing. ${problem}`), applied.out);
  assert.doesNotMatch(applied.out, /up to date/);
});

test("with no network at all, the check refuses and names what it couldn't reach", async t => {
  const { update } = await person(t, { online: false });
  const checked = await update("--check", UNREACHABLE);
  assert.equal(checked.code, 1);
  const answer = JSON.parse(checked.out);
  assert.equal(answer.ok, false);
  assert.match(answer.problem, /could not be reached|couldn't be reached|fetch failed/i);
  assert.doesNotMatch(checked.out, /up to date/);
});

test("the plugin's state holds why GitHub's answer couldn't be used", async t => {
  const why = async (answer, wait) => (await pluginState({ running: "1.2.3", listed: null, address: await serve(t, () => answer), wait })).problem.split("newest: ")[1];
  assert.equal(await why([404, "404: Not Found"]), "GitHub answered HTTP 404.");
  assert.equal(await why([200, "<html>"]), "GitHub's answer names no version.");
  assert.equal(await why([200, { version: "9.9.9; rm" }]), "GitHub's answer names no version.");
  assert.equal(await why(null, 100), "GitHub gave no answer in time.");
});

test("versions compare by number, and a plugin newer than main is not behind", async t => {
  const behind = async (running, newest) => (await pluginState({ running, listed: null, address: await release(t, newest) })).behind;
  assert.equal(await behind("0.99.0", "0.100.0"), true);
  assert.equal(await behind("0.100.0", "0.99.9"), false);
});

test("only a loopback address replaces GitHub's, in tests", () => {
  assert.equal(newestAddress({}), NEWEST_RELEASE);
  assert.equal(newestAddress({ FABRIK_TEST_NEWEST_RELEASE: "https://example.test/plugin.json" }), NEWEST_RELEASE);
  assert.equal(newestAddress({ FABRIK_TEST_NEWEST_RELEASE: "http://127.0.0.1:5123/plugin.json" }), "http://127.0.0.1:5123/plugin.json");
});
