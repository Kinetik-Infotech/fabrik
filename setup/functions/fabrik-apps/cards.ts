// fabrik's cards: the records card, the board card, the graph card, the mail setup card and the connections card, each an
// MCP App that Claude draws in the conversation. show_records, show_board, show_graph, mail.ts's show_mail_setup and
// connections.ts's show_connections_setup show them.
//
// Each card's address, ui://fabrik-apps/<card>.html, serves the shell, which asks card_page for the card's current page
// each time the card opens: its style, its body and its script, made from the signed content bundle fabrik update sends, as content.ts reads it, or else from
// card.ts, which make-card.ts writes from plugins/fabrik/cards. The shell speaks the MCP Apps protocol to Claude over
// postMessage: ui/initialize, the host's style variables and theme, and the card's height. It calls card_page with
// its card's name and its version, and draws the page card_page gives.
// The tools that show records, a board, a graph or the home card give the card's first data in their result's _meta,
// which Claude passes to the card and keeps from the model, so the card draws it with no call of its own.
// It holds each notification Claude sends before the page is drawn, such as the tool's result, and passes each to the page once it is drawn, in order. Every button on a page calls card_call,
// which runs one of the app-only tools named for that card, as the signed-in person. So a change to a page, or to what
// an app-only tool does, reaches each person at their next card, with no reconnect. card_page refuses a shell of
// another version, asking the person to reconnect. Every card keeps its project's own look, from the kit, by the brand
// fabrik_brand() gives, which brand.ts keeps for 10 minutes: fabrik's near-monochrome look and f mark, or Beagle's cream,
// navy and gold with the paw. Each "{{product}}" in a card's text reads fabrik or Beagle. The business's Brand record
// changes no card; it dresses printed pages and decks.
//
// A card's page can call any tool the person can, through the host, save_record and upload_file among them, as the
// person. So every value from fabrik is escaped on every page, and the rule in card_call that keeps a card to its own
// tools is tidiness, not a boundary. The stand-in opens the records, board and graph cards on a record whose title holds
// markup.
//
// The mail setup card's one tool, mail.ts's mail_setup_save, saves a mailbox and its password; the password goes from
// the card through card_call, never through the model. The connections card's two tools, connections.ts's
// connections_setup_save and connections_off, keep and remove the business's Anthropic API key in the same way, each only
// with the pass show_connections_setup gives the card in its result's _meta. The public agent card's two tools,
// public-agent.ts's public_agent_setup_save and public_agent_off, keep and remove the public agent's keys the same way.
// The Slack setup card's three tools, slack.ts's slack_setup_save, slack_channel_scopes_save and slack_off, keep Slack's
// keys and the scopes open to channels, and remove the keys, the same way.
// The Slack card's two, slack_disconnect and slack_connect_link, end the person's own Slack connection and give a new
// Connect link.
// The Login card's six tools, logins.ts's logins_list, login_open, login_save, login_remove and vault_call, list, open,
// save and remove shared logins: the card locks a password before vault_call carries it, and login_open and login_save
// carry one only while an administrator's card moves logins kept in Vault. Neither goes through the model. The sixth,
// login_pass, swaps the card's pass for a fresh one while the card is in use.
// The other cards' tools write nothing. They read fabrik through
// three app-only tools, which Claude keeps from the model: card_find_records (fabrik_find_records, with the scopes'
// names from fabrik_get_scopes), card_record (fabrik_show_record) and card_view, which gives a board or graph its data:
// a plan's activities from fabrik_get_progress, every page of the plan's scope at one save number, as the board and
// graph skills read them; a model record from fabrik_show_record; or, for a board with no record, the person's newest
// records.
import { type McpServer, ResourceTemplate } from "npm:@modelcontextprotocol/server@2.4.0";
import { z } from "npm:zod@4.3.6";
import { type Brand, brandNow, markHtml, productName } from "./brand.ts";
import { CARDS } from "./card.ts";
import { content } from "./content.ts";
import { allScopes, answer, call, type Ctx, refused, type Result, scopeIn, scopeOf, type Tool, tool, VERSION } from "./tool.ts";

