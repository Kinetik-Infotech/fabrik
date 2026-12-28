import nodemailer from "npm:nodemailer@6.10.1";
import MailComposer from "npm:nodemailer@6.10.1/lib/mail-composer/index.js";
import type { ImapFlow } from "npm:imapflow@2.12.1";
import { Buffer } from "node:buffer";
import { Duplex } from "node:stream";
import {
  addressOf, category, checked, closeQuietly, connectTls, decodeHtml, examine, folderPath, handshaken, htmlText, limits, type Mailbox, Refusal,
  type Settings, timed, using,
} from "./imap.ts";

export const MAX_RECIPIENTS = 50;
export const CHANGED = "Set the mailbox up again: its settings changed since its password was saved";
export const ADDRESS = /^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/;
const DATA = Buffer.from("DATA\r\n");

export type Attachment = { filename: string; content: Buffer; contentType: string };
export type Parent = { messageId: string; references: string[]; subject: string; replyTo: string[]; others: string[] };
export type Invite = { method: string; content: string; summary?: string; attendees: string[] };
export type Outgoing = { to?: string[]; cc?: string[]; bcc?: string[]; subject: string; body: string };

export const secretName = (name: string) => `imap_${name}`;

export function withPassword(row: Settings, kept: string): Mailbox | string {
  let saved: { host?: unknown; port?: unknown; username?: unknown; smtp_host?: unknown; smtp_port?: unknown; password?: unknown } = {};
  try { saved = JSON.parse(kept || "{}"); }
  catch { saved = {}; }
  if (typeof saved.password !== "string" || !saved.password) return `The mailbox ${row.name} has no saved password. ${CHANGED}.`;
  if (saved.host !== row.host || saved.port !== row.port || saved.username !== row.username
    || (saved.smtp_host ?? null) !== (row.smtp_host ?? null) || (saved.smtp_port ?? 465) !== (row.smtp_port ?? 465)) return `${CHANGED}.`;
  return { ...row, password: saved.password };
}

const REPLY_BYTES = 64 * 1024;
const greetings = new WeakMap<Deno.Conn, Uint8Array>();

export function connectStartTls(hostname: string, port: number): Promise<Deno.TlsConn> {
  return timed(async (keep) => {
    const plain = checked(await Deno.connect({ hostname, port }));
    keep(plain);
    try {
      let buffer = new Uint8Array(0);
      const chunk = new Uint8Array(16 * 1024);
      const reply = async (): Promise<string[]> => {
        for (;;) {
          const lines = new TextDecoder("latin1").decode(buffer).split("\r\n");
          const last = lines.slice(0, -1).findIndex((l) => /^\d{3}( |$)/.test(l));
          if (last >= 0) {
            buffer = buffer.subarray(lines.slice(0, last + 1).join("\r\n").length + 2);
            return lines.slice(0, last + 1);
          }
          if (buffer.length > REPLY_BYTES) throw new Error("The SMTP server's reply is too long");
          const n = await plain.read(chunk);
          if (n === null) throw new Error("The SMTP server closed the connection");
          const next = new Uint8Array(buffer.length + n);
          next.set(buffer); next.set(chunk.subarray(0, n), buffer.length);
          buffer = next;
        }
      };
      const expect = async (code: string, stage: string) => {
        const lines = await reply();
        if (!lines.at(-1)!.startsWith(code)) throw new Error(`The SMTP server refused ${stage} with ${lines.at(-1)!.slice(0, 3)}`);
        return lines;
      };
      const send = async (text: string) => {
        const bytes = new TextEncoder().encode(text);
        for (let at = 0; at < bytes.length;) at += await plain.write(bytes.subarray(at));
      };
      const greeting = await expect("220", "the connection");
      await send("EHLO [127.0.0.1]\r\n");
      const offered = await expect("250", "EHLO");
      if (!offered.some((l) => /^250[ -]STARTTLS\b/i.test(l))) throw new Error("The SMTP server does not offer TLS");
      await send("STARTTLS\r\n");
      await expect("220", "STARTTLS");
      if (buffer.length) throw new Error("The SMTP server sent more after STARTTLS");
      const secure = await Deno.startTls(plain, { hostname });
      keep(secure);
      greetings.set(secure, new TextEncoder().encode(greeting.join("\r\n") + "\r\n"));
      return await handshaken(secure);
    } catch (error) {
      closeQuietly(plain);
      throw error;
    }
  });
}

