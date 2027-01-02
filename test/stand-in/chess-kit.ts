import postgres from "npm:postgres@3.4.9";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "npm:jose@6.2.17";
import { answerEngine } from "../../setup/functions/_shared/engine-serve.ts";
import { FILES as ENGINE_FILES } from "../../setup/functions/chess-engine/files.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
export const sql = postgres(DB, { max: 4, prepare: false, onnotice() {} });
export const kit = { pass: "", skipped: 0, failed: 0 };
export function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen).slice(0, 2500)}`}`);
  if (!ok) kit.failed++;
}

const { publicKey, privateKey } = await generateKeyPair("ES256");
const jwk = { ...(await exportJWK(publicKey)), kid: "stand-in", alg: "ES256", use: "sig" };
const tokenOf = (user: string) => new SignJWT({ role: "authenticated", aal: "aal1" })
  .setProtectedHeader({ alg: "ES256", kid: "stand-in" }).setSubject(user).setIssuedAt().setExpirationTime("10m").sign(privateKey);
const SERVICE_KEY = "stand-in-service-key";
export const api = Deno.serve({ port: 0, onListen() {} }, async (req) => {
  if (new URL(req.url).pathname.startsWith("/functions/v1/chess-engine/")) return answerEngine(req, ENGINE_FILES, SERVICE_KEY);
  let claims: { sub?: string; aal?: string };
  try { claims = (await jwtVerify((req.headers.get("Authorization") ?? "").replace(/^Bearer /, ""), publicKey)).payload; }
  catch { return Response.json({ code: "PGRST301", message: "JWT could not be verified" }, { status: 401 }); }
  const path = new URL(req.url).pathname, fn = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path)?.[1];
  if (path === "/auth/v1/user") return Response.json({ id: claims.sub });
  if (!fn) return Response.json({ message: "Not found" }, { status: 404 });
  const body: Record<string, unknown> = await req.json().catch(() => ({})), keys = Object.keys(body);
  const procs = await sql`select p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'fabrik' and p.proname = ${fn}`;
  const proc = procs.filter((p) => keys.every((k) => (p.names ?? []).includes(k)))[0];
  if (!proc) return Response.json({ code: "PGRST202", message: `No fabrik.${fn} takes these arguments` }, { status: 404 });
  const cast = (k: string, i: number) => {
    const type = proc.types[proc.names.indexOf(k)] as string, value = `$${i + 1}::text::jsonb`;
    return /^jsonb?$/.test(type) ? `${value}::${type}` : type.endsWith("[]") ? `array(select jsonb_array_elements_text(${value}))::${type}` : `(${value} #>> '{}')::${type}`;
  };
  try {
    const [{ v }] = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: claims.sub, role: "authenticated", aal: claims.aal })}, true)`;
      await tx`set local role authenticated`;
      return await tx.unsafe(`select fabrik.${fn}(${keys.map((k, i) => `${k} => ${cast(k, i)}`).join(", ")}) as v`, keys.map((k) => body[k] == null ? null : JSON.stringify(body[k])));
    });
    return Response.json(v);
  } catch (err) {
    const e = err as { code?: string; message: string; detail?: string; hint?: string };
    return Response.json({ code: e.code, message: e.message, details: e.detail ?? null, hint: e.hint ?? null }, { status: 400 });
  }
});
for (const [k, x] of Object.entries({ SUPABASE_URL: `http://127.0.0.1:${api.addr.port}`, SUPABASE_PUBLISHABLE_KEY: "publishable-key", SUPABASE_ANON_KEY: "publishable-key",
  SUPABASE_JWKS: JSON.stringify({ keys: [jwk] }), SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY, SUPABASE_FUNCTION_SLUG: "fabrik-apps", SUPABASE_DB_URL: DB })) Deno.env.set(k, x);

let handler: ((req: Request) => Promise<Response>) | undefined;
const serve = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = (h: typeof handler) => { handler = h; return { finished: Promise.resolve(), shutdown() {} }; };
await import(new URL("../../setup/functions/fabrik-apps/index.ts", import.meta.url).href);
(Deno as unknown as { serve: unknown }).serve = serve;

// deno-lint-ignore no-explicit-any
export type Any = any;
let rpcId = 1;
export const realNow = Date.now;
Date.now = () => realNow() + kit.skipped;

async function setUp() {
  const owner = crypto.randomUUID(), pat = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${owner}, 'owner@chess.example'), (${pat}, 'pat@chess.example')`;
  const [first] = await sql`select actor_id from fabrik.actor where authority_class='administrator' and actor_kind='human' and enabled order by actor_id limit 1`;
  const h = first ? first.actor_id : (await sql`select fabrik_private.provision_first_administrator(${owner}::uuid, 'Chess owner') as h`)[0].h;
  const [{ p }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${pat}::uuid, 'Pat Player', 'human', null, 'restricted', false) as p`;
  await sql`select fabrik_private.add_scope('chess_pat', 'Pat private', 'Stand-in private scope', true, ${p}::uuid, ${h}::uuid, 'Stand-in')`;
  return await tokenOf(pat);
}
const token = await setUp();
export async function ask(method: string, params: Record<string, unknown>): Promise<Any> {
  const res = await handler!(new Request("http://127.0.0.1/fabrik-apps", { method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Forwarded-Host": "abcdefghijklmnopqrst.supabase.co", "X-Forwarded-Proto": "https", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }) }));
  const text = await res.text(), json = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") || text;
  return JSON.parse(json)?.result ?? { isError: true, content: [{ text }] };
}
export const call = (name: string, args: Record<string, unknown>) => ask("tools/call", { name, arguments: args });
export const v = (r: Any): Any => r.structuredContent, textOf = (r: Any): string => r.content?.map((c: { text: string }) => c.text).join(" ") ?? "";
export const card = async (name: string, args: Record<string, unknown>) => {
  const r = await call("card_call", { card: "chess", name, arguments: { ...args, pass: kit.pass } });
  if (v(r)?.pass) kit.pass = v(r).pass;
  return r;
};

export async function rpc(fn: string, args: Record<string, unknown>): Promise<Any> {
  const res = await fetch(`http://127.0.0.1:${api.addr.port}/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args), headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  if (!res.ok) throw new Error(await res.text());
  return await res.json();
}
export async function close() {
  Date.now = realNow;
  await sql.end();
  await api.shutdown();
}