/** The resource type Claude draws as an MCP App. */
export const CARD_TYPE = "text/html;profile=mcp-app";
/** The shell's version. card_page refuses a shell of another version. */
export const SHELL_VERSION = 2;
/** The cards, by the name each shell gives card_page. */
export const CARD_NAMES = ["records", "board", "graph", "mail-setup", "connections-setup", "public-agent-setup", "slack-setup", "slack-connect", "login", "add-person", "home", "entity", "sources-setup", "learned", "help", "question", "calendar"] as const;
export type Card = typeof CARD_NAMES[number];
/** A card's address. Given the serial of the pages served, the address names it, so Claude fetches a card's page again
 * after each update instead of drawing the copy it kept. */
export const cardUri = (card: Card, serial?: number) => serial === undefined ? `ui://fabrik-apps/${card}.html` : `ui://fabrik-apps/v${serial}/${card}.html`;
/** A tool's _meta with its card's address naming the serial of the pages served. */
// deno-lint-ignore no-explicit-any
export function versionedMeta(meta: any, serial: number): any {
  const uri = meta?.ui?.resourceUri;
  const m = typeof uri === "string" ? uri.match(/^ui:\/\/fabrik-apps\/([a-z-]+)\.html$/) : null;
  return m ? { ...meta, ui: { ...meta.ui, resourceUri: cardUri(m[1] as Card, serial) } } : meta;
}
/** How the agent ends a turn that showed a card the person acts on. The card reports each action's result with
 * ui/update-model-context, and the agent reads it with read_widget_context once the person presses Done, since a card
 * cannot start the agent's turn itself. */
export const doneBox = (toolName: string, question: string) =>
  `End the turn with the next-step box: the question "${question}" and one button, Done. Without the box, end the reply with that line. ` +
  `When the person presses Done, call read_widget_context with ${toolName} first.`;
/** The _meta of a tool only a card calls, which Claude keeps from the model. */
export const forCard = { ui: { visibility: ["app"] } };

/** Each app-only tool, with the cards whose pages may call it through card_call. */
const APP_TOOLS = new Map<string, { tool: Tool; cards: readonly Card[] }>();
/** Declares a tool only a card calls: Claude keeps it from the model, and card_call runs it for the cards named. */
// deno-lint-ignore no-explicit-any
export function appTool<S extends z.ZodObject<any>>(cards: readonly Card[], t: Omit<Tool<S>, "meta">): Tool {
  const made = tool({ ...t, meta: forCard });
  APP_TOOLS.set(t.name, { tool: made, cards });
  return made;
}

// ---- The shell ----

