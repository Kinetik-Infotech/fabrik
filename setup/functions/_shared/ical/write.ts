import { offsetAt, type StoredEvent } from "./calendar.ts";

const CRLF = "\r\n";

export function escapeText(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
}

function param(v: string): string {
  const clean = v.replace(/["\r\n]/g, "");
  return /[:;,]/.test(clean) ? `"${clean}"` : clean;
}

export function fold(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let current = "", size = 0, limit = 75;
  for (const ch of line) {
    const n = enc.encode(ch).length;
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

function eventLines(e: StoredEvent, method: string | null, dtstamp: string): string[] {
  const l: string[] = ["BEGIN:VEVENT", `UID:${e.uid}`, `DTSTAMP:${dtstamp}`];
  if (e.recurrence_local) l.push(timeLine("RECURRENCE-ID", e.recurrence_local, e.tzid, e.all_day));
  l.push(timeLine("DTSTART", e.dtstart_local, e.tzid, e.all_day));
  if (e.dtend_local) l.push(timeLine("DTEND", e.dtend_local, e.tzid, e.all_day));
  else if (e.duration_seconds !== null && e.duration_seconds !== undefined) {
    l.push(e.all_day && e.duration_seconds % 86_400 === 0 ? `DURATION:P${e.duration_seconds / 86_400}D` : `DURATION:PT${e.duration_seconds}S`);
  }
  if (e.rrule) l.push(`RRULE:${e.rrule}`);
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
};

export function writeCalendar(events: StoredEvent[], o: WriteOptions): string {
  const dtstamp = stamp(o.now ?? new Date().toISOString());
  const zones = [...new Set(events.filter((e) => !e.all_day && e.tzid !== "UTC").map((e) => e.tzid))].sort();
  const years = events.flatMap((e) => [e.dtstart, ...(e.rdate ?? [])].map((d) => new Date(d).getUTCFullYear()));
  const thisYear = new Date(o.now ?? Date.now()).getUTCFullYear();
  const fromYear = Math.min(thisYear - 1, ...years), toYear = Math.min(thisYear + 5, Math.max(thisYear + 1, ...years) + 1);
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//fabrik//calendar//EN", "CALSCALE:GREGORIAN"];
  if (o.method) lines.push(`METHOD:${o.method}`);
  lines.push(`X-WR-CALNAME:${escapeText(o.name)}`);
  for (const z of zones) lines.push(...vtimezone(z, Math.max(fromYear, thisYear - 30), toYear));
  const ordered = [...events].sort((a, b) => a.uid.localeCompare(b.uid) || (a.recurrence_local ?? "").localeCompare(b.recurrence_local ?? ""));
  for (const e of ordered) lines.push(...eventLines(e, o.method ?? null, dtstamp));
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
