// Sources: the systems fabrik keeps copies of, as Parquet files in each source's scope.
//
// query_copies answers a question from one object's copies through the source-query hosted function, as the person, so
// fabrik_query_scope decides whether they may read the source before any file is opened.
//
// The entity card shows one customer, supplier or person as every source holds them: show_entity finds the entity,
// card_entity gives its keys, with each match's reason, each source's latest row and the records about it, and
// card_entity_activity its latest activity, at most 10 rows a source. Not the same and Same as… call
// card_confirm_match, which saves the person's decision with fabrik_confirm_match.
//
// Data mapper's page: show_learned reads what Data mapper learned from a source, kept on its source record's
// properties.learned, as the person, so the source's scope decides who sees it, and draws the learned card.
//
// The sources card: an administrator switches a source's hosted pulls on by typing its key, and off. The key goes from
// the card to source-pull's set_key with the person's own sign-in, and never through the model; Save and Turn off take
// the card's pass, as the connections card's do. On the same card an administrator keeps a calendar's private feed
// address, which source-watch copies every 15 minutes, and a source's signing secret, with which source-alert checks the
// alerts a system sends when something changed. Both go from the card to source-watch with the person's own sign-in,
// into the Vault, and never through the model. Saving either saves the source's record too, when fabrik has none.
import postgres from "npm:postgres@3.4.9";
import { z } from "npm:zod@4.3.6";
import { answer, call, type Ctx, refused, type Result, type Tool, tool } from "./tool.ts";
import { intake } from "../_shared/intake.ts";
import { calendarSources, eventsBetween } from "./calendar.ts";
import { appTool, cardUri, doneBox } from "./cards.ts";
import { issuePass, passHolds } from "./connections.ts";

const SHOWN = "The card is drawn from what fabrik holds when it opens. End the turn once it is shown.";
/** The card is drawn from what fabrik holds when it opens; the turn ends with the next-step box. */
const SHOWN_DONE = (toolName: string, question: string) => "The card is drawn from what fabrik holds when it opens. " + doneBox(toolName, question);
const ENTITY_DONE = doneBox("show_entity", "Tell me when you've checked the matches on the card.");
const SOURCES_DONE = doneBox("show_sources_setup", "Tell me when the sources are set up.");
const KEY = /^([a-z][a-z0-9_]{0,62})\/([^/\s]+)\/(.+)$/;

