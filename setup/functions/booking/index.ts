import postgres from "npm:postgres@3.4.9";
import { createHash } from "node:crypto";
import type { StoredEvent } from "../_shared/ical/calendar.ts";
import { bookingEmails, type Booked, type Confirm, timesIn, type Visitor, visitorZone } from "./confirm.ts";
import { busySpans, CalendarUnread, clash, openSlots, type Rules, windowOf } from "./slots.ts";

const SLUG = /^[a-z0-9-]{1,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.000)?Z$/;
const EMAIL = /^[^@\s\p{C}<>()[\]\\:,;"/?#%!=]+@[^@\s\p{C}<>()[\]\\:,;"/?#%!=]+\.[^@\s\p{C}<>()[\]\\:,;"/?#%!=]+$/u;
const KEEP_MS = 20_000;
const MOST_KEPT = 50;
const MOST_BODY = 20_000;
export const MOST_TIMES = 10;
const VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const SAID = {
  none: "This booking page isn't open.",
  taken: "That time has just been taken. Choose another.",
  someTaken: "Some of those times have just been taken, so nothing is booked. Choose others.",
  close: "Two of those times are too close together. Take one off your list.",
  full: "This page has taken as many bookings as it can today. Try again tomorrow.",
  listFull: "This page has room for fewer times than that today. Take some times off your list, or try again tomorrow.",
  enough: `One email address can book ${MOST_TIMES} times in 24 hours, and this would pass that. Take some times off your list, or try again tomorrow.`,
  check: "The check that you're a person didn't pass. Try again.",
  down: "Bookings aren't working just now. Try again in a few minutes.",
  name: "Give your name, up to 200 characters.",
  email: "Give your email address.",
  note: "Keep the note to 2,000 characters.",
  request: "That request can't be read.",
};

type Page = Rules & { page_id: string; slug: string; title: string; intro: string | null; location: string | null; calendar_id: string; calendars: string[]; user: string;
  kept_by?: string; video_link?: string | null; confirm?: Confirm };
type Sql = postgres.Sql;
type Tx = postgres.TransactionSql;

class Refusal extends Error {
  constructor(readonly status: number, problem: string, readonly more: Record<string, unknown> = {}) { super(problem); }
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
    return { title: page.title, intro: page.intro, location: page.location, minutes: page.minutes, gap: page.buffer_minutes, until: new Date(now + page.days_ahead * 86_400_000).toISOString(), tzid: page.tzid, sitekey: s.turnstile_sitekey,
      slots: slots.map((t) => new Date(t).toISOString()) };
  });
  if (kept.size >= MOST_KEPT) kept.clear();
  kept.set(slug, { at: now, body });
  return body;
}

const oneLine = (v: unknown) => typeof v === "string" ? v.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim() : "";
const untagged = (email: string) => email.replace(/^([^@+]+)\+[^@]*@/, "$1@");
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

async function tellOwner(tx: Tx, page: Page, b: Booked, why: string) {
  await tx.savepoint(async (sp) => {
    await actAs(sp, page.user);
    const task = { type: "Task", assignee_actor_id: page.kept_by, description: `A visitor booked "${b.title}" on your booking page, for ${timesIn(b, b.tzid).join("; ")}. ` +
      `fabrik could not queue the confirmation to them, or the email that tells you: ${why} The booking is in the calendar, with the visitor's name and address.`,
      completion_requirements: "The visitor has the details of their booking, or the person has decided they need no email." };
    const [saved] = await sp`select fabrik.fabrik_add_record('administration', 'activity', ${`Booking not confirmed by email: ${b.title}`}, 'No email went about a booking.', ${sp.json(task)}::jsonb) as r`;
    if (!saved.r?.record_id) throw new Error("fabrik did not save the task");
  });
}

async function queueEmails(tx: Tx, page: Page, key: string, b: Booked, visitor: Visitor, events: StoredEvent[]): Promise<boolean> {
  try {
    const emails = bookingEmails(page.confirm!, b, visitor, events);
    await tx.savepoint((sp) => sp`select fabrik_private.booking_queue(${page.page_id}::uuid, ${key}::uuid, ${sp.json(emails)}::jsonb)`);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code ?? (err as Error).name;
    console.error(`booking: the emails of a booking on the page ${page.slug} could not be queued: ${code}`);
    await tellOwner(tx, page, b, code === "22023" ? `${(err as Error).message}.` : `the queue answered ${code}.`)
      .catch((e) => console.error(`booking: the task about it could not be saved: ${(e as { code?: string }).code ?? (e as Error).name}`));
    return false;
  }
}

