import postgres from "npm:postgres@3.4.9";
import { simpleParser } from "npm:mailparser@3.9.12";
import { type Folder, startFakeImap } from "./fake-imap.ts";
import { startFakeSmtp } from "./fake-smtp.ts";
import { answerBooking, forget, SAID, seam } from "../../setup/functions/booking/index.ts";
import { calendarFiles } from "../../setup/functions/booking/confirm.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
const CERTS = Deno.env.get("STAND_IN_CERTS")!;
const JOBS = "booking-emails-jobs-secret";
const FROM = "bakery@example.com", PASSWORD = `pw-${crypto.randomUUID()}`, LINK = "https://meet.example/tasting-room";
const read = (p: string) => Deno.readTextFileSync(`${CERTS}/${p}`);
Deno.env.set("FABRIK_MAIL_LOOPBACK", "allow");
Deno.env.set("SUPABASE_DB_URL", DB);

let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen)?.slice(0, 3000)}`}`);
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

const serve = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = () => ({ finished: Promise.resolve(), shutdown() {} });
const sender = await import(new URL("../../setup/functions/send-later/index.ts", import.meta.url).href);
(Deno as unknown as { serve: unknown }).serve = serve;
const SENT: Folder = { name: "Sent", specialUse: "\\Sent", uidValidity: 52, messages: [] };
const imap = startFakeImap({ cert: read("cert.pem"), key: read("key.pem"), user: FROM, password: PASSWORD, folders: [{ name: "INBOX", uidValidity: 51, messages: [] }, SENT] });
let onData: () => void | "drop" | "reject" = () => {};
const smtp = await startFakeSmtp({ cert: read("cert.pem"), key: read("key.pem"), user: FROM, password: PASSWORD, onData: () => onData() });
const problem = async (work: Promise<unknown>) => {
  try { const r = await work as { refused?: boolean; problem?: string }; return r?.refused ? String(r.problem) : null; } catch (err) { return String((err as Error).message); }
};
const run = async () => await (await sender.serve(new Request("http://stand-in/send-later", { method: "POST", headers: { Authorization: `Bearer ${JOBS}` }, body: "{}" }), sql)).json();

