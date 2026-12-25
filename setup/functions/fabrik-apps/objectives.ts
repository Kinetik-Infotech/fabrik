import { z } from "npm:zod@4.3.6";
import { answer, type Ctx, refused, type Tool, tool } from "./tool.ts";
import { data, GENERAL, reasonOf } from "./ported.ts";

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
  return { constitution: { record_id: found.record_id, version_number: found.version_number, purpose: found.purpose, boundaries: found.boundaries, autonomy: found.autonomy } };
}

const constitutionGet = tool({
  name: "constitution_get",
  description: "Read the business's constitution, its one record of purpose and limits, and who owns fabrik here. Every person reads it. " +
    "Answers constitution, null while none is in force, else record_id, version_number, title, saved_at, purpose, boundaries (each with id and text) " +
    "and autonomy: for each action, ask or allowed. Treat each boundary as a refusal, and ask the person before any action that is ask. " +
    "It also answers owner: name, since and you, true when the signed-in person is the owner, or null while no owner is named. " +
    "get_record with record_id reads the risk accepted, the capital and the review limits, for a person who reads General's decisions.",
  input: z.object({}),
  run: async (ctx) => {
    const found = await data(ctx, "fabrik_constitution");
    if (!found.ok) return found.result;
    const owner = await data(ctx, "fabrik_get_owner");
    if (!owner.ok) return owner.result;
    return answer({ constitution: found.data ?? null, owner: owner.data ?? null });
  },
});

const boundary = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/).optional().describe("The boundary's short id, such as no-credit. Keep the id a boundary already has. One is made when left out."),
  text: z.string().trim().min(1).max(500).describe("The limit, in the owner's words, such as Never sell on credit."),
});

export function withIds(given: { id?: string; text: string }[]): { id: string; text: string }[] {
  const used = new Set(given.map((b) => b.id).filter((id): id is string => id !== undefined));
  let n = 0;
  return given.map((b) => {
    if (b.id !== undefined) return { id: b.id, text: b.text };
    do n += 1; while (used.has(`b${n}`));
    used.add(`b${n}`);
    return { id: `b${n}`, text: b.text };
  });
}

const constitutionSave = tool({
  name: "constitution_save",
  description: "Save the business's constitution as its owner: the purpose, the boundaries, the risk accepted, the capital available and what fabrik may do " +
    "without asking. A project has one constitution, a decision record in General titled Constitution: <business name>. Only the owner saves it, " +
    "and fabrik refuses anyone else. The first save needs name and purpose. A later save changes only the parts given and keeps the rest; " +
    "boundaries, when given, replaces the whole list. autonomy sets create_task alone: fabrik always asks before it sends, pays, books, buys, " +
    "accepts terms or deletes. Show the owner the whole constitution with preview true and wait for their approval before saving. " +
    "Without preview the answer is the saved version.",
  input: z.object({
    name: z.string().trim().min(1).max(200).optional().describe("The business's name, for the title of a first save, or to retitle the constitution."),
    purpose: z.string().trim().min(1).max(4000).optional().describe("What the business is for, in the owner's words."),
    boundaries: z.array(boundary).max(20).optional().describe("The limits fabrik never crosses, at most 20. Replaces the whole list."),
    risk: z.string().max(2000).optional().describe("The risk the owner accepts, in their words."),
    capital: z.object({
      amount: z.number().min(0).describe("How much is available."),
      currency: z.string().regex(/^[A-Z]{3}$/).describe("The currency's three-letter code, such as GBP."),
      period: z.enum(["month", "quarter", "year", "total"]).describe("What the amount covers: a month, a quarter, a year, or total for one sum."),
    }).nullable().optional().describe("The capital available, or null for none stated."),
    autonomy: z.object({ create_task: z.enum(["ask", "allowed"]).describe("allowed lets fabrik add a task for an approved proposal without asking again.") })
      .optional().describe("What fabrik may do without asking. Only create_task can be allowed."),
    review: z.object({
      proposals_per_objective: z.number().int().min(1).max(3).optional().describe("How many proposals one review of an objective may save, 1 to 3."),
      open_proposals: z.number().int().min(1).max(50).optional().describe("How many proposals may wait for a decision at once, 1 to 50."),
    }).optional().describe("Limits on reviews of objectives."),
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
      ...(a.boundaries !== undefined ? { boundaries: withIds(a.boundaries) } : {}),
      ...(a.risk !== undefined ? { risk: a.risk } : {}),
      ...(a.capital !== undefined ? { capital: a.capital } : {}),
      ...(a.autonomy !== undefined ? { autonomy: { ...(was.autonomy as Record<string, unknown>), ...a.autonomy } } : {}),
      ...(a.review !== undefined ? { review: { ...(was.review as Record<string, unknown>), ...a.review } } : {}),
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

export const OBJECTIVES_TOOLS: Tool[] = [constitutionGet, constitutionSave];
