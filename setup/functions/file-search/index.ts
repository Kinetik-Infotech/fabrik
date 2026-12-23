import postgres from "npm:postgres@3.4.9";

declare const Supabase: { ai: { Session: new (model: string) => { run(input: string, options: object): Promise<unknown> } } };

const PROJECT = Deno.env.get("SUPABASE_URL")!;
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "file-search" } });
const model = new Supabase.ai.Session("gte-small");
const MODEL_WAIT_MS = 1_000;
try {
  model.run("warm", { mean_pool: true, normalize: true })?.catch?.(() => {});
} catch { }

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function levelOf(token: string): string {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).aal === "aal2" ? "aal2" : "aal1"; }
  catch { return "aal1"; }
}

async function signedIn(req: Request): Promise<{ id: string; aal: string } | null> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const res = await fetch(`${PROJECT}/auth/v1/user`, {
    headers: { Authorization: `Bearer ${token}`, apikey: req.headers.get("apikey") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "" },
  });
  const user = res.ok ? await res.json().catch(() => null) : null;
  return typeof user?.id === "string" ? { id: user.id, aal: levelOf(token) } : null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { ok: false, problem: "Call this function with POST." });
  const user = await signedIn(req);
  if (!user) return json(401, { ok: false, problem: "Call this function with the user's own sign-in." });
  let args: { query?: unknown; bucket?: unknown; limit?: unknown; explain?: unknown };
  try { args = await req.json(); } catch { return json(400, { ok: false, problem: "The request must be JSON." }); }
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  if (!query) return json(400, { ok: false, problem: "Give the question as query." });
  const limit = args.limit === undefined ? 10 : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return json(400, { ok: false, problem: "limit must be a whole number from 1 to 50." });
  if (args.bucket !== undefined && typeof args.bucket !== "string") return json(400, { ok: false, problem: "bucket must be a bucket's name." });
  const bucket = typeof args.bucket === "string" ? args.bucket : null;
  if (args.explain !== undefined && typeof args.explain !== "boolean") return json(400, { ok: false, problem: "explain must be true or false." });

  let vector: string | null = null;
  let degraded: string | null = null;
  let timer: number | undefined;
  const late = new Promise<"late">((done) => { timer = setTimeout(() => done("late"), MODEL_WAIT_MS); });
  try {
    const made = await Promise.race([model.run(query, { mean_pool: true, normalize: true }), late]);
    if (made === "late") degraded = `The question's meaning was not searched: the model did not make its vector within ${MODEL_WAIT_MS / 1000} s, so the search ran by its words alone.`;
    else vector = `{${Array.from(made as number[]).join(",")}}`;
  } catch (err) {
    degraded = `The semantic search did not run: ${message(err)}`;
  } finally {
    clearTimeout(timer);
  }

  try {
    const result = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user.id, role: "authenticated", aal: user.aal })}, true)`;
      await tx`set local role authenticated`;
      const [row] = await tx`select file_search.search(${query}, ${vector}::real[], ${bucket}, ${limit}, ${args.explain === true}) as result`;
      return row?.result;
    });
    if (!result || typeof result !== "object") return json(500, { ok: false, problem: "The search returned nothing to read." });
    if (degraded) result.degraded = degraded;
    return json(200, result);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === "42501") return json(401, { ok: false, problem: message(err) });
    if (code === "22023") return json(400, { ok: false, problem: message(err) });
    console.error("file-search failed:", err);
    return json(500, { ok: false, problem: "File search failed. Try again later, or tell the project's administrator." });
  }
});
