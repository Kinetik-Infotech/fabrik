import type { StoredEvent } from "../_shared/ical/calendar.ts";
import { zoneNamed } from "../_shared/ical/instant.ts";
import { writeCalendar } from "../_shared/ical/write.ts";

export type Confirm = { mailbox: string; from: string | null; signature: string | null; signature_html: string | null };
export type Time = { start: string; end: string };
export type Booked = { title: string; location: string | null; video_link: string | null; times: Time[]; tzid: string };
export type Visitor = { name: string; email: string; note: string; zone: string };

export const visitorZone = (given: unknown, page: string): string => (typeof given === "string" && given.length <= 64 ? zoneNamed(given) : null) ?? page;

function partsIn(iso: string, zone: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { day: `${p.weekday} ${p.day} ${p.month} ${p.year}`, time: `${p.hour}:${p.minute}` };
}

export function whenIn(start: string, end: string, zone: string): { day: string; text: string } {
  const from = partsIn(start, zone), to = partsIn(end, zone);
  return { day: from.day, text: `${from.day}, ${from.time} to ${to.day === from.day ? "" : `${to.day}, `}${to.time} (${zone.replace(/_/g, " ")})` };
}

const forVisitor = (event: StoredEvent, title: string): StoredEvent => ({ ...event, summary: title, description: null, categories: [], alarms: [], organizer: null, attendees: [] });

export const invitation = (event: StoredEvent, title: string, from: string, email: string) =>
  writeCalendar([{ ...forVisitor(event, title), organizer: { email: from }, attendees: [{ email, role: "REQ-PARTICIPANT", partstat: "ACCEPTED", rsvp: false }] }], { name: title, method: "REQUEST" });

export function calendarFiles(events: StoredEvent[], title: string, zone: string) {
  const used = new Map<string, number>();
  return events.map((e) => {
    const local = new Date(e.dtstart).toLocaleString("sv-SE", { timeZone: zone }).slice(0, 16).replace(" ", "-").replace(":", "");
    const n = (used.get(local) ?? 0) + 1;
    used.set(local, n);
    return { filename: `booking-${local}${n > 1 ? `-${n}` : ""}.ics`, content: writeCalendar([forVisitor(e, title)], { name: title }) };
  });
}

export const timesIn = (b: Booked, zone: string) => b.times.map((t) => whenIn(t.start, t.end, zone).text);

export function bookingEmails(confirm: Confirm, b: Booked, v: Visitor, events: StoredEvent[]) {
  const several = b.times.length > 1, first = b.times[0];
  const shared = { kind: "email", mailbox: confirm.mailbox, from: confirm.from, cc: [], bcc: [], zone: b.tzid, starts: first.start, times: b.times.length,
    signature: confirm.signature, signature_html: confirm.signature_html };
  const where = b.location && `Where: ${b.location}`;
  const lines = (...l: (string | null | false)[]) => l.filter((x) => typeof x === "string").join("\n");
  const what = (zone: string) => several ? `${b.times.length} times` : whenIn(first.start, first.end, zone).day;
  const when = (zone: string) => several ? ["When:", ...timesIn(b, zone).map((t) => `- ${t}`)].join("\n") : `When: ${timesIn(b, zone)[0]}`;
  return {
    visitor: { ...shared, to: [v.email], subject: `Booked: ${b.title}, ${what(v.zone)}`,
      text: lines(several ? "Your bookings are confirmed." : "Your booking is confirmed.", "", `What: ${b.title}`, when(v.zone), where, b.video_link && `Video link: ${b.video_link}`, "",
        several ? "Each attached file adds one of these times to your calendar. To change or cancel a time, reply to this email."
          : "Open the attached invitation to add the booking to your calendar. To change or cancel it, reply to this email."),
      invitation: several ? { files: calendarFiles(events, b.title, v.zone) } : { method: "REQUEST", content: invitation(events[0], b.title, confirm.from ?? "", v.email) } },
    owner: { ...shared, to: [confirm.from], subject: `New booking: ${b.title}, ${what(b.tzid)}`,
      text: lines(several ? `A visitor booked ${b.times.length} times on your booking page. They are in your fabrik calendar.` : "A visitor booked a time on your booking page. It is in your fabrik calendar.",
        "", `What: ${b.title}`, when(b.tzid), where, `Name: ${v.name}`, `Email: ${v.email}`, v.note ? `Note: ${v.note}` : null) },
  };
}
