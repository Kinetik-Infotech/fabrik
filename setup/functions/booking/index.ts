import postgres from "npm:postgres@3.4.9";
import { createHash } from "node:crypto";
import type { StoredEvent } from "../_shared/ical/calendar.ts";
import { busySpans, CalendarUnread, openSlots, type Rules, windowOf } from "./slots.ts";

const SLUG = /^[a-z0-9-]{1,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?Z$/;
const EMAIL = /^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/;
const KEEP_MS = 20_000;
const MOST_KEPT = 50;
const MOST_BODY = 20_000;
const VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const SAID = {
  none: "This booking page isn't open.",
  taken: "That time has just been taken. Choose another.",
  full: "This page has taken as many bookings as it can today. Try again tomorrow.",
  check: "The check that you're a person didn't pass. Try again.",
  down: "Bookings aren't working just now. Try again in a few minutes.",
  name: "Give your name, up to 200 characters.",
  email: "Give your email address.",
  note: "Keep the note to 2,000 characters.",
  request: "That request can't be read.",
};

type Page = Rules & { page_id: string; slug: string; title: string; intro: string | null; location: string | null; calendar_id: string; calendars: string[]; user: string };
type Sql = postgres.Sql;
type Tx = postgres.TransactionSql;

class Refusal extends Error {
  constructor(readonly status: number, problem: string) { super(problem); }
}

export const seam = {
  now: () => Date.now(),
  verify: async (secret: string, token: string, key: string, ip: string | null): Promise<boolean> => {
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    form.append("idempotency_key", key);
    if (ip) form.append("remoteip", ip);
    const res = await fetch(VERIFY, { method: "POST", body: form, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) { await res.body?.cancel(); throw new Error(`siteverify answered ${res.status}`); }
    return (await res.json())?.success === true;
  },
};

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Max-Age": "86400" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(status === 503 ? { "Retry-After": "60" } : {}) },
});

const bounded = (tx: Tx) => tx`select set_config('lock_timeout', '5s', true), set_config('statement_timeout', '15s', true)`;

async function pageOf(tx: Tx, slug: string, lock: boolean): Promise<Page> {
  const [row] = await tx`select fabrik_private.booking_page_open(${slug}, ${lock}) as page`;
  if (!row?.page) throw new Refusal(404, SAID.none);
  return row.page as Page;
}

