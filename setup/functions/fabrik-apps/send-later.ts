import postgres from "npm:postgres@3.4.9";
import { createHash } from "node:crypto";
import { z } from "npm:zod@4.3.6";
import { accountName, postArgs, type PostArgs, type PostContent, postContent, postFacts, postTitle, replacedFiles } from "./social.ts";
import { appTool, cardUri, doneBox } from "./cards.ts";
import { issuePass, passHolds } from "./connections.ts";
import { ADDRESS, mailboxArg, mailboxRow, Refusal, type Settings } from "./mail.ts";
import { bodyArg, MAX_RECIPIENTS, recipients, signed, subjectArg } from "./mail-send.ts";
import { answer, call, type Ctx, refused, type Result, type Tool, tool } from "./tool.ts";
import { wallClock } from "../_shared/ical/calendar.ts";
import { normaliseInstant, validateTimezone } from "../_shared/ical/instant.ts";

const MINUTE = 60_000;
const SOONEST = 2 * MINUTE;
const FURTHEST = 60 * 24 * 60 * MINUTE;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHOW_AGAIN = "Show the card again with show_send_later.";
export const NEEDS_UPDATE = "This fabrik project needs an update before it sends anything later. An administrator asks for it in Claude Code: update fabrik.";

const emailFields = {
  mailbox: mailboxArg,
  to: recipients("The recipients"), cc: recipients("Copied to"), bcc: recipients("Blind copied to: the other recipients do not see these"),
  subject: subjectArg, body: bodyArg,
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "A local date and time, such as 2026-05-04T09:00")
    .describe("When it goes, as the local date and time in zone, such as 2026-05-04T09:00. At least 2 minutes and at most 60 days ahead."),
  zone: z.string().min(1).max(64).describe("The person's time zone, such as Europe/London."),
  repeat: z.enum(["once", "daily", "weekly", "monthly"]).optional().describe("once when left out. The person approves each one of a repeating email before it goes."),
  replaces: z.string().regex(UUID).optional().describe("The send_id, from send_later_list, of one still waiting that this one takes the place of. It is cancelled once the person approves this one."),
};
const emailArgs = z.object(emailFields);
type EmailArgs = z.infer<typeof emailArgs>;
const showArgs = emailArgs.extend({
  subject: subjectArg.optional(), body: bodyArg.optional(),
  at: emailFields.at.optional().describe(`${emailFields.at.description} A post may leave it out, to go now.`),
  post: postArgs.optional().describe("A social media post, in place of an email: leave out mailbox, to, cc, bcc, subject and body."),
});
type ShowArgs = z.infer<typeof showArgs>;
type Prepared = { content: Record<string, unknown>; run_at: string | null; repeat: string; replaces: string | null; shown: string; signed_text: string };
type PreparedPost = Prepared & { content: PostContent };

let sql: ReturnType<typeof postgres> | undefined;
const db = () => sql ??= postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "fabrik-apps send-later" } });

const missing = (problem: string) => /could not find the function|function .* does not exist/i.test(problem);
const problemOf = (r: Result) => r.content[0]?.text ?? "";

async function listed(ctx: Ctx, id?: string): Promise<Result> {
  const r = await call(ctx, "fabrik_send_later_list", id ? { p_send_id: id } : {});
  return r.isError && missing(problemOf(r)) ? refused(NEEDS_UPDATE) : r;
}

const shownAs = (content: unknown, run_at: string | null, repeat: string, replaces: string | null) =>
  createHash("sha256").update(JSON.stringify([content, run_at, repeat, replaces])).digest("hex");

function emailOf(a: ShowArgs): EmailArgs | string {
  const { post: _post, subject, body, at, ...rest } = a;
  if (subject === undefined || body === undefined || at === undefined) return "Give the email's subject, body and at, or a social media post, in post.";
  return { ...rest, subject, body, at };
}

