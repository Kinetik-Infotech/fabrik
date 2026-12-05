// source-pull: copies one page of a source's object from the system's own API into the source's folder as Parquet,
// for a source whose hosted pulls an administrator switched on. Off for every source until then: the schedule queues no
// hosted pull for a source that is off, and fabrik claims none. Deploy it with verify_jwt off: the jobs secret, or an
// administrator's sign-in, is its check.
//
// The schedule's jobs_dispatch calls it with the secret fabrik_jobs_secret from the Vault while a hosted pull waits. It
// claims one pull in Data mapper's name, reads the source's key from the Vault, as source_key_<source>, and fetches one
// page of the object's api, newest first, from the cursor the last pull left. The api is the one the source record held
// when an administrator switched hosted pulls on, so a later change to the record sends the key nowhere new. A redirect
// is not followed, and no error fabrik keeps holds the key. It hands the page to the intake, _shared/intake.ts, which
// writes it as Parquet, sorted by date, then key, in blocks of 10,000 rows, to
// <scope>/sources/<source>/<object>/<yyyy-mm-dd>/<n>.parquet, records its text for search and notes its new items, as
// history until the object's history is done. It finishes the job with the rows, the paths and the next cursor, which
// fabrik keeps for the next pull, and done, true for a page with no next one, which marks the object's history done. A page that fails leaves the job to be tried again; the fifth failure
// marks it failed.
//
// Called with { "kind": "index_copy" }, it claims index_copy jobs, each naming a copy made before the intake, and
// records each copy's rows for search as history, reading the file 500 rows at a time, for a minute at most.
//
// An object's api, in the source record's properties: { "url": "https://...", "items": "data.items", "next":
// "meta.next_cursor", "cursor_param": "cursor", "auth": "bearer" | "header:<name>" | "query:<name>" }. items and next
// are paths into the page's JSON; items left out means the page is the list.
//
// An administrator calls it with their own sign-in to keep or remove a source's key, typed on the sources card:
//   { "action": "set_key", "source": "<source>", "key": "..." } or { "action": "remove_key", "source": "<source>" }.
// No reply or error holds the key.
import postgres from "npm:postgres@3.4.9";
import { columnsOf, dayOf, ROW_GROUP_SIZE, toParquet } from "../_shared/parquet.ts";
import { indexCopy, intake, type IndexCopyJob } from "../_shared/intake.ts";

const PROJECT = Deno.env.get("SUPABASE_URL")!;
const STORAGE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
/** An object's name, as the folder it is copied into: no folder may be climbed out of through it. */
export const OBJECT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const NOT_SENT = new Set(["host", "cookie", "content-length", "content-type", "transfer-encoding", "connection", "proxy-authorization"]);

/** Whether an object's api is one source-pull calls, as fabrik_private.api_holds checks it when hosted pulls go on. */
export function apiHolds(api: any): boolean {
  if (!api || typeof api !== "object") return false;
  const auth = String(api.auth ?? "bearer");
  return /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?(\/[^\s#]*)?$/.test(String(api.url ?? ""))
    && /^(bearer|header:[A-Za-z][A-Za-z0-9-]{0,63}|query:[A-Za-z_][A-Za-z0-9_.-]{0,63})$/.test(auth)
    && !(auth.startsWith("header:") && NOT_SENT.has(auth.slice(7).toLowerCase()))
    && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(String(api.cursor_param ?? "cursor"));
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
class Refusal extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) { super(String(body.problem)); }
}
const refuse = (status: number, problem: string) => new Refusal(status, { ok: false, problem });

// The Parquet write, shared with source-watch, as this function has always given it.
export { columnsOf, dayOf, ROW_GROUP_SIZE, toParquet };

/** What the function reaches outside itself, replaced in tests. */
export const seam = {
  connect: () => postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "source-pull" } }),
  user: async (token: string, apikey: string): Promise<string | null> => {
    const res = await fetch(`${PROJECT}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey } });
    const user = res.ok ? await res.json().catch(() => null) : null;
    return typeof user?.id === "string" ? user.id : null;
  },
  fetch: (url: string, init?: RequestInit) => fetch(url, init),
  upload: async (bucket: string, path: string, bytes: ArrayBuffer | Uint8Array, replace = false, type = "application/vnd.apache.parquet") => {
    const url = `${PROJECT}/storage/v1/object/${encodeURIComponent(bucket)}/${path.split("/").map(encodeURIComponent).join("/")}`;
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${STORAGE_KEY}`, "Content-Type": type, "x-upsert": String(replace) }, body: bytes as BodyInit });
    if (!res.ok) throw new Error(`Storage answered ${res.status} for ${path}: ${(await res.text()).slice(0, 200)}`);
  },
  download: async (bucket: string, path: string): Promise<Uint8Array> => {
    const url = `${PROJECT}/storage/v1/object/${encodeURIComponent(bucket)}/${path.split("/").map(encodeURIComponent).join("/")}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${STORAGE_KEY}` } });
    if (!res.ok) throw new Error(`Storage answered ${res.status} for ${path}`);
    return new Uint8Array(await res.arrayBuffer());
  },
  list: async (sql: postgres.Sql, bucket: string, prefix: string): Promise<string[]> =>
    (await sql`select name from storage.objects where bucket_id = ${bucket} and name like ${prefix.replace(/[\\%_]/g, "\\$&") + "%"}`).map((r) => r.name),
};

