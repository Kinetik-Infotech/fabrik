// The IMAP connection the fabrik-apps connector's mail tools and the source-watch hosted function share: how a mailbox's
// host is looked up and reached over Deno's own TLS, how one connection is opened, signed in and logged out, how a
// failure is named by its kind alone and logged with the password and every address taken out, how a folder is opened
// read-only, and how a message's text is cleaned. setup/functions/fabrik-apps/mail.ts says why each piece is as it is.
import { createStreamsTransport, ImapFlow } from "npm:imapflow@2.12.1";
// mailparser 3.9.12's own decoder of HTML's character references.
import he from "npm:he@1.2.0";
// imapflow 2.12.1's own decoders, at the versions it depends on. Its download() is not used: it fetches a part's MIME
// header, or the message's HEADER, with no <offset.length> bound.
import libbase64 from "npm:libbase64@1.4.1";
import libqp from "npm:libqp@3.0.2";
import { Buffer } from "node:buffer";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** How long a connection, a TLS handshake or a reply may take; the most bytes of a file that mail_save_attachment saves
 * and mail_attachment_bytes gives; and the most bytes of a PDF, Word or Excel file that mail_fetch_attachment reads the
 * text of. The stand-in lowers them for its checks. */
export const limits = { timeout: 20_000, saveBytes: 25 * 1024 * 1024, documentBytes: 10 * 1024 * 1024 };
/** A mailbox's name: also the end of its Vault secret's name. */
export const MAILBOX_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** A host as fabrik_private.save_mailbox takes it: a DNS name of labels of letters, digits and inner hyphens. */
export const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** A mailbox's settings, as its row holds them. smtp_host is null for a mailbox that drafts but does not send. */
export type Settings = {
  name: string; host: string; port: number; username: string;
  address?: string | null; smtp_host?: string | null; smtp_port?: number; signature?: string | null; signature_html?: string | null;
};
/** A mailbox with its password, as the mail tools use it. */
export type Mailbox = Settings & { password: string };
/** The folders a mail tool names: INBOX, and the folders the server marks \Sent, \Drafts and \Trash. */
export type Folder = "inbox" | "sent" | "drafts" | "trash";

/** A refusal of the tool's own, in its own words, as against a failure of the server's. */
export class Refusal extends Error {}

/** What kind of failure an error is, never its own words, which can carry a host, an account or worse. */
export function category(error: unknown): string {
  // deno-lint-ignore no-explicit-any
  const e = error as any;
  const text = [e?.message, e?.code, e?.serverResponseCode, e?.responseText].filter(Boolean).join(" ");
  // A refused LOGIN is marked authenticationFailed whatever the reason, so a rate limit or IMAP turned off, which such
  // a reply often words with "log in", is looked for first. Whole words only, so that such as "author", "generate" or
  // an [ALERT] notice is not taken for one.
  return /\b(not enabled|disabled|IMAP access|PRIVACYREQUIRED)\b/i.test(text) ? "the account refused IMAP"
    : /\b(LIMIT|too many|rate[- ]?limit(ed)?|throttl(ed|ing)?)\b/i.test(text) ? "rate limited"
    : e?.authenticationFailed || /\b(AUTHENTICATIONFAILED|auth(entication|enticate)?|log ?in|credentials?|passwords?)\b/i.test(text) ? "authentication failure"
    : /\b(time ?out|timed out|ETIMEOUT|ETIMEDOUT)\b/i.test(text) ? "timeout"
    : /\b(certificate|CERT_\w+|self[- ]signed|tls|ssl|UnknownIssuer)\b/i.test(text) ? "TLS failure"
    : /\b(ENOTFOUND|EAI_AGAIN|dns|getaddrinfo|failed to lookup)\b/i.test(text) ? "host not found"
    : /\b(closed?|disconnect(ed)?|connection|ECONNREFUSED|ECONNRESET|EPIPE|NoConnection)\b/i.test(text) ? "disconnect"
    : "failure";
}

/** Whether an address is one the mail tools may reach: not private, loopback, link-local, shared, reserved or
 * multicast, in IPv4 or IPv6, an IPv4 address inside an IPv6 one included. */
