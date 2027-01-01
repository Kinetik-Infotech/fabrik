import { normaliseInstant, offsetMsAt, wallAt, zoneNamed } from "./instant.ts";
import { type IcalAttendee, type IcalDateTime, type IcalEvent, type IcalProperty, parseIcal, parseLine, toAttendee, toDateTime } from "./parse.ts";
import { expandSeries, SPENT } from "./recurrence.ts";

export type EventPerson = { email: string; name?: string; role?: string; partstat?: string; rsvp?: boolean; replied_at?: string; answers?: Record<string, { partstat: string; replied_at: string }> };

export function answersAt(people: EventPerson[] | null, at: string | null): EventPerson[] {
  const key = at === null ? null : new Date(at).toISOString().replace(/\.\d{3}/, "");
  return (people ?? []).map(({ answers, ...p }) => key !== null && answers?.[key] ? { ...p, ...answers[key] } : p);
}

export type EventAlarm = { action: string; trigger: string; description?: string };

export type StoredEvent = {
  event_id: string; calendar_id: string; uid: string; recurrence_id: string | null; recurrence_local: string | null;
  sequence: number; summary: string; description: string | null; location: string | null; url: string | null; categories: string[];
  dtstart: string; dtstart_local: string; dtend: string | null; dtend_local: string | null; duration_seconds: number | null;
  tzid: string; all_day: boolean; rrule: string | null; rdate: string[]; rdate_local: string[]; exdate: string[]; exdate_local: string[];
  status: "confirmed" | "tentative" | "cancelled"; transp: "busy" | "free"; organizer: EventPerson | null; attendees: EventPerson[];
  alarms: EventAlarm[]; created: string | null; last_modified: string | null; imported_from: string | null;
};
export type StoredCalendar = { calendar_id: string; name: string; colour: string | null; tzid: string; own: boolean; scope_name: string | null; changes: boolean; feed_on: boolean };

export type Occurrence = {
  uid: string; recurrence_id: string | null; repeats: boolean; calendar_id: string; calendars: string[]; held: { event_id: string; calendar_id: string; uid: string }[];
  start: string; end: string; start_local: string; end_local: string; tzid: string; all_day: boolean;
  summary: string; location: string | null; description: string | null; url: string | null; status: string; transp: string;
  organizer: EventPerson | null; attendees: EventPerson[]; changed: boolean;
};

const DAY_MS = 86_400_000;

const at = (value: string | null, tzid: string, day: boolean): IcalDateTime | null =>
  value ? { value, tzid, isDate: day, isUtc: false } : null;