/** The value at a dotted path in a JSON value, such as data.items. */
export const at = (value: unknown, path?: string | null) =>
  !path ? value : path.split(".").reduce<any>((v, k) => (v == null ? undefined : v[k]), value);

Deno.serve(async (req) => {
  const db = seam.connect();
  try { return await serve(req, db); } finally { await db.end(); }
});

export async function serve(req: Request, sql: postgres.Sql): Promise<Response> {
  if (req.method !== "POST") return json(405, { ok: false, problem: "Call this function with POST." });
  try {
    const given = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const args = await req.json().catch(() => ({})) as Record<string, unknown>;
    const [secret] = given ? await sql`select decrypted_secret as s from vault.decrypted_secrets where name = 'fabrik_jobs_secret'` : [];
    if (secret?.s && secret.s === given) return json(200, args.kind === "index_copy" ? await indexCopies(sql) : await pull(sql));
    const user = given ? await seam.user(given, req.headers.get("apikey") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "") : null;
    if (!user) return json(401, { ok: false, problem: "Call this function with an administrator's sign-in." });
    const [admin] = await sql`select 1 from fabrik.actor a join fabrik.actor h on h.actor_id = a.accountable_human_id
      where a.auth_user_id = ${user}::uuid and a.enabled and a.authority_class = 'administrator' and h.enabled and h.actor_kind = 'human'`;
    if (!admin) throw refuse(403, "Only an administrator keeps or removes a source's key.");
    const source = String(args.source ?? "").trim().toLowerCase();
    if (!NAME.test(source)) throw refuse(400, "Name the source, as fabrik_list_sources gives it.");
    const [known] = await sql`select fabrik_private.source_of(${source}) as s`;
    if (!known?.s) throw refuse(404, `fabrik has no source called ${source}.`);
    const name = `source_key_${source}`;
    if (args.action === "set_key") {
      const key = typeof args.key === "string" ? args.key.trim() : "";
      if (key.length < 8 || key.length > 4000 || /\s/.test(key)) throw refuse(400, "Give the system's key, as one piece of text with no spaces. Nothing was kept.");
      await sql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${name}, 19483))`;
        const [row] = await tx`select id from vault.decrypted_secrets where name = ${name}`;
        if (row) await tx`select vault.update_secret(${row.id}::uuid, ${key})`;
        else await tx`select vault.create_secret(${key}, ${name}, ${`The key source-pull uses for the source ${source}, kept from the sources card`})`;
      });
      return json(200, { ok: true, source, key: "set" });
    }
    if (args.action === "remove_key") {
      const gone = await sql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended(${name}, 19483))`;
        return (await tx`delete from vault.secrets where name = ${name} returning id`).length;
      });
      return json(200, { ok: true, source, key: gone ? "removed" : "missing" });
    }
    throw refuse(400, "action is set_key or remove_key.");
  } catch (err) {
    if (err instanceof Refusal) return json(err.status, err.body);
    console.error("source-pull failed:", message(err));
    return json(500, { ok: false, problem: `The run failed: ${message(err)}` });
  }
}

/** How long one call takes index_copy jobs for, at most. */
const INDEX_COPY_MS = 60_000;

/** Claims index_copy jobs one at a time, for INDEX_COPY_MS at most, and records each old copy's rows for search with
 * the intake's indexCopy, which notes them as history. */
