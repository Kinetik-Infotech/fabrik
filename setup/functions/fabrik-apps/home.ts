import { z } from "npm:zod@4.3.6";
import { appTool, cardUri, withCardData } from "./cards.ts";
import { objectiveLines } from "./objectives.ts";
import { waitingToGo } from "./send-later.ts";
import { data, GENERAL, isTrashed, newFields } from "./ported.ts";
import { allScopes, answer, type Ctx, refused, type Result, type Tool, tool } from "./tool.ts";
import { activities, complete } from "./work.ts";

const MAX_PAGES = 50;
const REASON = "Changed on the home card.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN = ["pending", "in_progress", "paused"];
const OLD_STATES: Record<string, string> = { planned: "pending", active: "in_progress", on_hold: "paused" };
const stateOf = (s: unknown) => OLD_STATES[String(s)] ?? String(s ?? "pending");
const PRIORITY: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 4 };
const rankOf = (p: unknown) => PRIORITY[String(p)] ?? 3;

export const ukDate = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Europe/London" });
const longDay = (d: Date) => d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "Europe/London" }).replace(",", "");
const shortDay = (d: Date) => d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/London" }).replace(",", "");
export function weekEnd(now: Date): string {
  const day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(now.toLocaleDateString("en-GB", { weekday: "short", timeZone: "Europe/London" }));
  const noon = new Date(`${ukDate(now)}T12:00:00Z`);
  noon.setUTCDate(noon.getUTCDate() + (6 - day));
  return ukDate(noon);
}

export type Task = {
  record_id: string; version_id?: string; title: string; state: string; due: string | null; overdue: boolean;
  project: string | null; scope: string; priority: unknown;
};
export function tagOf(t: Task, now: Date): { tag: string; tone: string } {
  if (t.overdue) return { tag: "Overdue", tone: "late" };
  if (t.due && ukDate(new Date(t.due)) === ukDate(now)) return { tag: "Due today", tone: "today" };
  if (t.state === "in_progress") return { tag: "In progress", tone: "doing" };
  if (t.state === "paused") return { tag: "Paused", tone: "paused" };
  return { tag: "Pending", tone: "pending" };
}
export function byDue(a: Task, b: Task): number {
  if (a.due && b.due) return Date.parse(a.due) - Date.parse(b.due) || a.title.localeCompare(b.title);
  if (a.due || b.due) return a.due ? -1 : 1;
  return rankOf(a.priority) - rankOf(b.priority) || a.title.localeCompare(b.title);
}

// deno-lint-ignore no-explicit-any
export function rowsOf(me: { actor_id: string; owner_id: string }, assigned: any[], all: any[]): Task[] {
  const byId = new Map(all.map((x) => [x.record_id, x]));
  const rows = new Map<string, Task>();
  const projectOf = (parent: string | undefined) => parent ? byId.get(parent)?.title ?? null : null;
  for (const t of assigned) {
    const full = byId.get(t.record_id);
    if (full && (isTrashed(full.payload) || full.payload?.properties?.agent)) continue;
    const due = t.forecast_finish_at ?? t.baseline_finish_at ?? null;
    rows.set(t.record_id, {
      record_id: t.record_id, version_id: t.version_id, title: String(t.title ?? ""), state: stateOf(t.state), due,
      overdue: Number(t.overdue_seconds ?? 0) > 0, project: t.parent?.title ?? null, scope: String(t.scope_name ?? ""),
      priority: full?.payload?.properties?.priority ?? null,
    });
  }
  for (const x of all) {
    const p = x.payload ?? {};
    if (rows.has(x.record_id) || p.activity_kind !== "task" || isTrashed(p) || p.properties?.agent || !OPEN.includes(stateOf(p.state))) continue;
    const mine = p.assignee_actor_id === me.actor_id;
    const ownedUnassigned = !p.assignee_actor_id && (p.owner_actor_id === me.owner_id || p.owner_actor_id === me.actor_id);
    if (!mine && !ownedUnassigned) continue;
    rows.set(x.record_id, {
      record_id: x.record_id, version_id: x.version_id, title: String(x.title ?? ""), state: stateOf(p.state),
      due: p.forecast_finish_at ?? p.baseline_finish_at ?? null, overdue: Number(x.overdue_seconds ?? 0) > 0,
      project: projectOf(x.parent?.record_id), scope: String(x.scope_id ?? ""), priority: p.properties?.priority ?? null,
    });
  }
  return [...rows.values()].sort(byDue);
}

