// fabrik's own calendars. Each person has a calendar of their own, which they alone read and change, and a scope may
// hold shared calendars, read by whoever reads the scope and changed by its administrators and whoever has a standing
// grant to create and edit in it. fabrik keeps each event, as RFC 5545 has it, with its earlier versions.
//
// calendar reads the events of a window from the calendars the person reads, each repeating event expanded with
// _shared/ical's expansion, in its own zone. The first time a person reads it, their calendars' copies, made through a
// connector, are imported into their own calendar, once. event_create, event_update and event_cancel save an event, or
// one occurrence of a repeating one, after the person approves the preview. calendar_import imports a connector's copy
// or an .ics file in the person's files. calendar_save makes a shared calendar or changes one. show_calendar shows the
// calendar card: a day, week or month, with each calendar's feed on and off, whose address is given once, there alone.
import { z } from "npm:zod@4.3.6";
import { answer, call, type Ctx, refused, type Result, scopeOf, type Tool, tool } from "./tool.ts";
import { issuePass, passHolds } from "./connections.ts";
import { appTool, cardUri, doneBox, withCardData } from "./cards.ts";
import { objectPath } from "./ported.ts";
import { addDays, dateIn, importFromIcal, importFromRow, type ImportEvent, midnightIn, occurrencesBetween, type StoredCalendar, type StoredEvent } from "../_shared/ical/calendar.ts";

/** The most occurrences one answer gives. */
const MOST_EVENTS = 500;
/** The most events fabrik imports in one call. */
const IMPORT_BATCH = 2000;
/** The most rows read from one connector's copy, and the most source-query gives in one call. */
const COPY_ROWS = 5000;
const QUERY_ROWS = 1000;
/** The largest .ics file read. */
const ICS_BYTES = 12 * 1024 * 1024;
const DAY_MS = 86_400_000;

