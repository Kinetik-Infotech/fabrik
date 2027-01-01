import type { StoredEvent } from "../_shared/ical/calendar.ts";
import { zoneNamed } from "../_shared/ical/instant.ts";
import { writeCalendar } from "../_shared/ical/write.ts";

export type Confirm = { mailbox: string; from: string | null; signature: string | null; signature_html: string | null };
export type Booked = { title: string; location: string | null; video_link: string | null; start: string; end: string; tzid: string };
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

export const invitation = (event: StoredEvent, title: string, from: string, email: string) =>
  writeCalendar([{ ...event, summary: title, description: null, categories: [], alarms: [], organizer: { email: from },
    attendees: [{ email, role: "REQ-PARTICIPANT", partstat: "ACCEPTED", rsvp: false }] }], { name: title, method: "REQUEST" });

export function bookingEmails(confirm: Confirm, b: Booked, v: Visitor, event: StoredEvent) {
  const shared = { kind: "email", mailbox: confirm.mailbox, from: confirm.from, cc: [], bcc: [], zone: b.tzid, starts: b.start,
    signature: confirm.signature, signature_html: confirm.signature_html };
  const theirs = whenIn(b.start, b.end, v.zone), own = whenIn(b.start, b.end, b.tzid);
  const place = [b.location && `Where: ${b.location}`, b.video_link && `Video link: ${b.video_link}`];
  const lines = (...l: (string | null | false)[]) => l.filter((x) => typeof x === "string").join("\n");
  return {
    visitor: { ...shared, to: [v.email], subject: `Booked: ${b.title}, ${theirs.day}`,
      text: lines("Your booking is confirmed.", "", `What: ${b.title}`, `When: ${theirs.text}`, ...place, "",
        "Open the attached invitation to add the booking to your calendar. To change or cancel it, reply to this email."),
      invitation: { method: "REQUEST", content: invitation(event, b.title, confirm.from ?? "", v.email) } },
    owner: { ...shared, to: [confirm.from], subject: `New booking: ${b.title}, ${own.day}`,
      text: lines("A visitor booked a time on your booking page. It is in your fabrik calendar.", "", `What: ${b.title}`, `When: ${own.text}`, ...place,
        `Name: ${v.name}`, `Email: ${v.email}`, v.note ? `Note: ${v.note}` : null) },
  };
}