// deno-lint-ignore no-explicit-any
async function assigned(ctx: Ctx): Promise<any[] | Result> {
  // deno-lint-ignore no-explicit-any
  const tasks: any[] = [];
  let cursor: number | null = null, cutoff: number | null = null, pages = 0;
  do {
    if (++pages > MAX_PAGES) return refused(`You have more than ${MAX_PAGES * 100} open tasks, too many for one card. Ask Claude to list them.`);
    const page = await data(ctx, "fabrik_get_assigned", { p_include_closed: false, p_cutoff: cutoff, p_cursor: cursor, p_limit: 100 });
    if (!page.ok) return page.result;
    tasks.push(...(page.data?.items ?? []));
    cutoff = page.data?.cutoff ?? null;
    cursor = page.data?.next_cursor ?? null;
  } while (cursor !== null);
  return tasks;
}

async function homeState(ctx: Ctx, now = new Date()): Promise<Result> {
  const me = await data(ctx, "fabrik_get_actor");
  if (!me.ok) return me.result;
  const [mine, all, systems, news, work, objectives, sends] = await Promise.all([assigned(ctx), activities(ctx), sourceTiles(ctx), newItems(ctx), projectWork(ctx), objectiveLines(ctx), waitingToGo(ctx)]);
  if (!Array.isArray(mine)) return mine;
  if (!Array.isArray(all)) return all;
  const tasks = rowsOf({ actor_id: me.data.actor_id, owner_id: me.data.accountable_human_id ?? me.data.actor_id }, mine, all);
  if (tasks.some((t) => UUID.test(t.scope))) {
    const scopes = await allScopes(ctx);
    const name = new Map(typeof scopes === "string" ? [] : scopes.map((s) => [s.scope_id, s.display_name]));
    for (const t of tasks) if (UUID.test(t.scope)) t.scope = name.get(t.scope) ?? "";
  }
  const today = ukDate(now), sunday = weekEnd(now);
  const rows = tasks.map((t) => {
    const { tag, tone } = tagOf(t, now), due = t.due ? new Date(t.due) : null;
    const dueDay = due && !isNaN(due.getTime()) ? ukDate(due) : null;
    return {
      record_id: t.record_id, title: t.title, state: t.state, project: t.project, scope: t.scope, due: t.due, tag, tone,
      line: [t.project ?? t.scope, dueDay ? `Due ${dueDay === today ? "today" : shortDay(due!)}` : ""].filter(Boolean).join(" · "),
      week: !t.overdue && !!dueDay && dueDay >= today && dueDay <= sunday,
    };
  });
  return answer({
    title: String(me.data.display_name ?? ""), administrator: me.data.authority_class === "administrator", day: longDay(now), sources: systems.lines, tiles: systems.tiles, news, work, objectives, sends,
    counts: { open: rows.length, overdue: rows.filter((r) => r.tone === "late").length, week: rows.filter((r) => r.week).length },
    rows,
  });
}

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export type News = { suspect: number; action: number; promise: number; know: number; noise: number; total: number; more: boolean };
const WAITING_LIMIT = 50;

export async function newItems(ctx: Ctx): Promise<News | null> {
  const { data, error } = await ctx.fabrik.rpc("fabrik_waiting_items", { p_limit: WAITING_LIMIT });
  if (error || !data) return null;
  // deno-lint-ignore no-explicit-any
  const items: any[] = Array.isArray(data.items) ? data.items : [];
  const of = (cls: string) => items.filter((i) => i?.triage?.class === cls).length;
  const news = { suspect: of("suspect"), action: of("action"), promise: of("promise"), know: of("know"), noise: Number(data.noise) || 0, total: 0, more: items.length >= WAITING_LIMIT };
  news.total = news.suspect + news.action + news.promise + news.know;
  return news.total ? news : null;
}
export type WorkLine = { kind: string; label: string; unit: string; waiting: number; at_least: boolean; done_last_hour: number; now: string[] };

export async function projectWork(ctx: Ctx): Promise<WorkLine[] | null> {
  const { data, error } = await ctx.fabrik.rpc("fabrik_work_status");
  if (error || !data || !Array.isArray(data.work)) return null;
  // deno-lint-ignore no-explicit-any
  const lines: WorkLine[] = data.work.filter((w: any) => Number(w?.waiting) > 0).map((w: any) => ({
    kind: String(w.kind), label: String(w.label ?? w.kind), unit: String(w.unit ?? ""), waiting: Number(w.waiting) || 0,
    at_least: !!w.at_least, done_last_hour: Number(w.done_last_hour) || 0, now: Array.isArray(w.now) ? w.now.map(String) : [] }));
  return lines.length ? lines : null;
}

const WAITING: Record<string, [string, string]> = { match: ["match needs", "matches need"], term: ["term needs", "terms need"],
  field: ["field meaning needs", "field meanings need"], relation: ["relation needs", "relations need"] };

export type Tile = { source: string; system: string; icon: string; labels: number; rows: number; object: string; at: string | null };