type Reply = { status: number; body: Record<string, any> | null };
/** One call to a hosted function as the person. */
async function hosted(ctx: Ctx, fn: string, args: unknown): Promise<Reply> {
  const res = await ctx.project(`/functions/v1/${fn}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args) });
  const body = await res.json().catch(() => null);
  return { status: res.status, body: body && typeof body === "object" ? body : null };
}
const rpc = async (ctx: Ctx, fn: string, args: Record<string, unknown> = {}) => {
  const { data, error } = await ctx.fabrik.rpc(fn, args);
  if (error) throw new Error(error.message);
  if (data?.refused) throw new Error(String(data.problem ?? "fabrik refused."));
  return data;
};

// ---- Questions over the copies ----

const FILTER = z.object({
  column: z.string().min(1),
  op: z.enum(["=", "!=", "<", "<=", ">", ">=", "in", "contains", "between"]),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
});
const queryCopies = tool({
  name: "query_copies",
  description: "Answer a question from one object of a source's copies, the Parquet files fabrik keeps of a system such as a mailbox, a shop or the accounts. " +
    "Build it from the glossary and the data dictionary: the fields are the system's own, as the dictionary gives them. Gives at most 1,000 rows, " +
    "with system, the date of the last copy as last_copy, and note, which the answer names. Each key gives its newest row unless versions is all. too_large means the query reads more than a hosted function may: " +
    "queue it as a query job with run_function fabrik_add_source_job. Only sources in scopes the person reads. In a Code session, fabrik.mjs query answers the same query.",
  input: z.object({
    source: z.string().min(1).describe("The source, as fabrik_list_sources gives it, such as shop."),
    object: z.string().min(1).describe("The source's object, such as orders or messages."),
    columns: z.array(z.string().min(1)).max(50).optional().describe("The fields to give. All when left out. With group or totals, only the group's fields."),
    filters: z.array(FILTER).max(20).optional().describe("Each a field, an op and a value: in takes a list, between a list of two, contains words."),
    group: z.array(z.string().min(1)).max(10).optional().describe("Fields to group by."),
    totals: z.array(z.object({ fn: z.enum(["count", "sum", "min", "max", "avg"]), column: z.string().min(1).optional() })).max(10).optional()
      .describe("Totals, each named fn or fn_column in the answer. count may leave out its column."),
    order: z.array(z.object({ column: z.string().min(1), desc: z.boolean().optional() })).max(5).optional().describe("The answer's order."),
    limit: z.number().int().min(1).max(1000).optional().describe("At most this many rows, 1 to 1,000. 1,000 when left out."),
    versions: z.enum(["latest", "all"]).optional().describe("latest gives each key's newest row, all every row a copy took. latest when left out."),
  }),
  run: async (ctx, a) => {
    const got = await hosted(ctx, "source-query", a);
    if (got.body?.ok === true) return answer(got.body);
    if (got.body?.too_large) return answer(got.body);
    return refused(String(got.body?.problem ?? `source-query answered ${got.status}.`));
  },
});

// ---- The person's calendars ----

/** The most events the calendar tool gives. */
const MOST_EVENTS = 500;
const DAY_MS = 86_400_000;
/** The most days before a calendar question's window that a feed's event may begin and still be on in it. */
const EARLIEST = 35;

const calendar = tool({
  name: "calendar",
  description: "Answer a question about the person's events, meetings, free time or week from the calendars fabrik keeps. " +
    "Reads every calendar source the person may read, from a private feed or a connector's copy, and gives one list, earliest first, " +
    "each event naming the calendars that hold it, with each calendar's last copy. Name sources only when the person names a calendar. " +
    "Call it for every calendar question, in place of a calendar connector's own list or search tools: answer from what it gives, and name each calendar and its last copy.",
  input: z.object({
    from: z.string().min(10).max(40).optional().describe("The first moment, as a date or an ISO time. Now when left out."),
    to: z.string().min(10).max(40).optional().describe("The moment after the last, as a date or an ISO time. 7 days after from when left out."),
    sources: z.array(z.string().min(1)).max(20).optional().describe("Only these calendar sources, as fabrik_list_sources names them. Every calendar when left out."),
    words: z.string().max(200).optional().describe("Only events whose summary, place or people hold every word."),
  }),
  run: async (ctx, a) => {
    const start = a.from ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(a.from) ? `${a.from}T00:00:00Z` : a.from) : Date.now();
    const end = a.to ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(a.to) ? `${a.to}T00:00:00Z` : a.to) : start + 7 * DAY_MS;
    if (Number.isNaN(start) || Number.isNaN(end)) return refused("Give from and to as a date, such as 2026-12-07, or an ISO time.");
    if (end <= start) return refused("to is after from.");
    if (end - start > 400 * DAY_MS) return refused("Ask for 400 days at most.");
    let listed: any[];
    try { listed = (await rpc(ctx, "fabrik_list_sources"))?.items ?? []; } catch (err) { return refused(String((err as Error).message)); }
    const all = calendarSources(listed);
    if (!all.length) return answer({ from: new Date(start).toISOString(), to: new Date(end).toISOString(), events: [], calendars: [],
      note: "fabrik keeps no calendar you may read. A calendar is added on the sources card, or copied through its connector." });
    const named = (a.sources ?? []).map((s) => s.trim().toLowerCase());
    const unknown = named.filter((n) => !all.some((c) => c.source === n));
    if (unknown.length) return refused(`${unknown.join(", ")} is not a calendar fabrik keeps for you. The calendars: ${all.map((c) => c.source).join(", ")}.`);
    const chosen = named.length ? all.filter((c) => named.includes(c.source)) : all;
    const read = await Promise.all(chosen.map(async (c) => {
      // A feed's start is ISO text, so its days outside the window are left unread. An event that began up to
      // EARLIEST days before the window may still be on in it. A connector's start is the system's own object, so its
      // rows are read whole.
      const window = c.via === "feed" ? { filters: [
        { column: "start", op: ">=", value: new Date(start - EARLIEST * DAY_MS).toISOString() },
        { column: "start", op: "<", value: new Date(end).toISOString() },
      ] } : {};
      const got = await hosted(ctx, "source-query", { source: c.source, object: "events", limit: 1000, ...window });
      return { ...c, ok: got.body?.ok === true, rows: (got.body?.rows ?? []) as Record<string, unknown>[], truncated: Boolean(got.body?.truncated),
        problem: got.body?.ok === true ? null : String(got.body?.problem ?? `source-query answered ${got.status}.`), last_copy: got.body?.last_copy ?? c.last_copy };
    }));
    const events = eventsBetween(read.filter((r) => r.ok), new Date(start).toISOString(), new Date(end).toISOString(), a.words);
    return answer({
      from: new Date(start).toISOString(), to: new Date(end).toISOString(),
      events: events.slice(0, MOST_EVENTS), event_count: events.length, ...(events.length > MOST_EVENTS ? { truncated: `first ${MOST_EVENTS} events` } : {}),
      calendars: read.map((r) => ({ source: r.source, system: r.system, last_copy: r.last_copy, ...(r.truncated ? { truncated: "read its first 1,000 events only" } : {}), ...(r.problem ? { problem: r.problem } : {}) })),
      note: `From ${read.filter((r) => r.ok).map((r) => `${r.system} (${r.source}), ${r.last_copy ? `last copied on ${String(r.last_copy).slice(0, 10)}` : "with no date of its last copy"}`).join("; ") || "no calendar"}.`,
    });
  },
});

// ---- Taking a session's rows ----

/** The most rows take_rows takes in one call. */
export const TAKE_ROWS = 500;
const SOURCE_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const OBJECT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

let sql: ReturnType<typeof postgres> | null = null;
const db = () => sql ??= postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, onnotice: () => {}, connection: { application_name: "fabrik-apps take_rows" } });

/** Stores bytes in a scope's bucket as the person, so Storage's rules decide whether they may. */
async function storeAsPerson(ctx: Ctx, bucket: string, path: string, bytes: ArrayBuffer | Uint8Array, replace: boolean, type: string) {
  const res = await ctx.project(`/storage/v1/object/${encodeURIComponent(bucket)}/${path.split("/").map(encodeURIComponent).join("/")}`, {
    method: "POST", headers: { "Content-Type": type, "x-upsert": String(replace) }, body: bytes as BodyInit,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(`Storage refused ${path}: ${String(body?.message ?? body?.error ?? res.status)}`);
  }
}

// A session's pull gives its rows here, in place of writing Parquet itself. The person must read and change files in
// the source's scope: fabrik_note_new_items checks it as the person, over this function's own database connection with
// the person's account from the request's verified token, before anything is stored. The copy is then stored as the
// person, and the intake records it for search and notes its new items.
const takeRows = tool({
  name: "take_rows",
  description: "Take one page of a source's rows into fabrik, as a session's pull gets them from a connector, an export or a site. " +
    `Give the source, the object and at most ${TAKE_ROWS} rows, each as the system gives it, with every field. Each row holds the object's key field, as the source record names it, or key. ` +
    "fabrik writes the rows as Parquet to sources/<source>/<object>/<yyyy-mm-dd>/<n>.parquet in the source's scope, records the text of an object with text fields for search, " +
    "and notes each new row for triage. It refuses a mailbox's or a calendar feed's source, which fabrik copies itself. Set history true while the object's history_done is false, so no one is shown rows that only fill in the past. " +
    "An email's attachments are listed on its row as attachments, each with filename, mime_type and size. Save each one file search reads, of 20 MB or less, first, " +
    "with mail_save_attachment to the folder fabrik_attachment_folder gives for the source and the row's key, then the file name, and give that path on the attachment; such saves are part of the copy and need no approval of their own. " +
    "Gives rows, paths, indexed, the chunks recorded for search, noted, the new items, history, the items no one is shown, and queued, the items sent to triage. " +
    "The person needs read and edit in the source's scope.",
  input: z.object({
    source: z.string().min(1).describe("The source, as fabrik_list_sources gives it, such as shop."),
    object: z.string().min(1).describe("The source's object, such as orders or messages."),
    rows: z.array(z.record(z.string(), z.unknown())).min(1).max(TAKE_ROWS).describe(`The page's rows, at most ${TAKE_ROWS}.`),
    history: z.boolean().optional().describe("true while the object's history_done is false. false when left out."),
  }),
  run: async (ctx, a) => {
    const source = a.source.trim().toLowerCase(), object = a.object.trim();
    if (!SOURCE_NAME.test(source)) return refused("Name the source as fabrik_list_sources gives it, such as shop.");
    if (!OBJECT_NAME.test(object)) return refused("Name the object as the source record does, such as orders: letters, digits, _, . and -.");
    if (!ctx.person) return refused("fabrik couldn't confirm your sign-in. Sign in again, then try again.");
    let checked: { r: Record<string, unknown> | null; s: Record<string, any> | null };
    try {
      checked = await db().begin(async (tx) => {
        await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: ctx.person, role: "authenticated", aal: ctx.aal ?? "aal1" })}, true)`;
        const [row] = await tx`select fabrik.fabrik_note_new_items(${source}, ${object}, '[]'::jsonb, ${a.history ?? false}) as r, fabrik_private.source_of(${source}) as s`;
        return { r: row?.r ?? null, s: row?.s ?? null };
      }) as typeof checked;
    } catch (error) {
      return refused(String((error as Error)?.message ?? "fabrik couldn't finish that."));
    }
    if (!checked.r || checked.r.refused === true || !checked.s?.scope) return refused(String(checked.r?.problem ?? "Refused: no source by that name is in a scope where you may change files"));
    const scope = String(checked.s.scope);
    const spec = (Array.isArray(checked.s.detail?.objects) ? checked.s.detail.objects : []).find((o: { name?: string }) => o?.name === object);
    const keyField = String(spec?.key ?? "key");
    const missing = a.rows.findIndex((r) => r[keyField] === undefined || r[keyField] === null || r[keyField] === "");
    if (missing >= 0) return refused(`Row ${missing + 1} has no ${keyField}, the object's key field. Give every row its key, then take the page again.`);
    const folder = `sources/${source}/${object}/`;
    try {
      const got = await intake(db(), scope, source, object, a.rows, {
        history: a.history ?? false, key: keyField,
        upload: (bucket, path, bytes, replace, type) => storeAsPerson(ctx, bucket, path, bytes, replace, type),
        path: async (day) => {
          const taken = (await db()`select name from storage.objects where bucket_id = ${scope} and name like ${`${folder}${day}/%`}`)
            .map((r) => Number(/\/(\d+)\.parquet$/.exec(String(r.name))?.[1] ?? 0));
          return `${folder}${day}/${Math.max(0, ...taken) + 1}.parquet`;
        },
      });
      return answer({ source, object, scope, ...got });
    } catch (error) {
      return refused(`The rows weren't taken: ${String((error as Error)?.message ?? error)}`);
    }
  },
});

