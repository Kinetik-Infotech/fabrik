// How text becomes chunks for file search: a file's sections, as the file-search worker cuts them, and a copied
// system's rows, as the intake cuts them. Both use the same sizes, so a row's chunk and a file's chunk read alike.
// mailparser 3.9.12's own decoder of HTML's character references, as _shared/imap.ts uses.
import he from "npm:he@1.2.0";

/** The same shape as _shared/extract.ts's Section, kept here so the chunker needs none of the file readers. */
export interface Section { text: string; place: string | null }
export interface Chunk { ordinal: number; place: string | null; body: string; section: number }

/** About 300 tokens, well inside the 512 gte-small reads, with room for the overlap. */
export const CHUNK_SIZE = 1200;
export const OVERLAP = 200;
/** This chunker's number, recorded with each file it reads. Raise it with file_search.current_chunker() whenever a change
 * to the chunks means files an older chunker read should be read again. */
export const CHUNKER = 4;

/** `i`, or one before it when `i` falls between the two halves of a character such as an emoji, so no cut splits one. */
export function safeEnd(text: string, i: number): number {
  if (i <= 0 || i >= text.length) return i;
  const unit = text.charCodeAt(i);
  return unit >= 0xdc00 && unit <= 0xdfff && (text.charCodeAt(i - 1) & 0xfc00) === 0xd800 ? i - 1 : i;
}

/** The last `n` characters, starting at a word. */
function tail(text: string, n: number): string {
  if (text.length <= n) return text;
  const from = safeEnd(text, text.length - n);
  const space = text.indexOf(" ", from);
  return text.slice(space === -1 ? from : space + 1);
}

/** Where to end a piece that starts at `start` and may run to `end`: at a line end, else a sentence end, else a space,
 * each only in the back half of the piece; else at `end`, never between the halves of a character. */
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

/** A paragraph longer than a chunk, cut into overlapping pieces at line ends, sentence ends or spaces where it can be. */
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

/** One line of a WhatsApp chat file, as the whatsapp plugin's archive.mjs writes it:
 * `- HH:MM **Sender:** text <!-- wa:id -->`, with the message's later lines indented by two spaces under it. */
const CHAT_LINE = /^- (\d{2}):(\d{2}) \*\*(.+?):\*\* ?(.*)$/;
const WA_ID = /\s*<!-- wa:[A-Za-z0-9_.-]+ -->\s*$/;
const WA_CHAT = /<!-- wa-chat:\S+ -->/g;
/** A gap this long between two messages always starts a new chunk. */
export const CHAT_GAP_MINUTES = 30;

interface Message { day: string | null; minute: number; time: string; sender: string; text: string }
const DAY_LINE = /^## (\d{4}-\d{2}-\d{2})\s*$/;

/** A section's messages when it holds a chat's days: its first line after any heading is a message line, and every
 * other line is one, indented under one, or a `## yyyy-mm-dd` day line. Each message keeps its day. A section can hold
 * several days when a message opens a code block it never closes, so the day lines are read here, not left to the
 * Markdown reader. Otherwise null. */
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

/** A chat's chunks: runs of whole messages of one day, closed at the chunk size, at a new day or before a gap of
 * CHAT_GAP_MINUTES. Each starts with a line naming its senders and is placed by the chat's title, the day and the times
 * of its first and last message. A message longer than a chunk is cut, each piece keeping its time and sender. No
 * overlap: each chunk starts on a message. */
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

/** Chunks of at most `size` characters, joined at paragraph ends, each overlapping the one before
 * within its section; a chat's day is chunked by runs of messages instead. No chunk crosses a section; each names its
 * section by position. */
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
        // Its pieces already overlap each other, so they become chunks as they are.
        flush();
        const pieces = cut(paragraph, size, overlap);
        pieces.forEach(push);
        current = tail(pieces[pieces.length - 1], overlap);
        continue;
      }
      if (current.length + 2 + paragraph.length > size) {
        flush();
        // The overlap is dropped when keeping it would take the chunk past the size.
        if (current.length + 2 + paragraph.length > size) current = "";
      }
      current = current ? `${current}\n\n${paragraph}` : paragraph;
      fresh = true;
    }
    if (fresh) push(current);
  }
  return out;
}