export class DenoSocket extends Duplex {
  remoteAddress: string;
  remotePort: number;
  dataBegun = false;
  #conn: Deno.Conn;
  #first: Uint8Array | undefined;
  #chunk = new Uint8Array(16 * 1024);
  #reading = false;
  #timeout = 0;
  #last = Date.now();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(conn: Deno.Conn, first?: Uint8Array) {
    super({ allowHalfOpen: false });
    this.#conn = conn;
    this.#first = first;
    const remote = conn.remoteAddr as Deno.NetAddr;
    this.remoteAddress = remote.hostname;
    this.remotePort = remote.port;
  }

  override _read() {
    if (this.#first) { const first = this.#first; this.#first = undefined; this.#touch(); this.push(Buffer.from(first)); return; }
    if (this.#reading) return;
    this.#reading = true;
    this.#conn.read(this.#chunk).then((n) => {
      this.#reading = false;
      if (this.destroyed) return;
      if (n === null) { this.push(null); return; }
      this.#touch();
      this.push(Buffer.from(this.#chunk.subarray(0, n)));
    }, (error) => {
      this.#reading = false;
      if (!this.destroyed) this.destroy(error);
    });
  }

  override _write(chunk: Buffer, _encoding: string, callback: (error?: Error | null) => void) {
    this.#touch();
    if (chunk.length === DATA.length && chunk.equals(DATA)) this.dataBegun = true;
    const write = async () => { for (let at = 0; at < chunk.length;) at += await this.#conn.write(chunk.subarray(at)); };
    write().then(() => callback(), callback);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    clearTimeout(this.#timer);
    closeQuietly(this.#conn);
    callback(error);
  }

  setTimeout(ms: number) {
    this.#timeout = ms;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#touch();
    return this;
  }

  setKeepAlive() { return this; }

  #touch() {
    this.#last = Date.now();
    if (this.#timer === undefined && this.#timeout > 0) this.#arm(this.#timeout);
  }

  #arm(ms: number) {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.destroyed) return;
      const idle = Date.now() - this.#last;
      if (idle >= this.#timeout) this.emit("timeout");
      else this.#arm(this.#timeout - idle);
    }, ms);
    Deno.unrefTimer(this.#timer as unknown as number);
  }
}

export const STARTTLS_PORTS = new Set([25, 587, 2525]);

export async function smtpTransport(s: Mailbox, opened: (socket: DenoSocket) => void = () => {}) {
  if (!s.smtp_host) throw new Refusal(`The mailbox ${s.name} has no SMTP host, so it drafts but does not send. Set it up again with one.`);
  const host = s.smtp_host;
  await addressOf(host);
  const port = s.smtp_port ?? 465;
  const open = STARTTLS_PORTS.has(port) ? connectStartTls : connectTls;
  return nodemailer.createTransport({
    host, port, secure: true, auth: { user: s.username, pass: s.password },
    connectionTimeout: limits.timeout, greetingTimeout: limits.timeout, socketTimeout: limits.timeout, logger: false, debug: false,
    getSocket: (_options: unknown, callback: (error: Error | null, socket?: { connection: DenoSocket; secured: true }) => void) => {
      open(host, port).then((conn) => {
        const connection = new DenoSocket(conn, greetings.get(conn));
        opened(connection);
        callback(null, { connection, secured: true });
      }, (error) => callback(error));
    },
  // deno-lint-ignore no-explicit-any
  } as any);
}

const SIGNATURE_TAGS = new Set(("a abbr b bdi bdo big blockquote br caption center cite code col colgroup dd del dfn div dl dt em font " +
  "h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q s samp small span strike strong style sub sup table tbody td tfoot th thead " +
  "tr tt u ul wbr").split(" "));
const LOADS = new Set(["iframe", "frame", "frameset", "object", "embed", "applet", "form", "meta", "base", "link"]);
const RAW = new Set(["script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes", "noscript"]);
const ADDRESSED = new Set(["href", "src", "background", "action", "formaction", "poster", "cite", "longdesc", "lowsrc", "dynsrc",
  "srcset", "data", "codebase", "ping", "xlink:href"]);
const SCHEMES = new Set(["http", "https", "mailto", "tel", "cid"]);
const SPACE = /[\t\n\f\r ]/;

type Tag = { name: string; end: boolean; attrs: [string, string][]; from: number; to: number };
type Raw = { raw: string; text: string; from: number; to: number };
type Note = { note: true; from: number; to: number };

// deno-lint-ignore no-control-regex
const asAddress = (value: string) => decodeHtml(value, true).replace(/[\u0000-\u0020\u007F]+/g, "").toLowerCase();

const schemeOf = (value: string) => /^([a-z][a-z0-9+.-]*):/.exec(asAddress(value))?.[1] ?? "";

function badAddress(attr: string, value: string): string | null {
  const urls = attr === "srcset" ? value.split(",").map((c) => c.trim().split(/\s+/)[0]) : [value];
  for (const url of urls) {
    const scheme = schemeOf(url);
    if (!scheme || SCHEMES.has(scheme)) continue;
    if (scheme === "data" && (attr === "src" || attr === "background") && /^data:image\/(png|gif|jpeg|webp)[;,]/i.test(decodeHtml(url, true).trim())) continue;
    return `a ${scheme}: address`;
  }
  return null;
}

function badStyle(css: string): string | null {
  const read = css.replace(/\/\*[\s\S]*?(\*\/|$)/g, "").replace(/\s+/g, "").toLowerCase();
  if (read.includes("\\") || /expression\(|-moz-binding|behavior:|javascript:|vbscript:/.test(read)) return "a style that can run code";
  if (read.includes("@import")) return "a style that loads another stylesheet";
  for (const m of read.matchAll(/url\(['"]?([^'")]*)/g)) {
    const bad = badAddress("src", m[1]);
    if (bad) return bad;
  }
  return null;
}

function tokens(html: string): (Tag | Raw | Note)[] | string {
  const out: (Tag | Raw | Note)[] = [];
  const n = html.length;
  let i = 0;
  while (true) {
    const lt = html.indexOf("<", i);
    if (lt < 0) return out;
    if (html.startsWith("<!--", lt)) {
      let end: number;
      if (html.startsWith(">", lt + 4)) end = lt + 5;
      else if (html.startsWith("->", lt + 4)) end = lt + 6;
      else {
        const close = /--!?>/g;
        close.lastIndex = lt + 4;
        const m = close.exec(html);
        if (!m) return "a comment left open";
        end = m.index + m[0].length;
      }
      out.push({ note: true, from: lt, to: end });
      i = end;
      continue;
    }
    const next = html[lt + 1] ?? "";
    const end = next === "/";
    const start = end ? lt + 2 : lt + 1;
    if (next === "!" || next === "?" || (end && !/[a-zA-Z]/.test(html[start] ?? ""))) {
      const gt = html.indexOf(">", lt + 2);
      if (gt < 0) return "a tag left open";
      out.push({ note: true, from: lt, to: gt + 1 });
      i = gt + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(html[start] ?? "")) { i = lt + 1; continue; }
    let j = start;
    while (j < n && !/[\t\n\f\r />]/.test(html[j])) j++;
    const tag: Tag = { name: html.slice(start, j).toLowerCase(), end, attrs: [], from: lt, to: 0 };
    while (true) {
      while (j < n && /[\t\n\f\r /]/.test(html[j])) j++;
      if (j >= n) return "a tag left open";
      if (html[j] === ">") { j++; break; }
      let k = j + 1;
      while (k < n && !/[\t\n\f\r />=]/.test(html[k])) k++;
      const name = html.slice(j, k).toLowerCase();
      j = k;
      while (j < n && SPACE.test(html[j])) j++;
      let value = "";
      if (html[j] === "=") {
        j++;
        while (j < n && SPACE.test(html[j])) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const close = html.indexOf(quote, j + 1);
          if (close < 0) return "a tag left open";
          value = html.slice(j + 1, close);
          j = close + 1;
        } else {
          k = j;
          while (k < n && !/[\t\n\f\r >]/.test(html[k])) k++;
          value = html.slice(j, k);
          j = k;
        }
      }
      tag.attrs.push([name, value]);
    }
    tag.to = j;
    out.push(tag);
    i = j;
    if (!end && (RAW.has(tag.name) || tag.name === "plaintext")) {
      const close = new RegExp(`</${tag.name}[\\t\\n\\f\\r />]`, "gi");
      close.lastIndex = j;
      const m = tag.name === "plaintext" ? null : close.exec(html);
      if (!m) return `a <${tag.name}> element left open`;
      out.push({ raw: tag.name, text: html.slice(j, m.index), from: j, to: m.index });
      i = m.index;
    }
  }
}

function badTag(tag: Tag): string | null {
  if (tag.end) return null;
  if (tag.name === "script") return "a script";
  if (LOADS.has(tag.name)) return "an element that loads or runs another page";
  if (!SIGNATURE_TAGS.has(tag.name)) return `a <${tag.name}> element`;
  for (const [name, value] of tag.attrs) {
    if (/^on/.test(name)) return "an on…= attribute";
    const bad = ADDRESSED.has(name) ? badAddress(name, value) : name === "style" ? badStyle(decodeHtml(value, true)) : null;
    if (bad) return bad;
    const script = /(javascript|vbscript):/.exec(asAddress(value));
    if (script) return `a ${script[1]}: address`;
  }
  return null;
}

export function readSignature(html: string): { body: string; rootStyle: string | null } | { unsafe: string } {
  const all = tokens(html);
  if (typeof all === "string") return { unsafe: all };
  const opened = all.findIndex((t) => "name" in t && t.name === "body" && !t.end);
  const from = opened < 0 ? 0 : opened + 1;
  const closed = all.findIndex((t, x) => x >= from && "name" in t && t.name === "body" && t.end);
  const sent = all.slice(from, closed < 0 ? all.length : closed);
  const head = all.slice(0, Math.max(opened, 0)).filter((t): t is Raw => "raw" in t && t.raw === "style");
  for (const t of [...head, ...sent]) {
    const bad = "raw" in t ? (t.raw === "style" ? badStyle(t.text) : null) : "name" in t ? badTag(t) : null;
    if (bad) return { unsafe: bad };
  }
  const start = opened < 0 ? 0 : all[opened].to;
  const body = html.slice(start, closed < 0 ? html.length : all[closed].from).trim();
  let rootStyle: string | null = null;
  let at = start;
  for (const t of sent) {
    if (html.slice(at, t.from).trim()) break;
    if ("note" in t) { at = t.to; continue; }
    const style = "name" in t && !t.end ? t.attrs.find(([a]) => a === "style") : undefined;
    if (style) rootStyle = decodeHtml(style[1], true);
    break;
  }
  return { body: head.map((s) => `<style>${s.text}</style>`).join("") + body, rootStyle };
}

export function unsafeSignature(html: string): string | null {
  const read = readSignature(html);
  return "unsafe" in read ? read.unsafe : null;
}

export const signatureText = (html: string) =>
  htmlText(html.replace(/\s+/g, " ").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(div|p|tr|td|li|h[1-6]|table)\s*>/gi, "$&\n"));

export function htmlFromPlainText(text: string): string {
  const escaped = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const spaced = (line: string) => line.replace(/^ /, "&nbsp;").replace(/ {2}/g, " &nbsp;");
  return escaped.split(/\n[^\S\n]*\n(?:[^\S\n]*\n)*/).map((p) => `<p>${p.split("\n").map(spaced).join("<br>")}</p>`).join("");
}

export function typography(style: string | null): string | null {
  if (!style) return null;
  const kept = style.split(";").map((d) => [d.slice(0, d.indexOf(":")).trim().toLowerCase(), d.slice(d.indexOf(":") + 1).trim()])
    .filter(([p, v]) => v && ["font-family", "font-size", "line-height", "color"].includes(p)).map(([p, v]) => `${p}:${v}`);
  return kept.length ? kept.join(";") : null;
}

export function signed(body: string, box: Pick<Settings, "signature" | "signature_html">): { text: string; html?: string } {
  const sig = box.signature_html ? readSignature(box.signature_html) : null;
  if (sig && "unsafe" in sig) throw new Refusal(`The mailbox's HTML signature holds ${sig.unsafe}, so nothing is drafted or sent. Set the signature again with mail_signature_set.`);
  const sigHtml = sig?.body ?? "";
  const sigText = box.signature || (sigHtml ? signatureText(sigHtml) : "");
  const trimmed = body.replace(/\s+$/, "");
  const text = sigText ? `${trimmed}\n\n-- \n${sigText}\n` : body;
  if (!sig || !sigHtml) return { text };
  const type = typography(sig.rootStyle);
  const inner = `${htmlFromPlainText(trimmed)}<br>${sigHtml}`;
  return { text, html: type ? `<div style="${type.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">${inner}</div>` : `<div>${inner}</div>` };
}


export const bare = (r: string) => (/<([^>]+)>$/.exec(r)?.[1] ?? r).trim().toLowerCase();
const domainOf = (address: string) => address.split("@")[1] ?? "fabrik.invalid";

export const crlf = (raw: Buffer) => Buffer.from(raw.toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1");

function composed(options: Record<string, unknown>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const node = new MailComposer(options).compile();
    node.keepBcc = true;
    node.build((err: Error | null, message: Buffer) => err ? reject(err) : resolve(crlf(message)));
  });
}

export function withoutBcc(raw: Buffer): Buffer {
  const text = crlf(raw).toString("latin1");
  const end = text.indexOf("\r\n\r\n");
  const head = end < 0 ? text : text.slice(0, end);
  const kept: string[] = [];
  let dropping = false;
  for (const l of head.split("\r\n")) {
    if (/^[ \t]/.test(l)) { if (!dropping) kept.push(l); continue; }
    dropping = /^\s*bcc\s*:/i.test(l);
    if (!dropping) kept.push(l);
  }
  if (kept.some((l) => /^\s*bcc\s*:/i.test(l))) throw new Refusal("The message's Bcc header could not be taken out, so it is not sent.");
  return Buffer.from(kept.join("\r\n") + (end < 0 ? "" : text.slice(end)), "latin1");
}

export async function compose(box: Mailbox, m: Outgoing, parent: Parent | null = null,
  more: () => Promise<{ files: Attachment[]; invite: Invite | null }> = () => Promise.resolve({ files: [], invite: null })) {
  if (!box.address || !ADDRESS.test(box.address)) throw new Refusal(`The mailbox ${box.name} has no From address. Set it up again on the mail setup card.`);
  const to = m.to ?? [], cc = m.cc ?? [], bcc = m.bcc ?? [];
  if (!to.length && !cc.length && !bcc.length) throw new Refusal("Give at least one recipient, in to, cc or bcc.");
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw new Refusal(`A message goes to ${MAX_RECIPIENTS} recipients at most.`);
  const { files, invite } = await more();
  const messageId = `<${crypto.randomUUID()}@${domainOf(box.address)}>`;
  const { text, html } = signed(m.body, box);
  const raw = await composed({
    from: box.address, to, cc: cc.length ? cc : undefined, bcc: bcc.length ? bcc : undefined, subject: m.subject, text, html, messageId,
    inReplyTo: parent?.messageId, references: parent ? [...parent.references, parent.messageId].join(" ") : undefined,
    attachments: files.map((f) => ({ filename: f.filename, content: f.content, contentType: f.contentType })),
    ...(invite ? { icalEvent: { method: invite.method, filename: "invite.ics", content: invite.content } } : {}),
  });
  return {
    raw, messageId, envelope: { from: box.address, to: [...to, ...cc, ...bcc].map(bare) },
    shown: { from: box.address, to, cc, bcc, envelope_to: [...to, ...cc, ...bcc].map(bare), subject: m.subject, message_id: messageId,
      attachments: files.map((f) => ({ filename: f.filename, size: f.content.length })),
      ...(invite ? { invitation: { method: invite.method.toLowerCase(), event: invite.summary, attendees: invite.attendees } } : {}) },
  };
}

export const why = (error: unknown) => error instanceof Refusal ? error.message : category(error);

export async function afterSending<T>(box: Mailbox, fn: (client: ImapFlow) => Promise<T>, otherwise: (why: string) => T): Promise<T> {
  try { return await using(box, fn); } catch (error) { return otherwise(why(error)); }
}

export const filed = (box: Mailbox, raw: Buffer, messageId: string) =>
  afterSending(box, (client) => fileInSent(client, raw, messageId), (w) => `sent, but not filed in Sent: ${w}`);

export async function fileInSent(client: ImapFlow, raw: Buffer, messageId: string): Promise<string> {
  try {
    const { path } = await folderPath(client, "sent");
    const there = await examine(client, "sent", async () => ((await client.search({ header: { "message-id": messageId } }, { uid: true })) || []).length > 0);
    if (there) return "already in Sent";
    await client.append(path, raw, ["\\Seen"]);
    return "filed in Sent";
  } catch (error) {
    return `sent, but not filed in Sent: ${why(error)}`;
  }
}

const uncertain = new WeakSet<object>();
export const isUncertain = (error: unknown) => typeof error === "object" && error !== null && uncertain.has(error);

export async function send(box: Mailbox, raw: Buffer, envelope: { from: string; to: string[] }): Promise<{ rejected: string[] }> {
  let socket: DenoSocket | undefined;
  const transport = await smtpTransport(box, (s) => socket = s);
  try {
    const info = await transport.sendMail({ raw: withoutBcc(raw), envelope });
    return { rejected: ((info as { rejected?: unknown[] }).rejected ?? []).map(String) };
  } catch (error) {
    if (socket?.dataBegun && typeof error === "object" && error !== null && !(error as { responseCode?: number }).responseCode) uncertain.add(error);
    throw error;
  } finally { try { transport.close(); } catch { } }
}
