// fabrik's own calendars, run against the step's own copy of the build, as the people who use them: each call runs as
// role authenticated with the person's Auth user in request.jwt.claims, as the connector and the Slack agent call them.
//
// - An event is created after a preview that saves nothing, read, changed and cancelled; each change keeps its earlier
//   version and is in the audit log.
// - A weekly series with one occurrence moved and one cancelled reads, through _shared/ical's expansion, as each
//   Monday but the cancelled one, the moved one where it moved to.
// - An all-day event and an event in another zone read at their own day and clock.
// - A person who reads no scope the shared calendar is in sees none of its events, and can change none of them.
// - An import with a higher sequence replaces an event, and one with a lower sequence doesn't.
// - The calendar-feed function, at a feed's address, answers text/calendar that parse.ts reads back to the same events;
//   the address of a feed turned off, a made-up one, and a shared calendar's whose feed's maker lost their grant,
//   answer 404.
// - A METHOD:REPLY sets the attendee's partstat on an event whose organizer is the mailbox, and a reply to an older
//   sequence, or from another mailbox's event, changes nothing.
// run.sh runs it.
import postgres from "npm:postgres@3.4.9";
import { occurrencesBetween, repliesOf, type StoredEvent } from "../../setup/functions/_shared/ical/calendar.ts";
import { parseIcal } from "../../setup/functions/_shared/ical/parse.ts";
import { answerFeed } from "../../setup/functions/calendar-feed/index.ts";
import { writeCalendar } from "../../setup/functions/_shared/ical/write.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen).slice(0, 2000)}`}`);
  if (!ok) failed++;
}
const sql = postgres(DB, { max: 1, prepare: false, onnotice() {} });
/** One fabrik function, called as the person, in its own transaction. */
async function as(user: string, fn: string, args: unknown[]): Promise<any> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: "authenticated", aal: "aal1" })}, true)`;
    await tx`set local role authenticated`;
    const [r] = await tx.unsafe(`select fabrik.${fn}(${args.map((_, i) => `$${i + 1}`).join(", ")}) as r`, args as never[]);
    return r.r;
  });
}
const week = async (user: string, from: string, to: string, calendars: string[] | null = null) => {
  const got = await as(user, "fabrik_calendar_events", [from, to, calendars, null]);
  return { got, ...occurrencesBetween(got.events as StoredEvent[], got.calendars, new Date(from).toISOString(), new Date(to).toISOString()) };
};

try {
  // An administrator; Ann, who reads and edits the scope cal_team; Bea, who reads no scope.
  const admin = crypto.randomUUID(), ann = crypto.randomUUID(), bea = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${admin}, 'owner@bakery.example'), (${ann}, 'ann@bakery.example'), (${bea}, 'bea@bakery.example')`;
  const [first] = await sql`select actor_id from fabrik.actor where authority_class='administrator' and actor_kind='human' and enabled order by actor_id limit 1`;
  const h = first ? (await sql`select fabrik_private.provision_actor(${first.actor_id}::uuid, ${admin}::uuid, 'Calendar owner', 'human', null, 'administrator', false) as h`)[0].h
    : (await sql`select fabrik_private.provision_first_administrator(${admin}::uuid, 'Calendar owner') as h`)[0].h;
  const [{ a }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${ann}::uuid, 'Ann Baker', 'human', null, 'restricted', false) as a`;
  await sql`select fabrik_private.provision_actor(${h}::uuid, ${bea}::uuid, 'Bea Baker', 'human', null, 'restricted', false)`;
  await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('cal_team', 'Bakery team', 'Stand-in scope', ${h}::uuid)`;
  await sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${a}::uuid, (select scope_id from fabrik.scope where code='cal_team'),
    array['activity','decision','evidence','model'], null::uuid, array['read','create','edit'], null::timestamptz, 'Calendar stand-in')`;

  // Each person has a calendar of their own, made with them.
  const annCals = (await as(ann, "fabrik_calendars", [])).calendars;
  const beaCals = (await as(bea, "fabrik_calendars", [])).calendars;
  check("each person has one calendar of their own, which only they read",
    annCals.length === 1 && annCals[0].own === true && annCals[0].changes === true && beaCals.length === 1 && beaCals[0].calendar_id !== annCals[0].calendar_id,
    { annCals, beaCals });

  // A shared calendar in the scope, made after a preview that saves nothing.
  const shared = { name: "Shop rota", scope: "cal_team", colour: "#2f6fdf", tzid: "Europe/London", reason: "Stand-in" };
  const sharedPreview = await as(ann, "fabrik_calendar_save", [shared, true]);
  const countCals = async () => (await sql`select count(*)::int as n from fabrik.calendar`)[0].n;
  const before = await countCals();
  const made = await as(ann, "fabrik_calendar_save", [shared, false]);
  check("a shared calendar's preview saves nothing, and the save makes it in its scope",
    sharedPreview.preview === true && made.calendar?.name === "Shop rota" && made.calendar?.scope_name === "Bakery team" && (await countCals()) === before + 1,
    { sharedPreview, made });
  const rota = made.calendar.calendar_id;

  // Create, read, change and cancel one event.
  const dentist = { summary: "Supplier visit", dtstart: "2026-12-10T10:00", dtend: "2026-12-10T11:00", tzid: "Europe/London", location: "Back office", calendar: "Shop rota" };
  const preview = await as(ann, "fabrik_event_save", [dentist, true]);
  const none = (await sql`select count(*)::int as n from fabrik.calendar_event where summary='Supplier visit'`)[0].n;
  const saved = await as(ann, "fabrik_event_save", [dentist, false]);
  const uid = saved.event?.uid;
  let w = await week(ann, "2026-12-07", "2026-12-14");
  check("an event's preview saves nothing; saved, it reads back at its time in its zone",
    preview.preview === true && preview.after?.summary === "Supplier visit" && none === 0 && saved.saved === true
      && w.occurrences.some((o) => o.uid === uid && o.start === "2026-12-10T10:00:00.000Z" && o.start_local === "2026-12-10T10:00:00" && o.calendars[0] === "Shop rota"),
    { preview, saved, w: w.occurrences });
  const changed = await as(ann, "fabrik_event_save", [{ uid, dtstart: "2026-12-10T14:00", reason: "Moved after lunch" }, false]);
  w = await week(ann, "2026-12-07", "2026-12-14");
  const moved = w.occurrences.find((o) => o.uid === uid);
  check("a change moves the event and keeps its length and its earlier version",
    changed.event?.sequence === 1 && moved?.start_local === "2026-12-10T14:00:00" && moved?.end_local === "2026-12-10T15:00:00"
      && (await sql`select count(*)::int as n from fabrik_private.calendar_event_version where uid=${uid} and change='changed' and earlier->>'dtstart' like '2026-12-10T10:00%'`)[0].n === 1,
    { changed, moved });
  await as(ann, "fabrik_event_cancel", [uid, null, false, null, "Visit called off"]);
  w = await week(ann, "2026-12-07", "2026-12-14");
  const audit = (await as(ann, "fabrik_get_audit", [new Date(Date.now() - 3_600_000).toISOString(), new Date(Date.now() + 3_600_000).toISOString(), null, 100])).items
    .map((i: { event: string }) => i.event);
  check("a cancelled event reads no more, and the audit log holds its creation, change and cancelling",
    !w.occurrences.some((o) => o.uid === uid) && ["calendar_created", "calendar_event_created", "calendar_event_changed", "calendar_event_cancelled"].every((e) => audit.includes(e)),
    { w: w.occurrences, audit });

  // A weekly series: one occurrence moved, one cancelled.
  const series = await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Stock take", dtstart: "2026-12-07T09:00", duration: "PT30M", tzid: "Europe/London",
    rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=6" }, false]);
  const suid = series.event.uid;
  await as(ann, "fabrik_event_save", [{ uid: suid, recurrence_id: "2026-12-14T09:00", dtstart: "2026-12-15T16:00" }, false]);
  await as(ann, "fabrik_event_cancel", [suid, "2026-12-21T09:00", false, null, null]);
  w = await week(ann, "2026-12-01", "2027-02-01", [rota]);
  const takes = w.occurrences.filter((o) => o.uid === suid).map((o) => `${o.start_local}${o.changed ? " moved" : ""}`);
  check("a weekly series reads each Monday at 09:00, the one moved on its new day and the one cancelled left out",
    JSON.stringify(takes) === JSON.stringify(["2026-12-07T09:00:00", "2026-12-15T16:00:00 moved", "2026-12-28T09:00:00", "2027-01-04T09:00:00", "2027-01-11T09:00:00"]),
    takes);

  // An all-day event, and one in another zone.
  const holiday = await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Shop closed", dtstart: "2026-12-25", dtend: "2026-12-26", all_day: true }, false]);
  const call = await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Flour supplier call", dtstart: "2026-12-22T09:30", dtend: "2026-12-22T10:00", tzid: "America/New_York" }, false]);
  w = await week(ann, "2026-12-21", "2026-12-28", [rota]);
  const day = w.occurrences.find((o) => o.uid === holiday.event.uid), ny = w.occurrences.find((o) => o.uid === call.event.uid);
  check("an all-day event reads as its day, and an event in New York at its own clock and the instant it is in UTC",
    day?.all_day === true && day.start_local === "2026-12-25" && day.end_local === "2026-12-25" && ny?.start_local === "2026-12-22T09:30:00" && ny.start === "2026-12-22T14:30:00.000Z" && ny.tzid === "America/New_York",
    { day, ny });

  // Bea reads no scope the shared calendar is in.
  const beaWeek = await week(bea, "2026-12-01", "2027-02-01");
  const beaCancel = await as(bea, "fabrik_event_cancel", [suid, null, false, null, null]);
  const beaRead = await as(bea, "fabrik_calendar_events", ["2026-12-01", "2027-02-01", [rota], null]);
  check("a person who reads no scope of a shared calendar sees none of its events, can't name it, and can't cancel one",
    beaWeek.occurrences.length === 0 && beaRead.events.length === 0 && beaCancel.refused === true && !JSON.stringify(beaWeek.got).includes("Stock take"),
    { beaWeek: beaWeek.got, beaCancel, beaRead });

  // An import by uid: a higher sequence replaces the event, and a lower one doesn't.
  const imported = (summary: string, sequence: number) => ({ uid: "order-42@bakery.example", summary, dtstart: "2026-12-16T08:00:00Z", dtend: "2026-12-16T08:30:00Z", sequence });
  const firstIn = await as(ann, "fabrik_events_import", [rota, [imported("Delivery", 1)], false, false]);
  const newer = await as(ann, "fabrik_events_import", [rota, [imported("Delivery, moved", 3)], false, false]);
  const older = await as(ann, "fabrik_events_import", [rota, [imported("Delivery, old", 2)], false, false]);
  const kept = (await sql`select summary, sequence from fabrik.calendar_event where uid='order-42@bakery.example'`);
  check("an import adds an event by uid, a higher sequence replaces it, and a lower one is kept out",
    firstIn.added === 1 && newer.replaced === 1 && older.kept === 1 && kept.length === 1 && kept[0].summary === "Delivery, moved" && kept[0].sequence === 3,
    { firstIn, newer, older, kept });

  // The feed: on, read through calendar-feed, parsed back.
  const feedOn = await as(ann, "fabrik_calendar_feed", [rota, true]);
  const read = async (hash: string) => (await sql`select fabrik_private.calendar_feed_read(${hash}) as f`)[0].f;
  const res = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${feedOn.token}`), read);
  const text = await res.text();
  const back = parseIcal(text);
  const stock = back.events.filter((e) => e.uid === suid);
  const stored = (await sql`select count(*)::int as n from fabrik.calendar where calendar_id=${rota} and feed_token_hash is not null and feed_token_hash<>${feedOn.token}`)[0].n;
  check("the feed answers text/calendar that parses back, with no problem, to the calendar's events: the series with its rule, its moved and its cancelled occurrence, the all-day event, and a VTIMEZONE for each zone",
    res.status === 200 && (res.headers.get("content-type") ?? "").startsWith("text/calendar") && back.problems.length === 0 && back.name === "Shop rota"
      && stock.length === 3 && stock.some((e) => e.rrule === "FREQ=WEEKLY;BYDAY=MO;COUNT=6" && e.start.value === "20261207T090000" && e.start.tzid === "Europe/London")
      && stock.some((e) => e.recurrenceId?.value === "20261214T090000" && e.start.value === "20261215T160000")
      && stock.some((e) => e.recurrenceId?.value === "20261221T090000" && e.status === "CANCELLED")
      && back.events.some((e) => e.summary === "Shop closed" && e.allDay && e.start.value === "20261225")
      && /TZID:Europe\/London/.test(text) && /TZID:America\/New_York/.test(text) && stored === 1 && text.split("\r\n").every((l) => new TextEncoder().encode(l).length <= 75),
    { status: res.status, problems: back.problems, events: back.events.map((e) => [e.uid, e.summary, e.start.value, e.recurrenceId?.value]) });
  // An event already there, imported again with a value that isn't of its kind, is refused alone: the others in the
  // same call are still imported.
  let mixed: any;
  try {
    mixed = await as(ann, "fabrik_events_import", [rota, [{ ...imported("Delivery, stamped", 3), last_modified: "not a time" },
      { uid: "rolls@bakery.example", summary: "Rolls", dtstart: "2026-12-17T08:00:00Z", dtend: "2026-12-17T08:30:00Z" }], false, false]);
  } catch (err) { mixed = { error: (err as Error).message }; }
  check("an import that brings one event with a value that isn't a time refuses that event alone and adds the others",
    mixed.added === 1 && mixed.refused?.length === 1 && mixed.refused[0].uid === "order-42@bakery.example", mixed);

  // The feed's text: an all-day event that lasts days says so in days, as RFC 5545 asks beside a date. A calendar with
  // weekly series since 1998 in three zones has a VTIMEZONE for each, made from one formatter for each zone, not one for
  // each day of 30 years, so the feed is written within the edge runtime's time.
  await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Stock holiday", dtstart: "2026-12-28", duration: "P2D", all_day: true }, false]);
  for (const [summary, tzid] of [["Old rota, London", "Europe/London"], ["Old rota, New York", "America/New_York"], ["Old rota, Sydney", "Australia/Sydney"]]) {
    await as(ann, "fabrik_event_save", [{ calendar: rota, summary, dtstart: "1998-01-05T09:00", duration: "PT1H", tzid, rrule: "FREQ=WEEKLY;BYDAY=MO" }, false]);
  }
  const RealFormat = Intl.DateTimeFormat;
  let formats = 0;
  (Intl as any).DateTimeFormat = new Proxy(RealFormat, {
    construct(t, args) { formats++; return Reflect.construct(t, args); }, apply(t, self, args) { formats++; return Reflect.apply(t, self, args); },
  });
  let oldText = "";
  try { oldText = await (await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${feedOn.token}`), read)).text(); }
  finally { (Intl as any).DateTimeFormat = RealFormat; }
  const flat = oldText.replace(/\r\n /g, "");
  check("the feed writes an all-day event's duration in days, and the zones of series since 1998 from one formatter each",
    /\r\nDURATION:P2D\r\n/.test(flat) && !/DURATION:PT172800S/.test(flat) && formats <= 10 && /TZID:Australia\/Sydney/.test(flat)
      && /\r\nDTSTART:19980101T000000\r\n/.test(flat) && parseIcal(oldText).problems.length === 0,
    { formats, durations: flat.match(/DURATION:[^\r]*/g), problems: parseIcal(oldText).problems });

  const [{ z }] = await sql`select authorisation_id as z from fabrik.authorisation where executor_actor_id = ${a}::uuid and revoked_at is null`;
  await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: admin, role: "authenticated" })}, true)`;
    await tx`select fabrik_private.revoke_authorisation(${z}::uuid, 'Calendar stand-in')`;
  });
  const revoked = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${feedOn.token}`), read);
  await sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${a}::uuid, (select scope_id from fabrik.scope where code='cal_team'),
    array['activity','decision','evidence','model'], null::uuid, array['read','create','edit'], null::timestamptz, 'Calendar stand-in again')`;
  const restored = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${feedOn.token}`), read);
  check("a shared calendar's feed answers 404 once the person who turned it on may no longer change the calendar",
    revoked.status === 404 && !(await revoked.text()).includes("Stock") && restored.status === 200, { revoked: revoked.status, restored: restored.status });
  await restored.body?.cancel();
  await as(ann, "fabrik_calendar_feed", [rota, false]);
  const off = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${feedOn.token}`), read);
  const madeUp = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${"0".repeat(64)}`), read);
  check("a feed turned off, and an address no feed has, answer 404 and nothing of the calendar",
    off.status === 404 && madeUp.status === 404 && !(await off.text()).includes("Stock") && !(await madeUp.text()).includes("Stock"), { off: off.status, madeUp: madeUp.status });

  // A uid and a rule holding a line break, as an import could carry, can't add a line of their own to the file.
  const one = (await as(ann, "fabrik_calendar_events", ["2026-12-01", "2027-02-01", [rota], null])).events.find((e: StoredEvent) => e.uid === suid && !e.recurrence_id);
  const forged = writeCalendar([{ ...one, uid: "x\r\nATTENDEE:mailto:intruder@elsewhere.example", rrule: "FREQ=WEEKLY\nORGANIZER:mailto:intruder@elsewhere.example" }], { name: "Shop rota" });
  const forgedBack = parseIcal(forged);
  check("a line break in a uid or a rule is dropped, so it adds no attendee or organizer to the file",
    !/^(ATTENDEE|ORGANIZER)[:;].*intruder/m.test(forged) && forgedBack.events.length === 1 && forgedBack.events[0].attendees.length === 0 && !forgedBack.events[0].organizer,
    forged.split("\r\n").filter((l) => l.includes("intruder")));

  // A reply to an invitation the mailbox sent.
  const invite = await as(ann, "fabrik_event_save", [{ summary: "Tasting", dtstart: "2026-12-18T15:00", dtend: "2026-12-18T16:00", tzid: "Europe/London",
    organizer: { email: "orders@bakery.example", name: "Bakery orders" }, attendees: [{ email: "cleo@customer.example", name: "Cleo" }] }, false]);
  const iuid = invite.event.uid;
  const replyText = (partstat: string, sequence: number) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Stand-in//EN", "METHOD:REPLY", "BEGIN:VEVENT",
    `UID:${iuid}`, `DTSTAMP:2026121${sequence}T120000Z`, `SEQUENCE:${sequence}`, "ORGANIZER:mailto:orders@bakery.example",
    `ATTENDEE;CN=Cleo;PARTSTAT=${partstat}:mailto:cleo@customer.example`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const partstat = async () => (await sql`select attendees->0->>'partstat' as p from fabrik.calendar_event where uid=${iuid} and recurrence_id is null`)[0].p;
  const reply = async (text: string, mailbox: string) => {
    let n = 0;
    for (const r of repliesOf(text)) {
      n += (await sql`select fabrik_private.calendar_reply(${r.uid}, ${r.recurrence_id}::timestamptz, ${r.email}, ${r.partstat}, ${mailbox}, ${r.sequence}, ${r.stamp}::timestamptz) as n`)[0].n;
    }
    return n;
  };
  const wrongBox = await reply(replyText("ACCEPTED", 0), "someone@elsewhere.example");
  const accepted = await reply(replyText("ACCEPTED", 0), "orders@bakery.example");
  const afterAccept = await partstat();
  await as(ann, "fabrik_event_save", [{ uid: iuid, dtstart: "2026-12-18T15:30" }, false]);
  const stale = await reply(replyText("DECLINED", 0), "orders@bakery.example");
  check("a REPLY sets the attendee's partstat on the event its mailbox organizes; one to another mailbox's event, or to an older sequence, changes nothing",
    wrongBox === 0 && accepted === 1 && afterAccept === "ACCEPTED" && stale === 0 && (await partstat()) === "ACCEPTED"
      && (await sql`select count(*)::int as n from fabrik_private.calendar_event_version where uid=${iuid} and change='replied' and by_whom='cleo@customer.example'`)[0].n === 1,
    { wrongBox, accepted, afterAccept, stale });
} catch (err) {
  check("the calendar step ran to its end", false, String((err as Error)?.stack ?? err));
} finally {
  await sql.end();
}
console.log(failed ? `${failed} calendar check(s) failed` : "every calendar check passed");
if (failed) Deno.exit(1);
