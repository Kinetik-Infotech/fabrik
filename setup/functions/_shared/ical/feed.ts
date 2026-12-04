// A calendar's private feed address, checked and fetched, and its events as rows: one row for each event or occurrence
// that starts within a window, with a repeating event expanded and each changed occurrence in place of the one it
// changes. A feed's address is a secret: anyone who holds it reads the calendar, so nothing here logs it or gives it back.
import { normaliseInstant, validateTimezone } from "./instant.ts";
import { type IcalAttendee, type IcalDateTime, type IcalEvent, parseIcal } from "./parse.ts";
import { expandSeries } from "./recurrence.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** The most bytes of a feed that are read. */
export const MAX_FEED_BYTES = 12 * 1024 * 1024;
/** The most characters of an event's description a row keeps. */
const DESCRIPTION_CHARS = 64 * 1024;

/** What is wrong with a pasted address, in a sentence the person can act on, or null. It checks only what can be known
 * without fetching it. */
export function feedUrlProblem(raw: string): string | null {
  const url = raw.trim();
  if (url.length === 0) return "Nothing was pasted.";
  let parsed: URL;
  try {
    // webcal:// is the same address with a scheme that opens a calendar app, and some providers give it.
    parsed = new URL(url.replace(/^webcal:\/\//i, "https://"));
  } catch {
    return "That is not a web address. A calendar's address starts with https:// or webcal://";
  }
  if (parsed.protocol === "http:") return "That address is not encrypted. A calendar's private address starts with https://";
  if (parsed.protocol !== "https:") return `That address starts with ${parsed.protocol.replace(":", "")}, and a calendar's address starts with https://`;
  if (parsed.username || parsed.password) return "That address holds a sign-in. Paste the calendar's private address instead.";
  if (url.length > 2000) return "That address is longer than a calendar's address can be.";
  return null;
}

/** The address as it is fetched: webcal:// as https://, and no spaces around it. */
export const normaliseFeedUrl = (raw: string): string => raw.trim().replace(/^webcal:\/\//i, "https://");

/** An RFC 5545 DURATION, such as PT1H or P1D, in milliseconds, or null. */
export function durationMs(raw: string): number | null {
  const m = raw.trim().toUpperCase().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const [, sign, w, d, h, mi, s] = m;
  const total = (w ? +w * 7 * DAY_MS : 0) + (d ? +d * DAY_MS : 0) + (h ? +h * HOUR_MS : 0) + (mi ? +mi * 60_000 : 0) + (s ? +s * 1000 : 0);
  if (total === 0 && !w && !d && !h && !mi && !s) return null;
  return sign === "-" ? -total : total;
}

/** An event's length: DTEND first, then DURATION, then RFC 5545's own: a day for an all-day event, nothing otherwise. */
export function lengthOf(event: IcalEvent, startMs: number, endMs: number | null): number {
  if (endMs !== null) return Math.max(0, endMs - startMs);
  if (event.duration) {
    const ms = durationMs(event.duration);
    if (ms !== null) return Math.max(0, ms);
  }
  return event.allDay ? DAY_MS : 0;
}

/** One row of the events object. attendees and organiser are JSON text. */
export type EventRow = {
  uid: string; recurrence_id: string | null; start: string; end: string; all_day: boolean; summary: string;
  description: string | null; location: string | null; status: string | null; transparent: boolean; rrule: string | null;
  sequence: number; organiser: string | null; attendees: string; conference_url: string | null; timezone: string;
};

const person = (p: IcalAttendee) => ({ name: p.name, email: p.email, status: p.status, role: p.role });

/** A date as written, YYYYMMDD or YYYYMMDDTHHMMSS with or without Z, as ISO 8601 with no offset. */
function isoFrom(value: string): string | null {
  const dt = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  if (dt) return `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6]}`;
  const d = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  return d ? `${d[1]}-${d[2]}-${d[3]}T00:00:00` : null;
}

/** The zone a date is read in: UTC for one ending in Z, its TZID when Intl knows it, else the fallback. A TZID Intl
 * doesn't know, such as Windows' "GMT Standard Time", gives null. */
function zoneOf(d: IcalDateTime, fallback: string): string | null {
  if (d.isUtc) return "UTC";
  if (!d.tzid) return fallback;
  try { validateTimezone(d.tzid); return d.tzid; } catch { return null; }
}

function instantOf(d: IcalDateTime, fallback: string): string | null {
  const zone = zoneOf(d, fallback);
  const iso = isoFrom(d.value);
  if (zone === null || iso === null) return null;
  try { return normaliseInstant(d.isUtc ? `${iso}Z` : iso, zone); } catch { return null; }
}

/** A feed's events as rows: each event, and each occurrence of a repeating one, that starts from `from` up to `to`,
 * with a changed occurrence in place of the one it changes. A date with no zone is read in `zone`. problems says what
 * was skipped, never in silence. */
export function eventRows(body: string, window: { from: Date; to: Date; zone?: string }): { rows: EventRow[]; problems: string[]; events: number } {
  const zone = window.zone ?? "UTC";
  const from = window.from.toISOString(), to = window.to.toISOString();
  const parsed = parseIcal(body);
  const problems = [...parsed.problems];
  // A changed occurrence replaces the occurrence of its series that RECURRENCE-ID names.
  const changed = new Set(parsed.events.filter((e) => e.recurrenceId).map((e) => `${e.uid}|${e.recurrenceId!.value.replace(/Z$/, "")}`));
  const rows: EventRow[] = [];
  for (const event of parsed.events) {
    const tz = zoneOf(event.start, zone);
    const startInstant = instantOf(event.start, zone);
    if (tz === null || startInstant === null) {
      problems.push(`"${event.summary || event.uid}" has a start that can't be read${event.start.tzid ? ` in ${event.start.tzid}` : ""}`);
      continue;
    }
    const endInstant = event.end ? instantOf(event.end, zone) : null;
    const span = lengthOf(event, Date.parse(startInstant), endInstant === null ? null : Date.parse(endInstant));
    // A changed occurrence stands alone: it is one event, whatever rule its series has.
    const single = event.recurrenceId ? { ...event, rrule: null, rdates: [], exdates: [] } : event;
    const got = expandSeries(single, { from, to, zone: tz });
    if (got.problem) {
      problems.push(`"${event.summary || event.uid}": ${got.problem}`);
      continue;
    }
    if (got.capped) problems.push(`"${event.summary || event.uid}" repeats more often than is copied; the first ${got.occurrences.length} are`);
    for (const o of got.occurrences) {
      if (!event.recurrenceId && event.rrule && changed.has(`${event.uid}|${o.civil}`)) continue;
      rows.push({
        uid: event.uid, recurrence_id: event.recurrenceId?.value ?? (event.rrule ? o.civil : null),
        start: o.start, end: new Date(Date.parse(o.start) + span).toISOString(), all_day: event.allDay,
        summary: event.summary, description: event.description === null ? null : event.description.slice(0, DESCRIPTION_CHARS),
        location: event.location, status: event.status, transparent: event.transparent, rrule: event.rrule, sequence: event.sequence,
        organiser: event.organiser ? JSON.stringify(person(event.organiser)) : null, attendees: JSON.stringify(event.attendees.map(person)),
        conference_url: event.conferenceUrl, timezone: tz,
      });
    }
  }
  rows.sort((a, b) => a.start.localeCompare(b.start) || a.uid.localeCompare(b.uid));
  return { rows, problems, events: parsed.events.length };
}
