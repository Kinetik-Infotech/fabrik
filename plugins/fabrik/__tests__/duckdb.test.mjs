import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { literal, openDatabase, writeParquet } from "../cli/lib/duckdb.mjs";
import { runQuery, toParquet } from "../cli/query.mjs";
import { driftHandler, matchHandler, profileHandler, work } from "../cli/work.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOP = join(HERE, "sources", "shop-customers.jsonl");
const ACCOUNTS = join(HERE, "sources", "accounts-companies.jsonl");

function folderStorage() {
  const root = mkdtempSync(join(tmpdir(), "fabrik-storage-"));
  const lists = [];
  return {
    root, lists,
    local: (bucket, path) => join(root, bucket, path),
    async list(bucket, prefix) {
      lists.push(`${bucket}/${prefix}`);
      const out = [];
      const walk = folder => {
        const full = join(root, bucket, folder);
        if (!existsSync(full)) return;
        for (const name of readdirSync(full).sort()) {
          const path = `${folder.replace(/\/$/, "")}/${name}`;
          if (statSync(join(root, bucket, path)).isDirectory()) walk(path); else out.push(path);
        }
      };
      walk(prefix.replace(/\/$/, ""));
      return out;
    },
    async listed(bucket, prefix) {
      return (await this.list(bucket, prefix)).map(path => ({ path, taken: statSync(join(root, bucket, path)).mtime.toISOString() }));
    },
    async upload(bucket, path, bytes) {
      const file = join(root, bucket, path);
      if (existsSync(file)) throw new Error(`${bucket}/${path} is already there.`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
      return `${bucket}/${path}`;
    },
  };
}

const SCOPES = {
  shop: { source: "shop", system: "Made-up Shop", scope: "systems", bucket: "systems", folder: "sources/shop/", last_copy: "2026-03-06T02:00:00Z",
    objects: [{ name: "customers", key: "id", date: "created", last_copy: "2026-03-06T02:00:00Z" }] },
  accounts: { source: "accounts", system: "Made-up Accounts", scope: "systems", bucket: "systems", folder: "sources/accounts/", last_copy: "2026-03-04",
    objects: [{ name: "companies", key: "ref", date: "updated", last_copy: "2026-03-04" }] },
  diary: { source: "diary", system: "Made-up Diary", scope: "systems", bucket: "systems", folder: "sources/diary/", last_copy: "2026-05-02",
    objects: [{ name: "events", key: "id", date: "updated", last_copy: "2026-05-02" }] },
};

function fabrik({ jobs = [], banned = [], profile = null } = {}) {
  const waiting = [...jobs], calls = [], finished = [];
  const call = async (fn, args) => {
    calls.push({ fn, args });
    switch (fn) {
      case "fabrik_claim_job": return { job: waiting.shift() ?? null };
      case "fabrik_waiting_jobs": return { waiting: [] };
      case "fabrik_finish_job": finished.push(args); return { job: { job_id: args.p_job } };
      case "fabrik_query_scope": return SCOPES[args.p_source] ?? { refused: true, problem: `You may not read the scope of ${args.p_source}.` };
      case "fabrik_find_records": return { items: profile ? [{ record_id: "profile-1", title: args.p_title }] : [] };
      case "fabrik_show_record": return { record_id: "profile-1", payload: { properties: { profile } } };
      case "fabrik_add_record": return { record_id: "evidence-1" };
      case "fabrik_change_properties": return { record_id: args.p_record };
      case "fabrik_link": return { linked: true };
      case "fabrik_add_source_job": return { job_id: `job-${calls.length}` };
      case "fabrik_save_matches": {
        const key = m => `${m.a.key}|${m.b.key}`;
        const skipped = args.p_matches.filter(m => banned.includes(key(m))).length;
        return { saved: args.p_matches.length - skipped, already: 0, skipped_banned: skipped };
      }
      default: throw new Error(`unexpected ${fn}`);
    }
  };
  return { call, calls, finished, of: fn => calls.filter(c => c.fn === fn).map(c => c.args) };
}

async function copies() {
  const storage = folderStorage();
  const { call } = fabrik();
  const shop = await toParquet({ source: "shop", object: "customers", files: [SHOP] }, { call, storage });
  const accounts = await toParquet({ source: "accounts", object: "companies", files: [ACCOUNTS] }, { call, storage });
  return { storage, shop, accounts };
}

const MATCH_JOB = { job_id: "match-1", kind: "match", payload: { objects: [
  { source: "shop", object: "customers", key: "id", fields: { name: "name", email: "email", phone: "phone", postcode: "postcode" }, country: "GB" },
  { source: "accounts", object: "companies", key: "ref", label: "company", fields: { company: "company", email: "email", phone: "tel", address: "address" }, country: "GB" },
] } };

test("to-parquet writes one file for each day of the rows' dates under the source's folder, and replaces none", async () => {
  const { storage, shop } = await copies();
  try {
    assert.equal(shop.ok, true, shop.problem);
    assert.equal(shop.rows, 6);
    assert.deepEqual(shop.paths, ["2026-03-05", "2026-03-02", "2026-02-27", "2026-02-20", "2026-01-11"].map(d => `systems/sources/shop/customers/${d}/1.parquet`));
    assert.match(shop.newest, /^2026-03-05 09:15:00/);
    assert.match(shop.oldest, /^2026-01-11 12:00:00/);
    const again = await toParquet({ source: "shop", object: "customers", files: [SHOP] }, { call: fabrik().call, storage });
    assert.ok(again.paths.every(p => p.endsWith("/2.parquet")), again.paths.join(", "));
    const db = await openDatabase();
    try {
      const rows = await db.all(`SELECT id FROM read_parquet(${literal(storage.local("systems", "sources/shop/customers/2026-03-02/1.parquet"))})`);
      assert.deepEqual(rows.map(r => r.id), ["c-1", "c-2"]);
    } finally { db.close(); }
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("writeParquet sorts by date, then key, in blocks of 10,240 rows, the last one smaller", async () => {
  const db = await openDatabase();
  const out = join(mkdtempSync(join(tmpdir(), "fabrik-parquet-")), "rows.parquet");
  try {
    const rows = Array.from({ length: 25000 }, (_, i) => ({ key: `k-${String(24999 - i).padStart(5, "0")}`, day: `2026-0${1 + (i % 3)}-01` }));
    const written = await writeParquet(db, rows, { date: "day", key: "key" }, out);
    assert.deepEqual(written, { rows: 25000, newest: "2026-03-01", oldest: "2026-01-01" });
    const blocks = await db.all(`SELECT DISTINCT row_group_id, row_group_num_rows FROM parquet_metadata(${literal(out)}) ORDER BY 1`);
    assert.deepEqual(blocks.map(b => b.row_group_num_rows), [10240, 10240, 4520]);
    const first = await db.all(`SELECT day::VARCHAR AS day, key FROM read_parquet(${literal(out)}) LIMIT 2`);
    assert.deepEqual(first, [{ day: "2026-01-01", key: "k-00000" }, { day: "2026-01-01", key: "k-00003" }]);
  } finally { db.close(); rmSync(dirname(out), { recursive: true, force: true }); }
});

test("the profile job saves each field's type, empty and distinct counts, likely key and samples as evidence, and asks for terms", async () => {
  const { storage } = await copies();
  const f = fabrik({ jobs: [{ job_id: "profile-job", kind: "profile", payload: { source: "shop", object: "customers" } }] });
  try {
    const run = await work({ call: f.call, handlers: { profile: profileHandler({ storage }) }, battery: () => false });
    assert.deepEqual(run.problems, []);
    assert.deepEqual(f.finished, [{ p_job: "profile-job", p_result: { rows: 6, fields: 6, evidence: "evidence-1" } }]);
    const [added] = f.of("fabrik_add_record");
    assert.equal(added.p_scope, "systems");
    assert.equal(added.p_kind, "evidence");
    assert.equal(added.p_title, "Profile: shop customers");
    assert.deepEqual(Object.keys(added.p_fields).sort(), ["limitations", "properties", "source_date", "source_reference", "standing", "summary", "type"]);
    assert.equal(added.p_fields.standing, "observed");
    const fields = Object.fromEntries(added.p_fields.properties.profile.fields.map(x => [x.field, x]));
    assert.deepEqual(Object.keys(fields), ["id", "name", "email", "phone", "postcode", "created"]);
    assert.deepEqual(fields.id, { field: "id", type: "VARCHAR", empty: 0, distinct_values: 6, likely_key: true, avg_length: 3, with_lines: 0, samples: ["c-1", "c-2", "c-3", "c-4", "c-5"] });
    assert.equal(fields.phone.empty, 2);
    assert.equal(fields.phone.distinct_values, 4);
    assert.equal(fields.phone.likely_key, false);
    assert.equal(fields.phone.samples.length, 4);
    assert.match(fields.created.type, /^TIMESTAMP/);
    assert.deepEqual(f.of("fabrik_link"), [{ p_record: "evidence-1", p_target: "Source: shop", p_relation: "describes", p_reason: "The profile describes the source's object." }]);
    const [job] = f.of("fabrik_add_source_job");
    assert.equal(job.p_source, "shop");
    assert.equal(job.p_kind, "propose_terms");
    assert.equal(job.p_payload.object, "customers");
    assert.equal(job.p_payload.profile.fields.length, 6);
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("the profile gives each field's average length and how many values hold a line break, which Data mapper types long text by", async () => {
  const db = await openDatabase();
  try {
    await db.run(`CREATE TEMP TABLE notes AS SELECT * FROM (VALUES ('n-1', 'Hi', repeat('a', 300)), ('n-2', 'Re: Hi', 'one' || chr(10) || 'two'), ('n-3', NULL, ''))
      AS t(id, subject, body)`);
    await db.run("CREATE OR REPLACE TEMP VIEW src AS SELECT * FROM notes");
    const fields = Object.fromEntries((await db.all(readFileSync(join(HERE, "..", "cli", "sql", "profile.sql"), "utf8"))).map(x => [x.field, x]));
    assert.deepEqual([fields.subject.avg_length, fields.subject.with_lines], [4, 0]);
    assert.deepEqual([fields.body.avg_length, fields.body.with_lines, fields.body.empty], [154, 1, 1]);
  } finally { db.close(); }
});

test("the match job saves the 3 shared customers with their reasons, sends a doubtful pair to match_judge, and counts a banned pair", async () => {
  const { storage } = await copies();
  try {
    const f = fabrik({ jobs: [MATCH_JOB] });
    const run = await work({ call: f.call, handlers: { match: matchHandler({ storage }) }, battery: () => false });
    assert.deepEqual(run.problems, []);
    const saved = f.of("fabrik_save_matches").flatMap(c => { assert.equal(c.p_job, "match-1"); return c.p_matches; });
    const pairs = saved.map(m => ({ pair: `${m.a.source}/${m.a.key}=${m.b.source}/${m.b.key}`, reason: m.reason }));
    assert.deepEqual(pairs, [
      { pair: "shop/c-1=accounts/A100", reason: { rule: "email", values: ["ada@brightwater.example"] } },
      { pair: "shop/c-2=accounts/A101", reason: { rule: "phone", values: ["+447700900123"] } },
      { pair: "shop/c-3=accounts/A102", reason: { rule: "name_postcode", values: ["quentin marlowe", "marlowe quentin ltd", "ZZ3 3CC"] } },
    ]);
    assert.ok(saved.every(m => m.confidence >= 0.9 && m.confidence <= 1), saved.map(m => m.confidence).join(", "));
    assert.deepEqual(saved[0].a, { source: "shop", object: "customers", key: "c-1", label: "Ada Brightwater" });
    assert.deepEqual(saved[0].b, { source: "accounts", object: "companies", key: "A100", label: "Brightwater Design Ltd" });
    const judge = f.of("fabrik_add_source_job");
    assert.equal(judge.length, 1);
    assert.equal(judge[0].p_kind, "match_judge");
    const [pair] = judge[0].p_payload.pairs;
    assert.equal(judge[0].p_payload.pairs.length, 1);
    assert.equal(`${pair.a.key}=${pair.b.key}`, "c-4=A103");
    assert.ok(pair.confidence < 0.9 && pair.confidence >= 0.5, String(pair.confidence));
    assert.equal(pair.a.fields.email, "jobs@smithplumbing.example");
    assert.equal(pair.b.fields.address, "22 Canal Street, Lowtown, ZZ4 4DD");
    const { judge_jobs: jobs, ...result } = f.finished[0].p_result;
    assert.deepEqual(result, { records: 12, saved: 3, already: 0, skipped_banned: 0, to_judge: 1, across_scopes: 0 });
    assert.equal(jobs.length, 1);

    const banned = fabrik({ jobs: [MATCH_JOB], banned: ["c-2|A101"] });
    await work({ call: banned.call, handlers: { match: matchHandler({ storage }) }, battery: () => false });
    assert.equal(banned.finished[0].p_result.saved, 2);
    assert.equal(banned.finished[0].p_result.skipped_banned, 1);
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("a doubtful pair whose records are in two scopes goes to no match_judge job, and is only counted", async () => {
  const shared = SCOPES.accounts;
  SCOPES.accounts = { ...shared, scope: "systems_accounts", bucket: "systems_accounts" };
  const { storage } = await copies();
  try {
    const f = fabrik({ jobs: [MATCH_JOB] });
    const run = await work({ call: f.call, handlers: { match: matchHandler({ storage }) }, battery: () => false });
    assert.deepEqual(run.problems, []);
    assert.deepEqual(f.of("fabrik_add_source_job"), []);
    const { judge_jobs: jobs, ...result } = f.finished[0].p_result;
    assert.deepEqual(result, { records: 12, saved: 3, already: 0, skipped_banned: 0, to_judge: 0, across_scopes: 1 });
    assert.deepEqual(jobs, []);
  } finally { SCOPES.accounts = shared; rmSync(storage.root, { recursive: true, force: true }); }
});

test("the drift job asks for terms only when a field appeared, disappeared or changed type", async () => {
  const { storage } = await copies();
  try {
    const same = fabrik({ jobs: [{ job_id: "d1", kind: "profile", payload: { source: "shop", object: "customers" } }] });
    await work({ call: same.call, handlers: { profile: profileHandler({ storage }) }, battery: () => false });
    const profile = same.of("fabrik_add_record")[0].p_fields.properties.profile;

    const unchanged = fabrik({ jobs: [{ job_id: "d2", kind: "drift", payload: { source: "shop", object: "customers" } }], profile });
    await work({ call: unchanged.call, handlers: { drift: driftHandler({ storage }) }, battery: () => false });
    assert.deepEqual(unchanged.finished[0].p_result, { rows: 6, fields: 6, changes: [], proposed: false });
    assert.deepEqual(unchanged.of("fabrik_add_source_job"), []);

    const older = { ...profile, fields: [...profile.fields.filter(x => x.field !== "phone").map(x => x.field === "id" ? { ...x, type: "BIGINT" } : x), { field: "fax", type: "VARCHAR" }] };
    const drifted = fabrik({ jobs: [{ job_id: "d3", kind: "drift", payload: { source: "shop", object: "customers" } }], profile: older });
    await work({ call: drifted.call, handlers: { drift: driftHandler({ storage }) }, battery: () => false });
    assert.deepEqual(drifted.finished[0].p_result.changes, [
      { field: "phone", change: "appeared", type_before: null, type_now: "VARCHAR" },
      { field: "id", change: "changed type", type_before: "BIGINT", type_now: "VARCHAR" },
      { field: "fax", change: "disappeared", type_before: "VARCHAR", type_now: null },
    ]);
    assert.deepEqual(drifted.of("fabrik_change_properties").map(c => c.p_record), ["profile-1"]);
    assert.equal(drifted.of("fabrik_add_source_job")[0].p_kind, "propose_terms");
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("fabrik query answers from the copies, names the system and the last copy, and binds every value", async () => {
  const { storage } = await copies();
  const { call } = fabrik();
  try {
    const recent = await runQuery({ source: "shop", object: "customers", columns: ["id", "name"],
      filters: [{ column: "created", op: ">=", value: "2026-03-01" }, { column: "name", op: "contains", value: "'; DROP TABLE src; --" }] }, { call, storage });
    assert.equal(recent.ok, true, recent.problem);
    assert.deepEqual(recent.rows, []);
    const answer = await runQuery({ source: "shop", object: "customers", columns: ["id", "name"],
      filters: [{ column: "created", op: ">=", value: "2026-03-01" }], order: [{ column: "id", desc: true }] }, { call, storage });
    assert.deepEqual(answer.rows, [{ id: "c-3", name: "Quentin Marlowe" }, { id: "c-2", name: "Teodor Quillfeather" }, { id: "c-1", name: "Ada Brightwater" }]);
    assert.equal(answer.system, "Made-up Shop");
    assert.equal(answer.note, "From Made-up Shop, customers, as last copied on 2026-03-06.");
    const totals = await runQuery({ source: "accounts", object: "companies", totals: [{ fn: "count" }],
      filters: [{ column: "company", op: "contains", value: "smith" }] }, { call, storage });
    assert.deepEqual(totals.rows, [{ count: 2 }]);
    const unknown = await runQuery({ source: "shop", object: "customers", columns: ["salary"] }, { call, storage });
    assert.equal(unknown.ok, false);
    assert.match(unknown.problem, /salary is not a field of customers/);
    const tooMany = await runQuery({ source: "shop", object: "customers", limit: 1001 }, { call, storage });
    assert.equal(tooMany.ok, false);
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("fabrik query gives each key's newest row, every row with versions all, and a field only a later file holds", async () => {
  const { storage } = await copies();
  const { call } = fabrik();
  const work = mkdtempSync(join(tmpdir(), "fabrik-again-"));
  try {
    const first = readFileSync(SHOP, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).find(r => r.id === "c-2");
    const again = join(work, "again.jsonl");
    writeFileSync(again, JSON.stringify({ ...first, name: "Teodor Quillfeather-Hale", tier: "gold" }) + "\n");
    const taken = await toParquet({ source: "shop", object: "customers", files: [again] }, { call, storage });
    assert.equal(taken.ok, true, taken.problem);
    const latest = await runQuery({ source: "shop", object: "customers", columns: ["id", "name", "tier"], filters: [{ column: "id", op: "=", value: "c-2" }] }, { call, storage });
    assert.equal(latest.ok, true, latest.problem);
    assert.deepEqual(latest.rows, [{ id: "c-2", name: "Teodor Quillfeather-Hale", tier: "gold" }]);
    const all = await runQuery({ source: "shop", object: "customers", columns: ["name"], filters: [{ column: "id", op: "=", value: "c-2" }],
      order: [{ column: "name" }], versions: "all" }, { call, storage });
    assert.deepEqual(all.rows.map(r => r.name), ["Teodor Quillfeather", "Teodor Quillfeather-Hale"]);
    const old = await runQuery({ source: "shop", object: "customers", columns: ["id"], filters: [{ column: "name", op: "=", value: "Teodor Quillfeather" }] }, { call, storage });
    assert.deepEqual(old.rows, []);
  } finally { rmSync(storage.root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
});

test("fabrik query gives a key's row copied last, though its date moved it to an earlier day's folder", async () => {
  const { storage } = await copies();
  const { call } = fabrik();
  const work = mkdtempSync(join(tmpdir(), "fabrik-moved-"));
  try {
    const day = new Date(Date.now() - 86_400_000);
    for (const path of await storage.list("systems", "sources/shop/customers/")) utimesSync(join(storage.root, "systems", path), day, day);
    const first = readFileSync(SHOP, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).find(r => r.id === "c-2");
    const again = join(work, "again.jsonl");
    writeFileSync(again, JSON.stringify({ ...first, name: "Teodor Moved", created: "2026-02-20T09:00:00Z" }) + "\n");
    const taken = await toParquet({ source: "shop", object: "customers", files: [again] }, { call, storage });
    assert.equal(taken.ok, true, taken.problem);
    const latest = await runQuery({ source: "shop", object: "customers", columns: ["id", "name"], filters: [{ column: "id", op: "=", value: "c-2" }] }, { call, storage });
    assert.equal(latest.ok, true, latest.problem);
    assert.deepEqual(latest.rows, [{ id: "c-2", name: "Teodor Moved" }]);
  } finally { rmSync(storage.root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
});

test("to-parquet gives a row changed between two pages of one call its later page's version, and keeps both with versions all", async () => {
  const storage = folderStorage(), { call } = fabrik(), work = mkdtempSync(join(tmpdir(), "fabrik-pages-"));
  try {
    const pages = [["first.jsonl", { id: "e-1", summary: "Harbour walk", updated: "2026-05-05T09:00:00Z" }], ["second.jsonl", { id: "e-1", summary: "Harbour run", updated: "2026-05-01T09:00:00Z" }]]
      .map(([name, row]) => { writeFileSync(join(work, name), JSON.stringify(row) + "\n"); return join(work, name); });
    const taken = await toParquet({ source: "diary", object: "events", files: pages }, { call, storage });
    assert.equal(taken.ok, true, taken.problem);
    assert.equal(taken.rows, 2);
    const ask = q => runQuery({ source: "diary", object: "events", columns: ["summary"], order: [{ column: "summary" }], ...q }, { call, storage });
    assert.deepEqual((await ask({})).rows, [{ summary: "Harbour run" }]);
    assert.deepEqual((await ask({ versions: "all" })).rows, [{ summary: "Harbour run" }, { summary: "Harbour walk" }]);
    assert.deepEqual((await ask({ filters: [{ column: "updated", op: "between", value: ["2026-04-30", "2026-05-01"] }] })).rows, [{ summary: "Harbour run" }]);
  } finally { rmSync(storage.root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
});

async function diaryCopies(batches) {
  const storage = folderStorage();
  const { call } = fabrik();
  const folder = mkdtempSync(join(tmpdir(), "fabrik-diary-"));
  try {
    for (const [i, rows] of batches.entries()) {
      const file = join(folder, `${i}.jsonl`);
      writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
      const taken = await toParquet({ source: "diary", object: "events", files: [file] }, { call, storage });
      assert.equal(taken.ok, true, taken.problem);
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
  return { storage, call };
}

const WRITTEN = [
  { id: "e-1", updated: "2026-04-01T09:00:00Z", summary: "Harbour walk", start: "2026-05-09T18:30:00+01:00", organizer: "ann@quay.example", attendees: "ann@quay.example, bo@quay.example", rank: "first" },
  { id: "e-2", updated: "2026-04-01T09:05:00Z", summary: "Tide day", start: "2026-05-10", organizer: "ann@quay.example", attendees: "ann@quay.example", rank: "second" },
];
const NESTED = [
  { id: "e-3", updated: "2026-04-02T09:00:00Z", summary: "Crane check", start: { dateTime: "2026-06-03T14:00:00Z", timeZone: "Europe/London" }, organizer: { email: "bo@quay.example", self: true }, attendees: [{ email: "cy@quay.example", self: false }], rank: 3 },
  { id: "e-4", updated: "2026-04-02T09:05:00Z", summary: "Regatta", start: { date: "2026-07-04" }, organizer: { email: "ann@quay.example", self: false }, attendees: [], rank: 4 },
];

for (const [order, batches] of [["text first", [WRITTEN, NESTED]], ["nested first", [NESTED, WRITTEN]]])
  test(`fabrik query answers from copies whose files hold a field as text in one and nested in another, ${order}`, async () => {
    const { storage, call } = await diaryCopies(batches);
    try {
      const ask = q => runQuery({ source: "diary", object: "events", ...q }, { call, storage });
      const all = await ask({ columns: ["id", "start"], order: [{ column: "start" }] });
      assert.equal(all.ok, true, all.problem);
      assert.deepEqual(all.rows, [{ id: "e-1", start: "2026-05-09T18:30:00+01:00" }, { id: "e-2", start: "2026-05-10" },
        { id: "e-3", start: "2026-06-03T14:00:00Z" }, { id: "e-4", start: "2026-07-04" }]);
      const june = await ask({ columns: ["id"], filters: [{ column: "start", op: "between", value: ["2026-06-01", "2026-06-30"] }] });
      assert.deepEqual(june.rows, [{ id: "e-3" }]);
      const people = await ask({ columns: ["id", "organizer", "attendees", "rank"], filters: [{ column: "organizer", op: "contains", value: "bo@quay" }] });
      assert.deepEqual(people.rows, [{ id: "e-3", organizer: '{"email":"bo@quay.example","self":true}', attendees: '[{"email":"cy@quay.example","self":false}]', rank: "3" }]);
      const whole = await ask({ versions: "all" });
      assert.equal(whole.ok, true, whole.problem);
      assert.equal(whole.row_count, 4);
    } finally { rmSync(storage.root, { recursive: true, force: true }); }
  });

test("a field nested in every file that holds a value stays nested, though another file holds it empty or not at all", async () => {
  const bare = [{ id: "e-5", updated: "2026-04-03T09:00:00Z", summary: "Net mending", start: null }];
  const { storage, call } = await diaryCopies([NESTED, bare]);
  try {
    const out = await runQuery({ source: "diary", object: "events", columns: ["id", "start", "organizer"], order: [{ column: "id" }] }, { call, storage });
    assert.equal(out.ok, true, out.problem);
    assert.equal(out.rows[0].start.timeZone, "Europe/London");
    assert.equal(out.rows[0].organizer.email, "bo@quay.example");
    assert.deepEqual([out.rows[2].start, out.rows[2].organizer], [null, null]);
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("a nested field with more than a time in it keeps every part when it is read as text", async () => {
  const priced = [{ id: "e-6", updated: "2026-04-02T10:00:00Z", start: { date: "2026-08-01", fee: 12 } }];
  const { storage, call } = await diaryCopies([WRITTEN, priced]);
  try {
    const out = await runQuery({ source: "diary", object: "events", columns: ["start"], filters: [{ column: "id", op: "=", value: "e-6" }] }, { call, storage });
    assert.equal(out.ok, true, out.problem);
    assert.deepEqual(out.rows, [{ start: '{"date":"2026-08-01","fee":12}' }]);
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("fabrik query answers from copies where a list is empty in one file, holds text in another and is one word in a third", async () => {
  const event = (id, tags) => [{ id, updated: `2026-04-0${id.slice(-1)}T09:00:00Z`, tags }];
  const { storage, call } = await diaryCopies([event("e-1", []), event("e-2", ["tide", "quay"]), event("e-3", "tide"), event("e-4", [{ name: "tide" }])]);
  try {
    const out = await runQuery({ source: "diary", object: "events", columns: ["id", "tags"], filters: [{ column: "tags", op: "contains", value: "tide" }], order: [{ column: "id" }] }, { call, storage });
    assert.equal(out.ok, true, out.problem);
    assert.deepEqual(out.rows, [{ id: "e-2", tags: '["tide","quay"]' }, { id: "e-3", tags: "tide" }, { id: "e-4", tags: '[{"name":"tide"}]' }]);
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

const JOINED = {
  "a list of numbers and an empty list": { values: [[1, 2], []], shown: [[1, 2], []] },
  "a nested value and an empty one": { values: [{ a: 1 }, {}], shown: [{ a: 1 }, {}] },
  "numbers, and a field of mixed values": { values: [3, [1, "x"], { a: 1 }, true], shown: ["3", "1", "x", '{"a":1}', "true"] },
};
for (const [what, { values, shown }] of Object.entries(JOINED))
  test(`a field whose files' types join is shown as its rows gave it: ${what}`, async () => {
    const mixed = what.endsWith("mixed values");
    const { storage, call } = await diaryCopies(values.map((v, i) => mixed && Array.isArray(v)
      ? v.map((one, n) => ({ id: `e-${i}${n}`, updated: `2026-04-0${i + 1}`, held: one }))
      : [{ id: `e-${i}`, updated: `2026-04-0${i + 1}`, held: v }]));
    const db = await openDatabase();
    try {
      const files = (await storage.list("systems", "sources/diary/events/")).map(p => literal(storage.local("systems", p)));
      const joined = `(SELECT * FROM read_parquet([${files.join(", ")}], union_by_name = true))`;
      const out = await runQuery({ source: "diary", object: "events", columns: ["held"] }, { call, storage, db });
      assert.equal(out.ok, true, out.problem);
      const sorted = list => list.map(v => JSON.stringify(v)).sort();
      assert.deepEqual(sorted(out.rows.map(r => r.held)), sorted(shown));
      const type = async from => (await db.all(`SELECT column_type FROM (DESCRIBE SELECT held FROM ${from})`))[0].column_type;
      assert.equal(await type("src"), mixed ? "VARCHAR" : await type(joined));
    } finally { db.close(); rmSync(storage.root, { recursive: true, force: true }); }
  });

test("a mixed field's times read alike from a file of times, a file of text and a nested file, and its other text keeps its spaces", async () => {
  const { storage, call } = await diaryCopies([WRITTEN, [{ id: "e-7", updated: "2026-04-03T09:00:00Z", start: "2026-05-09T19:00:00Z" }], NESTED,
    [{ id: "e-8", updated: "2026-04-04T09:00:00Z", start: { date: "after the tide" } }], [{ id: "e-9", updated: "2026-04-05T09:00:00Z", start: true }]]);
  try {
    const out = await runQuery({ source: "diary", object: "events", columns: ["id", "start"], order: [{ column: "id" }] }, { call, storage });
    assert.equal(out.ok, true, out.problem);
    assert.deepEqual(out.rows.map(r => r.start), ["2026-05-09T18:30:00+01:00", "2026-05-10", "2026-06-03T14:00:00Z", "2026-07-04", "2026-05-09T19:00:00Z", "after the tide", "true"]);
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("the drift job profiles copies whose files hold a field as text in one and nested in another", async () => {
  const { storage } = await diaryCopies([WRITTEN, NESTED]);
  try {
    const f = fabrik({ jobs: [{ job_id: "d4", kind: "drift", payload: { source: "diary", object: "events" } }], profile: { fields: [] } });
    const run = await work({ call: f.call, handlers: { drift: driftHandler({ storage }) }, battery: () => false });
    assert.deepEqual(run.problems, []);
    assert.equal(f.finished[0].p_result.rows, 4);
    assert.equal(f.finished[0].p_result.changes.find(c => c.field === "start").type_now, "VARCHAR");
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});

test("fabrik query refuses a source whose scope the person may not read, and opens no file", async () => {
  const storage = folderStorage();
  const f = fabrik();
  try {
    const out = await runQuery({ source: "payroll", object: "payslips" }, { call: f.call, storage, open: async () => { throw new Error("a database was opened"); } });
    assert.deepEqual(out, { ok: false, refused: true, problem: "You may not read the scope of payroll." });
    assert.deepEqual(storage.lists, []);
    assert.deepEqual(f.calls.map(c => c.fn), ["fabrik_query_scope"]);
  } finally { rmSync(storage.root, { recursive: true, force: true }); }
});
