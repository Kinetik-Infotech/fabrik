import postgres from "npm:postgres@3.4.9";
import { z } from "npm:zod@4.3.6";
import { type Ctx, refused, type Result, type Tool, tool } from "./tool.ts";
import { appTool, cardUri, doneBox } from "./cards.ts";
import { issuePass, PASS_LIFE_MS, passFirstIssued, passHolds } from "./connections.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CARD = "login";
export const CARD_ONLY = "Only the Login card lists, opens and changes shared logins, and this one has expired. Show the Login card again.";
const passArg = z.string().optional();

// deno-lint-ignore no-explicit-any
function cardAnswer(data: any, said: (data: Record<string, unknown>) => string): Result {
  if (data && typeof data === "object" && data.refused === true) return refused(String(data.problem ?? "fabrik refused it."));
  return { content: [{ type: "text", text: said(data ?? {}) }], structuredContent: data ?? {} };
}

async function forCard(ctx: Ctx, fn: string, args: Record<string, unknown>, said: (data: Record<string, unknown>) => string): Promise<Result> {
  const { data, error } = await ctx.fabrik.rpc(fn, args);
  return error ? refused(error.message) : cardAnswer(data, said);
}

let sql: ReturnType<typeof postgres> | null = null;
const db = () => sql ??= postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "fabrik-apps logins" } });

