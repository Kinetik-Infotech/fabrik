// fabrik's own calendars: an event as the database gives it, its occurrences in a window, and an iCalendar file's
// events in the shape fabrik imports. A repeating event is expanded here, by recurrence.ts, in the event's own zone, and
// a changed or cancelled occurrence, stored as its own row with the series' uid and a recurrence_id, takes the place of
// the occurrence it changes.

import { normaliseInstant } from "./instant.ts";
import { type IcalAttendee, type IcalDateTime, type IcalEvent, type IcalProperty, parseIcal, parseLine, toAttendee } from "./parse.ts";
import { expandSeries } from "./recurrence.ts";

/** A person on an event, as fabrik keeps them. role, partstat and rsvp are an attendee's. */
export type EventPerson = { email: string; name?: string; role?: string; partstat?: string; rsvp?: boolean; replied_at?: string };
export type EventAlarm = { action: string; trigger: string; description?: string };

/** One event as fabrik_calendar_events and fabrik_calendar_event give it. Each *_local is the wall clock in tzid, as
 * RFC 5545 writes it: YYYYMMDDTHHMMSS, or YYYYMMDD for an all-day event. */
export type StoredEvent = {
  event_id: string; calendar_id: string; uid: string; recurrence_id: string | null; recurrence_local: string | null;
  sequence: number; summary: string; description: string | null; location: string | null; url: string | null; categories: string[];
  dtstart: string; dtstart_local: string; dtend: string | null; dtend_local: string | null; duration_seconds: number | null;
  tzid: string; all_day: boolean; rrule: string | null; rdate: string[]; rdate_local: string[]; exdate: string[]; exdate_local: string[];
  status: "confirmed" | "tentative" | "cancelled"; transp: "busy" | "free"; organizer: EventPerson | null; attendees: EventPerson[];
  alarms: EventAlarm[]; created: string | null; last_modified: string | null; imported_from: string | null;
};
export type StoredCalendar = { calendar_id: string; name: string; colour: string | null; tzid: string; own: boolean; scope_name: string | null; changes: boolean; feed_on: boolean };

/** One occurrence in a window, as the calendar tool, the card and Slack give it. start_local is the event's own clock;
 * recurrence_id names the occurrence to change or cancel. calendars names each calendar that holds it. */
export type Occurrence = {
  uid: string; recurrence_id: string | null; repeats: boolean; calendar_id: string; calendars: string[];
  start: string; end: string; start_local: string; end_local: string; tzid: string; all_day: boolean;
  summary: string; location: string | null; description: string | null; url: string | null; status: string; transp: string;
  organizer: EventPerson | null; attendees: EventPerson[]; changed: boolean;
};

const DAY_MS = 86_400_000;

const at = (value: string | null, tzid: string, day: boolean): IcalDateTime | null =>
  value ? { value, tzid, isDate: day, isUtc: false } : null;

/** An ISO date-time with no offset, from RFC 5545's wall clock: 20261214T110000 is 2026-12-14T11:00:00. */
export function isoLocal(v: string): string {
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/);
  if (!m) return v;
  return m[4] ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : `${m[1]}-${m[2]}-${m[3]}`;
}

const person = (p: EventPerson): IcalAttendee => ({ name: p.name ?? null, email: p.email, status: p.partstat ?? null, role: p.role ?? null, rsvp: p.rsvp ?? null });

/** A stored event as parse.ts gives an event, so recurrence.ts expands it and write.ts writes it. */
export function toIcal(e: StoredEvent): IcalEvent {
  return {
    uid: e.uid, summary: e.summary, description: e.description, location: e.location,
    start: at(e.dtstart_local, e.tzid, e.all_day)!, end: at(e.dtend_local, e.tzid, e.all_day),
    duration: e.duration_seconds === null || e.duration_seconds === undefined ? null : `PT${e.duration_seconds}S`,
    allDay: e.all_day, rrule: e.rrule,
    exdates: (e.exdate_local ?? []).map((v) => at(v, e.tzid, e.all_day)!), rdates: (e.rdate_local ?? []).map((v) => at(v, e.tzid, e.all_day)!),
    recurrenceId: at(e.recurrence_local, e.tzid, e.all_day), status: e.status.toUpperCase(), transparent: e.transp === "free",
    sequence: e.sequence, attendees: (e.attendees ?? []).map(person), organiser: e.organizer ? person(e.organizer) : null,
    conferenceUrl: null, url: e.url, categories: e.categories ?? [], alarms: (e.alarms ?? []).map((a) => ({ action: a.action, trigger: a.trigger, description: a.description ?? null })),
    created: e.created, lastModified: e.last_modified, stamp: e.last_modified,
  };
}