async function indexCopies(sql: postgres.Sql) {
  const started = Date.now();
  let indexed = 0, failed = 0;
  while (Date.now() - started < INDEX_COPY_MS) {
    const [{ claimed }] = await sql`select fabrik_private.claim_hosted_job('index_copy') as claimed`;
    const job = claimed?.job;
    if (!job) break;
    try {
      const result = await indexCopy(sql, job.payload as IndexCopyJob, seam.download);
      await sql`select fabrik_private.finish_hosted_job(${job.job_id}::uuid, ${sql.json(result as never)}, null)`;
      indexed++;
    } catch (err) {
      await sql`select fabrik_private.finish_hosted_job(${job.job_id}::uuid, '{}'::jsonb, ${message(err)})`;
      failed++;
    }
  }
  return { ok: true, indexed, failed };
}

/** Claims one hosted pull and copies one page. */
async function pull(sql: postgres.Sql) {
  const [{ claimed }] = await sql`select fabrik_private.claim_hosted_job('pull') as claimed`;
  const job = claimed?.job;
  if (!job) return { ok: true, pulled: 0 };
  // Every error fabrik keeps, and every reply, has the key taken out of it.
  let secret = "";
  const clean = (text: string) => (secret ? text.split(secret).join("[key]").split(encodeURIComponent(secret)).join("[key]") : text);
  const finish = async (result: unknown, error: string | null) =>
    await sql`select fabrik_private.finish_hosted_job(${job.job_id}::uuid, ${sql.json(result as any)}, ${error === null ? null : clean(error)})`;
  try {
    const sourceName = String(job.payload?.source ?? ""), objectName = String(job.payload?.object ?? "");
    if (!NAME.test(sourceName) || !OBJECT_NAME.test(objectName)) throw new Error("The job names no source and object source-pull copies into a folder.");
    const [{ s }] = await sql`select fabrik_private.hosted_source(${sourceName}, ${objectName}) as s`;
    if (!s) throw new Error(`An administrator hasn't switched on hosted pulls of ${objectName} from ${sourceName}.`);
    const api = s.api;
    if (!apiHolds(api)) throw new Error(`The api of ${objectName} from ${sourceName} isn't one source-pull calls.`);
    const [key] = await sql`select decrypted_secret as k from vault.decrypted_secrets where name = ${`source_key_${sourceName}`}`;
    if (!key?.k) throw new Error(`The source ${sourceName} has no key in the Vault. An administrator types it on the sources card.`);
    secret = String(key.k);
    const url = new URL(api.url);
    const headers: Record<string, string> = { Accept: "application/json" };
    const auth = String(api.auth ?? "bearer");
    if (auth === "bearer") headers.Authorization = `Bearer ${secret}`;
    else if (auth.startsWith("header:")) headers[auth.slice(7)] = secret;
    else if (auth.startsWith("query:")) url.searchParams.set(auth.slice(6), secret);
    if (claimed.cursor != null && api.cursor_param) url.searchParams.set(api.cursor_param, String(claimed.cursor));
    let res: Response;
    try {
      res = await seam.fetch(url.toString(), { headers, redirect: "manual" });
    } catch {
      throw new Error(`${s.system} couldn't be reached at ${url.host}.`);
    }
    if (res.status >= 300 && res.status < 400) throw new Error(`${s.system} answered ${res.status}, a redirect, which source-pull doesn't follow.`);
    if (!res.ok) throw new Error(`${s.system} answered ${res.status}.`);
    const page = await res.json();
    const items = at(page, api.items);
    if (!Array.isArray(items)) throw new Error(`The page has no list at ${api.items ?? "its top"}.`);
    const rows = items.filter((r) => r && typeof r === "object" && !Array.isArray(r)) as Record<string, unknown>[];
    const folder = `sources/${sourceName}/${objectName}/`;
    // Rows only fill in the past until the object's history is done: in its source record, or by a hosted pull's page
    // with no next one, which finish_hosted_job marks. That page's own rows are history too.
    const got = await intake(sql, s.scope, sourceName, objectName, rows, {
      history: s.history_done !== true, fetched: true, system: s.system, key: s.key ?? undefined, date: s.date ?? null, upload: seam.upload,
      path: async (day) => {
        const taken = (await seam.list(sql, s.scope, `${folder}${day}/`)).map((p) => Number(/\/(\d+)\.parquet$/.exec(p)?.[1] ?? 0));
        return `${folder}${day}/${Math.max(0, ...taken) + 1}.parquet`;
      },
    });
    const next = at(page, api.next) ?? null;
    await finish({ rows: rows.length, paths: got.paths, indexed: got.indexed, noted: got.noted, cursor: next ?? claimed.cursor ?? null, done: next == null }, null);
    return { ok: true, pulled: 1, rows: rows.length, indexed: got.indexed, noted: got.noted, history: got.history };
  } catch (err) {
    await finish({}, message(err));
    return { ok: false, problem: clean(message(err)) };
  }
}
