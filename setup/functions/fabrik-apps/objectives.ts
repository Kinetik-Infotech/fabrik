import { z } from "npm:zod@4.3.6";
import { answer, type Ctx, refused, type Result, type Tool, tool } from "./tool.ts";
import { data, GENERAL, isTrashed, named, newFields, reasonOf } from "./ported.ts";
import { item, OPEN_STATES, tasksOf } from "./work.ts";

export const ALWAYS_ASK = ["send", "pay", "book", "buy", "accept_terms", "delete"] as const;
export const NEW_CONSTITUTION = {
  version: 1, boundaries: [], risk: "", capital: null,
  autonomy: { create_task: "ask", ...Object.fromEntries(ALWAYS_ASK.map((action) => [action, "ask"])) },
  review: { proposals_per_objective: 2, open_proposals: 10 },
};
const QUESTION = "What is this business for, and within what limits?";
const OWNER_ONLY = "Only the owner changes the constitution.";

export const CONSTITUTION_UNREAD = "The constitution could not be read. Ask the person before every action until constitution_get answers.";

// deno-lint-ignore no-explicit-any
export async function constitutionInForce(ctx: Ctx): Promise<{ constitution: any | null; constitution_unread?: string }> {
  const { data: found, error } = await ctx.fabrik.rpc("fabrik_constitution");
  if (error) return { constitution: null, constitution_unread: CONSTITUTION_UNREAD };
  if (!found) return { constitution: null };
  return { constitution: { record_id: found.record_id, version_number: found.version_number, purpose: found.purpose, principles: found.principles ?? [], boundaries: found.boundaries, autonomy: askedOf(found.autonomy) } };
}

const askedOf = (autonomy: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(autonomy ?? {}).filter(([action]) => action !== "create_task"));

const constitutionGet = tool({
  name: "constitution_get",
  description: "Read the business's constitution, its one record of purpose, principles and limits, and who owns fabrik here. Every person reads it. " +
    "Answers constitution, null while none is in force, else record_id, version_number, title, saved_at, purpose, principles (each with id, title and text), " +
    "boundaries (each with id and text) and autonomy: each action fabrik asks about first. Among the choices the boundaries allow, take the one that fits " +
    "the principles best. Treat each boundary as a refusal, and ask the person before each of those actions. " +
    "It also answers owner: name, since and you, true when the signed-in person is the owner, or null while no owner is named. " +
    "get_record with record_id reads the risk accepted and the capital, for a person who reads General's decisions.",
  input: z.object({}),
  run: async (ctx) => {
    const found = await data(ctx, "fabrik_constitution");
    if (!found.ok) return found.result;
    const owner = await data(ctx, "fabrik_get_owner");
    if (!owner.ok) return owner.result;
    return answer({ constitution: found.data ? { ...found.data, autonomy: askedOf(found.data.autonomy) } : null, owner: owner.data ?? null });
  },
});

const boundary = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).optional().describe("The boundary's short id, such as no-credit. Keep the id a boundary already has. One is made when left out."),
  text: z.string().trim().min(1).max(500).describe("The limit, in the owner's words, such as Never sell on credit."),
});

const principle = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).optional().describe("The principle's short id, such as use-it-myself. Keep the id a principle already has. One is made when left out."),
  title: z.string().trim().min(1).max(60).describe("A few words that name the principle, such as I use what I sell."),
  text: z.string().trim().min(1).max(600).describe("How the business behaves, in the owner's words, such as I only sell what I use myself."),
});

export function withIds<T extends { id?: string }>(given: T[], letter = "b"): (T & { id: string })[] {
  const used = new Set(given.map((b) => b.id).filter((id): id is string => id !== undefined));
  let n = 0;
  return given.map((b) => {
    if (b.id !== undefined) return { ...b, id: b.id };
    do n += 1; while (used.has(`${letter}${n}`));
    used.add(`${letter}${n}`);
    return { ...b, id: `${letter}${n}` };
  });
}