export async function sourceTiles(ctx: Ctx): Promise<{ tiles: Tile[]; lines: string[] }> {
  const tiles: Tile[] = [];
  const listed = await ctx.fabrik.rpc("fabrik_list_sources");
  // deno-lint-ignore no-explicit-any
  const sources: any[] = listed.error ? [] : listed.data?.items ?? [];
  for (const s of sources) {
    if (!s?.record_id) continue;
    const { data: r, error } = await ctx.fabrik.rpc("fabrik_show_record", { p_record: s.record_id });
    const learned = error ? null : r?.payload?.properties?.learned;
    if (!learned || typeof learned !== "object" || !Array.isArray(learned.groups)) continue;
    // deno-lint-ignore no-explicit-any
    const objects: any[] = Array.isArray(learned.objects) ? learned.objects : [];
    tiles.push({
      source: String(s.source), system: String(s.system ?? s.source), icon: String(learned.groups[0]?.icon ?? "dot"),
      // deno-lint-ignore no-explicit-any
      labels: learned.groups.reduce((n: number, g: any) => n + (Array.isArray(g?.labels) ? g.labels.length : 0), 0),
      rows: objects.reduce((n, o) => n + (Number(o?.rows) || 0), 0), object: objects.map((o) => String(o?.object ?? "")).filter(Boolean).join(" and ") || "records",
      at: typeof learned.at === "string" ? learned.at : null,
    });
  }
  tiles.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
  const lines: string[] = [];
  const { data, error } = await ctx.fabrik.rpc("fabrik_source_report");
  if (error || !data) return { tiles: tiles.slice(0, 4), lines };
  const run = (data.runs ?? [])[0];
  if (run && !tiles.length) {
    const saved = [run.terms ? counted(run.terms, "term", "terms") : "", run.fields ? counted(run.fields, "field meaning", "field meanings") : "",
      run.relations ? counted(run.relations, "relation", "relations") : "", run.matches ? counted(run.matches, "match", "matches") : ""].filter(Boolean);
    if (saved.length) {
      const list = saved.length > 1 ? `${saved.slice(0, -1).join(", ")} and ${saved.at(-1)}` : saved[0];
      const one = Array.isArray(run.systems) ? (run.systems.length === 1 ? String(run.systems[0]) : null)
        : Number(run.systems) === 1 && sources.length === 1 ? String(sources[0].system ?? sources[0].source) : null;
      const n = Array.isArray(run.systems) ? run.systems.length : Number(run.systems) || 0;
      const what = one ? ` for your ${one.toLowerCase()}` : n ? ` for ${counted(n, "system", "systems")}` : "";
      lines.push(`Data mapper saved ${list}${what}. Ask me to correct any of them.`);
    }
  }
  if (data.matched?.finished_at) {
    const saved = Number(data.matched.saved) || 0;
    lines.push(`Matching last ran on ${shortDay(new Date(data.matched.finished_at))}, and ${saved ? `joined ${counted(saved, "pair", "pairs")} of records` : "found no new pairs"}.`);
  } else if (data.match_waiting) {
    lines.push("Matching starts the next time your computer runs fabrik's jobs.");
  }
  for (const [kind, n] of Object.entries(data.waiting ?? {})) {
    const [one, many] = WAITING[kind] ?? ["item needs", "items need"];
    if (Number(n) > 0) lines.push(`${n} ${Number(n) === 1 ? one : many} you.`);
  }
  return { tiles: tiles.slice(0, 4), lines };
}

async function taskOf(ctx: Ctx, record: string): Promise<{ ok: true; task: Record<string, unknown> } | { ok: false; result: Result }> {
  const shown = await data(ctx, "fabrik_show_record", { p_record: record });
  if (!shown.ok) return shown;
  const r = shown.data, p = r.payload ?? {};
  if (r.kind !== "activity" || p.activity_kind !== "task") return { ok: false, result: refused(`"${r.title}" is not a task.`) };
  if (isTrashed(p)) return { ok: false, result: refused(`"${r.title}" is deleted.`) };
  // deno-lint-ignore no-explicit-any
  const parent = (r.links ?? []).find((l: any) => l.relation === "parent");
  return {
    ok: true,
    task: {
      record_id: r.record_id, version_id: r.version_id, title: r.title, state: stateOf(p.state), scope: r.scope_name ?? "",
      project: parent?.target_title ?? null, project_id: UUID.test(String(parent?.target_record_id)) ? parent.target_record_id : null, due: p.forecast_finish_at ?? p.baseline_finish_at ?? null, priority: p.properties?.priority ?? null,
      description: p.description ?? "", completion_requirements: p.completion_requirements ?? "",
    },
  };
}

const MOVES: Record<string, string[]> = { pending: ["in_progress", "completed"], in_progress: ["paused", "completed"], paused: ["in_progress", "completed"] };
const NAMES: Record<string, string> = { pending: "Pending", in_progress: "In progress", paused: "Paused", completed: "Completed", cancelled: "Cancelled" };

