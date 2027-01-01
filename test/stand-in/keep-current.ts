import postgres from "npm:postgres@3.4.9";
import { createHash, createHmac } from "node:crypto";
import { Buffer } from "node:buffer";
import { Document, Packer, Paragraph } from "npm:docx@9.7.2";
import { occurrencesBetween } from "../../setup/functions/_shared/ical/calendar.ts";
import { startFakeImap, type Folder } from "./fake-imap.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
const CERTS = Deno.env.get("STAND_IN_CERTS")!;
const JOBS = "keep-current-jobs-secret";
const FEED = "https://calendar.example.test/private-0123456789abcdef/basic.ics";
Deno.env.set("SUPABASE_URL", "http://127.0.0.1:9");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "stand-in-service-key");
Deno.env.set("FABRIK_MAIL_LOOPBACK", "allow");

const serving = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = () => ({ finished: Promise.resolve(), shutdown() {} });
const alertModule = await import(new URL("../../setup/functions/source-alert/index.ts", import.meta.url).href);
const watchModule = await import(new URL("../../setup/functions/source-watch/index.ts", import.meta.url).href);
(Deno as unknown as { serve: unknown }).serve = serving;

const sql = postgres(DB, { max: 2, prepare: false, onnotice() {} });
let failed = 0;
function check(what: string, ok: boolean, got?: unknown) {
  if (ok) console.log(`ok - ${what}`);
  else { failed++; console.log(`FAIL - ${what}: ${JSON.stringify(got)}`); }
}

const stored = new Map<string, boolean>();
const bytesOf = new Map<string, Uint8Array>();
const removed: string[] = [];
const uploads: { path: string; replace: boolean; type: string }[] = [];
let outOfTimeAfter: (path: string) => void = () => {};
watchModule.seam.upload = async (bucket: string, path: string, given: ArrayBuffer | Uint8Array, replace: boolean, type = "application/vnd.apache.parquet") => {
  const bytes = given instanceof Uint8Array ? given.slice() : new Uint8Array(given);
  uploads.push({ path: `${bucket}/${path}`, replace, type });
  outOfTimeAfter(path);
  stored.set(`${bucket}/${path}`, replace);
  bytesOf.set(`${bucket}/${path}`, bytes);
  const etag = createHash("sha256").update(bytes).digest("hex");
  const meta = { eTag: etag, size: bytes.length, mimetype: type };
  const [had] = await sql`update storage.objects set metadata = ${sql.json(meta)}, updated_at = now() where bucket_id = ${bucket} and name = ${path} returning id`;
  if (had && !replace) throw new Error(`${path} is already stored`);
  if (!had) await sql`insert into storage.objects(bucket_id, name, metadata) values (${bucket}, ${path}, ${sql.json(meta)})`;
};
watchModule.seam.list = (_sql: unknown, bucket: string, prefix: string) =>
  Promise.resolve([...stored.keys()].filter((k) => k.startsWith(`${bucket}/${prefix}`)).map((k) => k.slice(bucket.length + 1)));
watchModule.seam.remove = async (bucket: string, paths: string[]) => {
  for (const p of paths) { stored.delete(`${bucket}/${p}`); removed.push(`${bucket}/${p}`); }
  if (paths.length) {
    await sql.begin(async (tx) => {
      await tx`select set_config('storage.allow_delete_query', 'true', true)`;
      await tx`delete from storage.objects where bucket_id = ${bucket} and name = any(${paths}::text[])`;
    });
  }
};
const NOW = new Date("2026-12-01T00:00:00Z");
watchModule.seam.now = () => NOW;
const fetched: { url: string; headers: Record<string, string> }[] = [];
let feedAnswer: (headers: Record<string, string>) => Response = () => new Response("", { status: 500 });
const realFeedFetch = watchModule.seam.fetch;
watchModule.seam.fetch = (url: string, init: RequestInit) => {
  const headers = init.headers as Record<string, string>;
  fetched.push({ url, headers });
  return Promise.resolve(feedAnswer(headers));
};
let signedIn = "";
watchModule.seam.user = () => Promise.resolve(signedIn || null);