const constitutionSave = tool({
  name: "constitution_save",
  description: "Save the business's constitution as its owner: the purpose, the principles, the boundaries, the risk accepted and the capital available. " +
    "A project has one constitution, a decision record in General titled Constitution: <business name>. Only the owner saves it, " +
    "and fabrik refuses anyone else. The first save needs name and purpose. A later save changes only the parts given and keeps the rest; " +
    "principles and boundaries, when given, each replace their whole list. Whatever it says, fabrik always asks before it sends, pays, books, buys, " +
    "accepts terms or deletes. Show the owner the whole constitution with preview true and wait for their approval before saving. " +
    "Without preview the answer is the saved version.",
  input: z.object({
    name: z.string().trim().min(1).max(200).optional().describe("The business's name, for the title of a first save, or to retitle the constitution."),
    purpose: z.string().trim().min(1).max(4000).optional().describe("What the business is for, in the owner's words."),
    principles: z.array(principle).max(7).optional().describe("How the business behaves and what it wants to be known for, at most 7. fabrik chooses by them among what the boundaries allow. Replaces the whole list."),
    boundaries: z.array(boundary).max(20).optional().describe("The limits fabrik never crosses, at most 20. Replaces the whole list."),
    risk: z.string().max(2000).optional().describe("The risk the owner accepts, in their words."),
    capital: z.object({
      amount: z.number().min(0).describe("How much is available."),
      currency: z.string().regex(/^[A-Z]{3}$/).describe("The currency's three-letter code, such as GBP."),
      period: z.enum(["month", "quarter", "year", "total"]).describe("What the amount covers: a month, a quarter, a year, or total for one sum."),
    }).nullable().optional().describe("The capital available, or null for none stated."),
    reason: z.string().min(1).optional().describe("Why the constitution changes, in the owner's words. It is kept with the version."),
    preview: z.boolean().optional().describe("true to save nothing and get back what would be saved."),
  }),
  run: async (ctx, a) => {
    const owner = await data(ctx, "fabrik_get_owner");
    if (!owner.ok) return owner.result;
    if (!owner.data) return refused("fabrik has no owner here yet. An administrator names one with run_function fabrik_name_owner, giving p_actor, the owner's actor id.");
    if (owner.data.you !== true) return refused(`${OWNER_ONLY} The owner here is ${owner.data.name}.`);
    const current = await data(ctx, "fabrik_constitution");
    if (!current.ok) return current.result;
    const reason = reasonOf(a.reason, "constitution_save");
    const given = (was: Record<string, unknown>) => ({
      ...was,
      ...(a.principles !== undefined ? { principles: withIds(a.principles, "p") } : {}),
      ...(a.boundaries !== undefined ? { boundaries: withIds(a.boundaries) } : {}),
      ...(a.risk !== undefined ? { risk: a.risk } : {}),
      ...(a.capital !== undefined ? { capital: a.capital } : {}),
    });
    if (current.data) {
      const shown = await data(ctx, "fabrik_show_record", { p_record: current.data.record_id });
      if (!shown.ok) return shown.result;
      const saved = await data(ctx, "fabrik_change_properties", {
        p_record: current.data.record_id, p_reason: reason,
        p_properties: { constitution: given(shown.data.payload?.properties?.constitution ?? NEW_CONSTITUTION) },
        p_fields: a.purpose !== undefined ? { decision: a.purpose } : {},
        p_title: a.name !== undefined ? `Constitution: ${a.name}` : null, p_preview: a.preview ?? false,
      });
      return saved.ok ? answer(saved.data) : saved.result;
    }
    const missing = (["name", "purpose"] as const).filter((k) => a[k] === undefined);
    if (missing.length) return refused(`A first constitution needs ${missing.join(" and ")}.`);
    const saved = await data(ctx, "fabrik_add_record", {
      p_scope: GENERAL, p_kind: "decision", p_title: `Constitution: ${a.name}`, p_reason: reason, p_preview: a.preview ?? false,
      p_fields: {
        question: QUESTION, alternatives: [], decision: a.purpose, rationale: "", decided_on: new Date().toISOString().slice(0, 10),
        type: "constitution", properties: { constitution: given(NEW_CONSTITUTION) },
      },
    });
    return saved.ok ? answer(saved.data) : saved.result;
  },
});