export function isoLocal(v: string): string {
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/);
  if (!m) return v;
  return m[4] ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}` : `${m[1]}-${m[2]}-${m[3]}`;
}

const person = (p: EventPerson): IcalAttendee => ({ name: p.name ?? null, email: p.email, status: p.partstat ?? null, role: p.role ?? null, rsvp: p.rsvp ?? null });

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

export function spanOf(e: StoredEvent): number {
  if (e.dtend) return Math.max(0, Date.parse(e.dtend) - Date.parse(e.dtstart));
  if (e.duration_seconds !== null && e.duration_seconds !== undefined) return Math.max(0, e.duration_seconds * 1000);
  return e.all_day ? DAY_MS : 0;
}

export function daysOf(e: StoredEvent): number {
  const day = (v: string) => Date.parse(`${isoLocal(v).slice(0, 10)}T00:00:00Z`) / DAY_MS;
  return Math.max(1, e.dtend_local ? day(e.dtend_local) - day(e.dtstart_local) : Math.ceil((e.duration_seconds ?? 0) / 86_400));
}

export const offsetAt = (ms: number, zone: string): number => Math.round(offsetMsAt(ms, zone) / 60_000);

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function midnightIn(date: string, zone: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const wall = Date.UTC(y, m - 1, d);
  return wall - offsetAt(wall - offsetAt(wall, zone) * 60_000, zone) * 60_000;
}

export const dateIn = (ms: number, zone: string): string => wallAt(ms, zone).slice(0, 10);

export function wallClock(iso: string, zone: string, day: boolean): string {
  const at = wallAt(Date.parse(iso), zone);
  return day ? at.slice(0, 10) : at;
}

export const originalAt = (e: StoredEvent, series: StoredEvent | undefined): string =>
  wallClock(e.recurrence_id!, (series ?? e).tzid, (series ?? e).all_day).replace(/[-:]/g, "");

export const MOST_WORK = 30_000;

export function occurrencesBetween(events: StoredEvent[], calendars: { calendar_id: string; name: string; changes?: boolean }[], from: string, to: string,
  cap = 2000, work = { left: MOST_WORK }, words: string[] = []): { occurrences: Occurrence[]; problems: string[]; unread: number } {
  const named = new Map(calendars.map((c) => [c.calendar_id, c.name]));
  const changes = new Set(calendars.filter((c) => c.changes).map((c) => c.calendar_id));
  const lo = Date.parse(from), hi = Date.parse(to);
  const problems: string[] = [];
  let unread = 0;
  const out: Occurrence[] = [];
  const copiedFrom = new WeakMap<Occurrence, { calendar_id: string; source: string | null }[]>();
  const groups = new Map<string, StoredEvent[]>();
  for (const e of events) {
    const k = `${e.calendar_id}|${e.uid}`;
    const group = groups.get(k);
    if (group) group.push(e); else groups.set(k, [e]);
  }
  const emit = (e: StoredEvent, startIso: string, recurrence: string | null, repeats: boolean, changed: boolean) => {
    const s = Date.parse(startIso), first = dateIn(s, e.tzid), days = e.all_day ? daysOf(e) : 0;
    const end = e.all_day ? midnightIn(addDays(first, days), e.tzid) : s + spanOf(e), span = end - s;
    if (s >= hi || (end <= lo && !(span === 0 && s >= lo))) return;
    const made: Occurrence = {
      uid: e.uid, recurrence_id: recurrence, repeats, calendar_id: e.calendar_id, calendars: [named.get(e.calendar_id) ?? e.calendar_id],
      held: [{ event_id: e.event_id, calendar_id: e.calendar_id, uid: e.uid }],
      start: new Date(s).toISOString(), end: new Date(end).toISOString(), start_local: wallClock(startIso, e.tzid, e.all_day),
      end_local: e.all_day ? addDays(first, days - 1) : wallClock(new Date(end).toISOString(), e.tzid, false), tzid: e.tzid, all_day: e.all_day,
      summary: e.summary, location: e.location, description: e.description, url: e.url, status: e.status, transp: e.transp,
      organizer: e.organizer, attendees: answersAt(e.attendees, repeats && recurrence !== null ? e.recurrence_id ?? startIso : null), changed,
    };
    copiedFrom.set(made, [{ calendar_id: e.calendar_id, source: e.imported_from ?? null }]);
    out.push(made);
  };
  const readGroup = (group: StoredEvent[]) => {
    const master = group.find((e) => e.recurrence_id === null);
    const overrides = group.filter((e) => e.recurrence_id !== null);
    if (!master || master.status === "cancelled") return;
    if (!master.rrule && !(master.rdate ?? []).length) return emit(master, master.dtstart, null, false, false);
    const named = (iso: string) => wallClock(iso, master.tzid, master.all_day);
    const which = (iso: string) => master.all_day ? named(iso) : String(Date.parse(iso));
    const moved = new Set(overrides.map((o) => which(o.recurrence_id!)));
    const got = expandSeries(toIcal(master), { from: new Date(lo - spanOf(master) - (master.all_day ? DAY_MS : 0)).toISOString(), to, zone: master.tzid, cap, work });
    if (got.problem === SPENT) { unread++; return; }
    if (got.problem) { problems.push(`"${master.summary || master.uid}" repeats by a rule fabrik can't expand: ${got.problem}`); emit(master, master.dtstart, null, true, false); }
    if (got.capped) problems.push(`"${master.summary || master.uid}" repeats more often than one answer gives: the first ${got.occurrences.length} are given`);
    for (const o of got.occurrences) if (!moved.has(which(o.start))) emit(master, o.start, isoLocal(o.civil), true, false);
    for (const o of overrides) if (o.status !== "cancelled") emit(o, o.dtstart, named(o.recurrence_id!), true, true);
  };
  for (const group of groups.values()) {
    const had = out.length;
    try { readGroup(group); } catch {
      out.length = had;
      problems.push(`"${group[0].summary || group[0].uid}" is left out: its zone or its dates can't be read`);
    }
  }
  if (words.length) {
    const holds = (o: Occurrence) => { const t = [o.summary, o.location, o.description, JSON.stringify([o.attendees, o.organizer])].join(" ").toLowerCase(); return words.every((w) => t.includes(w.toLowerCase())); };
    out.splice(0, out.length, ...out.filter(holds));
  }
  out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.summary.localeCompare(b.summary));
  const merged: Occurrence[] = [];
  const seen = new Map<string, Occurrence[]>();
  for (const o of out) {
    const k = `${o.summary.trim().toLowerCase()}|${o.start}|${o.end}`;
    const alike = seen.get(k) ?? [], mine = copiedFrom.get(o)![0];
    const had = alike.find((h) => {
      const theirs = copiedFrom.get(h)!.filter((c) => c.calendar_id === o.calendar_id);
      return !theirs.length || (mine.source !== null && theirs.every((c) => c.source !== null && c.source !== mine.source));
    });
    if (had) {
      if (!changes.has(had.calendar_id) && changes.has(o.calendar_id)) {
        Object.assign(had, { uid: o.uid, recurrence_id: o.recurrence_id, repeats: o.repeats, changed: o.changed, calendar_id: o.calendar_id });
      }
      for (const c of o.calendars) if (!had.calendars.includes(c)) had.calendars.push(c);
      had.held.push(...o.held);
      copiedFrom.get(had)!.push(mine);
      if (!had.location && o.location) had.location = o.location;
      for (const p of o.attendees) if (!had.attendees.some((x) => x.email === p.email)) had.attendees.push(p);
      continue;
    }
    if (alike.length) alike.push(o); else seen.set(k, [o]);
    merged.push(o);
  }
  return { occurrences: merged, problems, unread };
}


