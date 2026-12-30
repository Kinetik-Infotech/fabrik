import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-take-home-")));
process.env.HOME = home;
const { writeSession } = await import("../cli/lib/session.mjs");
const { createTools } = await import("../cli/lib/tools.mjs");

const REF = "abcdefghijklmnopqrst";
const EMAIL = "taker@example.com";
const TOKEN = "at-take";

async function connector() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const reply = (result) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result })); };
    if (req.url !== "/functions/v1/fabrik-apps" || req.headers.authorization !== `Bearer ${TOKEN}` || body.params?.name !== "take_rows") {
      res.writeHead(404); return res.end();
    }
    const args = body.params.arguments;
    calls.push(args);
    if (args.rows.some((r) => r.refuse)) return reply({ isError: true, content: [{ type: "text", text: "Row 1 has no id, the object's key field." }] });
    reply({ content: [{ type: "text", text: JSON.stringify({ source: args.source, object: args.object, rows: args.rows.length, paths: [`sources/${args.source}/${args.object}/2026-12-05/${calls.length}.parquet`], indexed: 1, noted: args.rows.length, history: args.history ? args.rows.length : 0 }) }] });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { calls, url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

const page = (n) => ({ kind: "calendar#events", nextPageToken: null, events: Array.from({ length: n }, (_, i) => ({
  id: `e-${i}`, summary: `Meeting ${i}`, start: { dateTime: "2026-12-07T13:00:00Z" }, end: { dateTime: "2026-12-07T14:00:00Z" },
  ...(i % 7 === 0 ? { recurringEventId: "series-1", originalStartTime: { dateTime: "2026-12-07T13:00:00Z" } } : {}),
})) });

async function setUp() {
  const stand = await connector();
  writeSession(REF, EMAIL, { url: stand.url, publishableKey: "sb_publishable_test", email: EMAIL, refreshToken: "rt-1", accessToken: TOKEN, expiresAt: Date.now() + 3600_000 });
  const agent = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-take-agent-")));
  const config = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-take-config-")));
  const results = join(config, "projects", "-Users-someone-fabrik", "session-1", "tool-results");
  mkdirSync(results, { recursive: true });
  const tools = createTools({ ref: REF, email: EMAIL, agentFolder: agent, configDir: config });
  const call = async (args) => JSON.parse((await tools.callTool("take_rows_file", args)).content[0].text);
  return { stand, agent, config, results, call };
}

test("a saved tool result's 620 events go to take_rows whole, in two calls of at most 500, every field as given", async () => {
  const { stand, results, call } = await setUp();
  try {
    const file = join(results, "mcp-calendar-list_events-1.txt");
    const given = page(620);
    writeFileSync(file, JSON.stringify(given));
    const out = await call({ source: "calendar_work", object: "events", rows_file: file, history: true });
    assert.equal(out.ok, true, out.problem);
    assert.equal(out.result.rows, 620);
    assert.equal(out.result.calls, 2);
    assert.deepEqual(stand.calls.map((c) => c.rows.length), [500, 120]);
    assert.deepEqual(stand.calls.flatMap((c) => c.rows), given.events);
    assert.ok(stand.calls.every((c) => c.history === true && c.source === "calendar_work" && c.object === "events"));
  } finally { stand.close(); }
});

test("the content blocks Claude Code saves are read, list names a list inside, and a refusal stops the calls and is given", async () => {
  const { stand, agent, results, call } = await setUp();
  try {
    const blocks = join(results, "mcp-calendar-list_events-2.txt");
    writeFileSync(blocks, JSON.stringify([{ type: "text", text: JSON.stringify({ data: { items: page(3).events } }) }]));
    const nested = await call({ source: "calendar_work", object: "events", rows_file: blocks, list: "data.items" });
    assert.equal(nested.ok, true, nested.problem);
    assert.equal(nested.result.rows, 3);
    const bad = join(agent, "page.json");
    writeFileSync(bad, JSON.stringify({ events: [...page(600).events.slice(0, 500), { refuse: true }, ...page(3).events] }));
    const refused = await call({ source: "calendar_work", object: "events", rows_file: bad });
    assert.equal(refused.ok, false);
    assert.match(refused.problem, /^Rows 501 to 504 were refused: Row 1 has no id/);
    assert.equal(refused.taken.rows, 500);
    const wrong = await call({ source: "calendar_work", object: "events", rows_file: bad, list: "calendars" });
    assert.match(wrong.problem, /calendars in .* is not a list of rows\. The file holds: events\./);
  } finally { stand.close(); }
});

test("a file outside the agent folder and the session's tool results is refused before anything is sent", async () => {
  const { stand, config, call } = await setUp();
  try {
    const elsewhere = join(realpathSync(mkdtempSync(join(tmpdir(), "fabrik-take-else-"))), "page.json");
    writeFileSync(elsewhere, JSON.stringify(page(2)));
    const deeper = join(config, "projects", "page.json");
    writeFileSync(deeper, JSON.stringify(page(2)));
    for (const file of [elsewhere, deeper]) {
      const out = await call({ source: "calendar_work", object: "events", rows_file: file });
      assert.equal(out.ok, false);
      assert.match(out.problem, /neither directly inside the agent folder nor a tool result/);
    }
    assert.equal(stand.calls.length, 0);
  } finally { stand.close(); }
});

test("changed_since sends only the rows changed after the cursor, whatever their zone, and any row with no time", async () => {
  const { stand, agent, call } = await setUp();
  try {
    const updated = ["2026-12-20T10:06:48Z", "2026-12-20T10:06:49Z", "2026-12-20T10:06:49.001Z", "2026-12-20T10:30:00+01:00", "2026-12-29T20:50:52Z", undefined];
    const given = page(updated.length).events.map((event, i) => ({ ...event, ...(updated[i] ? { updated: updated[i] } : {}) }));
    const file = join(agent, "window.json");
    writeFileSync(file, JSON.stringify({ events: given }));
    const args = { source: "calendar_work", object: "events", rows_file: file, changed_field: "updated" };
    const out = await call({ ...args, changed_since: "2026-12-20T10:06:49Z" });
    assert.equal(out.ok, true, out.problem);
    assert.deepEqual([out.result.rows, out.result.unchanged, out.result.latest], [3, 3, updated[4]]);
    assert.deepEqual(stand.calls.flatMap((c) => c.rows), [given[2], given[4], given[5]]);
    writeFileSync(file, JSON.stringify({ events: given.slice(0, 5) }));
    const none = await call({ ...args, changed_since: "2026-12-30T00:00:00Z" });
    assert.deepEqual([none.ok, none.result.rows, none.result.unchanged, none.result.latest], [true, 0, 5, "2026-12-30T00:00:00Z"]);
    assert.equal(stand.calls.length, 1, "nothing is sent when no row changed");
  } finally { stand.close(); }
});

test("a row whose time has no zone, or is no time, is sent on a computer in any zone, and never sets latest", async () => {
  const { stand, agent, call } = await setUp();
  const zone = process.env.TZ;
  try {
    process.env.TZ = "Asia/Tokyo";
    const updated = ["2026-12-20T09:00:00Z", "2026-12-20T11:00:00", "12", null, "2026-12-20T12:00:00+01:00", "2026-12-20T10:30:00Z"];
    const given = page(updated.length).events.map((event, i) => ({ ...event, updated: updated[i] }));
    const file = join(agent, "window.json");
    writeFileSync(file, JSON.stringify({ events: given }));
    const out = await call({ source: "calendar_work", object: "events", rows_file: file, changed_field: "updated", changed_since: "2026-12-20T10:06:49Z" });
    assert.deepEqual([out.ok, out.result.rows, out.result.unchanged, out.result.latest], [true, 5, 1, updated[4]]);
    assert.deepEqual(stand.calls.flatMap((c) => c.rows), given.slice(1));
  } finally {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    stand.close();
  }
});

test("changed_field alone sends every row and gives the latest time, for an object with no cursor yet", async () => {
  const { stand, agent, call } = await setUp();
  try {
    const updated = ["2026-12-29T20:50:52Z", "2026-12-20T10:06:48Z"];
    const file = join(agent, "window.json");
    writeFileSync(file, JSON.stringify({ events: page(2).events.map((event, i) => ({ ...event, updated: updated[i] })) }));
    const out = await call({ source: "calendar_work", object: "events", rows_file: file, changed_field: "updated" });
    assert.deepEqual([out.ok, out.result.rows, out.result.unchanged, out.result.latest], [true, 2, 0, updated[0]]);
  } finally { stand.close(); }
});

test("dated_from also sends the unchanged rows dated from then on, in any form of date, and latest never falls below the cursor", async () => {
  const { stand, agent, call } = await setUp();
  try {
    const starts = [{ dateTime: "2027-12-18T10:00:00Z" }, { dateTime: "2027-12-19T10:00:00+01:00", timeZone: "Europe/Paris" }, { date: "2027-12-19" }, { date: "2027-12-17" },
      { dateTime: "2027-12-18T13:00:00", timeZone: "Pacific/Honolulu" }, "2027-12-25", undefined];
    const given = page(starts.length).events.map((event, i) => ({ ...event, start: starts[i], updated: "2026-01-05T09:00:00Z" }));
    const file = join(agent, "window.json");
    writeFileSync(file, JSON.stringify({ events: given }));
    const args = { source: "calendar_work", object: "events", rows_file: file, changed_field: "updated", changed_since: "2026-12-20T10:06:49Z", dated_field: "start" };
    const out = await call({ ...args, dated_from: "2027-12-19" });
    assert.deepEqual([out.ok, out.result?.rows, out.result?.unchanged, out.result?.latest], [true, 5, 2, args.changed_since], out.problem);
    assert.deepEqual(stand.calls.flatMap((c) => c.rows).map((r) => r.id), ["e-1", "e-2", "e-4", "e-5", "e-6"]);
    assert.match((await call(args)).problem, /dated_field and dated_from together/);
    assert.match((await call({ ...args, dated_from: "next year" })).problem, /dated_from must be a date/);
    assert.equal(stand.calls.length, 1);
  } finally { stand.close(); }
});

test("a changed_since later than now sends every row, and latest is the rows' own", async () => {
  const { stand, agent, call } = await setUp();
  try {
    const updated = ["2026-01-05T09:00:00Z", "2026-01-06T09:00:00Z"];
    const file = join(agent, "window.json");
    writeFileSync(file, JSON.stringify({ events: page(2).events.map((event, i) => ({ ...event, updated: updated[i] })) }));
    const out = await call({ source: "calendar_work", object: "events", rows_file: file, changed_field: "updated", changed_since: "2999-01-01T00:00:00Z" });
    assert.deepEqual([out.ok, out.result.rows, out.result.unchanged, out.result.latest], [true, 2, 0, updated[1]]);
  } finally { stand.close(); }
});

test("a changed_since without its field, or that is no zoned time, is refused before anything is sent", async () => {
  const { stand, agent, call } = await setUp();
  try {
    const file = join(agent, "window.json");
    writeFileSync(file, JSON.stringify(page(2)));
    const args = { source: "calendar_work", object: "events", rows_file: file };
    assert.match((await call({ ...args, changed_since: "2026-12-20T10:06:49Z" })).problem, /Give changed_field with changed_since/);
    assert.match((await call({ ...args, changed_field: "updated", changed_since: "last week" })).problem, /ISO time with its zone/);
    assert.equal(stand.calls.length, 0);
  } finally { stand.close(); }
});