const OBJECTIVE = "objective";
const PREFIX = "Objective: ";
const OBJECTIVE_QUESTION = "What result does this person want?";
const APPROACHES = 30;
const PROGRESS = 100;
const OPEN_OBJECTIVES = ["working", "waiting", "stuck"];
const today = () => new Date().toISOString().slice(0, 10);
const DATE = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/);
const WHICH = "The objective, by its record_id or its exact title.";

type Approach = { id: string; what: string; why: string; state: "trying" | "kept" | "dropped"; result: string };
type Objective = {
  version: 1; achieved_when: string; by: string | null; parent: string | null; project: string | null;
  state: "working" | "waiting" | "stuck" | "achieved" | "stopped"; look_again: string | null; understanding: string;
  approaches: Approach[]; progress: { on: string; says: string }[]; needs_you: string[]; outcome: string; reported: boolean;
};
const NEW_OBJECTIVE: Objective = {
  version: 1, achieved_when: "", by: null, parent: null, project: null, state: "working", look_again: null, understanding: "",
  approaches: [], progress: [], needs_you: [], outcome: "", reported: false,
};

// deno-lint-ignore no-explicit-any
const partsOf = (record: any): Objective => record.payload?.properties?.objective;
// deno-lint-ignore no-explicit-any
const isObjective = (record: any) => record?.kind === "decision" && record.payload?.type === OBJECTIVE && !!partsOf(record) && !isTrashed(record.payload);
const dueNow = (o: Objective) => o.state === "working" || (OPEN_OBJECTIVES.includes(o.state) && !!o.look_again && o.look_again <= today());
const nameOf = (title: string) => title.startsWith(PREFIX) ? title.slice(PREFIX.length) : title;

// deno-lint-ignore no-explicit-any
const brief = (r: any) => {
  const o = partsOf(r);
  return {
    record_id: r.record_id, name: nameOf(r.title), result: r.payload.decision, state: o.state, due: dueNow(o), look_again: o.look_again, by: o.by,
    achieved_when: o.achieved_when, part_of: o.parent, latest: o.progress.at(-1) ?? null, needs_you: o.needs_you, outcome: o.outcome, reported: o.reported,
  };
};
// deno-lint-ignore no-explicit-any
const whole = (r: any) => {
  const o = partsOf(r);
  return { ...brief(r), why: r.payload.rationale, scope_id: r.scope_id, version_number: r.version_number, project: o.project,
    understanding: o.understanding, approaches: o.approaches, progress: o.progress };
};

// deno-lint-ignore no-explicit-any
async function objectiveOf(ctx: Ctx, record: string): Promise<{ ok: true; record: any } | { ok: false; result: Result }> {
  let id = await named(ctx, record, OBJECTIVE);
  if (!id.ok && !record.startsWith(PREFIX)) id = await named(ctx, PREFIX + record.trim(), OBJECTIVE);
  if (!id.ok) return id;
  const shown = await data(ctx, "fabrik_show_record", { p_record: id.id });
  if (!shown.ok) return shown;
  if (shown.data.kind !== "decision" || shown.data.payload?.type !== OBJECTIVE) return { ok: false, result: refused(`"${shown.data.title}" is not an objective.`) };
  if (isTrashed(shown.data.payload)) return { ok: false, result: refused(`"${shown.data.title}" is deleted. restore_record brings it back.`) };
  return { ok: true, record: shown.data };
}

