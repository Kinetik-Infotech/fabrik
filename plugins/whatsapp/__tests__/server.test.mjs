// The plugin's server, started as Claude starts it and called tool by tool: link by code, check, check again, unlink.
// Only WhatsApp's side is a stand-in (hooks.mjs); fabrik's sign-in, scopes and Storage calls go over HTTP to a stand-in
// project, through the same code a real check uses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./client.mjs";
import { dm, savedSignIn, standInFabrik } from "./stand-ins.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MESSAGES = [
  dm("A1", "Are we still on for the 23rd?\nLet me know by Friday."),
  dm("A2", "Yes, see you then", { fromMe: true, at: 1795000100 }),
  { key: { id: "G1", remoteJid: "120363000000000001@g.us", participant: "447222000222@s.whatsapp.net", fromMe: false }, message: { imageMessage: { caption: "the cake" } }, pushName: "Sam", messageTimestamp: 1795000200 },
  { key: { id: "D1", remoteJid: "99988877766655@lid", remoteJidAlt: "447333000333@s.whatsapp.net", fromMe: false }, message: { documentMessage: { fileName: "invoice.pdf" } }, pushName: "Lee", messageTimestamp: 1795086400 },
  { key: { id: "S1", remoteJid: "447111000111@s.whatsapp.net", fromMe: false }, message: { stickerMessage: {} }, pushName: "Kate", messageTimestamp: 1795000300 },
  { key: { id: "B1", remoteJid: "status@broadcast", fromMe: false }, message: { conversation: "a status" }, messageTimestamp: 1795000300 },
];

async function setUp(extra = {}) {
  const home = mkdtempSync(join(tmpdir(), "wa-home-"));
  const fabrik = await standInFabrik();
  const { email } = savedSignIn(home, fabrik.url);
  const messages = join(home, "messages.json");
  const calls = join(home, "calls.jsonl");
  writeFileSync(messages, "[]");
  writeFileSync(calls, "");
  const server = startServer({ HOME: home, FABRIK_SESSION_FOLDER: home, TZ: "Europe/London", WHATSAPP_TEST_HOOKS: join(HERE, "hooks.mjs"), WHATSAPP_TEST_MESSAGES: messages, WHATSAPP_TEST_CALLS: calls, ...extra });
  await server.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  return {
    home, fabrik, server, keys: join(home, ".config", "fabrik", "whatsapp", email),
    queue: list => writeFileSync(messages, JSON.stringify(list)),
    calls: () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)),
    async end() { await server.stop(); await fabrik.close(); },
  };
}

