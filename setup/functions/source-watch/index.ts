// source-watch: keeps a person's mailboxes and calendars copied, without a person's computer. Deploy it with
// verify_jwt off: the jobs secret, or an administrator's sign-in, is its check.
//
// The schedule's watch_dispatch calls it with the secret fabrik_jobs_secret from the Vault, in one of two modes:
//
// mail, every 5 minutes while a mailbox is kept current. For each mailbox an administrator switched on, on the mail
// setup card, it signs in as the connector's mail tools do, with the password from the Vault, and asks the server for
// the STATUS (UIDNEXT UIDVALIDITY) of the inbox, then of the folder the server marks \Sent, each with its own place.
// When neither changed since a folder's last check it reads nothing more there. Otherwise it opens the folder read-only
// and hands each new message to the intake, _shared/intake.ts: its key, <uidvalidity>-inbox-<uid> or
// <uidvalidity>-sent-<uid>, its folder, uid, date, from, to, cc, subject, message id, the first 64 KB of its text and
// its attachments. Each inbox message is checked first, by _shared/suspect.ts, from its Authentication-Results, Reply-To
// and X-Spam-Flag headers, its flags, its addresses and its HTML links, against the domains the mailbox's Sent folder
// wrote to, kept in fabrik_private.mail_known_domain: a suspect message's attachments are never fetched, and one the
// server marked spam is noted as noise. The intake saves each attachment file search reads, of at most 20 MB, beside the copy, writes the rows
// to <scope>/sources/mail_<mailbox>/messages/<yyyy-mm-dd>/<n>.parquet, records them for search and notes them as new
// items. A folder's first check, and one after a new UIDVALIDITY, copies the last 30 days again, as history: each
// message below the UIDNEXT that copy began at, in later runs too, until all of them are taken. At most 200 messages a
// folder are copied in one run, 25 at a time, and a run stops taking more once it has run 100 seconds. The next run
// carries on from the first message not taken.
// A new inbox message that answers an invitation the mailbox sent, with a text/calendar part whose METHOD is REPLY, from
// the attendee's own address, saves their answer on the event in fabrik's calendar, as RFC 5546 says.
//
// calendar, every 15 minutes while a feed is kept. For each calendar feed typed on the sources card, it fetches the
// address from the Vault with If-None-Match and If-Modified-Since. A 304, or a body whose SHA-256 is the last one's,
// copies nothing. Otherwise it reads the events, expands each repeating one, and hands the intake one row for each event
// or occurrence from 30 days back to 365 days ahead, written to <scope>/sources/calendar_<label>/events/<yyyy-mm-dd>/1.parquet,
// by the day each starts, replacing that day's copy. A feed's first copy is history. A day in that window that no
// longer has an event loses its copy.
// Each changed feed is imported into its own calendar in fabrik too, whole, each series with its rule: an event the feed
// changed replaces the one there, and an event it no longer has is removed.
//
// The scope is that of the record "Source: mail_<mailbox>" or "Source: calendar_<label>", which the cards save. No
// reply, error or log line holds a password or a feed's address.
//
// An administrator calls it with their own sign-in to keep or remove a calendar feed's address or a source's signing
// secret, typed on the sources card: { "action": "set_feed", "label", "address", "scope" }, { "action": "remove_feed",
// "label" }, { "action": "set_alert", "source", "kind", "secret" } or { "action": "remove_alert", "source" }.
import postgres from "npm:postgres@3.4.9";
import { simpleParser } from "npm:mailparser@3.9.12";
import { createHash } from "node:crypto";
import type { ImapFlow } from "npm:imapflow@2.12.1";
import {
  attachments, category, examine, type Folder, folderPath, htmlText, line, logFailure, type Mailbox, readPart, Refusal, text, unwrap, using,
} from "../_shared/imap.ts";
import { ATTACHMENT_BYTES, intake } from "../_shared/intake.ts";
import { domainOf, headersOf, type SuspectReason, suspectReasons } from "../_shared/suspect.ts";
import { httpsGet } from "../_shared/https.ts";
import { eventRows, feedUrlProblem, MAX_FEED_BYTES, normaliseFeedUrl } from "../_shared/ical/feed.ts";
import { importFromIcal, repliesOf } from "../_shared/ical/calendar.ts";

const PROJECT = Deno.env.get("SUPABASE_URL")!;
const STORAGE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const DAY_MS = 86_400_000;
/** The most messages a mailbox copies in one run, and how many it takes in at a time; how long a mail run takes new
 * messages for, across its mailboxes; the first bytes of each read to find its text; the most bytes of text a row
 * keeps; the days copied again after a new UIDVALIDITY; the calendar window; and how long a feed may take. */
