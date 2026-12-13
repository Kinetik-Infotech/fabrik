// fabrik backup's parts the stand-in's backup step doesn't reach: how the project's own Supabase backups are read on each
// plan, with Point-in-Time Recovery, through the Supabase CLI and when Supabase refuses; the command's words; the names
// a file can't take, and two whose names differ only in case; and a records backup that keeps two records of one title
// on their own files from run to run, and a record that takes a retitled record's old name. The
// whole command, against the stand-in database and Storage, is test/stand-in/backup.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupArgs, backupFiles, checkBackup, copyPath, EVERY_DAYS, supabaseBackups } from "../cli/backup.mjs";
import { backupRecords } from "../cli/lib/export-markdown.mjs";
import { Refused } from "../cli/management.mjs";

const REF = "abcdefghijklmnopqrst";
const daily = n => Array.from({ length: n }, (_, i) => ({ id: i, inserted_at: `2026-12-0${i + 1}T00:30:00Z`, is_physical_backup: true, status: "COMPLETED" }));

/** A Management API client that answers the three reads the check makes. */
function client({ plan = "pro", body = { pitr_enabled: false, backups: daily(7) }, refuse = null } = {}) {
  return {
    async call(method, path) {
      if (refuse && path.endsWith(refuse)) throw new Refused(403, "Your token may not read this.");
      if (path === `/v1/projects/${REF}`) return { ref: REF, organization_slug: "firm-org" };
      if (path === "/v1/organizations/firm-org") return { name: "A Firm", plan };
      if (path === `/v1/projects/${REF}/database/backups`) return body;
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
}

test("on Pro, Supabase keeps 7 days of daily backups of the database, and not the files", async () => {
  const out = await supabaseBackups(REF, { client: client() });
  assert.equal(out.read, true);
  assert.equal(out.plan, "pro");
  assert.equal(out.daily, true);
  assert.equal(out.kept_days, 7);
  assert.equal(out.pitr, false);
  assert.equal(out.backups, 7);
  assert.equal(out.newest, "2026-12-07T00:30:00Z");
  assert.match(out.leaves_out, /files/);
});

test("on Free, Supabase keeps no backup", async () => {
  const out = await supabaseBackups(REF, { client: client({ plan: "free", body: { pitr_enabled: false, backups: [] } }) });
  assert.equal(out.daily, false);
  assert.equal(out.kept_days, 0);
  assert.equal(out.backups, 0);
});

test("with Point-in-Time Recovery on, there are no daily backups, and the days kept are its window", async () => {
  const body = { pitr_enabled: true, backups: [], physical_backup_data: { earliest_physical_backup_date_unix: 1_765_000_000, latest_physical_backup_date_unix: 1_765_000_000 + 14 * 86400 } };
  const out = await supabaseBackups(REF, { client: client({ plan: "team", body }) });
  assert.equal(out.pitr, true);
  assert.equal(out.daily, false);
  assert.equal(out.kept_days, 14);
});

test("a token that may not read the organisation still reads the backups, and the days kept come from them", async () => {
  const out = await supabaseBackups(REF, { client: client({ refuse: "/v1/organizations/firm-org", body: { pitr_enabled: false, backups: daily(5) } }) });
  assert.equal(out.read, true);
  assert.equal(out.plan, null);
  assert.equal(out.daily, true);
  assert.equal(out.kept_days, 5);
});

test("a refusal of the backups is said, with Supabase's own words", async () => {
  const out = await supabaseBackups(REF, { client: client({ refuse: "/database/backups" }) });
  assert.equal(out.read, false);
  assert.match(out.problem, /Supabase did not give the project's backups: Your token may not read this\./);
});

test("through the Supabase CLI, the backups are read in a folder of its own, and the person's folder is left as it was", async () => {
  const dir = mkdtempSync(join(tmpdir(), "backup-cli-"));
  const cli = join(dir, "supabase.mjs");
  // The stand-in CLI writes supabase/.temp in its --workdir, as the real one does, and answers as `backups list -o json`.
  writeFileSync(cli, `import { mkdirSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2), work = args[args.indexOf("--workdir") + 1];
if (args[0] !== "backups" || args[3] !== "${REF}" || !work) process.exit(2);
mkdirSync(work + "/supabase/.temp", { recursive: true }); writeFileSync(work + "/supabase/.temp/linked-project.json", "{}");
process.stdout.write("A new version of Supabase CLI is available\\n" + JSON.stringify({ pitr_enabled: false, backups: ${JSON.stringify(daily(3))} }));
`);
  const out = await supabaseBackups(REF, { cli: [process.execPath, cli] });
  assert.equal(out.read, true);
  assert.equal(out.via, "cli");
  assert.equal(out.backups, 3);
  assert.deepEqual(readdirSync(dir), ["supabase.mjs"]);
});

test("with no token and no CLI, it says so", async () => {
  const out = await supabaseBackups(REF);
  assert.equal(out.read, false);
  assert.match(out.problem, /no Supabase sign-in/);
});

test("--check with no backup made says one is due, every 7 days", async () => {
  const agent = mkdtempSync(join(tmpdir(), "backup-agent-"));
  const out = await checkBackup({ agentFolder: agent, ref: REF, readSupabase: async () => ({ read: false, problem: "x" }) });
  assert.equal(out.due, true);
  assert.equal(out.every_days, EVERY_DAYS);
  assert.equal(out.last_at, null);
});

test("--check says a backup is due once it is older than the days set", async () => {
  const agent = mkdtempSync(join(tmpdir(), "backup-agent-"));
  writeFileSync(join(agent, ".fabrik-backup.json"), JSON.stringify({ folder: "/nowhere", every_days: 7, last_at: "2026-12-01T09:00:00Z", last: { complete: true } }));
  const at = days => checkBackup({ agentFolder: agent, ref: REF, now: new Date(Date.parse("2026-12-01T09:00:00Z") + days * 86400000) });
  assert.equal((await at(6)).due, false);
  assert.equal((await at(7)).due, true);
  assert.equal((await at(7)).age_days, 7);
  assert.equal((await at(1)).folder_here, false);
});

test("the command's words", () => {
  assert.deepEqual(backupArgs(["--to", "/Volumes/Drive/fabrik", "--every", "14"]), { check: false, to: "/Volumes/Drive/fabrik", every: 14, sign: [] });
  assert.deepEqual(backupArgs(["--check"]).check, true);
  assert.match(backupArgs(["--every", "0"]).problem, /from 1 to 365/);
  assert.match(backupArgs(["--every", "two"]).problem, /from 1 to 365/);
  assert.match(backupArgs(["--check", "--to", "x"]).problem, /without --check/);
  assert.match(backupArgs(["--wipe"]).problem, /--wipe is not an option/);
  assert.match(backupArgs(["--to"]).problem, /--to needs a value/);
});

test("a file's copy stays inside its bucket's folder, and a name that would leave it is refused", () => {
  assert.equal(copyPath("/b", "general", "scratch/rw/[Content_Types].xml"), join("/b", "files", "general", "scratch", "rw", "[Content_Types].xml"));
  for (const bad of ["../escape", "a/../../b", "a//b", "/top", "a\\b", "./a"]) assert.equal(copyPath("/b", "general", bad), null, bad);
  assert.equal(copyPath("/b", "../x", "a"), null);
});

test("two records of one title keep their own files from one backup to the next, whichever was saved last", async () => {
  const folder = mkdtempSync(join(tmpdir(), "backup-records-"));
  const scope = { scope_id: "s1", code: "general", display_name: "General" };
  const one = { record_id: "aaaaaaaa-1", scope_id: "s1", kind: "evidence", title: "Lease" };
  const two = { record_id: "bbbbbbbb-2", scope_id: "s1", kind: "evidence", title: "Lease" };
  const call = order => async (fn, args) => {
    if (fn === "fabrik_get_scopes") return { items: [scope], next_cursor: null };
    if (fn === "fabrik_find_records") return { items: order, next_cursor: null, cutoff: 1 };
    return { record_id: args.p_record, kind: "evidence", title: "Lease", payload: { summary: `Text of ${args.p_record}` }, links: [] };
  };
  const first = await backupRecords({ call: call([one, two]), folder });
  // The newest save lists first, so two now comes first; each keeps the file it had.
  const second = await backupRecords({ call: call([two, one]), folder, kept: first.index });
  assert.deepEqual(second.index, first.index);
  assert.equal(second.written, 0);
  assert.equal(second.moved, 0);
});

test("an index entry edited to point outside the records folder is dropped, and the file it names is never removed", async () => {
  const root = mkdtempSync(join(tmpdir(), "backup-index-"));
  const folder = join(root, "records");
  mkdirSync(folder);
  const outside = join(root, "notes.md");
  writeFileSync(outside, "kept");
  const scope = { scope_id: "s1", code: "general", display_name: "General" };
  const one = { record_id: "aaaaaaaa-1", scope_id: "s1", kind: "evidence", title: "Lease" };
  const call = async (fn, args) => {
    if (fn === "fabrik_get_scopes") return { items: [scope], next_cursor: null };
    if (fn === "fabrik_find_records") return { items: [one], next_cursor: null, cutoff: 1 };
    return { record_id: args.p_record, kind: "evidence", title: "Lease", payload: { summary: "Text" }, links: [] };
  };
  const kept = {
    "aaaaaaaa-1": { path: "../notes.md", title: "Lease" },
    "cccccccc-3": { path: `..${"/"}..${"/"}etc.md`, title: "Gone" },
    "dddddddd-4": { path: "general\\..\\..\\x.md", title: "Gone" },
  };
  const out = await backupRecords({ call, folder, kept });
  assert.equal(existsSync(outside), true);
  assert.equal(out.moved, 0);
  assert.equal(out.gone, 0);
  assert.deepEqual(Object.keys(out.index), ["aaaaaaaa-1"]);
  assert.doesNotMatch(out.index["aaaaaaaa-1"].path, /\.\./);
});

test("a record that takes a retitled record's old name keeps its file, whichever is listed first", async () => {
  const scope = { scope_id: "s1", code: "general", display_name: "General" };
  for (const newFirst of [true, false]) {
    const folder = join(mkdtempSync(join(tmpdir(), "backup-retitle-")), "records");
    let titles = { "aaaaaaaa-1": "Rota", "bbbbbbbb-2": "Old plan" };
    const call = async (fn, args) => {
      if (fn === "fabrik_get_scopes") return { items: [scope], next_cursor: null };
      if (fn === "fabrik_find_records") {
        const ids = Object.keys(titles);
        return { items: (newFirst ? ids.reverse() : ids).map(id => ({ record_id: id, scope_id: "s1", kind: "evidence", title: titles[id] })), next_cursor: null, cutoff: 1 };
      }
      return { record_id: args.p_record, kind: "evidence", title: titles[args.p_record], payload: { summary: `Text of ${titles[args.p_record]}` }, links: [] };
    };
    const first = await backupRecords({ call, folder });
    // The rota is retitled, and the other record takes the rota's old title, so its old file name.
    titles = { "aaaaaaaa-1": "Weekend rota", "bbbbbbbb-2": "Rota" };
    const second = await backupRecords({ call, folder, kept: first.index });
    assert.equal(second.index["bbbbbbbb-2"].path, "general/evidence/rota.md");
    assert.equal(second.index["aaaaaaaa-1"].path, "general/evidence/weekend-rota.md");
    for (const [id, k] of Object.entries(second.index)) assert.match(readFileSync(join(folder, k.path), "utf8"), new RegExp(`Text of ${titles[id]}`), `${id}, ${newFirst ? "new name listed first" : "old listed first"}`);
    assert.deepEqual(readdirSync(join(folder, "general", "evidence")).sort(), ["rota.md", "weekend-rota.md"]);
  }
});

test("two files whose names differ only in case each keep their own bytes, or the second is named as not backed up where the drive takes them as one", async () => {
  const folder = mkdtempSync(join(tmpdir(), "backup-case-"));
  const files = { "Report.pdf": "the upper case report", "a.txt": "a", "b.txt": "b", "c.txt": "c", "d.txt": "d", "report.pdf": "the lower case report, another file" };
  const md5 = t => createHash("md5").update(t).digest("hex"), sha = t => createHash("sha256").update(t).digest("hex");
  const store = {
    async list() { return Object.entries(files).map(([path, t]) => ({ path, size: t.length, etag: `"${md5(t)}"`, updated: "2026-12-01T00:00:00Z" })); },
    async download(bucket, path, to) { writeFileSync(to, files[path]); return { ok: true, size: files[path].length, sha256: sha(files[path]), md5: md5(files[path]) }; },
  };
  let kept = {};
  const runs = [];
  for (let i = 0; i < 2; i++) { const out = await backupFiles({ buckets: ["general"], store, folder, kept }); kept = out.index; runs.push(out); }
  const copy = p => readFileSync(join(folder, "files", "general", p), "utf8");
  assert.equal(copy("Report.pdf"), files["Report.pdf"]);
  if (existsSync(join(folder, "FILES"))) {
    for (const out of runs) assert.deepEqual(out.failed.map(f => f.file), ["general/report.pdf"]);
    assert.match(runs[1].failed[0].problem, /general\/Report\.pdf, whose name differs only in upper and lower case/);
    assert.equal(runs[1].repaired, 0);
    assert.equal(kept["general/report.pdf"], undefined);
  } else {
    assert.equal(copy("report.pdf"), files["report.pdf"]);
    assert.deepEqual(runs.map(r => r.failed.length), [0, 0]);
    assert.equal(runs[1].checked, 6);
  }
});

test("a record the backup could not read is listed in records/README.md under Not backed up", async () => {
  const folder = join(mkdtempSync(join(tmpdir(), "backup-unread-")), "records");
  const scope = { scope_id: "s1", code: "general", display_name: "General" };
  const call = async (fn, args) => {
    if (fn === "fabrik_get_scopes") return { items: [scope], next_cursor: null };
    if (fn === "fabrik_find_records") return { items: [{ record_id: "aaaaaaaa-1", scope_id: "s1", kind: "evidence", title: "Locked" }], next_cursor: null, cutoff: 1 };
    throw new Error("You may not read this record.");
  };
  const out = await backupRecords({ call, folder });
  assert.equal(out.failed.length, 1);
  assert.match(readFileSync(join(folder, "README.md"), "utf8"), /## Not backed up\n\n- Locked \(aaaaaaaa-1\): You may not read this record\./);
});
