// fabrik backup, driven as an administrator runs it: `node fabrik.mjs backup` against a small stand-in for Supabase's
// Auth, Data API and Storage that makes every call in the stand-in database as the signed-in person, under fabrik's own
// grants and storage policies, and a stand-in for the Management API's project, organisation and backups. The owner's
// project holds records in General and Finance and files in General, Reference and Finance; a member may read General
// alone. The checks: --check before any backup says one is due and gives the project's Pro plan, its 7 days of daily
// backups and no Point-in-Time Recovery; the first backup copies every file byte for byte and every record; a second run
// copies nothing and checks every copy; a changed file is copied again, a damaged copy is repaired, a deleted file and a
// deleted record keep their copies and a retitled record moves to its new name; a copy that doesn't match Storage is
// refused and the old copy kept; the member's backup holds General alone; --check after a backup says none is due; a record
// that takes a retitled record's old name keeps its file; and two files whose names differ only in case are not mixed up.
// run.sh runs it.
import postgres from "npm:postgres@3.4.9";
import { createHash } from "node:crypto";

const DB = Deno.env.get("STAND_IN_DB")!;
const REPO = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const FABRIK = `${REPO}/plugins/fabrik/cli/fabrik.mjs`;
const REF = "standinbackup0000000";
const KEY = "sb_publishable_backup";
const MGMT_TOKEN = "sbp_standin_backup_token_0000";
const OWNER_EMAIL = "owner@firm.example", MEMBER_EMAIL = "mia@firm.example";
const WORK = await Deno.makeTempDir({ prefix: "fabrik-backup-" });
const HOME = `${WORK}/home`, AGENT = `${WORK}/agent`, MIA_AGENT = `${WORK}/mia-agent`, DRIVE = `${WORK}/drive`;
const decoder = new TextDecoder(), encoder = new TextEncoder();
const sql = postgres(DB, { max: 4, prepare: false, onnotice() {} });

let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${typeof seen === "string" ? seen : JSON.stringify(seen)}`}`);
  if (!ok) failed++;
}
function quote(out: string) { for (const line of out.trimEnd().split("\n")) console.log(`    | ${line}`); }
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// ---- The owner, a member, and three scopes, each with its bucket ----
const owner = crypto.randomUUID(), member = crypto.randomUUID();
await sql`insert into auth.users(id, email, created_at) values (${owner}, ${OWNER_EMAIL}, now()), (${member}, ${MEMBER_EMAIL}, now())`;
const [{ admin }] = await sql`select fabrik_private.provision_first_administrator(${owner}::uuid, 'Olive Owner') as admin`;
await sql`insert into fabrik.scope(code, display_name, description, created_by) values
  ('general', 'General', 'Day-to-day records and files.', ${admin}), ('reference', 'Reference', 'The glossary.', ${admin}),
  ('finance', 'Finance', 'Accounts.', ${admin})`;
const [{ mia }] = await sql`select fabrik_private.provision_actor(${admin}::uuid, ${member}::uuid, 'Mia Member', 'human', null, 'restricted', false) as mia`;
await sql`select fabrik_private.provision_grant(${admin}::uuid, gen_random_uuid(), ${mia}::uuid, (select scope_id from fabrik.scope where code = 'general'),
  array['activity','decision','evidence','model'], null::uuid, array['read'], null::timestamptz, 'Backup stand-in')`;

