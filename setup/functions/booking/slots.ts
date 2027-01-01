import { addDays, dateIn, occurrencesBetween, type StoredEvent } from "../_shared/ical/calendar.ts";
import { normaliseInstant } from "../_shared/ical/instant.ts";

export type Hours = { days: string[]; from: string; to: string };
export type Rules = { hours: Hours[]; minutes: number; buffer_minutes: number; notice_hours: number; days_ahead: number; tzid: string };
export type Span = { start: number; end: number };

const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const WEEK = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

export class CalendarUnread extends Error {}

export function windowOf(rules: Rules, now: number): { from: number; to: number } {
  return { from: now - DAY, to: now + (rules.days_ahead + 2) * DAY };
}

export function busySpans(events: StoredEvent[], calendars: string[], from: number, to: number): { spans: Span[]; problems: number } {
  const plain = events.map((e) => ({ ...e, summary: e.transp, description: null, location: null, url: null, attendees: [], organizer: null }));
  const got = occurrencesBetween(plain, calendars.map((id) => ({ calendar_id: id, name: id })), new Date(from).toISOString(), new Date(to).toISOString());
  if (got.unread) throw new CalendarUnread("The calendar holds more repeating events than one answer expands");
  const spans = got.occurrences.filter((o) => o.transp !== "free" && o.status !== "cancelled")
    .map((o) => ({ start: Date.parse(o.start), end: Date.parse(o.end) })).filter((s) => s.end > s.start).sort((a, b) => a.start - b.start);
  return { spans, problems: got.problems.length };
}

export const clash = (rules: Rules, times: number[]): boolean =>
  [...times].sort((a, b) => a - b).some((t, i, all) => i > 0 && t - all[i - 1] < (rules.minutes + rules.buffer_minutes) * MINUTE);

export function openSlots(rules: Rules, busy: Span[], now: number): number[] {
  const length = rules.minutes * MINUTE, gap = rules.buffer_minutes * MINUTE;
  const earliest = now + rules.notice_hours * HOUR, latest = now + rules.days_ahead * DAY;
  const at = (date: string, time: string) => Date.parse(time === "24:00" ? normaliseInstant(`${addDays(date, 1)}T00:00:00`, rules.tzid) : normaliseInstant(`${date}T${time}:00`, rules.tzid));
  const open = new Set<number>();
  for (let date = dateIn(now, rules.tzid), last = dateIn(latest, rules.tzid); date <= last; date = addDays(date, 1)) {
    const day = WEEK[new Date(`${date}T00:00:00Z`).getUTCDay()];
    for (const h of rules.hours) {
      if (!h.days.includes(day)) continue;
      const end = at(date, h.to);
      for (let s = at(date, h.from); s + length <= end; s += length) {
        if (s < earliest || s > latest) continue;
        if (!busy.some((b) => b.start < s + length + gap && b.end > s - gap)) open.add(s);
      }
    }
  }
  return [...open].sort((a, b) => a - b);
}
