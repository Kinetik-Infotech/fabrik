import postgres from "npm:postgres@3.4.9";
import { UPGRADE_PUBLIC_KEY } from "./upgrade-key.ts";

const PROJECT = Deno.env.get("SUPABASE_URL")!;
const LEDGERS: Record<string, string> = { fabrik: "fabrik_private.schema_upgrade", file_search: "file_search.schema_upgrade" };
const MAX_TEXT = 2_000_000;
const MAX_CONTENT = 8_000_000;

const db = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, onnotice: () => {}, connection: { application_name: "fabrik-upgrade" } });

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
class Refused extends Error { constructor(public status: number, text: string) { super(text); } }

function levelOf(token: string): string {
  try { return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).aal === "aal2" ? "aal2" : "aal1"; }
  catch { return "aal1"; }
}

async function signedIn(req: Request): Promise<{ id: string; aal: string } | null> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const key = req.headers.get("apikey") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!token) return null;
  const res = await fetch(`${PROJECT}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: key } }).catch(() => null);
  const user = res?.ok ? await res.json().catch(() => null) : null;
  return typeof user?.id === "string" ? { id: user.id, aal: levelOf(token) } : null;
}

const fromBase64 = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));

export async function signedUpgrade(text: string, signature: string, publicKey = UPGRADE_PUBLIC_KEY): Promise<boolean> {
  let sig: Uint8Array, raw: Uint8Array;
  try { sig = fromBase64(signature); raw = fromBase64(publicKey); } catch { return false; }
  if (sig.length !== 64 || raw.length !== 32) return false;
  const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "Ed25519" }, key, sig, new TextEncoder().encode(text));
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { ok: false, problem: "Call this function with POST." });
  const caller = await signedIn(req);
  if (!caller) return json(401, { ok: false, problem: "Call this function with your own sign-in." });
  // deno-lint-ignore no-explicit-any
  let body: any;
  try { body = await req.json(); } catch { return json(400, { ok: false, problem: "The request must be JSON." }); }

  try {
    // deno-lint-ignore no-explicit-any
    const result = await db.begin(async (tx: any) => {
      await tx`select pg_advisory_xact_lock(hashtext('fabrik-upgrade'))`;
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: caller.id, role: "authenticated", aal: caller.aal })}, true)`;
      await tx`set local role authenticated`;
      // deno-lint-ignore no-explicit-any
      let me: any;
      try { [{ me }] = await tx`select fabrik.fabrik_get_actor() as me`; }
      catch { throw new Refused(403, "Your sign-in has no enabled actor in this fabrik, so it applies no upgrade."); }
      await tx`reset role`;
      await tx`select set_config('request.jwt.claims', '', true)`;
      const [{ administrator }] = await tx`select a.enabled and a.authority_class = 'administrator' as administrator
        from fabrik.actor a where a.actor_id = ${me.actor_id}`;
      if (!administrator) throw new Refused(403, "Only an administrator applies an upgrade.");

      if (body?.list === true) {
        const ledgers: Record<string, string[]> = {};
        for (const [series, ledger] of Object.entries(LEDGERS)) {
          ledgers[series] = (await tx.unsafe(`select id from ${ledger} order by id`)).map((r: { id: string }) => r.id);
        }
        const [{ held }] = await tx`select to_regclass('fabrik_private.served_content') is not null as held`;
        const content = held ? (await tx`select coalesce(max(serial), 0)::int as n from fabrik_private.served_content`)[0].n : null;
        return { ok: true, ledgers, content };
      }

      if (body?.content === true) {
        const text = typeof body?.text === "string" ? body.text : "";
        if (!text || text.length > MAX_CONTENT) throw new Refused(400, "Give the content bundle's whole text, as content.json holds it.");
        if (typeof body?.signature !== "string" || !body.signature) throw new Refused(403, "This content bundle is not signed, so it was not saved. Sign it with scripts/sign-upgrade.mjs --beside.");
        if (!await signedUpgrade(text, body.signature)) throw new Refused(403, "This content bundle's signature does not match the upgrade key, or the file was changed after it was signed, so it was not saved.");
        // deno-lint-ignore no-explicit-any
        let bundle: any;
        try { bundle = JSON.parse(text); } catch { throw new Refused(400, "This content bundle is not JSON, so it was not saved."); }
        const serial = bundle?.serial;
        if (!Number.isInteger(serial) || serial < 1) throw new Refused(400, "This content bundle has no serial, so it was not saved.");
        const [{ held }] = await tx`select to_regclass('fabrik_private.served_content') is not null as held`;
        if (!held) throw new Refused(409, "This project keeps no content bundle until upgrade 0029 is applied, so it was not saved.");
        const [{ n }] = await tx`select coalesce(max(serial), 0)::int as n from fabrik_private.served_content`;
        if (serial <= n) throw new Refused(409, `Content bundle ${serial} is not newer than this project's, ${n}, so it was not saved.`);
        await tx`insert into fabrik_private.served_content(serial, body, signature) values (${serial}, ${text}, ${body.signature})`;
        return { ok: true, content: serial };
      }

      const series = typeof body?.series === "string" ? body.series : "fabrik";
      const ledger = LEDGERS[series];
      if (!ledger) throw new Refused(400, "The series is fabrik or file_search.");
      const number = typeof body?.number === "string" ? body.number : "";
      const name = typeof body?.name === "string" ? body.name : "";
      const text = typeof body?.sql === "string" ? body.sql : "";
      if (!/^[0-9]{4}$/.test(number) || !/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Refused(400, "Give the upgrade's four-digit number and its name, as its file is named.");
      if (!text || text.length > MAX_TEXT) throw new Refused(400, "Give the upgrade's whole text, as its file holds it.");
      if (typeof body?.signature !== "string" || !body.signature) throw new Refused(403, "This upgrade is not signed, so it was not applied. Sign it with scripts/sign-upgrade.mjs.");
      if (!await signedUpgrade(text, body.signature)) throw new Refused(403, "This upgrade's signature does not match the upgrade key, or the file was changed after it was signed, so it was not applied.");
      const id = `${number}-${name}`;
      const header = /^-- ([0-9]{4}-[a-z0-9-]+)(?::|\s*$)/.exec(text.split("\n", 1)[0]);
      if (header?.[1] !== id) throw new Refused(400, `The file's first line names ${header?.[1] ?? "no upgrade"}, not ${id}, so it was not applied.`);

      const held = (await tx.unsafe(`select id from ${ledger} order by id`)).map((r: { id: string }) => r.id);
      const numbers = held.map((h: string) => Number(h.slice(0, 4)));
      const n = Number(number);
      const last = numbers.length ? Math.max(...numbers) : 0;
      if (held.includes(id) || numbers.includes(n)) throw new Refused(409, `Upgrade ${number} is already applied here, so it was not applied again.`);
      if (n < last) throw new Refused(409, `Upgrade ${id} is out of order: this project already holds upgrade ${String(last).padStart(4, "0")}, so it was not applied.`);
      if (n > last + 1) throw new Refused(409, `Upgrade ${id} needs upgrade ${String(last + 1).padStart(4, "0")} first, so it was not applied.`);

      try { await tx.unsafe(text).simple(); }
      catch (err) { throw new Refused(422, `Upgrade ${id} failed, and nothing of it was kept: ${message(err)}`); }
      await tx`reset role`;
      const after = (await tx.unsafe(`select id from ${ledger} order by id`)).map((r: { id: string }) => r.id);
      if (!after.includes(id)) throw new Refused(422, `Upgrade ${id} did not record itself in ${ledger}, so nothing of it was kept.`);
      return { ok: true, upgrade: id, ledger: after };
    });
    return json(200, result);
  } catch (err) {
    if (err instanceof Refused) return json(err.status, { ok: false, problem: err.message });
    console.error("fabrik-upgrade failed:", err);
    return json(500, { ok: false, problem: `fabrik-upgrade failed: ${message(err)}` });
  }
});