// ---- Copied rows ----

/** Which fields of a copied object are text: `title` names the row, `body` holds its long text, `labels` are the short
 * fields it is found by. With `run` set, rows that share the `run.by` field are chunked together in date order. With
 * `quote` true, as for mail, each body field loses the thread it quotes and its signature. */
export type TextSpec = { title: string; body: string[]; labels: string[]; run: { by: string; gap_minutes: number } | null; quote: boolean };

/** A mail object's text fields until the source record sets its own. */
export const MAIL_TEXT: TextSpec = { title: "subject", body: ["text"], labels: ["from", "to", "date"], run: null, quote: true };
/** A calendar object's text fields until the source record sets its own. */
export const CALENDAR_TEXT: TextSpec = { title: "summary", body: ["description"], labels: ["start", "location", "organiser"], run: null, quote: false };
/** The most bytes of one field a row's text keeps, in UTF-8. */
export const FIELD_BYTES = 64 * 1024;

/** Text cut to FIELD_BYTES in UTF-8, at a character's edge. */
export function clipField(value: string): string {
  if (value.length <= FIELD_BYTES / 4) return value;
  const encoded = new TextEncoder().encode(value);
  return encoded.length <= FIELD_BYTES ? value : new TextDecoder().decode(encoded.subarray(0, FIELD_BYTES)).replace(/\uFFFD$/, "");
}

export interface RowSection extends Section { key: string; date: string | null }
export interface RowChunk extends Chunk { row_key: string; body_hash: string }

/** A field's value as one line of text: a list joined with commas, an address as `name <address>`, a date in ISO form. */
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

/** A date field as an ISO timestamp, or null when it holds no date. */
function isoDate(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(typeof value === "number" || typeof value === "bigint" ? Number(value) : String(value));
  return isNaN(d.getTime()) ? null : d.toISOString();
}

/** A short field's value as one line of text, as a row's labels give it: a person or a list kept as JSON text, as a
 * calendar's organiser is, is read as what it holds. */
export function fieldText(value: unknown): string {
  if (typeof value === "string" && /^\s*[[{][\s\S]*[\]}]\s*$/.test(value)) {
    try { return shown(JSON.parse(value)); } catch { /* plain text that looks like JSON */ }
  }
  return shown(value);
}

/** A row's title line and `label: value` lines, which every piece of the row starts with. */
function rowHead(row: Record<string, unknown>, spec: TextSpec): string {
  const title = shown(row[spec.title]);
  const labels = spec.labels.map((l) => [l, fieldText(row[l])]).filter(([, v]) => v).map(([l, v]) => `${l}: ${v}`);
  const response = spec === CALENDAR_TEXT ? ownResponse(row) : null;
  return [title, ...labels, response ? `Your response: ${response}` : ""].filter(Boolean).join("\n");
}

const RESPONSES: Record<string, string> = { accepted: "accepted", declined: "declined", tentative: "maybe", needsaction: "not answered" };
/** The person's own answer to a calendar event, from the attendee marked self, as Google Calendar gives it, or null. */
export function ownResponse(row: Record<string, unknown>): string | null {
  let list = row.attendees;
  if (typeof list === "string") { try { list = JSON.parse(list); } catch { return null; } }
  if (!Array.isArray(list)) return null;
  const self = list.find((a) => a && typeof a === "object" && (a as Record<string, unknown>).self === true) as Record<string, unknown> | undefined;
  const status = typeof self?.responseStatus === "string" ? self.responseStatus.toLowerCase() : "";
  return RESPONSES[status] ?? null;
}

/** A row's body fields, each cut to FIELD_BYTES, turned from HTML to text when it is HTML, and with `spec.quote` cut to
 * the sender's own words. */