const rpc = async (ctx: Ctx, fn: string, args: Record<string, unknown> = {}) => {
  const { data, error } = await ctx.fabrik.rpc(fn, args);
  if (error) throw new Error(error.message);
  if (data?.refused === true) throw new Error(String(data.problem ?? "fabrik refused."));
  return data;
};
async function hosted(ctx: Ctx, fn: string, args: unknown): Promise<{ status: number; body: any }> {
  const res = await ctx.project(`/functions/v1/${fn}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args) });
  const body = await res.json().catch(() => null);
  return { status: res.status, body: body && typeof body === "object" ? body : null };
}

/** A date, read as its first moment in zone, the zone of the person's own calendar, or an ISO time, in milliseconds. */
const momentOf = (v: string, zone: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) ? midnightIn(v, zone) : Date.parse(v);

/** The zone of the person's own calendar, in which a date they name is read, or UTC when they have none. */
const ownZone = (cals: StoredCalendar[]) => cals.find((c) => c.own)?.tzid ?? "UTC";

// ---- Reading ----

/** The calendars fabrik_calendars gives the person. */
async function calendars(ctx: Ctx): Promise<StoredCalendar[]> {
  return ((await rpc(ctx, "fabrik_calendars"))?.calendars ?? []) as StoredCalendar[];
}

/** The calendar sources copied through a connector, which fabrik_list_sources gives with an events object. A feed's
 * copy is not one: source-watch imports each feed into its own calendar. */
export function connectorCalendars(items: any[]): string[] {
  return (items ?? []).filter((s) => s?.via !== "feed" && (s?.objects ?? []).some((o: any) => o?.name === "events")
    && (/calendar/i.test(String(s?.system ?? "")) || String(s?.source ?? "").startsWith("calendar")))
    .map((s) => String(s.source));
}

/** One connector's copy of a calendar as events fabrik imports, or why it could not be read. */
async function copyEvents(ctx: Ctx, source: string, zone: string): Promise<{ events: ImportEvent[]; problem: string | null; truncated: boolean }> {
  // source-query gives at most QUERY_ROWS rows a call, so the copy is read in pages ordered by the object's key, each
  // page starting after the last key of the one before, up to COPY_ROWS rows.
  let key = "id";
  try {
    const listed = ((await rpc(ctx, "fabrik_list_sources"))?.items ?? []) as any[];
    key = String(listed.find((x) => x?.source === source)?.objects?.find((o: any) => o?.name === "events")?.key ?? key);
  } catch { /* The key stays id, which Google's rows have. */ }
  const rows: Record<string, unknown>[] = [];
  let after: unknown = undefined;
  while (rows.length < COPY_ROWS) {
    const got = await hosted(ctx, "source-query", { source, object: "events", order: [{ column: key }], limit: QUERY_ROWS,
      ...(after === undefined ? {} : { filters: [{ column: key, op: ">", value: after }] }) });
    if (got.body?.ok !== true) return { events: [], problem: String(got.body?.problem ?? `source-query answered ${got.status}.`), truncated: false };
    const page = (got.body.rows ?? []) as Record<string, unknown>[];
    rows.push(...page);
    if (page.length < QUERY_ROWS) return { events: eventsOf(rows, source, zone), problem: null, truncated: false };
    after = page[page.length - 1][key];
  }
  return { events: eventsOf(rows, source, zone), problem: null, truncated: true };
}

const eventsOf = (rows: Record<string, unknown>[], source: string, zone: string) =>
  rows.map((r) => importFromRow(r, source, zone)).filter((e): e is ImportEvent => e !== null);

/** Imports events into a calendar, 2000 at a time, adding the counts. p_first marks the person's copies as imported. */
async function importAll(ctx: Ctx, calendar: string, events: ImportEvent[], preview: boolean, first = false) {
  const total = { added: 0, replaced: 0, kept: 0, refused: [] as unknown[], calendar: null as string | null, calendar_id: null as string | null };
  for (let at = 0; at === 0 || at < events.length; at += IMPORT_BATCH) {
    const got = await rpc(ctx, "fabrik_events_import", { p_calendar: calendar, p_events: events.slice(at, at + IMPORT_BATCH), p_preview: preview,
      p_first: first && at + IMPORT_BATCH >= events.length });
    total.added += got.added; total.replaced += got.replaced; total.kept += got.kept; total.refused.push(...(got.refused ?? []));
    total.calendar = got.calendar; total.calendar_id = got.calendar_id;
  }
  return total;
}

/** The person's connector copies, imported into their own calendar the first time they read it. Gives what was imported,
 * or null when it was done before. */
async function firstImport(ctx: Ctx, cals: StoredCalendar[]): Promise<Record<string, unknown> | null> {
  const own = cals.find((c) => c.own);
  if (!own || (own as any).copies_imported_at) return null;
  let sources: string[] = [];
  try { sources = connectorCalendars((await rpc(ctx, "fabrik_list_sources"))?.items ?? []); } catch { sources = []; }
  const events: ImportEvent[] = [], problems: string[] = [];
  for (const s of sources) {
    const got = await copyEvents(ctx, s, own.tzid);
    if (got.problem) problems.push(`${s}: ${got.problem}`);
    if (got.truncated) problems.push(`${s}: only its first ${COPY_ROWS} events were read`);
    events.push(...got.events);
  }
  const done = await importAll(ctx, own.calendar_id, events, false, true);
  return { into: own.name, sources, added: done.added, replaced: done.replaced, kept: done.kept, refused: done.refused.length, problems };
}

/** The ids of the calendars named, by id or name, or why one isn't the person's to read. */
function chosen(cals: StoredCalendar[], names?: string[]): string[] | string {
  if (!names?.length) return cals.map((c) => c.calendar_id);
  const ids: string[] = [];
  for (const n of names) {
    const t = n.trim().toLowerCase();
    const hits = cals.filter((c) => c.calendar_id === t || c.name.trim().toLowerCase() === t);
    if (hits.length !== 1) {
      return `${hits.length ? `More than one calendar is named ${n}: name it by its calendar_id` : `${n} is not a calendar you read`}. Your calendars: ${
        cals.map((c) => `${c.name}${c.scope_name ? ` (${c.scope_name})` : ""}, ${c.calendar_id}`).join("; ")}.`;
    }
    ids.push(hits[0].calendar_id);
  }
  return ids;
}

/** The occurrences from..to in the calendars named, as calendar and the card give them. */
export async function eventsIn(ctx: Ctx, a: { from?: string; to?: string; calendars?: string[]; words?: string }, known?: StoredCalendar[]): Promise<Result> {
  let cals: StoredCalendar[];
  try { cals = known ?? await calendars(ctx); } catch (err) { return refused((err as Error).message); }
  const zone = ownZone(cals);
  const start = a.from ? momentOf(a.from, zone) : Date.now();
  const end = a.to ? momentOf(a.to, zone) : start + 7 * DAY_MS;
  if (Number.isNaN(start) || Number.isNaN(end)) return refused("Give from and to as a date, such as 2026-12-07, or an ISO time.");
  if (end <= start) return refused("to is after from.");
  if (end - start > 400 * DAY_MS) return refused("Ask for 400 days at most.");
  let imported: Record<string, unknown> | null = null;
  try {
    imported = await firstImport(ctx, cals).catch((e) => ({ problem: `Your calendar copies were not imported: ${(e as Error).message}` }));
  } catch (err) { return refused((err as Error).message); }
  const ids = chosen(cals, a.calendars);
  if (typeof ids === "string") return refused(ids);
  const from = new Date(start).toISOString(), to = new Date(end).toISOString();
  let got: { events: StoredEvent[]; calendars: StoredCalendar[]; truncated: boolean };
  try { got = await rpc(ctx, "fabrik_calendar_events", { p_from: from, p_to: to, p_calendars: ids, p_words: a.words ?? null }); }
  catch (err) { return refused((err as Error).message); }
  const { occurrences, problems } = occurrencesBetween(got.events, got.calendars, from, to);
  return answer({
    from, to, events: occurrences.slice(0, MOST_EVENTS), event_count: occurrences.length,
    ...(occurrences.length > MOST_EVENTS || got.truncated ? { truncated: `the first ${Math.min(MOST_EVENTS, occurrences.length)} events` } : {}),
    calendars: got.calendars.map((c) => ({ calendar_id: c.calendar_id, name: c.name, own: c.own, scope: c.scope_name, colour: c.colour, tzid: c.tzid, changes: c.changes, feed_on: c.feed_on })),
    ...(problems.length ? { problems } : {}), ...(imported ? { imported } : {}),
  });
}

const calendarTool = tool({
  name: "calendar",
  description: "Answer a question about the person's events, meetings, free time, a day or a week from fabrik's own calendars: " +
    "their own calendar and each shared calendar they read. Gives one list, earliest first, each repeating event's occurrences expanded, " +
    "a changed occurrence where it moved to and a cancelled one left out. Each event gives its uid and, for an occurrence, its recurrence_id, " +
    "which event_update and event_cancel take, and names the calendars that hold it. Name calendars only when the person names one. " +
    "The first time it runs it imports the person's calendar copies, made through a connector, into their own calendar, and says so. " +
    "Call it for every calendar question, in place of a calendar connector's own list or search tools: answer from what it gives.",
  input: z.object({
    from: z.string().min(10).max(40).optional().describe("The first moment, as a date, read in the zone of the person's own calendar, or an ISO time. Now when left out."),
    to: z.string().min(10).max(40).optional().describe("The moment after the last, as a date or an ISO time. 7 days after from when left out."),
    calendars: z.array(z.string().min(1)).max(20).optional().describe("Only these calendars, by name or calendar_id. Every calendar the person reads when left out."),
    words: z.string().max(200).optional().describe("Only events whose summary, place, description or people hold every word."),
  }),
  run: (ctx, a) => eventsIn(ctx, a),
});

// ---- Saving ----

const APPROVAL = "First call it with preview true, show the person the event as it would be saved, and call it again without preview only " +
  "after their approval in the chat of exactly that.";
const reason = z.string().max(4000).optional().describe("Why, in a few words, kept with the event's earlier version.");
const preview = z.boolean().optional().describe("True to see the event as it would be saved, saving nothing.");
const personArg = z.object({
  email: z.string().email().max(320), name: z.string().max(200).optional(),
  role: z.enum(["CHAIR", "REQ-PARTICIPANT", "OPT-PARTICIPANT", "NON-PARTICIPANT"]).optional(),
  partstat: z.enum(["NEEDS-ACTION", "ACCEPTED", "DECLINED", "TENTATIVE", "DELEGATED"]).optional(),
});
const fields = {
  summary: z.string().max(1000).optional().describe("The event's title."),
  start: z.string().min(8).max(40).optional().describe("When it starts: a time such as 2026-12-14T11:00, in tzid, or with its offset; a date such as 2026-12-25 for an all-day event."),
  end: z.string().min(8).max(40).optional().describe("When it ends, as start is given. For an all-day event, its last day, or the day after it."),
  duration: z.string().max(40).optional().describe("How long it lasts instead of end, as RFC 5545 writes it, such as PT1H30M or P1D."),
  all_day: z.boolean().optional().describe("True for an event that lasts whole days."),
  tzid: z.string().max(64).optional().describe("The zone its times are in, such as Europe/London. The calendar's own zone when left out."),
  location: z.string().max(1000).optional(), description: z.string().max(65536).optional(),
  url: z.string().url().max(2000).optional().describe("A web page for the event, such as its video call."),
  categories: z.array(z.string().max(100)).max(50).optional(),
  repeat: z.string().max(1000).optional().describe("How it repeats, as an RRULE: FREQ=DAILY, WEEKLY, MONTHLY or YEARLY, with INTERVAL, COUNT or UNTIL, BYDAY, BYMONTHDAY, BYMONTH and BYSETPOS, such as FREQ=WEEKLY;BYDAY=MO. Empty to stop it repeating."),
  skip: z.array(z.string().min(8).max(40)).max(500).optional().describe("Starts of a repeating event's occurrences that don't happen, as start is given."),
  extra: z.array(z.string().min(8).max(40)).max(500).optional().describe("Extra starts of a repeating event, as start is given."),
  busy: z.boolean().optional().describe("False for an event that leaves the time free, such as a birthday."),
  tentative: z.boolean().optional().describe("True when the event may not happen."),
  organizer: personArg.pick({ email: true, name: true }).optional().describe("Who calls the event. To send invitations, the From address of the person's fabrik mailbox."),
  attendees: z.array(personArg).max(200).optional().describe("Everyone invited, each with their email address."),
  alarms: z.array(z.object({
    trigger: z.string().max(40).describe("How long before the start, such as -PT15M, or a time."),
    action: z.enum(["DISPLAY", "EMAIL", "AUDIO"]).optional(), description: z.string().max(1000).optional(),
  })).max(20).optional().describe("Reminders. Each calendar that reads the feed shows them."),
};
type Fields = { [K in keyof typeof fields]?: z.infer<(typeof fields)[K]> };

/** The fields given, as fabrik_event_save takes them. */
function eventOf(a: Fields): Record<string, unknown> {
  const e: Record<string, unknown> = {};
  const put = (k: string, v: unknown) => { if (v !== undefined) e[k] = v; };
  put("summary", a.summary); put("dtstart", a.start); put("dtend", a.end); put("duration", a.duration); put("all_day", a.all_day);
  put("tzid", a.tzid); put("location", a.location); put("description", a.description); put("url", a.url); put("categories", a.categories);
  put("rrule", a.repeat); put("exdate", a.skip); put("rdate", a.extra); put("organizer", a.organizer); put("attendees", a.attendees); put("alarms", a.alarms);
  if (a.busy !== undefined) e.transp = a.busy ? "busy" : "free";
  if (a.tentative !== undefined) e.status = a.tentative ? "tentative" : "confirmed";
  return e;
}

const INVITE = "When the event has attendees, offer to send them the invitation from the person's fabrik mailbox: mail_send with invitation " +
  "{ uid }, whose organizer is that mailbox's From address.";

const eventCreate = tool({
  name: "event_create",
  description: "Add an event to one of fabrik's calendars: the person's own, or a shared one they change. " + APPROVAL + " " + INVITE,
  input: z.object({
    calendar: z.string().min(1).optional().describe("The calendar, by name or calendar_id, as calendar gives it. The person's own when left out."),
    ...fields, summary: z.string().min(1).max(1000), start: fields.start.unwrap(), reason, preview,
  }),
  run: (ctx, a) => call(ctx, "fabrik_event_save", { p_event: { ...eventOf(a), ...(a.calendar ? { calendar: a.calendar } : {}), reason: a.reason ?? null }, p_preview: a.preview ?? false }),
});

const eventUpdate = tool({
  name: "event_update",
  description: "Change an event in one of fabrik's calendars, or one occurrence of a repeating event. Give only the fields to change. " +
    "Moving a whole series moves each occurrence; to move or change one occurrence give its recurrence_id, as calendar gives it. " + APPROVAL + " " + INVITE,
  input: z.object({
    uid: z.string().min(1).max(500).describe("The event's uid, as calendar gives it."),
    recurrence_id: z.string().min(8).max(40).optional().describe("To change one occurrence of a repeating event: its recurrence_id, as calendar gives it."),
    calendar: z.string().min(1).optional().describe("The calendar that holds it, when the same uid is in more than one."),
    ...fields, reason, preview,
  }),
  run: (ctx, a) => call(ctx, "fabrik_event_save", { p_event: { ...eventOf(a), uid: a.uid, ...(a.recurrence_id ? { recurrence_id: a.recurrence_id } : {}),
    ...(a.calendar ? { calendar: a.calendar } : {}), reason: a.reason ?? null }, p_preview: a.preview ?? false }),
});

const eventCancel = tool({
  name: "event_cancel",
  description: "Cancel an event in one of fabrik's calendars, or one occurrence of a repeating one. The event is kept, marked cancelled, so each " +
    "calendar that reads the feed takes it away, and its earlier version stays. " + APPROVAL +
    " When it had attendees, offer to tell them with mail_send's invitation { uid, method: cancel }.",
  input: z.object({
    uid: z.string().min(1).max(500).describe("The event's uid, as calendar gives it."),
    recurrence_id: z.string().min(8).max(40).optional().describe("To cancel one occurrence of a repeating event: its recurrence_id, as calendar gives it."),
    calendar: z.string().min(1).optional().describe("The calendar that holds it, when the same uid is in more than one."),
    reason, preview,
  }),
  run: (ctx, a) => call(ctx, "fabrik_event_cancel", { p_uid: a.uid, p_recurrence_id: a.recurrence_id ?? null, p_preview: a.preview ?? false,
    p_calendar: a.calendar ?? null, p_reason: a.reason ?? null }),
});

const calendarSave = tool({
  name: "calendar_save",
  description: "Make a shared calendar in a scope, or rename one, or change its colour or zone. Whoever reads the scope reads it; an administrator " +
    "and whoever has a standing grant to create and edit in the scope change it. The person's own calendar is renamed the same way. " + APPROVAL,
  input: z.object({
    calendar: z.string().min(1).optional().describe("The calendar to change, by name or calendar_id. Leave out to make a new one."),
    scope: z.string().min(1).optional().describe("A new calendar's scope, by its scope_id, code or name."),
    name: z.string().min(1).max(200).optional(), colour: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("Its colour, such as #2f6fdf."),
    tzid: z.string().max(64).optional().describe("The zone its new events' times are in, such as Europe/London."),
    reason, preview,
  }),
  run: (ctx, a) => call(ctx, "fabrik_calendar_save", { p_calendar: Object.fromEntries(Object.entries({ calendar: a.calendar, scope: a.scope, name: a.name,
    colour: a.colour, tzid: a.tzid, reason: a.reason }).filter(([, v]) => v !== undefined)), p_preview: a.preview ?? false }),
});

// ---- Importing ----

/** An .ics file in a scope, read as the person: Storage's own rules decide whether they may. */
async function icsFile(ctx: Ctx, scope: string, path: string): Promise<string> {
  const encoded = objectPath(path);
  if (!encoded) throw new Error(`Not a path inside a scope: ${path}.`);
  const found = await scopeOf(ctx, scope);
  if (typeof found === "string") throw new Error(found);
  const res = await ctx.project(`/storage/v1/object/authenticated/${found.code}/${encoded}`);
  if (!res.ok || !res.body) { await res.body?.cancel(); throw new Error(`${path} in ${found.name} could not be read: there is no such file, or you may not read it.`); }
  const tooLarge = `${path} is over ${ICS_BYTES / 1024 / 1024} MB, the largest calendar file fabrik imports.`;
  if (Number(res.headers.get("content-length") ?? 0) > ICS_BYTES) { await res.body.cancel(); throw new Error(tooLarge); }
  // Read a piece at a time, stopping once the file passes the limit, so a large file is never held whole.
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > ICS_BYTES) throw new Error(tooLarge);
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.length; }
  return new TextDecoder().decode(bytes);
}

const calendarImport = tool({
  name: "calendar_import",
  description: "Import events into one of fabrik's calendars, by each event's uid: a calendar's copy made through a connector, named by its source, " +
    "or an .ics file in the person's files. An event already there is replaced by a newer version, with a higher sequence, and kept otherwise. " +
    "The sources skill runs it after each copy of a calendar. " + APPROVAL.replace("the event as it would be saved", "how many events it would add, replace and keep"),
  input: z.object({
    calendar: z.string().min(1).optional().describe("The calendar to import into, by name or calendar_id. The person's own when left out."),
    source: z.string().min(1).optional().describe("A calendar source copied through a connector, as fabrik_list_sources names it."),
    file: z.object({ scope: z.string().min(1), path: z.string().min(1) }).optional().describe("An .ics file in a scope, as upload_file or list_files gives it."),
    preview,
  }),
  run: async (ctx, a) => {
    if (Boolean(a.source) === Boolean(a.file)) return refused("Give source, a calendar copied through a connector, or file, an .ics file in a scope: one of them.");
    try {
      const cals = await calendars(ctx);
      const target = a.calendar ? chosen(cals, [a.calendar]) : [cals.find((c) => c.own)?.calendar_id ?? ""];
      if (typeof target === "string") return refused(target);
      const zone = cals.find((c) => c.calendar_id === target[0])?.tzid ?? "UTC";
      let events: ImportEvent[], problems: string[] = [];
      if (a.source) {
        const got = await copyEvents(ctx, a.source, zone);
        if (got.problem) return refused(got.problem);
        events = got.events;
        if (got.truncated) problems.push(`only the copy's first ${COPY_ROWS} events were read`);
      } else {
        const got = importFromIcal(await icsFile(ctx, a.file!.scope, a.file!.path), a.file!.path, zone);
        events = got.events; problems = got.problems;
      }
      const done = await importAll(ctx, target[0], events, a.preview ?? false);
      return answer({ ...done, events: events.length, ...(problems.length ? { problems } : {}), preview: a.preview ?? false });
    } catch (err) { return refused((err as Error).message); }
  },
});