// The shell's client for the MCP Apps protocol. window.card is what a page uses: card.call runs an app-only tool through
// card_call, and card.on takes a notification from Claude, such as ui/notifications/tool-result. card.ask sends text to
// Claude as the person's own message, as the home card's Board and Logins do; a host that takes none refuses it.
// card.report tells the agent what an action did, with ui/update-model-context: text for the agent and structuredContent
// with the action, the ids it used and the outcome or refusal. The agent reads it with read_widget_context when the person
// presses Done. It resolves when the host answers, refuses or gives no answer within 5 seconds, and never throws.
const BRIDGE = `
var waiting = {}, lastId = 0, handlers = {}, held = [], drawn = false;
function post(m) { m.jsonrpc = "2.0"; window.parent.postMessage(m, "*"); }
function ask(method, params) {
  var id = ++lastId;
  return new Promise(function (resolve, reject) { waiting[id] = { resolve: resolve, reject: reject }; post({ id: id, method: method, params: params }); });
}
function themed(context) {
  var vars = (context && context.styles && context.styles.variables) || {};
  Object.keys(vars).forEach(function (k) { if (vars[k]) document.documentElement.style.setProperty(k, vars[k]); });
  if (context && context.theme) document.documentElement.style.colorScheme = context.theme;
}
function deliver(m) { if (handlers[m.method]) handlers[m.method](m.params || {}); }
window.addEventListener("message", function (e) {
  var m = e.data;
  if (e.source !== window.parent || !m || m.jsonrpc !== "2.0") return;
  if (!m.method) {
    var w = waiting[m.id];
    if (!w) return;
    delete waiting[m.id];
    if (m.error) w.reject(new Error(m.error.message || "Claude refused the call.")); else w.resolve(m.result);
    return;
  }
  if (m.id !== undefined) { post({ id: m.id, result: {} }); return; }
  if (m.method === "ui/notifications/host-context-changed") { themed(m.params); return; }
  if (drawn) deliver(m); else held.push(m);
});
var ready = ask("ui/initialize", {
  appInfo: { name: "fabrik-apps", version: VERSION },
  appCapabilities: {},
  protocolVersion: "2026-01-26",
}).then(function (r) { themed(r && r.hostContext); post({ method: "ui/notifications/initialized", params: {} }); });
window.card = {
  name: CARD,
  call: function (name, args) {
    return ready.then(function () { return ask("tools/call", { name: "card_call", arguments: { card: CARD, name: name, arguments: args || {} } }); });
  },
  on: function (method, handler) { handlers[method] = handler; },
  ask: function (text) {
    return ready.then(function () { return ask("ui/message", { role: "user", content: [{ type: "text", text: text }] }); })
      .then(function (r) { if (r && r.isError) throw new Error("Claude took no message from the card."); return r; });
  },
  report: function (text, outcome) {
    var told = ready.then(function () {
      return ask("ui/update-model-context", { content: [{ type: "text", text: String(text) }], structuredContent: outcome || {} });
    }).then(function () { return true; }, function () { return false; });
    return Promise.race([told, new Promise(function (resolve) { setTimeout(function () { resolve(false); }, 5000); })]);
  },
};
new ResizeObserver(function () {
  post({ method: "ui/notifications/size-changed", params: { height: Math.ceil(document.documentElement.getBoundingClientRect().height) } });
}).observe(document.documentElement);
function shellLine(text) { var p = document.getElementById("card-shell"); if (!p) { document.body.insertAdjacentHTML("afterbegin", '<p id="card-shell"></p>'); p = document.getElementById("card-shell"); } p.textContent = text; }
function draw(page) {
  document.getElementById("card-style").textContent = page.style;
  document.body.innerHTML = page.body;
  var script = document.createElement("script"), error = null;
  script.textContent = page.script + "\\n;window.cardDrawn = true;";
  function caught(e) { if (!error) error = e.error || { message: e.message }; }
  window.addEventListener("error", caught);
  try { document.body.appendChild(script); } finally { window.removeEventListener("error", caught); }
  if (!window.cardDrawn) { shellLine(error ? "The card stopped with an error: " + (error.message || String(error)) : "The card's script did not run here."); return; }
  drawn = true;
  held.splice(0).forEach(deliver);
}
// The shell carries no page: it asks card_page for the current one each time the card opens.
ready.then(function () { return ask("tools/call", { name: "card_page", arguments: { card: CARD, shell: SHELL } }); }).then(function (r) {
  var page = r && !r.isError && r.structuredContent;
  if (!page) { shellLine(((r && r.content) || []).map(function (c) { return c.text || ""; }).join(" ") || PRODUCT + " gave no card."); return; }
  draw(page);
}).catch(function (e) { shellLine(PRODUCT + " could not open the card: " + e.message); });
`;


/** The page a card's address serves: the bridge, the card's name and the product's name its lines use. It asks
 * card_page for the card's page. */