// ---- Supabase's Auth, Data API and Storage, and the Management API, as far as the backup uses them ----
const json = (body: unknown, status = 200) => Response.json(body, { status });
const tokens = new Map<string, string>();
// deno-lint-ignore no-explicit-any
const asUser = (sub: string, fn: (tx: any) => Promise<any>) => sql.begin(async (tx: any) => {
  await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub, role: "authenticated" })}, true)`;
  await tx`set local role authenticated`;
  return await fn(tx);
});
async function rpcCall(fn: string, args: Record<string, unknown>) {
  const procs = await sql`select p.proargnames as names, p.pronargs as n, p.pronargdefaults as defaults,
    array(select format_type(t, null) from unnest(p.proargtypes) t) as types
    from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'fabrik' and p.proname = ${fn}`;
  const given = Object.keys(args);
  // deno-lint-ignore no-explicit-any
  const proc = procs.find((p: any) => given.every(k => (p.names ?? []).includes(k)) && (p.names ?? []).slice(0, p.n - p.defaults).every((k: string) => given.includes(k)));
  if (!proc) return null;
  const params: unknown[] = [];
  const parts = given.map(k => {
    const type = proc.types[proc.names.indexOf(k)];
    const v = args[k];
    params.push(v === null ? null : type === "jsonb" ? v : typeof v === "object" ? JSON.stringify(v) : typeof v === "boolean" ? v : String(v));
    return `${k} => $${params.length}::${type}`;
  });
  return { query: `select to_jsonb(fabrik.${fn}(${parts.join(", ")})) as r`, params };
}
// The bytes Storage holds, by bucket and path; a path in wrong is served with one byte changed, as a broken copy would be.
const stored = new Map<string, Uint8Array>();
const wrong = new Set<string>();
let downloads = 0;
// Supabase's guard lets SQL delete a file only with storage.allow_delete_query set, as the Storage API sets it.
// deno-lint-ignore no-explicit-any
const dropFile = (bucket: string, name: string) => sql.begin(async (tx: any) => {
  await tx`select set_config('storage.allow_delete_query', 'true', true)`;
  await tx`delete from storage.objects where bucket_id = ${bucket} and name = ${name}`;
});
async function putFile(bucket: string, name: string, body: Uint8Array, etag = `"${md5(body)}"`) {
  stored.set(`${bucket}/${name}`, body);
  await dropFile(bucket, name);
  await sql`insert into storage.objects(bucket_id, name, owner_id, metadata, updated_at) values (${bucket}, ${name}, ${owner},
    ${sql.json({ size: body.length, eTag: etag, mimetype: "application/octet-stream" })}, clock_timestamp())`;
}
const backups = Array.from({ length: 7 }, (_, i) => ({ id: 100 + i, inserted_at: new Date(Date.UTC(2026, 11, 7 + i, 0, 29)).toISOString(), is_physical_backup: true, status: "COMPLETED" }));
const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const url = new URL(req.url), path = decodeURIComponent(url.pathname);
  let m: RegExpMatchArray | null;
  if (path.startsWith("/v1/")) {
    if (req.headers.get("authorization") !== `Bearer ${MGMT_TOKEN}`) return json({ message: "Unauthorized" }, 401);
    if (path === `/v1/projects/${REF}`) return json({ id: REF, ref: REF, name: "fabrik", organization_id: "firm-org", organization_slug: "firm-org", status: "ACTIVE_HEALTHY" });
    if (path === "/v1/organizations/firm-org") return json({ id: "firm-org", name: "A Firm", plan: "pro" });
    if (path === `/v1/projects/${REF}/database/backups`) return json({ region: "eu-west-2", walg_enabled: true, pitr_enabled: false, backups, physical_backup_data: {} });
    return json({ message: `The stand-in has no ${req.method} ${path}` }, 404);
  }
  if (req.headers.get("apikey") !== KEY) return json({ message: "Invalid API key" }, 401);
  try {
    if (req.method === "POST" && path === "/auth/v1/token") {
      const body = await req.json();
      const sub = body.refresh_token === "rt-owner" ? owner : body.refresh_token === "rt-member" ? member : null;
      if (!sub) return json({ error_code: "refresh_token_not_found", msg: "Invalid Refresh Token" }, 400);
      const access = `at-${crypto.randomUUID()}`;
      tokens.set(access, sub);
      return json({ access_token: access, refresh_token: body.refresh_token, token_type: "bearer", expires_in: 3600, user: { id: sub, email: sub === owner ? OWNER_EMAIL : MEMBER_EMAIL } });
    }
    const sub = tokens.get((req.headers.get("authorization") ?? "").replace(/^Bearer /, ""));
    if (!sub) return json({ message: "Invalid JWT" }, 401);
    if (req.method === "POST" && (m = path.match(/^\/rest\/v1\/rpc\/(fabrik_[a-z_]+)$/))) {
      const call = await rpcCall(m[1], await req.json());
      if (!call) return json({ code: "PGRST202", message: `Could not find the function fabrik.${m[1]}` }, 404);
      const [{ r }] = await asUser(sub, tx => tx.unsafe(call.query, call.params));
      return json(r);
    }
    // Storage's list: one folder's files and subfolders, a subfolder with no id, under the storage policies, paged.
    if (req.method === "POST" && (m = path.match(/^\/storage\/v1\/object\/list\/([^/]+)$/))) {
      const { prefix = "", limit = 100, offset = 0 } = await req.json();
      const under = prefix ? `${prefix}/` : "";
      const rows = await asUser(sub, tx => tx`select id, name, updated_at, created_at, metadata from storage.objects where bucket_id = ${m![1]} and starts_with(name, ${under})`);
      const entries = new Map<string, unknown>();
      // deno-lint-ignore no-explicit-any
      for (const r of rows as any[]) {
        const rest = r.name.slice(under.length), cut = rest.indexOf("/");
        if (cut >= 0) entries.set(rest.slice(0, cut), { name: rest.slice(0, cut), id: null, updated_at: null, metadata: null });
        else entries.set(rest, { name: rest, id: r.id, updated_at: r.updated_at, created_at: r.created_at, metadata: r.metadata });
      }
      return json([...entries.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, e]) => e).slice(offset, offset + limit));
    }
    if (req.method === "GET" && (m = path.match(/^\/storage\/v1\/object\/authenticated\/([^/]+)\/(.+)$/))) {
      const seen = await asUser(sub, tx => tx`select 1 from storage.objects where bucket_id = ${m![1]} and name = ${m![2]}`);
      const body = stored.get(`${m[1]}/${m[2]}`);
      if (!seen.length || !body) return json({ statusCode: "404", error: "not_found", message: "Object not found" }, 400);
      downloads++;
      const out = wrong.has(`${m[1]}/${m[2]}`) ? body.map((b, i) => i === 0 ? b ^ 1 : b) : body;
      return new Response(out, { headers: { "content-type": "application/octet-stream", "content-length": String(out.length) } });
    }
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return json({ code: e.code, message: e.message }, e.code === "42501" ? 403 : 400);
  }
  return json({ message: `The stand-in has no ${req.method} ${path}` }, 404);
});
const PROJECT_URL = `http://127.0.0.1:${server.addr.port}`;