export const LIMITS = {
  messages: 200, batch: 25, runMs: 100_000, sourceBytes: 128 * 1024, textBytes: 64 * 1024, recopyDays: 30, back: 30, ahead: 365, feedTimeout: 20_000, redirects: 3,
};
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const LABEL = /^[a-z][a-z0-9_]{0,39}$/;
const SCOPE = /^systems(_[a-z0-9_]{1,55})?$/;
const KINDS = new Set(["github", "linear", "fireflies"]);
const CHANGED = "Set the mailbox up again: its settings changed since its password was saved";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
class Refused extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) { super(String(body.problem)); }
}
const refuse = (status: number, problem: string) => new Refused(status, { ok: false, problem });

/** A feed fetched by its address over a connection whose address is checked once made, so no address on a private
 * or local network is reached, even by a name that resolves differently the second time. A redirect is followed only
 * to another https:// address, at most LIMITS.redirects times. */
async function fetchFeed(url: string, init: RequestInit): Promise<Response> {
  let at = url;
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  for (let hop = 0; ; hop++) {
    const res = await httpsGet(at, headers, { maxBytes: MAX_FEED_BYTES, timeoutMs: LIMITS.feedTimeout });
    if (res.status < 300 || res.status >= 400 || res.status === 304) return res;
    const next = res.headers.get("location");
    if (!next || hop >= LIMITS.redirects) throw new Refusal(`The calendar answered ${res.status}, a redirect, too many times or to nowhere.`);
    at = new URL(next, at).toString();
    if (feedUrlProblem(at)) throw new Refusal("The calendar redirected to an address that isn't https://.");
  }
}