export function shell(card: Card, product = "fabrik"): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style id="card-style">
body { margin: 0; padding: 0 4px; font-family: var(--font-sans, system-ui, sans-serif); color: var(--color-text-primary, CanvasText); background: transparent; }
</style></head><body><p id="card-shell">Opening the card…</p>
<script>
"use strict";
var CARD = ${JSON.stringify(card)}, SHELL = ${SHELL_VERSION}, VERSION = ${JSON.stringify(VERSION)}, PRODUCT = ${JSON.stringify(product)};
${BRIDGE}</script></body></html>`;
}

// ---- The pages ----

/** A card's page, as card_page gives it to the shell. */
export type Page = { style: string; body: string; script: string };

/** A card file's style, its markup and its script. */
function partsOf(html: string) {
  const style = /<style>\n?([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
  const script = /<script>\n?([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  const body = html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<script>[\s\S]*?<\/script>/, "").trim();
  return { style, body, script };
}

/** A card's page in the brand's look: the kit's style and then the card's, the card's markup, and one script, which first
 * sets the brand on the root, as the kit's style reads it, then runs the kit's code and the card's, in a function of
 * its own so its names stay apart from the shell's. Each {{product}} in the markup and the code is the product's name. */
export function pageOf(card: Card, cards: Record<string, string> = CARDS, brand: Brand = "fabrik"): Page {
  const kit = partsOf(cards.kit), own = partsOf(cards[card]);
  const product = productName(brand), named = (text: string) => text.replaceAll("{{product}}", product);
  return {
    style: kit.style + own.style,
    body: named(own.body),
    script: `"use strict";\ndocument.documentElement.setAttribute("data-brand", ${JSON.stringify(brand)});\n(function () {\n${named(kit.script)}\n${named(own.script)}\n})();\n`,
  };
}
/** The pages made from each set of card pages content() gives, in each brand, so a new bundle's pages are made once. */
const PAGES = new WeakMap<Record<string, string>, Partial<Record<Brand, Record<Card, Page>>>>();
async function pagesNow(brand: Brand): Promise<Record<Card, Page>> {
  const { cards } = await content();
  let made = PAGES.get(cards);
  if (!made) PAGES.set(cards, made = {});
  return made[brand] ??= Object.fromEntries(CARD_NAMES.map((c) => [c, pageOf(c, cards, brand)])) as Record<Card, Page>;
}

/** A card's page with what every card's head starts with, in its first header: the brand's mark, the product's name, and
 * the chip the kit fills with the business's name once the tool's result gives it. */
export function brandedPage(page: Page, _card?: Card, brand: Brand = "fabrik"): Page {
  const start = `${markHtml(brand)}<span class="fk-product">${productName(brand)}</span><span class="fk-biz" id="fk-business"></span>`;
  return { ...page, body: page.body.replace('<div class="fk-head">', () => `<div class="fk-head">${start}`) };
}

const cardPage = tool({
  name: "card_page",
  description: "Give a fabrik card's current page, its style, its markup and its script, for the card's shell. Each card calls it when it opens.",
  input: z.object({ card: z.string(), shell: z.number() }),
  meta: forCard,
  run: async (ctx, { card, shell: version }) => {
    if (version !== SHELL_VERSION) {
      return refused("This card is from another version of the fabrik connector. Reconnect fabrik in Claude's Connectors, and show the card again.");
    }
    if (!(CARD_NAMES as readonly string[]).includes(card)) return refused(`fabrik has no card named ${card}.`);
    const brand = await brandNow(ctx);
    const pages = await pagesNow(brand);
    return { content: [{ type: "text", text: `The ${card} card's page.` }], structuredContent: brandedPage(pages[card as Card], card as Card, brand) };
  },
});

const cardCall = tool({
  name: "card_call",
  description: "Run one of the tools a fabrik card's page calls, as the signed-in person, with its arguments. Each card's buttons call it.",
  input: z.object({ card: z.enum(CARD_NAMES), name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }),
  meta: forCard,
  run: (ctx, { card, name, arguments: args }) => {
    const found = APP_TOOLS.get(name);
    if (!found || !found.cards.includes(card)) return Promise.resolve(refused(`${name} is not a tool the ${card} card calls.`));
    const parsed = found.tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      return Promise.resolve(refused(`${name}'s arguments are not as it takes them: ${parsed.error.issues.map((i) => `${i.path.join(".") || "arguments"} ${i.message}`).join("; ")}.`));
    }
    return found.tool.run(ctx, parsed.data);
  },
});

// ---- What the cards read ----

const KIND = z.enum(["activity", "decision", "evidence", "model"]);

