import { answersAt, type EventPerson, type Occurrence, occurrencesBetween, type StoredCalendar, type StoredEvent } from "./calendar.ts";

export type ComingRead = {
  from: string; to: string; events: StoredEvent[]; calendars: StoredCalendar[]; truncated: boolean;
  shown: { calendar_id: string; uid: string; starts_at: string }[]; email: string | null; mailboxes: string[];
};
export type ComingEvent = { occurrence: Occurrence; others: EventPerson[]; same_minute: boolean; held: { event_id: string; starts_at: string }[] };

const lower = (v: unknown) => String(v ?? "").toLowerCase();
const key = (calendar: string, uid: string, startsAt: string) => `${calendar}|${uid}|${Date.parse(startsAt)}`;

export const eventIdOf = (o: Occurrence): string => o.held.map((h) => h.event_id).sort()[0];

const longCount = (e: StoredEvent) => Number(/COUNT=/i.test(e.rrule ?? ""));
const answered = (p: EventPerson) => !["", "needs-action"].includes(lower(p.partstat));

function answersIn(copies: StoredEvent[], start: string): Map<string, string> {
  const answers = new Map<string, EventPerson>();
  for (const e of copies) {
    for (const p of answersAt(e.attendees, e.recurrence_id ?? (e.rrule || e.rdate?.length ? start : null))) {
      const had = answers.get(lower(p.email));
      if (p.email && (!had || (!answered(had) && answered(p)))) answers.set(lower(p.email), p);
    }
  }
  return new Map([...answers].map(([email, p]) => [email, lower(p.partstat)]));
}

export function comingEvents(read: ComingRead | null | undefined): ComingEvent[] {
  const now = Date.parse(read?.from ?? ""), to = Date.parse(read?.to ?? "");
  if (!read || !Array.isArray(read.events) || !Number.isFinite(now) || !Number.isFinite(to)) return [];
  const own = lower(read.email), mailboxes = new Set((read.mailboxes ?? []).map(lower));
  const shown = new Set((read.shown ?? []).map((n) => key(n.calendar_id, n.uid, n.starts_at)));
  const { occurrences, unread } = occurrencesBetween([...read.events].sort((a, b) => longCount(a) - longCount(b)), read.calendars ?? [], read.from, read.to);
  const cut = read.truncated === true || unread > 0;
  const ownCalendars = new Set((read.calendars ?? []).filter((c) => c.own).map((c) => c.calendar_id));
  const byId = new Map(read.events.map((e) => [e.event_id, e]));
  const minuteOf = (o: Occurrence) => Math.floor(Date.parse(o.start) / 60_000), atMinute = new Map<number, number>();
  for (const o of occurrences) if (!o.all_day) atMinute.set(minuteOf(o), (atMinute.get(minuteOf(o)) ?? 0) + 1);
  return occurrences.flatMap((o) => {
    const start = Date.parse(o.start);
    if (o.all_day || start < now || start >= to || o.held.some((h) => shown.has(key(h.calendar_id, h.uid, o.start)))) return [];
    const people = [...(o.organizer ? [o.organizer] : []), ...o.attendees].filter((p) => p?.email);
    const named = own !== "" && people.some((p) => lower(p.email) === own);
    const isMine = (p: EventPerson) => named ? lower(p.email) === own : mailboxes.has(lower(p.email));
    const copies = o.held.flatMap((h) => byId.get(h.event_id) ?? []).sort((a, b) => Number(ownCalendars.has(b.calendar_id)) - Number(ownCalendars.has(a.calendar_id)));
    const answers = answersIn(copies, o.start), invited = o.attendees.filter((p) => p?.email && isMine(p));
    if (invited.length && invited.every((p) => answers.get(lower(p.email)) === "declined")) return [];
    const others = new Map(people.filter((p) => !isMine(p)).map((p) => [lower(p.email), p]));
    return [{ occurrence: o, others: [...others.values()], same_minute: cut || (atMinute.get(minuteOf(o)) ?? 0) > 1, held: o.held.map((h) => ({ event_id: h.event_id, starts_at: o.start })) }];
  });
}