/** How long one occurrence of the event lasts, in milliseconds: its end, its duration, or a day for an all-day one. */
export function spanOf(e: StoredEvent): number {
  if (e.dtend) return Math.max(0, Date.parse(e.dtend) - Date.parse(e.dtstart));
  if (e.duration_seconds !== null && e.duration_seconds !== undefined) return Math.max(0, e.duration_seconds * 1000);
  return e.all_day ? DAY_MS : 0;
}

/** One wall-clock formatter for each zone, kept: making one is slow, and a feed or an answer reads thousands of times. */
const clocks = new Map<string, Intl.DateTimeFormat>();
function clockOf(zone: string): Intl.DateTimeFormat {
  let f = clocks.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    clocks.set(zone, f);
  }
  return f;
}
const partsAt = (ms: number, zone: string) => Object.fromEntries(clockOf(zone).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));

/** The zone's offset from UTC at an instant, in minutes. */
export function offsetAt(ms: number, zone: string): number {
  const p = partsAt(ms, zone);
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000) / 60_000);
}

/** A date written YYYY-MM-DD, n days on. */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** The instant a day begins in a zone: midnight there of a date written YYYY-MM-DD, in milliseconds. */
export function midnightIn(date: string, zone: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d);
  return wall - offsetAt(wall - offsetAt(wall, zone) * 60_000, zone) * 60_000;
}