const cardFindRecords = appTool(["records"], {
  name: "card_find_records",
  description: "Find fabrik records for the records card, 25 a page, newest save first, by kind, scope and words of the title, with each scope's name.",
  input: z.object({
    kind: KIND.optional(),
    scope: z.string().min(1).optional(),
    title: z.string().optional(),
    cutoff: z.number().int().min(0).optional(),
    cursor: z.number().int().min(1).optional(),
  }),
  run: async (ctx, a) => {
    // One read of the scopes both names the scope filtered on and gives each record its scope's name.
    const all = await allScopes(ctx);
    if (typeof all === "string") return refused(all);
    const known = all.map((s) => ({ scope_id: s.scope_id, name: s.display_name }));
    let scopeId: string | null = null;
    if (a.scope) {
      const found = scopeIn(all, a.scope);
      if (typeof found === "string") return refused(found);
      scopeId = found.scope_id;
    }
    const { data, error } = await ctx.fabrik.rpc("fabrik_find_records", {
      p_kind: a.kind ?? null, p_scope_id: scopeId, p_title: a.title?.trim() || null, p_cutoff: a.cutoff ?? null, p_cursor: a.cursor ?? null, p_limit: 25,
    });
    if (error) return refused(error.message);
    const name = new Map(known.map((s) => [s.scope_id, s.name]));
    // deno-lint-ignore no-explicit-any
    const items = (data?.items ?? []).map((r: any) => ({ ...r, scope_name: name.get(r.scope_id) ?? null }));
    return answer({ cutoff: data?.cutoff ?? null, next_cursor: data?.next_cursor ?? null, scope_id: scopeId, items, scopes: known });
  },
});

const cardRecord = appTool(["records", "board", "graph", "entity"], {
  name: "card_record",
  description: "Read one fabrik record at its latest version, with its fields and links, for a card's record panel.",
  input: z.object({ record: z.string().min(1) }),
  run: (ctx, { record }) => call(ctx, "fabrik_show_record", { p_record: record }),
});

/** At most this many pages of a scope's progress, 100 activities each, are read for one plan. */
const PROGRESS_PAGES = 20;

/** A noun with its article: an evidence record, a decision record. */
const article = (noun: string) => `${/^[aeiou]/i.test(noun) ? "an" : "a"} ${noun}`;

/** Why a board or a graph draws nothing for a record that is neither a plan nor a model. */
// deno-lint-ignore no-explicit-any
const notDrawn = (r: any) => `"${r?.title}" is ${r?.kind === "activity" ? "a task" : article(`${r?.kind ?? "record"} record`)}. Name a plan or a model record.`;

/** The record a board or a graph is drawn for, a plan or a model, as fabrik_show_record gives it, or why it cannot be.
 * show_board, show_graph and card_view all decide by this alone. */
// deno-lint-ignore no-explicit-any
async function drawable(ctx: Ctx, record: string): Promise<{ view: "plan" | "model"; record: Record<string, any> } | string> {
  const { data: r, error } = await ctx.fabrik.rpc("fabrik_show_record", { p_record: record });
  if (error) return error.message;
  if (r?.kind === "model") return { view: "model", record: r };
  if (r?.kind === "activity" && r.payload?.activity_kind === "plan") return { view: "plan", record: r };
  return notDrawn(r);
}

/** What a board or a graph draws for a record: a plan's activities, or a model; or why it draws neither. */
// deno-lint-ignore no-explicit-any
async function viewOf(ctx: Ctx, record: string): Promise<Record<string, any> | string> {
  const found = await drawable(ctx, record);
  if (typeof found === "string" || found.view === "model") return found;
  const r = found.record;
  // Every page of the plan's scope, at the first page's save number and time, as the board skill reads them.
  // deno-lint-ignore no-explicit-any
  let cutoff: any = null, observed: any = null, cursor: any = null, pages = 0;
  // deno-lint-ignore no-explicit-any
  const items: any[] = [];
  do {
    if (++pages > PROGRESS_PAGES) return `"${r.title}"'s scope has more than ${PROGRESS_PAGES * 100} activities, too many for one card.`;
    const { data, error } = await ctx.fabrik.rpc("fabrik_get_progress", {
      p_cutoff: cutoff, p_observed_at: observed, p_cursor: cursor, p_limit: 100, p_scope_id: r.scope_id,
    });
    if (error) return error.message;
    cutoff = data.cutoff;
    observed = data.observed_at;
    items.push(...(data.items ?? []));
    cursor = data.next_cursor ?? null;
  } while (cursor);
  return { view: "plan", plan_id: r.record_id, scope_name: r.scope_name, cutoff, observed_at: observed, items };
}

