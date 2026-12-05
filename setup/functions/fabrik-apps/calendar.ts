// The person's calendars as fabrik keeps them: one list of events from every calendar source they may read, or from the
// ones they name. A calendar copied from its private feed holds the feed's rows: key, uid, start, end, all_day, summary,
// location, status, organiser and attendees, the last two as JSON text. A calendar copied through a connector holds the
// system's own rows: Google Calendar's id, start and end as { dateTime } or { date }, summary, location, status,
// organizer and attendees. Each becomes one event here, and an event two calendars both hold, by its summary and start,
// is one event naming both.

type Row = Record<string, unknown>;
export type CalendarSource = { source: string; system: string; via: string | null; last_copy: string | null };
export type CalEvent = {
  start: string; end: string; all_day: boolean; summary: string; location: string | null; status: string | null;
  organizer: string | null; attendees: string[]; sources: string[]; keys: string[];
};

/** The sources that are calendars: each with an events object, whose system or name says calendar. */
export function calendarSources(items: any[]): CalendarSource[] {
  return (items ?? []).filter((s) => (s?.objects ?? []).some((o: any) => o?.name === "events")
    && (/calendar/i.test(String(s?.system ?? "")) || String(s?.source ?? "").startsWith("calendar")))
    .map((s) => ({ source: String(s.source), system: String(s.system ?? s.source), via: s.via ?? null,
      last_copy: (s.objects ?? []).find((o: any) => o?.name === "events")?.last_copy ?? s.last_copy ?? null }));
}

/** A value kept as JSON text, read back; anything else as it is. */
function parsed(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return v;
  try { return JSON.parse(t); } catch { return v; }
}
const text = (v: unknown) => v === null || v === undefined || v === "" ? null : String(v);
/** A person as an email address, or a name when there is no address. */
function who(p: unknown): string | null {
  const o = parsed(p);
  if (o && typeof o === "object") return text((o as Row).email) ?? text((o as Row).name) ?? text((o as Row).displayName);
  return text(o);
}
/** A start or end: a time, or a day for an event that lasts all day. */
function when(v: unknown): { at: string | null; day: boolean } {
  const o = parsed(v);
  if (o && typeof o === "object") {
    const r = o as Row;
    if (r.dateTime) return { at: String(r.dateTime), day: false };
    if (r.date) return { at: String(r.date), day: true };
    return { at: null, day: false };
  }
  if (typeof o === "string" && o) return { at: o, day: /^\d{4}-\d{2}-\d{2}$/.test(o) };
  return { at: null, day: false };
}

/** One row of a calendar source as an event, or null when it has no start. */
export function eventOf(source: string, row: Row): CalEvent | null {
  const s = when(row.start), e = when(row.end);
  if (!s.at) return null;
  const people = parsed(row.attendees);
  return {
    start: s.at, end: e.at ?? s.at, all_day: row.all_day === true || s.day,
    summary: text(row.summary) ?? "", location: text(row.location), status: text(row.status),
    organizer: who(row.organizer ?? row.organiser),
    attendees: Array.isArray(people) ? people.map(who).filter((p): p is string => Boolean(p)) : [],
    sources: [source], keys: [`${source}/events/${text(row.key) ?? text(row.id) ?? text(row.uid) ?? ""}`],
  };
}

/** A start or end as milliseconds; a day as its first moment, UTC. */
const ms = (at: string) => Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T00:00:00Z` : at);

/**
 * The events from..to of every source's rows, earliest first: a cancelled event left out, one with words only when its
 * summary, location or a person holds every word, and one two sources hold, by summary and start, given once.
 */
export function eventsBetween(bySource: { source: string; rows: Row[] }[], from: string, to: string, words?: string): CalEvent[] {
  const lo = ms(from), hi = ms(to);
  const wanted = (words ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const merged = new Map<string, CalEvent>();
  for (const { source, rows } of bySource) {
    for (const row of rows) {
      const ev = eventOf(source, row);
      if (!ev || ev.status?.toLowerCase() === "cancelled") continue;
      const start = ms(ev.start), end = ms(ev.end);
      // An event is in the window when it starts before the window ends and is still on when the window starts.
      const until = Number.isNaN(end) || end <= start ? start : end;
      if (Number.isNaN(start) || start >= hi || (start < lo && until <= lo)) continue;
      const hay = [ev.summary, ev.location ?? "", ev.organizer ?? "", ...ev.attendees].join(" ").toLowerCase();
      if (!wanted.every((w) => hay.includes(w))) continue;
      const id = `${ev.summary.trim().toLowerCase()}|${start}`;
      const had = merged.get(id);
      if (!had) { merged.set(id, ev); continue; }
      for (const s of ev.sources) if (!had.sources.includes(s)) had.sources.push(s);
      had.keys.push(...ev.keys);
      if (!had.location && ev.location) had.location = ev.location;
      for (const a of ev.attendees) if (!had.attendees.includes(a)) had.attendees.push(a);
    }
  }
  return [...merged.values()].sort((a, b) => ms(a.start) - ms(b.start) || a.summary.localeCompare(b.summary));
}