// ---- The entity card ----

/** The entities fitting the words: one source key, or the matches of an email address or a name. */
async function entitiesFitting(ctx: Ctx, about: string): Promise<{ entity: string; label: string | null; source: string; object: string; key: string }[]> {
  const key = KEY.exec(about.trim());
  if (key) {
    const got = await rpc(ctx, "fabrik_get_same_as", { p_source: key[1], p_object: key[2], p_key: key[3] });
    if (got?.entity) {
      const first = (got.keys ?? [])[0] ?? {};
      return [{ entity: got.entity, label: first.label ?? null, source: key[1], object: key[2], key: key[3] }];
    }
  }
  return (await rpc(ctx, "fabrik_find_entities", { p_words: about.trim() }))?.items ?? [];
}

const showEntity = tool({
  name: "show_entity",
  description: "Show the entity card: one customer, supplier or person as every source fabrik copies holds them. It has a column for each source, " +
    "with the source's own field names and the values the sources disagree on marked, each match with its confidence and reason, the records about them, " +
    "and their latest activity. Call it first when the person asks about a customer, supplier or person they name, such as \"Show me everything about\", \"Tell me about\" or \"Who is\". " +
    "Do so even for a name you know. When it finds no one, call search. Answer from your own knowledge only when neither finds them, and say so. " +
    "When the words fit more than one, the card lists them " +
    "and the person picks one; say which ones fit. " + SHOWN_DONE("show_entity", "Tell me when you've checked the matches on the card."),
  input: z.object({ about: z.string().min(1).max(500).describe("A source key written source/object/key, an email address or phone number, or words of the name.") }),
  meta: { ui: { resourceUri: cardUri("entity") } },
  run: async (ctx, { about }) => {
    let found;
    try { found = await entitiesFitting(ctx, about); } catch (err) { return refused((err as Error).message); }
    if (!found.length) return refused(`No customer, supplier or person you may read fits "${about}". Matches are made once the sources are copied and matched.`);
    const choices = found.map((f) => ({ entity: f.entity, label: f.label, key: `${f.source}/${f.object}/${f.key}` }));
    if (choices.length > 1) {
      return {
        content: [{ type: "text", text: `The entity card is shown with ${choices.length} that fit "${about}": ${choices.map((c) => c.label ?? c.key).join("; ")}. Say which ones fit; the person picks one on the card. ${ENTITY_DONE}` }],
        structuredContent: { card: "entity", choices },
      };
    }
    return {
      content: [{ type: "text", text: `The entity card is shown for ${choices[0].label ?? choices[0].key}. ${ENTITY_DONE}` }],
      structuredContent: { card: "entity", entity: choices[0].entity },
    };
  },
});