export type ImportEvent = Record<string, unknown> & { uid: string };

const ADDRESS = /^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/;
const isAddress = (v: string | null | undefined): v is string => Boolean(v) && v!.length <= 320 && ADDRESS.test(v!);
const LENGTH = /^P(?=\d|T\d)(?:\d+W)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?)?$/;
const clean = (v: string, most = 65_536) => v.replaceAll("\u0000", "").slice(0, most).replace(/[\ud800-\udbff]$/, "");
const cleanOr = (v: string | null, most?: number) => v === null ? null : clean(v, most);
const count = (v: unknown) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) ? Math.min(2_147_483_647, Math.max(0, n)) : 0; };

const localOf = (d: IcalDateTime) => isoLocal(d.value.replace(/Z$/, ""));

function instantIn(d: IcalDateTime, zone: string): string | null {
  const local = localOf(d);
  try { return normaliseInstant(d.isDate ? `${local.slice(0, 10)}T00:00:00` : d.isUtc ? `${local}Z` : local, d.isUtc ? "UTC" : d.isDate ? zone : zoneNamed(d.tzid) ?? zone); } catch { return null; }
}

function written(d: IcalDateTime, zone: string, day: boolean): string {
  const local = localOf(d);
  if (day) return local.slice(0, 10);
  if (d.isDate) return local;
  if (d.isUtc) return `${local}Z`;
  return (zoneNamed(d.tzid) ?? zone) === zone ? local : instantIn(d, zone) ?? local;
}

function stampOf(v: string | null): string | null {
  const m = v?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  const iso = m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : null;
  return iso && !Number.isNaN(Date.parse(iso)) ? iso : null;
}

const peopleOf = (p: IcalAttendee) => {
  const email = p.email ? clean(p.email) : "";
  if (!isAddress(email)) return null;
  const name = p.name ? clean(p.name, 200).trim() : "";
  return { email, ...(name && name.toLowerCase() !== email ? { name } : {}) };
};

