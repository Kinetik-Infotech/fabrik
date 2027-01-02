import postgres from "npm:postgres@3.4.9";
import { Buffer } from "node:buffer";
import { category, logFailure, type Mailbox, Refusal, type Settings } from "../_shared/imap.ts";
import { asPerson, type Post, sendPost } from "../_shared/windsor.ts";
import { type Attachment, compose, filed, type Invite, isUncertain, secretName, send, withPassword } from "../_shared/mail-out.ts";

export const LIMITS = { sends: 20, emailMs: 90_000, postMs: 20_000 };

type Email = { mailbox: string; from: string; to: string[]; cc: string[]; bcc: string[]; subject: string; text: string; signature?: string | null;
  signature_html?: string | null; invitation?: { method: string; content: string } | { files: { filename: string; content: string }[] } };
type Taken = { send_id: string; person: string; content: Email & Post };
type Ending = { outcome: "sent" | "partly" | "failed" | "uncertain"; problem?: string };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const seam = {
  connect: () => postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "send-later" } }),
  clock: () => Date.now(),
};

Deno.serve(async (req) => {
  const db = seam.connect();
  try { return await serve(req, db); } finally { await db.end(); }
});

export async function serve(req: Request, sql: postgres.Sql): Promise<Response> {
  if (req.method !== "POST") return json(405, { ok: false, problem: "Call this function with POST." });
  try {
    const given = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const [secret] = given ? await sql`select decrypted_secret as s from vault.decrypted_secrets where name = 'fabrik_jobs_secret'` : [];
    if (!secret?.s || secret.s !== given) return json(401, { ok: false, problem: "Only fabrik's schedule calls this function." });
    return json(200, { ok: true, ...await run(sql) });
  } catch (err) {
    console.error("send-later failed:", message(err));
    return json(500, { ok: false, problem: "The run failed." });
  }
}

async function run(sql: postgres.Sql) {
  const count = { sent: 0, partly: 0, failed: 0, uncertain: 0 };
  const began = seam.clock();
  const each = async (kind: "email" | "post", startMs: number) => {
    for (let n = 0; n < LIMITS.sends && seam.clock() - began < startMs; n++) {
      const [{ taken }] = await sql`select fabrik_private.send_later_take(1, ${kind}) as taken`;
      const [one] = taken as Taken[];
      if (!one) break;
      const ending: Ending = kind === "post" ? await sendPost(sql, one.person, one.content) : await sendEmail(sql, one.person, one.content);
      await sql`select fabrik_private.send_later_finish(${one.send_id}::uuid, ${ending.outcome}, ${ending.problem ?? null})`;
      count[ending.outcome]++;
    }
  };
  const ended = await Promise.allSettled([each("email", LIMITS.emailMs), each("post", LIMITS.postMs)]);
  for (const e of ended) if (e.status === "rejected") throw e.reason;
  return count;
}

async function mailboxOf(sql: postgres.Sql, person: string, email: Email): Promise<Mailbox> {
  const listed = await asPerson(sql, person, async (tx) => (await tx`select fabrik.fabrik_list_mailboxes() as r`)[0]?.r);
  const row = ((listed?.items ?? []) as Settings[]).find((m) => m.name === email.mailbox);
  if (!row) throw new Refusal(`The mailbox ${email.mailbox} is no longer set up.`);
  if ((row.address ?? "").toLowerCase() !== email.from.toLowerCase()) throw new Refusal(`The mailbox ${row.name} no longer sends from ${email.from}.`);
  const [kept] = await sql`select decrypted_secret as s from vault.decrypted_secrets where name = ${secretName(row.name)}`;
  const box = withPassword(row, kept?.s ?? "");
  if (typeof box === "string") throw new Refusal(box);
  return { ...box, signature: email.signature ?? null, signature_html: email.signature_html ?? null };
}

function calendarOf(email: Email): { files: Attachment[]; invite: Invite | null } {
  const i = email.invitation;
  if (!i) return { files: [], invite: null };
  if ("files" in i) return { files: i.files.map((f) => ({ filename: f.filename, content: Buffer.from(f.content), contentType: "text/calendar; charset=utf-8" })), invite: null };
  return { files: [], invite: { ...i, attendees: email.to } };
}

async function sendEmail(sql: postgres.Sql, person: string, email: Email): Promise<Ending> {
  let box: Mailbox | undefined;
  try {
    box = await mailboxOf(sql, person, email);
    const m = await compose(box, { to: email.to, cc: email.cc, bcc: email.bcc, subject: email.subject, body: email.text }, null,
      () => Promise.resolve(calendarOf(email)));
    const { rejected } = await send(box, m.raw, m.envelope);
    const copy = await filed(box, m.raw, m.messageId);
    const unfiled = copy.startsWith("sent, but") ? `It was ${copy}.` : undefined;
    if (!rejected.length) return { outcome: "sent", problem: unfiled };
    return { outcome: "partly", problem: [`The mail server refused ${rejected.join(", ")}.`, unfiled].filter(Boolean).join(" ") };
  } catch (error) {
    if (error instanceof Refusal) return { outcome: "failed", problem: error.message };
    if (box) logFailure(box, error);
    if (isUncertain(error)) return { outcome: "uncertain", problem: `The connection to the mail server ended while it was taking the email: ${category(error)}.` };
    return { outcome: "failed", problem: `The mail server did not take it: ${category(error)}.` };
  }
}
