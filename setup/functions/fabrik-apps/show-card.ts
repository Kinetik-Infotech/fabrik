// The question, list and new-items card. show_card checks the data the agent gives and passes it to the card in its
// result's _meta.card_data, which Claude keeps from the model, so the card draws at once with no read of its own. One
// page, cards/question.html, draws all three kinds. The card keeps fabrik's own look and makes no call to fabrik. A new
// item's buttons put their request in the person's message box, and the agent does it from there as for any request.
import { z } from "npm:zod@4.3.6";
import { CARDS } from "./card.ts";
import { cardUri } from "./cards.ts";
import { refused, type Tool, tool } from "./tool.ts";

const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** The names a row's icon may take: the icons in the cards' kit. */
export const ICON_NAMES: string[] = Object.keys(JSON.parse(/\nvar ICONS = (\{\n[\s\S]*?\n\});\n/.exec(CARDS.kit)?.[1] ?? "{}"));

/** The classes a new item on the new-items card may take. Noise is counted, not listed. */
export const NEW_CLASSES = ["suspect", "action", "promise", "know"];
/** Why an attachment shows no saved file: file search doesn't read its type, it is over 20 MB, it is saved and its text
 * is still being read, or its email is suspect, so it was never fetched. */
export const SKIPPED = ["type", "size", "reading", "suspect", "failed", "link"];

// ---- A suspect item shows its sender's address, and no web address ----

// A web address: one with its scheme or www., or a bare domain under a suffix web addresses use, with any path. A file
// name such as Draft.docx, and the domain of an email address, are not taken for one.
const SUFFIXES = "com|net|org|info|biz|io|co|uk|us|eu|de|fr|nl|es|it|ru|cn|in|au|ca|jp|br|xyz|top|online|site|shop|store|app|dev|me|ly|link|click|live|support|help|login|secure|account|services|cloud|tech|ai|gg|tk|ml|ga|cf|gq|pw|cc|su|ws";
const WEB = new RegExp(String.raw`\b(?:https?|hxxps?|ftp)://\S+|\bwww\.\S+|(?<![@\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:${SUFFIXES})\b(?:[/?#:]\S*)?`, "gi");

/** A text with each web address in it written as "a web address". */
function noWebAddresses(text: unknown): unknown {
  return typeof text === "string" ? text.replace(WEB, "a web address") : text ?? null;
}

/** The address in a sender such as "Ann Lee <ann@example.com>", without the name the sender gave, or the text with its
 * web addresses taken out when it holds no address. */
