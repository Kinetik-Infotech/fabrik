import postgres from "npm:postgres@3.4.9";
import { occurrencesBetween, repliesOf, type StoredEvent } from "../../setup/functions/_shared/ical/calendar.ts";
import { parseIcal } from "../../setup/functions/_shared/ical/parse.ts";
import { expandSeries } from "../../setup/functions/_shared/ical/recurrence.ts";
import { answerFeed } from "../../setup/functions/calendar-feed/index.ts";
import { fold, ruleOut, writeCalendar } from "../../setup/functions/_shared/ical/write.ts";
import { MOST_WORK } from "../../setup/functions/_shared/ical/calendar.ts";
import { run as changesHook } from "../../plugins/fabrik/hooks/changes.mjs";

const DB = Deno.env.get("STAND_IN_DB")!;
let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen).slice(0, 2000)}`}`);
  if (!ok) failed++;
}
const sql = postgres(DB, { max: 1, prepare: false, onnotice() {} });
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

  const annCals = (await as(ann, "fabrik_calendars", [])).calendars;
  const beaCals = (await as(bea, "fabrik_calendars", [])).calendars;
  check("each person has one calendar of their own, which only they read",
    annCals.length === 1 && annCals[0].own === true && annCals[0].changes === true && beaCals.length === 1 && beaCals[0].calendar_id !== annCals[0].calendar_id,
    { annCals, beaCals });

  const shared = { name: "Shop rota", scope: "cal_team", colour: "#2f6fdf", tzid: "Europe/London", reason: "Stand-in" };
  const sharedPreview = await as(ann, "fabrik_calendar_save", [shared, true]);
  const countCals = async () => (await sql`select count(*)::int as n from fabrik.calendar`)[0].n;
  const before = await countCals();
  const made = await as(ann, "fabrik_calendar_save", [shared, false]);
  check("a shared calendar's preview saves nothing, and the save makes it in its scope",
    sharedPreview.preview === true && made.calendar?.name === "Shop rota" && made.calendar?.scope_name === "Bakery team" && (await countCals()) === before + 1,
    { sharedPreview, made });
  const rota = made.calendar.calendar_id;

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

  const holiday = await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Shop closed", dtstart: "2026-12-25", dtend: "2026-12-26", all_day: true }, false]);
  const call = await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Flour supplier call", dtstart: "2026-12-22T09:30", dtend: "2026-12-22T10:00", tzid: "America/New_York" }, false]);
  w = await week(ann, "2026-12-21", "2026-12-28", [rota]);
  const day = w.occurrences.find((o) => o.uid === holiday.event.uid), ny = w.occurrences.find((o) => o.uid === call.event.uid);
  check("an all-day event reads as its day, and an event in New York at its own clock and the instant it is in UTC",
    day?.all_day === true && day.start_local === "2026-12-25" && day.end_local === "2026-12-25" && ny?.start_local === "2026-12-22T09:30:00" && ny.start === "2026-12-22T14:30:00.000Z" && ny.tzid === "America/New_York",
    { day, ny });

  const beaWeek = await week(bea, "2026-12-01", "2027-02-01");
  const beaCancel = await as(bea, "fabrik_event_cancel", [suid, null, false, null, null]);
  const beaRead = await as(bea, "fabrik_calendar_events", ["2026-12-01", "2027-02-01", [rota], null]);
  check("a person who reads no scope of a shared calendar sees none of its events, can't name it, and can't cancel one",
    beaWeek.occurrences.length === 0 && beaRead.events.length === 0 && beaCancel.refused === true && !JSON.stringify(beaWeek.got).includes("Stock take"),
    { beaWeek: beaWeek.got, beaCancel, beaRead });

  const imported = (summary: string, sequence: number) => ({ uid: "order-42@bakery.example", summary, dtstart: "2026-12-16T08:00:00Z", dtend: "2026-12-16T08:30:00Z", sequence });
  const firstIn = await as(ann, "fabrik_events_import", [rota, [imported("Delivery", 1)], false, false]);
  const newer = await as(ann, "fabrik_events_import", [rota, [imported("Delivery, moved", 3)], false, false]);
  const older = await as(ann, "fabrik_events_import", [rota, [imported("Delivery, old", 2)], false, false]);
  const kept = (await sql`select summary, sequence from fabrik.calendar_event where uid='order-42@bakery.example'`);
  check("an import adds an event by uid, a higher sequence replaces it, and a lower one is kept out",
    firstIn.added === 1 && newer.replaced === 1 && older.kept === 1 && kept.length === 1 && kept[0].summary === "Delivery, moved" && kept[0].sequence === 3,
    { firstIn, newer, older, kept });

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
  let mixed: any;
  try {
    mixed = await as(ann, "fabrik_events_import", [rota, [{ ...imported("Delivery, stamped", 3), last_modified: "not a time" },
      { uid: "rolls@bakery.example", summary: "Rolls", dtstart: "2026-12-17T08:00:00Z", dtend: "2026-12-17T08:30:00Z" }], false, false]);
  } catch (err) { mixed = { error: (err as Error).message }; }
  check("an import that brings one event with a value that isn't a time refuses that event alone and adds the others",
    mixed.added === 1 && mixed.refused?.length === 1 && mixed.refused[0].uid === "order-42@bakery.example", mixed);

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
  const keptAgent = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${keptAgent}, 'agent@bakery.example')`;
  const [{ kept: keptActor }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${keptAgent}::uuid, 'Rota agent', 'agent', ${a}::uuid, 'restricted', true) as kept`;
  await sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${keptActor}::uuid, (select scope_id from fabrik.scope where code='cal_team'),
    array['activity','decision','evidence','model'], null::uuid, array['read','create','edit'], null::timestamptz, 'Calendar stand-in')`;
  const callAs = (user: string, fn: string, ...args: unknown[]) => as(user, fn, args);
  const refusedWith = async (run: Promise<any>) => { try { const got = await run; return got?.refused ? String(got.problem ?? JSON.stringify(got)) : ""; } catch (err) { return (err as Error).message; } };
  const shopVisit = await callAs(ann, "fabrik_event_save", { calendar: rota, summary: "Oven service", dtstart: "2026-12-11T10:00", duration: "PT1H" }, false);
  const calendarState = async () => JSON.stringify((await sql`select (select count(*)::int from fabrik.calendar) as calendars, (select count(*)::int from fabrik.calendar_event) as events,
    (select count(*)::int from fabrik_private.calendar_change) as changes, (select count(*)::int from fabrik_private.calendar_event_version) as versions,
    (select status from fabrik.calendar_event where uid = ${shopVisit.event.uid}) as visit, (select feed_token_hash from fabrik.calendar where calendar_id = ${rota}::uuid) as feed`)[0]);
  const calendarWrites: [string, unknown[], boolean][] = [
    ["fabrik_event_save", [{ calendar: rota, summary: "Agent's event", dtstart: "2026-12-11T12:00", duration: "PT1H" }], true],
    ["fabrik_event_save", [{ uid: shopVisit.event.uid, summary: "Agent's change" }], true],
    ["fabrik_event_cancel", [shopVisit.event.uid, null], true],
    ["fabrik_events_import", [rota, [{ uid: "agent-1@shop.example", summary: "Agent's import", dtstart: "2026-12-11T13:00:00Z", dtend: "2026-12-11T14:00:00Z" }]], true],
    ["fabrik_calendar_save", [{ name: "Agent's calendar", scope: "cal_team" }], true],
    ["fabrik_calendar_save", [{ calendar: rota, colour: "#112233" }], true],
    ["fabrik_calendar_feed", [rota, true], false],
    ["fabrik_calendar_feed", [rota, false], false]];
  const stateBefore = await calendarState();
  const approvalAnswers: { fn: string; preview: boolean | null; refused: string }[] = [];
  for (const [fn, args, previews] of calendarWrites) {
    const preview = previews ? (await callAs(keptAgent, fn, ...args, true))?.preview === true : null;
    approvalAnswers.push({ fn, preview, refused: await refusedWith(callAs(keptAgent, fn, ...args, ...(previews ? [false] : []))) });
  }
  const unsaid = await refusedWith(callAs(keptAgent, "fabrik_event_save", calendarWrites[0][1][0], null));
  const stateAfter = await calendarState();
  check("an actor whose every save needs a person's approval previews each calendar change and makes none, nor turns a feed on or off",
    approvalAnswers.every((x) => x.preview !== false && /needs a person's approval/.test(x.refused)) && /needs a person's approval/.test(unsaid) && stateBefore === stateAfter,
    { approvalAnswers, unsaid, stateBefore, stateAfter });
  const feedByAgent = async (needsApproval: boolean) => {
    await sql.begin(async (tx) => {
      await tx`select set_config('fabrik.provisioning_actor', ${h}, true)`;
      await tx`update fabrik.actor set requires_human_approval = ${needsApproval} where actor_id = ${keptActor}::uuid`;
    });
    const r = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${feedOn.token}`), read);
    return { status: r.status, text: await r.text() };
  };
  const [{ hash: annHash }] = await sql`select feed_token_hash as hash from fabrik.calendar where calendar_id = ${rota}::uuid`;
  await sql`update fabrik.calendar set feed_by = ${keptActor}::uuid where calendar_id = ${rota}::uuid`;
  const freeFeed = await feedByAgent(false), keptFeed = await feedByAgent(true);
  await sql`update fabrik.calendar set feed_by = ${a}::uuid, feed_token_hash = ${annHash} where calendar_id = ${rota}::uuid`;
  check("a feed turned on by an actor whose every save needs a person's approval answers 404",
    freeFeed.status === 200 && keptFeed.status === 404 && !keptFeed.text.includes("Stock"), { free: freeFeed.status, kept: keptFeed.status });
  await as(ann, "fabrik_calendar_feed", [rota, false]);
  const off = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${feedOn.token}`), read);
  const madeUp = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${"0".repeat(64)}`), read);
  check("a feed turned off, and an address no feed has, answer 404 and nothing of the calendar",
    off.status === 404 && madeUp.status === 404 && !(await off.text()).includes("Stock") && !(await madeUp.text()).includes("Stock"), { off: off.status, madeUp: madeUp.status });

  const freezer = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Freezer count", dtstart: "2027-03-08T09:00", dtend: "2027-03-08T09:30", tzid: "Europe/London", rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=4" }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: freezer, recurrence_id: "2027-03-08T09:00", dtstart: "2027-03-05T09:00" }, false]);
  const early = (await week(ann, "2027-03-04", "2027-03-07", [rota])).occurrences.map((o) => `${o.summary} ${o.start_local}`);
  const earlyWords = (await as(ann, "fabrik_calendar_events", ["2027-03-04", "2027-03-07", [rota], "freezer"])).events.length;
  check("a first occurrence moved to before its series starts is read on its new day, by its days and by its words",
    JSON.stringify(early) === '["Freezer count 2027-03-05T09:00:00"]' && earlyWords === 2, { early, earlyWords });

  const round = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Round", dtstart: "2027-05-03T09:00", dtend: "2027-05-03T09:30", tzid: "Europe/London", rrule: "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270607T080000Z", exdate: ["2027-05-24T09:00"] }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: round, recurrence_id: "2027-05-10T09:00", summary: "Round, own title" }, false]);
  await as(ann, "fabrik_event_cancel", [round, "2027-05-17T09:00", false, null, null]);
  await as(ann, "fabrik_event_save", [{ uid: round, recurrence_id: "2027-05-31T09:00", dtstart: "2027-06-01T15:00" }, false]);
  const rounds = async () => (await week(ann, "2027-05-01", "2027-07-01", [rota])).occurrences.filter((o) => o.uid === round).map((o) => `${o.summary} ${o.start_local.slice(5, 16)}-${o.end_local.slice(11, 16)}`);
  const moveRound = { uid: round, dtstart: "2027-05-03T11:00" };
  const roundPreview = await as(ann, "fabrik_event_save", [moveRound, true]);
  const unmoved = await rounds();
  await as(ann, "fabrik_event_save", [moveRound, false]);
  const later = await rounds();
  await as(ann, "fabrik_event_save", [{ uid: round, dtstart: "2027-05-11T08:00", rrule: "FREQ=WEEKLY;BYDAY=TU;UNTIL=20270615T070000Z" }, false]);
  const nextWeek = await rounds();
  await as(ann, "fabrik_event_save", [{ uid: round, dtstart: "2027-05-04T08:00" }, false]);
  const weekBack = await rounds();
  check("moving a whole series moves its changed, cancelled and skipped occurrences and its end with it: none comes back, and none shows twice",
    roundPreview.changed_occurrences_moved === 3 && JSON.stringify(unmoved) === JSON.stringify(["Round 05-03T09:00-09:30", "Round, own title 05-10T09:00-09:30", "Round 06-01T15:00-15:30", "Round 06-07T09:00-09:30"])
      && JSON.stringify(later) === JSON.stringify(["Round 05-03T11:00-11:30", "Round, own title 05-10T11:00-11:30", "Round 06-01T15:00-15:30", "Round 06-07T11:00-11:30"]),
    { moves: roundPreview.changed_occurrences_moved, unmoved, later });
  const tuesdays = ["Round, own title 05-11T08:00-08:30", "Round 06-01T15:00-15:30", "Round 06-08T08:00-08:30", "Round 06-15T08:00-08:30"];
  check("a series moved to another weekday takes its changed, cancelled and skipped occurrences to that day, and starting it a week earlier leaves them where they are",
    JSON.stringify(nextWeek) === JSON.stringify(tuesdays) && JSON.stringify(weekBack) === JSON.stringify(["Round 05-04T08:00-08:30", ...tuesdays]), { nextWeek, weekBack });
  const kept3 = (await as(ann, "fabrik_event_save", [{ uid: round, dtstart: "2027-05-04", all_day: true }, false])).saved && await rounds();
  check("a series made all-day takes its changed occurrences with it, and none shows twice",
    JSON.stringify(kept3) === JSON.stringify(["Round 05-04-", "Round, own title 05-11-", "Round 06-01-", "Round 06-08-", "Round 06-15-"]), kept3);

  const shiftSeries = async (title: string, first: string, rule: string, cancelled: string, own: string | null, move: Record<string, unknown>, from: string, to: string, more: Record<string, unknown> = {}) => {
    const id = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: title, dtstart: `${first}T09:00`, dtend: `${first}T10:00`, tzid: "Europe/London", rrule: rule, ...more }, false])).event.uid;
    await as(ann, "fabrik_event_cancel", [id, `${cancelled}T09:00`, false, null, null]);
    if (own) await as(ann, "fabrik_event_save", [{ uid: id, recurrence_id: `${own}T09:00`, summary: `${title}, own` }, false]);
    const seen = await as(ann, "fabrik_event_save", [{ uid: id, ...move }, true]);
    await as(ann, "fabrik_event_save", [{ uid: id, ...move }, false]);
    const days = (await week(ann, from, to, [rota])).occurrences.filter((o) => o.uid === id).map((o) => `${o.summary === title ? "" : "own "}${o.start_local.slice(0, 10)}`).join(" ");
    return { days, moved: seen.changed_occurrences_moved, dropped: seen.changed_occurrences_dropped };
  };
  const shifts = {
    lastDay: await shiftSeries("Month end", "2027-01-31", "FREQ=MONTHLY;COUNT=5", "2027-04-30", "2027-02-28", { dtstart: "2027-01-30T09:00" }, "2027-01-01", "2027-07-01"),
    nthDay: await shiftSeries("Second Tuesday", "2027-07-13", "FREQ=MONTHLY;BYDAY=2TU;COUNT=5", "2027-09-14", "2027-10-12", { dtstart: "2027-07-21T09:00", rrule: "FREQ=MONTHLY;BYDAY=3WE;COUNT=5" }, "2027-07-01", "2027-12-31"),
    nextMonth: await shiftSeries("Late in the month", "2027-01-28", "FREQ=MONTHLY;COUNT=4", "2027-01-28", "2027-03-28", { dtstart: "2027-02-02T09:00" }, "2027-01-01", "2027-07-01"),
    quarterly: await shiftSeries("Each quarter", "2027-01-10", "FREQ=MONTHLY;INTERVAL=3;COUNT=4", "2027-04-10", "2027-07-10", { dtstart: "2027-02-10T09:00" }, "2027-01-01", "2028-01-31"),
    fortnightly: await shiftSeries("Each fortnight", "2027-05-03", "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;COUNT=4", "2027-05-17", "2027-05-31", { dtstart: "2027-05-10T09:00" }, "2027-05-01", "2027-08-01"),
    twoDays: await shiftSeries("Twice a week", "2027-05-03", "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6", "2027-05-12", "2027-05-19", { dtstart: "2027-05-04T09:00", rrule: "FREQ=WEEKLY;BYDAY=TU,FR;COUNT=6" }, "2027-05-01", "2027-07-01"),
  };
  const yearly = await shiftSeries("Each year", "2027-01-10", "FREQ=YEARLY;COUNT=3", "2028-01-10", null, { dtstart: "2027-11-10T09:00" }, "2028-01-01", "2029-01-31");
  check("a monthly, quarterly, fortnightly, yearly or twice-weekly series moved to other days takes its changed and cancelled occurrences to the days its rule now gives",
    shifts.lastDay.days === "2027-01-30 own 2027-02-28 2027-03-30 2027-05-30" && shifts.nthDay.days === "2027-07-21 2027-08-18 own 2027-10-20 2027-11-17"
      && shifts.nextMonth.days === "2027-03-02 own 2027-04-02 2027-05-02" && shifts.quarterly.days === "2027-02-10 own 2027-08-10 2027-11-10"
      && shifts.fortnightly.days === "2027-05-10 own 2027-06-07 2027-06-21" && shifts.twoDays.days === "2027-05-04 2027-05-07 2027-05-11 2027-05-18 own 2027-05-21"
      && yearly.days === "", { shifts, yearly });
  const laterStart = await shiftSeries("Starts later", "2027-05-03", "FREQ=WEEKLY;BYDAY=MO;COUNT=4", "2027-05-24", "2027-05-10", { dtstart: "2027-05-17T09:00" }, "2027-05-01", "2027-08-01");
  check("a series moved to start later drops an occurrence changed on its own before the new start, and its preview counts it apart",
    laterStart.days === "2027-05-17 2027-05-31 2027-06-07" && laterStart.moved === 1 && laterStart.dropped === 1, laterStart);
  const endsOn = await shiftSeries("Ends on a date", "2027-05-03", "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270524", "2027-05-10", null, { dtstart: "2027-05-03T11:00" }, "2027-05-01", "2027-08-01");
  check("a series that ends on a date with no time keeps its last day when its time moves, and gains none", endsOn.days === "2027-05-03 2027-05-17 2027-05-24", endsOn);
  const listed = await shiftSeries("Listed days", "2027-05-03", "", "2027-05-10", "2027-05-03", { dtstart: "2027-05-04T09:00" }, "2027-05-01", "2027-08-01", { rdate: ["2027-05-10T09:00", "2027-05-20T09:00"] });
  check("a series of listed days whose first is moved takes that day's own change with it", listed.days === "own 2027-05-04 2027-05-20", listed);
  const wholeDay = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Whole day", dtstart: "2027-05-03T09:00", dtend: "2027-05-03T10:00", tzid: "Europe/London", rrule: "FREQ=WEEKLY;COUNT=2" }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: wholeDay, recurrence_id: "2027-05-10T09:00", summary: "Whole day, own" }, false]);
  const spans = async () => (await week(ann, "2027-05-01", "2027-11-30", [rota])).occurrences.filter((o) => o.uid === wholeDay).map((o) => `${o.start_local}>${o.end_local}`).join(" ");
  await as(ann, "fabrik_event_save", [{ uid: wholeDay, dtstart: "2027-05-03", all_day: true }, false]);
  const madeWhole = await spans();
  await as(ann, "fabrik_event_save", [{ uid: wholeDay, tzid: "America/New_York" }, false]);
  const otherZone = await spans();
  const overClocks = (await as(ann, "fabrik_event_save", [{ uid: wholeDay, tzid: "Europe/London", dtstart: "2027-10-31" }, false])).event;
  check("a timed series made all-day ends on the day it starts, keeps its days in another zone, and keeps its length over a clock change",
    madeWhole === "2027-05-03>2027-05-03 2027-05-10>2027-05-10" && otherZone === madeWhole && overClocks.dtstart_local === "20271031" && overClocks.dtend_local === "20271101",
    { madeWhole, otherZone, overClocks });

  const dawn = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Early round", dtstart: "2027-03-21T01:30", dtend: "2027-03-21T02:00", tzid: "Europe/London", rrule: "FREQ=WEEKLY;COUNT=3" }, false])).event.uid;
  const earlies = async () => (await week(ann, "2027-03-20", "2027-04-10", [rota])).occurrences.filter((o) => o.uid === dawn).map((o) => `${o.summary} ${o.start_local.slice(5, 16)}`).join(" | ");
  const skippedHour = await earlies();
  await as(ann, "fabrik_event_cancel", [dawn, "2027-03-28T01:30", false, null, null]);
  const gapCancelled = await earlies();
  await as(ann, "fabrik_event_save", [{ uid: dawn, recurrence_id: "2027-03-28T01:30", status: "confirmed", summary: "Early round, own" }, false]);
  const gapChanged = await earlies();
  check("an occurrence in the hour the clocks skip is cancelled and changed like any other, and never shows twice",
    skippedHour === "Early round 03-21T01:30 | Early round 03-28T02:30 | Early round 04-04T01:30" && gapCancelled === "Early round 03-21T01:30 | Early round 04-04T01:30"
      && gapChanged === "Early round 03-21T01:30 | Early round, own 03-28T02:30 | Early round 04-04T01:30", { skippedHour, gapCancelled, gapChanged });
  const pair = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Pair", dtstart: "2027-08-02T09:00", dtend: "2027-08-02T10:00", tzid: "Europe/London", rrule: "FREQ=DAILY;COUNT=10" }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: pair, recurrence_id: "2027-08-03T09:00", summary: "Pair, first" }, false]);
  await as(ann, "fabrik_event_save", [{ uid: pair, recurrence_id: "2027-08-04T09:00", summary: "Pair, second" }, false]);
  const pairs = async () => (await week(ann, "2027-08-01", "2027-11-01", [rota])).occurrences.filter((o) => o.uid === pair).map((o) => `${o.summary === "Pair" ? "" : o.summary.slice(6) + " "}${o.start_local.slice(5, 10)}`).join(" ");
  const toWeekly = { uid: pair, dtstart: "2027-08-06T09:00", rrule: "FREQ=WEEKLY;BYDAY=FR;COUNT=4" };
  const pairSeen = await as(ann, "fabrik_event_save", [toWeekly, true]);
  const pairBefore = await pairs();
  const pairSaved = await as(ann, "fabrik_event_save", [toWeekly, false]);
  const pairAfter = await pairs();
  check("a changed occurrence that a moved series gives no day to goes, and the preview counts it as the save does and changes nothing",
    pairSeen.changed_occurrences_moved === 0 && pairSeen.changed_occurrences_dropped === 2 && pairSaved.changed_occurrences_dropped === 2
      && pairBefore.startsWith("08-02 first 08-03 second 08-04 08-05") && pairAfter === "08-06 08-13 08-20 08-27", { pairSeen: [pairSeen.changed_occurrences_moved, pairSeen.changed_occurrences_dropped], pairBefore, pairAfter });
  const listedPair = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Listed pair", dtstart: "2027-09-06T09:00", dtend: "2027-09-06T10:00", tzid: "Europe/London", rdate: ["2027-09-13T09:00"] }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: listedPair, recurrence_id: "2027-09-06T09:00", summary: "Listed pair, first" }, false]);
  await as(ann, "fabrik_event_save", [{ uid: listedPair, recurrence_id: "2027-09-13T09:00", summary: "Listed pair, second" }, false]);
  const onto = { uid: listedPair, dtstart: "2027-09-13T09:00" };
  const ontoSeen = await as(ann, "fabrik_event_save", [onto, true]);
  const ontoSaved = await as(ann, "fabrik_event_save", [onto, false]);
  const ontoDays = (await week(ann, "2027-09-01", "2027-10-01", [rota])).occurrences.filter((o) => o.uid === listedPair).map((o) => `${o.summary} ${o.start_local.slice(5, 10)}`).join(" | ");
  check("two changed occurrences that a move sends to one start leave one, and the save says the other goes",
    ontoSeen.changed_occurrences_dropped === 1 && ontoSaved.saved === true && ontoSaved.changed_occurrences_dropped === 1 && ontoDays.split(" | ").length === 1 && ontoDays.endsWith("09-13"),
    { seen: [ontoSeen.changed_occurrences_moved, ontoSeen.changed_occurrences_dropped], saved: ontoSaved.saved ?? ontoSaved, ontoDays });
  const listedBack = { uid: listedPair, dtstart: "2027-09-06T09:00" };
  const listedSeen = await as(ann, "fabrik_event_save", [listedBack, true]);
  const listedSaved = await as(ann, "fabrik_event_save", [listedBack, false]);
  const listedDays = (await week(ann, "2027-09-01", "2027-10-01", [rota])).occurrences.filter((o) => o.uid === listedPair).map((o) => `${o.summary} ${o.start_local.slice(5, 10)}`).join(" | ");
  check("a changed occurrence moved to a start that only an occurrence gone before holds keeps its own details",
    ontoDays.split(" | ").length === 1 && listedSeen.changed_occurrences_dropped === 0 && listedSaved.changed_occurrences_dropped === 0 && listedDays === ontoDays.replace("09-13", "09-06"),
    { ontoDays, seen: [listedSeen.changed_occurrences_moved, listedSeen.changed_occurrences_dropped], saved: [listedSaved.changed_occurrences_moved, listedSaved.changed_occurrences_dropped], listedDays });
  const rules: [string, string][] = [["2027-01-05", "FREQ=DAILY;INTERVAL=3"], ["2027-05-11", "FREQ=DAILY;INTERVAL=3;BYDAY=TU,MO;BYMONTH=1,6"], ["2027-03-20", "FREQ=DAILY;BYMONTHDAY=15,-1"],
    ["2027-02-05", "FREQ=DAILY;BYDAY=FR;BYSETPOS=1"], ["2027-02-05", "FREQ=DAILY;BYSETPOS=2"], ["2027-03-09", "FREQ=WEEKLY;INTERVAL=2;BYDAY=WE,SA,SU;WKST=SU"],
    ["2027-10-12", "FREQ=WEEKLY;BYDAY=TH;BYMONTH=12"], ["2027-04-05", "FREQ=WEEKLY;BYDAY=MO,WE,FR;BYSETPOS=-1"], ["2027-04-13", "FREQ=WEEKLY;BYMONTHDAY=13"],
    ["2027-07-21", "FREQ=WEEKLY;INTERVAL=2;BYDAY=TH;BYMONTH=6;WKST=MO"], ["2027-01-31", "FREQ=MONTHLY"], ["2027-08-13", "FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13"],
    ["2028-07-22", "FREQ=MONTHLY;INTERVAL=4;BYDAY=5SU,-2TU;BYMONTHDAY=30,-1;BYSETPOS=-1"], ["2027-01-29", "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"],
    ["2027-03-09", "FREQ=MONTHLY;INTERVAL=2;BYDAY=2TU;BYMONTH=3,9"], ["2028-02-29", "FREQ=YEARLY"], ["2028-07-16", "FREQ=YEARLY;BYDAY=SU"],
    ["2028-08-19", "FREQ=YEARLY;INTERVAL=2;BYDAY=SA,2MO"], ["2027-01-10", "FREQ=YEARLY;BYMONTH=1,6;BYSETPOS=2"], ["2027-03-28", "FREQ=YEARLY;BYMONTH=3,10;BYDAY=-1SU"],
    ["2027-05-15", "FREQ=YEARLY;BYMONTHDAY=15"], ["2027-06-09", "FREQ=YEARLY;INTERVAL=2;BYDAY=MO,1WE,TH;BYMONTHDAY=15,1;BYMONTH=1;BYSETPOS=1,-1"]];
  const apart: string[] = [];
  for (const [first, rule] of rules) {
    const stored = JSON.stringify({ rrule: rule, dtstart: `${first}T12:00:00Z`, tzid: "UTC" });
    const [{ days }] = await sql`select coalesce(array_agg(to_char(d, 'YYYYMMDD') order by d), '{}') as days from generate_series(${first}::date, ${first}::date + 1200, interval '1 day') d
      where fabrik_private.rule_gives(jsonb_populate_record(null::fabrik.calendar_event, ${stored}::text::jsonb), d::date)`;
    const read = expandSeries({ start: { value: `${first.replace(/-/g, "")}T120000`, tzid: "UTC", isDate: false, isUtc: false }, rrule: rule, exdates: [], rdates: [] } as never,
      { from: `${first}T00:00:00Z`, to: new Date(Date.parse(`${first}T00:00:00Z`) + 1201 * 86_400_000).toISOString(), zone: "UTC", cap: 100_000 });
    const given = read.occurrences.map((o) => o.civil.slice(0, 8));
    const missed = given.filter((d) => !days.includes(d)), added = (days as string[]).filter((d) => !given.includes(d));
    if (read.problem || missed.length || added.length) apart.push(`${first} ${rule}: ${read.problem ?? ""} the reader alone gives ${missed.slice(0, 3).join(" ") || "none"} of ${given.length}, the database alone ${added.slice(0, 3).join(" ") || "none"} of ${days.length}`);
  }
  console.log(`  repeat rules the database and the reader give different days: ${JSON.stringify(apart)}`);
  check("the database gives each repeat rule the days the reader gives, so a moved series keeps and drops the right occurrences", apart.length === 0, apart);
  const fewer = { dtstart: "2027-05-04T09:00", rrule: "FREQ=WEEKLY;BYDAY=TU;COUNT=3" };
  const lastKept = await shiftSeries("Fewer times", "2027-05-03", "FREQ=WEEKLY;BYDAY=MO;COUNT=10", "2027-06-28", "2027-05-17", fewer, "2027-05-01", "2027-08-01");
  const pastCount = await shiftSeries("Fewer times again", "2027-05-03", "FREQ=WEEKLY;BYDAY=MO;COUNT=10", "2027-05-10", "2027-06-28", fewer, "2027-05-01", "2027-08-01");
  const pastUntil = await shiftSeries("Ends sooner", "2027-05-03", "FREQ=WEEKLY;BYDAY=MO;COUNT=10", "2027-05-10", "2027-06-28", { dtstart: "2027-05-03T11:00", rrule: "FREQ=WEEKLY;BYDAY=MO;UNTIL=20270601T000000Z" }, "2027-05-01", "2027-08-01");
  check("a series moved and given an earlier end keeps an occurrence changed on its own at its last time, and drops one after its end",
    lastKept.days === "2027-05-04 2027-05-11 own 2027-05-18" && lastKept.moved === 1 && lastKept.dropped === 0
      && pastCount.days === "2027-05-04 2027-05-18" && pastCount.moved === 1 && pastCount.dropped === 1
      && pastUntil.days === "2027-05-03 2027-05-17 2027-05-24 2027-05-31" && pastUntil.moved === 1 && pastUntil.dropped === 1, { lastKept, pastCount, pastUntil });
  const thirteenth = await shiftSeries("Fridays", "2027-08-13", "FREQ=WEEKLY;BYDAY=FR;COUNT=8", "2027-08-27", "2027-08-20", { dtstart: "2027-08-13T10:00", rrule: "FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13;COUNT=3" }, "2027-08-01", "2027-12-31");
  check("a series moved to a repeat that names a weekday and a date drops an occurrence changed on its own on that weekday alone",
    thirteenth.days === "2027-08-13" && thirteenth.moved === 0 && thirteenth.dropped === 1, thirteenth);
  const outOfSkippedHour = async (title: string, more: Record<string, unknown>, own: boolean, cancelled: string | null) => {
    const id = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: title, dtstart: "2027-03-21T01:30", dtend: "2027-03-21T02:00", tzid: "Europe/London", rrule: "FREQ=WEEKLY;COUNT=4", ...more }, false])).event.uid;
    if (own) await as(ann, "fabrik_event_save", [{ uid: id, recurrence_id: "2027-03-28T01:30", summary: `${title}, own` }, false]);
    if (cancelled) await as(ann, "fabrik_event_cancel", [id, cancelled, false, null, null]);
    await as(ann, "fabrik_event_save", [{ uid: id, dtstart: "2027-03-21T03:00" }, false]);
    return (await week(ann, "2027-03-20", "2027-04-17", [rota])).occurrences.filter((o) => o.uid === id).map((o) => `${o.summary} ${o.start_local.slice(5, 16)}`).join(" | ");
  };
  const hourOwn = await outOfSkippedHour("Dawn", {}, true, "2027-04-04T01:30"), hourCancelled = await outOfSkippedHour("Dusk", {}, false, "2027-03-28T01:30"), hourSkipped = await outOfSkippedHour("Noon", { exdate: ["2027-03-28T01:30"] }, false, null);
  check("a series moved out of the hour the clocks skip takes that day's changed, cancelled or skipped occurrence to its new time: none shows twice, and none comes back",
    hourOwn === "Dawn 03-21T03:00 | Dawn, own 03-28T03:00 | Dawn 04-11T03:00" && hourCancelled === "Dusk 03-21T03:00 | Dusk 04-04T03:00 | Dusk 04-11T03:00"
      && hourSkipped === "Noon 03-21T03:00 | Noon 04-04T03:00 | Noon 04-11T03:00", { hourOwn, hourCancelled, hourSkipped });
  const [{ reader_moves: readerMoves, writer_moves: writerMoves }] = await sql`select has_function_privilege('fabrik_reader', p.oid, 'execute') as reader_moves, has_function_privilege('fabrik_writer', p.oid, 'execute') as writer_moves
    from pg_proc p where p.pronamespace = 'fabrik_private'::regnamespace and p.proname = 'move_occurrences'`;
  check("only the role that changes calendars may move a series' occurrences", readerMoves === false && writerMoves === true, { readerMoves, writerMoves });
  const repeats = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Repeat only", dtstart: "2029-04-02T09:00", dtend: "2029-04-02T10:00", tzid: "Europe/London", rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=8" }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: repeats, recurrence_id: "2029-04-09T09:00", summary: "Repeat only, Monday" }, false]);
  await as(ann, "fabrik_event_save", [{ uid: repeats, recurrence_id: "2029-04-11T09:00", summary: "Repeat only, Wednesday" }, false]);
  const repeatKept = () => sql`select sequence, last_modified::text as at from fabrik.calendar_event where uid = ${repeats} and summary = 'Repeat only, Monday' and deleted_at is null`.then((r: any) => `${r[0]?.sequence} ${r[0]?.at}`);
  const repeatKeptBefore = await repeatKept();
  const mondays = { uid: repeats, rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=4" };
  const mondaysSeen = await as(ann, "fabrik_event_save", [mondays, true]);
  const mondaysSaved = await as(ann, "fabrik_event_save", [mondays, false]);
  const mondayDays = (await week(ann, "2029-04-01", "2029-06-01", [rota])).occurrences.filter((o) => o.uid === repeats).map((o) => `${o.summary} ${o.start_local.slice(5, 10)}`).join(" | ");
  check("a change to the repeat alone drops an occurrence changed on its own that the new repeat no longer gives, and leaves the others as they were",
    mondaysSeen.changed_occurrences_moved === 0 && mondaysSeen.changed_occurrences_dropped === 1 && mondaysSaved.changed_occurrences_moved === 0 && mondaysSaved.changed_occurrences_dropped === 1
      && mondayDays === "Repeat only 04-02 | Repeat only, Monday 04-09 | Repeat only 04-16 | Repeat only 04-23" && (await repeatKept()) === repeatKeptBefore,
    { seen: [mondaysSeen.changed_occurrences_moved, mondaysSeen.changed_occurrences_dropped], saved: [mondaysSaved.changed_occurrences_moved, mondaysSaved.changed_occurrences_dropped], mondayDays, repeatKeptBefore, keptAfter: await repeatKept() });
  const repeatOnly = async (name: string, make: Record<string, unknown>, own: string[], cancelled: string[], change: Record<string, unknown>, again: Record<string, unknown> | null = null) => {
    const uid = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: name, tzid: "Europe/London", ...make }, false])).event.uid;
    for (const r of own) await as(ann, "fabrik_event_save", [{ uid, recurrence_id: r, summary: `${name}, own` }, false]);
    for (const r of cancelled) await as(ann, "fabrik_event_cancel", [uid, r, false, null]);
    const repeatCounts = (r: any) => `${r.changed_occurrences_moved}/${r.changed_occurrences_dropped}`;
    const seen = repeatCounts(await as(ann, "fabrik_event_save", [{ uid, ...change }, true]));
    const saved = repeatCounts(await as(ann, "fabrik_event_save", [{ uid, ...change }, false]));
    const after = again ? ` then ${repeatCounts(await as(ann, "fabrik_event_save", [{ uid, ...again }, false]))}` : "";
    const rows = (await sql`select to_char(e.recurrence_id at time zone 'Europe/London', 'MM-DD"T"HH24:MI') as rid, e.deleted_at is null as live, e.sequence,
      (select count(*)::int from fabrik_private.calendar_event_version v where v.event_id = e.event_id) as versions
      from fabrik.calendar_event e where e.uid = ${uid} and e.recurrence_id is not null order by e.recurrence_id`)
      .map((x: any) => `${x.rid} ${x.live ? "kept" : "gone"} s${x.sequence} v${x.versions}`).join(", ");
    const days = (await week(ann, "2029-03-01", "2029-08-01", [rota])).occurrences.filter((o) => o.uid === uid).map((o) => `${o.changed ? "*" : ""}${o.start_local.slice(5, 16)}`).join(" ");
    return `seen ${seen} saved ${saved}${after}; ${rows}; ${days}`;
  };
  const repeatTwice = { dtstart: "2029-04-02T09:00", dtend: "2029-04-02T10:00", rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=8" };
  const repeatFewer = await repeatOnly("Fewer times", repeatTwice, ["2029-04-09T09:00", "2029-04-23T09:00"], ["2029-04-04T09:00", "2029-04-25T09:00"],
    { rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4" }, { rrule: "FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3" });
  check("a repeat with fewer times drops the occurrences changed or cancelled on their own after its last, counts the changed one, and gives one already gone no further version",
    repeatFewer === "seen 0/1 saved 0/1 then 0/0; 04-04T09:00 kept s0 v1, 04-09T09:00 kept s0 v1, 04-23T09:00 gone s1 v2, 04-25T09:00 gone s1 v2; 04-02T09:00 *04-09T09:00", repeatFewer);
  const repeatUntil = await repeatOnly("Ends sooner", repeatTwice, ["2029-04-11T09:00", "2029-04-16T09:00"], [], { rrule: "FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20290411" });
  check("a repeat that ends on an earlier day keeps the changed occurrence on its last day and drops the one after",
    repeatUntil === "seen 0/1 saved 0/1; 04-11T09:00 kept s0 v1, 04-16T09:00 gone s1 v2; 04-02T09:00 04-04T09:00 04-09T09:00 *04-11T09:00", repeatUntil);
  const repeatFortnightly = await repeatOnly("Every other week", repeatTwice, ["2029-04-09T09:00", "2029-04-16T09:00"], [], { rrule: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=8" });
  check("a repeat every other week drops the changed occurrence in a week it leaves out and keeps the one in a week it gives",
    repeatFortnightly === "seen 0/1 saved 0/1; 04-09T09:00 gone s1 v2, 04-16T09:00 kept s0 v1; 04-02T09:00 04-04T09:00 *04-16T09:00 04-18T09:00 04-30T09:00 05-02T09:00 05-14T09:00 05-16T09:00", repeatFortnightly);
  const repeatExtras = await repeatOnly("Extras out", { ...repeatTwice, rdate: ["2029-04-05T14:00", "2029-04-09T14:00", "2029-04-12T09:00"] },
    ["2029-04-05T14:00", "2029-04-09T09:00", "2029-04-09T14:00", "2029-04-12T09:00"], [], { rdate: [] });
  check("taking the extra starts out drops the changed occurrences that stood on them, one on a day the rule gives at another time among them, and keeps the rule's own",
    repeatExtras === "seen 0/3 saved 0/3; 04-05T14:00 gone s1 v2, 04-09T09:00 kept s0 v1, 04-09T14:00 gone s1 v2, 04-12T09:00 gone s1 v2; 04-02T09:00 04-04T09:00 *04-09T09:00 04-11T09:00 04-16T09:00 04-18T09:00 04-23T09:00 04-25T09:00", repeatExtras);
  const repeatExtraIn = await repeatOnly("Extra in", repeatTwice, ["2029-04-09T09:00"], [], { rdate: ["2029-04-05T14:00"] });
  check("an added extra start drops nothing and leaves the changed occurrence with no new version",
    repeatExtraIn === "seen 0/0 saved 0/0; 04-09T09:00 kept s0 v1; 04-02T09:00 04-04T09:00 04-05T14:00 *04-09T09:00 04-11T09:00 04-16T09:00 04-18T09:00 04-23T09:00 04-25T09:00", repeatExtraIn);
  const repeatExtrasOnly = await repeatOnly("Extras only", { dtstart: "2029-04-02T09:00", dtend: "2029-04-02T10:00", rdate: ["2029-04-05T09:00", "2029-04-09T14:00"] },
    ["2029-04-05T09:00", "2029-04-09T14:00"], [], { rdate: [], rrule: "FREQ=WEEKLY;COUNT=3" });
  check("a rule in place of the extra starts drops the changed occurrences on them, though the rule gives one's day at another time",
    repeatExtrasOnly === "seen 0/2 saved 0/2; 04-05T09:00 gone s1 v2, 04-09T14:00 gone s1 v2; 04-02T09:00 04-09T09:00 04-16T09:00", repeatExtrasOnly);
  const repeatSkipOne = await repeatOnly("Skip one", repeatTwice, ["2029-04-09T09:00", "2029-04-11T09:00"], [], { exdate: ["2029-04-09T09:00"] });
  check("skipping a time changed on its own drops it, counted in the preview and the save, and keeps the other",
    repeatSkipOne === "seen 0/1 saved 0/1; 04-09T09:00 gone s1 v2, 04-11T09:00 kept s0 v1; 04-02T09:00 04-04T09:00 *04-11T09:00 04-16T09:00 04-18T09:00 04-23T09:00 04-25T09:00", repeatSkipOne);
  const repeatOnce = await repeatOnly("Once only", repeatTwice, ["2029-04-02T09:00", "2029-04-09T09:00"], ["2029-04-11T09:00"], { rrule: "" });
  check("an event that no longer repeats drops every occurrence changed or cancelled on its own, and counts the changed ones",
    repeatOnce === "seen 0/2 saved 0/2; 04-02T09:00 gone s1 v2, 04-09T09:00 gone s1 v2, 04-11T09:00 gone s1 v2; 04-02T09:00", repeatOnce);
  const repeatDaily = await repeatOnly("Whole days", { dtstart: "2029-04-02", all_day: true, rrule: "FREQ=DAILY;COUNT=10" }, ["2029-04-05", "2029-04-10"], [], { rrule: "FREQ=DAILY;COUNT=5" });
  check("an all-day repeat with fewer days keeps the changed day it still gives and drops the one after its last",
    repeatDaily === "seen 0/1 saved 0/1; 04-05T00:00 kept s0 v1, 04-10T00:00 gone s1 v2; 04-02 04-03 04-04 *04-05 04-06", repeatDaily);
  const repeatMonthly = await repeatOnly("Every other month", { dtstart: "2029-04-02T09:00", dtend: "2029-04-02T10:00", rrule: "FREQ=MONTHLY;BYDAY=1MO;COUNT=4" },
    ["2029-05-07T09:00", "2029-06-04T09:00"], [], { rrule: "FREQ=MONTHLY;INTERVAL=2;BYDAY=1MO;COUNT=4" });
  check("a monthly repeat every other month drops the changed occurrence in a month it leaves out and keeps the one it gives",
    repeatMonthly === "seen 0/1 saved 0/1; 05-07T09:00 gone s1 v2, 06-04T09:00 kept s0 v1; 04-02T09:00 *06-04T09:00", repeatMonthly);
  const repeatStops = await repeatOnly("Moves and stops", repeatTwice, ["2029-04-09T09:00", "2029-04-11T09:00"], [], { dtstart: "2029-04-03T10:00", dtend: "2029-04-03T11:00", rrule: "" });
  check("an event moved to a new start that also stops repeating drops every occurrence changed on its own, counted in the preview and the save",
    repeatStops.startsWith("seen 0/2 saved 0/2;") && !repeatStops.includes(" kept ") && repeatStops.endsWith("; 04-03T10:00"), repeatStops);
  const repeatOntoSkip = await repeatOnly("Moves onto a skip", { dtstart: "2029-05-07T09:00", dtend: "2029-05-07T10:00", rrule: "FREQ=WEEKLY;COUNT=6" }, ["2029-05-14T09:00"], [],
    { dtstart: "2029-05-08T09:00", dtend: "2029-05-08T10:00", exdate: ["2029-05-15T09:00"] });
  check("a move drops an occurrence changed on its own that lands on a start the event now skips",
    repeatOntoSkip === "seen 0/1 saved 0/1; 05-15T09:00 gone s1 v2; 05-08T09:00 05-22T09:00 05-29T09:00 06-05T09:00 06-12T09:00", repeatOntoSkip);
  const repeatSkipsGo = await repeatOnly("Stops with a skip", { ...repeatTwice, exdate: ["2029-04-04T09:00"] }, ["2029-04-09T09:00"], [], { rrule: "" });
  const [{ skipsLeft }] = await sql`select cardinality(exdate)::int as "skipsLeft" from fabrik.calendar_event where summary = 'Stops with a skip' and recurrence_id is null`;
  check("an event that no longer repeats keeps no skipped start", repeatSkipsGo.startsWith("seen 0/1 saved 0/1;") && repeatSkipsGo.endsWith("; 04-02T09:00") && skipsLeft === 0, { repeatSkipsGo, skipsLeft });
  {
    const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
    const make = async (e: Record<string, unknown>) => (await as(ann, "fabrik_event_save", [{ calendar: rota, tzid: "Europe/London", ...e }, false])).event.uid;
    const own = (uid: string, at: string, summary: string) => as(ann, "fabrik_event_save", [{ uid, recurrence_id: at, summary }, false]);
    const shown = async (uid: string) => (await week(ann, "2029-05-01", "2029-08-01", [rota])).occurrences.filter((o) => o.uid === uid).map((o) => `${o.summary} ${o.start_local.slice(5, 16)}`).join(" | ");
    const stored = (uid: string) => sql`select e.summary, e.deleted_at is not null as gone, e.sequence, (select count(*)::int from fabrik_private.calendar_event_version v where v.event_id = e.event_id) as versions
      from fabrik.calendar_event e where e.uid = ${uid} and e.recurrence_id is not null order by e.recurrence_id`.then((r: any) => r.map((x: any) => `${x.summary}${x.gone ? " gone" : ""} ${x.sequence} ${x.versions}`).join(" | "));
    const change = async (uid: string, to: Record<string, unknown>) => {
      const seen = await as(ann, "fabrik_event_save", [{ uid, ...to }, true]);
      const saved = await as(ann, "fabrik_event_save", [{ uid, ...to }, false]);
      return { seen: [seen.changed_occurrences_moved, seen.changed_occurrences_dropped], saved: [saved.changed_occurrences_moved, saved.changed_occurrences_dropped], shown: await shown(uid), stored: await stored(uid) };
    };
    const extra = await make({ summary: "Extra", dtstart: "2029-05-07T09:00", rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=4", rdate: ["2029-05-10T14:00", "2029-05-21T14:00"] });
    await own(extra, "2029-05-10T14:00", "Extra, Thursday"); await own(extra, "2029-05-14T09:00", "Extra, second"); await own(extra, "2029-05-21T14:00", "Extra, Monday afternoon");
    const fewer = await change(extra, { rdate: [] });
    const more = await change(extra, { rdate: ["2029-05-16T12:00"] });
    check("taking away a repeating event's extra starts drops the occurrences changed on those starts, one on a day the rule gives at another time among them, and adding a start drops none",
      same(fewer.seen, [0, 2]) && same(fewer.saved, [0, 2]) && fewer.shown === "Extra 05-07T09:00 | Extra, second 05-14T09:00 | Extra 05-21T09:00 | Extra 05-28T09:00"
        && fewer.stored === "Extra, Thursday gone 1 2 | Extra, second 0 1 | Extra, Monday afternoon gone 1 2" && same(more.seen, [0, 0]) && same(more.saved, [0, 0]) && more.stored === fewer.stored
        && more.shown === "Extra 05-07T09:00 | Extra, second 05-14T09:00 | Extra 05-16T12:00 | Extra 05-21T09:00 | Extra 05-28T09:00", { fewer, more });
    const ends = await make({ summary: "Ends", dtstart: "2029-05-07T09:00", rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=6" });
    await own(ends, "2029-05-14T09:00", "Ends, second"); await own(ends, "2029-06-04T09:00", "Ends, fifth"); await as(ann, "fabrik_event_cancel", [ends, "2029-06-11T09:00", false, null]);
    const three = await change(ends, { rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=3" });
    const two = await change(ends, { rrule: "FREQ=WEEKLY;BYDAY=MO;UNTIL=20290514T080000Z" });
    const six = await change(ends, { rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=6" });
    check("a repeat that ends sooner drops the occurrences changed after its end, counts only those not cancelled, and a later change to the repeat saves no version of one already gone or of one kept",
      same(three.seen, [0, 1]) && same(three.saved, [0, 1]) && three.shown === "Ends 05-07T09:00 | Ends, second 05-14T09:00 | Ends 05-21T09:00"
        && three.stored === "Ends, second 0 1 | Ends, fifth gone 1 2 | Ends gone 1 2" && same(two.seen, [0, 0]) && same(two.saved, [0, 0]) && two.stored === three.stored
        && two.shown === "Ends 05-07T09:00 | Ends, second 05-14T09:00" && same(six.saved, [0, 0]) && six.stored === three.stored
        && six.shown === "Ends 05-07T09:00 | Ends, second 05-14T09:00 | Ends 05-21T09:00 | Ends 05-28T09:00 | Ends 06-04T09:00 | Ends 06-11T09:00", { three, two, six });
    const skips = await make({ summary: "Skips", dtstart: "2029-05-07T09:00", rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=4" });
    await own(skips, "2029-05-14T09:00", "Skips, second"); await own(skips, "2029-05-21T09:00", "Skips, third");
    const skipped = await change(skips, { exdate: ["2029-05-14T09:00"] });
    check("skipping the start of an occurrence changed on its own drops it, and leaves the others as they were",
      same(skipped.seen, [0, 1]) && same(skipped.saved, [0, 1]) && skipped.shown === "Skips 05-07T09:00 | Skips, third 05-21T09:00 | Skips 05-28T09:00" && skipped.stored === "Skips, second gone 1 2 | Skips, third 0 1", skipped);
  }
  const twiceDaily = async (label: string, change: Record<string, unknown>) => {
    const uid = `twice-daily-${label}@bakery.example`;
    await as(ann, "fabrik_events_import", [rota, [
      { uid, summary: "Twice daily", dtstart: "2029-07-02T09:00", dtend: "2029-07-02T09:30", tzid: "Europe/London", rrule: "FREQ=DAILY;BYHOUR=9,15;COUNT=10" },
      { uid, recurrence_id: "2029-07-03T15:00", summary: "Twice daily, afternoon", dtstart: "2029-07-03T15:00", dtend: "2029-07-03T15:30", tzid: "Europe/London" },
      { uid, recurrence_id: "2029-07-04T09:00", summary: "Twice daily, morning", dtstart: "2029-07-04T09:00", dtend: "2029-07-04T09:30", tzid: "Europe/London" }], false, false]);
    const seen = await as(ann, "fabrik_event_save", [{ uid, ...change }, true]);
    const saved = await as(ann, "fabrik_event_save", [{ uid, ...change }, false]);
    const rows = (await sql`select to_char(e.recurrence_id at time zone 'Europe/London', 'MM-DD"T"HH24:MI') as rid, e.deleted_at is null as live, e.sequence
      from fabrik.calendar_event e where e.uid = ${uid} and e.recurrence_id is not null order by e.recurrence_id`).map((x: any) => `${x.rid} ${x.live ? "kept" : "gone"} s${x.sequence}`).join(", ");
    return `seen ${seen.changed_occurrences_moved}/${seen.changed_occurrences_dropped} saved ${saved.changed_occurrences_moved}/${saved.changed_occurrences_dropped}; ${rows}`;
  };
  const twiceDailySkip = await twiceDaily("skip", { exdate: ["2029-07-08T09:00"] });
  const twiceDailyLater = await twiceDaily("later", { dtstart: "2029-07-02T10:00", dtend: "2029-07-02T10:30" });
  check("an imported event whose rule fabrik can't read keeps an occurrence changed on its own at another time of day, when another start is skipped and when the event moves",
    twiceDailySkip === "seen 0/0 saved 0/0; 07-03T15:00 kept s0, 07-04T09:00 kept s0" && twiceDailyLater === "seen 2/0 saved 2/0; 07-03T16:00 kept s1, 07-04T10:00 kept s1",
    { twiceDailySkip, twiceDailyLater });
  const stocktake = (await as(ann, "fabrik_event_save", [{ calendar: "Shop rota", tzid: "Europe/London", summary: "Stocktake", dtstart: "2029-08-01T10:00", duration: "PT1H30M" }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: stocktake, all_day: true }, false]);
  const stocktakeRow = (await sql`select all_day, duration::text as lasts from fabrik.calendar_event where uid = ${stocktake}`)[0];
  check("a timed event that lasts a length of time, made a whole-day event, lasts whole days", stocktakeRow?.all_day === true && stocktakeRow.lasts === "1 day", stocktakeRow);
  const kinds = async (summary: string, first: Record<string, unknown>, then: Record<string, unknown>) => {
    const uid = (await as(ann, "fabrik_event_save", [{ calendar: rota, tzid: "Europe/London", summary, ...first }, false])).event.uid;
    await as(ann, "fabrik_event_save", [{ uid, ...then }, false]);
    const [row] = await sql`select all_day, duration::text as lasts, dtend, (dtstart at time zone 'Europe/London')::text as starts from fabrik.calendar_event where uid = ${uid}`;
    await sql`update fabrik.calendar_event set deleted_at = now() where uid = ${uid}`;
    return row;
  };
  const nightShift = await kinds("Night shift", { dtstart: "2029-08-01T22:00", duration: "PT4H" }, { all_day: true });
  const lateShift = await kinds("Late shift", { dtstart: "2029-08-01T20:00", duration: "PT8H" }, { all_day: true });
  const fair = await kinds("Fair", { all_day: true, dtstart: "2029-08-06", duration: "P2D" }, { all_day: false, dtstart: "2029-08-06T09:00" });
  const fairHours = await kinds("Fair hours", { all_day: true, dtstart: "2029-08-06", duration: "P2D" }, { all_day: false, dtstart: "2029-08-06T09:00", duration: "PT3H" });
  check("a timed event that runs past midnight, given by how long it lasts and made a whole-day event, lasts both days it touched",
    [nightShift, lateShift].every((r) => r?.all_day === true && r.lasts === "2 days" && r.starts === "2029-08-01 00:00:00"), { nightShift, lateShift });
  check("a whole-day event given by how long it lasts, then given a time of day, keeps no length of whole days, and takes a length given with the time",
    fair?.all_day === false && fair.lasts === null && fair.dtend === null && fairHours?.all_day === false && fairHours.lasts === "03:00:00", { fair, fairHours });
  await sql`update fabrik.calendar_event set deleted_at = now() where uid = ${stocktake}`;
  const skipped = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Skipped", dtstart: "2027-03-21T01:30", dtend: "2027-03-21T02:00", tzid: "Europe/London", rrule: "FREQ=WEEKLY;COUNT=3", exdate: ["2027-03-28T01:30"] }, false])).event.uid;
  const skippedDays = (await week(ann, "2027-03-20", "2027-04-10", [rota])).occurrences.filter((o) => o.uid === skipped).map((o) => o.start_local.slice(5, 16)).join(" | ");
  check("a start skipped in the hour the clocks skip stays skipped", skippedDays === "03-21T01:30 | 04-04T01:30", skippedDays);
  const shown = async (id: string, from: string, to: string) => (await week(ann, from, to, [rota])).occurrences.filter((o) => o.uid === id).map((o) => `${o.summary} ${o.start_local.slice(0, 10)}`).join(" | ");
  const counted = (r: any) => `${r.changed_occurrences_moved} ${r.changed_occurrences_dropped}`;
  const run = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Run", dtstart: "2028-10-02T09:00", dtend: "2028-10-02T10:00", tzid: "Europe/London", rrule: "FREQ=DAILY;COUNT=10" }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: run, recurrence_id: "2028-10-10T09:00", summary: "Run, own" }, false]);
  const shorter = { uid: run, dtstart: "2028-10-03T09:00", rrule: "FREQ=DAILY;COUNT=3" };
  const runSeen = await as(ann, "fabrik_event_save", [shorter, true]);
  const runSaved = await as(ann, "fabrik_event_save", [shorter, false]);
  const runDays = await shown(run, "2028-10-01", "2028-11-01");
  const lasting = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Lasting", dtstart: "2028-11-06T09:00", dtend: "2028-11-06T10:00", tzid: "Europe/London", rrule: "FREQ=DAILY;COUNT=10" }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: lasting, recurrence_id: "2028-11-09T09:00", summary: "Lasting, last" }, false]);
  await as(ann, "fabrik_event_save", [{ uid: lasting, recurrence_id: "2028-11-14T09:00", summary: "Lasting, late" }, false]);
  const lastingSaved = await as(ann, "fabrik_event_save", [{ uid: lasting, dtstart: "2028-11-07T09:00", rrule: "FREQ=DAILY;UNTIL=20281109T090000Z" }, false]);
  const lastingDays = await shown(lasting, "2028-11-01", "2028-12-01");
  check("a changed occurrence after the last time a moved series gives goes, and one on its last time stays",
    counted(runSeen) === "0 1" && counted(runSaved) === "0 1" && runDays === "Run 2028-10-03 | Run 2028-10-04 | Run 2028-10-05"
      && counted(lastingSaved) === "1 1" && lastingDays === "Lasting 2028-11-07 | Lasting 2028-11-08 | Lasting, last 2028-11-09",
    { runSeen: counted(runSeen), runSaved: counted(runSaved), runDays, lastingSaved: counted(lastingSaved), lastingDays });
  const second = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "Second", dtstart: "2029-02-01T09:00", dtend: "2029-02-01T10:00", tzid: "Europe/London", rrule: "FREQ=YEARLY;BYMONTH=1,2;BYMONTHDAY=1;BYSETPOS=2" }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: second, recurrence_id: "2030-02-01T09:00", summary: "Second, own" }, false]);
  const secondSaved = await as(ann, "fabrik_event_save", [{ uid: second, dtstart: "2029-02-01T11:00", dtend: "2029-02-01T12:00" }, false]);
  const secondDays = await shown(second, "2030-01-01", "2030-12-31");
  check("a changed occurrence of a yearly event that picks its day by position stays when the event moves",
    counted(secondSaved) === "1 0" && secondDays === "Second, own 2030-02-01", { secondSaved: counted(secondSaved), secondDays });
  const there = (await as(ann, "fabrik_event_save", [{ calendar: rota, summary: "There", dtstart: "2029-09-03T09:00", dtend: "2029-09-03T10:00", tzid: "Europe/London", rdate: ["2029-09-10T09:00", "2029-09-17T09:00"] }, false])).event.uid;
  await as(ann, "fabrik_event_save", [{ uid: there, recurrence_id: "2029-09-03T09:00", summary: "There, first" }, false]);
  await as(ann, "fabrik_event_save", [{ uid: there, recurrence_id: "2029-09-10T09:00", summary: "There, second" }, false]);
  const thereSaved = await as(ann, "fabrik_event_save", [{ uid: there, dtstart: "2029-09-10T09:00" }, false]);
  await as(ann, "fabrik_event_save", [{ uid: there, recurrence_id: "2029-09-17T09:00", summary: "There, third" }, false]);
  const backSeen = await as(ann, "fabrik_event_save", [{ uid: there, dtstart: "2029-09-03T09:00" }, true]);
  const backSaved = await as(ann, "fabrik_event_save", [{ uid: there, dtstart: "2029-09-03T09:00" }, false]);
  const backDays = await shown(there, "2029-09-01", "2029-10-01");
  check("an event moved back keeps the changed occurrence whose earlier start a dropped one holds",
    counted(thereSaved) === "1 1" && counted(backSeen) === "2 0" && counted(backSaved) === "2 0" && backDays === "There, second 2029-09-03 | There, third 2029-09-17",
    { thereSaved: counted(thereSaved), backSeen: counted(backSeen), backSaved: counted(backSaved), backDays });

  const cat = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${cat}, 'cat@bakery.example')`;
  const [{ two }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${cat}::uuid, 'Cat Baker', 'human', null, 'restricted', false) as two`;
  await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('cal_split', 'Two grants', 'Stand-in scope', ${h}::uuid), ('cal_blind', 'No reading', 'Stand-in scope', ${h}::uuid)`;
  const grant = (code: string, actions: string[]) => sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${two}::uuid, (select scope_id from fabrik.scope where code=${code}),
    array['activity','decision','evidence','model'], null::uuid, ${actions}::text[], null::timestamptz, 'Calendar stand-in')`;
  const tried = async (fn: string, args: unknown[]) => { try { const r = await as(cat, fn, args); return r.refused ? `refused: ${r.problem}` : "saved"; } catch (err) { return `refused: ${(err as Error).message}`; } };
  await grant("cal_split", ["read"]);
  const readsOnly = await tried("fabrik_calendar_save", [{ scope: "cal_split", name: "Too soon" }, false]);
  await grant("cal_split", ["create", "edit"]);
  await grant("cal_blind", ["create", "edit"]);
  const splitMade = await tried("fabrik_calendar_save", [{ scope: "cal_split", name: "Split" }, false]);
  const splitEvent = await tried("fabrik_event_save", [{ calendar: "Split", summary: "Added", dtstart: "2027-01-04T10:00", dtend: "2027-01-04T11:00" }, false]);
  const blind = await tried("fabrik_calendar_save", [{ scope: "cal_blind", name: "Unseen" }, false]);
  check("a person who reads a scope by one grant and edits it by another makes a calendar there and changes it, and one who may not read the scope makes none",
    readsOnly !== "saved" && splitMade === "saved" && splitEvent === "saved" && blind !== "saved", { readsOnly, splitMade, splitEvent, blind });
  const splitId = (await as(cat, "fabrik_calendars", [])).calendars.find((c: any) => c.name === "Split")?.calendar_id ?? null;
  const splitFeed = splitId ? await as(cat, "fabrik_calendar_feed", [splitId, true]) : null;
  const splitAt = async () => { const r = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${splitFeed?.token}`), read); return { status: r.status, added: (await r.text()).includes("SUMMARY:Added") }; };
  const splitOn = await splitAt();
  const [reading] = await sql`select authorisation_id as id from fabrik.authorisation where executor_actor_id = ${two}::uuid and revoked_at is null and allowed_actions = array['read'] and scope_id = (select scope_id from fabrik.scope where code='cal_split')`;
  await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: admin, role: "authenticated" })}, true)`;
    await tx`select fabrik_private.revoke_authorisation(${reading.id}::uuid, 'Calendar stand-in')`;
  });
  const splitUnread = await splitAt();
  check("a calendar's feed answers while the person who turned it on reads the scope by one grant and edits it by another, and stops once they read it no more",
    splitOn.status === 200 && splitOn.added && splitUnread.status === 404 && !splitUnread.added, { splitFeed: splitFeed?.feed_on, splitOn, splitUnread });

  const one = (await as(ann, "fabrik_calendar_events", ["2026-12-01", "2027-02-01", [rota], null])).events.find((e: StoredEvent) => e.uid === suid && !e.recurrence_id);
  const forged = writeCalendar([{ ...one, uid: "x\r\nATTENDEE:mailto:intruder@elsewhere.example", rrule: "FREQ=WEEKLY\nORGANIZER:mailto:intruder@elsewhere.example" }], { name: "Shop rota" });
  const forgedBack = parseIcal(forged);
  check("a line break in a uid or a rule is dropped, so it adds no attendee or organizer to the file",
    !/^(ATTENDEE|ORGANIZER)[:;].*intruder/m.test(forged) && forgedBack.events.length === 1 && forgedBack.events[0].attendees.length === 0 && !forgedBack.events[0].organiser,
    forged.split("\r\n").filter((l) => l.includes("intruder")));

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
    wrongBox === 0 && accepted === 1 && afterAccept === "ACCEPTED" && stale === 0 && (await partstat()) === "NEEDS-ACTION"
      && (await sql`select count(*)::int as n from fabrik_private.calendar_event_version where uid=${iuid} and change='replied' and by_whom='cleo@customer.example'`)[0].n === 1,
    { wrongBox, accepted, afterAccept, stale });

  {
    const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
    const organizer = { email: "orders@bakery.example" }, cleo = { email: "cleo@customer.example", name: "Cleo" };
    const made = async (e: Record<string, unknown>) => (await as(ann, "fabrik_event_save", [{ calendar: "Shop rota", tzid: "Europe/London", ...e }, false])).event.uid as string;
    const change = (e: Record<string, unknown>) => as(ann, "fabrik_event_save", [e, false]);
    const answer = async (uid: string, at: string | null, partstat: string, sequence: number, stamp: string, box = "orders@bakery.example", email = "cleo@customer.example") =>
      (await sql`select fabrik_private.calendar_reply(${uid}, ${at}::timestamptz, ${email}, ${partstat}, ${box}, ${sequence}, ${stamp}::timestamptz) as n`)[0].n as number;
    const marks = async (uid: string, from: string, to: string) => (await week(ann, from, to)).occurrences.filter((o) => o.uid === uid)
      .map((o) => o.attendees.find((p) => p.email === cleo.email)?.partstat);
    const weekly = await made({ summary: "Weekly tasting", dtstart: "2027-02-01T15:00", dtend: "2027-02-01T16:00", rrule: "FREQ=WEEKLY;COUNT=4", organizer, attendees: [cleo] });
    const tastings = () => marks(weekly, "2027-02-01", "2027-03-01");
    const taken = { other: await answer(weekly, null, "ACCEPTED", 0, "2026-12-01T10:00:00Z", "someone@elsewhere.example"),
      stranger: await answer(weekly, null, "ACCEPTED", 0, "2026-12-01T10:00:00Z", "orders@bakery.example", "mallory@elsewhere.example"),
      whole: await answer(weekly, null, "ACCEPTED", 0, "2026-12-01T10:00:00Z"), wholeSeen: await tastings(),
      one: await answer(weekly, "2027-02-08T15:00:00Z", "DECLINED", 0, "2026-12-01T11:00:00Z"), oneSeen: await tastings(),
      older: await answer(weekly, "2027-02-08T15:00:00Z", "TENTATIVE", 0, "2026-12-01T10:30:00Z"), olderSeen: await tastings() };
    check("an answer to a series marks each occurrence, one to a single occurrence marks that one alone, and an older one, one from a stranger or to another mailbox's event changes nothing",
      taken.other === 0 && taken.stranger === 0 && taken.whole === 1 && same(taken.wholeSeen, ["ACCEPTED", "ACCEPTED", "ACCEPTED", "ACCEPTED"]) && taken.one === 1
        && same(taken.oneSeen, ["ACCEPTED", "DECLINED", "ACCEPTED", "ACCEPTED"]) && taken.older === 0 && same(taken.olderSeen, taken.oneSeen), taken);
    await change({ uid: weekly, location: "Counter" });
    const keptAnswers = await tastings();
    check("a change that keeps the time keeps every answer", same(keptAnswers, taken.oneSeen), keptAnswers);

    const march = (uid: string) => marks(uid, "2027-03-01", "2027-04-01");
    const swap = await made({ summary: "Handover", dtstart: "2027-03-01T10:00", dtend: "2027-03-01T11:00", rrule: "FREQ=WEEKLY;COUNT=4", organizer, attendees: [cleo] });
    await change({ uid: swap, recurrence_id: "2027-03-08T10:00", all_day: true });
    await change({ uid: swap, recurrence_id: "2027-03-15T10:00", tzid: "America/New_York", dtstart: "2027-03-15T09:00" });
    const dayAnswer = await answer(swap, "2027-03-08T10:00Z", "DECLINED", 1, "2026-12-01T10:00:00Z"), dayGiven = await march(swap);
    check("an answer to an occurrence changed to a whole day is marked on it", dayAnswer === 1 && same(dayGiven, ["NEEDS-ACTION", "DECLINED", "NEEDS-ACTION", "NEEDS-ACTION"]), { dayAnswer, dayGiven });
    const rounds = await made({ summary: "Rounds", dtstart: "2027-03-02T10:00", dtend: "2027-03-02T11:00", rrule: "FREQ=WEEKLY;COUNT=4", organizer, attendees: [cleo] });
    await change({ uid: rounds, recurrence_id: "2027-03-09T10:00", location: "Yard" });
    await change({ uid: rounds, recurrence_id: "2027-03-16T10:00", dtstart: "2027-03-17T10:00" });
    await answer(rounds, null, "ACCEPTED", 0, "2026-12-01T10:00:00Z");
    const wholeSeries = await march(rounds);
    await answer(rounds, "2027-03-23T10:00Z", "DECLINED", 0, "2026-12-01T12:00:00Z");
    await answer(rounds, null, "TENTATIVE", 0, "2026-12-01T11:00:00Z");
    const lateSeries = await march(rounds);
    await answer(rounds, null, "TENTATIVE", 0, "2026-12-01T13:00:00Z");
    const newestSeries = await march(rounds);
    check("an answer to a series marks an occurrence whose place alone changed, and not one moved since", same(wholeSeries, ["ACCEPTED", "ACCEPTED", "NEEDS-ACTION", "ACCEPTED"]), wholeSeries);
    check("a series answer that arrives late keeps a newer answer to one occurrence, and the newest answer wins",
      same(lateSeries, ["TENTATIVE", "TENTATIVE", "NEEDS-ACTION", "DECLINED"]) && same(newestSeries, ["TENTATIVE", "TENTATIVE", "NEEDS-ACTION", "TENTATIVE"]), { lateSeries, newestSeries });
    {
      const standUp = await made({ summary: "Stand-up", dtstart: "2027-03-04T10:00", dtend: "2027-03-04T10:15", rrule: "FREQ=WEEKLY;COUNT=3", organizer, attendees: [cleo] });
      const versions = async () => (await sql`select count(*)::int as n from fabrik_private.calendar_event_version where uid = ${standUp} and change = 'replied'`)[0].n as number;
      const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, "0")}:00Z`, oneDay = "2027-03-11T10:00Z";
      const first = await answer(standUp, null, "ACCEPTED", 0, at(0)), onceKept = await versions();
      let again = 0;
      for (let i = 1; i <= 5; i++) again += await answer(standUp, null, "ACCEPTED", 0, at(i));
      const againKept = await versions(), late = await answer(standUp, null, "DECLINED", 0, at(3)), lateSeen = await march(standUp);
      await answer(standUp, oneDay, "DECLINED", 0, at(6));
      const dayKept = await versions();
      for (let i = 7; i <= 9; i++) await answer(standUp, oneDay, "DECLINED", 0, at(i));
      const dayAgain = await versions(), dayLate = await answer(standUp, oneDay, "ACCEPTED", 0, at(8)), daySeen = await march(standUp);
      await answer(standUp, null, "ACCEPTED", 0, at(10));
      const wholeAgain = await versions(), wholeSeen = await march(standUp);
      const counted = { first, onceKept, again, againKept, late, lateSeen, dayKept, dayAgain, dayLate, daySeen, wholeAgain, wholeSeen };
      check("an answer a guest gives again is taken with its new time and adds no version of the event, and an older answer that arrives after it is passed over",
        first === 1 && onceKept === 1 && again === 5 && againKept === 1 && late === 0 && same(lateSeen, ["ACCEPTED", "ACCEPTED", "ACCEPTED"])
          && dayKept === 2 && dayAgain === 2 && dayLate === 0 && same(daySeen, ["ACCEPTED", "DECLINED", "ACCEPTED"]), counted);
      check("a series answer that replaces an answer to one occurrence is a change, and adds a version", wholeAgain === 3 && same(wholeSeen, ["ACCEPTED", "ACCEPTED", "ACCEPTED"]), counted);
      await sql`update fabrik.calendar_event set attendees = jsonb_set(attendees, '{0,answers}', (select jsonb_object_agg(to_char(timestamp '2028-01-01 10:00' + g * interval '1 day', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), jsonb_build_object('partstat', 'ACCEPTED', 'replied_at', '2026-12-01T10:20:00Z')) from generate_series(1, 100) g)) where uid = ${standUp} and recurrence_id is null`;
      const beyond = [await answer(standUp, oneDay, "DECLINED", 0, at(30)), await answer(standUp, oneDay, "DECLINED", 0, at(31))], beyondKept = await versions();
      check("an answer to one occurrence past the 100 an event keeps for a guest changes nothing, and adds no version", same(beyond, [0, 0]) && beyondKept === 3, { beyond, beyondKept });
      await sql`update fabrik.calendar_event set deleted_at = now() where uid = ${standUp}`;
    }
    const talk = await made({ summary: "Talk", dtstart: "2027-03-02T14:00", dtend: "2027-03-02T15:00", organizer, attendees: [cleo] });
    await change({ uid: talk, location: "Room 2" });
    await answer(talk, null, "ACCEPTED", 0, "2026-12-01T10:00:00Z");
    const afterPlace = await march(talk);
    await change({ uid: talk, attendees: [cleo, { email: "sam@supplier.example" }] });
    const afterGuest = await march(talk);
    await answer(talk, null, "TENTATIVE", 9, "2026-12-01T10:30:00Z");
    await change({ uid: talk, dtstart: "2027-03-03T14:00" });
    const afterMove = await march(talk);
    const oldAnswer = await answer(talk, null, "ACCEPTED", 2, "2026-12-01T11:00:00Z"), afterOld = await march(talk);
    await answer(talk, null, "DECLINED", 3, "2026-12-01T12:00:00Z");
    const afterNew = await march(talk);
    check("an answer to an invitation sent before the place changed is marked", same(afterPlace, ["ACCEPTED"]), afterPlace);
    check("adding a guest keeps the others' answers", same(afterGuest, ["ACCEPTED"]), afterGuest);
    check("moving an event asks each guest again, and an answer to the old time is passed over",
      same(afterMove, ["NEEDS-ACTION"]) && oldAnswer === 0 && same(afterOld, ["NEEDS-ACTION"]) && same(afterNew, ["DECLINED"]), { afterMove, oldAnswer, afterOld, afterNew });

    const rules: Record<string, [Record<string, unknown>, string]> = {
      "monthly on the 31st until a date": [{ dtstart: "2027-01-31T17:00", dtend: "2027-01-31T18:00", rrule: "FREQ=MONTHLY;UNTIL=20270531" }, "FREQ=MONTHLY;UNTIL=20270531T225959Z;BYMONTHDAY=-1"],
      "monthly on the 30th": [{ dtstart: "2027-01-30T17:00", dtend: "2027-01-30T18:00", rrule: "FREQ=MONTHLY;COUNT=14" }, "FREQ=MONTHLY;COUNT=14;BYMONTHDAY=28,29,30;BYSETPOS=-1"],
      "yearly on 29 February": [{ dtstart: "2028-02-29", all_day: true, rrule: "FREQ=YEARLY" }, "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1"],
      "monthly on the 15th": [{ dtstart: "2027-01-15T17:00", dtend: "2027-01-15T18:00", rrule: "FREQ=MONTHLY" }, "FREQ=MONTHLY"],
      "yearly on 31 January": [{ dtstart: "2027-01-31T17:00", dtend: "2027-01-31T18:00", rrule: "FREQ=YEARLY" }, "FREQ=YEARLY"],
    };
    const monthly: Record<string, string> = {};
    for (const [name, [e]] of Object.entries(rules)) monthly[name] = await made({ summary: `Rule: ${name}`, ...e });
    const early = await made({ summary: "Daily opening", dtstart: "2019-01-01T08:00", dtend: "2019-01-01T08:15", rrule: "FREQ=DAILY" });
    await sql`insert into fabrik.calendar_event(calendar_id, uid, summary, dtstart, dtend, tzid) select ${rota}::uuid, 'full-' || g, 'Full ' || g, timestamptz '2027-06-01 09:00Z' + g * interval '1 hour', timestamptz '2027-06-01 09:30Z' + g * interval '1 hour', 'Europe/London' from generate_series(1, 5000) g`;
    const fullOn = await as(ann, "fabrik_calendar_feed", [rota, true]);
    const fullText = await (await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${fullOn.token}`), read)).text();
    await sql`delete from fabrik.calendar_event where uid like 'full-%'`;
    {
      const line = `DESCRIPTION:${"Tea \u00e9\u20ac\u{1f600} ".repeat(3000)}`, encode = TextEncoder.prototype.encode;
      let encodes = 0;
      TextEncoder.prototype.encode = function (...a) { encodes++; return encode.apply(this, a); };
      let folded: string[];
      try { folded = fold(line).split("\r\n"); } finally { TextEncoder.prototype.encode = encode; }
      const widest = Math.max(...folded.map((l) => encode.call(new TextEncoder(), l).length)), whole = folded.map((l, i) => i ? l.slice(1) : l).join("") === line;
      check("a long line folds to lines of 75 bytes at most that read back whole, measured without encoding each character", widest === 75 && whole && encodes <= 1, { widest, whole, encodes });
    }
    {
      const stand = await made({ summary: "Stand", dtstart: "2027-06-01T07:00", dtend: "2027-06-01T07:30", rrule: "FREQ=DAILY;COUNT=5" });
      await as(ann, "fabrik_event_cancel", [stand, "2027-06-03T07:00", false]);
      await sql`insert into fabrik.calendar_event(calendar_id, uid, summary, description, dtstart, dtend, tzid) select ${rota}::uuid, 'wide-' || g, 'Wide ' || g, repeat(md5(g::text), 2000), timestamptz '2027-06-01 09:00Z' + g * interval '1 hour', timestamptz '2027-06-01 09:30Z' + g * interval '1 hour', 'Europe/London' from generate_series(1, 1000) g`;
      const got = await (async () => { const r = await answerFeed(new Request(`https://bakery.supabase.co/functions/v1/calendar-feed/${fullOn.token}`), read); return { status: r.status, text: await r.text() }; })(), bytes = got.text.length, back = parseIcal(got.text), stands = back.events.filter((e) => e.uid === stand);
      check("a feed gives at most about 4,000,000 characters however long its events' notes are, and keeps a series with its cancelled occurrence",
        got.status === 200 && bytes > 1_000_000 && bytes < 6_000_000 && back.problems.length === 0 && stands.length === 2 && back.events.some((e) => e.summary === "Wide 1"), { status: got.status, bytes, events: back.events.length, stands: stands.length });
      await sql`delete from fabrik.calendar_event where uid like 'wide-%'`;
      await sql`update fabrik.calendar_event set deleted_at = now() where uid = ${stand}`;
    }
    {
      await sql`insert into fabrik.calendar_event(calendar_id, uid, summary, dtstart, dtend, tzid, rrule) select ${rota}::uuid, 'pair-' || g, 'Pair ' || g, timestamptz '2027-06-01 09:00Z' + g * interval '1 minute', timestamptz '2027-06-01 09:30Z' + g * interval '1 minute', 'Europe/London', 'FREQ=DAILY;COUNT=5' from generate_series(1, 3000) g`;
      await sql`insert into fabrik.calendar_event(calendar_id, uid, summary, dtstart, dtend, tzid, recurrence_id) select ${rota}::uuid, 'pair-' || g, 'Pair moved ' || g, timestamptz '2027-06-02 12:00Z' + g * interval '1 minute', timestamptz '2027-06-02 12:30Z' + g * interval '1 minute', 'Europe/London', timestamptz '2027-06-02 09:00Z' + g * interval '1 minute' from generate_series(1, 3000) g`;
      const [{ given }] = await sql`select fabrik_private.calendar_feed_read(feed_token_hash)->'events' as given from fabrik.calendar where calendar_id = ${rota}::uuid`;
      const rows = new Map<string, number>();
      for (const e of given) if (e.uid.startsWith("pair-")) rows.set(e.uid, (rows.get(e.uid) ?? 0) + 1);
      const split = [...rows.values()].filter((n) => n !== 2).length;
      check("a feed of more events than it gives holds each series with its changed occurrence, or neither", given.length <= 5000 && rows.size > 1500 && split === 0, { given: given.length, series: rows.size, split });
      await sql`delete from fabrik.calendar_event where uid like 'pair-%'`;
    }
    await as(ann, "fabrik_calendar_feed", [rota, false]);
    const blocks = (uid: string) => fullText.replace(/\r\n /g, "").split("BEGIN:VEVENT").filter((b) => b.includes(`UID:${uid}\r\n`)), lineOf = (b: string | undefined, name: string) => b?.split("\r\n").find((l) => l.startsWith(name)) ?? null;
    const written = Object.fromEntries(Object.entries(monthly).map(([name, uid]) => [name, lineOf(blocks(uid)[0], "RRULE")]));
    const originals = blocks(swap).map((b) => lineOf(b, "RECURRENCE-ID"));
    check("a feed writes a monthly or yearly rule so another app falls back to a short month's last day as fabrik does, and an end date as a UTC time",
      Object.entries(rules).every(([name, [, rule]]) => written[name] === `RRULE:${rule}`), written);
    const spread = (dtstart: string, rrule: string) => expandSeries({ start: { value: dtstart, tzid: "Europe/London", isDate: false, isUtc: false }, rrule, rdates: [], exdates: [] } as never,
      { from: "2027-01-01T00:00:00Z", to: "2033-01-01T00:00:00Z", zone: "Europe/London" }).occurrences.map((o) => o.civil);
    const rewritten = [["20270131T170000", "FREQ=MONTHLY;INTERVAL=2"], ["20270130T170000", "FREQ=MONTHLY;COUNT=30"], ["20270129T170000", "FREQ=MONTHLY"], ["20270130T170000", "FREQ=YEARLY;BYMONTH=1,2,6"],
      ["20270131T170000", "FREQ=MONTHLY;BYMONTH=2,4"], ["20280229T170000", "FREQ=YEARLY;INTERVAL=2"]]
      .map(([dtstart, rrule]) => { const out = ruleOut({ dtstart_local: dtstart, rrule, tzid: "Europe/London", all_day: false } as StoredEvent); return { rrule, out, same: out !== rrule && same(spread(dtstart, out), spread(dtstart, rrule)) }; });
    check("each rule written gives the days fabrik shows", rewritten.every((r) => r.same), rewritten);
    check("a changed occurrence names the start it replaces in its series' own zone and form, so another app replaces it",
      same(originals.filter(Boolean), ["RECURRENCE-ID;TZID=Europe/London:20270308T100000", "RECURRENCE-ID;TZID=Europe/London:20270315T100000"]), originals);
    check("a feed of over 5,000 events keeps an event that began years ago and still repeats", blocks(early).length === 1, blocks(early).length);
    for (const uid of [...Object.values(monthly), swap, early, rounds, talk, weekly]) await sql`update fabrik.calendar_event set deleted_at = now() where uid = ${uid}`;

    await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('cal_gone', 'Closing', 'Stand-in scope', ${h}::uuid), ('cal_kept', 'Keeping', 'Stand-in scope', ${h}::uuid),
      ('cal_past', 'Past', 'Stand-in scope', ${h}::uuid)`;
    for (const code of ["cal_gone", "cal_kept", "cal_past"]) await sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${a}::uuid, (select scope_id from fabrik.scope where code=${code}),
      array['activity','decision','evidence','model'], null::uuid, array['read','create','edit'], null::timestamptz, 'Calendar stand-in')`;
    for (const [name, scope] of [["Empty one", "cal_gone"], ["Full one", "cal_kept"], ["Past one", "cal_past"]]) await as(ann, "fabrik_calendar_save", [{ name, scope }, false]);
    await as(ann, "fabrik_event_save", [{ calendar: "Full one", summary: "Kept", dtstart: "2027-01-05T10:00", dtend: "2027-01-05T11:00" }, false]);
    const pastOne = await as(ann, "fabrik_event_save", [{ calendar: "Past one", summary: "Called off", dtstart: "2027-01-06T10:00", dtend: "2027-01-06T11:00" }, false]);
    await as(ann, "fabrik_event_cancel", [pastOne.event.uid, null, false]);
    const [{ emptyId }] = await sql`select calendar_id as "emptyId" from fabrik.calendar where name = 'Empty one'`;
    await as(ann, "fabrik_calendar_feed", ["Empty one", true]);
    await sql`insert into fabrik_private.event_notice(actor_id, calendar_id, uid, starts_at) values (${h}::uuid, ${emptyId}::uuid, 'gone@example.test', now())`;
    const holdsOf = async () => (await sql`select (select count(*)::int from fabrik.calendar where calendar_id = ${emptyId}::uuid) as calendars,
      (select count(*)::int from fabrik_private.calendar_change where calendar_id = ${emptyId}::uuid) as changes,
      (select count(*)::int from fabrik_private.event_notice where calendar_id = ${emptyId}::uuid) as notices`)[0];
    const dropScope = (user: string, code: string) => as(user, "fabrik_delete_scope", [code, "Calendar check"]).then((r) => r?.refused ? String(r.problem) : "", (err: Error) => err.message);
    const heldBefore = await holdsOf(), byAnn = await dropScope(ann, "cal_gone"), heldAfterAnn = await holdsOf();
    const scopeGone = await dropScope(admin, "cal_gone"), heldAfter = await holdsOf(), scopeFull = await dropScope(admin, "cal_kept"), scopePast = await dropScope(admin, "cal_past");
    const fullStays = (await sql`select count(*)::int as n from fabrik.calendar_event e join fabrik.calendar c using (calendar_id) where c.name = 'Full one'`)[0].n;
    const scopesLeft = (await sql`select code from fabrik.scope where code in ('cal_gone', 'cal_kept', 'cal_past') order by code`).map((r) => r.code).join(" ");
    check("an administrator deletes a scope whose calendar has no events, and the calendar goes with its history and notices; a person who isn't one is refused, and so is a scope whose calendar has events, cancelled ones too",
      /Only a person who is an administrator deletes a scope/.test(byAnn) && JSON.stringify(heldAfterAnn) === JSON.stringify(heldBefore) && heldBefore.calendars === 1 && heldBefore.changes >= 2 && heldBefore.notices === 1
        && scopeGone === "" && JSON.stringify(heldAfter) === JSON.stringify({ calendars: 0, changes: 0, notices: 0 }) && /holds the calendar Full one, which has events/.test(scopeFull)
        && /holds the calendar Past one, which has events/.test(scopePast) && fullStays === 1 && scopesLeft === "cal_kept cal_past",
      { byAnn, heldBefore, heldAfterAnn, scopeGone, heldAfter, scopeFull, scopePast, fullStays, scopesLeft });

    const byWords = await as(ann, "fabrik_calendar_events", ["2026-12-01", "2027-01-01", null, "back office"]);
    await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('systems_fairs', 'Fairs', 'Stand-in scope', ${h}::uuid)`;
    await sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${a}::uuid, (select scope_id from fabrik.scope where code='systems_fairs'),
      array['activity','decision','evidence','model'], null::uuid, array['read','create','edit'], null::timestamptz, 'Calendar stand-in')`;
    await sql`insert into fabrik_private.calendar_feed(label, source, scope, secret_id, changed_by) select 'fairs', 'calendar_fairs', 'systems_fairs', gen_random_uuid(), ${h}::uuid`;
    await sql`select fabrik_private.calendar_feed_import('calendar_fairs', 'systems_fairs', 'fairs', ${JSON.stringify([{ uid: "fair-1@feed.example", summary: "Trade fair", dtstart: "2027-01-20T09:00:00Z", dtend: "2027-01-20T17:00:00Z" }])}::text::jsonb, array['fair-1@feed.example'])`;
    const fairs = (await as(ann, "fabrik_calendars", [])).calendars.find((c: any) => c.imported_from === "calendar_fairs");
    const refusedOf = async (fn: string, args: unknown[]) => { try { return JSON.stringify(await as(ann, fn, args)); } catch (err) { return (err as Error).message; } };
    const feedChange = await refusedOf("fabrik_event_save", [{ uid: "fair-1@feed.example", summary: "Mine now" }, false]);
    const feedAdd = await refusedOf("fabrik_event_save", [{ calendar: "fairs", summary: "Added", dtstart: "2027-01-20T10:00", dtend: "2027-01-20T11:00" }, false]);
    const feedCancel = await refusedOf("fabrik_event_cancel", ["fair-1@feed.example", null, false, null, null]);
    const fairNow = (await sql`select summary, status from fabrik.calendar_event where uid = 'fair-1@feed.example' and deleted_at is null`)[0];
    check("a feed's calendar is read by whoever reads its scope and changed by no one", fairs?.feed === true && fairs.changes === false && /copy of a calendar feed/.test(feedChange)
      && /copy of a calendar feed/.test(feedAdd) && /copy of a calendar feed/.test(feedCancel) && fairNow?.summary === "Trade fair" && fairNow.status !== "cancelled", { fairs, feedChange, feedAdd, feedCancel, fairNow });
    await sql`delete from fabrik_private.calendar_feed where label = 'fairs'`;
    const ownFeed = await as(ann, "fabrik_calendar_feed", ["fairs", true]);
    const ownFeedRow = async () => (await sql`select feed_token_hash as hash, feed_by as by from fabrik.calendar where imported_from = 'calendar_fairs'`)[0];
    const ownFeedOn = await ownFeedRow();
    await sql`insert into fabrik_private.calendar_feed(label, source, scope, secret_id, changed_by) select 'fairs', 'calendar_fairs', 'systems_fairs', gen_random_uuid(), ${h}::uuid`;
    const ownFeedTaken = await ownFeedRow();
    const ownFeedOffs = (await sql`select count(*)::int as n from fabrik_private.calendar_change g join fabrik.calendar c using (calendar_id) where c.imported_from = 'calendar_fairs' and g.change = 'feed_off'`)[0].n;
    await sql`update fabrik.calendar set feed_token_hash = ${ownFeedOn.hash}, feed_by = ${ownFeedOn.by}::uuid where imported_from = 'calendar_fairs'`;
    const ownFeedHidden = (await sql`select fabrik_private.calendar_feed_read(${ownFeedOn.hash}) as r`)[0].r;
    const dot = crypto.randomUUID();
    await sql`insert into auth.users(id, email) values (${dot}, 'dot@bakery.example')`;
    const [{ d }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${dot}::uuid, 'Dot Baker', 'human', null, 'restricted', false) as d`;
    await sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${d}::uuid, (select scope_id from fabrik.scope where code='systems_fairs'),
      array['activity','decision','evidence','model'], null::uuid, array['read'], null::timestamptz, 'Calendar stand-in')`;
    const dotReads = (await as(dot, "fabrik_calendars", [])).calendars.find((c: any) => c.imported_from === "calendar_fairs");
    const feedRefused = async (user: string, on: boolean) => { try { return JSON.stringify(await as(user, "fabrik_calendar_feed", ["fairs", on])); } catch (err) { return (err as Error).message; } };
    const ownFeedReader = [await feedRefused(dot, false), await feedRefused(dot, true), await feedRefused(admin, true)];
    const ownFeedStill = await ownFeedRow();
    check("while a feed is kept, a person who only reads its calendar can't turn the calendar's own feed off, and no one turns it on",
      dotReads?.feed === true && /an administrator or the person who turned its own feed on turns it off/.test(ownFeedReader[0]) && ownFeedReader.slice(1).every((r) => /copy of a calendar feed/.test(r))
        && ownFeedStill?.hash === ownFeedOn.hash, { dotReads, ownFeedReader, ownFeedStill });
    const ownFeedOff = await as(ann, "fabrik_calendar_feed", ["fairs", false]);
    const ownFeedCleared = await ownFeedRow();
    await sql`delete from fabrik_private.calendar_feed where label = 'fairs'`;
    const ownFeedAfter = (await sql`select fabrik_private.calendar_feed_read(${ownFeedOn.hash}) as r`)[0].r;
    await sql`insert into fabrik_private.calendar_feed(label, source, scope, secret_id, changed_by) select 'fairs', 'calendar_fairs', 'systems_fairs', gen_random_uuid(), ${h}::uuid`;
    check("a feed that takes a calendar over turns the calendar's own published feed off, and one still on is turned off while the feed is kept, so its address never works again",
      typeof ownFeed?.token === "string" && typeof ownFeedOn?.hash === "string" && ownFeedTaken?.hash === null && ownFeedTaken.by === null && ownFeedOffs === 1 && ownFeedHidden === null
        && ownFeedOff?.feed_on === false && ownFeedCleared?.hash === null && ownFeedAfter === null, { ownFeedTaken, ownFeedOffs, ownFeedHidden, ownFeedOff, ownFeedCleared, ownFeedAfter });
    await sql`delete from fabrik_private.calendar_feed where label = 'fairs'`;
    const fairsLater = (await as(ann, "fabrik_calendars", [])).calendars.find((c: any) => c.imported_from === "calendar_fairs");
    check("a calendar whose feed was removed stays, and may be changed from then on", fairsLater?.feed === false && fairsLater.changes === true, fairsLater);
    const fairFeed = [{ uid: "fair-1@feed.example", summary: "Trade fair", dtstart: "2027-01-20T09:00:00Z", dtend: "2027-01-20T17:00:00Z" },
      { uid: "fair-2@feed.example", summary: "Fair desk", dtstart: "2027-02-01T09:00:00Z", dtend: "2027-02-01T10:00:00Z", rrule: "FREQ=WEEKLY;COUNT=4" }];
    const giveFairs = () => sql`select fabrik_private.calendar_feed_import('calendar_fairs', 'systems_fairs', 'fairs', ${JSON.stringify(fairFeed)}::text::jsonb, array['fair-1@feed.example', 'fair-2@feed.example'])`;
    const fairsRead = async () => (await week(ann, "2027-01-01", "2027-03-15", [fairs.calendar_id])).occurrences.map((o) => `${o.summary} ${o.start_local.slice(5, 16)}`).join(" | ");
    await giveFairs();
    const fairsGiven = await fairsRead();
    await as(ann, "fabrik_event_save", [{ uid: "fair-1@feed.example", summary: "Mine now" }, false]);
    await as(ann, "fabrik_event_save", [{ calendar: "fairs", summary: "Added", dtstart: "2027-02-02T10:00", dtend: "2027-02-02T11:00" }, false]);
    await as(ann, "fabrik_event_cancel", ["fair-2@feed.example", "2027-02-08T09:00", false, null, null]);
    await as(ann, "fabrik_event_save", [{ uid: "fair-2@feed.example", recurrence_id: "2027-02-15T09:00", summary: "Desk, mine" }, false]);
    await as(ann, "fabrik_event_save", [{ uid: "fair-2@feed.example", dtstart: "2027-02-01T11:00", dtend: "2027-02-01T12:00" }, false]);
    const fairsMine = await fairsRead();
    await sql`insert into fabrik_private.calendar_feed(label, source, scope, secret_id, changed_by) select 'fairs', 'calendar_fairs', 'systems_fairs', gen_random_uuid(), ${h}::uuid`;
    await giveFairs();
    const fairsAgain = await fairsRead();
    check("a feed kept again over a calendar people changed since copies it as the feed gives it: their changes, cancelled occurrence and added event go",
      fairsGiven === "Trade fair 01-20T09:00 | Fair desk 02-01T09:00 | Fair desk 02-08T09:00 | Fair desk 02-15T09:00 | Fair desk 02-22T09:00"
        && fairsMine === "Mine now 01-20T09:00 | Fair desk 02-01T11:00 | Added 02-02T10:00 | Desk, mine 02-15T11:00 | Fair desk 02-22T11:00" && fairsAgain === fairsGiven, { fairsGiven, fairsMine, fairsAgain });
    await sql`delete from fabrik_private.calendar_feed where label = 'fairs'`;
    const unused = await as(ann, "fabrik_calendar_save", [{ name: "Unused", scope: "cal_team", tzid: "Europe/London", reason: "Stand-in" }, false]);
    const cals = (await as(ann, "fabrik_calendars", [])).calendars;
    check("a calendar with no event says it is empty, and one with events does not", cals.find((c: any) => c.calendar_id === rota)?.empty === false && cals.find((c: any) => c.calendar_id === unused.calendar?.calendar_id)?.empty === true, cals);
    check("words finds events by their title and place, and no other", byWords.events.length > 0 && byWords.events.every((e: any) => /back office/i.test(`${e.summary} ${e.location}`)), byWords.events.map((e: any) => [e.summary, e.location]));
    const heavy = Array.from({ length: 2000 }, (_, i) => ({ event_id: `e${i}`, calendar_id: "c", uid: `u${i}`, recurrence_id: null, recurrence_local: null, summary: `S${i}`, dtstart: "2020-01-01T09:00:00Z", dtstart_local: "20200101T090000",
      dtend: "2020-01-01T09:30:00Z", dtend_local: "20200101T093000", tzid: "Europe/London", all_day: false, rrule: "FREQ=DAILY", rdate: [], exdate: [], rdate_local: [], exdate_local: [], status: "confirmed", attendees: [] })) as unknown as StoredEvent[];
    const openDay = (o: Record<string, unknown>) => ({ event_id: String(o.uid), calendar_id: "a", recurrence_id: null, recurrence_local: null, summary: "Open day", description: null, location: null, dtstart: "2027-08-13T08:00:00Z",
      dtstart_local: "20270813T090000", dtend: "2027-08-13T09:00:00Z", dtend_local: "20270813T100000", duration_seconds: null, tzid: "Europe/London", all_day: false, rrule: null, rdate: [], exdate: [], rdate_local: [], exdate_local: [],
      status: "confirmed", organizer: null, attendees: [], ...o }) as unknown as StoredEvent;
    const copiesLate = occurrencesBetween([openDay({ uid: "4" }), openDay({ uid: "1", imported_from: "calendar_home", location: "Room 2" }), openDay({ uid: "2", imported_from: "calendar_office" }),
      openDay({ uid: "3", imported_from: "calendar_office" }), openDay({ uid: "5", imported_from: "calendar_home" })], [{ calendar_id: "a", name: "A" }], "2027-08-01T00:00:00Z", "2028-01-01T00:00:00Z").occurrences;
    check("two connectors' copies of one event read once whichever event of that name and time comes first: one a person made there reads beside them, and a second copy from each joins the other's",
      JSON.stringify(copiesLate.map((o) => `${o.uid}:${o.held.length}`)) === JSON.stringify(["4:1", "1:2", "3:2"]) && copiesLate[1].location === "Room 2", copiesLate.map((o) => ({ uid: o.uid, held: o.held.length })));
    const bounded = occurrencesBetween(heavy, [], "2027-01-01T00:00:00Z", "2028-02-01T00:00:00Z");
    check("many heavy repeating events share one limit on the work an answer does, and the ones left out are counted",
      bounded.unread > 1500 && bounded.problems.length === 0 && bounded.occurrences.length > 0 && bounded.occurrences.length <= MOST_WORK, { given: bounded.occurrences.length, unread: bounded.unread });
  }

  const at = (minutes: number) => new Date(Math.floor(Date.now() / 60_000) * 60_000 + minutes * 60_000).toISOString();
  const lands = (minutes: number, weeks = 0) => { const d = new Date(at(minutes)); d.setUTCDate(d.getUTCDate() - weeks * 7); return d.toISOString(); };
  const mine = annCals[0].calendar_id;
  const event = (uid: string, summary: string, minutes: number, more: Record<string, unknown> = {}) =>
    ({ uid: `${uid}@bakery.example`, summary, dtstart: at(minutes), dtend: at(minutes + 30), sequence: 1, ...more });
  const put = async (calendar: string, events: unknown[]) => await as(ann, "fabrik_events_import", [calendar, events, false, false]);
  const asked: string[] = [];
  const hook = async (user: string) => {
    const out = await changesHook({}, { env: { CLAUDE_PLUGIN_OPTION_WATCH: "off" }, limitMs: 1500,
      call: async (fn: string, args: Record<string, unknown>) => { asked.push(fn); return await as(user, fn, Object.values(args)); } });
    const line = out?.hookSpecificOutput?.additionalContext ?? "";
    const given = (name: string) => JSON.parse(new RegExp(`^${name}: (.*)$`, "m").exec(line)?.[1] ?? "[]");
    return { line, items: given("Events") as any[], marks: given("p_events") as any[] };
  };
  const sam = { email: "sam@customer.example", name: "Sam Patel" }, self = { email: "ann@bakery.example", name: "Ann Baker" };
  const both = event("tasting-panel", "Tasting panel", 50);
  const inMine = await put(mine, [
    event("supplier-call", "Supplier call", 40, { location: "https://meet.example.com/abc-defg", organizer: self, attendees: [self, sam] }),
    event("started", "Started already", -5), event("later", "Later today", 90), event("called-off", "Called off", 30, { status: "cancelled" }),
    event("declined", "Declined one", 30, { organizer: sam, attendees: [{ ...self, partstat: "DECLINED" }, sam] }),
    { uid: "all-day@bakery.example", summary: "All day", dtstart: at(0).slice(0, 10), dtend: at(24 * 60).slice(0, 10), all_day: true, sequence: 1 }, both]);
  const inRota = await put(rota, [both,
    { ...event("weekly", "Weekly count", 0), dtstart: lands(20, 3), dtend: lands(50, 3), rrule: "FREQ=WEEKLY" },
    { ...event("moved-in", "Moved in", 0), dtstart: lands(24 * 60, 2), dtend: lands(24 * 60 + 30, 2), rrule: "FREQ=WEEKLY" },
    { ...event("moved-in", "Moved in", 30), recurrence_id: lands(24 * 60) },
    { ...event("moved-out", "Moved out", 0), dtstart: lands(25, 2), dtend: lands(55, 2), rrule: "FREQ=WEEKLY" },
    { ...event("moved-out", "Moved out", 300), recurrence_id: lands(25) }]);
  const coming = await hook(ann);
  if (Deno.env.get("OBSERVE")) console.log(JSON.stringify({ inMine, inRota, coming }, null, 1));
  const titles = (h: { items: any[] }) => h.items.map((i) => i.title);
  check("the hook gives the events that start within the hour, earliest first: a weekly one's date, a date moved in and one event for two calendars' copies, and no started, later, cancelled, declined, all-day or moved-out one",
    JSON.stringify(titles(coming)) === JSON.stringify(["Weekly count", "Moved in", "Supplier call", "Tasting panel"])
      && coming.items[3].calendar.split(", ").sort().join() === "My calendar,Shop rota", { inMine, inRota, coming });
  const callItem = coming.items[2];
  check("a place that is only a link reads Online, the person is left out of the people, and the buttons fit the event",
    callItem?.place === "Online" && JSON.stringify(callItem.people) === '["Sam Patel"]' && callItem.minutes >= 38 && callItem.minutes <= 40
      && JSON.stringify(callItem.actions.map((b: any) => b.label)) === '["Prepare me","Move it","Draft a message"]' && /^Prepare me for the event at \d\d:\d\d on \d+ [A-Z][a-z]+ \d{4} in my calendar\.$/.test(callItem.actions[0].text) && !JSON.stringify(callItem.actions).includes("Supplier call")
      && JSON.stringify(coming.items[0].actions.map((b: any) => b.label)) === '["Prepare me","Move it"]' && !coming.line.includes("meet.example.com"), callItem);
  const beaComing = await hook(bea);
  const beaMark = await as(bea, "fabrik_mark_events_shown", [coming.marks]);
  check("a person who can't read the calendars is given none of their events, and marks none", beaComing.line === "" && beaMark.marked === 0, { beaComing, beaMark });
  const marked = await as(ann, "fabrik_mark_events_shown", [coming.marks]);
  const again = await hook(ann);
  check("once marked, every copy of each event is gone from the hook's answer", marked.marked === 5 && coming.marks.length === 5 && again.line === "", { marked, marks: coming.marks, again });
  await put(mine, [event("supplier-call", "Supplier call", 45, { sequence: 2, attendees: [self, sam] })]);
  const rescheduled = await hook(ann);
  check("an event whose start changed is given again", JSON.stringify(titles(rescheduled)) === '["Supplier call"]', rescheduled);
  await put(rota, [{ ...event("brought-forward", "Brought forward", 0), dtstart: at(3 * 24 * 60), dtend: at(3 * 24 * 60 + 30), rrule: "FREQ=WEEKLY" },
    { ...event("brought-forward", "Brought forward", 35), recurrence_id: at(3 * 24 * 60) }]);
  const forward = await hook(ann);
  check("a first occurrence moved to within the hour, before its series starts, is given", titles(forward).includes("Brought forward"), forward);
  await as(ann, "fabrik_event_cancel", ["brought-forward@bakery.example", null, false, null, null]);
  let tooMany = "", noTable = "";
  try { await as(ann, "fabrik_mark_events_shown", [Array(51).fill(coming.marks[0])]); } catch (err) { tooMany = (err as Error).message; }
  try {
    await sql.begin(async (tx) => { await tx`set local role authenticated`; await tx`select * from fabrik_private.event_notice`; });
  } catch (err) { noTable = (err as Error).message; }
  check("more than 50 events at once are refused, and no signed-in role reads the notices", tooMany.includes("up to 50") && noTable.includes("permission denied"), { tooMany, noTable });
  await sql`insert into fabrik_private.event_notice(actor_id, calendar_id, uid, starts_at)
    select ${a}::uuid, ${mine}::uuid, 'old-' || g, now() - interval '8 days' - g * interval '1 minute' from generate_series(1, 120) g`;
  await as(ann, "fabrik_mark_events_shown", [[]]);
  const left = (await sql`select count(*)::int as n from fabrik_private.event_notice where uid like 'old-%'`)[0].n;
  check("a marking deletes up to 100 of the person's notices over 7 days past", left === 20, left);

  await sql`insert into fabrik.calendar_event(calendar_id, uid, summary, dtstart, dtend, tzid, rrule)
    select ${rota}::uuid, 'series-' || g, 'Series ' || g, date_trunc('minute', now()) - interval '700 days' + interval '5 hours' + g * interval '1 second',
     date_trunc('minute', now()) - interval '700 days' + interval '6 hours', 'Europe/London', 'FREQ=DAILY' from generate_series(1, 990) g`;
  const readPages = async () => {
    await sql`vacuum (analyze) fabrik.calendar_event, fabrik.calendar`;
    const plan = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: ann, role: "authenticated", aal: "aal1" })}, true)`;
      await tx`set local role authenticated`;
      return (await tx`explain (analyze, buffers, format json) select fabrik.fabrik_coming_events()`)[0]["QUERY PLAN"][0].Plan;
    });
    return plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];
  };
  const settledPages = async () => { const reads = [await readPages(), await readPages(), await readPages()]; return { reads, least: Math.min(...reads) }; };
  const pagesBefore = await settledPages();
  await sql`insert into fabrik.calendar_event(calendar_id, uid, summary, dtstart, dtend, tzid)
    select ${rota}::uuid, 'single-' || g, 'Single ' || g, now() - g * interval '1 hour', now() - g * interval '1 hour' + interval '30 minutes', 'Europe/London' from generate_series(1, 20000) g`;
  await sql`insert into fabrik.calendar_event(calendar_id, uid, summary, dtstart, dtend, tzid, recurrence_id)
    select ${rota}::uuid, 'series-1', 'Series 1', now() - g * interval '1 day', now() - g * interval '1 day' + interval '30 minutes', 'Europe/London', now() - g * interval '1 day' from generate_series(2, 600) g`;
  const pagesAfter = await settledPages();
  const byOrder = async (other: string) => {
    await sql.begin(async (tx) => {
      await tx`set constraints all deferred`;
      await tx`insert into fabrik.calendar(calendar_id, scope_id, name, tzid) select ${other}::uuid, scope_id, 'Order ' || ${other.slice(0, 1)}, tzid from fabrik.calendar where calendar_id = ${rota}::uuid`;
    });
    return await settledPages();
  };
  const pagesFirst = await byOrder("00000000-0000-4000-8000-000000000001"), pagesLast = await byOrder("ffffffff-ffff-4fff-bfff-ffffffffffff");
  const began = performance.now();
  const busy = await hook(ann);
  const took = Math.round(performance.now() - began);
  console.log(`with 1,000 series, one read takes ${pagesBefore.reads.join(", ")} pages, and ${pagesAfter.reads.join(", ")} once 20,000 past events are stored too; the hook takes ${took} ms`);
  check("20,000 past events add no more than 100 pages to one read, whichever calendar comes first", [pagesAfter, pagesFirst, pagesLast].every((p) => p.least - pagesBefore.least <= 100), { pagesBefore, pagesAfter, pagesFirst, pagesLast });
  check("with 1,000 series and 20,000 past events stored, the hook gives the event due within its limit", JSON.stringify(titles(busy)) === '["Supplier call"]' && took < 1500, { took, busy });
} catch (err) {
  check("the calendar step ran to its end", false, String((err as Error)?.stack ?? err));
} finally {
  await sql.end();
}
console.log(failed ? `${failed} calendar check(s) failed` : "every calendar check passed");
if (failed) Deno.exit(1);
