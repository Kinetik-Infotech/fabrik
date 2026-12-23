import { createStreamsTransport, ImapFlow } from "npm:imapflow@2.12.1";
import he from "npm:he@1.2.0";
import libbase64 from "npm:libbase64@1.4.1";
import libqp from "npm:libqp@3.0.2";
import { Buffer } from "node:buffer";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export const limits = { timeout: 20_000, saveBytes: 25 * 1024 * 1024, documentBytes: 10 * 1024 * 1024 };
export const MAILBOX_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

export type Settings = {
  name: string; host: string; port: number; username: string;
  address?: string | null; smtp_host?: string | null; smtp_port?: number; signature?: string | null; signature_html?: string | null;
};
export type Mailbox = Settings & { password: string };
export type Folder = "inbox" | "sent" | "drafts" | "trash";

export class Refusal extends Error {}

export function category(error: unknown): string {
  // deno-lint-ignore no-explicit-any
  const e = error as any;
  const text = [e?.message, e?.code, e?.serverResponseCode, e?.responseText].filter(Boolean).join(" ");
  return /\b(not enabled|disabled|IMAP access|PRIVACYREQUIRED)\b/i.test(text) ? "the account refused IMAP"
    : /\b(LIMIT|too many|rate[- ]?limit(ed)?|throttl(ed|ing)?)\b/i.test(text) ? "rate limited"
    : e?.authenticationFailed || /\b(AUTHENTICATIONFAILED|auth(entication|enticate)?|log ?in|credentials?|passwords?)\b/i.test(text) ? "authentication failure"
    : /\b(time ?out|timed out|ETIMEOUT|ETIMEDOUT)\b/i.test(text) ? "timeout"
    : /\b(certificate|CERT_\w+|self[- ]signed|tls|ssl|UnknownIssuer)\b/i.test(text) ? "TLS failure"
    : /\b(ENOTFOUND|EAI_AGAIN|dns|getaddrinfo|failed to lookup)\b/i.test(text) ? "host not found"
    : /\b(closed?|disconnect(ed)?|connection|ECONNREFUSED|ECONNRESET|EPIPE|NoConnection)\b/i.test(text) ? "disconnect"
    : "failure";
}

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
  return !((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00 || a.startsWith("2001:db8:"));
}

function reachable(address: string): boolean {
  return publicAddress(address) || (Deno.env.get("FABRIK_MAIL_LOOPBACK") === "allow" && /^(127\.|::1$|::ffff:127\.)/.test(address));
}
const UNREACHABLE = "The mailbox's host resolves to a private or local address, which the mail tools do not reach.";

export async function addressOf(host: string): Promise<string> {
  const found = await lookup(host, { all: true, verbatim: true });
  if (!found.length || found.some((x) => !reachable(x.address))) throw new Refusal(UNREACHABLE);
  return found[0].address;
}

export function closeQuietly(conn: Deno.Conn) {
  try { conn.close(); } catch { }
}

export function checked<C extends Deno.Conn>(conn: C): C {
  const remote = (conn.remoteAddr as Deno.NetAddr).hostname;
  if (!reachable(remote)) { closeQuietly(conn); throw new Refusal(UNREACHABLE); }
  return conn;
}

export async function handshaken(conn: Deno.TlsConn): Promise<Deno.TlsConn> {
  try { await conn.handshake(); return conn; } catch (error) { closeQuietly(conn); throw error; }
}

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

export function connectTls(hostname: string, port: number): Promise<Deno.TlsConn> {
  return timed(async (keep) => {
    const conn = checked(await Deno.connectTls({ hostname, port }));
    keep(conn);
    return await handshaken(conn);
  });
}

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

export type Trace = { address?: string; stage: "lookup" | "connect" | "signed in"; folder?: string; started: number; protocol: string[] };
const PROTOCOL_LINES = 30;
export const traces = new WeakMap<object, Trace>();

