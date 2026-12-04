// Keeping the person's own systems current: the folder scan and its manifest, online-only files, the watch_folders
// list, the WhatsApp check's 30 minutes, and the UserPromptSubmit hook that names the sources that changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { keepCurrent, onlineOnly, privateScope, readWatch, scanFolders, WATCH_FILE, WATCH_MAX_BYTES, watchFolders, whatsappCheck, WHATSAPP_EVERY_MS } from "../cli/watch.mjs";
import { changesLine, LIMIT_MS, run as changesHook } from "../hooks/changes.mjs";
import { run as runCommand } from "../cli/fabrik.mjs";

const HOOKS = join(dirname(fileURLToPath(import.meta.url)), "..", "hooks");
const temp = name => realpathSync(mkdtempSync(join(tmpdir(), `fabrik-watch-${name}-`)));
const write = (file, text = "Notes on the spring rota.") => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

/** An agent folder watching one folder of notes. */
function watching(files) {
  const agent = temp("agent"), notes = temp("notes");
  for (const [name, text] of Object.entries(files)) write(join(notes, name), text);
  writeFileSync(join(agent, WATCH_FILE), JSON.stringify({ folders: [{ label: "Notes", path: notes }] }));
  return { agent, notes };
}

/** A stand-in for the upload: keeps each path sent. */
function sender(answer = () => ({ ok: true })) {
  const sent = [];
  return { sent, upload: async (path, file) => { sent.push(path); return answer(path, file); } };
}
const online = () => false;

test("a scan sends only new and changed files, to files/<label>/<path>, and keeps each one's size and time in the manifest", async () => {
  const { agent, notes } = watching({ "a.md": "one", "b.md": "two", "sub/c.md": "three", ".hidden/d.md": "four", "node_modules/e.md": "five" });
  const first = sender();
  const r = await scanFolders(agent, { upload: first.upload, online });
  assert.deepEqual(first.sent.sort(), ["files/Notes/a.md", "files/Notes/b.md", "files/Notes/sub/c.md"]);
  assert.equal(r.uploaded, 3);
  const manifest = readWatch(agent);
  assert.deepEqual(Object.keys(manifest.files).sort(), ["Notes/a.md", "Notes/b.md", "Notes/sub/c.md"]);
  assert.equal(manifest.files["Notes/a.md"].size, 3);
  assert.deepEqual(manifest.folders, [{ label: "Notes", path: notes }]);

  // Nothing changed: nothing is sent.
  const again = sender();
  await scanFolders(agent, { upload: again.upload, online });
  assert.deepEqual(again.sent, []);

  // One file changed, by its time alone, and one new: only those two go.
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(notes, "b.md"), later, later);
  write(join(notes, "sub/new.md"), "six");
  const third = sender();
  await scanFolders(agent, { upload: third.upload, online });
  assert.deepEqual(third.sent.sort(), ["files/Notes/b.md", "files/Notes/sub/new.md"]);
});

test("a file whose upload failed is not noted, so the next run sends it again, and a throw stops the scan", async () => {
  const { agent } = watching({ "a.md": "one", "b.md": "two" });
  const failing = sender(path => path.endsWith("a.md") ? { ok: false, problem: "refused" } : { ok: true });
  const r = await scanFolders(agent, { upload: failing.upload, online });
  assert.equal(r.failed, 1);
  assert.deepEqual(r.problems, ["Notes/a.md: refused"]);
  assert.deepEqual(Object.keys(readWatch(agent).files), ["Notes/b.md"]);
  const thrown = await scanFolders(agent, { upload: async () => { throw new Error("You have no private scope in fabrik"); }, online });
  assert.equal(thrown.stopped, "You have no private scope in fabrik");
  assert.equal(thrown.uploaded, 0);
});

test("a scan sends at most 200 files; the rest go in the next run", async () => {
  const files = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`n${String(i).padStart(3, "0")}.txt`, `note ${i}`]));
  const { agent } = watching(files);
  const first = sender();
  const r = await scanFolders(agent, { upload: first.upload, online });
  assert.equal(first.sent.length, 200);
  assert.equal(r.stopped, "limit");
  const next = sender();
  await scanFolders(agent, { upload: next.upload, online });
  assert.equal(next.sent.length, 5);
});