// The saved sign-ins, as sign-in.mjs writes them, each folder's actor file, and the login Keychain fabrik update keeps
// its token in, with that token.
await Deno.mkdir(`${HOME}/.config/supabase-auth/${REF}`, { recursive: true, mode: 0o700 });
for (const [email, rt] of [[OWNER_EMAIL, "rt-owner"], [MEMBER_EMAIL, "rt-member"]])
  await Deno.writeTextFile(`${HOME}/.config/supabase-auth/${REF}/${email}.json`, JSON.stringify({ version: 1, url: PROJECT_URL, publishableKey: KEY, email, refreshToken: rt }), { mode: 0o600 });
for (const [folder, email] of [[AGENT, OWNER_EMAIL], [MIA_AGENT, MEMBER_EMAIL]]) {
  await Deno.mkdir(folder, { recursive: true });
  await Deno.writeTextFile(`${folder}/.fabrik-actor.json`, JSON.stringify({ auth_email: email, project_ref: REF }));
}
await Deno.writeTextFile(`${WORK}/keychain.json`, JSON.stringify({ [`fabrik/${REF}`]: MGMT_TOKEN }));
await Deno.writeTextFile(`${WORK}/security.mjs`, `import { readFileSync } from "node:fs";
const items = JSON.parse(readFileSync(${JSON.stringify(`${WORK}/keychain.json`)}, "utf8"));
const args = process.argv.slice(2), opt = flag => args[args.indexOf(flag) + 1];
const key = opt("-s") + "/" + opt("-a");
if (args[0] === "find-generic-password" && key in items) process.stdout.write(items[key] + "\\n"); else process.exit(44);
`);