export function scrubbed(text: string, box: { password?: string; username?: string }): string {
  const secrets = new Set<string>();
  const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
  const user = box.username ?? "", pass = box.password ?? "";
  const quoted = (v: string) => v.replace(/(["\\])/g, "\\$1");
  for (const v of [pass, user]) if (v) for (const form of [v, line(v), quoted(v), b64(v), b64(v).replace(/=+$/, "")]) if (form) secrets.add(form);
  if (pass) for (const form of [b64(`\u0000${user}\u0000${pass}`), b64(`${user}\u0000${user}\u0000${pass}`)]) secrets.add(form.replace(/=+$/, ""));
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(secret).join("***");
  return out.split(/([\s<>()"',;]+)/).map((w) => w.includes("@") ? "<address>" : w).join("");
}

export function logFailure(box: Pick<Mailbox, "name" | "host" | "port"> & { password?: string; username?: string }, error: unknown) {
  // deno-lint-ignore no-explicit-any
  const e = error as any;
  const clean = (t: string) => scrubbed(line(scrubbed(String(t).slice(0, 2000), box)), box).slice(0, 300);
  const t: Trace | undefined = e && typeof e === "object" ? traces.get(e) : undefined;
  console.error(`fabrik-apps mail failure ${JSON.stringify({
    mailbox: box.name, host: box.host, port: box.port, address: t?.address ?? null, family: t?.address ? isIP(t.address) : null,
    stage: t?.stage ?? null, folder: t?.folder ?? null, elapsed_ms: t ? Date.now() - t.started : null,
    message: clean(e?.message ?? String(error)), code: e?.code ?? null, response: e?.serverResponseCode ?? null,
    response_text: e?.responseText ? clean(e.responseText) : null, category: category(error),
    protocol: (t?.protocol ?? []).map((l) => scrubbed(line(scrubbed(l.slice(0, 2000), box)), box).slice(0, 200)),
  })}`);
}

export async function using<T>(s: Mailbox, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const trace: Trace = { stage: "lookup", started: Date.now(), protocol: [] };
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
  client.on("error", () => {});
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
    try { await client.logout(); } catch { try { client.close(); } catch { } }
  }
}

const SPECIAL = { sent: ["\\Sent", "Sent"], drafts: ["\\Drafts", "Drafts"], trash: ["\\Trash", "Trash"] } as const;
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

const HIDDEN = /[\p{Cf}\p{Co}\p{Cs}\u{E0000}-\u{E007F}]/gu;
export const line = (s: unknown) => String(s ?? "").replace(HIDDEN, "").replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ").replace(/ {2,}/g, " ").trim();
export const text = (s: unknown) => String(s ?? "").replace(/\r\n?/g, "\n").replace(HIDDEN, "").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");

export const decodeHtml = (html: string, attribute = false) => he.decode(html, { isAttributeValue: attribute });
export const htmlText = (html: string) => he.decode(stripTags(html.replace(/<!--[\s\S]*?(-->|$)/g, " ").replace(/<(script|style)\b[\s\S]*?(<\/\1\s*>|$)/gi, " ")))
  .replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " ").replace(/ ?\n[\n ]*/g, "\n").trim();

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
    if (j >= html.length) { out += html.slice(lt); break; }
    out += " ";
    i = j + 1;
  }
  return out;
}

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


export type Attachment = { part: string; filename: string; mime_type: string; size: number };
// deno-lint-ignore no-explicit-any
export function attachments(node: any, out: Attachment[] = []): Attachment[] {
  if (!node) return out;
  if (!node.part && !node.childNodes) node = { ...node, part: "1" };
  const type = String(node.type ?? "application/octet-stream").toLowerCase();
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  if (node.part && (String(node.disposition ?? "").toLowerCase() === "attachment" || filename || type === "text/calendar")) {
    out.push({ part: node.part, filename: line(filename ?? (type === "text/calendar" ? "invite.ics" : "attachment")), mime_type: line(type), size: node.size ?? 0 });
  }
  for (const child of node.childNodes ?? []) attachments(child, out);
  return out;
}

export async function readPart(client: ImapFlow, uid: number, part: string, max: number): Promise<{ bytes: Uint8Array; over: boolean }> {
  const got = await client.fetchOne(String(uid), { uid: true, bodyParts: [{ key: part, start: 0, maxLength: max + 1 }] }, { uid: true });
  const raw = got && got.bodyParts ? got.bodyParts.get(part) : undefined;
  if (!raw) throw new Refusal(`The server gave nothing for part ${part}.`);
  return { bytes: raw.subarray(0, max), over: raw.length > max };
}

export function unwrap(bytes: Uint8Array, encoding: string, cut = false): Buffer {
  const enc = encoding.toLowerCase();
  const raw = Buffer.from(bytes).toString("latin1");
  return enc === "base64" ? libbase64.decode(raw)
    : enc === "quoted-printable" ? libqp.decode(cut ? raw.replace(/=([0-9A-Fa-f]|\r)?$/, "") : raw)
    : Buffer.from(bytes);
}