export function publicAddress(address: string): boolean {
  const v4 = (a: string) => {
    const [p, q] = a.split(".").map(Number);
    return !(p === 0 || p === 10 || p === 127 || p >= 224 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254)
      || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 192 && q === 0) || (p === 198 && (q === 18 || q === 19)));
  };
  if (isIP(address) === 4) return v4(address);
  if (isIP(address) !== 6) return false;
  const a = address.toLowerCase();
  const mapped = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return v4(mapped[1]);
  if (a === "::" || a === "::1" || a.startsWith("::ffff:") || a.startsWith("64:ff9b:")) return false;
  const first = parseInt(a.split(":")[0] || "0", 16);
  // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast, 2001:db8::/32 documentation.
  return !((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 || a.startsWith("2001:db8:"));
}

/** Whether the mail tools may reach an address: a public one. With FABRIK_MAIL_LOOPBACK set to allow, as the
 * stand-in alone sets it, a loopback one too. */
function reachable(address: string): boolean {
  return publicAddress(address) || (Deno.env.get("FABRIK_MAIL_LOOPBACK") === "allow" && /^(127\.|::1$|::ffff:127\.)/.test(address));
}
const UNREACHABLE = "The mailbox's host resolves to a private or local address, which the mail tools do not reach.";

/** The address a host resolves to first, once every one is reachable. */
export async function addressOf(host: string): Promise<string> {
  const found = await lookup(host, { all: true, verbatim: true });
  if (!found.length || found.some((x) => !reachable(x.address))) throw new Refusal(UNREACHABLE);
  return found[0].address;
}

/** Closes a connection, which may already be closed. */
export function closeQuietly(conn: Deno.Conn) {
  try { conn.close(); } catch { /* already closed */ }
}

/** Refuses a connection whose remote address is not reachable, closing it before anything is sent. */
export function checked<C extends Deno.Conn>(conn: C): C {
  const remote = (conn.remoteAddr as Deno.NetAddr).hostname;
  if (!reachable(remote)) { closeQuietly(conn); throw new Refusal(UNREACHABLE); }
  return conn;
}

/** Finishes a TLS connection's handshake, closing the connection when it fails. */
export async function handshaken(conn: Deno.TlsConn): Promise<Deno.TlsConn> {
  try { await conn.handshake(); return conn; } catch (error) { closeQuietly(conn); throw error; }
}

/** Opens a connection within limits.timeout. open passes keep each connection as it is made. One still being opened
 * when time runs out is closed, and so is one that arrives after. Deno keeps a TLS connection whose handshake
 * is under way open after close(), until the server answers or ends it. */
export function timed<C extends Deno.Conn>(open: (keep: (conn: Deno.Conn) => void) => Promise<C>): Promise<C> {
  let current: Deno.Conn | undefined;
  let late = false;
  const keep = (conn: Deno.Conn) => { current = conn; if (late) closeQuietly(conn); };
  return new Promise<C>((resolve, reject) => {
    const timer = setTimeout(() => {
      late = true;
      if (current) closeQuietly(current);
      reject(Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }));
    }, limits.timeout);
    open(keep).then((conn) => { clearTimeout(timer); if (late) closeQuietly(conn); else resolve(conn); },
      (error) => { clearTimeout(timer); reject(error); });
  });
}

/** A TLS connection to the host by name. Its address is checked before any command is sent, and its certificate
 * against the name. The handshake is done before it is given. */
export function connectTls(hostname: string, port: number): Promise<Deno.TlsConn> {
  return timed(async (keep) => {
    const conn = checked(await Deno.connectTls({ hostname, port }));
    keep(conn);
    return await handshaken(conn);
  });
}

/** imapflow's connection: implicit TLS over Deno.connectTls, never Node's tls. */
const imapTransport = createStreamsTransport({
  open: ({ host, port, secure }) => {
    if (!secure) throw new Refusal("The mail tools read over implicit TLS alone.");
    const connecting = connectTls(host, port);
    return {
      opened: connecting.then((conn) => {
        const remote = conn.remoteAddr as Deno.NetAddr;
        return { readable: conn.readable, writable: conn.writable, remoteAddress: remote.hostname, remotePort: remote.port };
      }),
      close: () => connecting.then(closeQuietly, () => {}),
    };
  },
});

/** What a failed IMAP connection had got to, for the function's log: the address it connected to, how far it got,
 * the folder it last opened, and how long it took. Never a password or a message's content. */