function prepare(row: Settings, a: EmailArgs): Prepared | string {
  if (!row.smtp_host) return `The mailbox ${row.name} has no SMTP host, so it drafts but does not send. Set it up again with one.`;
  if (!row.address || !ADDRESS.test(row.address)) return `The mailbox ${row.name} has no From address. Set it up again on the mail setup card.`;
  const to = a.to ?? [], cc = a.cc ?? [], bcc = a.bcc ?? [], count = to.length + cc.length + bcc.length;
  if (!count) return "Give at least one recipient, in to, cc or bcc.";
  if (count > MAX_RECIPIENTS) return `A message goes to ${MAX_RECIPIENTS} recipients at most.`;
  let run_at: string, signed_text: string;
  try {
    validateTimezone(a.zone);
    run_at = normaliseInstant(`${a.at}:00`, a.zone);
  } catch { return "Give at as a real local date and time, and zone as a time zone such as Europe/London."; }
  try { signed_text = signed(a.body, row).text; }
  catch (error) { return error instanceof Refusal ? error.message : "The mailbox's signature could not be read."; }
  const content = { kind: "email", mailbox: row.name, from: row.address, to, cc, bcc, subject: a.subject, text: a.body, zone: a.zone,
    signature: row.signature ?? null, signature_html: row.signature_html ?? null };
  const repeat = a.repeat ?? "once", replaces = a.replaces?.toLowerCase() ?? null;
  return { content, run_at, repeat, replaces, shown: shownAs(content, run_at, repeat, replaces), signed_text };
}

async function preparePost(ctx: Ctx, a: ShowArgs & { post: PostArgs }, given: { account_name: string; card: string }, now = false): Promise<PreparedPost | string> {
  if ([a.mailbox, a.subject, a.body, ...(a.to ?? []), ...(a.cc ?? []), ...(a.bcc ?? [])].some((x) => x !== undefined)) return "Give an email or a post, not both.";
  let run_at: string | null = null;
  try {
    validateTimezone(a.zone);
    if (a.at && !now) run_at = normaliseInstant(`${a.at}:00`, a.zone);
  } catch { return "Give at as a real local date and time, and zone as a time zone such as Europe/London."; }
  const content = await postContent(ctx, a.post, { ...given, zone: a.zone });
  if (typeof content === "string") return content;
  const repeat = now ? "once" : a.repeat ?? "once", replaces = a.replaces?.toLowerCase() ?? null;
  return { content, run_at, repeat, replaces, shown: shownAs(content, run_at, repeat, replaces), signed_text: content.caption };
}

const passName = (p: Prepared) => `send-later:${p.shown}`;

function tooSoonOrFar(run_at: string | null, soonest: number, now = Date.now()): string | null {
  if (run_at === null) return null;
  const ahead = Date.parse(run_at) - now;
  if (ahead <= 0) return "That time has passed. Choose a later one.";
  if (ahead < soonest) return "The time is at least 2 minutes ahead. Choose a later one.";
  return ahead > FURTHEST ? "The time is at most 60 days ahead. Choose a nearer one." : null;
}

const drawn = (p: Prepared, a: EmailArgs) => ({
  mailbox: p.content.mailbox, from: p.content.from, to: a.to ?? [], cc: a.cc ?? [], bcc: a.bcc ?? [], subject: a.subject, text: p.signed_text,
  run_at: p.run_at, zone: a.zone, repeat: p.repeat,
});

const drawnPost = (p: PreparedPost, replaced?: string[]) => ({ kind: "post", facts: postFacts(p.content, replaced), subject: postTitle(p.content), text: p.content.caption, run_at: p.run_at, zone: p.content.zone, repeat: p.repeat });

const DONE = doneBox("show_send_later", "Press Done when you have chosen on the card.");