test("only the types file search reads go, up to 20 MB each", async () => {
  const { agent, notes } = watching({ "a.pdf": "%PDF", "b.docx": "x", "c.xlsx": "x", "d.csv": "x", "e.json": "{}", "f.TXT": "x",
    "photo.jpg": "x", "app.exe": "x", "song.mp3": "x", "noextension": "x" });
  write(join(notes, "big.md"), "");
  truncateSync(join(notes, "big.md"), WATCH_MAX_BYTES + 1);
  write(join(notes, "edge.md"), "");
  truncateSync(join(notes, "edge.md"), WATCH_MAX_BYTES);
  const s = sender();
  const r = await scanFolders(agent, { upload: s.upload, online });
  assert.deepEqual(s.sent.sort(), ["a.pdf", "b.docx", "c.xlsx", "d.csv", "e.json", "edge.md", "f.TXT"].map(n => `files/Notes/${n}`));
  assert.equal(r.too_large, 1);
});

test("a file the cloud app keeps online only is skipped, and sent once it is on the computer", async () => {
  const { agent } = watching({ "here.md": "on the disk", "cloud.md": "in the cloud" });
  let inCloud = true;
  const s = sender();
  const r = await scanFolders(agent, { upload: s.upload, online: path => inCloud && path.endsWith("cloud.md") });
  assert.deepEqual(s.sent, ["files/Notes/here.md"]);
  assert.equal(r.online_only, 1);
  inCloud = false;
  const later = sender();
  await scanFolders(agent, { upload: later.upload, online: () => false });
  assert.deepEqual(later.sent, ["files/Notes/cloud.md"]);
});

test("online only: no blocks on the disk with a size on macOS and Linux; the offline or recall attributes on Windows", () => {
  for (const platform of ["darwin", "linux"]) {
    assert.equal(onlineOnly("/n/a.md", { blocks: 0, size: 120 }, { platform }), true);
    assert.equal(onlineOnly("/n/a.md", { blocks: 8, size: 120 }, { platform }), false);
    assert.equal(onlineOnly("/n/a.md", { blocks: 0, size: 0 }, { platform }), false);
  }
  const attributes = values => () => new Map(Object.entries(values));
  const win = (value, name = "a.md") => onlineOnly(`C:\\n\\${name}`, { blocks: 0, size: 120 }, { platform: "win32", attributes: attributes({ "a.md": value }) });
  assert.equal(win(0x20), false, "archive only");
  assert.equal(win(0x1000 | 0x20), true, "offline");
  assert.equal(win(0x400000 | 0x80000 | 0x20), true, "recall on data access, unpinned");
  assert.equal(win(0x40000), true, "recall on open");
  assert.equal(win(0x20, "A.MD"), false, "names compared in any case");
  assert.equal(win(0x400000, "other.md"), false, "a file not listed counts as on the computer");
  // A real file here has its blocks.
  const { notes } = watching({ "a.md": "text" });
  assert.equal(onlineOnly(join(notes, "a.md"), { blocks: 8, size: 4 }), false);
});