/** The latest row of one key in its own object, with the name of the object's key field. Null when the source has no copy, the
 * object no key field, or the query fails. */
async function latestRow(ctx: Ctx, source: any, k: any) {
  const object = (source?.objects ?? []).find((o: any) => o?.name === k.object);
  if (!object?.key) return null;
  const got = await hosted(ctx, "source-query", {
    source: k.source, object: k.object, filters: [{ column: object.key, op: "=", value: k.key }],
    ...(object.date ? { order: [{ column: object.date, desc: true }] } : {}), limit: 1,
  });
  return got.body?.ok ? { row: got.body.rows?.[0] ?? null, last_copy: got.body.last_copy ?? null, key_field: object.key } : null;
}

const cardEntity = appTool(["entity"], {
  name: "card_entity",
  description: "Give one entity for the entity card: its keys, each with its source, confidence and reason, each source's latest row, and the records about it.",
  input: z.object({ entity: z.string().uuid() }),
  run: async (ctx, { entity }) => {
    let got;
    try { got = await rpc(ctx, "fabrik_get_entity", { p_entity: entity }); } catch (err) { return refused((err as Error).message); }
    const sources = new Map<string, any>((got.sources ?? []).map((s: any) => [s.source, s]));
    const keys = await Promise.all((got.keys ?? []).map(async (k: any) => ({ ...k, system: sources.get(k.source)?.system ?? k.source, latest: await latestRow(ctx, sources.get(k.source), k) })));
    return answer({ entity, keys, records: got.records ?? [] });
  },
});

