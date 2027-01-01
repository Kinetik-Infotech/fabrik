import { simpleParser } from "npm:mailparser@3.9.12";
import { Buffer } from "node:buffer";
import type { ImapFlow } from "npm:imapflow@2.12.1";
import { z } from "npm:zod@4.3.6";
import { call, type Ctx, refused, type Result, scopeOf, type Tool, tool } from "./tool.ts";
import { objectPath } from "./ported.ts";
import type { StoredEvent } from "../_shared/ical/calendar.ts";
import { invitationFor, writeCalendar } from "../_shared/ical/write.ts";
import {
  ADDRESS, examine, type Folder, folderPath, line, list, type Mailbox, mailboxArg, mailboxRow, MAX_MESSAGES,
  MESSAGE, onMailbox, Refusal, same, uidArg, uidValidityArg, using,
} from "./mail.ts";
import {
  afterSending, type Attachment, bare, compose, filed, fileInSent, MAX_RECIPIENTS, type Parent, send, unsafeSignature, why,
} from "../_shared/mail-out.ts";
export {
  crlf, htmlFromPlainText, MAX_RECIPIENTS, readSignature, signatureText, signed, typography, unsafeSignature, withoutBcc,
} from "../_shared/mail-out.ts";

export const MAX_ATTACHMENTS = 10;
export const ATTACHMENT_BYTES = 20 * 1024 * 1024;
const BODY_CHARS = 200_000;
const SIGNATURE_CHARS = 2000;
const SIGNATURE_HTML_CHARS = 50_000;


export const RECIPIENT = /^(?:[^\r\n<>,;"]{0,200}<[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+>|[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+)$/;
export const recipients = (what: string) => z.array(z.string().trim().regex(RECIPIENT, "An email address, or a name and an address in angle brackets"))
  .max(MAX_RECIPIENTS).optional().describe(`${what}: each an email address, such as ann@example.com, or Ann Lee <ann@example.com>.`);
// deno-lint-ignore no-control-regex
export const subjectArg = z.string().max(998).refine((s) => !/[\u0000-\u001F\u007F]/.test(s), { message: "A subject of one line" })
  .describe("The subject, one line.");
export const bodyArg = z.string().max(BODY_CHARS).describe(`The message's text, plain text, at most ${BODY_CHARS} characters, with no signature: the mailbox's signature is added under it.`);
const attachmentsArg = z.array(z.object({
  scope: z.string().min(1).describe("The file's scope, by its scope_id, code or name, from list_scopes."),
  path: z.string().min(1).describe("The file's path in the scope, as upload_file or search gives it."),
})).max(MAX_ATTACHMENTS).optional()
  .describe(`Files in fabrik scopes to attach, ${MAX_ATTACHMENTS} at most and ${ATTACHMENT_BYTES / 1024 / 1024} MB in all. Upload a file from the computer with upload_file first.`);
const parentArg = z.object({
  folder: z.enum(["inbox", "sent"]).describe("The folder the message replied to is in."),
  uid: uidArg, uid_validity: uidValidityArg,
});
const invitationArg = z.object({
  uid: z.string().min(1).max(500).describe("The event's uid, as calendar gives it."),
  calendar: z.string().min(1).optional().describe("The calendar that holds it, when the same uid is in more than one."),
  recurrence_id: z.string().min(8).max(40).optional().describe("Only this occurrence of a repeating event, as calendar gives it."),
  method: z.enum(["request", "cancel"]).optional().describe("request invites, or sends the event again after a change; cancel calls it off. request when left out."),
}).optional().describe("An event in one of fabrik's calendars to send as an invitation that calendars read, with Accept and Decline. " +
  "Its organizer must be this mailbox's From address. Each attendee's answer that reaches the mailbox is saved on the event.");
const messageFields = {
  to: recipients("The recipients"), cc: recipients("Copied to"), bcc: recipients("Blind copied to: the other recipients do not see these"),
  subject: subjectArg, body: bodyArg, attachments: attachmentsArg, invitation: invitationArg,
};
const APPROVAL = "Before calling it, show the person the From address, every recipient, the subject, the whole text and each attachment, " +
  "and call it only after their approval in the chat of exactly that. Administrators only.";

type Message = {
  to?: string[]; cc?: string[]; bcc?: string[]; subject: string; body: string;
  attachments?: { scope: string; path: string }[]; parent?: z.infer<typeof parentArg>; invitation?: z.infer<typeof invitationArg>;
};

async function invitationOf(ctx: Ctx, box: Mailbox, inv: NonNullable<Message["invitation"]>) {
  const { data, error } = await ctx.fabrik.rpc("fabrik_calendar_event", { p_uid: inv.uid, p_calendar: inv.calendar ?? null });
  if (error) throw new Refusal(error.message);
  const made = invitationFor({ calendar: { name: data?.calendar?.name ?? "Calendar" }, events: (data?.events ?? []) as StoredEvent[] }, bare(box.address ?? ""), inv, line);
  if ("problem" in made) throw new Refusal(made.problem);
  return { method: made.method, content: writeCalendar(made.events, { name: made.name, method: made.method, series: made.series }), summary: made.main.summary,
    attendees: [...new Set(made.events.flatMap((e) => (e.attendees ?? []).map((a) => a.email)))] };
}

export function invites(filename: string, contentType: string, content: Uint8Array): boolean {
  const text = new TextDecoder("latin1").decode(content).replaceAll("\0", "").replace(/(?:\r\n|\r|\n)[ \t]/g, "");
  const calendar = /BEGIN\s*:\s*VCALENDAR/i.test(text);
  if (!calendar && !/^\s*(?:text\/(?:x-v)?calendar|application\/ics)/i.test(contentType) && !/\.(?:ics|ical|ifb|vcs)\s*$/i.test(filename)) return false;
  const method = /;\s*method\s*=\s*"?([^";\s]*)/i.exec(contentType)?.[1];
  return !calendar || (method !== undefined && !/^publish$/i.test(method)) || [...text.matchAll(/^\s*METHOD\s*[:;](.*)$/gim)].some((m) => !/^\s*PUBLISH\s*$/i.test(m[1]));
}