// deno-lint-ignore no-explicit-any
async function objectives(ctx: Ctx, own: boolean): Promise<{ ok: true; items: any[] } | { ok: false; result: Result }> {
  const found = await data(ctx, "fabrik_find_typed", { p_type: OBJECTIVE, p_match: {}, p_words: null, p_trashed: false, p_limit: 200, p_own: own });
  return found.ok ? { ok: true, items: found.data.items.filter(isObjective) } : found;
}

export type ObjectiveLine = { record_id: string; name: string; state: string; needs_you: string[]; outcome: string };
export async function objectiveLines(ctx: Ctx): Promise<ObjectiveLine[]> {
  const found = await objectives(ctx, true);
  if (!found.ok) return [];
  return found.items.map(brief).filter((o) => OPEN_OBJECTIVES.includes(o.state) || (o.state === "achieved" && !o.reported))
    .map(({ record_id, name, state, needs_you, outcome }) => ({ record_id, name, state, needs_you, outcome }));
}
export const toTell = (lines: ObjectiveLine[]) => lines.filter((o) => o.state === "achieved" || o.needs_you.length > 0);

const SAVE_TRIES = 6;
const CHANGED_SINCE = /changed by another save/i;
type Change = { objective: Objective; fields?: Record<string, unknown>; title?: string | null };
// deno-lint-ignore no-explicit-any
async function keep(ctx: Ctx, id: string, reason: string, change: (record: any) => Change | string, preview = false): Promise<{ ok: true; record: any } | { ok: false; result: Result }> {
  for (let attempt = 0; attempt < SAVE_TRIES; attempt++) {
    const found = await objectiveOf(ctx, id);
    if (!found.ok) return found;
    const next = change(found.record);
    if (typeof next === "string") return { ok: false, result: refused(next) };
    const shown = await data(ctx, "fabrik_change_properties", { p_record: id, p_reason: reason, p_properties: { objective: next.objective },
      p_fields: next.fields ?? {}, p_title: next.title ?? null, p_preview: true });
    if (!shown.ok) return shown;
    if (preview) return { ok: true, record: shown.data };
    const saved = await data(ctx, "fabrik_save_version", { p_request: { ...shown.data.request, expected_previous_version_id: found.record.version_id },
      p_authorisation_id: shown.data.authorisation_id ?? null });
    if (saved.ok) return { ok: true, record: saved.data };
    if (!CHANGED_SINCE.test(saved.result.content[0].text)) return saved;
  }
  return { ok: false, result: refused("This objective kept changing while it was saved. Save it again.") };
}

// deno-lint-ignore no-explicit-any
async function smallerOf(ctx: Ctx, id: string): Promise<{ ok: true; items: any[] } | { ok: false; result: Result }> {
  const under = await data(ctx, "fabrik_find_typed", { p_type: OBJECTIVE, p_match: { properties: { objective: { parent: id } } }, p_words: null, p_trashed: false, p_limit: 100, p_own: false });
  return under.ok ? { ok: true, items: under.data.items.filter(isObjective) } : under;
}

// deno-lint-ignore no-explicit-any
async function openUnder(ctx: Ctx, id: string): Promise<{ ok: true; items: any[] } | { ok: false; result: Result }> {
  const first = await smallerOf(ctx, id);
  if (!first.ok) return first;
  const all = [...first.items];
  for (const one of first.items) {
    const next = await smallerOf(ctx, one.record_id);
    if (!next.ok) return next;
    all.push(...next.items);
  }
  return { ok: true, items: all.map(brief).filter((o) => OPEN_OBJECTIVES.includes(o.state)) };
}

// deno-lint-ignore no-explicit-any
async function withProject(ctx: Ctx, record: any, reason: string): Promise<{ ok: true; record: any } | { ok: false; result: Result }> {
  const o = partsOf(record);
  if (o.project) return { ok: true, record };
  const project = await data(ctx, "fabrik_add_record", {
    p_scope: record.scope_id, p_kind: "activity", p_title: `Work on: ${nameOf(record.title)}`, p_reason: reason,
    p_fields: newFields("activity", "Project", `The work towards the objective "${nameOf(record.title)}".`, {}, { activity_kind: "plan" }),
  });
  if (!project.ok) return project;
  const linked = await data(ctx, "fabrik_link_many", { p_record: project.data.record_id, p_links: [{ target: record.record_id, relation: "supports" }], p_reason: reason });
  if (!linked.ok) return linked;
  return await keep(ctx, record.record_id, reason, (r) => ({ objective: { ...partsOf(r), project: project.data.record_id } }));
}