// ---- Records, saved as the owner, and files ----
const scopeId = async (code: string) => (await sql`select scope_id from fabrik.scope where code = ${code}`)[0].scope_id;
async function save(scope: string, kind: string, title: string, payload: Record<string, unknown>, recordId = crypto.randomUUID(), previous: string | null = null) {
  const request = { request_id: crypto.randomUUID(), record_id: recordId, scope_id: await scopeId(scope), kind, expected_previous_version_id: previous,
    title, reason: "Backup stand-in", links: [], payload };
  const [{ r }] = await asUser(owner, tx => tx`select to_jsonb(fabrik.fabrik_save_version(${JSON.stringify(request)}::text::jsonb)) as r`);
  if (!r?.version_id) throw new Error(`save refused: ${JSON.stringify(r)}`);
  return recordId;
}
// The payloads fabrik's checks take for a piece of evidence and a task.
const evidence = (summary: string) => ({ summary, source_reference: "The firm's own papers", source_date: "2026-11-01", standing: "unverified", limitations: "" });
const task = (description: string) => ({ activity_kind: "task", task_type: "work", description, completion_requirements: "", state: "pending",
  baseline_start_at: null, baseline_finish_at: null, forecast_start_at: null, forecast_finish_at: null, blockers: [], external_references: [], completion_note: "", owner_actor_id: admin });
const lease = await save("general", "evidence", "Lease for the corner unit", evidence("Ten years from March."));
const rota = await save("general", "activity", "Weekend rota", task("Saturdays 8 to 2."));
const vat = await save("finance", "evidence", "VAT return, third quarter", evidence("Filed on time."));
const MB = 1024 * 1024;
await putFile("general", "notes/opening.md", encoder.encode("# Opening\nSix in the morning.\n"));
await putFile("general", "price-list.csv", encoder.encode("loaf,2.10\n"));
await putFile("general", "scratch/rw/[Content_Types].xml", encoder.encode("<Types/>"));
// A file sent in parts, whose eTag is no MD5, checked by its size alone.
await putFile("general", "uploads/oven.bin", new Uint8Array(3 * MB).map((_, i) => i % 251), `"0123456789abcdef0123456789abcdef-2"`);
await putFile("reference", "glossary.pdf", encoder.encode("%PDF-1.4 glossary"));
await putFile("finance", "2026/q3/vat.pdf", encoder.encode("%PDF-1.4 vat"));

async function fabrik(folder: string, ...args: string[]) {
  const out = await new Deno.Command("node", { args: [FABRIK, "backup", ...args], cwd: folder,
    env: { HOME, USERPROFILE: HOME, FABRIK_TEST_MANAGEMENT_API: PROJECT_URL, FABRIK_TEST_SECURITY: `${WORK}/security.mjs` }, stdout: "piped", stderr: "piped" }).output();
  return { status: out.code, out: decoder.decode(out.stdout), err: decoder.decode(out.stderr) };
}
const parse = (text: string) => { try { return JSON.parse(text); } catch { return null; } };
const read = (path: string) => Deno.readFile(path).catch(() => null);
const same = (a: Uint8Array | null, b: Uint8Array | undefined) => !!a && !!b && sha(a) === sha(b);
const BACKUP = `${DRIVE}/fabrik-backup`;
const copy = (bucket: string, path: string, root = BACKUP) => `${root}/files/${bucket}/${path}`;