async function filesOf(ctx: Ctx, wanted: { scope: string; path: string }[]): Promise<Attachment[]> {
  const out: Attachment[] = [];
  let total = 0;
  for (const w of wanted) {
    const encoded = objectPath(w.path);
    if (!encoded) throw new Refusal(`Not a path inside a scope: ${w.path}.`);
    const found = await scopeOf(ctx, w.scope);
    if (typeof found === "string") throw new Refusal(found);
    const res = await ctx.project(`/storage/v1/object/authenticated/${found.code}/${encoded}`);
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Refusal(`${w.path} in ${found.name} could not be read for attaching: there is no such file, or you may not read it.`);
    }
    const over = () => new Refusal(`The attachments come to over ${ATTACHMENT_BYTES / 1024 / 1024} MB, which is the most one message takes.`);
    const stated = Number(res.headers.get("Content-Length") ?? "NaN");
    if (Number.isFinite(stated) && total + stated > ATTACHMENT_BYTES) { await res.body.cancel(); throw over(); }
    const chunks: Uint8Array[] = [];
    const reader = res.body.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > ATTACHMENT_BYTES) { await reader.cancel(); throw over(); }
      chunks.push(value);
    }
    const content = Buffer.concat(chunks);
    if (invites(w.path, res.headers.get("Content-Type") ?? "", content)) {
      throw new Refusal(`${w.path.split("/").pop()} is a calendar file that invites people. Send the event with mail_send's invitation, so nothing is sent this way.`);
    }
    out.push({ filename: w.path.split("/").pop()!, content, contentType: res.headers.get("Content-Type") ?? "application/octet-stream" });
  }
  return out;
}


const build = (ctx: Ctx, box: Mailbox, m: Message, parent: Parent | null) =>
  compose(box, m, parent, async () => ({
    files: await filesOf(ctx, m.attachments ?? []),
    invite: m.invitation ? await invitationOf(ctx, box, m.invitation) : null,
  }));