export type Trace = { address?: string; stage: "lookup" | "connect" | "signed in"; folder?: string; started: number; protocol: string[] };
/** How many of the connection's last command and reply lines a failure's log line keeps. */
const PROTOCOL_LINES = 30;
export const traces = new WeakMap<object, Trace>();

/** Text from an error, fit for the log: the mailbox's password and username, as they are, as line() leaves them, and
 * in base64 alone and as SMTP's AUTH PLAIN and LOGIN send them, replaced by ***; then every word with an @ in it by
 * <address>, since a server's reply can quote the recipients of a message. Over-redacting a log line costs nothing. */
export function scrubbed(text: string, box: { password?: string; username?: string }): string {
  const secrets = new Set<string>();
  const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
  const user = box.username ?? "", pass = box.password ?? "";
  // As IMAP sends a quoted string, with each " and \\ escaped.
  const quoted = (v: string) => v.replace(/(["\\])/g, "\\$1");
  for (const v of [pass, user]) if (v) for (const form of [v, line(v), quoted(v), b64(v), b64(v).replace(/=+$/, "")]) if (form) secrets.add(form);
  if (pass) for (const form of [b64(`\u0000${user}\u0000${pass}`), b64(`${user}\u0000${user}\u0000${pass}`)]) secrets.add(form.replace(/=+$/, ""));
  let out = text;
  // The longest first, so a secret inside another is never left half replaced.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("***");
  // Word by word, so the time taken grows with the text's length alone.
  return out.split(/([\s<>()"',;]+)/).map((w) => w.includes("@") ? "<address>" : w).join("");
}

/** Writes one line to the function's log for a mail failure: the mailbox, its host, the trace, and the error's own
 * words and codes, which the person is given only as a category. The words are scrubbed of the password, the
 * username and every email address. */
export function logFailure(box: Pick<Mailbox, "name" | "host" | "port"> & { password?: string; username?: string }, error: unknown) {
  // deno-lint-ignore no-explicit-any
  const e = error as any;
  // Scrubbed as raw, then cleaned, then scrubbed again, so cleaning can never turn text into a secret's form unseen.
  const clean = (t: string) => scrubbed(line(scrubbed(String(t).slice(0, 2000), box)), box).slice(0, 300);
  const t: Trace | undefined = e && typeof e === "object" ? traces.get(e) : undefined;
  console.error(`fabrik-apps mail failure ${JSON.stringify({
    mailbox: box.name, host: box.host, port: box.port, address: t?.address ?? null, family: t?.address ? isIP(t.address) : null,
    stage: t?.stage ?? null, folder: t?.folder ?? null, elapsed_ms: t ? Date.now() - t.started : null,
    message: clean(e?.message ?? String(error)), code: e?.code ?? null, response: e?.serverResponseCode ?? null,
    response_text: e?.responseText ? clean(e.responseText) : null, category: category(error),
    // The connection's last commands and replies, as imapflow logs them with the password masked, each scrubbed too.
    // A FETCH's data is never among them: imapflow logs it a level lower, which is not kept.
    protocol: (t?.protocol ?? []).map((l) => scrubbed(line(scrubbed(l.slice(0, 2000), box)), box).slice(0, 200)),
  })}`);
}

/** Opens one connection to the mailbox, runs fn, and logs out. A failure throws, as a Refusal or as the server's. */
export async function using<T>(s: Mailbox, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const trace: Trace = { stage: "lookup", started: Date.now(), protocol: [] };
  // imapflow's debug lines: each command it sends, its sign-in masked, and each reply other than a FETCH's data, with
  // the time since the call began, the last PROTOCOL_LINES kept for a failure's log line.
  const keep = (o: { src?: string; msg?: unknown }) => {
    if (o?.src !== "c" && o?.src !== "s") return;
    trace.protocol.push(`${Date.now() - trace.started}ms ${o.src === "c" ? "C" : "S"} ${String(o.msg ?? "").slice(0, 2000)}`);
    if (trace.protocol.length > PROTOCOL_LINES) trace.protocol.shift();
  };
  const logger = { debug: keep, info: () => {}, warn: () => {}, error: () => {}, trace: () => {} };
  const mark = (error: unknown) => { if (error && typeof error === "object") traces.set(error, trace); return error; };
  try { trace.address = await addressOf(s.host); } catch (error) { throw mark(error); }
  trace.stage = "connect";
  const client = new ImapFlow({
    host: s.host, port: s.port, secure: true, auth: { user: s.username, pass: s.password }, logger, transport: imapTransport,
    connectionTimeout: limits.timeout, greetingTimeout: limits.timeout, socketTimeout: limits.timeout, disableAutoIdle: true,
  });
  // An error the client emits with no listener would end the function.
  client.on("error", () => {});
  // imapflow 2 lets go of the open folder as the connection closes, before a failure reaches the catch below.
  client.on("mailboxOpen", (m: { path: string }) => { trace.folder = line(m.path).slice(0, 200); });
  try {
    await client.connect();
    // deno-lint-ignore no-explicit-any
    trace.address = (client as any).socket?.remoteAddress ?? trace.address;
    trace.stage = "signed in";
    return await fn(client);
  } catch (error) {
    throw mark(error);
  } finally {
    try { await client.logout(); } catch { try { client.close(); } catch { /* already closed */ } }
  }
}

const SPECIAL = { sent: ["\\Sent", "Sent"], drafts: ["\\Drafts", "Drafts"], trash: ["\\Trash", "Trash"] } as const;
/** The folder: INBOX, or the folder the server marks \Sent, \Drafts or \Trash. path is the server's own, to open it
 * by; name is the same cleaned and at most 200 characters, since the server chose it, and is all that results and
 * refusals show. */
// The folder list, asked of the server once on each connection: a tool that opens several folders lists them once.
const listed = new WeakMap<ImapFlow, ReturnType<ImapFlow["list"]>>();
export async function folderPath(client: ImapFlow, folder: Folder): Promise<{ path: string; name: string }> {
  if (folder === "inbox") return { path: "INBOX", name: "INBOX" };
  const [use, word] = SPECIAL[folder];
  let folders = listed.get(client);
  if (!folders) { folders = client.list(); listed.set(client, folders); }
  const found = (await folders).find((x) => x.specialUse === use);
  if (!found) throw new Refusal(`This mailbox has no folder marked as its ${word} folder.`);
  return { path: found.path, name: line(found.path).slice(0, 200) };
}

/** Opens a folder read-only, with EXAMINE, by the server's own path, runs fn with the folder's cleaned name and its
 * UIDVALIDITY, and releases it. With write, which mail-send.ts alone passes, it opens the folder with SELECT. */
export async function examine<T>(client: ImapFlow, folder: Folder, fn: (name: string, uidValidity: string) => Promise<T>, write = false): Promise<T> {
  const { path, name } = await folderPath(client, folder);
  const lock = await client.getMailboxLock(path, { readOnly: !write });
  try {
    const mailbox = client.mailbox;
    const uidValidity = mailbox ? mailbox.uidValidity : undefined;
    if (uidValidity === undefined || uidValidity === null || String(uidValidity) === "") {
      throw new Refusal(`The server gave no UIDVALIDITY for ${name}, so its messages cannot be named safely and are not read.`);
    }
    return await fn(name, String(uidValidity));
  } finally { lock.release(); }
}

// Format characters (zero-width, bidirectional, soft hyphen and the like), private-use and lone surrogate code points,
// and the tag characters, which can hide or reorder what a reader sees.
const HIDDEN = /[\p{Cf}\p{Co}\p{Cs}\u{E0000}-\u{E007F}]/gu;
/** A line from a message, such as a subject, a name or a filename: control and hidden characters taken out, each
 * control a space, so that words stay apart. */
export const line = (s: unknown) => String(s ?? "").replace(HIDDEN, "").replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ").replace(/ {2,}/g, " ").trim();
/** A text from a message, its body or an attachment: the same, keeping tabs and line breaks, each CRLF as one. */
export const text = (s: unknown) => String(s ?? "").replace(/\r\n?/g, "\n").replace(HIDDEN, "").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");

/** HTML's text: comments, scripts and styles taken out, then each tag, quoted attribute values holding > among them,
 * then every character reference decoded once, by he. */
/** HTML's character references decoded, as an attribute's value when attribute is true. */
export const decodeHtml = (html: string, attribute = false) => he.decode(html, { isAttributeValue: attribute });
export const htmlText = (html: string) => he.decode(stripTags(html.replace(/<!--[\s\S]*?(-->|$)/g, " ").replace(/<(script|style)\b[\s\S]*?(<\/\1\s*>|$)/gi, " ")))
  // Each pattern is one character class repeated, so it takes time in step with the text's length.
  .replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " ").replace(/ ?\n[\n ]*/g, "\n").trim();

/** HTML with each tag made a space, in one pass: a tag starts at < before a letter, /, ! or ?, and ends at the first >
 * outside quotes. Any other < is text, and so is a tag never closed, from its < on. */
function stripTags(html: string): string {
  let out = "", i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { out += html.slice(i); break; }
    out += html.slice(i, lt);
    if (!/[A-Za-z/!?]/.test(html[lt + 1] ?? "")) { out += "<"; i = lt + 1; continue; }
    let j = lt + 1, quote = "";
    for (; j < html.length; j++) {
      const c = html[j];
      if (quote) { if (c === quote) quote = ""; } else if (c === '"' || c === "'") quote = c; else if (c === ">") break;
    }
    // No > follows anywhere: the rest is text. This happens once, so the pass stays linear.
    if (j >= html.length) { out += html.slice(lt); break; }
    out += " ";
    i = j + 1;
  }
  return out;
}

/** With nothing to search by, the newest page by sequence number, which rises with the uid, so the server is never
 * asked for every uid in the folder: the last limit messages, or those just before the message before_uid names. Null
 * when that message is no longer there, so the caller searches instead. more is true when older messages are left. */
export async function newest(client: ImapFlow, limit: number, beforeUid?: number): Promise<{ uids: number[]; more: boolean } | null> {
  let top = client.mailbox ? client.mailbox.exists : 0;
  if (beforeUid) {
    const [seq] = (await client.search({ uid: String(beforeUid) })) || [];
    if (!seq) return null;
    top = seq - 1;
  }
  if (top < 1) return { uids: [], more: false };
  const low = Math.max(1, top - limit + 1);
  const uids: number[] = [];
  for await (const m of client.fetch(`${low}:${top}`, { uid: true })) uids.push(m.uid);
  return { uids: uids.sort((x, y) => y - x), more: low > 1 };
}

// ---- Attachments ----

export type Attachment = { part: string; filename: string; mime_type: string; size: number };
/** Every attachment a message's structure names, with the part to fetch it by. */
// deno-lint-ignore no-explicit-any
export function attachments(node: any, out: Attachment[] = []): Attachment[] {
  if (!node) return out;
  // A message of one part is part 1, as RFC 3501 numbers it, though its structure gives the part no number.
  if (!node.part && !node.childNodes) node = { ...node, part: "1" };
  const type = String(node.type ?? "application/octet-stream").toLowerCase();
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  if (node.part && (String(node.disposition ?? "").toLowerCase() === "attachment" || filename || type === "text/calendar")) {
    out.push({ part: node.part, filename: line(filename ?? (type === "text/calendar" ? "invite.ics" : "attachment")), mime_type: line(type), size: node.size ?? 0 });
  }
  for (const child of node.childNodes ?? []) attachments(child, out);
  return out;
}

/** One part's bytes as the server holds them, at most max: the first max + 1 are asked for, and only what was read is
 * counted, whatever size the server reports. over is true when more than max came. */
export async function readPart(client: ImapFlow, uid: number, part: string, max: number): Promise<{ bytes: Uint8Array; over: boolean }> {
  const got = await client.fetchOne(String(uid), { uid: true, bodyParts: [{ key: part, start: 0, maxLength: max + 1 }] }, { uid: true });
  const raw = got && got.bodyParts ? got.bodyParts.get(part) : undefined;
  if (!raw) throw new Refusal(`The server gave nothing for part ${part}.`);
  return { bytes: raw.subarray(0, max), over: raw.length > max };
}

/** A part's bytes decoded from its transfer encoding, by libbase64 or libqp, as far as they were read. */
export function unwrap(bytes: Uint8Array, encoding: string, cut = false): Buffer {
  const enc = encoding.toLowerCase();
  // Each byte as one character, as the decoders take a part's text.
  const raw = Buffer.from(bytes).toString("latin1");
  return enc === "base64" ? libbase64.decode(raw)
    // A cut can end inside an =XX escape or a soft break: that piece is dropped rather than shown.
    : enc === "quoted-printable" ? libqp.decode(cut ? raw.replace(/=([0-9A-Fa-f]|\r)?$/, "") : raw)
    : Buffer.from(bytes);
}
