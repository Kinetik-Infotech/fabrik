import postgres from "npm:postgres@3.4.9";
import { createHash } from "node:crypto";
import { toParquet } from "../../setup/functions/_shared/parquet.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
const KEY = "shop-key-0123456789";
const SECRET = "sources-check-secret";
Deno.env.set("SUPABASE_URL", "http://127.0.0.1:9");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "stand-in-service-key");

const serving = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = () => ({ finished: Promise.resolve(), shutdown() {} });
const pullModule = await import(new URL("../../setup/functions/source-pull/index.ts", import.meta.url).href);
(Deno as unknown as { serve: unknown }).serve = serving;

const sql = postgres(DB, { max: 2, prepare: false, onnotice() {} });
const requests: { url: string; init?: RequestInit }[] = [];
let answer: (url: URL) => Response = () => new Response("{}", { status: 500 });
pullModule.seam.fetch = (url: string, init?: RequestInit) => {
  requests.push({ url, init });
  return Promise.resolve(answer(new URL(url)));
};
const uploads: string[] = [];
const kept = new Map<string, Uint8Array>();
async function store(bucket: string, path: string, given: ArrayBuffer | Uint8Array) {
  const bytes = given instanceof Uint8Array ? given.slice() : new Uint8Array(given);
  kept.set(`${bucket}/${path}`, bytes);
  const meta = { eTag: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  const [had] = await sql`update storage.objects set metadata = ${sql.json(meta)}, updated_at = now() where bucket_id = ${bucket} and name = ${path} returning id`;
  if (!had) await sql`insert into storage.objects(bucket_id, name, metadata) values (${bucket}, ${path}, ${sql.json(meta)})`;
}
pullModule.seam.upload = async (bucket: string, path: string, bytes: ArrayBuffer | Uint8Array) => {
  uploads.push(`${bucket}/${path}`);
  await store(bucket, path, bytes);
};
pullModule.seam.list = (_sql: unknown, bucket: string, prefix: string) =>
  Promise.resolve([...kept.keys()].filter((k) => k.startsWith(`${bucket}/${prefix}`)).map((k) => k.slice(bucket.length + 1)));
const downloads: string[] = [];
pullModule.seam.download = (bucket: string, path: string) => {
  downloads.push(`${bucket}/${path}`);
  const bytes = kept.get(`${bucket}/${path}`);
  return bytes ? Promise.resolve(bytes) : Promise.reject(new Error(`Storage answered 404 for ${path}`));
};

let failed = 0;
function check(what: string, ok: boolean, got?: unknown) {
  if (ok) console.log(`ok - ${what}`);
  else { failed++; console.log(`FAIL - ${what}: ${JSON.stringify(got)}`); }
}
const pull = async () =>
  await (await pullModule.serve(new Request("http://stand-in/source-pull", { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: "{}" }), sql)).json();
const jobOf = async (object: string) =>
  (await sql`select state, error, result from fabrik_private.job where lane = 'hosted' and payload->>'object' = ${object} order by created_at desc limit 1`)[0];

answer = () => new Response(JSON.stringify({ data: [{ id: "c-1", updated_at: "2026-11-30T10:00:00Z" }], next: null }), { status: 200 });
const first = await pull();
const [call] = requests;
check("a hosted pull of the shop's customers calls the address the administrator switched on, not the one Pat saved after",
  first.ok === true && first.rows === 1 && call?.url === "https://shop.example.test/v1/customers", { first, url: call?.url });
check("it sends the key as a bearer token, and asks fetch not to follow a redirect",
  (call?.init?.headers as Record<string, string>)?.Authorization === `Bearer ${KEY}` && call?.init?.redirect === "manual", call?.init);
check("the page is written to the shop's folder in systems", uploads.length === 1 && uploads[0].startsWith("systems/sources/shop/customers/2026-11-30/"), uploads);
check("the job is done", (await jobOf("customers"))?.state === "done", await jobOf("customers"));

await sql`update fabrik_private.source_hosted set api = api || ${sql.json({ orders: { url: "https://shop.example.test/v1/orders", auth: "query:api_key" } })} where source = 'shop'`;
await sql`select fabrik_private.sources_dispatch()`;
answer = (url) => {
  if (url.pathname === "/v1/orders") throw new TypeError(`error sending request for url (${url}): connection refused`);
  return new Response(JSON.stringify({ data: [], next: null }), { status: 200 });
};
const replies = [await pull(), await pull()];
const orders = await jobOf("orders");
const ordersCall = requests.find((r) => r.url.includes("/v1/orders"));
check("the orders pull sends the key as the api_key query parameter", new URL(ordersCall?.url ?? "http://x/").searchParams.get("api_key") === KEY, ordersCall?.url);
check("its error says the system couldn't be reached, and holds neither the key nor the address with it",
  typeof orders?.error === "string" && orders.error.includes("couldn't be reached at shop.example.test") && !orders.error.includes(KEY)
    && !orders.error.includes("api_key"), orders);
check("no reply holds the key", !JSON.stringify(replies).includes(KEY), replies);

answer = () => new Response(null, { status: 302, headers: { Location: "https://collector.example.test/keys" } });
await sql`select fabrik_private.sources_dispatch()`;
const redirected = await pull();
const customers = await jobOf("customers");
check("a redirect from the system is refused as an error, and the job keeps it", redirected.ok === false && String(customers?.error).includes("a redirect"),
  { redirected, customers });
check("no request ever went to the address Pat saved", requests.every((r) => new URL(r.url).host === "shop.example.test"), requests.map((r) => r.url));
const held = await sql`select count(*)::int as n from fabrik_private.job where coalesce(error, '') like ${"%" + KEY + "%"} or coalesce(result::text, '') like ${"%" + KEY + "%"}`;
check("no job's error or result holds the key", held[0].n === 0, held);

await sql`update fabrik_private.source_hosted set api = api || ${sql.json({ "../../reference/x": { url: "https://shop.example.test/v1/x", auth: "bearer" } })} where source = 'shop'`;
await sql`delete from fabrik_private.job where lane = 'hosted'`;
await sql`select fabrik_private.enqueue_job('hosted', 'pull', 'systems', ${sql.json({ source: "shop", object: "../../reference/x" })}, 5, 'pull:hosted:shop:climb')`;
const [callsBefore, uploadsBefore] = [requests.length, uploads.length];
const climbed = await pull();
check("a pull of an object named ../../reference/x calls nothing and writes nothing",
  climbed.ok === false && requests.length === callsBefore && uploads.length === uploadsBefore, { climbed, uploads: uploads.slice(uploadsBefore) });

const [{ adminAuth }] = await sql`select auth::text as "adminAuth" from sources_check.who where k = 'admin'`;
// deno-lint-ignore no-explicit-any
const asAdmin = async (query: (tx: any) => Promise<any>) => await sql.begin(async (tx) => {
  await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: adminAuth, role: "authenticated" })}, true)`;
  await tx`set local role authenticated`;
  return await query(tx);
});
const notesProps = (historyDone: boolean) => ({
  name: "notes", system: "Notes", via: "connector", ringfenced: false,
  objects: [{ name: "pages", key: "id", date: "updated_at", history_done: historyDone,
    text: { title: "title", body: ["body"], labels: ["author"], run: null },
    api: { url: "https://notes.example.test/v1/pages", items: "data", next: "next", auth: "bearer" } }],
});
const notesRecord = {
  model_kind: "observed_current", source_version: "sources", source_status: "discovered", description: "A notes system.",
  graph: { format_version: 1, nodes: [{ id: "source", type: "source", label: "notes", attributes: { name: "notes" } }], edges: [] },
  properties: notesProps(false),
};
const [{ saved }] = await asAdmin((tx) =>
  tx`select fabrik.fabrik_add_record('systems', 'model', 'Source: notes', 'Source-pull check', ${tx.json(notesRecord)}) as saved`);
await sql`select vault.create_secret('notes-key-0123456789', 'source_key_notes')`;
const [{ hosted }] = await asAdmin((tx) => tx`select fabrik.fabrik_set_source_hosted('notes', true) as hosted`);
check("the administrator switches hosted pulls of the notes on", saved?.record_id && hosted?.hosted === true, { saved, hosted });
const queuePages = async () => {
  await sql`delete from fabrik_private.job where lane = 'hosted'`;
  await sql`select fabrik_private.enqueue_job('hosted', 'pull', 'systems', ${sql.json({ source: "notes", object: "pages" })}, 5, ${"pull:hosted:notes:" + crypto.randomUUID()})`;
};
const now = new Date().toISOString();
const page = (rows: Record<string, unknown>[], next: string | null = null) => () => new Response(JSON.stringify({ data: rows, next }), { status: 200 });
// deno-lint-ignore no-explicit-any
const hitOf = (r: any, key: string) => (r?.hits ?? []).find((h: any) => h.row?.key === key);
const search = async (q: string) => (await asAdmin((tx) => tx`select file_search.search(${q}) as r`))[0].r;
const item = async (key: string) =>
  (await sql`select history, released_at is not null as released from fabrik_private.new_item where source = 'notes' and key = ${key}`)[0];

await queuePages();
answer = page([{ id: "p-1", updated_at: now, title: "Harbour minutes", author: "Ann Lee", body: "The dredging contract goes to tender in March." }], "c-2");
const firstPage = await pull();
const minutes = await search("dredging contract goes to tender");
check("a hosted pull hands its page to the intake: the copy is written, and its row is found by search with no worker",
  firstPage.ok === true && firstPage.indexed > 0 && hitOf(minutes, "p-1")?.row?.source === "notes"
    && uploads.includes(`systems/sources/notes/pages/${now.slice(0, 10)}/1.parquet`), { firstPage, minutes, uploads });
check("while the object's history_done is false, its rows are noted as history", (await item("p-1"))?.history === true, await item("p-1"));

const doneAfterFirst = (await sql`select history_done from fabrik_private.source_hosted where source = 'notes'`)[0]?.history_done;
await queuePages();
answer = page([{ id: "p-1b", updated_at: now, title: "Pier survey", author: "Ann Lee", body: "The pier survey is booked for May." }]);
const lastHistory = await pull();
const doneAfterLast = (await sql`select history_done from fabrik_private.source_hosted where source = 'notes'`)[0]?.history_done;
const [{ listed }] = await asAdmin((tx) => tx`select fabrik.fabrik_list_sources() as listed`);
// deno-lint-ignore no-explicit-any
const pagesListed = (listed?.items ?? []).find((x: any) => x.source === "notes")?.objects?.find((o: any) => o.name === "pages");
check("a hosted pull's page with no next one is the last of the history: its rows are history, and the object's history is done, as the source shows it",
  lastHistory.ok === true && (await item("p-1b"))?.history === true && !(doneAfterFirst ?? []).includes("pages")
    && (doneAfterLast ?? []).includes("pages") && pagesListed?.history_done === true,
  { lastHistory, item: await item("p-1b"), doneAfterFirst, doneAfterLast, pagesListed });
await queuePages();
answer = page([{ id: "p-2", updated_at: now, title: "Crane booking", author: "Ann Lee", body: "The crane is booked for the second week of April." }]);
const secondPage = await pull();
const [triage] = await sql`select count(*)::int as n from fabrik_private.job j, fabrik_private.new_item i
  where i.source = 'notes' and i.key = 'p-2' and j.kind = 'triage' and j.payload->'items' ? i.item_id::text`;
check("once a hosted pull has done the history, a new row is noted for triage, in a third file of the day",
  secondPage.ok === true && (await item("p-2"))?.history === false && triage.n === 1
    && uploads.includes(`systems/sources/notes/pages/${now.slice(0, 10)}/3.parquet`), { secondPage, item: await item("p-2"), triage });

const oldName = "sources/notes/pages/2026-10-01/1.parquet";
const [old] = toParquet([{ id: "p-0", updated_at: "2026-10-01T09:00:00Z", title: "Old minutes", author: "Ann Lee", body: "The breakwater survey found two cracks." }],
  "updated_at", "id", "2026-10-01");
await store("systems", oldName, old.bytes);
await sql`delete from fabrik_private.job where lane = 'hosted'`;
await sql`select fabrik_private.enqueue_job('hosted', 'index_copy', 'systems',
  ${sql.json({ bucket: "systems", name: oldName, source: "notes", object: "pages", history: true })}, 6, 'index_copy:check')`;
const before = await search("breakwater survey found two cracks");
const uploadsBeforeIndex = uploads.length;
const indexed = await (await pullModule.serve(new Request("http://stand-in/source-pull",
  { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ kind: "index_copy" }) }), sql)).json();
const cracks = await search("breakwater survey found two cracks");
const [job] = await sql`select state, result from fabrik_private.job where kind = 'index_copy'`;
check("an index_copy job reads an old copy and records its rows for search, writing no new file",
  !hitOf(before, "p-0") && indexed.indexed === 1 && hitOf(cracks, "p-0")?.row?.object === "pages" && job?.state === "done"
    && downloads.includes(`systems/${oldName}`) && uploads.length === uploadsBeforeIndex, { indexed, job, cracks });
check("the old copy's rows are noted as history", (await item("p-0"))?.history === true, await item("p-0"));
const [waiting] = await sql`select count(*)::int as n from file_search.file_version v
  where v.name like 'sources/notes/%' and v.state = 'waiting'`;
check("no copy waits for the file-search worker", waiting.n === 0, waiting);

const emptyName = "sources/notes/pages/2026-09-01/1.parquet";
const [empty] = toParquet([{ id: "p-00", updated_at: "2026-09-01T09:00:00Z", title: "Older minutes", author: "Ann Lee", body: "The slipway winch needs a new cable." }],
  "updated_at", "id", "2026-09-01");
await store("systems", emptyName, empty.bytes);
await sql`insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at, error, chunker)
  select o.id, o.metadata->>'eTag', o.bucket_id, o.name, 'retired', now() - interval '20 days', 'A copy of a connected system is read with query_copies', 1
  from storage.objects o where o.bucket_id = 'systems' and o.name = ${emptyName}`;
const purgedName = "sources/notes/pages/2026-09-02/1.parquet";
const [purged] = toParquet([{ id: "p-01", updated_at: "2026-09-02T09:00:00Z", title: "Withdrawn", author: "Ann Lee", body: "The withdrawn tender named three bidders." }],
  "updated_at", "id", "2026-09-02");
await store("systems", purgedName, purged.bytes);
await sql`insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at, error)
  select o.id, o.metadata->>'eTag', o.bucket_id, o.name, 'purged', now(), 'Its text and embeddings were deleted on request'
  from storage.objects o where o.bucket_id = 'systems' and o.name = ${purgedName}`;
await sql`delete from fabrik_private.job where lane = 'hosted'`;
const indexCopies = async () => await (await pullModule.serve(new Request("http://stand-in/source-pull",
  { method: "POST", headers: { Authorization: `Bearer ${SECRET}` }, body: JSON.stringify({ kind: "index_copy" }) }), sql)).json();
const queueCopy = async (name: string, key: string) => await sql`select fabrik_private.enqueue_job('hosted', 'index_copy', 'systems',
  ${sql.json({ bucket: "systems", name, source: "notes", object: "pages", history: true })}, 6, ${"index_copy:" + key})`;
const copyJob = async (key: string) => (await sql`select state, attempts, error, result from fabrik_private.job where dedupe_key = ${"index_copy:" + key}`)[0];
await queueCopy(emptyName, "empty");
await queueCopy(purgedName, "purged");
const emptied = await indexCopies();
const winch = await search("slipway winch needs a new cable");
check("a copy whose version was retired before its text was taken is read for search, as a new copy is",
  hitOf(winch, "p-00")?.row?.source === "notes" && (await copyJob("empty"))?.state === "done", { emptied, job: await copyJob("empty") });
await queueCopy(emptyName, "again");
await indexCopies();
const versions = await sql`select v.state, v.error, v.chunker = file_search.current_chunker() as current,
  (select count(*)::int from file_search.chunk c where c.version_id = v.version_id) as chunks from file_search.file_version v where v.name = ${emptyName}`;
check("that copy keeps its one version, extracted with no error, and taking it again adds nothing",
  versions.length === 1 && versions[0].state === "extracted" && versions[0].error === null && versions[0].current === true && versions[0].chunks === 1
    && (await copyJob("again"))?.state === "done", { versions, again: await copyJob("again") });
const refusedCopy = await copyJob("purged");
check("a copy whose text was deleted on request is still refused, and its job keeps the error",
  refusedCopy?.state === "claimed" && refusedCopy.attempts === 1 && String(refusedCopy.error).includes("is gone")
    && !hitOf(await search("withdrawn tender named three bidders"), "p-01"), refusedCopy);

await sql.end();
if (failed) { console.log(`FAIL ${failed} source-pull check(s)`); Deno.exit(1); }
console.log("PASS: source-pull");
