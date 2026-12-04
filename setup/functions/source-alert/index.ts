// source-alert: takes an alert from a system that changed, such as GitHub, Linear or Fireflies, at
// source-alert/<source>, and records only that the source changed, and when. Deploy it with verify_jwt off: the systems
// call it with no Supabase sign-in, and the alert's signature is its check.
//
// The source's signing secret, typed on the sources card, is in the Vault as source_alert_<source>, with the kind of
// signature its alerts carry: github, an HMAC-SHA256 of the body in X-Hub-Signature-256 as sha256=<hex>; linear, the
// same in Linear-Signature as <hex>; fireflies, the same in x-hub-signature. The function reads the body as sent, at most
// 1 MB, works out its HMAC-SHA256 with the secret, and compares the two in constant time. A signature that holds is
// answered 204, and fabrik_private.source_change notes the source changed now; any other alert is answered 401, and
// nothing is noted. The body is never kept or logged: on the person's next turn the agent fetches what changed
// through the source's own connector.
import postgres from "npm:postgres@3.4.9";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

/** The most bytes of an alert's body that are read. */
export const MAX_BODY = 1024 * 1024;
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
export type Kind = "github" | "linear" | "fireflies";

/** What the function reaches outside itself, replaced in tests. */
export const seam = {
  connect: () => postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "source-alert" } }),
};

/** The signature an alert carries in its kind's header, as hex, or null when it carries none in that header's form. */
export function signatureOf(kind: Kind, headers: Headers): string | null {
  const hex = (value: string | null, form: RegExp) => form.exec((value ?? "").trim())?.[1]?.toLowerCase() ?? null;
  if (kind === "github") return hex(headers.get("x-hub-signature-256"), /^sha256=([0-9a-f]{64})$/i);
  if (kind === "linear") return hex(headers.get("linear-signature"), /^([0-9a-f]{64})$/i);
  // Assumed until checked against Fireflies' own documentation: the body's HMAC-SHA256 as hex, with or without sha256=.
  if (kind === "fireflies") return hex(headers.get("x-hub-signature"), /^(?:sha256=)?([0-9a-f]{64})$/i);
  return null;
}

/** Whether the body was signed with the secret, as the kind's header says, compared in constant time. */
export function signed(kind: Kind, secret: string, body: Uint8Array, headers: Headers): boolean {
  const given = signatureOf(kind, headers);
  if (!given || !secret) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  const got = Buffer.from(given, "hex");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** The source the address names: the part after source-alert/. */
export function sourceOf(url: string): string | null {
  const parts = new URL(url).pathname.split("/").filter(Boolean);
  const at = parts.lastIndexOf("source-alert");
  const name = at >= 0 && parts.length === at + 2 ? parts[at + 1].toLowerCase() : null;
  return name && NAME.test(name) ? name : null;
}

/** The body as sent, or null when it is longer than MAX_BODY. */
async function bodyOf(req: Request): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return null;
  if (!req.body) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

const refused = () => new Response(null, { status: 401 });

Deno.serve(async (req) => {
  const db = seam.connect();
  try { return await serve(req, db); } finally { await db.end(); }
});

export async function serve(req: Request, sql: postgres.Sql): Promise<Response> {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  const source = sourceOf(req.url);
  const body = await bodyOf(req).catch(() => null);
  if (!source || !body) return refused();
  try {
    const [row] = await sql`select fabrik_private.alert_secret(${source}) as a`;
    const kept = row?.a as { kind?: Kind; secret?: string } | null;
    if (!kept?.kind || !kept.secret || !signed(kept.kind, kept.secret, body, req.headers)) return refused();
    await sql`select fabrik_private.mark_source_changed(${source})`;
    return new Response(null, { status: 204 });
  } catch (err) {
    // The database's words alone: never the body or a header.
    console.error(`source-alert failed for ${source}: ${err instanceof Error ? err.message : String(err)}`);
    return new Response(null, { status: 500 });
  }
}