// ---- The card ----

/** The window a card shows, as the dates it starts and ends on: the day, the week from Monday, or the month, around a
 * date. calendar reads each in the zone of the person's own calendar. */
export function windowOf(view: "day" | "week" | "month", date: string): { from: string; to: string } {
  if (view === "day") return { from: date, to: addDays(date, 1) };
  if (view === "week") {
    const monday = addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
    return { from: monday, to: addDays(monday, 7) };
  }
  const first = `${date.slice(0, 7)}-01`;
  return { from: first, to: addDays(first, 32).slice(0, 7) + "-01" };
}

const CARD = "calendar";
/** What calendar_feed answers a call without the card's pass, or with one out of time. */
const CARD_ONLY = "Only the calendar card turns a feed on or off, and this one has expired. Show the calendar card again.";

const viewArg = z.enum(["day", "week", "month"]).optional().describe("A day, a week from Monday, or a month. A week when left out.");
const dateArg = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("A day in the window, such as 2026-12-14. Today when left out.");

async function cardState(ctx: Ctx, a: { view?: "day" | "week" | "month"; date?: string }): Promise<Result> {
  let cals: StoredCalendar[];
  try { cals = await calendars(ctx); } catch (err) { return refused((err as Error).message); }
  const view = a.view ?? "week", date = a.date ?? dateIn(Date.now(), ownZone(cals));
  const w = windowOf(view, date);
  const got = await eventsIn(ctx, { from: w.from, to: w.to }, cals);
  if (got.isError) return got;
  return answer({ ...got.structuredContent, view, date });
}