const showHome = tool({
  name: "show_home",
  description: "Show the home card, the dashboard, as the outstanding skill describes: whether the signed-in person is an administrator of the " +
    "business, what waits for them, the month's events as a calendar, tabs that count their open, overdue and due-this-week tasks, and a row for each open task assigned " +
    "to them or owned by them with nobody assigned. On the card the person opens a task, starts, pauses or completes it, opens its " +
    "project's board, adds a task, and asks for their projects, the Login card and help. A row under Waiting counts the " +
    "items that have arrived the person hasn't been shown; its button sends \"Show what's new.\". A row for the person's objectives says how each is going and what it needs from them. Waiting to go lists what they approved to be sent later, where they cancel one, or approve a repeating email's next one. It takes no arguments. " +
    "The card reads fabrik itself, as the person. After the card is shown, end the turn with no question.",
  input: z.object({}),
  meta: { ui: { resourceUri: cardUri("home") } },
  run: (ctx) => withCardData({
    content: [{ type: "text", text: "The home card is shown, with the person's events and open tasks. End the turn with no question." }],
    structuredContent: { card: "home" },
  }, homeState(ctx)),
});

const homeStateTool = appTool(["home"], {
  name: "home_state",
  description: "Read what the home card draws: the person's name, whether they are an administrator, the day, the counts, a row for each open task assigned to them or owned by them with nobody assigned, and the new items' counts.",
  input: z.object({}),
  run: (ctx) => homeState(ctx),
});

const homeTask = appTool(["home"], {
  name: "home_task",
  description: "Read one task for the home card's Open: its title, state, project, scope, due day, description and deliverables, and the version read.",
  input: z.object({ record_id: z.string().regex(UUID) }),
  run: async (ctx, { record_id }) => {
    const t = await taskOf(ctx, record_id);
    return t.ok ? answer(t.task) : t.result;
  },
});

const homeTaskState = appTool(["home"], {
  name: "home_task_state",
  description: "Start, pause or complete one task, as the signed-in person, only while fabrik holds the version the home card read. The card calls it when the person presses Yes after Start, Pause or Complete.",
  input: z.object({
    record_id: z.string().regex(UUID),
    version_id: z.string().regex(UUID),
    to: z.enum(["in_progress", "paused", "completed"]),
    note: z.string().trim().max(2000).optional(),
  }),
  run: async (ctx, { record_id, version_id, to, note }) => {
    const now = await taskOf(ctx, record_id);
    if (!now.ok) return now.result;
    const t = now.task;
    if (t.version_id !== version_id) return refused(`"${t.title}" has changed since the card read it. Open it again to see it as it is now. Nothing was changed.`);
    if (!(MOVES[String(t.state)] ?? []).includes(to)) return refused(`"${t.title}" is ${NAMES[String(t.state)] ?? t.state}, and can't be moved to ${NAMES[to]}. Nothing was changed.`);
    if (to === "completed") {
      const done = await complete(ctx, { record: record_id, note, reason: REASON }, "task", "home_task_state");
      if (done.isError) return done;
    } else {
      const saved = await data(ctx, "fabrik_change_properties", { p_record: record_id, p_reason: REASON, p_properties: {}, p_fields: { state: to } });
      if (!saved.ok) return refused(`${saved.result.content[0].text.replace(/\.?\s*$/, ".")} Nothing was changed.`);
    }
    const after = await taskOf(ctx, record_id);
    if (!after.ok) return answer({ record_id, title: t.title, state: to });
    return { content: [{ type: "text", text: `Saved "${t.title}" as ${NAMES[String(after.task.state)] ?? after.task.state}.` }], structuredContent: after.task };
  },
});

const homeTaskCreate = appTool(["home"], {
  name: "home_task_create",
  description: "Add a task in General, owned by the signed-in person, with its title, and its description and due day where given. Called by the home card's New task.",
  input: z.object({
    title: z.string().trim().min(1).max(500),
    description: z.string().trim().max(4000).optional(),
    due: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }),
  run: async (ctx, { title, description, due }) => {
    const saved = await data(ctx, "fabrik_add_record", {
      p_scope: GENERAL, p_kind: "activity", p_title: title, p_reason: "Made on the home card.",
      p_fields: newFields("activity", "Task", description ?? "", {}, due ? { forecast_finish_at: `${due}T17:00:00Z` } : {}),
    });
    if (!saved.ok) return saved.result;
    return { content: [{ type: "text", text: `Saved the task "${title}" in General.` }], structuredContent: { record_id: saved.data.record_id, title } };
  },
});

export const HOME_TOOLS: Tool[] = [showHome, homeStateTool, homeTask, homeTaskState, homeTaskCreate];