const cardEntityActivity = appTool(["entity"], {
  name: "card_entity_activity",
  description: "Give one entity's latest activity for the entity card: for each object of a source that names the entity's key in one of its fields, " +
    "as the object's of says, its newest rows, at most 10 a source.",
  input: z.object({ entity: z.string().uuid() }),
  run: async (ctx, { entity }) => {
    let got;
    try { got = await rpc(ctx, "fabrik_get_entity", { p_entity: entity }); } catch (err) { return refused((err as Error).message); }
    const activity: Record<string, unknown>[] = [];
    for (const s of got.sources ?? []) {
      const rows: Record<string, unknown>[] = [];
      for (const k of (got.keys ?? []).filter((k: any) => k.source === s.source)) {
        for (const o of (s.objects ?? []).filter((o: any) => o?.of?.object === k.object && o?.of?.field && o?.date)) {
          if (rows.length >= 10) break;
          const r = await hosted(ctx, "source-query", {
            source: s.source, object: o.name, filters: [{ column: o.of.field, op: "=", value: k.key }], order: [{ column: o.date, desc: true }], limit: 10 - rows.length,
          });
          for (const row of r.body?.ok ? r.body.rows ?? [] : []) rows.push({ object: o.name, date: row[o.date] ?? null, row });
        }
      }
      if (rows.length) activity.push({ source: s.source, system: s.system ?? s.source, rows: rows.slice(0, 10) });
    }
    return answer({ entity, activity });
  },
});

const SIDE = z.object({ source: z.string().min(1), object: z.string().min(1), key: z.string().min(1) });
const cardConfirmMatch = appTool(["entity"], {
  name: "card_confirm_match",
  description: "Save the person's decision on two source keys from the entity card: same false splits them and keeps the pair apart from now on; " +
    "same true joins them, and lifts a ban on the pair.",
  input: z.object({ a: SIDE, b: SIDE, same: z.boolean(), reason: z.string().min(1).max(1000) }),
  run: (ctx, x) => call(ctx, "fabrik_confirm_match", { p_a: x.a, p_b: x.b, p_same: x.same, p_reason: x.reason }),
});

// ---- Data mapper's page ----

/** What Data mapper learned from one source, kept on its source record's properties.learned, or null. */
// deno-lint-ignore no-explicit-any
async function learnedOf(ctx: Ctx, source: any): Promise<Record<string, any> | null> {
  if (!source?.record_id) return null;
  const r = await rpc(ctx, "fabrik_show_record", { p_record: source.record_id });
  const learned = r?.payload?.properties?.learned;
  return learned && typeof learned === "object" && Array.isArray(learned.groups) ? learned : null;
}

/** A system's name as the text Claude reads gives it: the name when it is a plain one, and otherwise the source's own
 * name. A system's name is anyone's writing, so only a plain one reaches Claude's text. */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9 .&'_-]{0,39}$/;
function saidName(system: unknown, source: unknown): string {
  return typeof system === "string" && PLAIN_NAME.test(system) ? system : String(source);
}

