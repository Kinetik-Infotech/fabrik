import { isoLocal, offsetAt, originalAt, type StoredEvent, wallClock } from "./calendar.ts";
import { normaliseInstant } from "./instant.ts";
import { parseRRule } from "./recurrence.ts";

const CRLF = "\r\n";

export function escapeText(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
}

function param(v: string): string {
  const clean = v.replace(/["\r\n]/g, "");
  return /[:;,]/.test(clean) ? `"${clean}"` : clean;
}

export function fold(line: string): string {
  if (line.length <= 25 || (line.length <= 75 && /^[\x00-\x7f]*$/.test(line))) return line;
  const out: string[] = [];
  let current = "", size = 0, limit = 75;
  for (const ch of line) {
    const code = ch.codePointAt(0)!, n = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (size + n > limit) { out.push(current); current = ""; size = 0; limit = 74; }
    current += ch; size += n;
  }
  out.push(current);
  return out.join(`${CRLF} `);
}

const stamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

function timeLine(name: string, local: string, tzid: string, day: boolean): string {
  if (day) return `${name};VALUE=DATE:${local.slice(0, 8)}`;
  return tzid === "UTC" ? `${name}:${local}Z` : `${name};TZID=${param(tzid)}:${local}`;
}

function personLine(name: "ORGANIZER" | "ATTENDEE", p: { email: string; name?: string; role?: string; partstat?: string; rsvp?: boolean }): string {
  const params = [p.name ? `CN=${param(p.name)}` : null, name === "ATTENDEE" ? `ROLE=${p.role ?? "REQ-PARTICIPANT"}` : null,
    name === "ATTENDEE" ? `PARTSTAT=${p.partstat ?? "NEEDS-ACTION"}` : null, name === "ATTENDEE" && p.rsvp ? "RSVP=TRUE" : null]
    .filter(Boolean).map((x) => `;${x}`).join("");
  return `${name}${params}:mailto:${p.email}`;
}

function untilOut(until: string, e: StoredEvent): string {
  const local = isoLocal(until), utc = until.endsWith("Z"), timed = local.length > 10;
  if (e.all_day) return (utc ? wallClock(`${local}Z`, e.tzid, true) : local.slice(0, 10)).replace(/-/g, "");
  return utc ? until : stamp(normaliseInstant(timed ? local : `${local}T23:59:59`, e.tzid));
}

export function ruleOut(e: StoredEvent): string {
  const rule = e.rrule!, { parts } = parseRRule(rule);
  if (!parts) return rule;
  const out = new Map(rule.split(";").filter((p) => p.includes("=")).map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]));
  if (parts.until) try { out.set("UNTIL", untilOut(parts.until, e)); } catch { return rule; }
  const month = Number(e.dtstart_local.slice(4, 6)), day = Number(e.dtstart_local.slice(6, 8));
  const months = parts.bymonth.length ? parts.bymonth : parts.freq === "YEARLY" ? [month] : [];
  const shortens = (parts.freq === "MONTHLY" || parts.freq === "YEARLY") && !parts.byday.length && !parts.bymonthday.length
    && (months.length ? months.some((m) => day > new Date(Date.UTC(2027, m, 0)).getUTCDate()) : day > 28);
  if (shortens && !parts.bysetpos.length) {
    const several = parts.freq === "YEARLY" && months.length > 1;
    if (parts.freq === "YEARLY") out.set("BYMONTH", months.join(","));
    if (day === 31 || (months.length === 1 && months[0] === 2)) out.set("BYMONTHDAY", "-1");
    else if (!several || parts.interval === 1) {
      if (several) out.set("FREQ", "MONTHLY");
      out.set("BYMONTHDAY", day === 30 ? "28,29,30" : "28,29");
      out.set("BYSETPOS", "-1");
    }
  }
  return [...out].map(([k, v]) => `${k}=${v}`).join(";");
}