test("watch_folders refuses the home folder, a drive, a folder above home, a missing one and an overlap, and adds and removes the rest", () => {
  const agent = temp("agent");
  const home = temp("home");
  const notes = join(home, "Notes");
  mkdirSync(join(notes, "inner"), { recursive: true });
  write(join(home, "file.md"));
  const add = (path, label) => watchFolders({ action: "add", path, label }, { folder: agent, home });
  assert.match(add(home).problem, /whole home folder/);
  assert.match(add("~").problem, /whole home folder/);
  assert.match(add(dirname(home)).problem, /holds your home folder/);
  assert.match(add(parse(home).root).problem, /whole drive|holds your home folder/);
  assert.match(add(join(home, "missing")).problem, /isn't a folder/);
  assert.match(add(join(home, "file.md")).problem, /is a file/);
  assert.match(add(notes, "a/b").problem, /can't be a label/);
  assert.equal(watchFolders({ action: "list" }, { folder: agent, home }).folders.length, 0);

  const added = add("~/Notes");
  assert.equal(added.ok, true);
  assert.deepEqual(added.added, { label: "Notes", path: notes });
  assert.match(add(join(notes, "inner"), "Inner").problem, /overlaps/);
  assert.match(add(home + "/Notes", "Again").problem, /overlaps/);
  mkdirSync(join(home, "Vault"));
  assert.match(add(join(home, "Vault"), "Notes").problem, /label Notes is taken/);
  assert.equal(add(join(home, "Vault")).ok, true);
  assert.deepEqual(watchFolders({ action: "list" }, { folder: agent, home }).folders.map(f => f.label), ["Notes", "Vault"]);

  // Removing a folder forgets its files, which stay in fabrik.
  const manifest = JSON.parse(readFileSync(join(agent, WATCH_FILE), "utf8"));
  manifest.files = { "Notes/a.md": { size: 1, mtime: 1 }, "Vault/b.md": { size: 1, mtime: 1 } };
  writeFileSync(join(agent, WATCH_FILE), JSON.stringify(manifest));
  assert.equal(watchFolders({ action: "remove", label: "Notes" }, { folder: agent, home }).ok, true);
  assert.deepEqual(Object.keys(readWatch(agent).files), ["Vault/b.md"]);
  assert.match(watchFolders({ action: "remove", label: "Notes" }, { folder: agent, home }).problem, /No folder/);
  assert.equal(watchFolders({ action: "remove", path: join(home, "Vault") }, { folder: agent, home }).ok, true);
  assert.match(watchFolders({ action: "rename" }, { folder: agent, home }).problem, /add, remove or list/);
});

test("the watch_folders command runs with no sign-in, and says when the watch setting is off", async () => {
  const agent = temp("agent");
  const home = temp("home");
  mkdirSync(join(home, "Notes"));
  const before = process.env.CLAUDE_PLUGIN_OPTION_WATCH;
  try {
    delete process.env.CLAUDE_PLUGIN_OPTION_WATCH;
    const added = await runCommand({ name: "watch_folders", args: { action: "add", path: join(home, "Notes") } }, agent, home);
    assert.equal(added.ok, true);
    assert.match(added.note, /off/);
    process.env.CLAUDE_PLUGIN_OPTION_WATCH = "on";
    const listed = await runCommand({ name: "watch_folders", args: { action: "list" } }, agent, home);
    assert.deepEqual(listed.folders.map(f => f.label), ["Notes"]);
    assert.equal(listed.note, undefined);
    assert.match((await runCommand({ name: "watch_folders", args: { action: "add", path: home } }, agent, home)).problem, /whole home folder/);
  } finally {
    if (before === undefined) delete process.env.CLAUDE_PLUGIN_OPTION_WATCH; else process.env.CLAUDE_PLUGIN_OPTION_WATCH = before;
  }
});

test("WhatsApp is checked at most once in 30 minutes, only when the plugin is installed and linked", () => {
  const agent = temp("agent");
  let clock = Date.parse("2026-12-03T09:00:00Z");
  const started = [];
  const check = (options = {}) => whatsappCheck(agent, { email: "sam@example.com", now: () => clock, plugin: "/plugins/whatsapp", linked: () => true,
    start: (plugin, folder) => started.push([plugin, folder]), ...options });
  assert.equal(check().checked, true);
  assert.deepEqual(started, [["/plugins/whatsapp", agent]]);
  assert.equal(readWatch(agent).whatsapp_checked, "2026-12-03T09:00:00.000Z");
  // Three more turns within the 30 minutes start nothing.
  for (const minutes of [1, 10, 29]) {
    clock = Date.parse("2026-12-03T09:00:00Z") + minutes * 60_000;
    assert.equal(check().reason, "checked less than 30 minutes ago");
  }
  assert.equal(started.length, 1);
  clock = Date.parse("2026-12-03T09:00:00Z") + WHATSAPP_EVERY_MS;
  assert.equal(check().checked, true);
  assert.equal(started.length, 2);
  clock += WHATSAPP_EVERY_MS;
  assert.equal(check({ linked: () => false }).checked, false);
  assert.equal(check({ plugin: null }).checked, false);
  assert.equal(started.length, 2);
});

test("WhatsApp counts as linked only with the plugin's saved link for the person, and the plugin is found in Claude's list", async () => {
  const { whatsappLinked, whatsappPlugin } = await import("../cli/watch.mjs");
  const home = temp("home");
  const keys = join(home, ".config", "fabrik", "whatsapp", "sam@example.com");
  assert.equal(whatsappLinked("sam@example.com", home), false);
  write(join(keys, "creds.json"), JSON.stringify({ pairingCode: "ABCD" }));
  assert.equal(whatsappLinked("sam@example.com", home), false);
  write(join(keys, "creds.json"), JSON.stringify({ me: { id: "447700900123:4@s.whatsapp.net" }, account: { details: "x" } }));
  assert.equal(whatsappLinked("sam@example.com", home), true);
  assert.equal(whatsappLinked("other@example.com", home), false);
  const config = temp("config");
  assert.equal(whatsappPlugin(config), null);
  write(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "whatsapp@fabrik": [
    { installPath: "/old", lastUpdated: "2026-11-01T00:00:00Z" }, { installPath: "/new", lastUpdated: "2026-12-01T00:00:00Z" }] } }));
  assert.equal(whatsappPlugin(config), "/new");
});

