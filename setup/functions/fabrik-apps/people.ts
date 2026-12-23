import postgres from "npm:postgres@3.4.9";
import { z } from "npm:zod@4.3.6";
import { type Ctx, refused, type Result, type Tool, tool } from "./tool.ts";
import { appTool, cardUri, doneBox } from "./cards.ts";
import { issuePass, passHolds } from "./connections.ts";

const CARD = "add-person";
export const CARD_ONLY = "Only the Add person card adds a person, and this one has expired. Show the Add person card again.";
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
export const FABRIK = "node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs";
export const NEEDS = ["The Claude desktop app, signed in to their Claude account: https://claude.com/download"];
export const MARKETPLACE = "Kinetik-Infotech/fabrik";
export const INSTALL = ["claude plugin marketplace add Kinetik-Infotech/fabrik", "claude plugin marketplace update fabrik", "claude plugin install fabrik@fabrik"];
export const JOINING = "https://github.com/Kinetik-Infotech/fabrik/blob/main/docs/guides/20-joining-fabrik.md";

export function joinPrompt(values: string): string {
  return `Join fabrik for me. Install the latest fabrik plugin from the ${MARKETPLACE} marketplace, then follow its join skill, with these setup values: ${values}`;
}

export function invitation(name: string, values: string, firstPassword: boolean): string {
  const first = name.trim().split(/\s+/)[0] || name;
  return `Hi ${first},\n\nYou've been added to our fabrik, the knowledge base we use with Claude. It takes about 10 minutes to join, on a Mac, Windows or Linux computer:\n\n` +
    "1. Install the Claude desktop app from https://claude.com/download, and sign in.\n" +
    "2. Open its Code tab, and start a session in your home folder.\n" +
    "3. Paste this prompt, and send it:\n\n" +
    `${joinPrompt(values)}\n\n` +
    "Claude installs what you need. It opens a terminal tab where you type your passwords, never in the chat.\n\n" +
    "If you get stuck, ask Claude in the same session.\n\n" +
    (firstPassword ? "I'll give you your first password separately." : "Sign in with the password you already have.");
}

let sql: ReturnType<typeof postgres> | null = null;
const db = () => sql ??= postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, onnotice: () => {}, connection: { application_name: "fabrik-apps people" } });

export function setupValues(email: string, firstPassword: boolean): string {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const key = Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  return `--email ${email} --url ${url} --key ${key}${firstPassword ? " --new-password" : ""}`;
}

export function setupCommand(email: string, firstPassword: boolean): string {
  return `${FABRIK} setup ${setupValues(email, firstPassword)}`;
}

const input = {
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().max(320),
  access: z.enum(["staff", "administrator"]),
  template: z.string().trim().max(63).optional(),
};
type Asked = { name: string; email: string; access: "staff" | "administrator"; template?: string };

type Found = { email: string; template: string | null; auth?: { id: string; signedIn: boolean }; actor?: { name: string; access: string } };

const said = (e: unknown) => String((e as Error)?.message ?? "fabrik couldn't finish that.");

async function find(ctx: Ctx, a: Asked): Promise<Found | string> {
  if (!ctx.person) return "fabrik couldn't confirm your sign-in. Sign in again, then try again.";
  const email = a.email.toLowerCase();
  if (!EMAIL.test(email)) return `${a.email || "That"} isn't an email address fabrik takes.`;
  const template = a.access === "staff" && a.template ? a.template.toLowerCase() : null;
  try {
    await db()`select fabrik_private.person_adder(${ctx.person}::uuid, ${ctx.aal ?? "aal1"}) as id`;
    if (template === "administrator") return "The administrator template is for an administrator. Add the person as an administrator instead.";
    if (template !== null && !(await db()`select 1 from fabrik.access_template where code = ${template}`).length) {
      return `There is no access template ${template}. fabrik_get_access_templates lists them.`;
    }
    const [user] = await db()`select id::text, last_sign_in_at from auth.users where lower(email) = ${email}`;
    if (!user) return { email, template };
    const [actor] = await db()`select display_name, authority_class, actor_kind, enabled from fabrik.actor where auth_user_id = ${user.id}::uuid`;
    if (actor && actor.actor_kind !== "human") return `${email} is the sign-in of an agent in fabrik, not of a person. Nothing was changed.`;
    if (actor && !actor.enabled) return `${actor.display_name} is in fabrik, but their access is turned off. Nothing was changed.`;
    if (!actor && user.last_sign_in_at !== null) {
      return `${email} has a Supabase sign-in that isn't anyone's in fabrik, and it has been used, so fabrik won't give it to ${a.name}. ` +
        "Check who made it. To go on, delete it in the Supabase dashboard, under Authentication, then Users, and add them again.";
    }
    return { email, template, auth: { id: user.id, signedIn: user.last_sign_in_at !== null }, ...(actor ? { actor: { name: actor.display_name, access: actor.authority_class } } : {}) };
  } catch (e) {
    return said(e);
  }
}

const accessWords = (access: string) => access === "administrator" ? "an administrator" : "staff";

function steps(a: Asked, f: Found): string[] {
  const out: string[] = [];
  if (f.actor) out.push(`${f.actor.name} is in fabrik already, as ${accessWords(f.actor.access)}. fabrik makes no second sign-in or person.`);
  else if (f.auth) out.push(`Use the Supabase sign-in that ${f.email} has already, and add ${a.name} to fabrik as ${accessWords(a.access === "staff" ? "restricted" : "administrator")}.`);
  else out.push(`Make a sign-in for ${f.email} in your Supabase project, and add ${a.name} to fabrik as ${accessWords(a.access === "staff" ? "restricted" : "administrator")}.`);
  if (!f.auth || !f.auth.signedIn) out.push("Set the first password you type or generate on the card. Give it to them yourself, apart from the message.");
  else out.push("Keep their password, since they have signed in before.");
  if (f.template && (!f.actor || f.actor.access === "restricted")) out.push(`Give them the grants of the ${f.template} access template that they don't hold yet.`);
  if (a.access === "administrator" && !f.actor) out.push("Give them no access template: an administrator reads and changes every scope.");
  if (a.access === "staff" && !f.template && !f.actor) out.push("Give them no grant yet, so they read no scope until an administrator gives them one.");
  return out;
}