function eventLines(e: StoredEvent, method: string | null, dtstamp: string, series: StoredEvent | undefined): string[] {
  const l: string[] = ["BEGIN:VEVENT", `UID:${e.uid}`, `DTSTAMP:${dtstamp}`];
  if (e.recurrence_id) l.push(timeLine("RECURRENCE-ID", originalAt(e, series), (series ?? e).tzid, (series ?? e).all_day));
  l.push(timeLine("DTSTART", e.dtstart_local, e.tzid, e.all_day));
  if (e.dtend_local) l.push(timeLine("DTEND", e.dtend_local, e.tzid, e.all_day));
  else if (e.duration_seconds !== null && e.duration_seconds !== undefined) {
    l.push(e.all_day && e.duration_seconds % 86_400 === 0 ? `DURATION:P${e.duration_seconds / 86_400}D` : `DURATION:PT${e.duration_seconds}S`);
  }
  if (e.rrule) l.push(`RRULE:${ruleOut(e)}`);
  for (const d of e.rdate_local ?? []) l.push(timeLine("RDATE", d, e.tzid, e.all_day));
  for (const d of e.exdate_local ?? []) l.push(timeLine("EXDATE", d, e.tzid, e.all_day));
  if (e.sequence > 0 || method) l.push(`SEQUENCE:${e.sequence}`);
  l.push(`SUMMARY:${escapeText(e.summary)}`);
  if (e.description) l.push(`DESCRIPTION:${escapeText(e.description)}`);
  if (e.location) l.push(`LOCATION:${escapeText(e.location)}`);
  if (e.url) l.push(`URL:${e.url}`);
  if ((e.categories ?? []).length) l.push(`CATEGORIES:${e.categories.map(escapeText).join(",")}`);
  l.push(`STATUS:${method === "CANCEL" ? "CANCELLED" : e.status.toUpperCase()}`);
  l.push(`TRANSP:${e.transp === "free" ? "TRANSPARENT" : "OPAQUE"}`);
  if (e.created) l.push(`CREATED:${stamp(e.created)}`);
  if (e.last_modified) l.push(`LAST-MODIFIED:${stamp(e.last_modified)}`);
  if (e.organizer) l.push(personLine("ORGANIZER", e.organizer));
  for (const a of e.attendees ?? []) l.push(personLine("ATTENDEE", a));
  if (!method) {
    for (const a of e.alarms ?? []) {
      const action = a.action === "EMAIL" && !e.organizer ? "DISPLAY" : a.action;
      l.push("BEGIN:VALARM", `ACTION:${action}`, /^-?P/.test(a.trigger) ? `TRIGGER:${a.trigger}` : `TRIGGER;VALUE=DATE-TIME:${a.trigger}`);
      if (action !== "AUDIO") l.push(`DESCRIPTION:${escapeText(a.description ?? e.summary ?? "Reminder")}`);
      if (action === "EMAIL") l.push(`SUMMARY:${escapeText(e.summary || "Reminder")}`, personLine("ATTENDEE", { email: e.organizer!.email }));
      l.push("END:VALARM");
    }
  }
  l.push("END:VEVENT");
  return l;
}


const offsetText = (m: number) => `${m < 0 ? "-" : "+"}${String(Math.floor(Math.abs(m) / 60)).padStart(2, "0")}${String(Math.abs(m) % 60).padStart(2, "0")}`;

function changes(zone: string, fromYear: number, toYear: number): { at: number; before: number; after: number }[] {
  const out: { at: number; before: number; after: number }[] = [];
  const end = Date.UTC(toYear + 1, 0, 1);
  let t = Date.UTC(fromYear, 0, 1), prev = offsetAt(t, zone);
  for (; t < end; t += 86_400_000) {
    const next = offsetAt(t + 86_400_000, zone);
    if (next === prev) continue;
    let lo = t, hi = t + 86_400_000;
    while (hi - lo > 60_000) { const mid = lo + Math.max(1, Math.floor((hi - lo) / 120_000)) * 60_000; if (offsetAt(mid, zone) === prev) lo = mid; else hi = mid; }
    out.push({ at: hi, before: prev, after: next });
    prev = next;
  }
  return out;
}

export function vtimezone(zone: string, fromYear: number, toYear: number): string[] {
  const l = ["BEGIN:VTIMEZONE", `TZID:${zone}`];
  const found = changes(zone, fromYear, toYear);
  const wall = (ms: number, offset: number) => stamp(new Date(ms + offset * 60_000).toISOString()).replace(/Z$/, "");
  if (!found.length) {
    const o = offsetAt(Date.UTC(fromYear, 0, 1), zone);
    l.push("BEGIN:STANDARD", `DTSTART:${fromYear}0101T000000`, `TZOFFSETFROM:${offsetText(o)}`, `TZOFFSETTO:${offsetText(o)}`, "END:STANDARD");
  } else {
    const first = found[0];
    l.push("BEGIN:STANDARD", `DTSTART:${fromYear}0101T000000`, `TZOFFSETFROM:${offsetText(first.before)}`, `TZOFFSETTO:${offsetText(first.before)}`, "END:STANDARD");
    for (const c of found) {
      const kind = c.after > c.before ? "DAYLIGHT" : "STANDARD";
      l.push(`BEGIN:${kind}`, `DTSTART:${wall(c.at, c.before)}`, `TZOFFSETFROM:${offsetText(c.before)}`, `TZOFFSETTO:${offsetText(c.after)}`, `END:${kind}`);
    }
  }
  l.push("END:VTIMEZONE");
  return l;
}