// deno-lint-ignore no-explicit-any
async function asPerson(ctx: Ctx, call: (tx: any) => Promise<any>, said: (data: Record<string, unknown>) => string): Promise<Result> {
  if (!ctx.person) return refused("fabrik couldn't confirm your sign-in. Sign in again, then try again.");
  let data: unknown;
  try {
    data = await db().begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: ctx.person, role: "authenticated", aal: ctx.aal ?? "aal1" })}, true)`;
      return (await call(tx))[0]?.r ?? null;
    });
  } catch (error) {
    return refused(String((error as Error)?.message ?? "fabrik couldn't finish that."));
  }
  return cardAnswer(data, said);
}

const LOGINS_DONE = doneBox("show_logins", "Tell me when you've finished on the Login card.");

const showLogins = tool({
  name: "show_logins",
  description: "Show the Login card, as \"Shared logins\" in the `records` skill's `references/access.md` describes. The card lists the shared logins the signed-in person " +
    "may open, and shows a login's password to the person alone, with a copy button. An administrator adds a login, changes its password " +
    "and removes it on the card. A password is typed, generated and read on the card alone: never ask for one in the chat, never repeat one, " +
    "and never pass one here. After the card is shown: " + LOGINS_DONE,
  input: z.object({}),
  meta: { ui: { resourceUri: cardUri("login") } },
  run: async (ctx) => {
    const pass = await issuePass(ctx.person, Date.now(), CARD);
    return {
      content: [{ type: "text", text: "The Login card is shown. " + LOGINS_DONE }],
      structuredContent: { card: CARD },
      ...(pass ? { _meta: { pass } } : {}),
    };
  },
});

export const CARD_LIFE_MS = 12 * 60 * 60_000;
const loginPass = appTool(["login"], {
  name: "login_pass",
  description: "Give the Login card a new pass for one that still holds, so an open card keeps working past its pass's 15 minutes. Called by the Login card.",
  input: z.object({ pass: passArg }),
  run: async (ctx, { pass }) => {
    const now = Date.now(), first = await passFirstIssued(pass, ctx.person, now, CARD);
    if (first === null || now + PASS_LIFE_MS > first + CARD_LIFE_MS) return refused(CARD_ONLY);
    const fresh = await issuePass(ctx.person, now, CARD, first);
    if (!fresh) return refused(CARD_ONLY);
    return { content: [{ type: "text", text: "The Login card has a new pass." }], structuredContent: { pass: fresh } };
  },
});

const loginsList = appTool(["login"], {
  name: "logins_list",
  description: "List the shared logins the signed-in person may open, without passwords, for the Login card, and the " +
    "scopes the person keeps logins in: their own private scope, and for an administrator each enabled scope that is not private.",
  input: z.object({ pass: passArg }),
  run: async (ctx, { pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), CARD)) return refused(CARD_ONLY);
    const { data, error } = await ctx.fabrik.rpc("fabrik_find_logins", {});
    if (error) return refused(error.message);
    const administrator = data?.administrator === true;
    const scopes: { scope_id: string; name: string; private: boolean }[] = data?.scopes ?? [];
    const logins = data?.logins ?? [];
    return { content: [{ type: "text", text: `${logins.length} logins.` }], structuredContent: { administrator, logins, scopes } };
  },
});

const loginOpen = appTool(["login"], {
  name: "login_open",
  description: "Open one shared login as the signed-in person, with fabrik_open_login, for the Login card.",
  input: z.object({ login_id: z.string().regex(UUID), pass: passArg }),
  run: async (ctx, { login_id, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), CARD)) return refused(CARD_ONLY);
    return asPerson(ctx, (tx) => tx`select fabrik.fabrik_open_login(${login_id}) as r`, () => "The login is open on the card.");
  },
});

const loginSave = appTool(["login"], {
  name: "login_save",
  description: "Add a shared login, or change its password, as the signed-in administrator, with fabrik_save_login, for the Login card.",
  input: z.object({
    login_id: z.string().regex(UUID).optional(),
    scope: z.string().max(200).optional(),
    service: z.string().max(200).optional(),
    web_address: z.string().max(2000).optional(),
    username: z.string().max(320).optional(),
    notes: z.string().max(2000).optional(),
    password: z.string().min(1).max(256),
    pass: passArg,
  }),
  run: async (ctx, a) => {
    if (!await passHolds(a.pass, ctx.person, Date.now(), CARD)) return refused(CARD_ONLY);
    return asPerson(ctx, (tx) => tx`select fabrik.fabrik_save_login(${a.login_id ?? null}::uuid, ${a.scope ?? null}, ${a.service ?? null},
      ${a.web_address ?? null}, ${a.username ?? null}, ${a.notes ?? null}, ${a.password}) as r`, (d) => `The login is ${d.saved}.`);
  },
});

const loginRemove = appTool(["login"], {
  name: "login_remove",
  description: "Remove a shared login, with its passwords, as the signed-in administrator, with fabrik_remove_login, for the Login card.",
  input: z.object({ login_id: z.string().regex(UUID), pass: passArg }),
  run: async (ctx, { login_id, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), CARD)) return refused(CARD_ONLY);
    return forCard(ctx, "fabrik_remove_login", { p_login: login_id }, () => "The login is removed.");
  },
});

export const VAULT_ACTIONS = ["get", "save", "recovery_give", "recovery_new", "restore_ask", "restore_give", "restore_finish", "restore_cancel", "openers", "open", "save_login", "share", "drop_mine"] as const;
const vaultCall = appTool(["login"], {
  name: "vault_call",
  description: "One call to the password vault as the signed-in person, with fabrik_vault, for the Login card. It carries only locked data.",
  input: z.object({
    action: z.enum(VAULT_ACTIONS),
    args: z.record(z.string(), z.unknown()).optional(),
    pass: passArg,
  }),
  run: async (ctx, { action, args, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), CARD)) return refused(CARD_ONLY);
    const given = JSON.stringify(args ?? {});
    if (given.length > 200_000) return refused("That is more than the vault takes in one call.");
    return asPerson(ctx, async (tx) => {
      const got = await tx`select fabrik.fabrik_vault(${action}, (${given}::text)::jsonb) as r`;
      try {
        // deno-lint-ignore no-explicit-any
        await tx.savepoint(async (sp: any) => { await sp`select fabrik_private.vault_holder_task()`; });
      } catch (error) {
        console.error("fabrik-apps: the recovery key's open task was not kept:", (error as { code?: string })?.code ?? "error");
      }
      return got;
    }, () => "Done on the card.");
  },
});

export const LOGIN_TOOLS: Tool[] = [showLogins, loginPass, loginsList, loginOpen, loginSave, loginRemove, vaultCall];
