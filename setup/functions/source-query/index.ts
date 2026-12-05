// source-query: answers a question from one object of a source's copies, the Parquet files fabrik keeps in the
// source's scope, for claude.ai and the phone, where no computer runs DuckDB. Called by the connector's query_copies
// tool with the person's own sign-in; deploy it with verify_jwt on. It asks fabrik_query_scope, as the person, whether
// they may read the source's scope, and opens no file when fabrik refuses. It then lists the object's files as the
// person, so Storage's own rules apply too, and reads each one with hyparquet through the person's sign-in, in byte
// ranges: a day folder outside a filter on the object's date, or a block whose lowest and highest values can't match,
// is skipped unread, and only the columns the query names are fetched. It gives at most 1,000 rows.
//
// A query that would read more than query.ts's LIMITS answers too_large, and the agent queues it as a query job.
//
// Request: the query, as fabrik.mjs query takes it: { "source", "object", "columns"?, "filters"?, "group"?, "totals"?, "versions"?,
// "order"?, "limit"? }.
// Response: { ok: true, system, source, object, last_copy, rows, row_count, truncated?, read, note }
//       or: { ok: false, problem, refused?, too_large? }.
import postgres from "npm:postgres@3.4.9";
import { answerQuery, checkQuery, type Copy, TooLarge } from "./query.ts";

const PROJECT = Deno.env.get("SUPABASE_URL")!;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const DAY = /\/(\d{4}-\d{2}-\d{2})\/[^/]+$/;

function levelOf(token: string): string {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).aal === "aal2" ? "aal2" : "aal1"; }
  catch { return "aal1"; }
}

/** What the function reaches outside itself, replaced in tests. */
export const seam = {
  connect: () => postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "source-query" } }),
  user: async (token: string, apikey: string): Promise<string | null> => {
    const res = await fetch(`${PROJECT}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey } });
    const user = res.ok ? await res.json().catch(() => null) : null;
    return typeof user?.id === "string" ? user.id : null;
  },
  /** Bytes start to end (exclusive) of a file in Storage, read with the person's sign-in. */
  range: async (token: string, apikey: string, bucket: string, path: string, start: number, end: number): Promise<ArrayBuffer> => {
    const url = `${PROJECT}/storage/v1/object/authenticated/${encodeURIComponent(bucket)}/${path.split("/").map(encodeURIComponent).join("/")}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, apikey, Range: `bytes=${start}-${end - 1}` } });
    if (!res.ok) throw new Error(`Storage answered ${res.status} for ${path}.`);
    return await res.arrayBuffer();
  },
};

Deno.serve((req) => serve(req));

export async function serve(req: Request): Promise<Response> {
  if (req.method !== "POST") return json(405, { ok: false, problem: "Call this function with POST." });
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const apikey = req.headers.get("apikey") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const user = token ? await seam.user(token, apikey) : null;
  if (!user) return json(401, { ok: false, problem: "Call this function with your own sign-in." });
  let q;
  try { q = checkQuery(await req.json().catch(() => null)); } catch (err) { return json(400, { ok: false, problem: message(err) }); }
  const db = seam.connect();
  try {
    // As the person: fabrik decides whether they may read the source's scope, and Storage's rules which files they see.
    const found = await db.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: "authenticated", aal: levelOf(token) })}, true)`;
      await tx`set local role authenticated`;
      const [{ scope }] = await tx`select fabrik.fabrik_query_scope(${q.source}) as scope`;
      if (!scope || scope.refused) return { scope };
      const folder = `${String(scope.folder ?? `sources/${q.source}/`).replace(/\/*$/, "/")}${q.object}/`;
      const files = await tx`select name, (metadata->>'size')::bigint as size, coalesce(updated_at, created_at) as taken from storage.objects
        where bucket_id = ${scope.bucket} and name like ${folder.replace(/[\\%_]/g, "\\$&") + "%"} and name like '%.parquet'`;
      return { scope, files };
    });
    const scope = found.scope;
    if (!scope || scope.refused) return json(403, { ok: false, refused: true, problem: scope?.problem ?? "fabrik gave nothing for that source." });
    const own = (scope.objects ?? []).find((o: any) => o?.name === q.object) ?? {};
    const lastCopy = own.last_copy ?? scope.last_copy ?? null;
    const said = { system: scope.system ?? q.source, source: q.source, object: q.object, last_copy: lastCopy };
    const copies: Copy[] = (found.files ?? []).map((f: any) => ({
      path: f.name, day: DAY.exec(f.name)?.[1] ?? null, byteLength: Number(f.size), taken: f.taken ? new Date(f.taken).toISOString() : null,
      slice: (start: number, end?: number) => seam.range(token, apikey, scope.bucket, f.name, start, end ?? Number(f.size)),
    }));
    if (!copies.length) return json(200, { ok: true, ...said, rows: [], row_count: 0, note: `${said.system} has no copy of ${q.object} yet.` });
    // A calendar feed keys each row as key, its event and, for an occurrence of a repeating one, its RECURRENCE-ID too.
    const got = await answerQuery(q, copies, own.date ?? null, scope.via === "feed" ? "key" : own.key ?? null);
    return json(200, { ok: true, ...said, ...got,
      note: `From ${said.system}, ${q.object}, ${lastCopy ? `as last copied on ${String(lastCopy).slice(0, 10)}` : "with no date of its last copy"}.` });
  } catch (err) {
    if (err instanceof TooLarge) return json(200, { ok: false, too_large: true, problem: `${err.message} Queue it as a query job.` });
    if (/is not a field|can't order/.test(message(err))) return json(400, { ok: false, problem: message(err) });
    console.error("source-query failed:", message(err));
    return json(500, { ok: false, problem: `The query failed: ${message(err)}` });
  } finally {
    await db.end();
  }
}