const showSendLater = tool({
  name: "show_send_later",
  description: "Show the send-later card for one email the person asks to send at a later time, or one social media post, now or later. An email's card shows its From address, " +
    "every recipient, the subject, the whole text with the mailbox's signature, and the time. A post's shows the account, the kind of post, the caption, the files and the time, with Post now. " +
    "Only the person's press of Approve or Post now on the card schedules it, so an approval in the chat does not. " +
    "It goes from the project itself at that time, with this computer off. An email takes no attachment and no invitation: for one of those, save a draft. " +
    "To change one still waiting, call this again with its send_id in replaces. For an email that goes now, use mail_draft and mail_draft_send. " +
    "Administrators only. " + DONE,
  input: showArgs,
  meta: { ui: { resourceUri: cardUri("send-later") } },
  run: async (ctx, a) => {
    const have = await listed(ctx, a.replaces);
    if (have.isError) return have;
    if (a.replaces) {
      const [old] = (have.structuredContent?.items ?? []) as { state: string }[];
      if (!old) return refused("The person has nothing waiting to go with that send_id. send_later_list gives them.");
      if (!["to_approve", "waiting"].includes(old.state)) return refused(`It is ${old.state} already, so it is not changed.`);
    }
    if (a.post) return await showPost(ctx, { ...a, post: a.post });
    const email = emailOf(a);
    if (typeof email === "string") return refused(email);
    const row = await mailboxRow(ctx, email.mailbox);
    if ("content" in row) return row;
    const p = prepare(row, email);
    if (typeof p === "string") return refused(p);
    const wrong = tooSoonOrFar(p.run_at, SOONEST);
    if (wrong) return refused(wrong);
    const pass = await issuePass(ctx.person, Date.now(), passName(p));
    if (!pass) return refused("fabrik couldn't confirm your sign-in. Sign in again, then try again.");
    return {
      _meta: { pass },
      content: [{ type: "text", text: `The send-later card is shown. Nothing is scheduled until the person presses Approve on it. ${DONE}` }],
      structuredContent: { card: "send-later", ...drawn(p, email), args: { ...email, mailbox: row.name } },
    };
  },
});

async function showPost(ctx: Ctx, a: ShowArgs & { post: PostArgs }): Promise<Result> {
  const repeats = (a.repeat ?? "once") !== "once";
  if (repeats && !a.at) return refused("A repeating post needs the time of its first one, in at.");
  const account = await accountName(ctx, a.post);
  if ("problem" in account) return account.problem;
  const given = { account_name: account.name, card: crypto.randomUUID() };
  const [later, now] = [a.at ? await preparePost(ctx, a, given) : null, repeats ? null : await preparePost(ctx, a, given, true)];
  if (typeof later === "string") return refused(later);
  if (typeof now === "string") return refused(now);
  const wrong = later && tooSoonOrFar(later.run_at, SOONEST);
  if (wrong) return refused(wrong);
  const [pass, pass_now] = [later && await issuePass(ctx.person, Date.now(), passName(later)), now && await issuePass(ctx.person, Date.now(), passName(now))];
  if (now && !pass_now || later && !pass) return refused("fabrik couldn't confirm your sign-in. Sign in again, then try again.");
  return {
    _meta: { ...(pass ? { pass } : {}), ...(pass_now ? { pass_now } : {}) },
    content: [{ type: "text", text: `The send-later card is shown with the post. Nothing is posted until the person presses ${[later && "Approve", now && "Post now"].filter(Boolean).join(" or ")} on it. ${DONE}` }],
    structuredContent: { card: "send-later", ...drawnPost((later ?? now)!), args: { ...a, ...given } },
  };
}

function approvedAlready(p: Prepared, saved: { state: string; run_at: string }): string | null {
  if (p.content.kind !== "post") return null;
  if (saved.state === "failed") return `This card's post was approved already, and it did not go out as approved. Its task on the home card says why. ${SHOW_AGAIN}`;
  const kept = Date.parse(saved.run_at);
  if (p.run_at === null) return kept > Date.now() + MINUTE ? "This card's post is approved already, for its own time. To post it now, cancel it on the home card, then ask for the card again." : null;
  return kept === Date.parse(p.run_at) ? null : "Post now was pressed for this card's post already, so it is not scheduled again.";
}

