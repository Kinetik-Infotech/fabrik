import { normaliseInstant, zoneNamed } from "./instant.ts";
import { type IcalAttendee, type IcalDateTime, type IcalEvent, parseIcal } from "./parse.ts";
import { civilOfDate, expandSeries, SPENT } from "./recurrence.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
export const MAX_FEED_BYTES = 12 * 1024 * 1024;
const DESCRIPTION_CHARS = 64 * 1024;
export const MAX_FEED_EVENTS = 20_000;
export const MAX_FEED_ROWS = 50_000;
export const MAX_FEED_WORK = 1_000_000;

export function feedUrlProblem(raw: string): string | null {
  const url = raw.trim();
  if (url.length === 0) return "Nothing was pasted.";
  let parsed: URL;
  try {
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

export const normaliseFeedUrl = (raw: string): string => raw.trim().replace(/^webcal:\/\//i, "https://");

export function durationMs(raw: string): number | null {
  const m = raw.trim().toUpperCase().match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const [, sign, w, d, h, mi, s] = m;
  const total = (w ? +w * 7 * DAY_MS : 0) + (d ? +d * DAY_MS : 0) + (h ? +h * HOUR_MS : 0) + (mi ? +mi * 60_000 : 0) + (s ? +s * 1000 : 0);
  if (total === 0 && !w && !d && !h && !mi && !s) return null;
  return sign === "-" ? -total : total;
}

export function lengthOf(event: IcalEvent, startMs: number, endMs: number | null): number {
  if (endMs !== null) return Math.max(0, endMs - startMs);
  if (event.duration) {
    const ms = durationMs(event.duration);
    if (ms !== null) return Math.max(0, ms);
  }
  return event.allDay ? DAY_MS : 0;
}

export type EventRow = {
  uid: string; recurrence_id: string | null; start: string; end: string; all_day: boolean; summary: string;
  description: string | null; location: string | null; status: string | null; transparent: boolean; rrule: string | null;
  sequence: number; organiser: string | null; attendees: string; conference_url: string | null; timezone: string;
};

const person = (p: IcalAttendee) => ({ name: p.name, email: p.email, status: p.status, role: p.role });

function isoFrom(value: string): string | null {
  const dt = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  if (dt) return `${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}:${dt[5]}:${dt[6]}`;
  const d = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  return d ? `${d[1]}-${d[2]}-${d[3]}T00:00:00` : null;
}

function zoneOf(d: IcalDateTime, fallback: string): string | null {
  if (d.isUtc) return "UTC";
  return d.tzid ? zoneNamed(d.tzid) : fallback;
}

function instantOf(d: IcalDateTime, fallback: string): string | null {
  const zone = zoneOf(d, fallback);
  const iso = isoFrom(d.value);
  if (zone === null || iso === null) return null;
  try { return normaliseInstant(d.isUtc ? `${iso}Z` : iso, zone); } catch { return null; }
}

export function eventRows(body: string, window: { from: Date; to: Date; zone?: string }, limits: { events: number; rows: number; work?: number } = { events: MAX_FEED_EVENTS, rows: MAX_FEED_ROWS }):
  { rows: EventRow[]; problems: string[]; events: number; too_large?: boolean } {
  const zone = window.zone ?? "UTC";
  const from = window.from.toISOString(), to = window.to.toISOString();
  const parsed = parseIcal(body);
  const problems = [...parsed.problems];
  const tooLarge = (what: string) => ({ rows: [], problems: [`the calendar holds more ${what} than fabrik copies`], events: parsed.events.length, too_large: true });
  if (parsed.events.length > limits.events) return tooLarge("events");
  const series = new Map(parsed.events.filter((e) => !e.recurrenceId).map((e) => [e.uid, e]));
  const changedDate = (e: IcalEvent) => civilOfDate(e.recurrenceId!, series.get(e.uid) ?? e, zone);
  const changed = new Set(parsed.events.filter((e) => e.recurrenceId).map((e) => `${e.uid}|${changedDate(e)}`));
  const rows: EventRow[] = [];
  const work = { left: limits.work ?? MAX_FEED_WORK };
  for (const event of parsed.events) {
    const tz = zoneOf(event.start, zone);
    const startInstant = instantOf(event.start, zone);
    if (tz === null || startInstant === null) {
      problems.push(`"${event.summary || event.uid}" has a start that can't be read${event.start.tzid ? ` in ${event.start.tzid}` : ""}`);
      continue;
    }
    const endInstant = event.end ? instantOf(event.end, zone) : null;
    const span = lengthOf(event, Date.parse(startInstant), endInstant === null ? null : Date.parse(endInstant));
    const single = event.recurrenceId ? { ...event, rrule: null, rdates: [], exdates: [] } : event;
    const got = expandSeries(single, { from, to, zone: tz, work });
    if (got.problem === SPENT) return tooLarge("repeating events");
    if (got.problem) {
      problems.push(`"${event.summary || event.uid}": ${got.problem}`);
      continue;
    }
    const repeats = !event.recurrenceId && (Boolean(event.rrule) || event.rdates.length > 0);
    if (got.capped) problems.push(`"${event.summary || event.uid}" repeats more often than is copied; the first ${got.occurrences.length} are`);
    for (const o of got.occurrences) {
      if (repeats && changed.has(`${event.uid}|${o.civil}`)) continue;
      if (rows.length >= limits.rows) return tooLarge("events in its window");
      rows.push({
        uid: event.uid, recurrence_id: event.recurrenceId?.value ?? (repeats ? o.civil : null),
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
