import he from "npm:he@1.2.0";

export interface Section { text: string; place: string | null }
export interface Chunk { ordinal: number; place: string | null; body: string; section: number }

export const CHUNK_SIZE = 1200;
export const OVERLAP = 200;
export const CHUNKER = 4;

export function safeEnd(text: string, i: number): number {
  if (i <= 0 || i >= text.length) return i;
  const unit = text.charCodeAt(i);
  return unit >= 0xdc00 && unit <= 0xdfff && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800 ? i - 1 : i;
}

function tail(text: string, n: number): string {
  if (text.length <= n) return text;
  const from = safeEnd(text, text.length - n);
  const space = text.indexOf(" ", from);
  return text.slice(space === -1 ? from : space + 1);
}

function cutAt(text: string, start: number, end: number, size: number): number {
  const floor = start + size / 2;
  const line = text.lastIndexOf("\n", end - 1);
  if (line > floor) return line + 1;
  let sentence = -1;
  for (const m of text.slice(start, end).matchAll(/[.?!。]\s/g)) sentence = start + m.index! + 1;
  if (sentence > floor) return sentence;
  const space = text.lastIndexOf(" ", end);
  if (space > floor) return space;
  return safeEnd(text, end);
}

function cut(paragraph: string, size: number, overlap: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < paragraph.length) {
    let end = Math.min(start + size, paragraph.length);
    if (end < paragraph.length) end = cutAt(paragraph, start, end, size);
    pieces.push(paragraph.slice(start, end).trim());
    if (end >= paragraph.length) break;
    start = Math.max(safeEnd(paragraph, end - overlap), start + 1);
  }
  return pieces.filter(Boolean);
}

const CHAT_LINE = /^- (\d{2}):(\d{2}) \*\*(.+?):\*\* ?(.*)$/;
const WA_ID = /\s*<!-- wa:[A-Za-z0-9_.-]+ -->\s*$/;
const WA_CHAT = /<!-- wa-chat:\S+ -->/g;
export const CHAT_GAP_MINUTES = 30;

interface Message { day: string | null; minute: number; time: string; sender: string; text: string }
const DAY_LINE = /^## (\d{4}-\d{2}-\d{2})\s*$/;