try {
  // ---- 1. Before any backup ----
  let ran = await fabrik(AGENT, "--check");
  quote(ran.out + ran.err);
  let checked = parse(ran.out);
  check("--check before any backup says one is due, with no last backup, and reads the project's own Supabase backups with the token kept in the login Keychain: Pro, daily, kept 7 days, no Point-in-Time Recovery, and the database alone",
    ran.status === 0 && checked?.due === true && checked.last_at === null && checked.folder === null && checked.supabase?.read === true && checked.supabase.via === "token"
      && checked.supabase.plan === "pro" && checked.supabase.daily === true && checked.supabase.kept_days === 7 && checked.supabase.pitr === false
      && checked.supabase.backups === 7 && checked.supabase.newest === backups[6].inserted_at && /files themselves/.test(checked.supabase.leaves_out), checked ?? ran);

  ran = await fabrik(AGENT);
  check("a first backup with no --to is refused, naming --to", ran.status === 1 && ran.err.includes("--to"), ran.err);
  await Deno.mkdir(`${WORK}/full`, { recursive: true });
  await Deno.writeTextFile(`${WORK}/full/mine.txt`, "mine");
  ran = await fabrik(AGENT, "--to", `${WORK}/full`);
  check("a folder that holds other files is refused, and nothing is written to it", ran.status === 1 && ran.err.includes("holds other files")
    && [...Deno.readDirSync(`${WORK}/full`)].length === 1, ran.err);
  ran = await fabrik(AGENT, "--to", `${AGENT}/backup`);
  check("a folder inside the agent folder is refused", ran.status === 1 && ran.err.includes("inside the agent folder"), ran.err);

  // ---- 2. The first backup ----
  let began = Date.now();
  ran = await fabrik(AGENT, "--to", BACKUP);
  quote(ran.out + ran.err);
  const want = [...stored.keys()];
  const copies = await Promise.all(want.map(async k => same(await read(copy(k.slice(0, k.indexOf("/")), k.slice(k.indexOf("/") + 1))), stored.get(k))));
  check(`the first backup exits 0 in ${Date.now() - began} ms, and every file of the three scopes is copied byte for byte, [Content_Types].xml and the 3 MB file sent in parts too`,
    ran.status === 0 && copies.every(Boolean) && ran.out.includes("Files: 6 in fabrik. 6 copied (3.0 MB)") && ran.out.includes("Records: 3. 3 written"), { copies, out: ran.out, err: ran.err });
  const index = JSON.parse(await Deno.readTextFile(`${BACKUP}/backup.json`));
  check("backup.json names the project and who made it, and keeps each file's size and SHA-256, and each record's file",
    index.project_ref === REF && index.made_by === OWNER_EMAIL && index.files["general/uploads/oven.bin"]?.sha256 === sha(stored.get("general/uploads/oven.bin")!)
      && index.files["general/uploads/oven.bin"].size === 3 * MB && index.records[lease]?.path === "general/evidence/lease-for-the-corner-unit.md"
      && Object.keys(index.records).length === 3 && index.runs.length === 1, index);
  const leaseFile = `${BACKUP}/records/general/evidence/lease-for-the-corner-unit.md`;
  check("each record is written as fabrik export writes it, the Finance one too, with records/README.md listing them",
    (await Deno.readTextFile(leaseFile)).includes("Ten years from March.") && (await Deno.readTextFile(`${BACKUP}/records/finance/evidence/vat-return-third-quarter.md`)).includes("Filed on time.")
      && (await Deno.readTextFile(`${BACKUP}/records/README.md`)).includes("3 records from 3 scopes"), await Deno.readTextFile(`${BACKUP}/records/README.md`).catch(() => ""));
  check("only the person who made it may open the backup's files", ((await Deno.stat(copy("finance", "2026/q3/vat.pdf"))).mode! & 0o777) === 0o600
    && ((await Deno.stat(leaseFile)).mode! & 0o777) === 0o600, null);
  const state = JSON.parse(await Deno.readTextFile(`${AGENT}/.fabrik-backup.json`));
  check("the agent folder keeps where the backup is, every 7 days, and the last run", state.folder === BACKUP && state.every_days === 7 && state.last?.complete === true && !!state.last_at, state);

  // ---- 3. A second run copies nothing ----
  downloads = 0;
  ran = await fabrik(AGENT);
  quote(ran.out);
  check("a second run in the same folder copies no file and writes no record, and checks every copy against its SHA-256",
    ran.status === 0 && downloads === 0 && ran.out.includes("0 copied (0.0 MB), 6 already here and checked.") && ran.out.includes("Records: 3. 0 written"), { downloads, out: ran.out });

  // ---- 4. Changes in fabrik, and a damaged copy ----
  await putFile("general", "price-list.csv", encoder.encode("loaf,2.20\nbun,0.80\n"));
  await dropFile("reference", "glossary.pdf");
  await Deno.writeTextFile(copy("general", "notes/opening.md"), "# Opening\nSeven.\n");
  const [{ v }] = await sql`select version_id as v from fabrik.record_version where record_id = ${rota} order by change_no desc limit 1`;
  await save("general", "activity", "Weekend and holiday rota", task("Saturdays 8 to 2, bank holidays 9 to 1."), rota, v);
  await asUser(owner, async tx => {
    const [{ preview }] = await tx`select fabrik.fabrik_preview_deletion(${vat}::uuid) as preview`;
    const request = { ...preview.request, reason: "Backup stand-in" };
    const [{ approval }] = await tx`select fabrik.fabrik_approve_change(gen_random_uuid(), ${admin}::uuid, ${JSON.stringify(request)}::text::jsonb,
      clock_timestamp() + interval '1 hour', 'Backup stand-in') as approval`;
    await tx`select fabrik.fabrik_delete_record(${JSON.stringify(request)}::text::jsonb, ${approval.authorisation_id}::uuid)`;
  });
  downloads = 0;
  ran = await fabrik(AGENT);
  quote(ran.out);
  const after = JSON.parse(await Deno.readTextFile(`${BACKUP}/backup.json`));
  check("the changed file is copied again, the damaged copy is copied again, and only those two are downloaded",
    ran.status === 0 && downloads === 2 && same(await read(copy("general", "price-list.csv")), stored.get("general/price-list.csv"))
      && same(await read(copy("general", "notes/opening.md")), stored.get("general/notes/opening.md")) && ran.out.includes("1 copied (0.0 MB), 3 already here and checked, 1 copied again because the copy here no longer matched"), { downloads, out: ran.out });
  check("the deleted file and the deleted record keep their copies, marked with when they went",
    !!(await read(copy("reference", "glossary.pdf"))) && !!after.files["reference/glossary.pdf"].gone_since && !!after.records[vat]?.gone_since
      && (await Deno.readTextFile(`${BACKUP}/records/finance/evidence/vat-return-third-quarter.md`)).includes("Filed on time.")
      && (await Deno.readTextFile(`${BACKUP}/records/README.md`)).includes("## No longer in fabrik") && ran.out.includes("No longer in fabrik, kept here: 1 files, 1 records."), { out: ran.out, files: after.files, records: after.records });
  const rotaNew = `${BACKUP}/records/general/activity/weekend-and-holiday-rota.md`;
  check("the retitled record moves to its new name, and its old file is gone", (await Deno.readTextFile(rotaNew)).includes("bank holidays")
    && !(await read(`${BACKUP}/records/general/activity/weekend-rota.md`)) && after.records[rota].path === "general/activity/weekend-and-holiday-rota.md", after.records[rota]);

  // ---- 5. A copy that doesn't match Storage ----
  await putFile("general", "price-list.csv", encoder.encode("loaf,2.30\n"));
  wrong.add("general/price-list.csv");
  const before = await read(copy("general", "price-list.csv"));
  ran = await fabrik(AGENT);
  quote(ran.out);
  check("a copy whose MD5 is not Storage's is refused: the run exits 1 naming the file, and the earlier copy is kept, with no .part file left",
    ran.status === 1 && ran.out.includes("general/price-list.csv: the copy's MD5 is not Storage's") && same(await read(copy("general", "price-list.csv")), before!)
      && !(await read(`${copy("general", "price-list.csv")}.part`)), ran.out);
  ran = await fabrik(AGENT, "--check");
  checked = parse(ran.out);
  check("--check after an incomplete backup says one is due", checked?.due === true && checked.last?.complete === false && checked.age_days === 0, checked);
  wrong.clear();
  ran = await fabrik(AGENT);
  ran = await fabrik(AGENT, "--check", "--every", "14");
  checked = parse(ran.out);
  check("once a backup completes, --check says none is due, and --every 14 is kept", checked?.due === false && checked.every_days === 14 && checked.folder_here === true
    && JSON.parse(await Deno.readTextFile(`${AGENT}/.fabrik-backup.json`)).every_days === 14, checked);

  // ---- 6. A member's backup holds what they may read ----
  const MIA = `${DRIVE}/mia-backup`;
  ran = await fabrik(MIA_AGENT, "--to", MIA);
  quote(ran.out);
  const miaIndex = JSON.parse(await Deno.readTextFile(`${MIA}/backup.json`));
  check("a member who may read General alone backs up General's files and records, and nothing of Reference or Finance",
    ran.status === 0 && Object.keys(miaIndex.files).every(k => k.startsWith("general/")) && Object.keys(miaIndex.files).length === 4
      && Object.keys(miaIndex.records).length === 2 && !(await read(copy("finance", "2026/q3/vat.pdf", MIA))), { out: ran.out, files: Object.keys(miaIndex.files) });
  ran = await fabrik(MIA_AGENT, "--to", BACKUP);
  check("one person's backup folder takes no other person's run: Mia's run in Olive's folder is refused as made by another",
    ran.status === 1 && ran.err.includes(OWNER_EMAIL), ran.err);

  // ---- 7. A record that takes a retitled record's old name, and two files whose names differ only in case ----
  const [{ lv }] = await sql`select version_id as lv from fabrik.record_version where record_id = ${lease} order by change_no desc limit 1`;
  await save("general", "evidence", "Lease, corner unit", evidence("Ten years from March."), lease, lv);
  const sublet = await save("general", "evidence", "Lease for the corner unit", evidence("Sublet of the back room."));
  await putFile("reference", "Minutes.md", encoder.encode("# Minutes\nThe board met.\n"));
  await putFile("reference", "minutes.md", encoder.encode("# minutes\nA draft, another file.\n"));
  const folds = await Deno.stat(`${BACKUP}/FILES`).then(() => true, () => false);
  ran = await fabrik(AGENT);
  quote(ran.out + ran.err);
  const moved = JSON.parse(await Deno.readTextFile(`${BACKUP}/backup.json`)).records;
  check("a record that takes a retitled record's old name keeps its file, and the retitled record has its new one",
    moved[sublet]?.path === "general/evidence/lease-for-the-corner-unit.md" && (await Deno.readTextFile(leaseFile).catch(() => "")).includes("Sublet of the back room.")
      && moved[lease]?.path === "general/evidence/lease-corner-unit.md" && (await Deno.readTextFile(`${BACKUP}/records/general/evidence/lease-corner-unit.md`).catch(() => "")).includes("Ten years from March."), { out: ran.out, sublet: moved[sublet], lease: moved[lease] });
  check(folds
    ? "on a drive that takes Minutes.md and minutes.md as one name, the first keeps its own bytes and the second is named as not backed up"
    : "on a drive that tells Minutes.md from minutes.md, each keeps its own bytes",
    same(await read(copy("reference", "Minutes.md")), stored.get("reference/Minutes.md")) && (folds
      ? ran.status === 1 && ran.out.includes("reference/minutes.md: the backup folder can't hold it beside reference/Minutes.md") && !ran.out.includes("copied again")
      : ran.status === 0 && same(await read(copy("reference", "minutes.md")), stored.get("reference/minutes.md"))), ran.out);

  // ---- 8. No token and no CLI ----
  await Deno.writeTextFile(`${WORK}/keychain.json`, "{}");
  ran = await fabrik(AGENT, "--check");
  checked = parse(ran.out);
  check("with no token kept and no Supabase CLI, --check says it could not read the project's backups, and asks for nothing",
    ran.status === 0 && checked?.supabase?.read === false && /no Supabase sign-in/.test(checked.supabase.problem), checked ?? ran);
} finally {
  await server.shutdown();
  await sql.end();
  await Deno.remove(WORK, { recursive: true });
}
if (failed) { console.log(`FAIL ${failed} check(s)`); Deno.exit(1); }