const cardView = appTool(["board", "graph"], {
  name: "card_view",
  description: "Read what a fabrik board or graph card draws: a plan's activities, a model record, or, with no record, the person's newest records.",
  input: z.object({ record: z.string().min(1).optional() }),
  run: async (ctx, { record }) => {
    if (record) {
      const v = await viewOf(ctx, record);
      return typeof v === "string" ? refused(v) : answer(v);
    }
    const { data, error } = await ctx.fabrik.rpc("fabrik_find_records", {
      p_kind: null, p_scope_id: null, p_title: null, p_cutoff: null, p_cursor: null, p_limit: 100,
    });
    if (error) return refused(error.message);
    return answer({ view: "recent", cutoff: data?.cutoff ?? null, items: data?.items ?? [] });
  },
});

// ---- The tools that show the cards ----

/** A show tool's result with the card's first data in its _meta, read by the card's own tool as the person, so the card
 * draws with no call of its own. Claude keeps _meta from the model. When the read is refused, the result goes as it is,
 * and the card reads again and shows the refusal. */
export async function withCardData(shown: Result, read: Promise<Result>): Promise<Result> {
  if (shown.isError) return shown;
  try {
    const r = await read;
    if (r.isError || !r.structuredContent) return shown;
    return { ...shown, _meta: { ...(shown._meta ?? {}), card_data: r.structuredContent } };
  } catch {
    return shown;
  }
}

const SHOWN = "Claude draws the card, which reads fabrik itself, as the signed-in person, and writes nothing. " +
  "Say in one line what the card shows; the person reads the rest on the card.";

/** The record a board or graph is drawn for, checked before the card is shown, or the refusal. */
async function shownFor(ctx: Ctx, record: string): Promise<{ record_id: string; title: string; kind: string } | Result> {
  const found = await drawable(ctx, record);
  if (typeof found === "string") return refused(found);
  return { record_id: found.record.record_id, title: found.record.title, kind: found.view };
}

const RECORD_NAME = "A record is named by its record_id, or by its exact title in any case among the records the person may read.";

const showRecords = tool({
  name: "show_records",
  description: "Show the records card: a list of the fabrik records the signed-in person may read, newest save first, with filters for kind, " +
    "scope and words of the title. Each record opens to its fields and links on the card, and a link opens the record it goes to. " + SHOWN,
  input: z.object({
    kind: KIND.optional().describe("Only records of this kind."),
    scope: z.string().min(1).optional().describe("Only records in this scope, by its scope_id, code or name, from list_scopes."),
    title: z.string().optional().describe("Words that must all appear in the title, in any case and any order."),
  }),
  meta: { ui: { resourceUri: cardUri("records") } },
  run: async (ctx, a) => {
    if (a.scope) {
      const found = await scopeOf(ctx, a.scope);
      if (typeof found === "string") return refused(found);
    }
    const filters = [a.kind, a.scope && `in ${a.scope}`, a.title && `titled "${a.title}"`].filter(Boolean).join(", ");
    return withCardData({
      content: [{ type: "text", text: `The records card is shown${filters ? `: ${filters}` : ""}. End the turn here.` }],
      structuredContent: { card: "records", kind: a.kind ?? null, scope: a.scope ?? null, title: a.title ?? null },
    }, cardFindRecords.run(ctx, { kind: a.kind, scope: a.scope, title: a.title }));
  },
});