function chatMessages(text: string, sectionDay: string | null): Message[] | null {
  const lines = text.split("\n").filter((l) => l.trim() && (DAY_LINE.test(l) || !/^ {0,3}#{1,6}\s/.test(l)));
  const first = lines.find((l) => !DAY_LINE.test(l));
  if (!first || !CHAT_LINE.test(first)) return null;
  const messages: Message[] = [];
  let day = sectionDay;
  for (const line of lines) {
    const d = line.match(DAY_LINE);
    if (d) { day = d[1]; continue; }
    const m = line.match(CHAT_LINE);
    if (m) {
      messages.push({ day, minute: Number(m[1]) * 60 + Number(m[2]), time: `${m[1]}:${m[2]}`, sender: m[3], text: m[4].replace(WA_ID, "") });
    } else if (line.startsWith("  ")) {
      const last = messages[messages.length - 1];
      last.text = `${last.text}\n${line.slice(2).replace(WA_ID, "")}`;
    } else return null;
  }
  return messages;
}

function chatChunks(messages: Message[], title: string | null, size: number): { place: string | null; body: string }[] {
  const out: { place: string | null; body: string }[] = [];
  let run: { day: string | null; first: string; last: string; senders: Set<string>; lines: string[] } | null = null;
  const header = (senders: Set<string>) => `${[...senders].join(", ")}:`;
  const where = (day: string | null, first: string, last: string) =>
    `${[title, day].filter(Boolean).join(" › ")}${title || day ? " " : ""}${first === last ? first : `${first} to ${last}`}`;
  const close = () => {
    if (run) out.push({ place: where(run.day, run.first, run.last), body: [header(run.senders), ...run.lines].join("\n") });
    run = null;
  };
  let previous: Message | null = null;
  for (const m of messages) {
    const line = `${m.time} ${m.sender}: ${m.text}`;
    if (previous && (m.day !== previous.day || m.minute - previous.minute >= CHAT_GAP_MINUTES)) close();
    previous = m;
    const alone = header(new Set([m.sender])).length + 1 + line.length;
    if (alone > size) {
      close();
      const prefix = `${m.time} ${m.sender}: `;
      for (const piece of cut(m.text, Math.max(size - header(new Set([m.sender])).length - 1 - prefix.length, size / 4), 0))
        out.push({ place: where(m.day, m.time, m.time), body: `${header(new Set([m.sender]))}\n${prefix}${piece}` });
      continue;
    }
    if (run) {
      const senders = new Set([...run.senders, m.sender]);
      const length = header(senders).length + run.lines.reduce((n, l) => n + 1 + l.length, 0) + 1 + line.length;
      if (length > size) close();
    }
    if (!run) run = { day: m.day, first: m.time, last: m.time, senders: new Set(), lines: [] };
    run.senders.add(m.sender);
    run.lines.push(line);
    run.last = m.time;
  }
  close();
  return out;
}

export function splitChunks(sections: Section[], size = CHUNK_SIZE, overlap = OVERLAP): Chunk[] {
  const out: Chunk[] = [];
  for (const [index, section] of sections.entries()) {
    const raw = section.text.replace(/\r\n?/g, "\n").replace(WA_CHAT, "");
    const placed = section.place?.match(/^(.*?)(?: › )?(\d{4}-\d{2}-\d{2})$/);
    const messages = chatMessages(raw, placed ? placed[2] : null);
    if (messages) {
      for (const c of chatChunks(messages, placed ? placed[1] || null : section.place, size)) out.push({ ordinal: out.length, place: c.place, body: c.body, section: index });
      continue;
    }
    const text = raw.replace(/[ \t]+/g, " ").trim();
    const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    let current = "";
    let fresh = false;
    const push = (body: string) => out.push({ ordinal: out.length, place: section.place, body: body.trim(), section: index });
    const flush = () => {
      if (fresh) push(current);
      current = tail(current, overlap);
      fresh = false;
    };
    for (const paragraph of paragraphs) {
      if (paragraph.length > size) {
        flush();
        const pieces = cut(paragraph, size, overlap);
        pieces.forEach(push);
        current = tail(pieces[pieces.length - 1], overlap);
        continue;
      }
      if (current.length + 2 + paragraph.length > size) {
        flush();
        if (current.length + 2 + paragraph.length > size) current = "";
      }
      current = current ? `${current}\n\n${paragraph}` : paragraph;
      fresh = true;
    }
    if (fresh) push(current);
  }
  return out;
}


export type TextSpec = { title: string; body: string[]; labels: string[]; run: { by: string; gap_minutes: number } | null; quote: boolean };

export const MAIL_TEXT: TextSpec = { title: "subject", body: ["text"], labels: ["from", "to", "date"], run: null, quote: true };
export const CALENDAR_TEXT: TextSpec = { title: "summary", body: ["description"], labels: ["start", "location", "organiser"], run: null, quote: false };
export const FIELD_BYTES = 64 * 1024;

export function clipField(value: string): string {
  if (value.length <= FIELD_BYTES / 4) return value;
  const encoded = new TextEncoder().encode(value);
  return encoded.length <= FIELD_BYTES ? value : new TextDecoder().decode(encoded.subarray(0, FIELD_BYTES)).replace(/\uFFFD$/, "");
}

export interface RowSection extends Section { key: string; date: string | null }
export interface RowChunk extends Chunk { row_key: string; body_hash: string }

function shown(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return isNaN(value.getTime()) ? "" : value.toISOString();
  if (Array.isArray(value)) return value.map(shown).filter(Boolean).join(", ");
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name : "";
    const address = typeof o.address === "string" ? o.address : typeof o.email === "string" ? o.email : "";
    if (name || address) return name && address ? `${name} <${address}>` : name || address;
    return JSON.stringify(value);
  }
  return clipField(String(value)).replace(/\s+/g, " ").trim();
}

function isoDate(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(typeof value === "number" || typeof value === "bigint" ? Number(value) : String(value));
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export function fieldText(value: unknown): string {
  if (typeof value === "string" && /^\s*[[{][\s\S]*[\]}]\s*$/.test(value)) {
    try { return shown(JSON.parse(value)); } catch { }
  }
  return shown(value);
}

function rowHead(row: Record<string, unknown>, spec: TextSpec): string {
  const title = shown(row[spec.title]);
  const labels = spec.labels.map((l) => [l, fieldText(row[l])]).filter(([, v]) => v).map(([l, v]) => `${l}: ${v}`);
  const response = spec === CALENDAR_TEXT ? ownResponse(row) : null;
  return [title, ...labels, response ? `Your response: ${response}` : ""].filter(Boolean).join("\n");
}

const RESPONSES: Record<string, string> = { accepted: "accepted", declined: "declined", tentative: "maybe", needsaction: "not answered" };
export function ownResponse(row: Record<string, unknown>): string | null {
  let list = row.attendees;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch { return null; } }
  if (!Array.isArray(list)) return null;
  const self = list.find((a) => a && typeof a === "object" && (a as Record<string, unknown>).self === true) as Record<string, unknown> | undefined;
  const status = typeof self?.responseStatus === "string" ? self.responseStatus.toLowerCase() : "";
  return RESPONSES[status] ?? null;
}

function rowBody(row: Record<string, unknown>, spec: TextSpec): string[] {
  return spec.body.map((f) => {
    const v = row[f];
    if (typeof v !== "string") return shown(v);
    const text = htmlText(clipField(v));
    return (spec.quote ? ownText(text) : text).trim();
  }).filter(Boolean);
}

export function rowSections(rows: Record<string, unknown>[], spec: TextSpec, o: { system: string; object: string; key: string; date: string | null }): RowSection[] {
  const out: RowSection[] = [];
  for (const row of rows) {
    const title = shown(row[spec.title]);
    const body = rowBody(row, spec);
    if (!title && !body.length) continue;
    const key = shown(row[o.key]);
    const date = o.date ? isoDate(row[o.date]) : null;
    const head = rowHead(row, spec);
    const text = [head, body.join("\n\n")].filter(Boolean).join("\n\n");
    const place = `${o.system} › ${o.object} › ${title || key}${date ? ` (${date.slice(0, 10)})` : ""}`;
    out.push({ text, place, key, date });
  }
  return out;
}

async function hashOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function rowPieces(section: RowSection, head: string): string[] {
  if (section.text.length <= CHUNK_SIZE) return [section.text];
  const body = head && section.text.startsWith(head) ? section.text.slice(head.length).trim() : section.text;
  const room = Math.max(CHUNK_SIZE - (head ? head.length + 2 : 0), CHUNK_SIZE / 4);
  const pieces = splitChunks([{ text: body, place: null }], room, Math.min(OVERLAP, room / 4)).map((c) => c.body);
  return pieces.map((p) => (head ? `${head}\n\n${p}` : p));
}

export async function rowChunks(sections: RowSection[], spec: TextSpec, rows: Record<string, unknown>[], key?: string): Promise<RowChunk[]> {
  const byKey = new Map<string, Record<string, unknown>>();
  const keyField = key ?? keyFieldOf(sections, rows);
  if (keyField) for (const row of rows) { const k = shown(row[keyField]); if (!byKey.has(k)) byKey.set(k, row); }
  const headOf = (s: RowSection) => {
    const row = byKey.get(s.key);
    if (row) return rowHead(row, spec);
    const blank = s.text.indexOf("\n\n");
    return blank === -1 ? s.text : s.text.slice(0, blank);
  };
  const out: RowChunk[] = [];
  const push = async (body: string, s: RowSection, index: number) =>
    out.push({ ordinal: out.length, place: s.place, body, section: index, row_key: s.key, body_hash: await hashOf(body) });

  if (!spec.run) {
    for (const [index, s] of sections.entries()) for (const piece of rowPieces(s, headOf(s))) await push(piece, s, index);
    return out;
  }

  const run = spec.run;
  const groups = new Map<string, { s: RowSection; index: number }[]>();
  for (const [index, s] of sections.entries()) {
    const by = shown(byKey.get(s.key)?.[run.by]);
    if (!groups.has(by)) groups.set(by, []);
    groups.get(by)!.push({ s, index });
  }
  for (const group of groups.values()) {
    const ordered = group.map((g, n) => ({ ...g, n })).sort((a, b) => {
      const ta = a.s.date ? Date.parse(a.s.date) : Infinity, tb = b.s.date ? Date.parse(b.s.date) : Infinity;
      return ta === tb ? a.n - b.n : ta < tb ? -1 : 1;
    });
    type Run = { first: { s: RowSection; index: number }; parts: string[]; length: number; last: string | null };
    const open: { run: Run | null } = { run: null };
    const close = async () => {
      if (open.run) await push(open.run.parts.join("\n\n"), open.run.first.s, open.run.first.index);
      open.run = null;
    };
    for (const g of ordered) {
      if (g.s.text.length > CHUNK_SIZE) {
        await close();
        for (const piece of rowPieces(g.s, headOf(g.s))) await push(piece, g.s, g.index);
        continue;
      }
      const r = open.run;
      const gap = r?.last && g.s.date ? (Date.parse(g.s.date) - Date.parse(r.last)) / 60_000 : 0;
      if (r && (gap >= run.gap_minutes || r.length + 2 + g.s.text.length > CHUNK_SIZE)) await close();
      open.run ??= { first: g, parts: [], length: -2, last: null };
      open.run.parts.push(g.s.text);
      open.run.length += 2 + g.s.text.length;
      open.run.last = g.s.date ?? open.run.last;
    }
    await close();
  }
  return out;
}

function keyFieldOf(sections: RowSection[], rows: Record<string, unknown>[]): string | null {
  if (!sections.length || !rows.length) return null;
  const keys = new Set(sections.map((s) => s.key));
  for (const field of Object.keys(rows[0])) {
    const held = new Set(rows.map((r) => shown(r[field])));
    if ([...keys].every((k) => held.has(k))) return field;
  }
  return null;
}


const WROTE = /^\s*On\s.*\bwrote:\s*$/i;
const ORIGINAL = /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i;
const FROM = /^\s*\*?From:\*?\s/i;
const SENT_OR_DATE = /^\s*\*?(Sent|Date):\*?\s/i;
const UNDERSCORES = /^\s*_{10,}\s*$/;
const SIGNATURE = /^-- ?$/;

export function ownText(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let cut = lines.length;
  for (let i = 0; i < lines.length && cut === lines.length; i++) {
    const line = lines[i];
    if (WROTE.test(line) || (/^\s*On\s/i.test(line) && i + 1 < lines.length && WROTE.test(`${line} ${lines[i + 1]}`))) cut = i;
    else if (ORIGINAL.test(line) || UNDERSCORES.test(line)) cut = i;
    else if (FROM.test(line) && lines.slice(i + 1, i + 5).some((l) => SENT_OR_DATE.test(l))) cut = i;
  }
  let end = cut;
  while (end > 0 && !lines[end - 1].trim()) end--;
  let start = end;
  while (start > 0 && /^\s*>/.test(lines[start - 1])) start--;
  if (start < end) cut = start;
  let own = lines.slice(0, cut);
  const sig = own.findLastIndex((l) => SIGNATURE.test(l));
  if (sig !== -1) own = own.slice(0, sig);
  const text = own.join("\n").trim();
  return text ? text : body;
}

export function htmlText(body: string): string {
  if (!/^\s*</.test(body) || !body.includes("</")) return body;
  const broken = body
    .replace(/<!--[\s\S]*?(-->|$)/g, " ")
    .replace(/<(script|style|head|title)\b[\s\S]*?(<\/\1\s*>|$)/gi, " ")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table|ul|ol|pre)\s*>|<(hr|blockquote|p|div|tr|li)\b[^>]*>/gi, "\n");
  return he.decode(stripTags(broken))
    .replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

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