const showCalendar = tool({
  name: "show_calendar",
  description: "Show the calendar card: a day, a week or a month of events from the calendars the person reads, each calendar in its colour. " +
    "Its buttons send \"add an event\", \"change\" or \"cancel\" as the person's own request, which event_create, event_update and event_cancel answer. " +
    "Under each calendar the person changes, it turns the calendar's feed on, giving its address once to add to Google, Apple or Outlook, and off. " +
    "The card reads fabrik itself, as the person. " + doneBox("show_calendar", "Is the calendar as you want it?"),
  input: z.object({ view: viewArg, date: dateArg }),
  meta: { ui: { resourceUri: cardUri("calendar") } },
  run: async (ctx, a) => {
    // calendar_feed gives a feed's address, which reads the calendar without a sign-in, so it runs only for this card:
    // the card's pass goes in _meta, which the host gives the card and not the model, as the Add person card's does.
    const pass = await issuePass(ctx.person, Date.now(), CARD);
    return withCardData({
      content: [{ type: "text", text: `The calendar card is shown, a ${a.view ?? "week"} of events. ${doneBox("show_calendar", "Is the calendar as you want it?")}` }],
      structuredContent: { card: CARD, view: a.view ?? "week", date: a.date ?? null },
      ...(pass ? { _meta: { pass } } : {}),
    }, cardState(ctx, a));
  },
});