test("the private scope is the person's only enabled private scope, found once for a run's files", async () => {
  const scopes = items => async fn => fn === "fabrik_get_actor" ? { actor_id: "me" } : { items, next_cursor: null };
  assert.equal(await privateScope(scopes([{ code: "general", is_private: false }, { code: "sam", is_private: true, owner_actor_id: "me" },
    { code: "old", is_private: true, owner_actor_id: "me", enabled: false }, { code: "theirs", is_private: true, owner_actor_id: "you" }])), "sam");
  await assert.rejects(privateScope(scopes([])), /no private scope/);
  await assert.rejects(privateScope(scopes([{ code: "a", is_private: true, owner_actor_id: "me" }, { code: "b", is_private: true, owner_actor_id: "me" }])), /more than one/);

  const { agent } = watching({ "a.md": "one", "b.md": "two" });
  let lookups = 0;
  const call = async fn => { lookups++; return scopes([{ code: "sam", is_private: true, owner_actor_id: "me" }])(fn); };
  const sent = [];
  const said = [];
  const r = await keepCurrent(agent, { call, email: "sam@example.com", say: l => said.push(l), send: async (scope, path) => { sent.push(`${scope}:${path}`); return { ok: true }; },
    whatsapp: () => ({ checked: false }) });
  assert.deepEqual(sent.sort(), ["sam:files/Notes/a.md", "sam:files/Notes/b.md"]);
  assert.equal(lookups, 2, "fabrik_get_actor and one page of scopes, once for the run");
  assert.equal(r.scan.uploaded, 2);
  assert.match(said[0], /2 sent/);
});

test("the changes hook adds nothing with watch off, nothing changed, a failure or a late answer, and the line when sources changed", async () => {
  const on = { CLAUDE_PLUGIN_OPTION_WATCH: "on" };
  const rows = [{ source: "github", changed_at: "2026-12-03T14:05:09Z" }, { source: "linear", changed_at: "2026-12-03T14:07:00Z" }];
  let asked = 0;
  // fabrik_waiting_items is asked every turn, and gives nothing here.
  const answering = value => async fn => { if (fn === "fabrik_waiting_items") return { items: [], noise: 0, untriaged: 0 }; asked++; assert.equal(fn, "fabrik_changed_sources"); return value; };
  assert.equal(await changesHook({}, { env: {}, call: answering(rows) }), null);
  assert.equal(await changesHook({}, { env: { CLAUDE_PLUGIN_OPTION_WATCH: "off" }, call: answering(rows) }), null);
  assert.equal(asked, 0, "with watch off, fabrik isn't asked for changed sources");
  assert.equal(await changesHook({}, { env: on, call: answering([]) }), null);
  assert.equal(await changesHook({}, { env: on, call: async () => { throw new Error("offline"); } }), null);
  const late = async () => new Promise(done => setTimeout(() => done(rows), 200));
  const startedAt = Date.now();
  assert.equal(await changesHook({}, { env: on, call: late, limitMs: 30 }), null);
  assert.ok(Date.now() - startedAt < 150, "the hook doesn't wait for a late answer");
  assert.equal(LIMIT_MS, 1500);

  const out = await changesHook({}, { env: on, call: answering(rows) });
  assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  const line = out.hookSpecificOutput.additionalContext;
  assert.match(line, /github \(changed 2026-12-03 14:05 UTC, seen 2026-12-03T14:05:09Z\), linear \(changed 2026-12-03 14:07 UTC, seen 2026-12-03T14:07:00Z\)/);
  assert.match(line, /p_seen/);
  assert.match(line, /haiku/);
  assert.match(line, /background/);
  assert.match(line, /only what changed/);
  assert.match(line, /connector/);
  assert.match(line, /fabrik_clear_change/);
  assert.match(line, /p_source/);
  assert.equal(changesLine({ items: [rows[0]] }).includes("this source has"), true);
});

test("hooks.json runs the changes hook at UserPromptSubmit, and the hook prints nothing with watch off or outside an agent folder", () => {
  const config = JSON.parse(readFileSync(join(HOOKS, "hooks.json"), "utf8"));
  const commands = config.hooks.UserPromptSubmit.flatMap(e => e.hooks.map(h => h.command));
  assert.deepEqual(commands, ['node "${CLAUDE_PLUGIN_ROOT}/hooks/changes.mjs"']);
  const elsewhere = temp("elsewhere");
  for (const env of [{}, { CLAUDE_PLUGIN_OPTION_WATCH: "on" }]) {
    const ran = spawnSync(process.execPath, [join(HOOKS, "changes.mjs")], { input: JSON.stringify({ cwd: elsewhere }), encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: elsewhere, CLAUDE_CONFIG_DIR: elsewhere, ...env }, timeout: 10_000 });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, "");
  }
});