const showBoard = tool({
  name: "show_board",
  description: "Show the board card. With a plan, its activities are cards in columns by state (Pending, In progress, Paused, Completed, " +
    "Cancelled). A part that is a plan has its own line, with its activities in columns under it. A part that is a task is a card in the column of its state. " +
    "Cards show dates and the badges Overdue, Due to start and Blocked. With a model record, each node is " +
    "a card, in rows by its type or by an attribute picked on the card. With no record, the person's newest records are cards in columns by kind, " +
    "a note just saved among them. Each card opens its record's fields on the board. A task, an evidence or a decision record is refused. " + SHOWN,
  input: z.object({
    record: z.string().min(1).optional().describe("The plan or model record to draw. " + RECORD_NAME + " Leave out for the newest records."),
  }),
  meta: { ui: { resourceUri: cardUri("board") } },
  run: async (ctx, { record }) => {
    if (!record) {
      return withCardData({ content: [{ type: "text", text: "The board card is shown, with the newest records by kind. End the turn here." }], structuredContent: { card: "board", record_id: null } },
        cardView.run(ctx, {}));
    }
    const found = await shownFor(ctx, record);
    if ("content" in found) return found;
    return withCardData({
      content: [{ type: "text", text: `The board card is shown for the ${found.kind} "${found.title}". End the turn here.` }],
      structuredContent: { card: "board", ...found },
    }, cardView.run(ctx, { record: found.record_id }));
  },
});

const showGraph = tool({
  name: "show_graph",
  description: "Show the graph card: a model record's nodes and links, or a plan's activities with a Part of link to each one's parent and a " +
    "Waits on link to each activity it depends on, drawn as a graph with a column for each node type or each part of the plan. Clicking a node " +
    "shows its attributes and links, and for a plan's activity, opens its record. A task, an evidence or a decision record is refused. " + SHOWN,
  input: z.object({ record: z.string().min(1).describe("The plan or model record to draw. " + RECORD_NAME) }),
  meta: { ui: { resourceUri: cardUri("graph") } },
  run: async (ctx, { record }) => {
    const found = await shownFor(ctx, record);
    if ("content" in found) return found;
    return withCardData({
      content: [{ type: "text", text: `The graph card is shown for the ${found.kind} "${found.title}". End the turn here.` }],
      structuredContent: { card: "graph", ...found },
    }, cardView.run(ctx, { record: found.record_id }));
  },
});

/** The cards' tools, in the order Claude lists them: those that show a card, then those only a card calls. */
export const CARD_TOOLS: Tool[] = [showRecords, showBoard, showGraph, cardPage, cardCall, cardFindRecords, cardRecord, cardView];

/** A card's _meta: it loads nothing from the web. Its font is inline, in the kit. */
const CARD_META = { ui: { csp: { resourceDomains: [] as string[] } } };

/** Adds each card's address, which serves its shell. The shell asks card_page for the card's current page. product is
 * the name the shell's own lines use. */
export function registerCards(server: McpServer, serial?: number, product = "fabrik") {
  for (const card of CARD_NAMES) {
    // The shell carries no page: it asks card_page for the current one each time the card opens, since Claude keeps
    // the shell it read at an address.
    const read = async (uri: string) => ({ contents: [{ uri, mimeType: CARD_TYPE, text: shell(card, product), _meta: CARD_META }] });
    // The plain address stays for a connection made before addresses named a serial.
    server.registerResource(`${card}-card`, cardUri(card), { mimeType: CARD_TYPE, _meta: CARD_META }, () => read(cardUri(card)));
    if (serial === undefined) continue;
    server.registerResource(`${card}-card-v${serial}`, cardUri(card, serial), { mimeType: CARD_TYPE, _meta: CARD_META }, () => read(cardUri(card, serial)));
    // An address naming another serial serves the current page too: Claude may read a card listed before an update
    // landed, or one drawn in an earlier conversation, and a card that is not found draws nothing.
    server.registerResource(`${card}-card-any`, new ResourceTemplate(`ui://fabrik-apps/v{serial}/${card}.html`, { list: undefined }),
      { mimeType: CARD_TYPE, _meta: CARD_META }, (uri) => read(uri.href));
  }
}