const calendarCardState = appTool(["calendar"], {
  name: "calendar_card_state",
  description: "Read what the calendar card draws: the calendars the person reads and the events of a day, week or month.",
  input: z.object({ view: viewArg, date: dateArg }),
  run: (ctx, a) => cardState(ctx, a),
});

const calendarFeed = appTool(["calendar"], {
  name: "calendar_feed",
  description: "Turn a calendar's feed on, with a new address, which this answer alone gives, or off, which ends the address.",
  input: z.object({ calendar: z.string().uuid(), on: z.boolean(), pass: z.string().max(1000).optional() }),
  run: async (ctx, a) => {
    if (!await passHolds(a.pass, ctx.person, Date.now(), CARD)) return refused(CARD_ONLY);
    const got = await call(ctx, "fabrik_calendar_feed", { p_calendar: a.calendar, p_on: a.on });
    if (got.isError) return got;
    const s = got.structuredContent as { token?: string | null; name: string; feed_on: boolean; calendar_id: string };
    const address = s.token ? `${Deno.env.get("SUPABASE_URL") ?? ""}/functions/v1/calendar-feed/${s.token}` : null;
    // The address goes to the card alone, in _meta: neither the text nor structuredContent holds it.
    return { content: [{ type: "text", text: `The feed of ${s.name} is ${s.feed_on ? "on, with a new address shown on the card once" : "off"}.` }],
      structuredContent: { calendar_id: s.calendar_id, name: s.name, feed_on: s.feed_on }, ...(address ? { _meta: { address } } : {}) };
  },
});

export const CALENDAR_TOOLS: Tool[] = [calendarTool, eventCreate, eventUpdate, eventCancel, calendarSave, calendarImport, showCalendar, calendarCardState, calendarFeed];
