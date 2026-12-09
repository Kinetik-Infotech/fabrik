// calendar-feed: one fabrik calendar as an iCalendar feed, for Google, Apple or Outlook to subscribe to. Deploy it with
// verify_jwt off: the address's token is its check. At /calendar-feed/<token>, or <token>.ics, it finds the calendar
// whose feed token has that SHA-256, as fabrik keeps no token itself, and answers its events as text/calendar: each
// event, each repeating one with its rule, its skipped and extra occurrences and its changed occurrences, its reminders,
// and a VTIMEZONE for each zone. A token no calendar has, or one whose feed was turned off, answers 404 and nothing
// more. The calendar's own person or scope turned off answers the same. It reads as postgres, through
// fabrik_private.calendar_feed_read, which no client may call. No log line holds a token.
import postgres from "npm:postgres@3.4.9";
import { createHash } from "node:crypto";
import { writeCalendar } from "../_shared/ical/write.ts";
import type { StoredEvent } from "../_shared/ical/calendar.ts";

const TOKEN = /^\/(?:functions\/v1\/)?calendar-feed\/([0-9a-f]{64})(?:\.ics)?\/?$/;

/** What the feed reads: the calendar and its events for a token's hash, or null. */
export type FeedRead = (hash: string) => Promise<{ calendar: { name: string }; events: StoredEvent[] } | null>;

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const gone = () => new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

/** The answer to one request, read through `read`. */
export async function answerFeed(req: Request, read: FeedRead, now = new Date()): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  const m = new URL(req.url).pathname.match(TOKEN);
  if (!m) return gone();
  const found = await read(sha256(m[1]));
  if (!found) return gone();
  const body = writeCalendar(found.events, { name: found.calendar.name, now: now.toISOString() });
  // The ETag is of the events alone, without DTSTAMP, so a calendar that hasn't changed answers 304.
  const etag = `"${sha256(body.replace(/^DTSTAMP:.*\r\n/gm, ""))}"`;
  const headers = { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "private, max-age=300", ETag: etag,
    "Content-Disposition": 'inline; filename="calendar.ics"', "X-Content-Type-Options": "nosniff" };
  if (req.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers });
  return new Response(req.method === "HEAD" ? null : body, { status: 200, headers });
}

if (import.meta.main) {
  const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 2, prepare: false, idle_timeout: 10, connection: { application_name: "calendar-feed" } });
  const read: FeedRead = async (hash) => {
    const [row] = await sql`select fabrik_private.calendar_feed_read(${hash}) as feed`;
    return row?.feed ?? null;
  };
  Deno.serve(async (req) => {
    try { return await answerFeed(req, read); }
    catch (err) {
      console.error(`calendar-feed: ${(err as Error).name}`);
      return new Response("The calendar could not be read just now", { status: 503, headers: { "Retry-After": "60", "Cache-Control": "no-store" } });
    }
  });
}