async function actAs(tx: Tx, user: string) {
  await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: "authenticated", aal: "aal2" })}, true)`;
  await tx`set local role authenticated`;
}

async function slotsOf(tx: Tx, page: Page, now: number): Promise<number[]> {
  const { from, to } = windowOf(page, now);
  const [row] = await tx`select fabrik.fabrik_calendar_events(${new Date(from).toISOString()}::timestamptz, ${new Date(to).toISOString()}::timestamptz, ${page.calendars}::uuid[], null) as got`;
  const read = new Set((row.got.calendars as { calendar_id: string }[]).map((c) => c.calendar_id));
  if (row.got.truncated || page.calendars.some((id) => !read.has(id))) throw new CalendarUnread("A calendar the page checks can't be read in full");
  const { spans, problems } = busySpans(row.got.events as StoredEvent[], page.calendars, from, to);
  if (problems) console.error(`booking: ${problems} events could not be read in full for the page ${page.slug}`);
  return openSlots(page, spans, now);
}

const kept = new Map<string, { at: number; body: unknown }>();
export const forget = () => kept.clear();

async function openTimes(sql: Sql, slug: string): Promise<unknown> {
  const now = seam.now(), had = kept.get(slug);
  if (had && now - had.at < KEEP_MS) return had.body;
  const body = await sql.begin(async (tx) => {
    await bounded(tx);
    const page = await pageOf(tx, slug, false);
    const [s] = await tx`select turnstile_sitekey from fabrik_private.public_agent_setting where id`;
    if (!s?.turnstile_sitekey) throw new Error("no Turnstile site key");
    await actAs(tx, page.user);
    const slots = await slotsOf(tx, page, now);
    return { title: page.title, intro: page.intro, location: page.location, minutes: page.minutes, tzid: page.tzid, sitekey: s.turnstile_sitekey,
      slots: slots.map((t) => new Date(t).toISOString()) };
  });
  if (kept.size >= MOST_KEPT) kept.clear();
  kept.set(slug, { at: now, body });
  return body;
}

const oneLine = (v: unknown) => typeof v === "string" ? v.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim() : "";
const manyLines = (v: unknown) => typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n]/gu, " ").trim() : "";

async function bodyOf(req: Request): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of req.body ?? []) {
    size += c.length;
    if (size > MOST_BODY) throw new Refusal(400, SAID.request);
    chunks.push(c);
  }
  const v = await new Blob(chunks as BlobPart[]).text().then(JSON.parse).catch(() => null);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Refusal(400, SAID.request);
  return v;
}

async function book(sql: Sql, req: Request): Promise<unknown> {
  const a = await bodyOf(req);
  const slug = String(a.page ?? ""), key = String(a.key ?? "").toLowerCase(), start = String(a.start ?? "");
  const name = oneLine(a.name), email = oneLine(a.email).toLowerCase(), note = manyLines(a.note), token = String(a.turnstile_token ?? "");
  if (!SLUG.test(slug) || !UUID.test(key) || !INSTANT.test(start) || Number.isNaN(Date.parse(start))) throw new Refusal(400, SAID.request);
  if (!name || name.length > 200) throw new Refusal(400, SAID.name);
  if (email.length > 320 || !EMAIL.test(email)) throw new Refusal(400, SAID.email);
  if (note.length > 2000) throw new Refusal(400, SAID.note);
  if (oneLine(a.company) || !token || token.length > 2048) throw new Refusal(403, SAID.check);
  const [s] = await sql`select decrypted_secret as secret from vault.decrypted_secrets where name = 'turnstile_secret'`;
  if (!s?.secret) throw new Error("no Turnstile secret key");
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || null;
  if (!await seam.verify(s.secret, token, key, ip)) throw new Refusal(403, SAID.check);

  const at = Date.parse(start);
  const done = await sql.begin(async (tx) => {
    await bounded(tx);
    const page = await pageOf(tx, slug, true);
    const now = seam.now(), iso = new Date(at).toISOString(), end = new Date(at + page.minutes * 60_000).toISOString();
    const answer = { booked: true, title: page.title, location: page.location, start: iso, end, tzid: page.tzid };
    const hash = createHash("sha256").update(email).digest("hex");
    const [c] = await tx`select fabrik_private.booking_claim(${page.page_id}::uuid, ${key}::uuid, ${iso}::timestamptz, ${hash}) as claim`;
    if (c.claim === "kept") return answer;
    if (c.claim === "full") throw new Refusal(429, SAID.full);
    if (c.claim !== "claimed") throw new Refusal(400, SAID.request);
    await actAs(tx, page.user);
    if (!(await slotsOf(tx, page, now)).includes(at)) throw new Refusal(409, SAID.taken);
    const event = { calendar: page.calendar_id, summary: `${page.title}: ${name}`, dtstart: iso, dtend: end, tzid: page.tzid, transp: "busy",
      ...(page.location ? { location: page.location } : {}), ...(note ? { description: note } : {}),
      attendees: [{ email, name, partstat: "ACCEPTED", rsvp: false }], reason: `Booked on the booking page ${page.slug}` };
    const [saved] = await tx`select fabrik.fabrik_event_save(${tx.json(event)}::jsonb, false) as r`;
    if (saved.r?.saved !== true) throw new Error("fabrik did not save the event");
    return answer;
  });
  kept.clear();
  return done;
}

export async function answerBooking(req: Request, sql: Sql): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    if (req.method === "GET") {
      const slug = new URL(req.url).searchParams.get("page") ?? "";
      if (!SLUG.test(slug)) throw new Refusal(404, SAID.none);
      return json(200, await openTimes(sql, slug));
    }
    if (req.method === "POST") return json(200, await book(sql, req));
    return json(405, { problem: SAID.request });
  } catch (err) {
    if (err instanceof Refusal) {
      if (err.status === 409) kept.clear();
      return json(err.status, { problem: err.message });
    }
    console.error(`booking: ${(err as Error).name} ${err instanceof CalendarUnread ? err.message : (err as { code?: string }).code ?? ""}`);
    return json(503, { problem: SAID.down });
  }
}

if (import.meta.main) {
  const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 3, prepare: false, idle_timeout: 10, connection: { application_name: "booking" } });
  Deno.serve((req) => answerBooking(req, sql));
}
