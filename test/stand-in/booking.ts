import postgres from "npm:postgres@3.4.9";
import { answerBooking, forget, SAID, seam } from "../../setup/functions/booking/index.ts";
import { busySpans, openSlots, type Rules } from "../../setup/functions/booking/slots.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen)?.slice(0, 2000)}`}`);
  if (!ok) failed++;
}
const sql = postgres(DB, { max: 8, prepare: false, onnotice() {} });
// deno-lint-ignore no-explicit-any
async function as(user: string, fn: string, args: unknown[]): Promise<any> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: "authenticated", aal: "aal2" })}, true)`;
    await tx`set local role authenticated`;
    const [r] = await tx.unsafe(`select fabrik.${fn}(${args.map((_, i) => `$${i + 1}`).join(", ")}) as r`, args as never[]);
    return r.r;
  });
}
const refusal = async (work: Promise<unknown>) => {
  try { const r = await work as { refused?: boolean; problem?: string }; return r?.refused ? String(r.problem) : null; } catch (err) { return String((err as Error).message); }
};
const wall = (date: string, time: string, zone: string) => {
  const guess = Date.parse(`${date}T${time}:00Z`);
  const shown = Date.parse(`${new Date(guess).toLocaleString("sv-SE", { timeZone: zone }).replace(" ", "T")}Z`);
  return guess - (shown - guess);
};

try {
  const rules: Rules = { hours: [{ days: ["MO", "SU"], from: "09:00", to: "11:00" }], minutes: 30, buffer_minutes: 15, notice_hours: 0, days_ahead: 7, tzid: "Europe/London" };
  const march = Date.parse("2027-03-26T12:00:00Z");
  const iso = (v: number[]) => v.map((t) => new Date(t).toISOString().slice(0, 16));
  check("slots keep their local time across the change to summer time",
    JSON.stringify(iso(openSlots(rules, [], march))) === JSON.stringify(["2027-03-28T08:00", "2027-03-28T08:30", "2027-03-28T09:00", "2027-03-28T09:30",
      "2027-03-29T08:00", "2027-03-29T08:30", "2027-03-29T09:00", "2027-03-29T09:30"]), iso(openSlots(rules, [], march)));
  const held = [{ start: Date.parse("2027-03-28T09:00Z"), end: Date.parse("2027-03-28T09:15Z") }];
  check("a busy event takes its slot and those inside the gap around it",
    JSON.stringify(iso(openSlots({ ...rules, days_ahead: 2 }, held, march))) === JSON.stringify(["2027-03-28T08:00", "2027-03-28T09:30"]), iso(openSlots({ ...rules, days_ahead: 2 }, held, march)));
  const twin = (calendar: string, transp: string) => ({ event_id: calendar, calendar_id: calendar, uid: calendar, recurrence_id: null, sequence: 0, summary: "Same", description: null, location: null,
    url: null, dtstart: "2027-03-28T09:00:00Z", dtend: "2027-03-28T10:00:00Z", duration_seconds: null, tzid: "UTC", all_day: false, rrule: null, rdate: [], exdate: [], status: "confirmed",
    transp, organizer: null, attendees: [], alarms: [] });
  // deno-lint-ignore no-explicit-any
  const twins = busySpans([twin("a", "free"), twin("b", "busy")] as any, ["a", "b"], march, march + 7 * 86_400_000);
  check("a free event never hides a busy one with the same title and times", twins.spans.length === 1, twins);

  const admin = crypto.randomUUID(), ann = crypto.randomUUID(), second = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${admin}, 'owner@bakery.example'), (${ann}, 'ann@bakery.example'), (${second}, 'second@bakery.example')`;
  const [first] = await sql`select actor_id from fabrik.actor where authority_class='administrator' and actor_kind='human' and enabled order by actor_id limit 1`;
  const h = first ? (await sql`select fabrik_private.provision_actor(${first.actor_id}::uuid, ${admin}::uuid, 'Booking owner', 'human', null, 'administrator', false) as h`)[0].h
    : (await sql`select fabrik_private.provision_first_administrator(${admin}::uuid, 'Booking owner') as h`)[0].h;
  await sql`select fabrik_private.provision_actor(${h}::uuid, ${ann}::uuid, 'Ann Baker', 'human', null, 'restricted', false)`;
  const [{ other }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${second}::uuid, 'Second owner', 'human', null, 'administrator', false) as other`;
  await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('book_team', 'Booking team', 'Stand-in scope', ${h}::uuid)`;
  const shop = (await as(admin, "fabrik_calendar_save", [{ name: "Tastings", scope: "book_team", tzid: "Europe/London" }, false])).calendar.calendar_id;
  const ovens = (await as(admin, "fabrik_calendar_save", [{ name: "Ovens", scope: "book_team", tzid: "Europe/London" }, false])).calendar.calendar_id;
  await sql`update fabrik_private.public_agent_setting set turnstile_sitekey = '1x00000000000000000000AA' where id`;
  await sql`select vault.create_secret('booking-check', 'turnstile_secret') where not exists (select 1 from vault.secrets where name = 'turnstile_secret')`;

  const page = { slug: "tasting", title: "Cake tasting", intro: "Try three cakes.", location: "The bakery", calendar: "Tastings", busy_calendars: ["Ovens"],
    hours: [{ days: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"], from: "09:00", to: "12:00" }], minutes: 60, buffer_minutes: 0, notice_hours: 0, days_ahead: 10 };
  const shown = await as(admin, "fabrik_booking_page_save", [page, true]);
  check("a preview saves no page", shown.preview === true && shown.after?.on === false && shown.after?.tzid === "Europe/London"
    && (await as(admin, "fabrik_booking_pages", [])).items.length === 0, shown);
  check("someone who isn't an administrator neither makes nor reads a page",
    /Only an administrator/.test(String(await refusal(as(ann, "fabrik_booking_page_save", [page, false])))) && /Only an administrator/.test(String(await refusal(as(ann, "fabrik_booking_pages", [])))), null);
  for (const [bad, why] of [[{ hours: [{ days: ["XX"], from: "09:00", to: "10:00" }] }, /names its days/], [{ hours: [{ days: ["MO"], from: "10:00", to: "09:00" }] }, /from before to/],
    [{ minutes: 5 }, /10 to 480/], [{ slug: "Not a slug" }, /slug holds/], [{ tzid: "Mars/Base" }, /time zone/], [{ colour: "red" }, /has no colour/], [{ calendar: "Nowhere" }, /No calendar/]] as [object, RegExp][]) {
    const got = await refusal(as(admin, "fabrik_booking_page_save", [{ ...page, ...bad }, false]));
    check(`a page with ${JSON.stringify(bad)} is refused`, why.test(String(got)), got);
  }
  await as(admin, "fabrik_booking_page_save", [page, false]);

  let passes = true;
  seam.verify = (_s, token) => Promise.resolve(passes && token === "good");
  const get = async (slug = "tasting") => { forget(); const r = await answerBooking(new Request(`https://x.example/booking?page=${slug}`), sql); return { status: r.status, body: await r.json() }; };
  const post = async (more: Record<string, unknown>) => {
    const r = await answerBooking(new Request("https://x.example/booking", { method: "POST", body: JSON.stringify({ page: "tasting", key: crypto.randomUUID(), name: "Cat Customer",
      email: "cat@customer.example", turnstile_token: "good", ...more }) }), sql);
    return { status: r.status, body: await r.json() };
  };
  check("a page that is off answers as if there were none", (await get()).status === 404 && (await get("nothing")).status === 404 && (await post({ start: "2027-01-01T09:00:00Z" })).status === 404, await get());
  await as(admin, "fabrik_booking_page_save", [{ page: "tasting", on: true }, false]);

  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/London" });
  const slot = (n: number, time: string) => new Date(wall(day(n), time, "Europe/London")).toISOString();
  await as(admin, "fabrik_event_save", [{ calendar: "Ovens", summary: "Private oven repair", description: "Secret cost", dtstart: `${day(3)}T09:00`, dtend: `${day(3)}T10:00`, tzid: "Europe/London", rrule: "FREQ=DAILY;COUNT=2" }, false]);
  await as(admin, "fabrik_event_save", [{ calendar: "Tastings", summary: "Free marker", dtstart: `${day(3)}T10:00`, dtend: `${day(3)}T11:00`, tzid: "Europe/London", transp: "free" }, false]);
  const open = await get();
  check("the open times leave out each time of a repeating busy event, and keep those of a free one", open.status === 200 && !open.body.slots.includes(slot(3, "09:00"))
    && !open.body.slots.includes(slot(4, "09:00")) && open.body.slots.includes(slot(5, "09:00")) && open.body.slots.includes(slot(3, "10:00")), open);
  check("the open times say until when the page takes bookings", Math.abs(Date.parse(open.body.until) - Date.now() - 10 * 86_400_000) < 60_000, open.body.until);
  check("the open times hold no event's details", !/oven|secret|marker/i.test(JSON.stringify(open.body))
    && Object.keys(open.body).sort().join() === "gap,intro,location,minutes,sitekey,slots,title,tzid,until", open.body);

  const count = async () => (await sql`select count(*)::int as n from fabrik.calendar_event where calendar_id = ${shop}::uuid and summary like 'Cake tasting:%'`)[0].n;
  const key = crypto.randomUUID();
  const booked = await post({ start: slot(5, "09:00"), key, name: " Cat\nCustomer ", note: "No nuts" });
  const [event] = await sql`select e.*, v.actor_id, v.reason from fabrik.calendar_event e join fabrik_private.calendar_event_version v using (event_id) where e.calendar_id = ${shop}::uuid and e.summary like 'Cake tasting:%'`;
  check("a booking is in the calendar at once, with the visitor and their note", booked.status === 200 && booked.body.booked === true && event?.summary === "Cake tasting: Cat Customer"
    && event.description === "No nuts" && event.location === "The bakery" && event.attendees[0].email === "cat@customer.example" && event.dtstart.toISOString() === slot(5, "09:00")
    && event.dtend.getTime() - event.dtstart.getTime() === 3_600_000 && event.actor_id === h && /booking page tasting/.test(event.reason), { booked, event });
  check("the booked time is no longer open", !(await get()).body.slots.includes(slot(5, "09:00")), null);
  const again = await post({ start: slot(5, "09:00"), key });
  check("the same request sent twice books once", again.status === 200 && (await count()) === 1, again);
  const taken = await post({ start: slot(5, "09:00"), email: "dee@customer.example" });
  check("a taken time is refused, and nothing is saved", taken.status === 409 && taken.body.problem === SAID.taken && (await count()) === 1
    && (await sql`select count(*)::int as n from fabrik_private.booking`)[0].n === 1, taken);

  const rush = await Promise.all(Array.from({ length: 6 }, (_, i) => post({ start: slot(6, "09:00"), email: `rush${i}@customer.example` })));
  check("of six people booking one time at once, one gets it", rush.filter((r) => r.status === 200).length === 1 && rush.filter((r) => r.status === 409).length === 5 && (await count()) === 2, rush);

  let release = () => {};
  const waits = new Promise<void>((r) => { release = r; });
  const mine = sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: admin, role: "authenticated", aal: "aal2" })}, true)`;
    await tx`set local role authenticated`;
    await tx`select fabrik.fabrik_event_save(${tx.json({ calendar: "Ovens", summary: "Just added", dtstart: `${day(7)}T09:00`, dtend: `${day(7)}T10:00`, tzid: "Europe/London" })}::jsonb, false)`;
    await waits;
  });
  await new Promise((r) => setTimeout(r, 300));
  const during = post({ start: slot(7, "09:00"), email: "eve@customer.example" });
  await new Promise((r) => setTimeout(r, 300));
  release();
  await mine;
  check("a booking waits for an event the owner is saving, then sees it", (await during).status === 409, await during);

  for (const [bad, status, problem] of [[{ start: slot(5, "09:30") }, 409, SAID.taken], [{ start: slot(5, "13:00") }, 409, SAID.taken], [{ start: slot(40, "09:00") }, 409, SAID.taken],
    [{ start: "soon" }, 400, SAID.request], [{ start: slot(8, "09:00"), key: "1" }, 400, SAID.request], [{ start: slot(8, "09:00"), name: " " }, 400, SAID.name],
    [{ start: slot(8, "09:00"), email: "nobody" }, 400, SAID.email], [{ start: slot(8, "09:00"), note: "x".repeat(2001) }, 400, SAID.note],
    [{ start: slot(8, "09:00"), company: "Bot Ltd" }, 403, SAID.check], [{ start: slot(8, "09:00"), turnstile_token: "bad" }, 403, SAID.check],
    [{ start: slot(8, "09:00"), note: "x".repeat(30_000) }, 400, SAID.request]] as [Record<string, unknown>, number, string][]) {
    const got = await post({ email: "fay@customer.example", ...bad });
    check(`a booking with ${JSON.stringify(bad).slice(0, 80)} is refused`, got.status === status && got.body.problem === problem && (await count()) === 2, got);
  }
  passes = true;
  await sql`insert into fabrik_private.booking(booking_key, page_id, starts, email_sha256) select gen_random_uuid(), page_id, now(), repeat('0', 64) from fabrik_private.booking_page, generate_series(1, 50)`;
  check("a page takes 50 bookings a day at most", (await post({ start: slot(9, "09:00"), email: "hal@customer.example" })).status === 429, null);
  await sql`delete from fabrik_private.booking where email_sha256 = repeat('0', 64)`;

  await as(admin, "fabrik_calendar_save", [{ name: "Visits", scope: "book_team", tzid: "Europe/London" }, false]);
  const visit = { slug: "visit", title: "Visit", calendar: "Visits", hours: [{ days: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"], from: "09:00", to: "17:00" }], minutes: 30, buffer_minutes: 0, notice_hours: 0, days_ahead: 10, on: true };
  await as(admin, "fabrik_booking_page_save", [visit, false]);
  const visits = async () => (await sql`select dtstart from fabrik.calendar_event where summary like 'Visit:%' and deleted_at is null order by dtstart`).map((e) => e.dtstart.toISOString());
  const claims = async () => (await sql`select count(*)::int as n from fabrik_private.booking b join fabrik_private.booking_page p using (page_id) where p.slug = 'visit'`)[0].n;
  const go = (starts: unknown[], email: string, more: Record<string, unknown> = {}) => post({ page: "visit", starts, email, ...more });
  const listKey = crypto.randomUUID(), list = [slot(5, "11:00"), slot(3, "09:00"), slot(3, "10:30")];
  const several = await go(list, "ivy@customer.example", { key: listKey });
  check("a list of times is booked in one go, each as its own event, and the answer gives every time with its event's uid",
    several.status === 200 && several.body.times.map((t: { start: string }) => t.start).join() === [...list].sort().join() && new Set(several.body.times.map((t: { uid: string }) => t.uid)).size === 3
      && (await visits()).join() === [...list].sort().join() && await claims() === 3, several);
  check("the answer still gives the first time as a page opened before reads it", several.body.start === slot(3, "09:00") && several.body.end === slot(3, "09:30") && several.body.uid === several.body.times[0].uid, several);
  const resent = await go([...list].reverse(), "ivy@customer.example", { key: listKey });
  check("the same list sent twice books once and answers the same", JSON.stringify(resent) === JSON.stringify(several) && (await visits()).length === 3 && await claims() === 3, resent);
  const changed = await go(list.slice(1), "ivy@customer.example", { key: listKey });
  check("a booking's key with another list is refused", changed.status === 400 && (await visits()).length === 3, changed);
  const part = await go([slot(4, "09:00"), slot(3, "09:00"), slot(5, "11:00")], "jon@customer.example");
  check("when some of a list's times have gone, nothing is booked and the answer names those times", part.status === 409 && part.body.problem === SAID.someTaken
    && part.body.taken.join() === [slot(3, "09:00"), slot(5, "11:00")].join() && (await visits()).length === 3 && await claims() === 3, part);
  const half = Array.from({ length: 11 }, (_, i) => new Date(Date.parse(slot(6, "09:00")) + i * 1_800_000).toISOString());
  for (const [starts, why] of [[half, "11 times"], [[half[0], half[0]], "one time twice"], [[], "no time"], [[half[0], "soon"], "a time that can't be read"], [[half[0], [half[1]]], "a list in the list"]] as [unknown[], string][]) {
    const got = await go(starts, "kay@customer.example");
    check(`a list with ${why} is refused`, got.status === 400 && got.body.problem === SAID.request && (await visits()).length === 3, got);
  }
  const ten = await go(half.slice(0, 7), "kay@customer.example"), over = await go([slot(7, "09:00"), slot(7, "09:30"), slot(7, "10:00"), slot(7, "10:30")], "KAY@customer.example");
  const rest = await go([slot(7, "09:00"), slot(7, "09:30")], "kay@customer.example"), last = await post({ page: "visit", start: slot(7, "10:00"), email: "kay@customer.example" });
  const eleventh = await post({ page: "visit", start: slot(7, "10:30"), email: "kay@customer.example" });
  check("one email address books 10 times in 24 hours, in one go or several, and a list that would pass that books nothing",
    ten.status === 200 && over.status === 429 && over.body.problem === SAID.enough && rest.status === 200 && last.status === 200 && eleventh.status === 429 && (await visits()).length === 13, { ten, over, rest, last, eleventh });
  await sql`insert into fabrik_private.booking(booking_key, page_id, starts, email_sha256) select gen_random_uuid(), page_id, now(), repeat('0', 64) from fabrik_private.booking_page, generate_series(1, 35) where slug = 'visit'`;
  const pageFull = await go([slot(8, "09:00"), slot(8, "09:30"), slot(8, "10:00")], "lou@customer.example"), pageLast = await go([slot(8, "09:00"), slot(8, "09:30")], "lou@customer.example");
  check("each time of a list counts as one of the page's 50 a day", pageFull.status === 429 && pageFull.body.problem === SAID.listFull && pageLast.status === 200, { pageFull, pageLast });
  await sql`delete from fabrik_private.booking where email_sha256 = repeat('0', 64)`;

  const shared = Array.from({ length: 8 }, (_, i) => new Date(Date.parse(slot(9, "09:00")) + i * 1_800_000).toISOString());
  const wasThere = (await visits()).length;
  const race = await Promise.all(Array.from({ length: 8 }, (_, i) => go([shared[i], shared[(i + 1) % 8], shared[(i + 2) % 8]].sort(() => i % 2 ? 1 : -1), `race${i}@customer.example`)));
  const won = race.filter((r) => r.status === 200).flatMap((r) => r.body.times.map((t: { start: string }) => t.start));
  check("of eight people booking lists that overlap at once, no time is booked twice, none gets part of a list and none fails on a lock",
    won.length >= 3 && new Set(won).size === won.length && race.every((r) => r.status === 200 || r.status === 409) && (await visits()).length === wasThere + won.length, race);
  const twice = crypto.randomUUID(), pair = [slot(9, "15:00"), slot(9, "16:00")];
  const both = await Promise.all([1, 2, 3].map(() => go(pair, "mia@customer.example", { key: twice })));
  check("one list sent three times at once books once", both.every((r) => r.status === 200 && JSON.stringify(r) === JSON.stringify(both[0])) && (await visits()).filter((t) => pair.includes(t)).length === 2, both);

  await as(admin, "fabrik_booking_page_save", [{ page: "visit", buffer_minutes: 15 }, false]);
  const close = await go([slot(8, "14:00"), slot(8, "14:30")], "ned@customer.example"), apart = await go([slot(8, "14:00"), slot(8, "15:00")], "ned@customer.example");
  check("two times of one list keep the page's gap between them", close.status === 400 && close.body.problem === SAID.close && apart.status === 200 && (await get("visit")).body.gap === 15, { close, apart });
  const claimed = await claims(), had = (await visits()).length;
  await sql`create function fabrik_private.stand_in_second_fails() returns trigger language plpgsql as $f$ begin if new.dtstart = ${sql.unsafe(`'${slot(8, "16:00")}'`)}::timestamptz then raise exception 'stand-in'; end if; return new; end $f$`;
  await sql`create trigger stand_in_second_fails before insert on fabrik.calendar_event for each row execute function fabrik_private.stand_in_second_fails()`;
  const broke = await go([slot(8, "12:00"), slot(8, "16:00")], "oli@customer.example");
  await sql`drop trigger stand_in_second_fails on fabrik.calendar_event`;
  check("when the second event of a list can't be saved, neither is", broke.status === 503 && await claims() === claimed && (await visits()).length === had, broke);
  const oldClaim = await sql.begin(async (tx) => {
    const [p] = await tx`select page_id from fabrik_private.booking_page where slug = 'visit'`;
    const ask = async () => (await tx`select fabrik_private.booking_claim(${p.page_id}::uuid, ${listKey}::uuid, ${slot(3, "09:00")}::timestamptz, ${"1".repeat(64)}) as c`)[0].c;
    const other = (await tx`select fabrik_private.booking_claim(${p.page_id}::uuid, gen_random_uuid(), now(), ${"1".repeat(64)}) as c`)[0].c;
    return [other, await ask()];
  });
  check("the booking function of the release before still claims one time", oldClaim.join() === "claimed,refused", oldClaim);

  await sql`update fabrik_private.booking_page set busy_calendars = array[${ovens}::uuid, gen_random_uuid()]`;
  check("a page whose checked calendar can't be read gives no times and takes no booking", (await get()).status === 503 && (await post({ start: slot(9, "09:00"), email: "ida@customer.example" })).status === 503, await get());
  await sql`update fabrik_private.booking_page set busy_calendars = array[${ovens}::uuid]`;
  await as(second, "fabrik_booking_page_save", [{ page: "tasting", notice_hours: 1 }, false]);
  const turn = (enabled: boolean) => sql.begin(async (tx) => {
    await tx`select set_config('fabrik.provisioning_actor', ${h}, true)`;
    await tx`update fabrik.actor set enabled = ${enabled} where actor_id = ${other}::uuid`;
  });
  await turn(false);
  const without = await get();
  await turn(true);
  check("a page closes when the administrator who keeps it is turned off", without.status === 404 && (await get()).status === 200, without);

  const addressed = await as(admin, "fabrik_booking_page_address", ["tasting", "https://book.example/tasting/"]);
  const listed = (await as(admin, "fabrik_booking_pages", [])).items.find((p: { slug: string }) => p.slug === "tasting");
  check("the list gives the page's address, calendars and keeper", addressed.saved === true && listed.address === "https://book.example/tasting/" && listed.calendar === "Tastings"
    && listed.busy_calendars[0].name === "Ovens" && listed.on === true && listed.kept_by === "Second owner", listed);
  const reached = await sql.begin(async (tx) => {
    await tx`set local role anon`;
    return await tx`select fabrik_private.booking_page_open('tasting', false)`.then(() => "read", (e) => e.code);
  }).catch((e) => e.code);
  check("the public role reaches no booking function", reached === "42501", reached);
  const keys = await sql`select count(*)::int as n from pg_locks where locktype = 'relation' and not granted`;
  check("no lock is left waiting", keys[0].n === 0, keys);
} catch (err) {
  check("the booking step ran to its end", false, String((err as Error)?.stack ?? err));
} finally {
  await sql.end();
}
console.log(failed ? `${failed} booking check(s) failed` : "every booking check passed");
if (failed) Deno.exit(1);