/** What the function reaches outside itself, replaced in tests. */
export const seam = {
  connect: () => postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "source-watch" } }),
  user: async (token: string, apikey: string): Promise<string | null> => {
    const res = await fetch(`${PROJECT}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey } });
    const user = res.ok ? await res.json().catch(() => null) : null;
    return typeof user?.id === "string" ? user.id : null;
  },
  fetch: fetchFeed,
  upload: async (bucket: string, path: string, bytes: ArrayBuffer | Uint8Array, replace: boolean, type = "application/vnd.apache.parquet") => {
    const url = `${PROJECT}/storage/v1/object/${encodeURIComponent(bucket)}/${path.split("/").map(encodeURIComponent).join("/")}`;
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${STORAGE_KEY}`, "Content-Type": type, "x-upsert": String(replace) }, body: bytes as BodyInit });
    if (!res.ok) throw new Error(`Storage answered ${res.status} for ${path}: ${(await res.text()).slice(0, 200)}`);
  },
  remove: async (bucket: string, paths: string[]) => {
    if (!paths.length) return;
    const res = await fetch(`${PROJECT}/storage/v1/object/${encodeURIComponent(bucket)}`, {
      method: "DELETE", headers: { Authorization: `Bearer ${STORAGE_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: paths }),
    });
    if (!res.ok) throw new Error(`Storage answered ${res.status} removing ${paths.length} files: ${(await res.text()).slice(0, 200)}`);
  },
  list: async (sql: postgres.Sql, bucket: string, prefix: string): Promise<string[]> =>
    (await sql`select name from storage.objects where bucket_id = ${bucket} and name like ${prefix.replace(/[\\%_]/g, "\\$&") + "%"}`).map((r) => r.name),
  now: () => new Date(),
  /** The time in milliseconds, which a mail run's time limit is measured by. */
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
    const args = await req.json().catch(() => ({})) as Record<string, unknown>;
    const [secret] = given ? await sql`select decrypted_secret as s from vault.decrypted_secrets where name = 'fabrik_jobs_secret'` : [];
    if (secret?.s && secret.s === given) {
      if (args.mode === "mail") return json(200, await watchMail(sql));
      if (args.mode === "calendar") return json(200, await watchCalendars(sql));
      throw refuse(400, "mode is mail or calendar.");
    }
    const user = given ? await seam.user(given, req.headers.get("apikey") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "") : null;
    if (!user) return json(401, { ok: false, problem: "Call this function with an administrator's sign-in." });
    const [admin] = await sql`select a.actor_id from fabrik.actor a join fabrik.actor h on h.actor_id = a.accountable_human_id
      where a.auth_user_id = ${user}::uuid and a.enabled and a.actor_kind = 'human' and a.authority_class = 'administrator' and h.enabled`;
    if (!admin) throw refuse(403, "Only an administrator keeps a calendar feed or a signing secret.");
    return json(200, await act(sql, String(admin.actor_id), args));
  } catch (err) {
    if (err instanceof Refused) return json(err.status, err.body);
    console.error("source-watch failed:", message(err));
    return json(500, { ok: false, problem: `The run failed: ${message(err)}` });
  }
}

/** An administrator's change: a feed's address or a source's signing secret kept or removed. No reply holds either. */
async function act(sql: postgres.Sql, actor: string, args: Record<string, unknown>) {
  const label = String(args.label ?? "").trim().toLowerCase();
  const source = String(args.source ?? "").trim().toLowerCase();
  if (args.action === "set_feed") {
    if (!LABEL.test(label)) throw refuse(400, "A feed's label is lowercase letters, digits and _, at most 40, starting with a letter.");
    const scope = String(args.scope ?? "").trim();
    if (!SCOPE.test(scope)) throw refuse(400, "A feed's copies go to the systems scope or a systems_<name> scope.");
    const address = typeof args.address === "string" ? args.address : "";
    const problem = feedUrlProblem(address);
    if (problem) throw refuse(400, `${problem} Nothing was kept.`);
    const [{ kept }] = await sql`select fabrik_private.keep_calendar_feed(${label}, ${normaliseFeedUrl(address)}, ${scope}, ${actor}::uuid) as kept`;
    return { ok: true, ...kept, address: "set" };
  }
  if (args.action === "remove_feed") {
    if (!LABEL.test(label)) throw refuse(400, "Name the feed by its label.");
    const [{ gone }] = await sql`select fabrik_private.drop_calendar_feed(${label}, ${actor}::uuid) as gone`;
    return { ok: true, label, address: gone ? "removed" : "missing" };
  }
  if (args.action === "set_alert") {
    if (!NAME.test(source)) throw refuse(400, "Name the source, as fabrik_list_sources gives it.");
    const kind = String(args.kind ?? "");
    if (!KINDS.has(kind)) throw refuse(400, "An alert's kind is github, linear or fireflies.");
    const value = typeof args.secret === "string" ? args.secret.trim() : "";
    if (value.length < 8 || value.length > 1000 || /\s/.test(value)) throw refuse(400, "Give the signing secret as one piece of text with no spaces, 8 to 1,000 characters. Nothing was kept.");
    const [{ kept }] = await sql`select fabrik_private.keep_alert_secret(${source}, ${kind}, ${value}, ${actor}::uuid) as kept`;
    return { ok: true, ...kept, secret: "set" };
  }
  if (args.action === "remove_alert") {
    if (!NAME.test(source)) throw refuse(400, "Name the source, as fabrik_list_sources gives it.");
    const [{ gone }] = await sql`select fabrik_private.drop_alert_secret(${source}, ${actor}::uuid) as gone`;
    return { ok: true, source, secret: gone ? "removed" : "missing" };
  }
  throw refuse(400, "action is set_feed, remove_feed, set_alert or remove_alert.");
}

/** The scope a source's copies go to: the one kept for it when an administrator set it up. Its source record has to be
 * there, in that scope, or nothing is copied: a record of the same name anyone saved elsewhere never moves the copies. */
async function scopeOf(sql: postgres.Sql, source: string, card: string, expected: string): Promise<string> {
  const [{ s }] = await sql`select fabrik_private.source_of(${source}) as s`;
  if (!s?.scope) throw new Refusal(`fabrik has no one source record named ${source}. Save it again on the ${card}.`);
  if (String(s.scope) !== expected) throw new Refusal(`The source record named ${source} is in the scope ${s.scope}, not ${expected}, so nothing is copied. Remove that record, then save it again on the ${card}.`);
  return expected;
}

/** How long a mail check holds its mailbox before another may take it over: longer than any run lasts. */
const HOLD_MINUTES = 15;

// ---- Mail ----

/** The scope a mailbox's copies go to, as mail_watch_set saves its source record. */
export const mailScope = (source: string) => `systems_${source}`.slice(0, 63);

type Watched = {
  name: string; host: string; port: number; username: string; smtp_host: string | null; smtp_port: number; address: string | null;
  uidvalidity: string | null; uidnext: string | null; history_until: string | null;
  sent_uidvalidity: string | null; sent_uidnext: string | null; sent_history_until: string | null;
};

async function watchMail(sql: postgres.Sql) {
  const deadline = seam.clock() + LIMITS.runMs;
  const boxes = await sql<Watched[]>`select m.name, m.host, m.port, m.username, m.smtp_host, m.smtp_port, m.address
    from fabrik_private.mailbox m where m.watch order by m.name`;
  const mailboxes = [];
  for (const b of boxes) {
    if (seam.clock() >= deadline) mailboxes.push({ mailbox: b.name, ok: true, changed: false, reason: "out of time; the next check carries on" });
    else mailboxes.push(await watchMailbox(sql, b, deadline));
  }
  return { ok: true, mode: "mail", mailboxes };
}

/** The mailbox with its password from the Vault, refused when its row changed since the password was saved. */
async function withPassword(sql: postgres.Sql, b: Watched): Promise<Mailbox> {
  const [row] = await sql`select decrypted_secret as s from vault.decrypted_secrets where name = ${`imap_${b.name}`}`;
  let saved: Record<string, unknown> = {};
  try { saved = JSON.parse(row?.s || "{}"); } catch { saved = {}; }
  if (typeof saved.password !== "string" || !saved.password) throw new Refusal(`The mailbox ${b.name} has no saved password. ${CHANGED}.`);
  if (saved.host !== b.host || saved.port !== b.port || saved.username !== b.username
    || (saved.smtp_host ?? null) !== (b.smtp_host ?? null) || (saved.smtp_port ?? 465) !== (b.smtp_port ?? 465)) throw new Refusal(`${CHANGED}.`);
  return { name: b.name, host: b.host, port: b.port, username: b.username, smtp_host: b.smtp_host, smtp_port: b.smtp_port, password: saved.password };
}

const addressList = (list: { name?: string; address?: string }[] | undefined) =>
  (list ?? []).map((x) => line(x.name ? `${x.name} <${x.address}>` : x.address ?? "")).filter(Boolean).join(", ");

/** Text cut to a number of bytes in UTF-8, at a character's edge. */
function clip(value: string, bytes: number): string {
  const encoded = new TextEncoder().encode(value);
  return encoded.length <= bytes ? value : new TextDecoder().decode(encoded.subarray(0, bytes)).replace(/�$/, "");
}

/** Each part's transfer encoding in a message's structure, by its part number. */
// deno-lint-ignore no-explicit-any
function encodings(node: any, out = new Map<string, string>()): Map<string, string> {
  if (!node) return out;
  out.set(String(node.part ?? "1"), String(node.encoding ?? "7bit"));
  for (const child of node.childNodes ?? []) encodings(child, out);
  return out;
}

/** The most bytes of a part read as sent for a file of ATTACHMENT_BYTES: base64 is 4 bytes for 3, in lines of 76 and a
 * line break. */
const SENT_MAX = Math.ceil(ATTACHMENT_BYTES * 4 / 3 * 78 / 76);

/** One folder's place, as mailbox_watch keeps it: until is the UIDNEXT a history copy began at, while it has messages
 * left to take. */
type FolderState = { validity: string | null; next: string | null; until: string | null };
/** What a check of one folder did. */
type FolderCheck = {
  folder: Folder; changed: boolean; validity?: string; next?: number; until?: number | null; rows?: number; paths?: string[]; history?: boolean;
  noted?: number; attachments?: { saved: number; skipped: number }; suspect?: number; stopped?: boolean;
};

/** Checks one folder, the inbox or the Sent folder: reads its STATUS, and when it changed copies each new message
 * through the intake, LIMITS.batch at a time, its attachments read from the open folder, until the run's deadline. A
 * mailbox with no folder marked \Sent has no Sent check, and gives null. */
async function checkFolder(sql: postgres.Sql, client: ImapFlow, folder: Folder, state: FolderState, scope: string, source: string, now: Date, deadline: number, mail: MailCtx): Promise<FolderCheck | null> {
  let path: string;
  try { path = (await folderPath(client, folder)).path; } catch (err) {
    if (folder === "sent" && err instanceof Refusal) return null;
    throw err;
  }
  const status = await client.status(path, { uidNext: true, uidValidity: true });
  if (!status || status.uidValidity == null || status.uidNext == null) {
    throw new Refusal(`The server gave no UIDNEXT or UIDVALIDITY for the ${folder === "inbox" ? "inbox" : "Sent folder"}.`);
  }
  const validity = String(status.uidValidity), next = Number(status.uidNext);
  if (state.validity === validity && Number(state.next) === next) return { folder, changed: false };
  return await examine(client, folder, async (_name, uidValidity) => {
    // A first check, or one after a new UIDVALIDITY, copies the last 30 days as history: no one is shown them. Its
    // messages are those below the UIDNEXT it began at, and until each is taken, later runs take them first, as history.
    const fresh = state.validity !== uidValidity || state.next == null;
    const until = fresh ? next : state.until == null ? null : Number(state.until);
    const history = until !== null;
    const from = fresh ? 0 : Number(state.next ?? 0);
    const found = fresh
      ? (await client.search({ since: new Date(now.getTime() - LIMITS.recopyDays * DAY_MS) }, { uid: true })) || []
      : (await client.search({ uid: `${from}:*` }, { uid: true })) || [];
    const uids = [...new Set(found)].filter((u) => u >= from && (until === null || u < until)).sort((x, y) => x - y);
    const take = uids.slice(0, LIMITS.messages);
    const done = { rows: 0, paths: [] as string[], noted: 0, saved: 0, skipped: 0, suspect: 0, last: 0 };
    let stopped = false;
    for (let at = 0; at < take.length; at += LIMITS.batch) {
      if (seam.clock() >= deadline) { stopped = true; break; }
      const batch = take.slice(at, at + LIMITS.batch);
      const got = await copyBatch(sql, client, folder, uidValidity, batch, history, scope, source, now, mail);
      done.rows += got.rows; done.paths.push(...got.paths); done.noted += got.noted; done.suspect += got.suspect;
      done.saved += got.attachments.saved; done.skipped += got.attachments.skipped;
      done.last = batch[batch.length - 1];
    }
    // A history copy that took nothing in time is begun again by the next run.
    if (fresh && stopped && !done.last) return { folder, changed: false, stopped };
    // Messages left over carry on in the next run, from the first one not taken; once a history copy's are all taken,
    // the next run carries on from the UIDNEXT it began at.
    const taken = done.last ? take.indexOf(done.last) + 1 : 0;
    const left = taken < uids.length;
    const carryOn = left ? (done.last ? done.last + 1 : from) : until ?? next;
    return {
      folder, changed: true, validity: uidValidity, next: carryOn, until: left ? until : null, rows: done.rows, paths: done.paths, history,
      noted: done.noted, attachments: { saved: done.saved, skipped: done.skipped }, ...(done.suspect ? { suspect: done.suspect } : {}), ...(stopped ? { stopped } : {}),
    };
  });
}

/** What a mailbox's check knows while it copies: the mailbox's name, the domains the person has written to from it, as
 * its Sent folder's copies give them, and the mailbox's own domains, which count as written to once any other does. */
type MailCtx = { mailbox: string; known: Set<string>; own: string[]; address?: string | null };

/** The addresses of mailparser's address field, which may be one object or a list of them. */
const addressesOf = (field: unknown) => ([field].flat() as ({ value?: { address?: string }[] } | undefined)[])
  .flatMap((o) => o?.value ?? []).map((x) => x.address).filter((x): x is string => Boolean(x));
/** The domains of a list of envelope addresses. */
const domainsOf = (list: { address?: string }[] | undefined) => (list ?? []).map((x) => domainOf(x.address)).filter((d): d is string => Boolean(d));

/** Copies one batch of a folder's messages, by uid, through the intake, as history or not. Each inbox message is
 * checked first, by _shared/suspect.ts, from its headers, flags, addresses and HTML: a suspect one's attachments are
 * never fetched. A sent message's recipients' domains are kept as domains the person has written to. */
async function copyBatch(sql: postgres.Sql, client: ImapFlow, folder: Folder, uidValidity: string, take: number[], history: boolean, scope: string, source: string, now: Date, mail: MailCtx) {
  const rows: Record<string, unknown>[] = [];
  const parts = new Map<number, Map<string, string>>();
  const suspect = new Map<string, SuspectReason[]>();
  const wroteTo = new Set<string>();
  const asked = { uid: true, flags: true, envelope: true, internalDate: true, bodyStructure: true, source: { start: 0, maxLength: LIMITS.sourceBytes } };
  for await (const m of client.fetch(take, asked, { uid: true })) {
    const dated = m.envelope?.date ?? m.internalDate;
    const key = `${uidValidity}-${folder}-${m.uid}`;
    let body = "";
    if (m.source) {
      // Only the bytes asked for are parsed, whatever more a server sends.
      const parsed = await simpleParser(m.source.subarray(0, LIMITS.sourceBytes));
      body = clip(text(parsed.text?.trim() || htmlText(String(parsed.html || ""))), LIMITS.textBytes);
      if (folder === "inbox") {
        const reasons = suspectReasons({
          headers: headersOf(parsed.headerLines), flags: m.flags, from: addressesOf(parsed.from)[0] ?? m.envelope?.from?.[0]?.address,
          replyTo: addressesOf(parsed.replyTo), html: typeof parsed.html === "string" ? parsed.html : null,
        }, mail.known.size ? [...mail.known, ...mail.own] : []);
        if (reasons.length) suspect.set(key, reasons);
      }
    } else if (folder === "inbox" && m.flags) {
      const reasons = suspectReasons({ headers: [], flags: m.flags }, []);
      if (reasons.length) suspect.set(key, reasons);
    }
    if (folder === "sent") for (const d of [...domainsOf(m.envelope?.to), ...domainsOf(m.envelope?.cc), ...domainsOf(m.envelope?.bcc)]) wroteTo.add(d);
    parts.set(m.uid, encodings(m.bodyStructure));
    rows.push({
      key, folder,
      uid: m.uid, uid_validity: uidValidity, date: dated ? new Date(dated).toISOString() : null,
      from: addressList(m.envelope?.from), to: addressList(m.envelope?.to), cc: addressList(m.envelope?.cc),
      subject: line(m.envelope?.subject), message_id: m.envelope?.messageId ? line(m.envelope.messageId) : null, text: body,
      attachments: attachments(m.bodyStructure),
    });
  }
  if (!rows.length) return { rows: 0, paths: [] as string[], noted: 0, attachments: { saved: 0, skipped: 0 }, suspect: 0 };
  // Each file is named by the folder's UIDVALIDITY and the first UID the batch took, so a run that failed part way
  // and is tried again replaces its own files instead of adding copies.
  const first = Math.min(...rows.map((r) => Number(r.uid)));
  const got = await intake(sql, scope, source, "messages", rows, {
    history, fetched: true, replace: true, key: "key", date: "date", today: now.toISOString().slice(0, 10), upload: seam.upload, suspect,
    path: (day) => `sources/${source}/messages/${day}/${uidValidity}-${folder === "sent" ? "sent-" : ""}${first}.parquet`,
    attachment: async (row, att) => {
      if (!att.part) return null;
      const read = await readPart(client, Number(row.uid), att.part, SENT_MAX);
      if (read.over) return null;
      const decoded = unwrap(read.bytes, parts.get(Number(row.uid))?.get(att.part) ?? "7bit");
      return decoded.length > ATTACHMENT_BYTES ? null : new Uint8Array(decoded.buffer as ArrayBuffer, decoded.byteOffset, decoded.length);
    },
  });
  const replied = folder === "inbox" && !history ? await takeReplies(sql, client, rows, parts, suspect, mail) : 0;
  if (wroteTo.size) {
    const fresh = [...wroteTo].filter((d) => !mail.known.has(d) && d.length <= 253);
    if (fresh.length) {
      await sql`insert into fabrik_private.mail_known_domain(mailbox, domain) select ${mail.mailbox}, unnest(${fresh}::text[]) on conflict do nothing`;
      for (const d of fresh) mail.known.add(d);
    }
  }
  return { rows: rows.length, paths: got.paths, noted: got.noted, attachments: got.attachments, suspect: suspect.size, ...(replied ? { replied } : {}) };
}

/** The most bytes of an invitation's reply read. */
const REPLY_BYTES = 256 * 1024;

/** Each answer to an invitation the mailbox sent, read from a new inbox message's text/calendar part whose METHOD is
 * REPLY, saved on the event as the attendee's partstat by fabrik_private.calendar_reply: only for an event whose
 * organizer is the mailbox, only from the attendee's own address, and never from a message that looks like phishing.
 * Gives how many events changed. */
async function takeReplies(sql: postgres.Sql, client: ImapFlow, rows: Record<string, unknown>[], parts: Map<number, Map<string, string>>,
  suspect: Map<string, SuspectReason[]>, mail: MailCtx): Promise<number> {
  if (!mail.address) return 0;
  let changed = 0;
  for (const row of rows) {
    if (suspect.has(String(row.key))) continue;
    // The sender's one address: the address in angle brackets where there is one, so a display name that looks like
    // an address counts for nothing, or else the bare address. A From with two addresses gives no reply.
    const fromText = String(row.from ?? "").toLowerCase();
    const bracketed = [...fromText.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1]);
    const from = bracketed.length ? bracketed : [...fromText.matchAll(/[^\s,<>"]+@[^\s,<>"]+/g)].map((m) => m[0]);
    if (from.length !== 1) continue;
    for (const att of (row.attachments as { part?: string; mime_type: string }[]) ?? []) {
      if (att.mime_type !== "text/calendar" || !att.part) continue;
      try {
        const read = await readPart(client, Number(row.uid), att.part, REPLY_BYTES);
        if (read.over) continue;
        const text = new TextDecoder().decode(unwrap(read.bytes, parts.get(Number(row.uid))?.get(att.part) ?? "7bit"));
        for (const r of repliesOf(text)) {
          if (!from.includes(r.email)) continue;
          const [{ n }] = await sql`select fabrik_private.calendar_reply(${r.uid}, ${r.recurrence_id}::timestamptz, ${r.email}, ${r.partstat},
            ${mail.address}, ${r.sequence}, ${r.stamp}::timestamptz) as n`;
          changed += Number(n ?? 0);
        }
      } catch (err) {
        console.error(`source-watch reply in ${mail.mailbox} skipped: ${category(err)}`);
      }
    }
  }
  return changed;
}

async function watchMailbox(sql: postgres.Sql, b: Watched, deadline: number) {
  const source = `mail_${b.name.replace(/-/g, "_")}`;
  const note = async (fields: { inbox?: FolderCheck | null; sent?: FolderCheck | null; error: string | null }) => {
    const i = fields.inbox?.changed ? fields.inbox : null, s = fields.sent?.changed ? fields.sent : null;
    const copied = (i?.rows ?? 0) + (s?.rows ?? 0);
    await sql`insert into fabrik_private.mailbox_watch(name, uidvalidity, uidnext, history_until, sent_uidvalidity, sent_uidnext, sent_history_until,
       last_checked, last_copy, copied, last_error)
      values (${b.name}, ${i?.validity ?? null}, ${i?.next ?? null}, ${i?.until ?? null}, ${s?.validity ?? null}, ${s?.next ?? null}, ${s?.until ?? null},
       now(), ${copied > 0 ? sql`now()` : null}, ${copied}, ${fields.error})
      on conflict (name) do update set last_checked = now(), last_error = excluded.last_error,
       uidvalidity = coalesce(excluded.uidvalidity, fabrik_private.mailbox_watch.uidvalidity),
       uidnext = coalesce(excluded.uidnext, fabrik_private.mailbox_watch.uidnext),
       history_until = case when excluded.uidvalidity is not null then excluded.history_until else fabrik_private.mailbox_watch.history_until end,
       sent_uidvalidity = coalesce(excluded.sent_uidvalidity, fabrik_private.mailbox_watch.sent_uidvalidity),
       sent_uidnext = coalesce(excluded.sent_uidnext, fabrik_private.mailbox_watch.sent_uidnext),
       sent_history_until = case when excluded.sent_uidvalidity is not null then excluded.sent_history_until else fabrik_private.mailbox_watch.sent_history_until end,
       last_copy = coalesce(excluded.last_copy, fabrik_private.mailbox_watch.last_copy),
       copied = fabrik_private.mailbox_watch.copied + excluded.copied`;
  };
  // A check holds the mailbox while it runs, so a second check started meanwhile copies nothing twice.
  await sql`insert into fabrik_private.mailbox_watch(name) values (${b.name}) on conflict (name) do nothing`;
  const [held] = await sql`update fabrik_private.mailbox_watch set running_since = now()
    where name = ${b.name} and (running_since is null or running_since < now() - make_interval(mins => ${HOLD_MINUTES})) returning name`;
  if (!held) return { mailbox: b.name, ok: true, changed: false, reason: "another check is running" };
  const [state] = await sql`select uidvalidity, uidnext::text as uidnext, history_until::text as history_until, sent_uidvalidity,
    sent_uidnext::text as sent_uidnext, sent_history_until::text as sent_history_until from fabrik_private.mailbox_watch where name = ${b.name}`;
  b = {
    ...b, uidvalidity: state?.uidvalidity ?? null, uidnext: state?.uidnext ?? null, history_until: state?.history_until ?? null,
    sent_uidvalidity: state?.sent_uidvalidity ?? null, sent_uidnext: state?.sent_uidnext ?? null, sent_history_until: state?.sent_history_until ?? null,
  };
  let box: Mailbox | undefined;
  try {
    const scope = await scopeOf(sql, source, "mail setup card", mailScope(source));
    box = await withPassword(sql, b);
    const now = seam.now();
    // The domains the person has written to from this mailbox, and its own address's.
    const known = new Set<string>((await sql`select domain from fabrik_private.mail_known_domain where mailbox = ${b.name}`).map((r) => String(r.domain)));
    const mail: MailCtx = { mailbox: b.name, known, own: [b.address, b.username].map(domainOf).filter((d): d is string => Boolean(d)), address: b.address };
    const checked = await using(box, async (client) => {
      const inbox = await checkFolder(sql, client, "inbox", { validity: b.uidvalidity, next: b.uidnext, until: b.history_until }, scope, source, now, deadline, mail);
      // The inbox's place is kept before the Sent folder is read, so a failure there copies no inbox message twice.
      if (inbox?.changed) await note({ inbox, error: null });
      const sent = await checkFolder(sql, client, "sent", { validity: b.sent_uidvalidity, next: b.sent_uidnext, until: b.sent_history_until }, scope, source, now, deadline, mail);
      return [inbox, sent];
    });
    const [, sent] = checked;
    await note({ sent, error: null });
    const each = checked.filter((f): f is FolderCheck => Boolean(f?.changed));
    if (!each.length) return { mailbox: b.name, ok: true, changed: false };
    return {
      mailbox: b.name, ok: true, changed: true, rows: each.reduce((n, f) => n + (f.rows ?? 0), 0), paths: each.flatMap((f) => f.paths ?? []),
      folders: each.map((f) => ({ folder: f.folder, rows: f.rows, history: f.history, noted: f.noted, attachments: f.attachments, ...(f.suspect ? { suspect: f.suspect } : {}), ...(f.stopped ? { stopped: true } : {}) })),
    };
  } catch (err) {
    const problem = err instanceof Refusal ? err.message : category(err);
    if (!(err instanceof Refusal)) logFailure(box ?? { name: b.name, host: b.host, port: b.port, username: b.username }, err);
    await note({ error: problem.slice(0, 500) }).catch(() => {});
    return { mailbox: b.name, ok: false, problem };
  } finally {
    await sql`update fabrik_private.mailbox_watch set running_since = null where name = ${b.name}`.catch(() => {});
  }
}

// ---- Calendars ----

type Feed = { label: string; source: string; scope: string; etag: string | null; last_modified: string | null; sha256: string | null; address: string };

async function watchCalendars(sql: postgres.Sql) {
  const feeds = await sql<Feed[]>`select f.label, f.source, f.scope, f.etag, f.last_modified, f.sha256, s.decrypted_secret as address
    from fabrik_private.calendar_feed f join vault.decrypted_secrets s on s.id = f.secret_id order by f.label`;
  const calendars = [];
  for (const f of feeds) calendars.push(await watchFeed(sql, f));
  return { ok: true, mode: "calendar", calendars };
}

/** A feed's body, at most MAX_FEED_BYTES, or a refusal. */
async function bodyOf(res: Response): Promise<Uint8Array> {
  if (Number(res.headers.get("content-length") ?? 0) > MAX_FEED_BYTES) throw new Refusal("The calendar is larger than fabrik copies.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_FEED_BYTES) throw new Refusal("The calendar is larger than fabrik copies.");
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/** A feed's events, each series whole with its changed occurrences, imported into the feed's own calendar in fabrik, 2000
 * at a time: an event the feed changed, with a higher sequence or a later LAST-MODIFIED, replaces the one there, and the
 * last call removes each event the feed no longer has. */
async function importFeed(sql: postgres.Sql, f: Feed, scope: string, text: string) {
  const { events, name } = importFromIcal(text, f.source);
  const keep = [...new Set(events.map((e) => e.uid))];
  const counts = { added: 0, replaced: 0, kept: 0, refused: 0, removed: 0 };
  for (let at = 0; at === 0 || at < events.length; at += 2000) {
    const last = at + 2000 >= events.length;
    const [{ got }] = await sql`select fabrik_private.calendar_feed_import(${f.source}, ${scope}, ${name ?? f.label}, ${sql.json(events.slice(at, at + 2000) as never)},
      ${last ? keep : null}::text[]) as got`;
    counts.added += got.added; counts.replaced += got.replaced; counts.kept += got.kept; counts.refused += (got.refused ?? []).length; counts.removed += got.removed ?? 0;
  }
  return counts;
}

async function watchFeed(sql: postgres.Sql, f: Feed) {
  const note = (fields: Record<string, unknown>) => sql`update fabrik_private.calendar_feed set ${sql(fields)}, last_checked = now() where label = ${f.label}`;
  try {
    const scope = await scopeOf(sql, f.source, "sources card", f.scope);
    const url = normaliseFeedUrl(f.address);
    if (feedUrlProblem(url)) throw new Refusal("The feed's address isn't an https:// address. Keep it again on the sources card.");
    const headers: Record<string, string> = { Accept: "text/calendar, */*;q=0.5" };
    if (f.etag) headers["If-None-Match"] = f.etag;
    if (f.last_modified) headers["If-Modified-Since"] = f.last_modified;
    const signal = AbortSignal.timeout(LIMITS.feedTimeout);
    let res: Response;
    try {
      res = await seam.fetch(url, { headers, signal });
    } catch (err) {
      if (err instanceof Refusal) throw err;
      throw new Refusal(signal.aborted ? "The calendar did not answer in time." : "The calendar couldn't be reached.");
    }
    if (res.status === 304) {
      await res.body?.cancel();
      await note({ last_error: null });
      return { label: f.label, ok: true, changed: false, reason: "not modified" };
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Refusal(res.status === 401 || res.status === 403 ? "The calendar refused the address. It may have been reset at the provider."
        : res.status === 404 || res.status === 410 ? "The calendar is no longer at that address." : `The calendar answered ${res.status}.`);
    }
    const bytes = await bodyOf(res);
    const etag = res.headers.get("etag")?.slice(0, 1000) ?? null;
    const modified = res.headers.get("last-modified")?.slice(0, 100) ?? null;
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 === f.sha256) {
      await note({ etag, last_modified: modified, last_error: null });
      return { label: f.label, ok: true, changed: false, reason: "same" };
    }
    const now = seam.now();
    const window = { from: new Date(now.getTime() - LIMITS.back * DAY_MS), to: new Date(now.getTime() + LIMITS.ahead * DAY_MS) };
    const text = new TextDecoder().decode(bytes);
    // A feed cut short would lose the copies of the days it no longer reaches, so only a whole calendar is copied.
    if (!/END:VCALENDAR\s*$/i.test(text)) throw new Refusal("The calendar's answer was cut short, so nothing was copied.");
    const { rows, problems, events } = eventRows(text, window);
    if (!rows.length && !events && problems.length) throw new Refusal(problems[0].charAt(0).toUpperCase() + problems[0].slice(1));
    const folder = `sources/${f.source}/events/`;
    const written = new Set<string>();
    // Each row is keyed by its event, and an occurrence of a repeating one by its RECURRENCE-ID too. A feed's first copy
    // is history: no one is shown it.
    const keyed = rows.map((r) => ({ key: r.recurrence_id ? `${r.uid}|${r.recurrence_id}` : r.uid, ...r }));
    const { paths } = await intake(sql, scope, f.source, "events", keyed, {
      history: f.sha256 === null, fetched: true, replace: true, key: "key", date: "start", today: now.toISOString().slice(0, 10), upload: seam.upload,
      path: (day) => { written.add(day); return `${folder}${day}/1.parquet`; },
    });
    // A day in the window whose events all went loses its copy; the days before the window keep theirs.
    const first = window.from.toISOString().slice(0, 10), last = window.to.toISOString().slice(0, 10);
    const stale = (await seam.list(sql, scope, folder)).filter((p) => {
      const day = /\/(\d{4}-\d{2}-\d{2})\/[^/]+$/.exec(p)?.[1];
      return day && day >= first && day <= last && !written.has(day);
    });
    await seam.remove(scope, stale);
    const calendar = await importFeed(sql, f, scope, text);
    await note({ etag, last_modified: modified, sha256, last_copy: now, events: rows.length, last_error: null });
    return { label: f.label, ok: true, changed: true, rows: rows.length, paths, removed: stale.length, skipped: problems.length, calendar };
  } catch (err) {
    const problem = err instanceof Refusal ? err.message : message(err).split(f.address).join("[address]");
    if (!(err instanceof Refusal)) console.error(`source-watch calendar ${f.label} failed: ${problem.slice(0, 300)}`);
    await note({ last_error: problem.slice(0, 500) }).catch(() => {});
    return { label: f.label, ok: false, problem };
  }
}