async function book(sql: Sql, req: Request): Promise<unknown> {
  const a = await bodyOf(req);
  const slug = String(a.page ?? ""), key = String(a.key ?? "").toLowerCase(), given: unknown[] = Array.isArray(a.starts) ? a.starts : [a.start];
  const name = oneLine(a.name), email = oneLine(a.email).toLowerCase(), note = manyLines(a.note), token = String(a.turnstile_token ?? "");
  if (!SLUG.test(slug) || !UUID.test(key) || !given.length || given.length > MOST_TIMES
    || given.some((t) => typeof t !== "string" || !INSTANT.test(t) || Number.isNaN(Date.parse(t)))) throw new Refusal(400, SAID.request);
  if (!name || name.length > 200) throw new Refusal(400, SAID.name);
  if (email.length > 320 || !EMAIL.test(email)) throw new Refusal(400, SAID.email);
  if (note.length > 2000) throw new Refusal(400, SAID.note);
  if (oneLine(a.company) || !token || token.length > 2048) throw new Refusal(403, SAID.check);
  const [s] = await sql`select decrypted_secret as secret from vault.decrypted_secrets where name = 'turnstile_secret'`;
  if (!s?.secret) throw new Error("no Turnstile secret key");
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || null;
  if (!await seam.verify(s.secret, token, key, ip)) throw new Refusal(403, SAID.check);

  const starts = (given as string[]).map((t) => Date.parse(t)).sort((x, y) => x - y);
  if (new Set(starts).size < starts.length) throw new Refusal(400, SAID.request);
  const done = await sql.begin(async (tx) => {
    await bounded(tx);
    const page = await pageOf(tx, slug, true);
    const now = seam.now(), iso = (t: number) => new Date(t).toISOString();
    const times = starts.map((t) => ({ start: iso(t), end: iso(t + page.minutes * 60_000) }));
    const answer = (uids: string[], emailed: boolean) => ({ booked: true, title: page.title, location: page.location, tzid: page.tzid, ...times[0], uid: uids[0],
      times: times.map((t, i) => ({ ...t, uid: uids[i] })), emailed });
    const hash = createHash("sha256").update(untagged(email)).digest("hex");
    const [c] = await tx`select fabrik_private.booking_claim(${page.page_id}::uuid, ${key}::uuid, ${times.map((t) => t.start)}::timestamptz[], ${hash}) as claim`;
    if (c.claim === "kept") {
      const had = await tx`select event_uid as uid from fabrik_private.booking where booking_key = ${key}::uuid order by starts`;
      const [q] = await tx`select exists(select 1 from fabrik_private.send_later where booking_key = ${key}::uuid and booking_to = 'visitor' and state in ('waiting', 'sending', 'sent')) as emailed`;
      return answer(had.map((h) => h.uid), q.emailed);
    }
    if (c.claim === "full") throw new Refusal(429, starts.length > 1 ? SAID.listFull : SAID.full);
    if (c.claim === "enough") throw new Refusal(429, SAID.enough);
    if (c.claim !== "claimed") throw new Refusal(400, SAID.request);
    if (clash(page, starts)) throw new Refusal(400, SAID.close);
    await actAs(tx, page.user);
    const open = new Set(await slotsOf(tx, page, now)), gone = starts.filter((t) => !open.has(t)).map(iso);
    if (gone.length) throw new Refusal(409, starts.length > 1 ? SAID.someTaken : SAID.taken, { taken: gone });
    const events: StoredEvent[] = [];
    for (const t of times) {
      const event = { calendar: page.calendar_id, summary: `${page.title}: ${name}`, dtstart: t.start, dtend: t.end, tzid: page.tzid, transp: "busy",
        ...(page.confirm?.from ? { organizer: { email: page.confirm.from } } : {}), ...(page.video_link ? { url: page.video_link } : {}),
        ...(page.location ? { location: page.location } : {}), ...(note ? { description: note } : {}),
        attendees: [{ email, name, partstat: "ACCEPTED", rsvp: false }], reason: `Booked on the booking page ${page.slug}` };
      const [saved] = await tx`select fabrik.fabrik_event_save(${tx.json(event)}::jsonb, false) as r`;
      if (saved.r?.saved !== true) throw new Error("fabrik did not save the event");
      events.push(saved.r.event as StoredEvent);
    }
    await tx`reset role`;
    const uids = events.map((e) => e.uid);
    await tx`update fabrik_private.booking b set event_uid = u.uid from unnest(${times.map((t) => t.start)}::timestamptz[], ${uids}::text[]) u(starts, uid)
      where b.booking_key = ${key}::uuid and b.starts = u.starts`;
    const emailed = page.confirm ? await queueEmails(tx, page, key, { title: page.title, location: page.location, video_link: page.video_link ?? null, times, tzid: page.tzid },
      { name, email, note, zone: visitorZone(a.zone, page.tzid) }, events) : false;
    return answer(uids, emailed);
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
      return json(err.status, { problem: err.message, ...err.more });
    }
    console.error(`booking: ${(err as Error).name} ${err instanceof CalendarUnread ? err.message : (err as { code?: string }).code ?? ""}`);
    return json(503, { problem: SAID.down });
  }
}

if (import.meta.main) {
  const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 3, prepare: false, idle_timeout: 10, connection: { application_name: "booking" } });
  Deno.serve((req) => answerBooking(req, sql));
}