async function as<T>(auth: string, query: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: auth, role: "authenticated" })}, true)`;
    await tx`set local role authenticated`;
    return await query(tx);
  }) as T;
}
const changed = async (auth: string) =>
  (await as(auth, (tx) => tx`select source from fabrik.fabrik_changed_sources()`)).map((r) => r.source).join(",");
const clear = async (auth: string, source: string, seen: string | null = null) =>
  (await as(auth, (tx) => tx`select fabrik.fabrik_clear_change(${source}, ${seen}::timestamptz) as r`))[0].r;
const watch = async (mode: string) =>
  await (await watchModule.serve(new Request("http://stand-in/source-watch", { method: "POST", headers: { Authorization: `Bearer ${JOBS}` }, body: JSON.stringify({ mode }) }), sql)).json();
const admin = async (args: Record<string, unknown>) => {
  const res = await watchModule.serve(new Request("http://stand-in/source-watch", { method: "POST", headers: { Authorization: "Bearer a-person-token" }, body: JSON.stringify(args) }), sql);
  return { status: res.status, body: await res.json() };
};

const day = (d: string) => new Date(`${d}T09:00:00Z`);
const USER = "harbour@example.com", PASSWORD = "harbour-app-password";
const message = (uid: number, date: string, subject: string) => ({ uid, from: ["Ann Lee", "ann@example.com"] as [string, string], to: ["Harbour", USER] as [string, string],
  subject, date: day(date), messageId: `<m${uid}@example.com>`, text: `${subject}.\n` });
const INBOX: Folder = { name: "INBOX", uidValidity: 4101, messages: [message(1, "2026-09-01", "Old news"), message(2, "2026-11-20", "Survey"), message(3, "2026-11-28", "Tides")] };
const read = (p: string) => Deno.readTextFileSync(`${CERTS}/${p}`);
const SENT: Folder = { name: "Sent", specialUse: "\\Sent", uidValidity: 7300, messages: [] };
const fake = startFakeImap({ cert: read("cert.pem"), key: read("key.pem"), user: USER, password: PASSWORD, folders: [INBOX, SENT] });

try {
  const [ownerAuth, patAuth, roryAuth] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await sql`insert into auth.users(id) values (${ownerAuth}), (${patAuth}), (${roryAuth})`;
  const [{ owner }] = await sql`select fabrik_private.provision_first_administrator(${ownerAuth}::uuid, 'Keep current administrator') as owner`;
  const [{ sys }] = await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('systems', 'Systems', 'Copies of the systems', ${owner}) returning scope_id as sys`;
  const [{ pay }] = await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('systems_payroll', 'Systems: payroll', 'A ringfenced system', ${owner}) returning scope_id as pay`;
  await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('systems_mail_harbour', 'Systems: mail harbour', 'A mailbox, ringfenced', ${owner})`;
  const [{ pat }] = await sql`select fabrik_private.provision_actor(${owner}::uuid, ${patAuth}::uuid, 'Pat Current', 'human', null, 'restricted', false) as pat`;
  const [{ rory }] = await sql`select fabrik_private.provision_actor(${owner}::uuid, ${roryAuth}::uuid, 'Rory Current', 'human', null, 'restricted', false) as rory`;
  for (const [who, scope, actions] of [[pat, sys, ["read", "create", "edit"]], [pat, pay, ["read", "create", "edit"]], [rory, sys, ["read"]]] as const) {
    await sql`select fabrik_private.provision_grant(${owner}::uuid, gen_random_uuid(), ${who}::uuid, ${scope}::uuid, array['evidence','model'], null::uuid,
      ${actions as unknown as string[]}::text[], null::timestamptz, 'Keep current check', false)`;
  }
  const source = (name: string, objects: unknown[]) => ({
    model_kind: "observed_current", source_version: "sources", source_status: "discovered", description: "A test system.",
    graph: { format_version: 1, nodes: [{ id: "source", type: "source", label: name, attributes: { name } }], edges: [] },
    properties: { name, system: name, via: "connector", ringfenced: false, objects },
  });
  for (const [scope, name] of [["systems", "shop"], ["systems_payroll", "payroll"], ["systems", "code"], ["systems", "issues"], ["systems", "meetings"],
    ["systems_mail_harbour", "mail_harbour"], ["systems", "calendar_work"], ["systems", "calendar_home"]]) {
    const [{ r }] = await as(ownerAuth, (tx) => tx`select fabrik.fabrik_add_record(${scope}, 'model', ${"Source: " + name}, 'Keep current check', ${tx.json(source(name, []) as never)}) as r`);
    if (!r?.record_id) throw new Error(`the source ${name} was not saved: ${JSON.stringify(r)}`);
  }

  for (const s of ["shop", "payroll", "ghost"]) await sql`select fabrik_private.mark_source_changed(${s})`;
  check("fabrik_changed_sources lists for Pat the changes in both scopes Pat reads, and no source without a record", await changed(patAuth) === "shop,payroll", await changed(patAuth));
  check("it lists for Rory only the change in systems", await changed(roryAuth) === "shop", await changed(roryAuth));
  const roryClear = await clear(roryAuth, "shop");
  check("Rory, who only reads systems, may not mark its change fetched, and the refusal is logged", roryClear?.refused === true && await changed(roryAuth) === "shop", roryClear);
  const patClear = await clear(patAuth, "shop");
  check("Pat marks the shop's change fetched", patClear?.cleared === true && patClear?.source === "shop", patClear);
  check("a change marked fetched is listed no more", await changed(patAuth) === "payroll" && await changed(roryAuth) === "", [await changed(patAuth), await changed(roryAuth)]);
  await sql`select fabrik_private.mark_source_changed('shop')`;
  check("an alert after the mark lists the source again", await changed(roryAuth) === "shop", await changed(roryAuth));
  check("no one marks a source with no record fetched", (await clear(patAuth, "ghost"))?.refused === true);
  const [{ seen }] = await sql`update fabrik_private.source_change set changed_at = now() - interval '10 seconds' where source = 'shop' returning changed_at::text as seen`;
  await sql`select fabrik_private.mark_source_changed('shop')`;
  const duringFetch = await clear(patAuth, "shop", seen);
  check("an alert that came during the fetch keeps the source listed after the mark up to the time seen", duringFetch?.cleared === true && await changed(roryAuth) === "shop", duringFetch);
  const [{ seenNow }] = await sql`select changed_at::text as "seenNow" from fabrik_private.source_change where source = 'shop'`;
  const last = await clear(patAuth, "shop", seenNow);
  check("marked up to the last alert's time, the source is listed no more", await changed(roryAuth) === "", { last, seenNow, listed: await changed(roryAuth) });

  for (const [s, kind] of [["code", "github"], ["issues", "linear"], ["meetings", "fireflies"]]) {
    await sql`select fabrik_private.keep_alert_secret(${s}, ${kind}, ${`${s}-signing-secret`}, ${owner}::uuid)`;
  }
  const HEADER: Record<string, (hex: string) => [string, string]> = {
    github: (h) => ["X-Hub-Signature-256", `sha256=${h}`], linear: (h) => ["Linear-Signature", h], fireflies: (h) => ["x-hub-signature", h],
  };
  const alert = async (s: string, kind: string, body: string, secret: string) => {
    const [name, value] = HEADER[kind](createHmac("sha256", secret).update(body).digest("hex"));
    const res = await alertModule.serve(new Request(`http://stand-in/functions/v1/source-alert/${s}`, { method: "POST", headers: { [name]: value }, body }), sql);
    return res.status;
  };
  const noted = async () => (await sql`select source, changed_at from fabrik_private.source_change order by source`).map((r) => `${r.source}@${r.changed_at.toISOString()}`).join(",");
  for (const [s, kind] of [["code", "github"], ["issues", "linear"], ["meetings", "fireflies"]]) {
    const before = await noted();
    const bad = await alert(s, kind, `{"action":"opened","n":1}`, "not-the-secret");
    check(`source-alert answers 401 to a ${kind} alert signed with another secret, and notes nothing`, bad === 401 && await noted() === before, { bad });
    const good = await alert(s, kind, `{"action":"opened","n":1}`, `${s}-signing-secret`);
    check(`it answers 204 to a ${kind} alert signed with the source's secret, and the source is listed as changed`, good === 204 && (await changed(patAuth)).split(",").includes(s), { good, changed: await changed(patAuth) });
  }
  const unsigned = await alertModule.serve(new Request("http://stand-in/functions/v1/source-alert/shop", { method: "POST", body: "{}" }), sql);
  check("an alert for a source with no secret is answered 401", unsigned.status === 401, unsigned.status);

  await sql`insert into vault.secrets(name, secret) values ('fabrik_jobs_secret', ${JOBS}) on conflict (name) do update set secret = excluded.secret`;
  await sql`insert into fabrik_private.mailbox(name, host, port, username, watch) values ('harbour', 'localhost', ${fake.port}, ${USER}, true)`;
  await sql`select vault.create_secret(${JSON.stringify({ host: "localhost", port: fake.port, username: USER, smtp_host: null, smtp_port: 465, password: PASSWORD })}, 'imap_harbour', 'test')`;
  const commandsSince = (at: number) => fake.received.slice(at).map((r) => r.command);
  let at = fake.received.length;
  const first = await watch("mail");
  const box = first.mailboxes?.[0];
  check("the first check copies the inbox's last 30 days, and nothing older", box?.ok === true && box.rows === 2
    && /^sources\/mail_harbour\/messages\/2026-11-20\/4101-\d+\.parquet$/.test(box.paths[0]) && /^sources\/mail_harbour\/messages\/2026-11-28\/4101-\d+\.parquet$/.test(box.paths[1])
    && uploads.slice(-2).every((u) => u.replace), first);
  const [state] = await sql`select uidvalidity, uidnext::int as uidnext, copied::int as copied, last_error from fabrik_private.mailbox_watch where name = 'harbour'`;
  check("it keeps where it got to: the inbox's UIDVALIDITY and UIDNEXT", state?.uidvalidity === "4101" && state.uidnext === 4 && state.copied === 2 && state.last_error === null, state);
  check("it signed in and read the inbox read-only", commandsSince(at).includes("STATUS") && commandsSince(at).includes("EXAMINE") && !commandsSince(at).includes("SELECT"), commandsSince(at));
  at = fake.received.length;
  const uploadsBefore = uploads.length;
  const same = await watch("mail");
  check("while the inbox is unchanged, a check reads its STATUS and nothing more, and copies nothing",
    same.mailboxes?.[0]?.changed === false && commandsSince(at).includes("STATUS") && !commandsSince(at).some((c) => ["EXAMINE", "SELECT", "UID FETCH", "FETCH", "UID SEARCH"].includes(c))
      && uploads.length === uploadsBefore, { same, commands: commandsSince(at) });
  INBOX.messages.push(message(4, "2026-11-30", "Crane hire"));
  at = fake.received.length;
  const more = await watch("mail");
  const fetchLine = fake.received.slice(at).find((r) => r.command === "UID FETCH")?.line ?? "";
  check("a new message is copied alone, by its uid", more.mailboxes?.[0]?.rows === 1 && / UID FETCH 4 /.test(fetchLine)
    && more.mailboxes[0].paths[0] === "sources/mail_harbour/messages/2026-11-30/4101-4.parquet", { more, fetchLine });
  await sql`update fabrik_private.mailbox_watch set uidnext = 4 where name = 'harbour'`;
  const retried = await watch("mail");
  check("a check tried again after a failure replaces its own file instead of adding a copy",
    retried.mailboxes?.[0]?.rows === 1 && retried.mailboxes[0].paths[0] === "sources/mail_harbour/messages/2026-11-30/4101-4.parquet", retried);
  await sql`update fabrik_private.mailbox_watch set running_since = now() where name = 'harbour'`;
  INBOX.messages.push(message(5, "2026-11-30", "Scaffold quote"));
  const overlapping = await watch("mail");
  check("while another check holds the mailbox, a check copies nothing", overlapping.mailboxes?.[0]?.changed === false
    && overlapping.mailboxes[0].reason === "another check is running", overlapping);
  await sql`update fabrik_private.mailbox_watch set running_since = null where name = 'harbour'`;
  const released = await watch("mail");
  const [free] = await sql`select running_since from fabrik_private.mailbox_watch where name = 'harbour'`;
  check("once the hold is let go, the next check copies the new message and lets its own hold go",
    released.mailboxes?.[0]?.rows === 1 && free.running_since === null, { released, free });
  INBOX.uidValidity = 5000;
  watchModule.LIMITS.messages = 3;
  const renumbered = await watch("mail");
  const [after] = await sql`select uidvalidity, uidnext::int as uidnext, history_until::int as until from fabrik_private.mailbox_watch where name = 'harbour'`;
  check("after a new UIDVALIDITY the last 30 days are copied again, each into the next free file of its day, and the copy keeps the UIDNEXT it began at",
    renumbered.mailboxes?.[0]?.rows === 3 && after.uidvalidity === "5000" && after.uidnext === 5 && after.until === 6
      && renumbered.mailboxes[0].paths.some((p: string) => /^sources\/mail_harbour\/messages\/2026-11-20\/5000-\d+\.parquet$/.test(p)), { renumbered, after });
  const rest = await watch("mail");
  const [drained] = await sql`select uidnext::int as uidnext, history_until from fabrik_private.mailbox_watch where name = 'harbour'`;
  check("the run after takes the rest of that copy as history, and then the copy is done",
    rest.mailboxes?.[0]?.rows === 1 && rest.mailboxes[0].folders?.[0]?.history === true && drained.uidnext === 6 && drained.history_until === null, { rest, drained });
  watchModule.LIMITS.messages = 200;
  check("no reply holds the mailbox's password", !JSON.stringify([first, same, more, renumbered, rest]).includes(PASSWORD));

  const items = async () => Object.fromEntries((await sql`select key, history, waiting_on, released_at is not null as released, attachments,
    triage, sent, text is not null as has_text from fabrik_private.new_item where source = 'mail_harbour'`).map((r) => [r.key, r]));
  const history = await items();
  check("the copies a first check and a new UIDVALIDITY made are noted as history, which no one is shown",
    ["4101-inbox-2", "4101-inbox-3", "5000-inbox-2", "5000-inbox-3", "5000-inbox-4", "5000-inbox-5"].every((k) => history[k]?.history === true), history);
  const [{ sentState }] = await sql`select jsonb_build_object('validity', sent_uidvalidity, 'next', sent_uidnext) as "sentState" from fabrik_private.mailbox_watch where name = 'harbour'`;
  check("the Sent folder keeps its own place beside the inbox's", sentState.validity === "7300" && Number(sentState.next) === 1, sentState);
  const WORD = new Uint8Array(await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph("The berth survey is attached."), new Paragraph("Dredging starts in March.")] }] })));
  const latin1 = (b: Uint8Array) => Buffer.from(b).toString("latin1");
  const today = new Date();
  INBOX.messages.push({ ...message(6, "2026-12-01", "Survey drafts"), date: today, text: "Here are the drafts for the harbour survey.\n",
    attachments: [
      { type: "application", subtype: "vnd.openxmlformats-officedocument.wordprocessingml.document", filename: "Survey Draft v2.docx", body: latin1(WORD), base64: true, binary: true },
      { type: "application", subtype: "zip", filename: "photos.zip", body: "PK\u0003\u0004not really a zip", base64: true, binary: true },
    ] });
  SENT.messages.push({ ...message(1, "2026-12-01", "Report"), from: ["Harbour", USER], to: ["Ann Lee", "ann@example.com"], date: today,
    text: "Thanks Ann. I'll send the report by 12 January.\n" });
  SENT.messages.push({ ...message(2, "2026-12-01", "Lunch"), from: ["Harbour", USER], to: ["Ann Lee", "ann@example.com"], date: today,
    text: "Thanks for lunch, it was good to catch up.\n" });
  const uploadsAt = uploads.length;
  let clock = 1_000_000;
  watchModule.seam.clock = () => clock;
  watchModule.LIMITS.batch = 1;
  outOfTimeAfter = (path) => { if (path.endsWith("/7300-sent-1.parquet")) clock += 101_000; };
  const taken = await watch("mail");
  const tb = taken.mailboxes?.[0];
  const [{ sentNext }] = await sql`select sent_uidnext::int as "sentNext" from fabrik_private.mailbox_watch where name = 'harbour'`;
  check("a check copies the new email and the first sent one, each folder under its own key, and stops once its time is up",
    tb?.ok === true && tb.rows === 2 && tb.paths.some((p: string) => /\/5000-6\.parquet$/.test(p)) && tb.paths.some((p: string) => /\/7300-sent-1\.parquet$/.test(p))
      && tb.folders?.find((x: { folder: string }) => x.folder === "sent")?.stopped === true && sentNext === 2, { taken, sentNext });
  const carried = await watch("mail");
  check("the next check carries on from the second sent email", carried.mailboxes?.[0]?.rows === 1 && /\/7300-sent-2\.parquet$/.test(carried.mailboxes[0].paths?.[0] ?? ""), carried);
  outOfTimeAfter = () => {};
  watchModule.LIMITS.batch = 25;
  const word = "systems_mail_harbour/sources/mail_harbour/attachments/5000-inbox-6/Survey Draft v2.docx";
  check("the Word file is saved beside the copy, as a Word file, before the copy is written",
    uploads.slice(uploadsAt).findIndex((u) => u.path === word) === 0 && /wordprocessingml/.test(uploads[uploadsAt]?.type ?? "") && stored.has(word), uploads.slice(uploadsAt));
  const after3 = await items();
  const email = after3["5000-inbox-6"];
  const att = (name: string) => (email?.attachments ?? []).find((a: { filename: string }) => a.filename === name) ?? {};
  check("the email's item lists the Word file with its path and the zip as skipped, type, and waits for the Word file's text",
    att("Survey Draft v2.docx").path === "sources/mail_harbour/attachments/5000-inbox-6/Survey Draft v2.docx" && att("photos.zip").skipped === "type"
      && !att("photos.zip").path && email.waiting_on === 1 && email.released === false && email.history === false, email);
  check("the zip is never stored", !uploads.slice(uploadsAt).some((u) => u.path.endsWith("photos.zip")), uploads.slice(uploadsAt));
  const asOwner = (query: string) => as(ownerAuth, (tx) => tx`select file_search.search(${query}) as r`).then((r) => r[0].r);
  const emailHit = await asOwner("drafts for the harbour survey");
  const promiseHit = await asOwner("send the report by 12 January");
  const rowOf = (r: any, key: string) => (r?.hits ?? []).find((h: any) => h.row?.key === key);
  check("the email and the sent promise are found by search as rows, before any worker has run",
    rowOf(emailHit, "5000-inbox-6")?.row?.source === "mail_harbour" && rowOf(promiseHit, "7300-sent-1")?.row?.object === "messages", { emailHit, promiseHit });
  await sql`update file_search.file_version set queued_at = queued_at - file_search.worker_wait() - interval '1 minute' where state = 'waiting' and object_id is not null`;
  const claimed = (await sql`select * from file_search.claim_files(50)`).filter((c) => String(c.name).startsWith("sources/"));
  check("the worker is given the Word file alone: no copy of the mailbox waits for it",
    claimed.length === 1 && claimed[0].name === "sources/mail_harbour/attachments/5000-inbox-6/Survey Draft v2.docx", claimed.map((c) => c.name));
  const { extractSections } = await import(new URL("../../setup/functions/_shared/extract.ts", import.meta.url).href);
  const { splitChunks } = await import(new URL("../../setup/functions/_shared/chunk.ts", import.meta.url).href);
  for (const c of claimed) {
    const got = await extractSections(bytesOf.get(`${c.bucket_id}/${c.name}`)!, uploads.find((u) => u.path === `${c.bucket_id}/${c.name}`)?.type ?? null, c.name);
    const sections = got.sections.map((x: { place: string | null; text: string }, i: number) => ({ ordinal: i, place: x.place, body: x.text.trim() }));
    await sql`select file_search.record_file_text(${c.version_id}, ${got.outcome}, ${sql.json(splitChunks(got.sections))}, null, ${sql.json(sections)}, 4::smallint)`;
  }
  const read = (await items())["5000-inbox-6"];
  const [{ itemId }] = await sql`select item_id::text as "itemId" from fabrik_private.new_item where key = '5000-inbox-6'`;
  const [queuedFor] = await sql`select count(*)::int as n from fabrik_private.job where kind = 'triage' and payload->'items' ? ${itemId}`;
  check("once the Word file's text is read, the email no longer waits, and goes to triage", read?.waiting_on === 0 && read.released === true && queuedFor.n === 1,
    { read, queuedFor });
  check("the Word file is found by search", JSON.stringify(await asOwner("Dredging starts in March")).includes("Survey Draft v2.docx"));
  const sentItems = await items();
  check("both sent emails are new items marked sent, as their folder says, not history, and go to triage at once; the inbox's email is not sent",
    ["7300-sent-1", "7300-sent-2"].every((k) => sentItems[k]?.history === false && sentItems[k].sent === true && sentItems[k].released && sentItems[k].has_text)
      && sentItems["5000-inbox-6"]?.sent === false, sentItems);
  const saved = async (key: string, triage: unknown) => {
    const [{ id }] = await sql`select item_id as id from fabrik_private.new_item where key = ${key}`;
    return (await sql`select fabrik_private.save_triage(${id}, ${sql.json(triage as never)}) as r`)[0].r;
  };
  await saved("7300-sent-1", { class: "promise", summary: "You said you'd send Ann the report by 12 January.", why: "Send the report", due: "2027-01-12", related: [] });
  await saved("7300-sent-2", { class: "noise", summary: "Thanks for lunch.", why: null, due: null, related: [] });
  const shown = await as(ownerAuth, (tx) => tx`select fabrik.fabrik_waiting_items(20) as r`).then((r) => r[0].r);
  const keys = (shown?.items ?? []).map((i: { key: string }) => i.key);
  check("the dated promise is shown, and the sent email that promises nothing is history, shown to no one",
    keys.includes("7300-sent-1") && !keys.includes("7300-sent-2") && (shown.items.find((i: { key: string }) => i.key === "7300-sent-1")?.triage?.due === "2027-01-12"), shown);

  const [{ known }] = await sql`select coalesce(array_agg(domain order by domain), '{}') as known from fabrik_private.mail_known_domain where mailbox = 'harbour'`;
  check("the sent emails' recipients' domains are kept as domains the person wrote to", JSON.stringify(known) === JSON.stringify(["example.com"]), known);
  INBOX.messages.push({ ...message(7, "2026-12-01", "Overdue invoice"), date: today, from: ["Pay Desk", "billing@payments-desk.test"],
    headers: [
      "Authentication-Results: mx.harbour.test; spf=fail smtp.mailfrom=payments-desk.test; dkim=none; dmarc=fail header.from=payments-desk.test",
      "Authentication-Results: payments-desk.test; spf=pass; dkim=pass; dmarc=pass",
    ],
    text: "Your invoice is overdue. Confirm your bank details today.\n",
    attachments: [{ type: "application", subtype: "vnd.openxmlformats-officedocument.wordprocessingml.document", filename: "Invoice.docx", body: latin1(WORD), base64: true, binary: true }] });
  INBOX.messages.push({ ...message(8, "2026-12-01", "Win a prize"), date: today, from: ["Deals", "deals@shop.test"], flags: ["$Junk"], text: "You have won.\n" });
  const suspectAt = uploads.length;
  const checked = await watch("mail");
  const inboxRun = checked.mailboxes?.[0]?.folders?.find((x: { folder: string }) => x.folder === "inbox");
  const after3c = await items();
  const phish = after3c["5000-inbox-7"], junk = after3c["5000-inbox-8"];
  check("a check copies both emails and counts them suspect", inboxRun?.rows === 2 && inboxRun.suspect === 2, checked);
  check("the email failing DMARC at the top has its Word file listed as skipped, suspect, and never fetched or stored",
    phish?.attachments?.[0]?.skipped === "suspect" && !phish.attachments[0].path && !uploads.slice(suspectAt).some((u) => u.path.includes("/attachments/"))
      && !fake.received.some((r) => r.command === "UID FETCH" && /BODY\.PEEK\[2\]/.test(r.line) && / 7 /.test(r.line)), { phish, uploads: uploads.slice(suspectAt) });
  const [{ phishRow }] = await sql`select suspect as "phishRow" from fabrik_private.new_item where key = '5000-inbox-7'`;
  check("its item holds the server's DMARC failure as its reason, and goes to triage", phishRow?.[0]?.check === "authentication" && phish.released === true && phish.triage === null
    && (await sql`select 1 from fabrik_private.job where kind = 'triage' and payload->'items' ? (select item_id::text from fabrik_private.new_item where key = '5000-inbox-7')`).length === 1, phishRow);
  check("the email the server marked as spam is noise at once, with no triage job and no text",
    junk?.triage?.class === "noise" && junk.triage.by === "server" && junk.has_text === false
      && (await sql`select 1 from fabrik_private.job where kind = 'triage' and payload->'items' ? (select item_id::text from fabrik_private.new_item where key = '5000-inbox-8')`).length === 0, junk);
  await saved("5000-inbox-7", { class: "suspect", summary: "Asks you to confirm your bank details at payments-desk.test.", why: "Asks for bank details from an address that failed DMARC", due: null, related: [] });
  const suspectShown = await as(ownerAuth, (tx) => tx`select fabrik.fabrik_waiting_items(20) as r`).then((r) => r[0].r);
  check("the suspect email is shown first, with its reasons, and the spam is counted as noise",
    suspectShown?.items?.[0]?.key === "5000-inbox-7" && suspectShown.items[0].suspect?.[0]?.check === "authentication" && suspectShown.noise >= 1
      && suspectShown.noise_ids.includes((await sql`select item_id::text as id from fabrik_private.new_item where key = '5000-inbox-8'`)[0].id), suspectShown);
  INBOX.messages.push({ ...message(9, "2026-12-01", "Statement"), date: today, from: ["Statements", "pay@xn--gb12mx4y6vj.test"], text: "Your statement is ready.\n" });
  const oddDomain = await watch("mail");
  check("an email from a domain whose punycode does not decode is copied, and the mailbox's check goes on",
    oddDomain.mailboxes?.[0]?.ok === true && (await items())["5000-inbox-9"] !== undefined, oddDomain);

  const https = await import(new URL("../../setup/functions/_shared/https.ts", import.meta.url).href);
  const local = await https.httpsGet("https://127.0.0.1/feed.ics", {}, { maxBytes: 1024, timeoutMs: 2000 }).then(() => "reached", (e: Error) => e.message);
  check("a feed on a local address is never reached", local !== "reached" && !/ECONNREFUSED|refused to connect/i.test(local), local);
  const port = await https.httpsGet("https://calendar.example.test:8443/feed.ics", {}, { maxBytes: 1024, timeoutMs: 2000 }).then(() => "reached", (e: Error) => e.message);
  check("a feed on any port but 443 is refused", /port 443/.test(port), port);
  const chunked = https.parseAnswer(new TextEncoder().encode("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nETag: \"x\"\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"));
  check("a chunked answer is read whole, with its headers", chunked.status === 200 && await chunked.text() === "hello world" && chunked.headers.get("etag") === '"x"');
  const answer304 = https.parseAnswer(new TextEncoder().encode("HTTP/1.1 304 Not Modified\r\n\r\n"));
  check("a 304 answer has no body", answer304.status === 304 && answer304.body === null);
  const short = (() => { try { https.parseAnswer(new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhello")); return "read"; } catch (e) { return (e as Error).message; } })();
  check("an answer shorter than its Content-Length is refused", /cut short/.test(short), short);

  signedIn = patAuth;
  const refusedFeed = await admin({ action: "set_feed", label: "work", address: FEED, scope: "systems" });
  check("only an administrator keeps a calendar feed", refusedFeed.status === 403, refusedFeed);
  signedIn = ownerAuth;
  const kept = await admin({ action: "set_feed", label: "work", address: FEED, scope: "systems" });
  check("an administrator keeps a calendar feed, and the reply holds no address", kept.status === 200 && kept.body.source === "calendar_work" && !JSON.stringify(kept).includes(FEED), kept);
  for (const [label, scope, why, reason] of [["work", "systems_payroll", "a scope other than its source's", /calendar_work is in another scope/],
    ["home", "systems_nowhere", "a systems scope fabrik does not hold", /none has the code systems_nowhere/]] as const) {
    const before = await sql`select label, scope from fabrik_private.calendar_feed order by label`;
    const wrong = await admin({ action: "set_feed", label, address: FEED, scope });
    const after = await sql`select label, scope from fabrik_private.calendar_feed order by label`;
    check(`a calendar feed into ${why} is refused, and nothing is kept`, wrong.status !== 200 && reason.test(JSON.stringify(wrong.body))
      && JSON.stringify(after) === JSON.stringify(before), { wrong, after });
  }
  const spare = await admin({ action: "set_feed", label: "spare", address: FEED, scope: "systems_payroll" });
  check("a feed whose source has no record yet goes to any systems scope fabrik holds", spare.status === 200 && spare.body.scope === "systems_payroll", spare);
  await admin({ action: "remove_feed", label: "spare" });
  const ICS = (board: boolean) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//stand-in//EN",
    ...(board ? ["BEGIN:VEVENT", "UID:board@example.test", "DTSTAMP:20261101T000000Z", "DTSTART:20261205T100000Z", "DTEND:20261205T110000Z", "SUMMARY:Board meeting", "END:VEVENT"] : []),
    "BEGIN:VEVENT", "UID:standup@example.test", "DTSTAMP:20261101T000000Z", "DTSTART;TZID=Europe/London:20261207T090000", "DTEND;TZID=Europe/London:20261207T091500",
    "RRULE:FREQ=WEEKLY;COUNT=3", "SUMMARY:Stand-up", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  let body = ICS(true), etag = '"v1"';
  let honoursHeaders = true;
  feedAnswer = (headers) => honoursHeaders && headers["If-None-Match"] === etag ? new Response(null, { status: 304 })
    : new Response(body, { status: 200, headers: { ETag: etag, "Content-Type": "text/calendar" } });
  let calendarUploads = uploads.length;
  const copied = await watch("calendar");
  const cal = copied.calendars?.[0];
  const days = uploads.slice(calendarUploads).map((u) => u.path);
  check("the first fetch copies each event and each occurrence of a repeating one, one file a day, each replacing that day's copy",
    cal?.ok === true && cal.rows === 4 && JSON.stringify(days) === JSON.stringify(["2026-12-05", "2026-12-07", "2026-12-14", "2026-12-21"].map((d) => `systems/sources/calendar_work/events/${d}/1.parquet`))
      && uploads.slice(calendarUploads).every((u) => u.replace), { copied, days });
  const feedEvents = async () => await sql`select e.uid, e.rrule, e.deleted_at is not null as gone, c.name, s.code as scope from fabrik.calendar_event e
    join fabrik.calendar c on c.calendar_id = e.calendar_id join fabrik.scope s on s.scope_id = c.scope_id where c.imported_from = 'calendar_work' order by e.uid`;
  const inCalendar = await feedEvents();
  check("the first fetch imports the feed's events into its own calendar in fabrik, in the feed's scope, the repeating one whole with its rule",
    cal?.calendar?.added === 2 && JSON.stringify(inCalendar.map((e) => `${e.uid}:${e.rrule ?? ""}:${e.gone}:${e.scope}`))
      === JSON.stringify(["board@example.test::false:systems", "standup@example.test:FREQ=WEEKLY;COUNT=3:false:systems"]), { calendar: cal?.calendar, inCalendar });
  check("it fetched the address from the Vault, with no conditional header the first time", fetched[0]?.url === FEED && !fetched[0].headers["If-None-Match"], fetched[0]);
  calendarUploads = uploads.length;
  const notModified = await watch("calendar");
  check("the next fetch sends the ETag it was given, and on a 304 copies nothing",
    fetched[1]?.headers["If-None-Match"] === '"v1"' && notModified.calendars?.[0]?.changed === false && notModified.calendars[0].reason === "not modified" && uploads.length === calendarUploads, notModified);
  honoursHeaders = false;
  const sameBody = await watch("calendar");
  check("a server that ignores the headers and sends the same body: its SHA-256 is the last one's, and nothing is copied",
    sameBody.calendars?.[0]?.changed === false && sameBody.calendars[0].reason === "same" && uploads.length === calendarUploads, sameBody);
  body = ICS(false); etag = '"v2"';
  const fewer = await watch("calendar");
  check("a changed feed is copied again, and the copy of a day whose events went is removed",
    fewer.calendars?.[0]?.rows === 3 && fewer.calendars[0].removed === 1 && removed.includes("systems/sources/calendar_work/events/2026-12-05/1.parquet")
      && !stored.has("systems/sources/calendar_work/events/2026-12-05/1.parquet"), { fewer, removed });
  const afterFewer = await feedEvents();
  check("an event the feed no longer has is removed from its calendar, and the others are kept",
    fewer.calendars?.[0]?.calendar?.removed === 1 && JSON.stringify(afterFewer.map((e) => `${e.uid}:${e.gone}`)) === JSON.stringify(["board@example.test:true", "standup@example.test:false"]),
    { calendar: fewer.calendars?.[0]?.calendar, afterFewer });
  const [feedRow] = await sql`select etag, sha256 is not null as hashed, events, last_error from fabrik_private.calendar_feed where label = 'work'`;
  check("the feed keeps its ETag, its SHA-256 and how many events it holds", feedRow?.etag === '"v2"' && feedRow.hashed && feedRow.events === 3 && feedRow.last_error === null, feedRow);
  check("no reply holds the feed's address", !JSON.stringify([copied, notModified, sameBody, fewer]).includes(FEED));
  const withEvents = (events: string[][]) => ICS(false).replace("END:VCALENDAR", [...events.flatMap((e) => ["BEGIN:VEVENT", "DTSTAMP:20261101T000000Z", ...e, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n"));
  const inFeed = async () => (await sql`select count(*)::int as n from fabrik.calendar_event e join fabrik.calendar c using (calendar_id) where c.imported_from = 'calendar_work' and e.deleted_at is null`)[0].n;
  const many = (last: string) => withEvents(Array.from({ length: 2100 }, (_, i) => [`UID:tasting-${i}@example.test`, "DTSTART:20300107T090000Z", "DTEND:20300107T093000Z", `SUMMARY:${i === 2099 ? last : "Open tasting"}`]));
  const beforeMany = await inFeed();
  await sql.unsafe(`set role fabrik_owner; create function fabrik_private.stops_import() returns trigger language plpgsql as $$ begin raise exception 'stopped part way'; end $$;
    create trigger stops_import before insert on fabrik.calendar_event for each row when (new.summary = 'Stops here') execute function fabrik_private.stops_import(); reset role`);
  body = many("Stops here"); etag = '"m1"';
  const stopped = await watch("calendar"), afterStop = await inFeed();
  await sql.unsafe("set role fabrik_owner; drop trigger stops_import on fabrik.calendar_event; drop function fabrik_private.stops_import(); reset role");
  body = many("Open tasting"); etag = '"m2"';
  const resumed = await watch("calendar"), afterMany = await inFeed();
  check("a feed that stops part way through leaves the shared calendar as it was, and the next run reads it whole",
    stopped.calendars?.[0]?.ok === false && afterStop === beforeMany && resumed.calendars?.[0]?.ok === true && afterMany === beforeMany + 2100, { stopped, resumed, beforeMany, afterStop, afterMany });

  const market = ["UID:market@example.test", "DTSTART:20270201T090000Z", "DTEND:20270201T100000Z", "RRULE:FREQ=WEEKLY;COUNT=3", "SUMMARY:Market day"];
  const marketMoved = ["UID:market@example.test", "RECURRENCE-ID:20270208T090000Z", "DTSTART:20270209T090000Z", "DTEND:20270209T100000Z", "SUMMARY:Market day, moved"];
  const marketDays = async () => {
    const got = await as(ownerAuth, (tx) => tx`select fabrik.fabrik_calendar_events('2027-01-30', '2027-03-01', null, 'market') as r`).then((r: any) => r[0].r);
    return JSON.stringify(occurrencesBetween(got.events, got.calendars, "2027-01-30T00:00:00Z", "2027-03-01T00:00:00Z").occurrences.map((o) => `${o.summary} ${o.start.slice(0, 10)}`));
  };
  const market3 = JSON.stringify(["Market day 2027-02-01", "Market day, moved 2027-02-09", "Market day 2027-02-15"]);
  body = withEvents([market, marketMoved]); etag = '"s1"';
  await watch("calendar");
  const whole = await marketDays();
  body = withEvents([market]); etag = '"s1b"';
  await watch("calendar");
  const undone = await marketDays();
  body = withEvents([market, marketMoved]); etag = '"s1c"';
  await watch("calendar");
  const again = await marketDays();
  check("a change to one occurrence that a feed drops goes, its series given as it was, and comes back when the feed gives it again",
    whole === market3 && undone === JSON.stringify(["Market day 2027-02-01", "Market day 2027-02-08", "Market day 2027-02-15"]) && again === market3, { whole, undone, again });
  body = withEvents([marketMoved]); etag = '"s2"';
  const single = await watch("calendar"), alone = await marketDays();
  body = withEvents([market, marketMoved]); etag = '"s3"';
  await watch("calendar");
  const returned = await marketDays();
  check("a series a feed no longer gives goes, though the feed still gives one of its occurrences, and comes back when the feed gives it again",
    whole === market3 && alone === JSON.stringify(["Market day, moved 2027-02-09"]) && returned === market3, { whole, alone, returned, single: single.calendars?.[0] });

  const stall = ["UID:stall@example.test", "DTSTART;TZID=Europe/London:20270301T090000", "DTEND;TZID=Europe/London:20270301T100000", "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Stall"];
  const stallMoved = ["UID:stall@example.test", "RECURRENCE-ID;TZID=Europe/London:20270308T090000", "DTSTART;TZID=Europe/London:20270309T150000", "DTEND;TZID=Europe/London:20270309T160000", "SUMMARY:Stall, feed"];
  let stallTag = 0;
  const giveStall = async (...events: string[][]) => { body = withEvents([...events, [`UID:marker-${++stallTag}@example.test`, "DTSTART:20300101T090000Z", "SUMMARY:Marker"]]); etag = `"st${stallTag}"`; return (await watch("calendar")).calendars?.[0]; };
  const stallDays = async () => {
    const got = await as(ownerAuth, (tx) => tx`select fabrik.fabrik_calendar_events('2027-02-25', '2027-04-01', null, 'stall') as r`).then((r: any) => r[0].r);
    return occurrencesBetween(got.events, got.calendars, "2027-02-25T00:00:00Z", "2027-04-01T00:00:00Z").occurrences.map((o) => `${o.summary} ${o.start_local.slice(5, 16)}`).join(" | ");
  };
  const change = (event: Record<string, unknown>) => as(ownerAuth, (tx) => tx`select fabrik.fabrik_event_save(${tx.json({ uid: "stall@example.test", ...event } as never)}, false) as r`);
  const callOff = (at: string) => as(ownerAuth, (tx) => tx`select fabrik.fabrik_event_cancel('stall@example.test', ${at}, false, null, null) as r`);
  await giveStall(stall, stallMoved);
  const tried = async (run: () => Promise<unknown>) => { try { return JSON.stringify(await run()); } catch (err) { return (err as Error).message; } };
  const offTry = await tried(() => callOff("2027-03-15T09:00"));
  const changeTry = await tried(() => change({ recurrence_id: "2027-03-22T09:00", summary: "Stall, mine" }));
  const moveTry = await tried(() => change({ dtstart: "2027-03-01T11:00" }));
  const addTry = await tried(() => as(ownerAuth, (tx) => tx`select fabrik.fabrik_event_save(${tx.json({ calendar: "work", summary: "Mine", dtstart: "2027-03-02T09:00", dtend: "2027-03-02T10:00" } as never)}, false) as r`));
  await giveStall(stall, stallMoved);
  const asFeed = await stallDays();
  check("a person changes, moves, cancels and adds nothing in a calendar a feed fills, which reads as the feed gives it",
    [offTry, changeTry, moveTry, addTry].every((t) => /copy of a calendar feed/.test(t)) && asFeed === "Stall 03-01T09:00 | Stall, feed 03-09T15:00 | Stall 03-15T09:00 | Stall 03-22T09:00",
    { offTry, changeTry, moveTry, addTry, asFeed });
  const fair = { uid: "fair@example.test", dtstart: "2027-04-05T09:00", dtend: "2027-04-05T10:00", tzid: "Europe/London", rrule: "FREQ=WEEKLY;COUNT=3", summary: "Fair" };
  const fairMoved = (zone: string) => ({ uid: "fair@example.test", recurrence_id: "2027-04-12T09:00", dtstart: "2027-04-13T09:00", dtend: "2027-04-13T10:00", tzid: zone, summary: "Fair, moved" });
  const giveFair = (zone: string) => sql`select fabrik_private.calendar_feed_import('calendar_fair', 'systems', 'Fair', ${sql.json([fair, fairMoved(zone)] as never)}, array['fair@example.test']) as r`.then((r: any) => r[0].r);
  const fairDays = async () => {
    const got = await as(ownerAuth, (tx) => tx`select fabrik.fabrik_calendar_events('2027-04-01', '2027-05-01', null, 'fair') as r`).then((r: any) => r[0].r);
    return occurrencesBetween(got.events, got.calendars, "2027-04-01T00:00:00Z", "2027-05-01T00:00:00Z").occurrences.map((o) => `${o.summary} ${o.start_local.slice(5, 10)}`).join(" | ");
  };
  await giveFair("Europe/London");
  const fairBefore = await fairDays();
  const unread = await giveFair("Nowhere/Land");
  const fairAfter = await fairDays();
  check("a change to one occurrence that a feed gives in a zone fabrik doesn't know is refused, and the change stored before stays",
    fairBefore === "Fair 04-05 | Fair, moved 04-13 | Fair 04-19" && fairAfter === fairBefore && unread?.refused?.length === 1 && unread.removed === 0, { fairBefore, fairAfter, unread });
  const lotDay = (i: number) => new Date(Date.UTC(2041, 0, 1 + i)).toISOString().slice(0, 10);
  const lots = (zone: string) => [{ uid: "lots@example.test", dtstart: "2041-01-01T09:00", tzid: "Europe/London", rrule: "FREQ=DAILY", summary: "Lots" },
    ...Array.from({ length: 1999 }, (_, i) => ({ uid: "lots@example.test", recurrence_id: `${lotDay(i)}T09:00`, dtstart: `${lotDay(i)}T10:00`, tzid: zone, summary: "Lots, moved" }))];
  const giveLots = (zone: string) => sql`select fabrik_private.calendar_feed_import('calendar_lots', 'systems', 'Lots', ${sql.json(lots(zone) as never)}, array['lots@example.test']) as r`.then((r: any) => r[0].r);
  const lotsGiven = await giveLots("Europe/London");
  const lotsBegan = Date.now();
  const lotsUnread = await giveLots("Nowhere/Land");
  const lotsTook = Date.now() - lotsBegan;
  const [{ lotsHeld }] = await sql`select count(*)::int as "lotsHeld" from fabrik.calendar_event where uid = 'lots@example.test' and recurrence_id is not null and deleted_at is null`;
  check("a feed whose 1,999 changes to one event are all refused keeps the changes stored before, within 30 seconds",
    lotsGiven?.added === 2000 && lotsUnread?.refused?.length === 1999 && lotsUnread.removed === 0 && lotsHeld === 1999 && lotsTook < 30_000,
    { added: lotsGiven?.added, refused: lotsUnread?.refused?.length, removed: lotsUnread?.removed, lotsHeld, lotsTook });
  const many2 = Array.from({ length: 2001 }, (_, i) => { const d = new Date(Date.UTC(2040, 0, 2 + i)).toISOString().slice(0, 10).replaceAll("-", ""); return ["UID:daily@example.test", `RECURRENCE-ID:${d}T090000Z`, `DTSTART:${d}T100000Z`, "SUMMARY:Daily, moved"]; });
  const crowded = await giveStall(...many2, ["UID:daily@example.test", "DTSTART:20400101T090000Z", "RRULE:FREQ=DAILY", "SUMMARY:Daily"]);
  const [{ daily }] = await sql`select count(*)::int as daily from fabrik.calendar_event where uid = 'daily@example.test' and recurrence_id is null and deleted_at is null`;
  check("a series the feed gives after more than 2000 changes to it is copied, and the changes over 2000 are counted as refused", crowded?.ok === true && daily === 1 && crowded.calendar.refused === 2, { crowded, daily });

  body = ICS(true).split("END:VCALENDAR")[0].slice(0, -40); etag = '"v3"';
  calendarUploads = uploads.length;
  const removedBefore = removed.length;
  const cut = await watch("calendar");
  check("a feed cut short copies nothing and removes no day", cut.calendars?.[0]?.ok === false && /cut short/.test(cut.calendars[0].problem)
    && uploads.length === calendarUploads && removed.length === removedBefore, cut);
  const big = (n: number) => withEvents(Array.from({ length: n }, (_, i) => [`UID:big-${i}@example.test`, "DTSTART:20261207T090000Z", "DTEND:20261207T093000Z", "SUMMARY:Big"]));
  body = big(20_001); etag = '"big"';
  calendarUploads = uploads.length;
  const heldBig = await inFeed();
  const tooBig = (await watch("calendar")).calendars?.[0];
  check("a feed of more events than fabrik copies is refused whole: no file is copied and its calendar stays as it was",
    tooBig?.ok === false && /holds more events than fabrik copies, so nothing was copied/.test(tooBig.problem) && uploads.length === calendarUploads && await inFeed() === heldBig, tooBig);
  await sql`update fabrik_private.calendar_feed set last_checked = now() - interval '3 days' where label = 'work'`;
  const fetchBefore = watchModule.seam.fetch;
  const freshAtFetch: boolean[] = [];
  watchModule.seam.fetch = async (...given: unknown[]) => {
    freshAtFetch.push((await sql`select last_checked > now() - interval '1 hour' as fresh from fabrik_private.calendar_feed where label = 'work'`)[0].fresh);
    return await (fetchBefore as (...a: unknown[]) => Promise<Response>)(...given);
  };
  await watch("calendar");
  watchModule.seam.fetch = fetchBefore;
  check("a feed is marked checked before it is fetched and read, so a run that dies part way moves it to the back", freshAtFetch.length === 1 && freshAtFetch[0] === true, freshAtFetch);

  const aborted = await realFeedFetch("https://calendar.example.test/feed.ics", { headers: {}, signal: AbortSignal.abort() }).then(() => "fetched", (e: Error) => e.message);
  check("source-watch's fetch passes its signal to the connection, so an aborted feed reaches nothing", aborted === "The calendar did not answer in time.", aborted);

  const WEBCAL = "webcal://calendar.example.test/private-fedcba9876543210/home.ics";
  const homeKept = await admin({ action: "set_feed", label: "home", address: WEBCAL, scope: "systems" });
  await sql`update fabrik_private.calendar_feed set last_checked = now() - interval '1 day' where label = 'home'`;
  await sql`update fabrik_private.calendar_feed set last_checked = now() where label = 'work'`;
  body = ICS(true); etag = '"v5"';
  const nowWas = watchModule.seam.now;
  watchModule.seam.now = () => { throw new Error(`stopped while reading ${WEBCAL.replace("webcal://", "https://")} and ${WEBCAL}`); };
  const leaked = await watch("calendar");
  watchModule.seam.now = nowWas;
  const home = leaked.calendars?.find((c: { label: string }) => c.label === "home");
  const [homeRow] = await sql`select last_error from fabrik_private.calendar_feed where label = 'home'`;
  check("an error names neither the webcal:// address nor the https:// one it was fetched at", homeKept.status === 200 && home?.ok === false
    && home.problem.includes("[address]") && !/private-fedcba9876543210/.test(JSON.stringify(home) + String(homeRow?.last_error)), { leaked, homeRow });
  check("the feed checked longest ago is taken first", leaked.calendars?.[0]?.label === "home", leaked.calendars?.map((c: { label: string }) => c.label));
  await sql`update fabrik_private.calendar_feed set last_checked = now() - interval '2 days' where label = 'work'`;
  const clockWas = watchModule.seam.clock;
  let tick = 0;
  watchModule.seam.clock = () => (tick++ < 2 ? 0 : watchModule.LIMITS.runMs);
  const timed = await watch("calendar");
  watchModule.seam.clock = clockWas;
  check("a run whose time is up starts no more feeds, and names those it left", timed.calendars?.length === 1 && timed.calendars[0].label === "work"
    && JSON.stringify(timed.later) === JSON.stringify(["home"]), timed);
  const nextRun = await watch("calendar");
  check("the next run takes the feed left first", nextRun.calendars?.[0]?.label === "home", nextRun.calendars?.map((c: { label: string }) => c.label));
  await admin({ action: "remove_feed", label: "home" });

  const feedCalendar = async () => (await as(patAuth, (tx) => tx`select fabrik.fabrik_calendars() as c`))[0].c.calendars.find((c: { imported_from: string }) => c.imported_from === "calendar_work");
  const heldBefore = (await feedCalendar())?.changes;
  const gone = await admin({ action: "remove_feed", label: "work" });
  const [left] = await sql`select count(*)::int as n from vault.secrets where name = 'calendar_feed_work'`;
  check("removing the feed takes its address out of the Vault", gone.body?.address === "removed" && left.n === 0, { gone, left });
  check("the removed feed's calendar stays, and Pat may change it from then on", heldBefore === false && (await feedCalendar())?.changes === true, await feedCalendar());

  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const dueObject = (name: string, minutes: number | string, history = true) => ({ name, key: "id", date: "updated_at", cursor: "c1", rows: 3,
    last_copy: typeof minutes === "number" ? ago(minutes) : minutes, history_done: history });
  const dueSources: [string, string, unknown[], string?, string?][] = [
    ["systems", "notes", [dueObject("pages", 120), dueObject("fresh", 1), dueObject("loading", 120, false), dueObject("odd", "soon"), dueObject("bad", "2026-13-45T00:00:00Z")]],
    ["systems_payroll", "ledger", [dueObject("entries", 60)]],
    ["systems", "billing", [dueObject("invoices", 120)]],
    ["systems", "mail_post", [dueObject("messages", 120)]],
    ["systems", "chats", [dueObject("messages", 120)], "device"],
    ["systems", "diary", [dueObject("events", 120)], "connector", " "],
  ];
  for (const [scope, name, objects, via, account = "pat@example.test"] of dueSources) {
    const fields = { ...source(name, objects) };
    fields.properties = { ...fields.properties, ...(via ? { via } : {}), account } as typeof fields.properties;
    const [{ r }] = await as(ownerAuth, (tx) => tx`select fabrik.fabrik_add_record(${scope}, 'model', ${"Source: " + name}, 'Keep current check', ${tx.json(fields as never)}) as r`);
    if (!r?.record_id) throw new Error(`the source ${name} was not saved: ${JSON.stringify(r)}`);
  }
  await sql`insert into fabrik_private.source_hosted(source, hosted, changed_by) values ('billing', true, ${owner}::uuid)`;
  await sql`insert into fabrik_private.mailbox(name, host, port, username, watch) values ('post', 'localhost', ${fake.port}, ${USER}, false)`;
  const due = async (auth: string) => (await as(auth, (tx) => tx`select fabrik.fabrik_queue_due_pulls() as r`))[0].r;
  const pulls = async () => (await sql`select dedupe_key from fabrik_private.job where kind = 'pull' and lane = 'session' and state = 'waiting' order by dedupe_key`)
    .map((r) => r.dedupe_key).join(",");
  const rory4 = await due(roryAuth);
  check("Rory, who only reads systems, queues no pull", rory4?.due === 0 && rory4?.waiting === 0 && await pulls() === "", { rory4, pulls: await pulls() });
  const firstDue = await due(patAuth);
  check("Pat's call queues a pull for each copy over 15 minutes old with its history in, in both scopes Pat changes, and none for a fresh copy, one still loading, one with no time or a date that is not one, a hosted source, a mailbox, a source a plugin copies on the computer or a source that names no account",
    firstDue?.due === 2 && firstDue?.waiting === 2 && await pulls() === "pull:ledger:entries,pull:notes:pages", { firstDue, pulls: await pulls() });
  const listed = (await as(patAuth, (tx) => tx`select fabrik.fabrik_list_sources() as r`))[0].r?.items ?? [];
  const accountOf = (n: string) => listed.find((i: { source: string }) => i.source === n)?.account;
  check("fabrik_list_sources gives each source's account, and none for one that names only spaces",
    accountOf("ledger") === "pat@example.test" && accountOf("diary") === null, listed);
  const dueAgain = await due(patAuth);
  check("a second call queues no pull twice", dueAgain?.waiting === 2 && await pulls() === "pull:ledger:entries,pull:notes:pages", { dueAgain, pulls: await pulls() });
  const oneDue = await as(patAuth, (tx) => tx`select fabrik.fabrik_queue_due_pulls(1) as r`);
  check("p_limit caps how many objects one call takes", oneDue[0].r?.due === 1, oneDue);
  await sql`update fabrik_private.job set state = 'done', finished_at = clock_timestamp() where dedupe_key = 'pull:notes:pages' and state = 'waiting'`;
  const afterDone = await due(patAuth);
  check("a pull that ended in the last 15 minutes is not queued again, though its last copy is still old",
    afterDone?.waiting === 1 && await pulls() === "pull:ledger:entries", { afterDone, pulls: await pulls() });
  await sql`update fabrik_private.job set finished_at = clock_timestamp() - interval '16 minutes' where dedupe_key = 'pull:notes:pages'`;
  const later = await due(patAuth);
  check("15 minutes after it ended, the object's pull is queued again", later?.waiting === 2 && await pulls() === "pull:ledger:entries,pull:notes:pages",
    { later, pulls: await pulls() });
  const [failing] = await sql`update fabrik_private.job set state = 'failed', attempts = 5, error = 'The connector was signed out', finished_at = clock_timestamp()
    where dedupe_key = 'pull:notes:pages' and state = 'waiting' returning job_id`;
  const dismissedPull = (await as(ownerAuth, (tx) => tx`select fabrik.fabrik_dismiss_jobs(${[failing?.job_id]}::uuid[]) as r`))[0].r;
  const afterDismissed = await due(patAuth);
  check("a pull whose failed job was dismissed in the last 15 minutes is not queued again",
    dismissedPull?.dismissed === 1 && afterDismissed?.waiting === 1 && await pulls() === "pull:ledger:entries",
    { dismissedPull, afterDismissed, pulls: await pulls() });
  const [{ r: invited }] = await as(ownerAuth, (tx) => tx`select fabrik.fabrik_event_save(${tx.json({ summary: "Tasting", dtstart: "2027-03-18T15:00", dtend: "2027-03-18T16:00", tzid: "Europe/London",
    organizer: { email: USER, name: "Harbour" }, attendees: [{ email: "ann@example.com", name: "Ann Lee" }] })}, false) as r`);
  const answerFile = (partstat: string, ago: number) => ({ type: "text", subtype: "calendar", filename: "reply.ics", body: ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Stand-in//EN", "METHOD:REPLY", "BEGIN:VEVENT",
    `UID:${invited.event.uid}`, `DTSTAMP:${new Date(Date.now() - ago).toISOString().replace(/[-:]|\.\d+/g, "")}`, "SEQUENCE:0", `ORGANIZER:mailto:${USER}`, `ATTENDEE;PARTSTAT=${partstat}:mailto:ann@example.com`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n") });
  await sql`update fabrik_private.mailbox set address = ${USER} where name = 'harbour'`;
  const answer = async () => (await sql`select attendees->0->>'partstat' as p from fabrik.calendar_event where uid = ${invited.event.uid}`)[0].p;
  INBOX.messages.push({ ...message(20, "2026-12-01", "Declined: Tasting"), date: today, attachments: [answerFile("DECLINED", 60_000)] });
  INBOX.messages.push({ ...message(21, "2026-12-01", "Declined: Tasting"), date: today, headers: ["Authentication-Results: mx.harbour.test; spf=pass; dkim=pass; dmarc=none header.from=example.com"], attachments: [answerFile("DECLINED", 50_000)] });
  INBOX.messages.push({ ...message(22, "2026-12-01", "Declined: Tasting"), date: today, headers: ["Authentication-Results: mx.harbour.test; spf=pass; dkim=pass; dmarc=pass header.from=elsewhere.test"], attachments: [answerFile("DECLINED", 45_000)] });
  await watch("mail");
  const unproven = await answer();
  INBOX.messages.push({ ...message(23, "2026-12-01", "Accepted: Tasting"), date: today, headers: ["Authentication-Results: mx.harbour.test; spf=pass; dkim=pass; dmarc=pass header.from=example.com"], attachments: [answerFile("ACCEPTED", 40_000)] });
  await watch("mail");
  const provenAnswer = await answer();
  check("a guest's answer is marked only from an email the mail server says passed DMARC: one with no result, with none for DMARC, or with a pass for another domain changes nothing",
    unproven === "NEEDS-ACTION" && provenAnswer === "ACCEPTED", { unproven, provenAnswer });
} finally {
  await fake.close();
  await sql.end();
}
if (failed) { console.log(`FAIL ${failed} keep-current checks failed`); Deno.exit(1); }
console.log("ok - keeping a person's own systems current");