const ADD_DONE = doneBox("show_add_person", "Tell me when you've pressed Add on the card.");

const showAddPerson = tool({
  name: "show_add_person",
  description: "Show the Add person card, as \"Adding a person\" in the `records` skill's `references/access.md` describes, for an administrator who asks to add " +
    "another person to fabrik. Give the person's name and email, and access: staff or administrator. For staff, template names the " +
    "access template whose grants they get, as fabrik_get_access_templates lists them; without one they get no grant. The card lists what fabrik will do. The administrator types or " +
    "generates the person's first password on the card and presses Add. Never ask for a password in the chat, never repeat one, and " +
    "never pass one here. Once Add is pressed, the card gives the message to send the person: install the Claude app, open its " +
    "Code tab, and paste one prompt. " + ADD_DONE,
  input: z.object(input),
  meta: { ui: { resourceUri: cardUri(CARD) } },
  run: async (ctx, a) => {
    const f = await find(ctx, a);
    if (typeof f === "string") return refused(f);
    const pass = await issuePass(ctx.person, Date.now(), CARD);
    const command = setupCommand(f.email, !f.auth?.signedIn);
    const will = steps(a, f);
    return {
      content: [{ type: "text", text: `The Add person card is shown. When the administrator presses Add, fabrik will:\n- ${will.join("\n- ")}\n\n` +
        `Once it's added, the card gives the one message to send ${a.name}: install the Claude app, open its Code tab, and paste one prompt, which holds their setup values. The first password goes apart from it.\n\n` +
        ADD_DONE }],
      structuredContent: { card: CARD, name: a.name, email: f.email, access: a.access, template: f.template, steps: will,
        password: !f.auth?.signedIn, existing: f.actor ?? null, needs: NEEDS, install: INSTALL, guide: JOINING, command, message: invitation(a.name, setupValues(f.email, !f.auth?.signedIn), !f.auth?.signedIn) },
      ...(pass ? { _meta: { pass } } : {}),
    };
  },
});

async function auth(method: string, path: string, body: unknown): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/admin/${path}`, {
    method, headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const parsed = await res.json().catch(() => ({}));
  return { ok: res.ok, body: parsed && typeof parsed === "object" ? parsed : {} };
}
const authProblem = (body: Record<string, unknown>) => String(body.msg ?? body.message ?? body.error_description ?? body.error ?? "Supabase Auth refused it.");

const personAdd = appTool([CARD], {
  name: "person_add",
  description: "Add a person to fabrik as the signed-in administrator, with their first password, for the Add person card.",
  input: z.object({ ...input, password: z.string().max(72).optional(), pass: z.string().optional() }),
  run: async (ctx, a): Promise<Result> => {
    if (!await passHolds(a.pass, ctx.person, Date.now(), CARD)) return refused(CARD_ONLY);
    const f = await find(ctx, a);
    if (typeof f === "string") return refused(f);
    const firstPassword = !f.auth?.signedIn;
    if (firstPassword && (a.password ?? "").length < 8) return refused("Type or generate a first password of at least 8 characters.");
    let authId = f.auth?.id;
    let password: "set" | "replaced" | "kept" = "kept";
    if (!authId) {
      const made = await auth("POST", "users", { email: f.email, password: a.password, email_confirm: true, user_metadata: { name: a.name } });
      if (!made.ok || typeof made.body.id !== "string") return refused(`Supabase Auth refused the new sign-in: ${authProblem(made.body)}`);
      authId = made.body.id;
      password = "set";
    } else if (firstPassword) {
      const changed = await auth("PUT", `users/${authId}`, { password: a.password, email_confirm: true });
      if (!changed.ok) return refused(`Supabase Auth refused the first password: ${authProblem(changed.body)}`);
      password = "replaced";
    }
    let added: Record<string, unknown>;
    try {
      const [row] = await db()`select fabrik_private.add_person(${ctx.person!}::uuid, ${ctx.aal ?? "aal1"}, ${authId}::uuid, ${a.name},
        ${a.access === "staff" ? "restricted" : "administrator"}, ${f.template}) as r`;
      added = row.r;
    } catch (e) {
      return refused(said(e));
    }
    const command = setupCommand(f.email, firstPassword);
    const message = invitation(String(added.name ?? a.name), setupValues(f.email, firstPassword), firstPassword);
    const done = { ...added, email: f.email, password, needs: NEEDS, install: INSTALL, guide: JOINING, command, message };
    const who = String(added.name);
    const line = added.added === true ? `${who} is added to fabrik.` : `${who} was in fabrik already, and no second person was made.`;
    const issued = Number(added.issued ?? 0);
    const grants = !added.template ? ""
      : issued === 0 ? ` They held every grant of the ${added.template} access template already.`
      : ` The ${added.template} access template gave them ${issued === 1 ? "1 grant" : `${issued} grants`}.`;
    return { content: [{ type: "text", text: `${line}${grants}\n\nThe message to send them:\n\n${message}` }], structuredContent: done };
  },
});

export const PEOPLE_TOOLS: Tool[] = [showAddPerson, personAdd];