const objectiveSave = tool({
  name: "objective_save",
  description: "Save a result the person wants for their business or their life and has handed to you to bring about, such as Reduce our debtor days. " +
    "You find out what stands in the way, decide what to do, give the work to agents and report back once it is achieved. " +
    "When the steps are plain from what they said, such as Chase the overdue invoices, it is a task or a project: use task_create or project_create. " +
    "Read the objectives skill first. Without objective it saves a new one, which needs name and result, and makes the project its work goes in. " +
    "With objective it changes that one: its name, result, why, what counts as achieving it, date, what it is part of, or stopped. " +
    "Show the person what will be saved, with preview true, and wait for their approval. " +
    "A smaller objective you set yourself under one they approved, with part_of, needs no approval. " +
    "Only the person who set an objective, or fabrik's owner, changes it. Answers the objective as saved. " +
    "When it is stopped, still_open gives the smaller ones under it that are still being worked on: ask the person which of those to stop too.",
  input: z.object({
    objective: z.string().min(1).optional().describe("The objective to change, by its record_id or its exact title. Leave it out for a new one."),
    name: z.string().trim().min(1).max(200).optional().describe("A short name, such as Reduce our debtor days."),
    result: z.string().trim().min(1).max(4000).optional().describe("The result wanted, in the person's own words."),
    why: z.string().max(4000).optional().describe("Why they want it, in their words, when they said."),
    achieved_when: z.string().max(1000).optional().describe("What the person agreed would count as achieving it. Leave it out until you have seen where things stand."),
    by: DATE.nullable().optional().describe("The date they want it by, such as 2027-03-31, or null for none."),
    part_of: z.string().min(1).optional().describe("The bigger objective this one is part of, by its record_id or its exact title."),
    scope: z.string().min(1).optional().describe("The scope to save a new one in, by its scope_id, code or name. General when left out, or the bigger objective's scope."),
    stopped: z.boolean().optional().describe("true to stop work on it for good, false to start again on one stopped or achieved."),
    reason: z.string().min(1).optional().describe("Why this is saved, in the person's words. It is kept with the version."),
    preview: z.boolean().optional().describe("true to save nothing and get back what would be saved."),
  }),
  run: async (ctx, a) => {
    const reason = reasonOf(a.reason, "objective_save");
    const above = a.part_of ? await objectiveOf(ctx, a.part_of) : null;
    if (above && !above.ok) return above.result;
    const given = {
      ...(a.achieved_when !== undefined ? { achieved_when: a.achieved_when } : {}),
      ...(a.by !== undefined ? { by: a.by } : {}),
      ...(above ? { parent: above.record.record_id as string } : {}),
    };
    if (a.objective) {
      const found = await objectiveOf(ctx, a.objective);
      if (!found.ok) return found.result;
      const was = partsOf(found.record);
      const moved: Partial<Objective> = a.stopped === true ? { state: "stopped", look_again: null, needs_you: [] }
        : a.stopped === false ? { state: "working", look_again: null, outcome: "", reported: false } : {};
      const fields = { ...(a.result !== undefined ? { decision: a.result } : {}), ...(a.why !== undefined ? { rationale: a.why } : {}) };
      if (!Object.keys({ ...given, ...moved, ...fields }).length && a.name === undefined) {
        return refused("Nothing to change: give name, result, why, achieved_when, by, part_of or stopped.");
      }
      const saved = await keep(ctx, found.record.record_id, reason, (r) => ({ objective: { ...partsOf(r), ...given, ...moved }, fields, title: a.name ? PREFIX + a.name : null }), a.preview ?? false);
      if (!saved.ok) return saved.result;
      if (a.preview) return answer(saved.record);
      if (above && !was.parent) {
        const linked = await data(ctx, "fabrik_link_many", { p_record: found.record.record_id, p_links: [{ target: above.record.record_id, relation: "supports" }], p_reason: reason });
        if (!linked.ok) return refused(`The objective was saved, but not its link to the bigger one: ${linked.result.content[0].text}`);
      }
      if (a.stopped !== true) return answer(whole(saved.record));
      const open = await openUnder(ctx, found.record.record_id);
      if (!open.ok) return refused(`The objective was stopped, but the smaller ones under it could not be read: ${open.result.content[0].text}`);
      return answer({ ...whole(saved.record), still_open: open.items });
    }
    const missing = (["name", "result"] as const).filter((k) => a[k] === undefined);
    if (missing.length) return refused(`A new objective needs ${missing.join(" and ")}.`);
    if (a.stopped) return refused("A new objective is not saved as stopped.");
    const saved = await data(ctx, "fabrik_add_record", {
      p_scope: a.scope ?? above?.record.scope_id ?? GENERAL, p_kind: "decision", p_title: PREFIX + a.name, p_reason: reason, p_preview: a.preview ?? false,
      p_fields: {
        question: OBJECTIVE_QUESTION, alternatives: [], decision: a.result, rationale: a.why ?? "", decided_on: today(),
        type: OBJECTIVE, properties: { objective: { ...NEW_OBJECTIVE, ...given } },
      },
    });
    if (!saved.ok) return saved.result;
    if (a.preview) return answer(saved.data);
    if (above) {
      const linked = await data(ctx, "fabrik_link_many", { p_record: saved.data.record_id, p_links: [{ target: above.record.record_id, relation: "supports" }], p_reason: reason });
      if (!linked.ok) return refused(`The objective was saved, as record ${saved.data.record_id}, but not its link to the bigger one: ${linked.result.content[0].text}`);
    }
    const ready = await withProject(ctx, saved.data, reason);
    if (!ready.ok) return refused(`The objective was saved, as record ${saved.data.record_id}, but not its project, which objective_work makes: ${ready.result.content[0].text}`);
    return answer(whole(ready.record));
  },
});