/** The date in a zone at an instant, written YYYY-MM-DD. */
export function dateIn(ms: number, zone: string): string {
  const p = partsAt(ms, zone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** The wall clock in zone of an instant, as an ISO date-time with no offset, or its date for an all-day event. */
export function wallClock(iso: string, zone: string, day: boolean): string {
  const p = partsAt(Date.parse(iso), zone);
  return day ? `${p.year}-${p.month}-${p.day}` : `${p.year}-${p.month}-${p.day}T${String(+p.hour % 24).padStart(2, "0")}:${p.minute}:${p.second}`;
}

/**
 * Every occurrence of events that is on from `from` until `to`, earliest first. A series gives each of its occurrences,
 * less its exdates and with its rdates; a changed occurrence stands in place of the one it changes, wherever it moved
 * to; a cancelled event or occurrence is left out. One event two calendars or two copies both hold, by its summary and
 * start, is one occurrence naming each calendar. problems names a series that could not be expanded, and one capped at `cap` occurrences.
 */
export function occurrencesBetween(events: StoredEvent[], calendars: { calendar_id: string; name: string }[], from: string, to: string,
  cap = 2000): { occurrences: Occurrence[]; problems: string[] } {
  const named = new Map(calendars.map((c) => [c.calendar_id, c.name]));
  const lo = Date.parse(from), hi = Date.parse(to);
  const problems: string[] = [];
  const out: Occurrence[] = [];
  const groups = new Map<string, StoredEvent[]>();
  for (const e of events) {
    const k = `${e.calendar_id}|${e.uid}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const emit = (e: StoredEvent, startIso: string, recurrence: string | null, repeats: boolean, changed: boolean) => {
    const span = spanOf(e);
    const s = Date.parse(startIso), end = s + span;
    if (s >= hi || (end <= lo && !(span === 0 && s >= lo))) return;
    out.push({
      uid: e.uid, recurrence_id: recurrence, repeats, calendar_id: e.calendar_id, calendars: [named.get(e.calendar_id) ?? e.calendar_id],
      start: new Date(s).toISOString(), end: new Date(end).toISOString(), start_local: wallClock(startIso, e.tzid, e.all_day),
      end_local: wallClock(new Date(e.all_day ? end - DAY_MS : end).toISOString(), e.tzid, e.all_day), tzid: e.tzid, all_day: e.all_day,
      summary: e.summary, location: e.location, description: e.description, url: e.url, status: e.status, transp: e.transp,
      organizer: e.organizer, attendees: e.attendees ?? [], changed,
    });
  };
  for (const group of groups.values()) {
    const master = group.find((e) => e.recurrence_id === null);
    const overrides = group.filter((e) => e.recurrence_id !== null);
    if (!master) continue;
    const series = Boolean(master.rrule) || (master.rdate ?? []).length > 0;
    if (!series) {
      if (master.status !== "cancelled") emit(master, master.dtstart, null, false, false);
      continue;
    }
    if (master.status === "cancelled") continue;
    const moved = new Set(overrides.map((o) => o.recurrence_local));
    // An occurrence that began before the window and is still on in it counts too.
    const got = expandSeries(toIcal(master), { from: new Date(lo - spanOf(master)).toISOString(), to, zone: master.tzid, cap });
    if (got.problem) { problems.push(`"${master.summary || master.uid}" repeats by a rule fabrik can't expand: ${got.problem}`); emit(master, master.dtstart, null, true, false); continue; }
    if (got.capped) problems.push(`"${master.summary || master.uid}" repeats more often than one answer gives: the first ${got.occurrences.length} are given`);
    for (const o of got.occurrences) if (!moved.has(o.civil)) emit(master, o.start, isoLocal(o.civil), true, false);
    for (const o of overrides) if (o.status !== "cancelled") emit(o, o.dtstart, isoLocal(o.recurrence_local!), true, true);
  }
  out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.summary.localeCompare(b.summary));
  // One event two calendars both hold is given once, naming both.
  const merged: Occurrence[] = [];
  const seen = new Map<string, Occurrence>();
  for (const o of out) {
    const k = `${o.summary.trim().toLowerCase()}|${o.start}`;
    const had = seen.get(k);
    if (had && (had.calendar_id !== o.calendar_id || had.uid !== o.uid)) {
      for (const c of o.calendars) if (!had.calendars.includes(c)) had.calendars.push(c);
      if (!had.location && o.location) had.location = o.location;
      for (const p of o.attendees) if (!had.attendees.some((x) => x.email === p.email)) had.attendees.push(p);
      continue;
    }
    seen.set(k, o);
    merged.push(o);
  }
  return { occurrences: merged, problems };
}

// ---- Importing ----

/** One event in the shape fabrik_events_import takes. */
export type ImportEvent = Record<string, unknown> & { uid: string };

/** A date or date-time as written, as event_instant reads it: 2026-12-14, 2026-12-14T11:00:00, or with Z. */
function written(d: IcalDateTime): string {
  const iso = isoLocal(d.value.replace(/Z$/, ""));
  return d.isUtc && !d.isDate ? `${iso}Z` : iso;
}

/** RFC 5545's CREATED or LAST-MODIFIED, in UTC, as an ISO time, or null. */
function stampOf(v: string | null): string | null {
  if (!v) return null;
  const m = v.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null;
}

/** A zone Intl knows, or null: Windows names such as "GMT Standard Time" are not ones it does. */
function knownZone(z: string | null): string | null {
  if (!z) return null;
  try { new Intl.DateTimeFormat("en-GB", { timeZone: z }); return z; } catch { return null; }
}

const peopleOf = (p: IcalAttendee) => (p.email ? { email: p.email, ...(p.name && p.name.toLowerCase() !== p.email ? { name: p.name } : {}) } : null);

/** An iCalendar file's events as fabrik imports them, each by its uid and, for a changed occurrence, its
 * recurrence_id. A start in a zone fabrik doesn't know is read in the file's own zone, else `zone`. */
export function importFromIcal(text: string, source: string, zone = "UTC"): { events: ImportEvent[]; problems: string[]; name: string | null } {
  const parsed = parseIcal(text);
  const fallback = knownZone(parsed.zone) ?? zone;
  const problems = [...parsed.problems];
  const events: ImportEvent[] = [];
  for (const e of parsed.events) {
    const startZone = e.start.isUtc ? "UTC" : (knownZone(e.start.tzid) ?? fallback);
    if (e.start.tzid && !e.start.isUtc && !knownZone(e.start.tzid)) problems.push(`"${e.summary || e.uid}" names the zone ${e.start.tzid}, which fabrik doesn't know; it is read in ${fallback}`);
    events.push({
      uid: e.uid, imported_from: source, sequence: e.sequence, summary: e.summary, description: e.description, location: e.location,
      url: e.url, categories: e.categories, tzid: startZone, all_day: e.allDay,
      dtstart: written(e.start), ...(e.end ? { dtend: written(e.end) } : {}), ...(!e.end && e.duration ? { duration: e.duration.replace(/^\+/, "") } : {}),
      ...(e.recurrenceId ? { recurrence_id: written(e.recurrenceId) } : {}),
      ...(e.rrule && !e.recurrenceId ? { rrule: e.rrule } : {}),
      rdate: e.recurrenceId ? [] : e.rdates.filter((d) => !/\//.test(d.value)).map(written), exdate: e.recurrenceId ? [] : e.exdates.map(written),
      status: (e.status ?? "CONFIRMED").toLowerCase() === "cancelled" ? "cancelled" : (e.status ?? "").toLowerCase() === "tentative" ? "tentative" : "confirmed",
      transp: e.transparent ? "free" : "busy",
      organizer: e.organiser ? peopleOf(e.organiser) : null,
      attendees: e.attendees.map((a) => a.email ? { ...peopleOf(a), ...(a.role && ["CHAIR", "REQ-PARTICIPANT", "OPT-PARTICIPANT", "NON-PARTICIPANT"].includes(a.role) ? { role: a.role } : {}),
        ...(a.status && ["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE", "DELEGATED"].includes(a.status) ? { partstat: a.status } : {}), ...(a.rsvp !== null ? { rsvp: a.rsvp } : {}) } : null)
        .filter((a) => a !== null),
      alarms: e.alarms.filter((a) => ["DISPLAY", "EMAIL", "AUDIO"].includes(a.action)).slice(0, 20)
        .map((a) => ({ action: a.action, trigger: a.trigger, ...(a.description ? { description: a.description } : {}) })),
      created: stampOf(e.created), last_modified: stampOf(e.lastModified) ?? stampOf(e.stamp),
    });
  }
  return { events, problems, name: parsed.name };
}

/** A row of a calendar copied through a connector, as Google Calendar's API gives it, or a feed's copied row, as an
 * event fabrik imports. A row with no start gives null. */
export function importFromRow(row: Record<string, unknown>, source: string, zone = "UTC"): ImportEvent | null {
  const parsed = (v: unknown): unknown => {
    if (typeof v !== "string") return v;
    const t = v.trim();
    if (!(t.startsWith("{") || t.startsWith("["))) return v;
    try { return JSON.parse(t); } catch { return v; }
  };
  const when = (v: unknown): { at: string | null; day: boolean; zone: string | null } => {
    const o = parsed(v);
    if (o && typeof o === "object") {
      const r = o as Record<string, unknown>;
      if (r.dateTime) return { at: String(r.dateTime), day: false, zone: knownZone(r.timeZone ? String(r.timeZone) : null) };
      if (r.date) return { at: String(r.date), day: true, zone: knownZone(r.timeZone ? String(r.timeZone) : null) };
      return { at: null, day: false, zone: null };
    }
    if (typeof o === "string" && o) return { at: o, day: /^\d{4}-\d{2}-\d{2}$/.test(o), zone: null };
    return { at: null, day: false, zone: null };
  };
  const s = when(row.start), e = when(row.end);
  if (!s.at) return null;
  const text = (v: unknown) => v === null || v === undefined || v === "" ? null : String(v);
  const who = (p: unknown): EventPerson | null => {
    const o = parsed(p);
    if (o && typeof o === "object") {
      const r = o as Record<string, unknown>;
      const email = text(r.email)?.toLowerCase();
      if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
      const name = text(r.name) ?? text(r.displayName);
      const status = String(r.status ?? r.responseStatus ?? "").toUpperCase();
      const partstat = ({ ACCEPTED: "ACCEPTED", DECLINED: "DECLINED", TENTATIVE: "TENTATIVE", NEEDSACTION: "NEEDS-ACTION", "NEEDS-ACTION": "NEEDS-ACTION" } as Record<string, string>)[status];
      return { email, ...(name ? { name } : {}), ...(partstat ? { partstat } : {}) };
    }
    return null;
  };
  const people = parsed(row.attendees);
  const status = String(row.status ?? "").toLowerCase();
  const updated = text(row.updated) ?? text(row.last_modified);
  const all_day = row.all_day === true || s.day;
  return {
    uid: text(row.key) ?? text(row.iCalUID) ?? text(row.id) ?? text(row.uid) ?? `${source}:${s.at}:${text(row.summary) ?? ""}`,
    imported_from: source, summary: text(row.summary) ?? "", location: text(row.location), description: text(row.description),
    tzid: s.zone ?? zone, all_day, dtstart: all_day ? s.at.slice(0, 10) : s.at, ...(e.at ? { dtend: all_day ? e.at.slice(0, 10) : e.at } : {}),
    status: status === "cancelled" ? "cancelled" : status === "tentative" ? "tentative" : "confirmed",
    transp: String(row.transparency ?? "").toLowerCase() === "transparent" || row.transparent === true ? "free" : "busy",
    organizer: who(row.organizer ?? row.organiser), attendees: Array.isArray(people) ? people.map(who).filter((p) => p !== null) : [],
    ...(updated && !Number.isNaN(Date.parse(updated)) ? { last_modified: new Date(Date.parse(updated)).toISOString() } : {}),
    sequence: Number.isFinite(Number(row.sequence)) ? Math.max(0, Math.trunc(Number(row.sequence))) : 0,
  };
}

// ---- Replies ----

/** One attendee's answer to an invitation, from a METHOD:REPLY calendar. */
export type Reply = { uid: string; recurrence_id: string | null; email: string; partstat: string; sequence: number; stamp: string | null; organizer: string | null };

/** The replies a calendar file carries, as RFC 5546 writes a REPLY: one ATTENDEE each, the person answering. A reply
 * needs no DTSTART, which parse.ts asks of an event, so its lines are read here. A file that isn't METHOD:REPLY gives
 * none. */
export function repliesOf(text: string): Reply[] {
  const lines = text.replace(/\r\n[ \t]|\n[ \t]|\r[ \t]/g, "").split(/\r\n|\n|\r/).map((l) => l.trim()).filter(Boolean);
  const props = lines.map(parseLine);
  let depth = 0, method: string | null = null, zone: string | null = null;
  const blocks: IcalProperty[][] = [];
  let current: IcalProperty[] | null = null;
  for (let i = 0; i < lines.length; i++) {
    const upper = lines[i].toUpperCase();
    if (upper.startsWith("BEGIN:")) { depth++; if (upper === "BEGIN:VEVENT" && depth === 2) current = []; continue; }
    if (upper.startsWith("END:")) { if (upper === "END:VEVENT" && current && depth === 2) { blocks.push(current); current = null; } depth--; continue; }
    const p = props[i];
    if (!p) continue;
    if (depth === 1 && p.name === "METHOD") method = p.value.trim().toUpperCase();
    else if (depth === 1 && p.name === "X-WR-TIMEZONE") zone = p.value.trim();
    else if (depth === 2 && current) current.push(p);
  }
  if (method !== "REPLY") return [];
  const out: Reply[] = [];
  for (const b of blocks) {
    const one = (n: string) => b.find((p) => p.name === n);
    const attendees = b.filter((p) => p.name === "ATTENDEE").map(toAttendee);
    const uid = one("UID")?.value.trim();
    if (!uid || attendees.length !== 1 || !attendees[0].email || !attendees[0].status) continue;
    let rid: string | null = null;
    const r = one("RECURRENCE-ID");
    if (r) {
      const v = r.value.trim(), utc = v.endsWith("Z");
      const z = utc ? "UTC" : (knownZone(r.params.TZID ?? null) ?? knownZone(zone) ?? "UTC");
      try { rid = normaliseInstant(utc ? `${isoLocal(v.replace(/Z$/, ""))}Z` : isoLocal(v), z); } catch { continue; }
    }
    const seq = Number.parseInt(one("SEQUENCE")?.value.trim() ?? "0", 10);
    out.push({ uid, recurrence_id: rid, email: attendees[0].email, partstat: attendees[0].status, sequence: Number.isFinite(seq) ? seq : 0,
      stamp: stampOf(one("DTSTAMP")?.value.trim() ?? null), organizer: one("ORGANIZER") ? toAttendee(one("ORGANIZER")!).email : null });
  }
  return out;
}