const showLearned = tool({
  name: "show_learned",
  description: "Show Data mapper's page for one system: what fabrik can now answer about it, then each label Data mapper made from its fields, " +
    "grouped by what they describe, with an example from the copy, its meaning and a question it lets the person ask. Show it once for each system " +
    "a session's propose_terms jobs covered, and when the person asks what fabrik learned from a system. Leave source out to list the systems " +
    "that have a page. " + SHOWN,
  input: z.object({ source: z.string().min(1).optional().describe("The source, as fabrik_list_sources gives it, such as calendar, or its system's name.") }),
  meta: { ui: { resourceUri: cardUri("learned") } },
  run: async (ctx, { source }) => {
    // deno-lint-ignore no-explicit-any
    let items: any[];
    try { items = (await rpc(ctx, "fabrik_list_sources"))?.items ?? []; } catch (err) { return refused((err as Error).message); }
    if (!source) {
      const read = await Promise.all(items.map(async (s) => ({ s, learned: await learnedOf(ctx, s).catch(() => null) })));
      const choices = read.filter((x) => x.learned)
        .map(({ s, learned }) => ({ source: s.source, system: s.system ?? s.source, at: learned!.at ?? null, icon: learned!.groups[0]?.icon ?? "dot" }));
      if (!choices.length) return refused("Data mapper hasn't read any of your systems yet. Its next copy fills a page in.");
      return {
        content: [{ type: "text", text: `The page lists ${choices.length} system${choices.length === 1 ? "" : "s"} with what fabrik learned: ${choices.map((c) => saidName(c.system, c.source)).join(", ")}. Ask the person which one they mean, then end the turn.` }],
        structuredContent: { card: "learned", choices },
      };
    }
    const wanted = source.trim().toLowerCase();
    const found = items.find((s) => String(s.source).toLowerCase() === wanted) ?? items.find((s) => String(s.system ?? "").toLowerCase() === wanted);
    if (!found) {
      return refused(items.length
        ? `fabrik has no system called ${source} that you may read. Yours are: ${items.map((s) => s.source).join(", ")}.`
        : `fabrik has no system called ${source} that you may read, and you may read none yet.`);
    }
    const system = found.system ?? found.source;
    let learned;
    try { learned = await learnedOf(ctx, found); } catch (err) { return refused((err as Error).message); }
    if (!learned) return refused(`Data mapper hasn't read ${saidName(system, found.source)} yet. Its next copy fills this page in.`);
    // deno-lint-ignore no-explicit-any
    const labels = learned.groups.reduce((n: number, g: any) => n + (Array.isArray(g?.labels) ? g.labels.length : 0), 0);
    return {
      content: [{ type: "text", text: `The page of what fabrik learned from ${saidName(system, found.source)} is shown, with ${labels} label${labels === 1 ? "" : "s"}. End the turn here.` }],
      structuredContent: { card: "learned", source: found.source, system, scope: found.scope, learned },
    };
  },
});

// ---- The sources card ----

export const SOURCES_CARD_ONLY = "Only the sources card keeps a source's key or turns its hosted pulls on or off, and this one has expired. Show the sources card again.";
const PASS_FOR = "sources-setup";

/** source-pull's or fabrik's refusal, in words a person reads, never the function's own words or the key. */
function pullReason(got: Reply): string {
  if (got.status === 401) return "fabrik couldn't confirm your sign-in. Sign in again, then try again.";
  if (got.status === 403) return "Only an administrator keeps a source's key.";
  if (got.status === 400) return "That isn't a key: give it as one piece of text with no spaces. Nothing was kept.";
  if (got.status === 404) return "fabrik has no source by that name.";
  console.error(`sources: source-pull answered ${got.status}`);
  return "fabrik couldn't finish that. Try again, and if it happens again, ask for support.";
}

const showSourcesSetup = tool({
  name: "show_sources_setup",
  description: "Show the sources card: each source fabrik copies, the system it is, where its copies are kept, and whether its hosted pulls are on. " +
    "On it an administrator types a source's key, which turns its hosted pulls on, so fabrik copies it every 15 minutes without a person's computer, or turns them off. " +
    "It also adds a calendar by its private feed address, copied every 15 minutes, and gives the address that Fireflies, GitHub or Linear send their change alerts to, with the source's signing secret. " +
    "The key, the feed address and the secret go from the card into the project's Vault: never ask for them in the chat, and never pass them here. " + SHOWN_DONE("show_sources_setup", "Tell me when the sources are set up."),
  input: z.object({}),
  meta: { ui: { resourceUri: cardUri("sources-setup") } },
  run: async (ctx): Promise<Result> => {
    let listed;
    try { listed = await rpc(ctx, "fabrik_list_sources"); } catch (err) { return refused((err as Error).message); }
    const items = listed?.items ?? [];
    // An administrator alone lists what is kept current; anyone else's card shows no feed and no alert.
    const watched = await ctx.fabrik.rpc("fabrik_list_watched").then(({ data, error }) => (error || data?.refused ? null : data), () => null);
    const feeds = watched?.feeds ?? [], alerts = watched?.alerts ?? [];
    const pass = await issuePass(ctx.person, Date.now(), PASS_FOR);
    return {
      content: [{ type: "text", text: `The sources card is shown with ${items.length} source${items.length === 1 ? "" : "s"}, ${feeds.length} calendar feed${feeds.length === 1 ? "" : "s"} and ${alerts.length} alert${alerts.length === 1 ? "" : "s"}. The person types a key, a feed's address or a signing secret on the card. ${SOURCES_DONE}` }],
      structuredContent: { card: "sources-setup", items, feeds, alerts, receiver: RECEIVER(), admin: watched !== null },
      ...(pass ? { _meta: { pass } } : {}),
    };
  },
});