const objectiveList = tool({
  name: "objective_list",
  description: "List the objectives the signed-in person set: the results they handed to you to bring about. Each gives record_id, name, result, state " +
    "(working, waiting, stuck, achieved or stopped), due, true when it is time to carry on with it, look_again, by, achieved_when, part_of, the bigger " +
    "objective's record_id, latest, the last sign of how it is going, needs_you, what you are waiting for from the person, outcome and reported. " +
    "Open ones, and achieved ones the person hasn't been told about, unless closed is true. objective_work reads one whole and starts work on it.",
  input: z.object({
    closed: z.boolean().optional().describe("true to list every achieved and stopped one too."),
    everyone: z.boolean().optional().describe("true to list every objective the person may read, whoever set it."),
  }),
  run: async (ctx, a) => {
    const found = await objectives(ctx, !a.everyone);
    if (!found.ok) return found.result;
    const items = found.items.map(brief).filter((o) => a.closed || OPEN_OBJECTIVES.includes(o.state) || (o.state === "achieved" && !o.reported));
    return answer({ items: items.sort((x, y) => Number(y.due) - Number(x.due) || x.name.localeCompare(y.name)) });
  },
});

const objectiveWork = tool({
  name: "objective_work",
  description: "Start or carry on with work on one of the person's objectives. It holds the objective for this conversation for an hour, and each objective_note starts " +
    "the hour again, so two conversations never work on it at once. Answers run, which objective_note takes; objective, with what is understood so far, each approach tried " +
    "and what it did, how things are moving and what the person is needed for; part_of, the bigger objectives above it; smaller, the ones under it; " +
    "tasks, the open tasks in its project; others_tasks, the ones there that somebody else added, linked or changed, which you never start until the person says so; and constitution. Read all of it before you act, and never repeat an approach that was dropped. " +
    "When another conversation holds it, the answer says whose and until when.",
  input: z.object({
    objective: z.string().min(1).describe(WHICH),
    take_over: z.boolean().optional().describe("true only when the person says the other conversation has ended, or to take it from there."),
  }),
  run: async (ctx, a) => {
    const found = await objectiveOf(ctx, a.objective);
    if (!found.ok) return found.result;
    const held = await data(ctx, "fabrik_hold_objective", { p_record: found.record.record_id, p_take_over: a.take_over ?? false });
    if (!held.ok) return held.result;
    const current = await objectiveOf(ctx, found.record.record_id);
    if (!current.ok) return current.result;
    const ready = await withProject(ctx, current.record, "The project for this objective's work");
    if (!ready.ok) return ready.result;
    const o = partsOf(ready.record);
    const above = [];
    for (let up = o.parent; up && above.length < 2;) {
      const bigger = await objectiveOf(ctx, up);
      if (!bigger.ok) break;
      above.push(brief(bigger.record));
      up = partsOf(bigger.record).parent;
    }
    const under = await smallerOf(ctx, ready.record.record_id);
    if (!under.ok) return under.result;
    const tasks = await tasksOf(ctx, o.project!);
    if (!tasks.ok) return tasks.result;
    const checked = await data(ctx, "fabrik_hold_objective", { p_record: ready.record.record_id, p_run: held.data.run });
    if (!checked.ok) return checked.result;
    const open = tasks.data.filter((t) => OPEN_STATES.includes(t.payload?.state)), others = new Set<string>(checked.data.others);
    return answer({
      run: held.data.run, held_until: checked.data.held_until, objective: whole(ready.record), part_of: above, smaller: under.items.map(brief),
      tasks: open.filter((t) => !others.has(t.record_id)).map(item), others_tasks: open.filter((t) => others.has(t.record_id)).map(item), ...(await constitutionInForce(ctx)),
    });
  },
});