export type WriteOptions = {
  name: string;
  method?: "REQUEST" | "CANCEL";
  now?: string;
  series?: StoredEvent;
};

export function writeCalendar(events: StoredEvent[], o: WriteOptions): string {
  const dtstamp = stamp(o.now ?? new Date().toISOString());
  const series = new Map([...(o.series ? [o.series] : []), ...events].filter((e) => e.recurrence_id === null).map((e) => [e.uid, e]));
  const zones = [...new Set([...events, ...events.flatMap((e) => e.recurrence_id === null ? [] : series.get(e.uid) ?? [])].filter((e) => !e.all_day && e.tzid !== "UTC").map((e) => e.tzid))].sort();
  const years = events.flatMap((e) => [e.dtstart, ...(e.rdate ?? [])].map((d) => new Date(d).getUTCFullYear()));
  const thisYear = new Date(o.now ?? Date.now()).getUTCFullYear();
  const fromYear = Math.min(thisYear - 1, ...years), toYear = Math.min(thisYear + 5, Math.max(thisYear + 1, ...years) + 1);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//fabrik//calendar//EN", "CALSCALE:GREGORIAN"];
  if (o.method) lines.push(`METHOD:${o.method}`);
  lines.push(`X-WR-CALNAME:${escapeText(o.name)}`);
  for (const z of zones) lines.push(...vtimezone(z, Math.max(fromYear, thisYear - 30), toYear));
  const ordered = [...events].sort((a, b) => a.uid.localeCompare(b.uid) || (a.recurrence_local ?? "").localeCompare(b.recurrence_local ?? ""));
  for (const e of ordered) lines.push(...eventLines(e, o.method ?? null, dtstamp, series.get(e.uid)));
  lines.push("END:VCALENDAR");
  return lines.map((l) => fold(l.replace(/[\x00-\x08\x0a-\x1f\x7f]/g, ""))).join(CRLF) + CRLF;
}

export function invitationProblem(events: StoredEvent[]): string | null {
  const main = events.find((e) => e.recurrence_id === null) ?? events[0];
  if (!main) return "There is no event to send.";
  if (!main.organizer?.email) return "The event has no organizer: set organizer to the mailbox's own address with event_update first.";
  if (!(main.attendees ?? []).length) return "The event has no attendees to invite.";
  return null;
}

export type Invited = { uid: string; calendar?: string; recurrence_id?: string; method?: "request" | "cancel" };
export type Invitation = { method: "REQUEST" | "CANCEL"; name: string; events: StoredEvent[]; series: StoredEvent | undefined; main: StoredEvent; changed: StoredEvent[]; hashed: string };
export const MOST_CHANGED = 50;
const HASHED_AT = "2000-01-01T00:00:00Z";

export function invitationFor(held: { calendar: { name: string }; events: StoredEvent[] }, own: string, inv: Invited, shown: (s: string) => string): Invitation | { problem: string } {
  const method = inv.method === "cancel" ? "CANCEL" : "REQUEST";
  const series = held.events.find((e) => e.recurrence_id === null);
  let events = held.events.map((e) => e.recurrence_id === null ? e : { ...e, recurrence_local: originalAt(e, series) });
  if (inv.recurrence_id) {
    const at = inv.recurrence_id.slice(0, 19);
    events = events.filter((e) => e.recurrence_local !== null && isoLocal(e.recurrence_local).startsWith(at));
    if (events.length !== 1) return { problem: "That occurrence has no change of its own to send. Change or cancel it in the calendar first." };
  } else if (method === "CANCEL") events = events.filter((e) => e.recurrence_id === null);
  const problem = invitationProblem(events);
  if (problem) return { problem };
  const main = events.find((e) => e.recurrence_id === null) ?? events[0], changed = events.filter((e) => e !== main);
  if (changed.length > MOST_CHANGED) return { problem: `The event has ${changed.length} occurrences changed or cancelled on their own, over the ${MOST_CHANGED} one invitation takes. Send each on its own, with its recurrence_id.` };
  const organizer = events.map((e) => (e.organizer?.email ?? "no address").toLowerCase()).find((x) => x !== own.toLowerCase());
  if (organizer) return { problem: `The event is called by ${shown(organizer)}, not this mailbox's ${own}. Change who calls it, its organizer, in the calendar first.` };
  if (method === "CANCEL" && main.status !== "cancelled") return { problem: "The event is still on. Cancel it in the calendar first, then tell the people in it." };
  if (method === "REQUEST" && main.status === "cancelled") return { problem: "The event is cancelled. Give method cancel to tell the people in it." };
  const name = held.calendar.name;
  return { method, name, events, series, main, changed, hashed: writeCalendar(events, { name, method, series, now: HASHED_AT }) };
}