function bareAddress(sender: unknown): unknown {
  const text = String(sender ?? "");
  const found = /<\s*([^<>\s@]+@[^<>\s@]+)\s*>/.exec(text) ?? /([^\s<>"',;:()]+@[^\s<>"',;:()]+)/.exec(text);
  return found ? found[1] : noWebAddresses(text);
}

// deno-lint-ignore no-explicit-any
type Loose = Record<string, any>;
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];

/** A new item as the card shows it: a suspect one by its sender's address, with no web address in its summary, why,
 * reasons, the names of the files it updates or its attachments' names and paths. Any other item as it is. */
function shownItem(item: Loose): Loose {
  if (!item || item.class !== "suspect") return item;
  return {
    ...item,
    actions: suspectActions(item),
    from_or_title: bareAddress(item.from_or_title),
    summary: noWebAddresses(item.summary),
    why: noWebAddresses(item.why),
    reasons: list(item.reasons).map(noWebAddresses).filter((r) => typeof r === "string" && r.trim()),
    related: list(item.related).map((r) => r && typeof r === "object" ? { ...r as Loose, name: noWebAddresses((r as Loose).name) } : r),
    attachments: list(item.attachments).map((a) => !a || typeof a !== "object" ? a : {
      ...a as Loose, filename: noWebAddresses((a as Loose).filename), ...(typeof (a as Loose).path === "string" ? { path: noWebAddresses((a as Loose).path) } : {}),
    }),
  };
}

/** The most buttons a new item takes, and the longest label and request. */
export const ACTIONS_MOST = 3, LABEL_MOST = 24, ASK_MOST = 200;

const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The card's own button on a suspect item: delete the email, named by its sender's address and date. The sender and
 *  date come from the phishing email, so the request takes them only when they are a plain address and an ISO date, and
 *  names the email by its item id otherwise. With neither, the item gets no button. */
function suspectActions(item: Loose): Loose[] {
  const from = bareAddress(item.from_or_title), date = String(item.date ?? "");
  if (typeof from === "string" && EMAIL.test(from) && ISO_DATE.test(date)) {
    return [{ label: "Delete email", text: `Move the email from ${from} of ${date} to Trash.` }];
  }
  if (UUID.test(String(item.item_id ?? ""))) return [{ label: "Delete email", text: `Move the email of fabrik item ${item.item_id} to Trash.` }];
  return [];
}

/** Each field a new item's actions lack, at its path. */
function actionsMissing(item: Loose, at: string): string[] {
  if (item.actions === undefined) return [];
  if (item.class === "suspect") return [`no ${at}.actions, which an item that looks like phishing holds none of`];
  if (!Array.isArray(item.actions) || item.actions.length > ACTIONS_MOST) return [`${at}.actions, a list of up to ${ACTIONS_MOST}, or no actions`];
  const missing: string[] = [];
  item.actions.forEach((a: unknown, k: number) => {
    const on = `${at}.actions[${k}]`, act: Loose = a && typeof a === "object" ? a : {};
    if (!filled(act.label) || act.label.length > LABEL_MOST || /[\r\n]/.test(act.label)) missing.push(`${on}.label, one line of ${LABEL_MOST} characters at most`);
    if (!filled(act.text) || act.text.length > ASK_MOST || /[\r\n]/.test(act.text)) missing.push(`${on}.text, the request, one line of ${ASK_MOST} characters at most`);
    else if (act.text.search(WEB) >= 0) missing.push(`${on}.text with no web address`);
  });
  return missing;
}

// ---- The checks ----

/** Each field a new-items card's data lacks, past person, drawn_at and title. */
function newItemsMissing(d: Loose): string[] {
  const missing: string[] = [];
  if (d.question !== undefined) missing.push("no question, which a new-items card holds none of");
  if (d.lead !== undefined && !filled(d.lead)) missing.push("lead, one sentence, or no lead");
  if (!Number.isInteger(d.noise) || d.noise < 0) missing.push("noise, the count of noise items, 0 or more");
  if (!Array.isArray(d.items) || !d.items.length || d.items.length > 20) return [...missing, "items, a list of 1 to 20 items"];
  d.items.forEach((it: unknown, i: number) => {
    const at = `items[${i}]`, item: Loose = it && typeof it === "object" ? it : {};
    for (const k of ["item_id", "source", "from_or_title", "date", "summary"]) if (!filled(item[k])) missing.push(`${at}.${k}`);
    if (!NEW_CLASSES.includes(item.class)) missing.push(`${at}.class, one of ${NEW_CLASSES.join(", ")}`);
    if (item.why !== null && !filled(item.why)) missing.push(`${at}.why, one line, or null`);
    if (item.scope !== undefined && item.scope !== null && !filled(item.scope)) missing.push(`${at}.scope, the scope's code, or no scope`);
    if (item.due !== undefined && item.due !== null && !filled(item.due)) missing.push(`${at}.due, a date, or no due`);
    if (item.reasons !== undefined && (!Array.isArray(item.reasons) || item.reasons.some((r: unknown) => !filled(r)))) missing.push(`${at}.reasons, a list of lines, or no reasons`);
    if (item.class === "suspect" && !filled(item.why) && !(Array.isArray(item.reasons) && item.reasons.length)) missing.push(`${at}.why or reasons, why it looks like phishing`);
    missing.push(...actionsMissing(item, at));
    if (!Array.isArray(item.related) || item.related.some((r: Loose) => !filled(r?.name))) missing.push(`${at}.related, a list of { name }, empty where there is none`);
    if (!Array.isArray(item.attachments)) { missing.push(`${at}.attachments, a list, empty where there is none`); return; }
    item.attachments.forEach((a: unknown, j: number) => {
      const on = `${at}.attachments[${j}]`, file: Loose = a && typeof a === "object" ? a : {};
      if (!filled(file.filename)) missing.push(`${on}.filename`);
      if (file.skipped !== "link" && (!Number.isFinite(file.size) || file.size < 0)) missing.push(`${on}.size, in bytes`);
      if (filled(file.path) === (file.skipped !== undefined)) missing.push(`${on}.path where it was saved, or skipped where it wasn't`);
      else if (file.skipped !== undefined && !SKIPPED.includes(file.skipped)) missing.push(`${on}.skipped, one of ${SKIPPED.join(", ")}`);
    });
  });
  return missing;
}

/** Each field a card's data lacks, by its path. */
export function cardMissing(d: Loose): string[] {
  const kind = d.kind;
  const missing: string[] = [];
  for (const k of ["person", "drawn_at", "title"]) if (!filled(d[k])) missing.push(k);
  if (kind === "new") return [...missing, ...newItemsMissing(d)];
  if (kind === "list" && d.question !== undefined) missing.push("no question, which a list card holds none of");
  if (kind === "question" && (typeof d.question !== "string" || !d.question.trim() || d.question.length > 100 || /[\r\n]/.test(d.question))) missing.push("question, one line of 100 characters at most");
  if (d.lead !== undefined && !filled(d.lead)) missing.push("lead, one sentence, or no lead");
  const most = kind === "list" ? 50 : 20;
  if (!Array.isArray(d.rows) || !d.rows.length || d.rows.length > most) return [...missing, `rows, a list of 1 to ${most} rows`];
  d.rows.forEach((r: unknown, i: number) => {
    const at = `rows[${i}]`, row: Loose = r && typeof r === "object" ? r : {};
    if (!filled(row.name)) missing.push(`${at}.name`);
    if (row.code !== undefined && row.code !== null && row.code !== "" && !filled(row.code)) missing.push(`${at}.code, text, or no code`);
    if (row.fields !== undefined && (!Array.isArray(row.fields) || row.fields.some((f: Loose) => !filled(f?.label) || !(f && "value" in f)))) missing.push(`${at}.fields, each with label and value`);
    if (row.new !== undefined && typeof row.new !== "boolean") missing.push(`${at}.new, true for a row being added, or no new`);
    if (row.why !== undefined && (typeof row.why !== "string" || !row.why.trim() || row.why.length > 120 || /[\r\n]/.test(row.why))) missing.push(`${at}.why, one line of 1 to 120 characters, or no why`);
    if (row.icon !== undefined && !ICON_NAMES.includes(row.icon)) missing.push(`${at}.icon, one of ${ICON_NAMES.join(", ")}, or no icon`);
  });
  return missing;
}

const showCard = tool({
  name: "show_card",
  description: "Show the question card, the list card or the new-items card, as the card rules describe. kind is question, a card that shows the rows " +
    "or records a question is about, up to 20, or list, a card that shows rows the person asked to see that are not records, such as scopes, up to 50, " +
    "with no question, or new, the new items the changes hook gives. A card has no answer buttons: the agent asks its question in the desktop app's " +
    "next-step box, with wrap_up. Every kind takes person, drawn_at and title, and lead, one sentence above the rows, where it has one. " +
    "A question or list card takes rows, each with name, and code and fields (a list of { label, value }) where it has them. A row may hold new, true " +
    "for a row being added, whose empty values show as To be given, why, one line of at most 120 characters on why the row is there, and icon, one of " +
    "calendar, people, place, note, money, item, shop, bank, message, folder, lock or dot. A question card also takes question, one line of 100 " +
    "characters at most. A list card takes none. A new-items card takes noise, the count of noise items, and items, 1 to 20, each with item_id, class " +
    "(suspect, action, promise or know), source, from_or_title, date, summary, why (text or null), related (a list of { name }) and attachments " +
    "(each with filename, size in bytes, and path where it was saved, or skipped, one of type, size, reading, suspect or failed, where it wasn't; a link to a file kept elsewhere has its title as filename, skipped link and no size), and scope, " +
    "due and reasons where it has them. An item that isn't suspect may hold actions, up to 3 buttons the agent picks from what the item is, " +
    "each { label, text }: label, one line of 24 characters at most, such as Add to calendar, Draft reply, Make a task or Save attachment, and text, " +
    "the request a press puts in the person's message box, one line of 200 characters at most with no web address, naming the item in full, such as " +
    "Add the U9 fixture on Sat 12 Dec 2026 at 10:00, Elm Lane Primary, to my calendar. A press saves and sends nothing: the agent does the " +
    "request as any other, with the person's approval. A suspect item takes no actions, and the card gives it its own Delete email. A suspect item, an email that looks like phishing, needs why or reasons. It is shown in its own group at the " +
    "top by its sender's address alone, with every web address taken out. Data that lacks a field is refused, naming each one, and nothing is drawn. " +
    "Returns question, to ask in the next-step box word for word, or null for a list or new items. " +
    "The card makes no call to fabrik and no web request, and keeps fabrik's own look.",
  input: z.object({
    kind: z.enum(["question", "list", "new"]).describe("The card's kind."),
    person: z.string().optional().describe("Who the card is read for."),
    drawn_at: z.string().optional().describe("When the data was read from fabrik."),
    title: z.string().optional(),
    lead: z.string().optional(),
    question: z.string().optional().describe("A question card's question, one line of 100 characters at most."),
    rows: z.array(z.record(z.string(), z.unknown())).optional().describe("A question or list card's rows."),
    noise: z.number().optional().describe("A new-items card's count of noise items."),
    items: z.array(z.record(z.string(), z.unknown())).optional().describe("A new-items card's items."),
  }),
  meta: { ui: { resourceUri: cardUri("question") } },
  run: (_ctx, a) => {
    const data: Loose = Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined));
    const missing = cardMissing(data);
    if (missing.length) return Promise.resolve(refused(`The ${a.kind} card lacks ${missing.join(", ")}. Nothing was drawn.`));
    if (a.kind === "new") data.items = (data.items as Loose[]).map(shownItem);
    const count = (a.kind === "new" ? data.items : data.rows).length;
    return Promise.resolve({
      content: [{ type: "text" as const, text: `The ${a.kind} card is shown, with ${count} ${a.kind === "new" ? "item" : "row"}${count === 1 ? "" : "s"}. ${a.kind === "question" ? "Ask its question in the next-step box now." : "End the turn here."}` }],
      structuredContent: { card: "question", kind: a.kind, count, question: a.kind === "question" ? a.question : null },
      _meta: { card_data: data },
    });
  },
});

export const SHOW_CARD_TOOLS: Tool[] = [showCard];