async function parentOf(client: ImapFlow, box: Mailbox, p: z.infer<typeof parentArg>): Promise<Parent> {
  return await examine(client, p.folder as Folder, async (name, uidValidity) => {
    same(p.uid_validity, uidValidity);
    const head = await client.fetchOne(String(p.uid), { uid: true, envelope: true, headers: ["references"] }, { uid: true });
    if (!head || !head.envelope) throw new Refusal(`No message in ${name} has the uid ${p.uid}.`);
    if (/[\r\n]/.test(head.envelope.messageId ?? "")) throw new Refusal("The message's Message-ID holds a line break, so a reply is not threaded to it.");
    const e = head.envelope;
    if (!e.messageId) throw new Refusal("The message has no Message-ID, so a reply cannot be threaded to it.");
    const own = new Set([box.address, box.username].map((x) => (x ?? "").toLowerCase()));
    const all = (list?: { address?: string; name?: string }[]) =>
      (list ?? []).map((x) => line(x.address ?? "").toLowerCase()).filter((x) => x.length <= 320 && ADDRESS.test(x));
    const replyTo = p.folder === "sent" ? all(e.to) : all(e.replyTo?.length ? e.replyTo : e.from);
    const others = [...all(e.to), ...all(e.cc)].filter((x) => !own.has(bare(x)) && !replyTo.some((r) => bare(r) === bare(x)));
    const subject = line(e.subject);
    const messageId = line(e.messageId);
    const folded = Buffer.from(head.headers ?? "").toString("latin1").replace(/\r?\n[ \t]+/g, " ");
    const references = (/^references:(.*)$/im.exec(folded)?.[1].match(/<[^<>\s]{1,250}>/g) ?? []).filter((x) => x !== messageId).slice(-20);
    return { messageId, references, subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`, replyTo, others };
  });
}


async function keepDraft(client: ImapFlow, raw: Buffer, messageId: string): Promise<{ folder: string; uid: number | null; uid_validity: string | null }> {
  const { path, name } = await folderPath(client, "drafts");
  const put = await client.append(path, raw, ["\\Draft", "\\Seen"]);
  if (put && put.uid) return { folder: name, uid: put.uid, uid_validity: put.uidValidity ? String(put.uidValidity) : null };
  return await examine(client, "drafts", async (_n, uidValidity) => {
    const found = (await client.search({ header: { "message-id": messageId } }, { uid: true })) || [];
    return { folder: name, uid: found.length ? Math.max(...found) : null, uid_validity: uidValidity };
  });
}

const canMove = (client: ImapFlow) => client.capabilities.has("MOVE") || client.capabilities.has("UIDPLUS");

async function toTrash(client: ImapFlow, uid: number, uidValidity: string) {
  const { path } = await folderPath(client, "trash");
  await examine(client, "drafts", async (_n, now) => { same(uidValidity, now); await client.messageMove(String(uid), path, { uid: true }); }, true);
}

async function draftSource(client: ImapFlow, uid: number): Promise<Buffer> {
  const got = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
  if (!got || !got.source) throw new Refusal(`No draft in the Drafts folder has the uid ${uid}.`);
  return Buffer.from(got.source);
}

const onImap = (ctx: Ctx, named: string | undefined, fn: (box: Mailbox, client: ImapFlow) => Promise<unknown>): Promise<Result> =>
  onMailbox(ctx, named, (box) => using(box, (client) => fn(box, client)), "reached");

const draft = tool({
  name: "mail_draft",
  description: "Save a new email as a draft in a mailbox's Drafts folder, unsent, from the mailbox's From address with its signatures added. " +
    "It is the first step of an email the person asks for. Tell them it's in Drafts, and send it with mail_draft_send once they approve sending it. " +
    "Give in_reply_to to thread it as a reply to a message from mail_read or mail_search. Gives the draft's uid and uid_validity in drafts, " +
    "which mail_draft_edit, mail_draft_send and mail_delete take, and from, to, cc, bcc, subject, message_id and attachments. " + APPROVAL,
  input: z.object({ mailbox: mailboxArg, ...messageFields, in_reply_to: parentArg.optional().describe("The message this draft replies to.") }),
  run: (ctx, a) => onImap(ctx, a.mailbox, async (box, client) => {
    const parent = a.in_reply_to ? await parentOf(client, box, a.in_reply_to) : null;
    const m = await build(ctx, box, a, parent);
    return { mailbox: box.name, ...m.shown, draft: await keepDraft(client, m.raw, m.messageId) };
  }),
});

const draftEdit = tool({
  name: "mail_draft_edit",
  description: "Replace a draft in a mailbox's Drafts folder with a new one: give every field of the draft as it should now be, not only " +
    "what changes. The old draft is moved to Trash once the new one is kept. Gives the new draft's uid and uid_validity, which the old ones no " +
    "longer name. " + APPROVAL,
  input: z.object({ mailbox: mailboxArg, uid: uidArg, uid_validity: uidValidityArg, ...messageFields,
    in_reply_to: parentArg.optional().describe("The message this draft replies to.") }),
  run: (ctx, a) => onImap(ctx, a.mailbox, async (box, client) => {
    if (!canMove(client)) throw new Refusal("This server can take a draft out only by expunging every message marked deleted, so drafts are not edited here.");
    await folderPath(client, "trash");
    await examine(client, "drafts", async (name, uidValidity) => {
      same(a.uid_validity, uidValidity);
      const got = await client.fetchOne(String(a.uid), { uid: true }, { uid: true });
      if (!got) throw new Refusal(`No draft in ${name} has the uid ${a.uid}.`);
    });
    const parent = a.in_reply_to ? await parentOf(client, box, a.in_reply_to) : null;
    const m = await build(ctx, box, a, parent);
    const kept = await keepDraft(client, m.raw, m.messageId);
    await toTrash(client, a.uid, a.uid_validity);
    return { mailbox: box.name, ...m.shown, draft: kept, replaced: { uid: a.uid, uid_validity: a.uid_validity } };
  }),
});

const draftList = tool({
  name: "mail_draft_list",
  description: `List the drafts in a mailbox's Drafts folder, newest first, ${MAX_MESSAGES} at most per call, as the server holds them now. ` + MESSAGE +
    " mail_fetch_body with folder drafts gives one draft's whole text. Administrators only. Reading changes nothing.",
  input: z.object({ mailbox: mailboxArg, limit: z.number().int().min(1).max(MAX_MESSAGES).optional(), before_uid: z.number().int().positive().optional() }),
  run: (ctx, a) => onImap(ctx, a.mailbox, (box, client) => list({ ...a, folder: "drafts" })(client, box.name)),
});

const draftSend = tool({
  name: "mail_draft_send",
  description: "Send a draft from a mailbox's Drafts folder as it is stored, over the mailbox's SMTP server, then file it in Sent and take it out " +
    "of Drafts into Trash. Read the draft first with mail_fetch_body, folder drafts, and show it to the person. A draft whose From is not the " +
    `mailbox's From address, or with over ${MAX_RECIPIENTS} recipients, is refused. Gives from, to, cc, bcc, subject, message_id, sent_copy, and ` +
    "draft, which says whether the draft went to Trash: once sent_copy or draft begins with sent, the message has gone, so never send it again. " + APPROVAL,
  input: z.object({ mailbox: mailboxArg, uid: uidArg, uid_validity: uidValidityArg }),
  run: (ctx, a) => onMailbox(ctx, a.mailbox, async (box) => {
    const raw = await using(box, async (client) => {
      if (!canMove(client)) throw new Refusal("This server can take a draft out only by expunging every message marked deleted, so drafts are not sent from here.");
      await folderPath(client, "trash");
      return await examine(client, "drafts", async (_n, uidValidity) => { same(a.uid_validity, uidValidity); return await draftSource(client, a.uid); });
    });
    const parsed = await simpleParser(raw);
    const from = parsed.from?.value?.[0]?.address?.toLowerCase();
    if (!box.address || from !== box.address.toLowerCase()) throw new Refusal(`The draft is from ${line(from ?? "no address")}, not the mailbox's From address, so it is not sent.`);
    const of = (x: typeof parsed.to) => (Array.isArray(x) ? x : x ? [x] : []).flatMap((g) => g.value).map((v) => v.address ?? "").filter(Boolean);
    const to = of(parsed.to), cc = of(parsed.cc), bcc = of(parsed.bcc);
    if (!to.length && !cc.length && !bcc.length) throw new Refusal("The draft has no recipients.");
    if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw new Refusal(`The draft has over ${MAX_RECIPIENTS} recipients, the most a message goes to, so it is not sent.`);
    const odd = [...to, ...cc, ...bcc].find((x) => x.length > 320 || !ADDRESS.test(x));
    if (odd !== undefined) throw new Refusal(`The draft has a recipient that is not one email address, ${line(odd).slice(0, 80)}, so it is not sent.`);
    const messageId = parsed.messageId ? line(parsed.messageId) : null;
    await send(box, raw, { from: box.address, to: [...to, ...cc, ...bcc].map(bare) });
    const after = await afterSending(box, async (client) => {
      const sentCopy = messageId ? await fileInSent(client, raw, messageId) : "sent, but not filed in Sent: the draft has no Message-ID";
      try { await toTrash(client, a.uid, a.uid_validity); return { sentCopy, draft: "moved to Trash" }; }
      catch (error) { return { sentCopy, draft: `sent, but left in Drafts: ${why(error)}. mail_delete, folder drafts, moves it to Trash` }; }
    }, (w) => ({ sentCopy: `sent, but not filed in Sent: ${w}`, draft: `sent, but left in Drafts: ${w}. mail_delete, folder drafts, moves it to Trash` }));
    return { mailbox: box.name, from: box.address, to, cc, bcc, subject: line(parsed.subject), message_id: messageId, sent_copy: after.sentCopy, draft: after.draft };
  }, "reached"),
});

const sendNew = tool({
  name: "mail_send",
  description: "Send a new email at once, without a draft, from a mailbox's From address over its SMTP server, with its signatures added, and " +
    "file it in Sent. Use it only when the person asks to send without a draft: for any other email, mail_draft first. " +
    "Gives from, to, cc, bcc, subject, message_id, attachments and sent_copy. mail_reply answers a message. " + APPROVAL,
  input: z.object({ mailbox: mailboxArg, ...messageFields }),
  run: (ctx, a) => onMailbox(ctx, a.mailbox, async (box) => {
    const m = await build(ctx, box, a, null);
    await send(box, m.raw, m.envelope);
    return { mailbox: box.name, ...m.shown, sent_copy: await filed(box, m.raw, m.messageId) };
  }, "reached"),
});

const reply = tool({
  name: "mail_reply",
  description: "Reply at once, without a draft, to a message from mail_read or mail_search, threaded to it, from the mailbox's From address " +
    "with its signatures added, and file the reply in Sent. Use it only when the person asks to send without a draft: for any other reply, " +
    "mail_draft with in_reply_to first. It goes to the message's Reply-To or From, or for a message in Sent to its recipients; reply_all copies the " +
    "message's other recipients. to and cc given replace those. The subject is the message's, with Re:. Gives from, to, cc, bcc, subject, " +
    "message_id, attachments and sent_copy. " + APPROVAL,
  input: z.object({
    mailbox: mailboxArg, folder: z.enum(["inbox", "sent"]).optional().describe("The message's folder: inbox when left out."),
    uid: uidArg, uid_validity: uidValidityArg, body: bodyArg, attachments: attachmentsArg,
    to: recipients("In place of the message's sender"), cc: recipients("Copied to"), bcc: recipients("Blind copied to"),
    reply_all: z.boolean().optional().describe("Copy the message's other recipients, as Reply all does."),
  }),
  run: (ctx, a) => onMailbox(ctx, a.mailbox, async (box) => {
    const parent = await using(box, (client) => parentOf(client, box, { folder: a.folder ?? "inbox", uid: a.uid, uid_validity: a.uid_validity }));
    const m = await build(ctx, box, {
      to: a.to ?? parent.replyTo, cc: a.cc ?? (a.reply_all ? parent.others : []), bcc: a.bcc, subject: parent.subject, body: a.body,
      attachments: a.attachments,
    }, parent);
    await send(box, m.raw, m.envelope);
    return { mailbox: box.name, ...m.shown, in_reply_to: parent.messageId, sent_copy: await filed(box, m.raw, m.messageId) };
  }, "reached"),
});

const remove = tool({
  name: "mail_delete",
  description: "Move messages to a mailbox's Trash folder, from the inbox, Sent or Drafts, by their uids and the folder's uid_validity, as " +
    "mail_read, mail_search or mail_draft_list give them. They stay in Trash, where the person can get them back. Gives the uids moved. " +
    "Before calling it, show the person each message's sender, subject and date, and call it only after their approval in the chat. " +
    "Administrators only.",
  input: z.object({
    mailbox: mailboxArg, folder: z.enum(["inbox", "sent", "drafts"]).describe("The folder the messages are in."),
    uids: z.array(uidArg).min(1).max(MAX_MESSAGES), uid_validity: uidValidityArg,
  }),
  run: (ctx, a) => onImap(ctx, a.mailbox, async (box, client) => {
    if (!canMove(client)) throw new Refusal("This server moves a message only by expunging every message marked deleted, so nothing is moved.");
    const trash = await folderPath(client, "trash");
    return await examine(client, a.folder, async (name, uidValidity) => {
      same(a.uid_validity, uidValidity);
      const there: number[] = [];
      for await (const m of client.fetch(a.uids.join(","), { uid: true }, { uid: true })) there.push(m.uid);
      const missing = a.uids.filter((u) => !there.includes(u));
      if (missing.length) throw new Refusal(`No message in ${name} has the uid ${missing.join(", ")}, so nothing is moved.`);
      await client.messageMove(a.uids.join(","), trash.path, { uid: true });
      return { mailbox: box.name, folder: name, moved_to: trash.name, uids: a.uids };
    }, true);
  }),
});

const signatureSet = tool({
  name: "mail_signature_set",
  description: "Set a mailbox's signatures, which every draft and message from it carries under its text: text, plain text, at most " +
    `${SIGNATURE_CHARS} characters, for the plain-text part, and html, at most ${SIGNATURE_HTML_CHARS} characters, for the HTML part. ` +
    "To use an HTML file the person gives, read the file and pass its whole text as html: of a whole page, what its body holds is used, after the styles in its head. " +
    "With an HTML signature, each message carries an HTML part, its text in the signature's own type, and a plain-text part, with the " +
    "plain-text signature, or the HTML signature's text when there is none. A part left out is kept, and a part given as an empty string is " +
    "removed. Sends nothing. An HTML signature is refused when it holds a script, a frame, a form or another element mail programs " +
    "don't show safely. So is one with an on…= attribute, a tag left open, or an address other than a web, mail, phone or picture one. " +
    "Gives the mailbox's " +
    "name and both signatures as now stored. Before calling it, show the person what it sets, and call it only after their approval in the " +
    "chat. Administrators only.",
  input: z.object({
    mailbox: mailboxArg,
    text: z.string().max(SIGNATURE_CHARS).optional().describe("The plain-text signature, or an empty string to remove it."),
    html: z.string().max(SIGNATURE_HTML_CHARS).optional().describe("The HTML signature, a fragment or a whole page, or an empty string to remove it."),
  }),
  run: async (ctx, a) => {
    if (a.text === undefined && a.html === undefined) return refused("Give text, html or both. Nothing was changed.");
    const bad = a.html ? unsafeSignature(a.html) : null;
    if (bad) return refused(`The HTML signature holds ${bad}, so it is not saved. Take it out and give the signature again.`);
    const row = await mailboxRow(ctx, a.mailbox);
    if ("content" in row) return row;
    return await call(ctx, "fabrik_save_mailbox_signature", { p_name: row.name, p_text: a.text ?? null, p_html: a.html ?? null });
  },
});

export const MAIL_SEND_TOOLS: Tool[] = [draft, draftEdit, draftList, draftSend, sendNew, reply, remove, signatureSet];