function rowBody(row: Record<string, unknown>, spec: TextSpec): string[] {
  return spec.body.map((f) => {
    const v = row[f];
    if (typeof v !== "string") return shown(v);
    const text = htmlText(clipField(v));
    return (spec.quote ? ownText(text) : text).trim();
  }).filter(Boolean);
}

/** One section per row: its title line, its `label: value` lines, a blank line and its body fields, joined by blank
 * lines. A row with no title and no body is left out. A row with no title is placed by its key, and one with no date
 * without a date. */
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

/** The hex SHA-256 of a chunk's text. */
async function hashOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A row's pieces: the whole section when it fits a chunk, else its body cut as file search cuts a long paragraph,
 * each piece starting with the row's head. */
function rowPieces(section: RowSection, head: string): string[] {
  if (section.text.length <= CHUNK_SIZE) return [section.text];
  const body = head && section.text.startsWith(head) ? section.text.slice(head.length).trim() : section.text;
  const room = Math.max(CHUNK_SIZE - (head ? head.length + 2 : 0), CHUNK_SIZE / 4);
  const pieces = splitChunks([{ text: body, place: null }], room, Math.min(OVERLAP, room / 4)).map((c) => c.body);
  return pieces.map((p) => (head ? `${head}\n\n${p}` : p));
}

/** The chunks of a set of rows' sections. With `spec.run` null each row is chunked alone. With `spec.run` set, rows
 * sharing the `run.by` field are joined in date order into chunks of at most CHUNK_SIZE, and a gap of `run.gap_minutes`
 * or more starts a new chunk; a run's chunk carries its first row's key, place and section. `rows` gives each section's
 * row by its key, in the field `key` when given, else the first field that holds every section's key. */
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

/** The field of `rows` that holds every section's key, tried in the first row's field order. */
function keyFieldOf(sections: RowSection[], rows: Record<string, unknown>[]): string | null {
  if (!sections.length || !rows.length) return null;
  const keys = new Set(sections.map((s) => s.key));
  for (const field of Object.keys(rows[0])) {
    const held = new Set(rows.map((r) => shown(r[field])));
    if ([...keys].every((k) => held.has(k))) return field;
  }
  return null;
}

// ---- An email's own text ----

const WROTE = /^\s*On\s.*\bwrote:\s*$/i;
const ORIGINAL = /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i;
const FROM = /^\s*\*?From:\*?\s/i;
const SENT_OR_DATE = /^\s*\*?(Sent|Date):\*?\s/i;
const UNDERSCORES = /^\s*_{10,}\s*$/;
const SIGNATURE = /^-- ?$/;

/** An email body without the thread it quotes and without its signature. The thread is cut at the first of: an
 * `On … wrote:` line, over up to two lines; `-----Original Message-----`; a `From:` line with `Sent:` or `Date:` within
 * the next 4 lines; a line of 10 or more underscores; a closing block of `>` lines. The signature is cut at the last
 * `-- ` line. When nothing would be left, the body is given back whole. */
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

/** An HTML body as text, with a line break for each break, paragraph, row and block. A body is HTML when its first
 * character other than a space is `<` and it holds `</`; any other body is given back as it is. */
export function htmlText(body: string): string {
  if (!/^\s*</.test(body) || !body.includes("</")) return body;
  const broken = body
    .replace(/<!--[\s\S]*?(-->|$)/g, " ")
    .replace(/<(script|style|head|title)\b[\s\S]*?(<\/\1\s*>|$)/gi, " ")
    .replace(/<br\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table|ul|ol|pre)\s*>|<(hr|blockquote|p|div|tr|li)\b[^>]*>/gi, "\n");
  return he.decode(stripTags(broken))
    // Each pattern is one character class repeated, so it takes time in step with the text's length.
    .replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** HTML with each tag made a space, in one pass: a tag starts at < before a letter, /, ! or ?, and ends at the first >
 * outside quotes. Any other < is text, and so is a tag never closed, from its < on. The same as _shared/imap.ts's. */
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