const approach = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).describe("A short id, such as invoice-sooner. The id of one already there changes it."),
  what: z.string().trim().min(1).max(500).optional().describe("What is being tried."),
  why: z.string().trim().min(1).max(1000).optional().describe("Why it should help, from what was found."),
  state: z.enum(["trying", "kept", "dropped"]).optional().describe("trying while it runs, kept when it helped, dropped when it didn't."),
  result: z.string().max(1000).optional().describe("What it did. Needed for kept and dropped."),
});

const NOT_ACHIEVED = "Only an achieved objective is marked as reported.";

const objectiveNote = tool({
  name: "objective_note",
  description: "Write down where an objective stands, so the next conversation carries on from here. It needs no approval while the objective is the person's. " +
    "Give run from objective_work and only what changed. Save after each thing you learn or finish, never only at the end. " +
    "needs_you replaces the list of what the person is needed for, and an empty list clears it. waiting needs look_again, stuck needs needs_you, " +
    "and achieved needs achieved_when to have been agreed, an outcome, and progress that shows it. " +
    "When you have told the person it was achieved, call it with objective and reported true alone, which needs no run. Answers the objective as saved.",
  input: z.object({
    objective: z.string().min(1).describe(WHICH),
    run: z.string().uuid().optional().describe("The run objective_work gave."),
    understanding: z.string().max(6000).optional().describe("What you now understand about why things are as they are, with where each fact came from. Replaces what was there."),
    approaches: z.array(approach).max(10).optional().describe("Approaches to add or change."),
    progress: z.string().trim().min(1).max(500).optional().describe("Where the result stands today, with the figure and where it was read, such as Debtor days are 47, from the invoices to 28 February."),
    needs_you: z.array(z.string().trim().min(1).max(500)).max(10).optional().describe("Each thing the person must decide, approve or do."),
    state: z.enum(["working", "waiting", "stuck", "achieved"]).optional().describe("waiting when nothing can be done until look_again. stuck when nothing can go on without the person."),
    look_again: DATE.nullable().optional().describe("The date to look again, such as 2027-02-01."),
    outcome: z.string().max(4000).optional().describe("What was achieved, what made the difference, and what else could explain it."),
    reported: z.boolean().optional().describe("true once the person has been told the outcome."),
    finished: z.boolean().optional().describe("true when this conversation stops work on it, so another can start at once."),
    reason: z.string().min(1).optional().describe("Why this is saved. It is kept with the version."),
  }),
  run: async (ctx, a) => {
    const found = await objectiveOf(ctx, a.objective);
    if (!found.ok) return found.result;
    const id = found.record.record_id as string, reason = reasonOf(a.reason, "objective_note");
    const { objective: _o, run, reported, finished, reason: _r, ...work } = a;
    const working = Object.values(work).some((v) => v !== undefined);
    const closed = partsOf(found.record).state === "achieved";
    if (reported === true && !working && closed) {
      const told = await keep(ctx, id, reason, (r) => partsOf(r).state === "achieved" ? { objective: { ...partsOf(r), reported: true } } : NOT_ACHIEVED);
      return told.ok ? answer(whole(told.record)) : told.result;
    }
    if (reported === true && a.state !== "achieved") return refused(NOT_ACHIEVED);
    if (!run) return refused("Give run, from objective_work. Only reported true is saved without it.");
    const held = await data(ctx, "fabrik_hold_objective", { p_record: id, p_run: run });
    if (!held.ok) return held.result;
    let saved = found.record;
    if (working || reported !== undefined) {
      const done = await keep(ctx, id, reason, (r) => {
        const was = partsOf(r);
        if (!OPEN_OBJECTIVES.includes(was.state)) return `"${r.title}" is ${was.state}, so no work is saved on it. The person starts it again with objective_save and stopped false.`;
        const approaches = [...was.approaches];
        for (const one of a.approaches ?? []) {
          const at = approaches.findIndex((x) => x.id === one.id);
          if (at < 0 && (!one.what || !one.why)) return `The approach ${one.id} is new, so it needs what and why.`;
          const next = { state: "trying", result: "", ...(at < 0 ? {} : approaches[at]), ...Object.fromEntries(Object.entries(one).filter(([, v]) => v !== undefined)) } as Approach;
          if (at < 0) approaches.push(next); else approaches[at] = next;
        }
        if (approaches.length > APPROACHES) return `An objective holds ${APPROACHES} approaches. Change one of them, or set a smaller objective for the new one.`;
        const progress = a.progress ? [...was.progress, { on: today(), says: a.progress }] : was.progress;
        const state = a.state ?? was.state;
        return { objective: {
          ...was, state, approaches, progress: progress.length > PROGRESS ? [progress[0], ...progress.slice(1 - PROGRESS)] : progress,
          look_again: a.look_again !== undefined ? a.look_again : state === was.state ? was.look_again : null,
          ...(a.understanding !== undefined ? { understanding: a.understanding } : {}),
          ...(a.needs_you !== undefined ? { needs_you: a.needs_you } : state === "achieved" ? { needs_you: [] } : {}),
          ...(a.outcome !== undefined ? { outcome: a.outcome } : {}),
          ...(reported !== undefined ? { reported } : {}),
        } };
      });
      if (!done.ok) return done.result;
      saved = done.record;
    }
    if (finished || partsOf(saved).state === "achieved") {
      const left = await data(ctx, "fabrik_leave_objective", { p_record: id, p_run: run });
      if (!left.ok) return left.result;
    }
    return answer(whole(saved));
  },
});

export const OBJECTIVES_TOOLS: Tool[] = [constitutionGet, constitutionSave, objectiveSave, objectiveList, objectiveWork, objectiveNote];