test("link by code, check, check again and unlink, as the person does them", async () => {
  const t = await setUp();
  try {
    const { request, tool } = t.server;
    const tools = (await request("tools/list", {})).result.tools.map(x => x.name);
    assert.deepEqual(tools, ["whatsapp_status", "whatsapp_link", "whatsapp_link_wait", "whatsapp_check", "whatsapp_chats", "whatsapp_choose", "whatsapp_timer", "whatsapp_unlink"]);

    assert.match((await tool("whatsapp_status")).text, /^WhatsApp isn't linked on this computer\.$/m);
    const early = await tool("whatsapp_check");
    assert.equal(early.isError, true);
    assert.match(early.text, /isn't linked/);

    const link = await tool("whatsapp_link", { phone: "+44 7700 900123", history: false });
    assert.match(link.text, /^Code: ABCD-1234$/m);
    assert.match(link.text, /Link with phone number instead/);
    assert.match((await tool("whatsapp_link_wait")).text, /^WhatsApp is linked as \+447700900123\./);
    assert.match((await tool("whatsapp_status")).text, /^WhatsApp is linked as \+447700900123\.$/m);

    t.queue(MESSAGES);
    const check = await tool("whatsapp_check");
    assert.equal(check.isError, false);
    assert.equal(check.text, "Saved in My notes (me_private):\n- whatsapp/Kate.md: 2 new\n- whatsapp/Family.md: 1 new\n- whatsapp/Lee.md: 1 new");
    assert.equal(t.fabrik.files.get("me_private/whatsapp/Kate.md"), [
      "# WhatsApp: Kate (+447111000111)", "<!-- wa-chat:447111000111@s.whatsapp.net -->", "", "## 2026-11-18", "",
      "- 11:06 **Kate:** Are we still on for the 23rd? <!-- wa:A1 -->", "  Let me know by Friday.",
      "- 11:08 **Me:** Yes, see you then <!-- wa:A2 -->", "",
    ].join("\n"));
    assert.equal(t.fabrik.files.get("me_private/whatsapp/Family.md"), "# WhatsApp group: Family\n<!-- wa-chat:120363000000000001@g.us -->\n\n## 2026-11-18\n\n- 11:10 **Sam:** [photo] the cake <!-- wa:G1 -->\n");
    assert.equal(t.fabrik.files.get("me_private/whatsapp/Lee.md"), "# WhatsApp: Lee (+447333000333)\n<!-- wa-chat:447333000333@s.whatsapp.net -->\n\n## 2026-11-19\n\n- 11:06 **Lee:** [document] invoice.pdf <!-- wa:D1 -->\n");
    assert.ok(t.fabrik.uploads.every(u => u.type === "text/markdown"));

    // The same messages again leave every file as it was, and upload nothing.
    const uploads = t.fabrik.uploads.length;
    const again = await tool("whatsapp_check");
    assert.equal(again.text, "No new messages.");
    assert.equal(t.fabrik.uploads.length, uploads);

    // The keys folder is the person's alone.
    assert.equal(statSync(t.keys).mode & 0o777, 0o700);
    for (const f of readdirSync(t.keys)) assert.equal(statSync(join(t.keys, f)).mode & 0o077, 0, f);

    const unlink = await tool("whatsapp_unlink");
    assert.match(unlink.text, /^WhatsApp dropped this device, and the keys folder is deleted\./);
    assert.equal(existsSync(t.keys), false);
    await tool("whatsapp_status");
    assert.equal(existsSync(t.keys), false, "status leaves no keys folder behind");

    const calls = t.calls();
    assert.ok(calls.filter(c => c.op === "connect").every(c => c.markOnlineOnConnect === false && c.syncFullHistory === false));
    assert.deepEqual(calls.filter(c => c.op === "pairing-code"), [{ op: "pairing-code", digits: "447700900123" }]);
    assert.equal(calls.filter(c => c.op === "logout").length, 1);
    assert.equal(calls.filter(c => c.op === "connect").length, calls.filter(c => c.op === "end").length, "every connection is closed");
    assert.ok(t.server.lines.every(line => { try { JSON.parse(line); return true; } catch { return false; } }), "stdout carries JSON-RPC alone");
  } finally { await t.end(); }
});

test("the save list: listed chats are saved, skipped ones never reach fabrik, and the rest wait to be chosen", async () => {
  const t = await setUp();
  try {
    const { tool } = t.server;
    await tool("whatsapp_link", { phone: "+447700900123", history: false });
    await tool("whatsapp_link_wait");
    t.queue(MESSAGES);
    await tool("whatsapp_check");
    assert.match((await tool("whatsapp_status")).text, /^Every chat is saved: there is no save list\.$/m);

    const chats = (await tool("whatsapp_chats")).text;
    assert.match(chats, /^- Kate, in fabrik as whatsapp\/Kate\.md\. saved, as every chat not on the list is\. id: 447111000111@s\.whatsapp\.net$/m);
    assert.match(chats, /^- Lee, in fabrik as whatsapp\/Lee\.md\. .* id: 447333000333@s\.whatsapp\.net$/m);

    // Lee is skipped by his phone number, and his messages come under his LID: the choice holds for both.
    const chose = await tool("whatsapp_choose", { others: "wait", save: ["447111000111@s.whatsapp.net"], skip: ["447333000333@s.whatsapp.net"] });
    assert.match(chose.text, /^Saved at each check: Kate\.$/m);
    assert.match(chose.text, /^Skipped: Lee\. What was saved before stays in fabrik as whatsapp\/Lee\.md\./m);
    assert.match(chose.text, /^1 chat saved in fabrik before isn't on the list, so its new messages wait: Family\.$/m);

    const uploads = t.fabrik.uploads.length;
    const lee = t.fabrik.files.get("me_private/whatsapp/Lee.md");
    t.queue([
      dm("A3", "Running late"),
      { key: { id: "D2", remoteJid: "99988877766655@lid", remoteJidAlt: "447333000333@s.whatsapp.net", fromMe: false }, message: { conversation: "private" }, pushName: "Lee", messageTimestamp: 1795090000 },
      { key: { id: "G2", remoteJid: "120363000000000001@g.us", participant: "447222000222@s.whatsapp.net", fromMe: false }, message: { conversation: "dinner?" }, pushName: "Sam", messageTimestamp: 1795090000 },
    ]);
    const check = await tool("whatsapp_check");
    assert.equal(check.text, [
      "Saved in My notes (me_private):", "- whatsapp/Kate.md: 1 new",
      "1 message from 1 skipped chat was deleted from this computer, unsaved.",
      "1 message from 1 chat not on the save list waits on this computer, unsaved, until the person chooses. whatsapp_chats lists them.",
    ].join("\n"));
    assert.equal(t.fabrik.files.get("me_private/whatsapp/Lee.md"), lee);
    assert.ok(t.fabrik.uploads.slice(uploads).every(u => !u.key.includes("Lee")), "nothing of Lee's went up");
    assert.ok([...t.fabrik.files.values()].every(text => !text.includes("wa:D2")), "Lee's message is in no file");
    assert.doesNotMatch(readFileSync(join(t.keys, "pending.jsonl"), "utf8"), /D2/);
    assert.match((await tool("whatsapp_status")).text, /^Only the chats on the save list are saved: 1 chat saved, 1 chat skipped\.$/m);
    assert.match((await tool("whatsapp_chats")).text, /^- Family, in fabrik as whatsapp\/Family\.md, 1 message waiting\. not chosen: its messages wait\. id: 120363000000000001@g\.us$/m);

    // Choosing the group saves what waited.
    await tool("whatsapp_choose", { save: ["120363000000000001@g.us"] });
    t.queue([]);
    assert.equal((await tool("whatsapp_check")).text, "Saved in My notes (me_private):\n- whatsapp/Family.md: 1 new");

    // The list outlives a relink.
    await tool("whatsapp_link", { phone: "+447700900123", history: false, relink: true });
    await tool("whatsapp_link_wait");
    assert.match((await tool("whatsapp_status")).text, /^Only the chats on the save list are saved: 2 chats saved, 1 chat skipped\.$/m);

    const bad = await tool("whatsapp_choose", { save: ["Kate"] });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /isn't a chat id/);
  } finally { await t.end(); }
});

test("messages taken while fabrik refuses wait on the computer, and the next check saves them", async () => {
  const t = await setUp();
  try {
    const { tool } = t.server;
    await tool("whatsapp_link", { phone: "+447700900123", history: false });
    await tool("whatsapp_link_wait");
    // fabrik refuses the sign-in: the token no longer matches.
    const session = join(t.home, ".config", "supabase-auth", "abcdefghijklmnopqrst", "pat@example.com.json");
    const saved = JSON.parse(readFileSync(session, "utf8"));
    writeFileSync(session, JSON.stringify({ ...saved, accessToken: "token-old" }), { mode: 0o600 });
    t.queue([dm("A1", "first")]);
    const refused = await tool("whatsapp_check");
    assert.equal(refused.isError, true);
    assert.match(refused.text, /The messages weren't saved in fabrik/);
    assert.match(refused.text, /^1 message from 1 chat waits on this computer to be saved at the next check\.$/m);
    assert.equal(t.fabrik.files.size, 0);

    // WhatsApp hands over nothing more: the message is only on this computer now.
    writeFileSync(session, JSON.stringify(saved), { mode: 0o600 });
    t.queue([]);
    const later = await tool("whatsapp_check");
    assert.equal(later.text, "Saved in My notes (me_private):\n- whatsapp/Kate.md: 1 new");
    assert.match(t.fabrik.files.get("me_private/whatsapp/Kate.md"), /\*\*Kate:\*\* first <!-- wa:A1 -->/);
  } finally { await t.end(); }
});

test("a code that was never typed leaves no half-made link: the next whatsapp_link starts fresh with a new code", async () => {
  const t = await setUp({ WHATSAPP_TEST_ACCEPT: "no", WHATSAPP_TEST_LINK_TIMEOUT_MS: "200" });
  try {
    const { tool } = t.server;
    assert.match((await tool("whatsapp_link", { phone: "+447700900123", history: false })).text, /^Code: ABCD-1234$/m);
    const ran = await tool("whatsapp_link_wait");
    assert.equal(ran.isError, true);
    assert.match(ran.text, /The code ran out/);
    const again = await tool("whatsapp_link", { phone: "+447700900123", history: false });
    assert.match(again.text, /^The last code was never typed, so this is a fresh link with a new code\./);
    assert.match(again.text, /^Code: ABCD-1234$/m);
    assert.equal(t.calls().filter(c => c.op === "pairing-code").length, 2);
  } finally { await t.end(); }
});

test("whatsapp_unlink and a relink while a check runs are refused, and the check finishes as it was", async () => {
  const t = await setUp({ WHATSAPP_TEST_LATE_MS: "400", WHATSAPP_TEST_QUIET_MS: "600" });
  try {
    const { tool } = t.server;
    await tool("whatsapp_link", { phone: "+447700900123", history: false });
    await tool("whatsapp_link_wait");
    t.queue([dm("A1", "hi")]);
    const check = tool("whatsapp_check");
    await new Promise(r => setTimeout(r, 100));
    const unlink = await tool("whatsapp_unlink");
    assert.equal(unlink.isError, true);
    assert.match(unlink.text, /^A check is under way/);
    const relink = await tool("whatsapp_link", { phone: "+447700900123", history: false, relink: true });
    assert.equal(relink.isError, true);
    assert.match((await check).text, /whatsapp\/Kate\.md: 1 new/);
    assert.equal(t.calls().filter(c => c.op === "logout").length, 0);
    assert.ok(existsSync(join(t.keys, "creds.json")));
  } finally { await t.end(); }
});

test("a relink keeps the messages waiting to be saved, says so, and the next check saves them", async () => {
  const t = await setUp();
  try {
    const { tool } = t.server;
    await tool("whatsapp_link", { phone: "+447700900123", history: false });
    await tool("whatsapp_link_wait");
    const session = join(t.home, ".config", "supabase-auth", "abcdefghijklmnopqrst", "pat@example.com.json");
    const saved = JSON.parse(readFileSync(session, "utf8"));
    writeFileSync(session, JSON.stringify({ ...saved, accessToken: "token-old" }), { mode: 0o600 });
    t.queue([dm("A1", "kept")]);
    await tool("whatsapp_check");
    const relink = await tool("whatsapp_link", { phone: "+447700900123", history: false, relink: true });
    assert.match(relink.text, /^1 message from the old link waits to be saved\. The first check after the link saves them\./);
    await tool("whatsapp_link_wait");
    writeFileSync(session, JSON.stringify(saved), { mode: 0o600 });
    t.queue([]);
    assert.equal((await tool("whatsapp_check")).text, "Saved in My notes (me_private):\n- whatsapp/Kate.md: 1 new");
  } finally { await t.end(); }
});

test("the timer: on, a run as launchd starts it, status, off, and unlink turning it off", async () => {
  const t = await setUp();
  try {
    const { tool } = t.server;
    const early = await tool("whatsapp_timer", { action: "on", hours: 1 });
    assert.equal(early.isError, true);
    assert.match(early.text, /^WhatsApp isn't linked on this computer, so a timed check would have nothing to read\./);
    await tool("whatsapp_link", { phone: "+447700900123", history: false });
    await tool("whatsapp_link_wait");
    assert.equal((await tool("whatsapp_timer", { action: "on", hours: 25 })).isError, true);

    const on = await tool("whatsapp_timer", { action: "on", hours: 1 });
    assert.equal(on.isError, false);
    assert.match(on.text, /^The timer is on\. launchd checks WhatsApp every hour, with no Claude session and no Claude usage\. Next run: about \w{3} \d+ \w{3}, \d\d:\d\d\.$/m);
    assert.match(on.text, /^The Mac has to be awake\./m);
    const plist = join(t.home, "Library", "LaunchAgents", "tech.fabrik.whatsapp-check.plist");
    const log = join(t.home, "Library", "Logs", "fabrik", "whatsapp-check.log");

    // A run as launchd starts it: the plist's program and launcher, with no Claude session, and the plugin found
    // through installed_plugins.json.
    mkdirSync(join(t.home, ".claude", "plugins"), { recursive: true });
    writeFileSync(join(t.home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "whatsapp@fabrik": [{ scope: "user", installPath: join(HERE, ".."), version: "test" }] } }));
    t.queue([dm("A1", "timed hello")]);
    const [node, launcher] = [...readFileSync(plist, "utf8").matchAll(/<string>(.*?)<\/string>/g)].map(m => m[1]).slice(1, 3);
    const env = { ...process.env, HOME: t.home, TZ: "Europe/London", WHATSAPP_TEST_HOOKS: join(HERE, "hooks.mjs"), WHATSAPP_TEST_MESSAGES: join(t.home, "messages.json"), WHATSAPP_TEST_CALLS: join(t.home, "calls.jsonl") };
    delete env.FABRIK_SESSION_FOLDER;
    const code = await new Promise(res => spawn(node, [launcher], { env }).on("exit", res));
    assert.equal(code, 0);
    assert.match(readFileSync(log, "utf8"), /^\S+Z saved 1 message from 1 chat in me_private\n$/);
    assert.match(t.fabrik.files.get("me_private/whatsapp/Kate.md"), /\*\*Kate:\*\* timed hello <!-- wa:A1 -->/);

    const status = (await tool("whatsapp_status")).text;
    assert.match(status, /^The timer checks WhatsApp every hour, with no Claude session\. Next run: about .+\.$/m);
    assert.match(status, /^Last timed check: \S+Z saved 1 message from 1 chat in me_private$/m);

    const off = await tool("whatsapp_timer", { action: "off" });
    assert.match(off.text, /^The timer is off\./);
    assert.equal(existsSync(plist), false);
    assert.match((await tool("whatsapp_status")).text, /^The timer is off\.$/m);

    await tool("whatsapp_timer", { action: "on", hours: 3 });
    assert.ok(existsSync(plist));
    assert.match((await tool("whatsapp_unlink")).text, /^The timer is off too\.$/m);
    assert.equal(existsSync(plist), false);
    const launchd = t.calls().filter(c => c.op === "launchctl").map(c => c.args[0]);
    assert.deepEqual(launchd.filter(op => op !== "print"), ["bootout", "bootstrap", "bootout", "bootout", "bootstrap", "bootout"]);
  } finally { await t.end(); }
});