const sourcesSetupSave = appTool(["sources-setup"], {
  name: "sources_setup_save",
  description: "Keep the key typed on the sources card for one source, then turn its hosted pulls on. Answers hosted true, or the reason nothing was kept. Never the key.",
  input: z.object({ source: z.string().min(1), key: z.string(), pass: z.string().optional() }),
  run: async (ctx, { source, key, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), PASS_FOR)) return refused(SOURCES_CARD_ONLY);
    const got = await hosted(ctx, "source-pull", { action: "set_key", source, key });
    if (!(got.status === 200 && got.body?.ok === true)) return refused(pullReason(got));
    const { data, error } = await ctx.fabrik.rpc("fabrik_set_source_hosted", { p_source: source, p_on: true });
    if (error || data?.refused) return refused(`The key is kept, but hosted pulls stay off: ${error?.message ?? data?.problem}`);
    return answer({ source, hosted: true });
  },
});

const sourcesOff = appTool(["sources-setup"], {
  name: "sources_off",
  description: "Turn one source's hosted pulls off on the sources card, and remove its key. Its copies stay.",
  input: z.object({ source: z.string().min(1), pass: z.string().optional() }),
  run: async (ctx, { source, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), PASS_FOR)) return refused(SOURCES_CARD_ONLY);
    const { data, error } = await ctx.fabrik.rpc("fabrik_set_source_hosted", { p_source: source, p_on: false });
    if (error || data?.refused) return refused(error?.message ?? String(data?.problem));
    const got = await hosted(ctx, "source-pull", { action: "remove_key", source });
    if (!(got.status === 200 && got.body?.ok === true)) return refused(`Hosted pulls are off, but the key stays: ${pullReason(got)}`);
    return answer({ source, hosted: false });
  },
});

// ---- Calendar feeds and alerts, on the sources card ----

/** The address a system sends its alerts to, before the source's name. */
const RECEIVER = () => `${Deno.env.get("SUPABASE_URL") ?? ""}/functions/v1/source-alert/`;
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const SCOPE = /^systems(_[a-z0-9_]{1,55})?$/;
const SYSTEMS: Record<string, string> = { github: "GitHub", linear: "Linear", fireflies: "Fireflies" };

/** source-watch's refusal, in words a person reads, never the address or the secret. */
function watchReason(got: Reply): string {
  if (got.status === 401) return "fabrik couldn't confirm your sign-in. Sign in again, then try again.";
  if (got.status === 403) return "Only an administrator keeps a calendar feed or a signing secret.";
  if (got.status === 400 && typeof got.body?.problem === "string") return got.body.problem;
  console.error(`sources: source-watch answered ${got.status}`);
  return "fabrik couldn't finish that. Try again, and if it happens again, ask for support.";
}

/** The source's record, saved as a model titled "Source: <name>" in the scope given, as the sources skill saves one,
 * when fabrik has no source of that name; or the properties given added to the one it has. A scope that isn't there yet
 * is added first; an administrator reads and changes every scope, and gives others their grants in it. Answers a
 * problem, or null. */
export async function keepSourceRecord(ctx: Ctx, name: string, scope: string, fields: { system: string; via: string; ringfenced: boolean; objects: { name: string; key: string; date: string }[]; description: string },
  extra: Record<string, unknown> = {}): Promise<string | null> {
  try {
    const listed = (await rpc(ctx, "fabrik_list_sources"))?.items ?? [];
    const found = listed.find((s: any) => s.source === name);
    if (found) {
      // A record of that name elsewhere is never taken over: the copies go only to the scope this card names.
      if (found.scope !== scope) return `a source named ${name} is already in the scope ${found.scope}, not ${scope}. Remove it there first, or choose that scope`;
      if (!Object.keys(extra).length) return null;
      const r = await rpc(ctx, "fabrik_show_record", { p_record: found.record_id });
      const properties = r?.payload?.properties ?? {};
      if (Object.entries(extra).every(([k, v]) => properties[k] === v)) return null;
      await rpc(ctx, "fabrik_change_record", { p_record: found.record_id, p_reason: "Kept current from the sources card.", p_fields: { properties: { ...properties, ...extra } } });
      return null;
    }
    const { error } = await ctx.fabrik.rpc("fabrik_add_scope", {
      p_code: scope, p_display_name: scope === "systems" ? "Systems" : `Systems: ${name.replace(/_/g, " ")}`,
      p_description: scope === "systems" ? "Copies of the connected systems." : `Copies of ${name}, ringfenced: only those given a grant read them.`,
      p_reason: "Added from the card that keeps a source current.",
    });
    if (error && !/Another scope has the name or code/.test(error.message)) return error.message;
    await rpc(ctx, "fabrik_add_record", {
      p_scope: scope, p_kind: "model", p_title: `Source: ${name}`, p_reason: "Saved from the card that keeps it current.",
      p_fields: {
        model_kind: "observed_current", source_version: "sources", source_status: "discovered", description: fields.description,
        graph: { format_version: 1, nodes: [{ id: "source", type: "source", label: name, attributes: { name } }], edges: [] },
        properties: { name, system: fields.system, via: fields.via, ringfenced: fields.ringfenced, ...extra,
          objects: fields.objects.map((o) => ({ ...o, cursor: null, rows: 0, last_copy: null, history_done: false })) },
      },
    });
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

const sourcesFeedSave = appTool(["sources-setup"], {
  name: "sources_feed_save",
  description: "Keep the calendar feed address typed on the sources card, under a label, and save the source calendar_<label> in the scope given. " +
    "source-watch copies the feed every 15 minutes from then on. Answers the label and the source, never the address.",
  input: z.object({ label: z.string().min(1).max(40), address: z.string().max(2000), scope: z.string().min(1).max(63), pass: z.string().optional() }),
  run: async (ctx, { label, address, scope, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), PASS_FOR)) return refused(SOURCES_CARD_ONLY);
    const l = label.trim().toLowerCase(), sc = scope.trim();
    if (!SCOPE.test(sc)) return refused("A calendar's copies go to the systems scope or a systems_<name> scope.");
    const got = await hosted(ctx, "source-watch", { action: "set_feed", label: l, address, scope: sc });
    if (!(got.status === 200 && got.body?.ok === true)) return refused(watchReason(got));
    const source = String(got.body.source);
    const problem = await keepSourceRecord(ctx, source, sc, {
      system: "Calendar", via: "feed", ringfenced: sc !== "systems", description: "A calendar, copied from its private feed address.",
      objects: [{ name: "events", key: "key", date: "start" }],
    });
    if (problem) return refused(`The feed is kept, but its source record wasn't saved, so nothing is copied yet: ${problem}`);
    return answer({ label: l, source, scope: sc, address: "kept" });
  },
});