async function schedule(ctx: Ctx, p: Prepared, again = false): Promise<Result> {
  try {
    const saved = await db().begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: ctx.person, role: "authenticated", aal: ctx.aal ?? "aal1" })}, true)`;
      const [row] = await tx`select fabrik.fabrik_send_later(${JSON.stringify(p.content)}::text::jsonb, ${p.run_at}::text::timestamptz, ${p.repeat}, ${p.replaces}::uuid) as r`;
      return row.r;
    });
    if (saved?.refused === true) return refused(String(saved.problem ?? "fabrik refused it."));
    const already = approvedAlready(p, saved);
    if (already) return refused(already);
    if (p.run_at === null) await db()`select fabrik_private.send_later_dispatch()`.catch(() => console.error("send_later_save could not start the post at once"));
    return { content: [{ type: "text", text: "Approved." }], structuredContent: saved };
  } catch (err) {
    const e = err as { code?: string; message?: string };
    if (e.code === "42883") return refused(NEEDS_UPDATE);
    if (e.code === "23505" && !again) return await schedule(ctx, p, true);
    if (e.code === "22023" || e.code === "42501") return refused(`${String(e.message).replace(/\.?\s*$/, ".")} Nothing was scheduled.`);
    console.error("send_later_save failed:", e.code ?? "no code");
    return refused("fabrik could not save it. Nothing was scheduled. Try again.");
  }
}

const sendLaterSave = appTool(["send-later", "home"], {
  name: "send_later_save",
  description: "Schedule the email or post the person approved by pressing Approve or Post now on the send-later card or the home card, with the pass that card was given for exactly that, its time and repeat.",
  input: showArgs.extend({ pass: z.string().optional(), now: z.boolean().optional(), account_name: z.string().max(200).optional(), card: z.string().regex(UUID).optional() }),
  run: async (ctx, { pass, now, account_name = "", card = "", ...a }) => {
    let p: Prepared | string;
    if (a.post) p = await preparePost(ctx, { ...a, post: a.post }, { account_name, card }, now === true);
    else {
      const email = emailOf(a);
      if (typeof email === "string") return refused(email);
      const row = await mailboxRow(ctx, email.mailbox);
      if ("content" in row) return row;
      p = prepare(row, email);
    }
    if (typeof p === "string") return refused(p);
    if (!await passHolds(pass, ctx.person, Date.now(), passName(p))) {
      return refused(a.post
        ? `Only a press of Approve or Post now, within 15 minutes, on the card that shows this post and these files schedules it. Nothing was scheduled. ${SHOW_AGAIN}`
        : `Only a press of Approve, within 15 minutes, on the card that shows this email schedules it. Nothing was scheduled. ${SHOW_AGAIN}`);
    }
    const wrong = tooSoonOrFar(p.run_at, 0);
    if (wrong) return refused(`${wrong} Nothing was scheduled.`);
    return await schedule(ctx, p);
  },
});

const sendLaterCancel = appTool(["send-later", "home"], {
  name: "send_later_cancel",
  description: "Cancel an email or post the person approved to go later, or a repeating one's next one, before it goes. The home card's Cancel calls it.",
  input: z.object({ send_id: z.string().regex(UUID) }),
  run: (ctx, { send_id }) => call(ctx, "fabrik_send_later_cancel", { p_send_id: send_id }),
});

type Item = { kind?: string; send_id: string; state: string; run_at: string; repeat: string; mailbox: string; from: string; to: string[]; cc: string[]; bcc: string[]; subject: string; text?: string; zone: string };

async function openPost(ctx: Ctx, item: Item & PostContent): Promise<Result> {
  const file = ({ version: _version, ...f }: PostContent["files"][number]) => f;
  const a = { at: wallClock(item.run_at, item.zone, false).slice(0, 16), zone: item.zone, repeat: item.repeat as ShowArgs["repeat"], replaces: item.send_id,
    post: postArgs.parse({ network: item.network, account: item.account, action: item.action, caption: item.caption, params: item.params, files: item.files.map(file), cover: item.cover ? file(item.cover) : undefined }) };
  const given = { account_name: item.account_name, card: crypto.randomUUID() };
  const p = await preparePost(ctx, a, given);
  if (typeof p === "string") return refused(p);
  const wrong = tooSoonOrFar(p.run_at, 0);
  if (wrong) return refused(wrong);
  const pass = await issuePass(ctx.person, Date.now(), passName(p));
  return { ...answer({ send_id: item.send_id, ...drawnPost(p, replacedFiles(p.content, item)), args: { ...a, ...given } }), ...(pass ? { _meta: { pass } } : {}) };
}

const sendLaterOpen = appTool(["home"], {
  name: "send_later_open",
  description: "Read a repeating email's or post's next one, for the home card, with its whole text, and the pass that approves it.",
  input: z.object({ send_id: z.string().regex(UUID) }),
  run: async (ctx, { send_id }) => {
    const have = await listed(ctx, send_id);
    if (have.isError) return have;
    const [item] = (have.structuredContent?.items ?? []) as Item[];
    if (!item) return refused("Nothing waits to go with that id.");
    if (item.state !== "to_approve") return refused(`It is ${item.state} already.`);
    if (item.kind === "post") return await openPost(ctx, item as unknown as Item & PostContent);
    const row = await mailboxRow(ctx, item.mailbox);
    if ("content" in row) return row;
    const args = emailArgs.parse({ mailbox: item.mailbox, to: item.to, cc: item.cc, bcc: item.bcc, subject: item.subject, body: item.text ?? "",
      at: wallClock(item.run_at, item.zone, false).slice(0, 16), zone: item.zone, repeat: item.repeat, replaces: item.send_id });
    const p = prepare(row, args);
    if (typeof p === "string") return refused(p);
    const wrong = tooSoonOrFar(p.run_at, 0);
    if (wrong) return refused(wrong);
    const pass = await issuePass(ctx.person, Date.now(), passName(p));
    return { ...answer({ send_id, ...drawn(p, args), args }), ...(pass ? { _meta: { pass } } : {}) };
  },
});

const sendLaterList = tool({
  name: "send_later_list",
  description: "List what the person has approved to go later: what waits, soonest first, then what failed in the past 7 days, 20 at most. Each gives its send_id, " +
    "kind, state, run_at, repeat and zone, and, for one that failed, the problem. An email gives its mailbox, from, to, cc, bcc and subject, and a post its network, account, action, " +
    "files and the start of its caption. One with booking came from a booking page, which the person approved once for every booking: booking is visitor for a confirmation, or owner for the email about it. A state of to_approve is a repeating one's next one, which goes only once the person approves it on the home card. The person cancels one on the home card, show_home. Administrators only.",
  input: z.object({}),
  run: (ctx) => listed(ctx),
});

export type Waiting = { items: { send_id: string; state: string; run_at: string; zone: string; repeat: string; subject: string; past: boolean }[]; more: boolean };

export async function waitingToGo(ctx: Ctx, now = Date.now()): Promise<Waiting | null> {
  const { data, error } = await ctx.fabrik.rpc("fabrik_send_later_list", {});
  if (error || !Array.isArray(data?.items)) return null;
  const items = (data.items as Item[]).filter((x) => x.state !== "failed")
    .map((x) => ({ send_id: x.send_id, state: x.state, run_at: x.run_at, zone: x.zone, repeat: x.repeat, subject: x.kind === "post" ? postTitle(x as unknown as PostContent) : x.subject, past: Date.parse(x.run_at) <= now }));
  return items.length ? { items, more: data.more === true && items.length === data.items.length } : null;
}

export const SEND_LATER_TOOLS: Tool[] = [showSendLater, sendLaterSave, sendLaterCancel, sendLaterOpen, sendLaterList];