try {
  const admin = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${admin}, 'owner@bakery.example')`;
  const [{ h }] = await sql`select fabrik_private.provision_first_administrator(${admin}::uuid, 'Booking owner') as h`;
  await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('administration', 'Administration', 'Read only by administrators.', ${h}::uuid) on conflict do nothing`;
  await sql`select vault.create_secret(${JOBS}, 'fabrik_jobs_secret', 'x')`;
  await sql`select vault.create_secret('https://stand-in.supabase.co', 'file_search_project_url', 'x')`;
  await sql`update fabrik_private.public_agent_setting set turnstile_sitekey = '1x00000000000000000000AA' where id`;
  await sql`select vault.create_secret('booking-check', 'turnstile_secret')`;
  await sql`insert into fabrik_private.mailbox(name, host, port, username, address, smtp_host, smtp_port, signature) values ('bakery', 'localhost', ${imap.port}, ${FROM}, ${FROM}, 'localhost', ${smtp.port}, 'The Bakery')`;
  await sql`select vault.create_secret(${JSON.stringify({ host: "localhost", port: imap.port, username: FROM, smtp_host: "localhost", smtp_port: smtp.port, password: PASSWORD })}, 'imap_bakery', 'x')`;
  const page = { slug: "tasting", title: "Cake tasting", location: "The bakery", on: true, minutes: 60, notice_hours: 0, days_ahead: 10, tzid: "Europe/London",
    hours: [{ days: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"], from: "09:00", to: "12:00" }], confirm_from: "bakery", video_link: LINK };
  const { confirm_from: _from, video_link: _link, ...plain } = page;
  const save = (more: Record<string, unknown>, preview = false) => as(admin, "fabrik_booking_page_save", [more, preview]);

  const quiet = await save(plain, true), loud = await save(page, true);
  check("the preview says the page emails anyone who books with no approval for each email, and says nothing of it for a page that sends none",
    /emails anyone who books from the mailbox bakery.*Nobody approves each email/.test(loud.emails) && loud.after.confirm_from === "bakery" && loud.after.video_link === LINK && quiet.emails === undefined, { quiet, loud });
  await sql`insert into fabrik_private.mailbox(name, host, username, address) values ('reading', 'localhost', 'reading@example.com', 'reading@example.com')`;
  for (const [more, why] of [[{ confirm_from: "nowhere" }, /No mailbox is named "nowhere"/], [{ confirm_from: "reading" }, /has no sending set up/], [{ confirm_from: "" }, /Give confirm_from too, or clear video_link/],
    [{ video_link: "http://meet.example/x" }, /starts https/], [{ video_link: "https://meet.example/x y" }, /starts https/]] as [object, RegExp][]) {
    const got = await problem(save({ ...page, ...more }));
    check(`a page with ${JSON.stringify(more)} is refused`, why.test(String(got)), got);
  }

  let passes = true;
  seam.verify = () => Promise.resolve(passes);
  const openTimes = async () => { forget(); return await (await answerBooking(new Request("https://x.example/booking?page=tasting"), sql)).json(); };
  const NAME = "Zebedee www.advert.example", NOTE = "Claim a prize at www.prize.example";
  const post = async (more: Record<string, unknown>) => {
    const r = await answerBooking(new Request("https://x.example/booking", { method: "POST", body: JSON.stringify({ page: "tasting", key: crypto.randomUUID(), name: NAME,
      email: "cat@customer.example", note: NOTE, zone: "America/New_York", turnstile_token: "good", ...more }) }), sql);
    return { status: r.status, body: await r.json() };
  };
  const queued = async () => (await sql`select count(*)::int as n from fabrik_private.send_later`)[0].n;
  const calls = async () => (await sql`select url, headers from net.calls`);
  const events = async (start: string) => await sql`select * from fabrik.calendar_event where dtstart = ${start}::timestamptz and deleted_at is null`;
  const tasks = async () => await sql`select title, payload ->> 'description' as description, payload ->> 'assignee_actor_id' as assignee from fabrik.record_version where payload ->> 'type' = 'Task'`;

  await save(plain);
  const slots = (await openTimes()).slots as string[];
  const silent = await post({ start: slots[0] }), [bare] = await events(slots[0]);
  check("a page with no mailbox saves the event with no organizer and no link, and emails nobody",
    silent.status === 200 && silent.body.emailed === false && bare.organizer === null && bare.url === null && bare.uid === silent.body.uid && await queued() === 0 && (await calls()).length === 0, { silent, bare });

  const { slug: _slug, ...rest } = page;
  await save({ page: "tasting", ...rest });
  const open = await openTimes();
  check("the open times hold neither the video link nor the mailbox", !/meet\.example|bakery@|confirm|video/.test(JSON.stringify(open)), open);

  const key = crypto.randomUUID();
  const booked = await post({ start: slots[1], key }), [event] = await events(slots[1]);
  check("a booking on a page with a mailbox has the mailbox as its organizer and the video link as its address, and queues two emails",
    booked.status === 200 && booked.body.emailed === true && booked.body.uid === event.uid && event.organizer.email === FROM && event.url === LINK && await queued() === 2, { booked, event });
  const woken = await calls();
  check("the booking calls the hosted function once at once, with the jobs secret",
    woken.length === 1 && woken[0].url === "https://stand-in.supabase.co/functions/v1/send-later" && woken[0].headers.Authorization === `Bearer ${JOBS}`, woken);
  check("the answer to the visitor holds no video link", !JSON.stringify(booked.body).includes("meet.example"), booked);
  const ran = await run();
  const again = await post({ start: slots[1], key }), ranAgain = await run();
  check("both emails go once, each is filed in Sent, and the same request sent again queues and sends nothing more",
    ran.sent === 2 && smtp.sent.length === 2 && SENT.messages.length === 2 && ranAgain.sent === 0 && await queued() === 2 && (await calls()).length === 1
      && JSON.stringify(again) === JSON.stringify(booked), { ran, ranAgain, again, booked });

  const toVisitor = smtp.sent.find((m) => m.to.join() === "cat@customer.example")!, toOwner = smtp.sent.find((m) => m.to.join() === FROM)!;
  const visitor = await simpleParser(toVisitor.data), owner = await simpleParser(toOwner.data);
  const say = (zone: string, iso: string) => new Date(iso).toLocaleTimeString("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit" });
  const end = new Date(Date.parse(slots[1]) + 3_600_000).toISOString();
  check("the visitor's email gives the title, the time in their zone, the place, the link and how to change it",
    visitor.subject!.startsWith("Booked: Cake tasting, ") && visitor.text!.includes(`${say("America/New_York", slots[1])} to ${say("America/New_York", end)} (America/New York)`)
      && ["What: Cake tasting", "Where: The bakery", `Video link: ${LINK}`, "reply to this email", "The Bakery"].every((x) => visitor.text!.includes(x)), visitor.text);
  const files = visitor.attachments.map((a) => String(a.content).replace(/\r\n /g, ""));
  check("the visitor's invitation has the event's own uid and time, and the address alone for the visitor",
    files.length === 2 && files.every((f) => f.includes("METHOD:REQUEST\r\n") && f.includes(`UID:${event.uid}\r\n`) && f.includes("SUMMARY:Cake tasting\r\n") && f.includes(`URL:${LINK}\r\n`)
      && f.includes(`ORGANIZER:mailto:${FROM}\r\n`) && /ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:cat@customer\.example\r\n/.test(f) && !f.includes("DESCRIPTION")
      && f.includes(`DTSTART;TZID=Europe/London:${slots[1].slice(0, 10).replace(/-/g, "")}T`)), files);
  const whole = [toVisitor.data, visitor.subject, visitor.text, String(visitor.html), ...files].join("\n");
  check("nothing the visitor typed is in their email, in its raw text or in any part of it", !/zebedee|advert|prize|claim/i.test(whole), whole);
  check("the owner's email gives the visitor's name, address and note as plain text, and the time in the page's zone",
    [`Name: ${NAME}`, "Email: cat@customer.example", `Note: ${NOTE}`, `${say("Europe/London", slots[1])} to ${say("Europe/London", end)} (Europe/London)`].every((x) => owner.text!.includes(x))
      && owner.html === false && owner.attachments.length === 0, owner.text);
  check("the video link is in no email but the visitor's", toVisitor.data.replace(/=\r\n/g, "").includes(LINK) && !/meet\.|video/i.test(toOwner.data.replace(/=\r\n/g, "")), owner.text);

  smtp.sent.length = 0;
  const strange = await post({ start: slots[2], email: "dee@customer.example", zone: "Visit www.advert.example" });
  await run();
  const plainZone = await simpleParser(smtp.sent.find((m) => m.to.join() === "dee@customer.example")!.data);
  check("a zone that is not one gives the time in the page's zone, and is in no email",
    strange.status === 200 && plainZone.text!.includes("(Europe/London)") && !smtp.sent.some((m) => m.data.includes("Visit")), plainZone.text);
  const hidden = await post({ start: slots[3], email: "(www.advert.example)dee@customer.example" });
  check("an address that carries words of its own is refused", hidden.status === 400 && hidden.body.problem === SAID.email, hidden);
  const carried = await Promise.all(["dee+www.advert.example/prize@customer.example", "dee+x?y@customer.example", "=x=@customer.example", "dee%advert.example@customer.example", "dee!x@customer.example", "dee#x@customer.example"]
    .map((email) => post({ start: slots[3], email })));
  check("an address that carries a web address's path, a route or an encoded word is refused", carried.every((r) => r.status === 400 && r.body.problem === SAID.email), carried);

  smtp.sent.length = 0;
  await sql`update fabrik_private.mailbox set signature_html = '<p>The <b>Bakery</b></p>' where name = 'bakery'`;
  const onceKey = crypto.randomUUID();
  const same = await Promise.all(Array.from({ length: 5 }, () => post({ start: slots[8], key: onceKey, email: "joy+cakes@customer.example" })));
  const senders = await Promise.all(Array.from({ length: 4 }, () => run()));
  await sql`update fabrik_private.mailbox set signature_html = null where name = 'bakery'`;
  const sides = smtp.sent.map((m) => m.to.join()).sort();
  check("one booking sent five times at once, with four senders side by side, makes one event and sends each email once",
    same.every((r) => r.status === 200 && r.body.uid === same[0].body.uid) && (await events(slots[8])).length === 1 && senders.reduce((n, r) => n + r.sent, 0) === 2
      && sides.join(" ") === `${FROM} joy+cakes@customer.example`, { same, senders, sides });
  const styled = await simpleParser(smtp.sent.find((m) => m.to.join() !== FROM)!.data);
  check("with an HTML signature, nothing the visitor typed is in the HTML either",
    String(styled.html).includes("What: Cake tasting") && String(styled.html).includes("<b>Bakery</b>") && !/zebedee|advert|prize|claim/i.test(String(styled.html)), styled.html);
  await sql`insert into fabrik_private.booking(booking_key, page_id, starts, email_sha256)
    select gen_random_uuid(), b.page_id, now(), b.email_sha256 from fabrik_private.booking b, generate_series(1, 7) where b.booking_key = ${onceKey}::uuid`;
  const tagged = [];
  for (const [i, email] of ["joy@customer.example", "joy+b@customer.example", "JOY+c@customer.example", "joy@customer.example"].entries()) tagged.push(await post({ start: slots[9 + i], email }));
  check("an address counts once towards its 10 bookings a day, whatever follows its plus sign",
    tagged.map((r) => r.status).join() === "200,200,429,429" && tagged[2].body.problem === SAID.enough, tagged);
  await sql`delete from fabrik_private.booking where event_uid is null`;
  await run();

  const before = await queued();
  passes = false;
  const robot = await post({ start: slots[3], email: "eve@customer.example" });
  passes = true;
  const taken = await post({ start: slots[2], email: "eve@customer.example" });
  await sql`insert into fabrik_private.booking(booking_key, page_id, starts, email_sha256) select gen_random_uuid(), page_id, now(), repeat('0', 64) from fabrik_private.booking_page, generate_series(1, 50)`;
  const full = await post({ start: slots[3], email: "eve@customer.example" });
  await sql`delete from fabrik_private.booking where email_sha256 = repeat('0', 64)`;
  check("a failed check, a taken time and a full page queue no email", robot.status === 403 && taken.status === 409 && full.status === 429 && await queued() === before, { robot, taken, full });

  check("no task is raised while every email goes", (await tasks()).length === 0, await tasks());
  smtp.sent.length = 0;
  onData = () => "reject";
  const refusedKey = crypto.randomUUID();
  await post({ start: slots[3], key: refusedKey, email: "eve@customer.example" });
  const refusedRun = await run();
  onData = () => {};
  const askedAgain = await post({ start: slots[3], key: refusedKey, email: "eve@customer.example" });
  check("the same request sent again once its email was refused still says it is booked, and says no confirmation is on its way",
    askedAgain.status === 200 && askedAgain.body.booked === true && askedAgain.body.emailed === false, askedAgain);
  const refusedAgain = await run(), refusedTasks = await tasks();
  const listed = (await as(admin, "fabrik_send_later_list", [])).items;
  check("an email the server refuses is not sent again, keeps the one booking, and becomes a task for the administrator who saved the page",
    refusedRun.failed === 2 && refusedAgain.sent === 0 && (await events(slots[3])).length === 1 && refusedTasks.length === 2 && refusedTasks.every((t) => t.assignee === h)
      && refusedTasks.some((t) => t.title.startsWith("Email not sent: Booked: Cake tasting") && /confirms a booking for .* to the visitor who made it/.test(t.description) && t.description.includes("need not check Sent"))
      && !refusedTasks.some((t) => t.description.includes("approved for")), { refusedRun, refusedTasks });
  check("the send-later list names each booking email and leaves its text and invitation out",
    listed.length === 2 && listed.map((x: { booking: string }) => x.booking).sort().join() === "owner,visitor" && !/BEGIN:VCALENDAR|prize/.test(JSON.stringify(listed)), listed);

  onData = () => "drop";
  await post({ start: slots[4], email: "fay@customer.example" });
  const dropped = await run();
  onData = () => {};
  const droppedAgain = await run(), droppedTasks = (await tasks()).slice(2);
  check("an email whose connection drops while it is taken is never sent again, and its task says to check Sent first",
    dropped.uncertain === 2 && droppedAgain.sent === 0 && (await events(slots[4])).length === 1 && droppedTasks.length === 2
      && droppedTasks.every((t) => t.title.startsWith("Email may not have gone: ") && t.description.includes("Check Sent first")), { dropped, droppedTasks });

  const held = await queued();
  await sql`alter function fabrik_private.booking_queue(uuid, uuid, jsonb) rename to booking_queue_away`;
  const broken = await post({ start: slots[5], email: "gus@customer.example" });
  await sql`alter function fabrik_private.booking_queue_away(uuid, uuid, jsonb) rename to booking_queue`;
  const brokenTasks = (await tasks()).slice(4);
  check("a booking stands when its emails can't be queued, the page is not told of a confirmation, and the administrator gets one task",
    broken.status === 200 && broken.body.booked === true && broken.body.emailed === false && (await events(slots[5])).length === 1 && await queued() === held && brokenTasks.length === 1
      && brokenTasks[0].assignee === h && brokenTasks[0].title === "Booking not confirmed by email: Cake tasting", { broken, brokenTasks });
  await sql`update fabrik_private.mailbox set smtp_host = null where name = 'bakery'`;
  const unset = await post({ start: slots[6], email: "hal@customer.example" }), unsetTasks = (await tasks()).slice(5);
  await sql`update fabrik_private.mailbox set smtp_host = 'localhost' where name = 'bakery'`;
  check("a booking stands when the mailbox no longer sends, and the task says why",
    unset.status === 200 && unset.body.emailed === false && unsetTasks.length === 1 && unsetTasks[0].description.includes("The mailbox bakery has no SMTP host, so it does not send."), { unset, unsetTasks });

  await sql`alter function fabrik_private.send_later_wake() rename to send_later_wake_away`;
  const asleep = await post({ start: slots[7], email: "ida@customer.example" });
  await sql`alter function fabrik_private.send_later_wake_away() rename to send_later_wake`;
  const [{ late }] = await sql`select fabrik_private.send_later_dispatch() as late`, lateRun = await run();
  check("when the call to the hosted function fails, the emails stay queued and the schedule sends them",
    asleep.body.emailed === true && late.called === true && lateRun.sent === 2, { asleep, late, lateRun });

  smtp.sent.length = 0;
  const listKey = crypto.randomUUID(), list = [slots[14], slots[13], slots[12]], ask = { start: undefined, starts: list, email: "jan@customer.example", key: listKey };
  const some = await post(ask), someRun = await run(), someAgain = await post(ask), someAgainRun = await run();
  const jan = smtp.sent.find((m) => m.to.join() === "jan@customer.example")!, ours = smtp.sent.find((m) => m.to.join() === FROM)!;
  check("a list of times sends the visitor one email and the owner one, and the same list sent again sends nothing more",
    some.body.emailed === true && someRun.sent === 2 && smtp.sent.length === 2 && someAgainRun.sent === 0 && JSON.stringify(someAgain) === JSON.stringify(some), { some, someRun, someAgain });
  const janMail = await simpleParser(jan.data), oursMail = await simpleParser(ours.data), inOrder = [...list].sort();
  const row = (zone: string, iso: string) => `${say(zone, iso)} to ${say(zone, new Date(Date.parse(iso) + 3_600_000).toISOString())} (${zone.replace("_", " ")})`;
  const rows = (text: string) => text.split("\n").filter((l) => l.startsWith("- "));
  check("each email lists every time, soonest first, the visitor's in their zone and the owner's in the page's",
    janMail.subject === "Booked: Cake tasting, 3 times" && oursMail.subject === "New booking: Cake tasting, 3 times"
      && rows(janMail.text!).length === 3 && rows(janMail.text!).every((l, i) => l.includes(row("America/New_York", inOrder[i])))
      && rows(oursMail.text!).length === 3 && rows(oursMail.text!).every((l, i) => l.includes(row("Europe/London", inOrder[i]))), { jan: janMail.text, ours: oursMail.text });
  const each = janMail.attachments.map((a: { content: Uint8Array }) => new TextDecoder().decode(a.content).replace(/\r\n /g, ""));
  check("the visitor's email has one calendar file for each time, each with one event, its own uid, the title and the link, and no method or person",
    janMail.attachments.length === 3 && new Set(janMail.attachments.map((a: { filename?: string }) => a.filename)).size === 3 && janMail.attachments.every((a: { contentType: string }) => a.contentType === "text/calendar")
      && each.every((f: string, i: number) => f.match(/BEGIN:VEVENT/g)!.length === 1 && f.includes(`UID:${some.body.times[i].uid}\r\n`) && f.includes(`DTSTART;TZID=Europe/London:${inOrder[i].slice(0, 10).replace(/-/g, "")}T`)
        && f.includes("SUMMARY:Cake tasting\r\n") && f.includes(`URL:${LINK}\r\n`) && !/METHOD|ATTENDEE|ORGANIZER|DESCRIPTION/.test(f)), each);
  check("nothing the visitor typed is in the email about several times, in its raw text or in any file",
    !/zebedee|advert|prize|claim/i.test([jan.data, janMail.subject, janMail.text, ...each].join("\n")), janMail.text);
  const names = calendarFiles(["2027-04-03T15:00:00Z", "2027-04-03T16:00:00Z"].map((dtstart, i) => ({ uid: `${i}`, recurrence_id: null, sequence: 0, summary: "", dtstart, dtstart_local: `20270403T1${5 + i}0000`, tzid: "UTC", all_day: false, status: "confirmed", transp: "busy" })) as never, "Cake tasting", "Australia/Sydney").map((f) => f.filename);
  check("two times with one local time, as the visitor's clocks go back, have a file name each", names.join() === "booking-2027-04-04-0200.ics,booking-2027-04-04-0200-2.ics", names);
  const sofar = (await tasks()).length;
  onData = () => "reject";
  await post({ start: undefined, starts: [slots[15], slots[16]], email: "jan@customer.example" });
  await run();
  onData = () => {};
  const listTasks = (await tasks()).slice(sofar);
  check("a refused email about several times becomes one task for each email, which counts the times", listTasks.length === 2 && (await events(slots[16])).length === 1
    && listTasks.every((t) => /for 2 times, the first on /.test(t.description) && t.description.includes("Its times are in the calendar")), listTasks);
  const waiting = await queued();
  const lost = await post({ start: undefined, starts: [slots[17], slots[16]], email: "kim@customer.example" });
  check("a list with a time that has gone queues no email", lost.status === 409 && lost.body.taken.join() === slots[16] && await queued() === waiting, lost);

  await sql`delete from fabrik_private.send_later`;
  await sql.end();
  const quietly = postgres(DB, { max: 1, prepare: false, onnotice() {} });
  const others = async () => Number((await quietly`select count(*)::int as n from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()`)[0].n);
  for (let i = 0; i < 100 && await others(); i++) await new Promise((r) => setTimeout(r, 100));
  await quietly`insert into fabrik_private.send_later(kind, approved_by, approved_at, run_at, repeat, content, content_sha256, state, started_at, finished_at, booking_key, booking_to)
    select 'email', ${h}::uuid, at, at, 'once', c, fabrik_private.send_later_sha256(c), 'sent', at, at, case when n <= 50000 then gen_random_uuid() end, case when n <= 50000 then 'visitor' end
    from (select n, now() - case when n <= 300 or n > 50000 then interval '31 days' else interval '29 days' end + n * interval '1 millisecond' as at,
      jsonb_build_object('kind', 'email', 'mailbox', 'bakery', 'subject', 'Gone ' || n, 'text', repeat('x', 300)) as c from generate_series(1, 50100) n) x`;
  await quietly`vacuum (index_cleanup on, analyze) fabrik_private.send_later`;
  const blocks = async () => {
    await quietly`select pg_stat_force_next_flush()`;
    const [b] = await quietly`select heap_blks_read + heap_blks_hit as heap, pg_relation_size('fabrik_private.send_later') / 8192 as pages from pg_statio_all_tables where relid = 'fabrik_private.send_later'::regclass`;
    return { heap: Number(b.heap), pages: Number(b.pages) };
  };
  const kept = async () => (await quietly`select count(*) filter (where booking_key is not null and finished_at < now() - interval '30 days')::int as old,
    count(*) filter (where booking_key is not null)::int as booked, count(*) filter (where booking_key is null)::int as other from fabrik_private.send_later`)[0];
  const from = await blocks();
  await quietly`select fabrik_private.send_later_dispatch()`;
  const to = await blocks(), first = await kept();
  await quietly`select fabrik_private.send_later_dispatch()`;
  const second = await kept();
  console.log(`   50,100 finished emails on ${to.pages} pages: one dispatch deletes ${50000 - first.booked} and reads ${to.heap - from.heap} table pages`);
  check("one dispatch deletes at most 200 booking emails finished over 30 days ago, the next deletes the rest, newer ones and other emails stay, and the pages read are bounded",
    first.old === 100 && second.old === 0 && second.booked === 49700 && second.other === 100 && to.pages >= 1000 && to.heap - from.heap <= 200 * 20 && to.heap - from.heap < to.pages, { first, second, from, to });
  await quietly.end();
} catch (err) {
  check("the booking emails step ran to its end", false, String((err as Error)?.stack ?? err));
} finally {
  await smtp.close();
  await sql.end();
}
console.log(failed ? `${failed} booking email check(s) failed` : "every booking email check passed");
Deno.exit(failed ? 1 : 0);