export function importFromIcal(text: string, source: string, zone = "UTC"): { events: ImportEvent[]; problems: string[]; name: string | null } {
  const parsed = parseIcal(text);
  const fallback = zoneNamed(parsed.zone) ?? zone;
  const problems = [...parsed.problems];
  const zoneOf = (d: IcalDateTime) => d.isUtc ? "UTC" : (zoneNamed(d.tzid) ?? fallback);
  const series = new Map(parsed.events.filter((e) => !e.recurrenceId).map((e) => [e.uid, zoneOf(e.start)]));
  const events = new Map<string, ImportEvent>();
  for (const e of parsed.events) {
    const startZone = zoneOf(e.start);
    if (e.start.tzid && !e.start.isUtc && !zoneNamed(e.start.tzid)) problems.push(`"${e.summary || e.uid}" names the zone ${e.start.tzid}, which fabrik doesn't know; it is read in ${fallback}`);
    const url = e.url && e.url.length <= 2000 && !/\s/.test(e.url) ? clean(e.url) : null;
    const length = !e.end && e.duration ? e.duration.replace(/^\+/, "") : null;
    const attendees = e.attendees.flatMap((a) => {
      const p = peopleOf(a);
      return p ? [{ ...p, ...(a.role && ["CHAIR", "REQ-PARTICIPANT", "OPT-PARTICIPANT", "NON-PARTICIPANT"].includes(a.role) ? { role: a.role } : {}),
        ...(a.status && ["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE", "DELEGATED"].includes(a.status) ? { partstat: a.status } : {}), ...(a.rsvp !== null ? { rsvp: a.rsvp } : {}) }] : [];
    });
    if (attendees.length > 200) problems.push(`"${e.summary || e.uid}" has ${attendees.length} people, and the first 200 are kept`);
    const recurrence = e.recurrenceId ? instantIn(e.recurrenceId, series.get(e.uid) ?? startZone) ?? localOf(e.recurrenceId) : null;
    const made: ImportEvent = {
      uid: clean(e.uid), imported_from: source, sequence: count(e.sequence), summary: clean(e.summary, 1000), description: cleanOr(e.description), location: cleanOr(e.location, 1000),
      url, categories: e.categories.map((c) => clean(c, 100)).slice(0, 50), tzid: startZone, all_day: e.allDay,
      dtstart: written(e.start, startZone, e.allDay), ...(e.end ? { dtend: written(e.end, startZone, e.allDay) } : {}), ...(length && LENGTH.test(length) ? { duration: length } : {}),
      ...(recurrence ? { recurrence_id: recurrence } : {}),
      ...(e.rrule && !recurrence ? { rrule: clean(e.rrule) } : {}),
      rdate: recurrence ? [] : e.rdates.filter((d) => !/\//.test(d.value)).map((d) => written(d, startZone, e.allDay)), exdate: recurrence ? [] : e.exdates.map((d) => written(d, startZone, e.allDay)),
      status: (e.status ?? "CONFIRMED").toLowerCase() === "cancelled" ? "cancelled" : (e.status ?? "").toLowerCase() === "tentative" ? "tentative" : "confirmed",
      transp: e.transparent ? "free" : "busy",
      organizer: e.organiser ? peopleOf(e.organiser) : null, attendees: attendees.slice(0, 200),
      alarms: e.alarms.map((a) => ({ ...a, trigger: a.trigger.replace(/^\+/, "") }))
        .filter((a) => ["DISPLAY", "EMAIL", "AUDIO"].includes(a.action) && (LENGTH.test(a.trigger.replace(/^-/, "")) || stampOf(a.trigger) !== null)).slice(0, 20)
        .map((a) => ({ action: a.action, trigger: a.trigger, ...(a.description ? { description: clean(a.description, 1000) } : {}) })),
      created: stampOf(e.created), last_modified: stampOf(e.lastModified) ?? stampOf(e.stamp),
    };
    const key = `${made.uid}|${recurrence ?? ""}`, had = events.get(key);
    const older = had && (Number(had.sequence) > Number(made.sequence) || (had.sequence === made.sequence && String(had.last_modified ?? "") > String(made.last_modified ?? "")));
    if (!older) events.set(key, made);
  }
  return { events: [...events.values()], problems, name: parsed.name === null ? null : clean(parsed.name, 200) };
}

export function wholeSeries(events: ImportEvent[], most: number): ImportEvent[] {
  const groups = new Map<string, ImportEvent[]>();
  for (const e of events) { const g = groups.get(e.uid); if (g) g.push(e); else groups.set(e.uid, [e]); }
  const kept: ImportEvent[] = [];
  for (const g of groups.values()) {
    if (kept.length + g.length > most) continue;
    kept.push(...g);
  }
  return kept.sort((a, b) => Number(Boolean(a.recurrence_id)) - Number(Boolean(b.recurrence_id)));
}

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
      if (r.dateTime) return { at: String(r.dateTime), day: false, zone: zoneNamed(r.timeZone ? String(r.timeZone) : null) };
      if (r.date) return { at: String(r.date), day: true, zone: zoneNamed(r.timeZone ? String(r.timeZone) : null) };
      return { at: null, day: false, zone: null };
    }
    if (typeof o === "string" && o) return { at: o, day: /^\d{4}-\d{2}-\d{2}$/.test(o), zone: null };
    return { at: null, day: false, zone: null };
  };
  const original = when(row.originalStartTime), base = row.recurringEventId ? String(row.recurringEventId) : null;
  const given = when(row.start), s = given.at ? given : original, e = when(row.end);
  if (!s.at) return null;
  const text = (v: unknown, most?: number) => v === null || v === undefined || v === "" ? null : clean(String(v), most);
  const who = (p: unknown): EventPerson | null => {
    const o = parsed(p);
    if (o && typeof o === "object") {
      const r = o as Record<string, unknown>;
      const email = text(r.email)?.toLowerCase();
      if (!isAddress(email)) return null;
      const name = text(r.name, 200)?.trim() || text(r.displayName, 200)?.trim();
      const status = String(r.status ?? r.responseStatus ?? "").toUpperCase();
      const partstat = ({ ACCEPTED: "ACCEPTED", DECLINED: "DECLINED", TENTATIVE: "TENTATIVE", NEEDSACTION: "NEEDS-ACTION", "NEEDS-ACTION": "NEEDS-ACTION" } as Record<string, string>)[status];
      return { email, ...(name ? { name } : {}), ...(partstat ? { partstat } : {}) };
    }
    return null;
  };
  const people = parsed(row.attendees);
  const status = String(row.status ?? "").toLowerCase();
  const updated = text(row.updated) ?? text(row.last_modified);
  const all_day = row.all_day === true || s.day, tzid = s.zone ?? zone;
  const lines = parsed(row.recurrence), rules = (Array.isArray(lines) ? lines : typeof lines === "string" ? lines.split(/\r?\n/) : []).map((l) => parseLine(String(l))).filter((p) => p !== null);
  const listed = (name: string) => rules.filter((p) => p.name === name).flatMap((p) => p.value.split(",").map((v) => v.trim()).filter((v) => v && !v.includes("/")).map((v) => written(toDateTime(p, v), tzid, all_day)));
  const rrule = rules.find((p) => p.name === "RRULE")?.value.trim();
  let recurrence: string | null = null;
  if (base && original.at) try { recurrence = normaliseInstant(original.day ? `${original.at.slice(0, 10)}T00:00:00` : original.at, original.zone ?? tzid); } catch { recurrence = null; }
  return {
    uid: text(row.key) ?? (base && !recurrence ? null : text(row.iCalUID)) ?? (recurrence ? base : null) ?? text(row.id) ?? text(row.uid) ?? `${source}:${s.at}:${text(row.summary) ?? ""}`,
    imported_from: source, summary: text(row.summary, 1000) ?? "", location: text(row.location, 1000), description: text(row.description),
    ...(recurrence ? { recurrence_id: recurrence } : { ...(rrule ? { rrule: clean(rrule) } : {}), rdate: listed("RDATE"), exdate: listed("EXDATE") }),
    tzid, all_day, dtstart: all_day ? s.at.slice(0, 10) : s.at, ...(e.at ? { dtend: all_day ? e.at.slice(0, 10) : e.at } : {}),
    status: status === "cancelled" ? "cancelled" : status === "tentative" ? "tentative" : "confirmed",
    transp: String(row.transparency ?? "").toLowerCase() === "transparent" || row.transparent === true ? "free" : "busy",
    organizer: who(row.organizer ?? row.organiser), attendees: Array.isArray(people) ? people.map(who).filter((p) => p !== null).slice(0, 200) : [],
    ...(updated && !Number.isNaN(Date.parse(updated)) ? { last_modified: new Date(Date.parse(updated)).toISOString() } : {}),
    sequence: count(row.sequence ?? 0),
  };
}


export type Reply = { uid: string; recurrence_id: string | null; email: string; partstat: string; sequence: number; stamp: string | null; organizer: string | null };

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
      const z = utc || !/T/i.test(v) ? "UTC" : (zoneNamed(r.params.TZID ?? null) ?? zoneNamed(zone) ?? "UTC");
      try { rid = normaliseInstant(utc ? `${isoLocal(v.replace(/Z$/, ""))}Z` : isoLocal(v), z); } catch { continue; }
    }
    const seq = Number.parseInt(one("SEQUENCE")?.value.trim() ?? "0", 10);
    out.push({ uid, recurrence_id: rid, email: attendees[0].email, partstat: attendees[0].status, sequence: Number.isFinite(seq) ? seq : 0,
      stamp: stampOf(one("DTSTAMP")?.value.trim() ?? null), organizer: one("ORGANIZER") ? toAttendee(one("ORGANIZER")!).email : null });
  }
  return out;
}