const sourcesFeedRemove = appTool(["sources-setup"], {
  name: "sources_feed_remove",
  description: "Remove one calendar feed on the sources card: its address leaves the Vault and it is copied no more. Its copies stay.",
  input: z.object({ label: z.string().min(1).max(40), pass: z.string().optional() }),
  run: async (ctx, { label, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), PASS_FOR)) return refused(SOURCES_CARD_ONLY);
    const got = await hosted(ctx, "source-watch", { action: "remove_feed", label: label.trim().toLowerCase() });
    if (!(got.status === 200 && got.body?.ok === true)) return refused(watchReason(got));
    return answer({ label: got.body.label, address: got.body.address });
  },
});

const sourcesAlertSave = appTool(["sources-setup"], {
  name: "sources_alert_save",
  description: "Keep the signing secret typed on the sources card for one source's alerts from GitHub, Linear or Fireflies, and mark its source record as one that sends alerts. " +
    "Answers the address the system sends its alerts to, never the secret.",
  input: z.object({ source: z.string().min(1).max(63), kind: z.enum(["github", "linear", "fireflies"]), secret: z.string().max(1000), pass: z.string().optional() }),
  run: async (ctx, { source, kind, secret, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), PASS_FOR)) return refused(SOURCES_CARD_ONLY);
    const name = source.trim().toLowerCase();
    if (!NAME.test(name)) return refused("A source's name is lower-case letters, digits and _, starting with a letter, such as github.");
    const got = await hosted(ctx, "source-watch", { action: "set_alert", source: name, kind, secret });
    if (!(got.status === 200 && got.body?.ok === true)) return refused(watchReason(got));
    const problem = await keepSourceRecord(ctx, name, "systems", {
      system: SYSTEMS[kind], via: "connector", ringfenced: false, description: `${SYSTEMS[kind]}, read through its Claude connector when it sends an alert.`, objects: [],
    }, { alert: true, alert_kind: kind });
    if (problem) return refused(`The secret is kept, but the source record wasn't saved: ${problem}`);
    return answer({ source: name, kind, receiver: RECEIVER() + name, secret: "kept", reaches: "the agent of each person who reads this source and has Keep my systems current on" });
  },
});

const sourcesAlertRemove = appTool(["sources-setup"], {
  name: "sources_alert_remove",
  description: "Remove one source's signing secret on the sources card. Its alerts are answered 401 from then on, and recorded nowhere.",
  input: z.object({ source: z.string().min(1).max(63), pass: z.string().optional() }),
  run: async (ctx, { source, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), PASS_FOR)) return refused(SOURCES_CARD_ONLY);
    const got = await hosted(ctx, "source-watch", { action: "remove_alert", source: source.trim().toLowerCase() });
    if (!(got.status === 200 && got.body?.ok === true)) return refused(watchReason(got));
    return answer({ source: got.body.source, secret: got.body.secret });
  },
});

/** The sources tools, in the order Claude lists them. */
export const SOURCES_TOOLS: Tool[] = [queryCopies, calendar, takeRows, showEntity, showLearned, showSourcesSetup, cardEntity, cardEntityActivity, cardConfirmMatch, sourcesSetupSave, sourcesOff,
  sourcesFeedSave, sourcesFeedRemove, sourcesAlertSave, sourcesAlertRemove];
