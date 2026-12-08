// The intake: the one path from a copier to fabrik. source-watch's mail and calendar checks, source-pull's hosted pulls
// and the connector's take_rows tool each hand it a page of one object's rows. In order, it saves each row's attached
// files beside the copy, writes the rows as Parquet, one file a day, records each file's rows for search with
// file_search.take_rows, and notes each row with text as a new item with fabrik_private.note_new_items, which queues
// triage. File search reads each saved attachment itself.
//
// Which fields of an object are text is set in its source record, as objects[].text. Until it is, a mail source's
// messages use MAIL_TEXT and a calendar's events CALENDAR_TEXT. An object with no text is kept as rows only: none of it
// is indexed, and no item is noted.
//
// indexCopy records a copy made before the intake: it reads the Parquet file's rows, 500 at a time, records them for
// search and notes them as history, and writes no new file.
import type postgres from "npm:postgres@3.4.9";
import { parquetMetadataAsync, parquetReadObjects } from "npm:hyparquet@1.33.2";
import { CALENDAR_TEXT, fieldText, MAIL_TEXT, rowChunks, type RowChunk, rowSections, type RowSection, type TextSpec } from "./chunk.ts";
import { createHash } from "node:crypto";
import { dayOf, toParquet } from "./parquet.ts";
import { kindOf } from "./kinds.ts";
import { isSpam, type SuspectReason } from "./suspect.ts";

/** The most bytes of an attachment the intake saves, and how many rows indexCopy reads at a time. */
export const ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const READ_ROWS = 500;
const PARQUET = "application/vnd.apache.parquet";

/** One attachment of a row, as a copier lists it: part names it in the message, path is where it was saved, and skipped
 * says why it wasn't: type, a file search doesn't read; size, over ATTACHMENT_BYTES; failed, the fetch or the save went
 * wrong; suspect, the email is suspect, so the attachment was never fetched; link, a link to a file kept elsewhere, such
 * as a Google Calendar event's Drive file, with its fileUrl and title and no file of its own. */
export type Attachment = { filename: string; size?: number; mime_type?: string; part?: string; path?: string; skipped?: string; [k: string]: unknown };
type Row = Record<string, unknown>;
type Sql = postgres.Sql | postgres.TransactionSql;

export type IntakeOpts = {
  /** true when the rows only fill in the past, such as a system's first copy: no one is shown them. */
  history: boolean;
  /** Stores bytes at a path in the scope's bucket, replacing a file there when replace is true. */
  upload: (bucket: string, path: string, bytes: ArrayBuffer | Uint8Array, replace: boolean, type: string) => Promise<void>;
  /** The Parquet file's path for one day's rows, chosen by the caller as before. */
  path: (day: string, rows: Row[]) => string | Promise<string>;
  /** Whether the Parquet file replaces one at its path. */
  replace?: boolean;
  /** One attachment's bytes, or null when it is larger than ATTACHMENT_BYTES. Left out, attachments are kept as listed. */
  attachment?: (row: Row, att: Attachment) => Promise<Uint8Array | null>;
  /** The object's text fields, in place of the source record's or the default. null keeps the rows as rows only. */
  text?: TextSpec | null;
  /** The system's name, as places name it. The source record's system by default. */
  system?: string;
  /** The rows' key and date fields, in place of the source record's. */
  key?: string;
  date?: string | null;
  /** Today, yyyy-mm-dd, for a row with no date. */
  today?: string;
  /** The reasons each row, by its key, is suspect, as _shared/suspect.ts finds them. A suspect row's attachments are not
   * fetched, and a row the server marked spam is noted as noise, with no triage. */
  suspect?: Map<string, SuspectReason[]>;
  /** true when the server fetched the rows from the system itself, as source-watch and source-pull do. A fetched row
   * replaces a row a person gave with the same key. */
  fetched?: boolean;
};

export type IntakeResult = {
  rows: number; paths: string[]; indexed: number; reused: number; noted: number; history: number; queued: number;
  attachments: { saved: number; skipped: number };
};

type ObjectSpec = { name?: string; key?: string; date?: string; text?: unknown; history_done?: boolean };
type SourceInfo = { scope: string; system: string; via: string | null; object: ObjectSpec | null };

/** The source's record, as fabrik_private.source_of gives it, and its object's entry. Null when fabrik has no one record
 * of that name. */
export async function sourceInfo(sql: Sql, source: string, object: string): Promise<SourceInfo | null> {
  const [{ s }] = await sql`select fabrik_private.source_of(${source}) as s`;
  if (!s?.scope) return null;
  const objects = Array.isArray(s.detail?.objects) ? s.detail.objects as ObjectSpec[] : [];
  return { scope: String(s.scope), system: String(s.detail?.system ?? source), via: s.detail?.via ?? null, object: objects.find((o) => o?.name === object) ?? null };
}

/** Whether a source's object is a mailbox's messages, whose bodies quote earlier mail. */
const mailLike = (source: string, object: string, info: SourceInfo | null) =>
  object === "messages" && (/(^|_)mail(_|$)/.test(source) || info?.via === "mailbox");

/** An object's text fields: the source record's, else the default for a mail source's messages or a calendar's events,
 * else null. A source record's text cuts quoted threads when it says quote, and otherwise only for a mailbox's
 * messages. */
export function textOf(source: string, object: string, info: SourceInfo | null): TextSpec | null {
  const t = info?.object?.text as Record<string, unknown> | undefined;
  if (t && typeof t === "object" && typeof t.title === "string" && Array.isArray(t.body)) {
    const run = t.run && typeof t.run === "object" && typeof (t.run as Row).by === "string"
      ? { by: String((t.run as Row).by), gap_minutes: Number((t.run as Row).gap_minutes ?? 30) || 30 } : null;
    const quote = typeof t.quote === "boolean" ? t.quote : mailLike(source, object, info);
    return { title: t.title, body: t.body.map(String), labels: Array.isArray(t.labels) ? t.labels.map(String) : [], run, quote };
  }
  if (mailLike(source, object, info)) return MAIL_TEXT;
  if (object === "events" && (/(^|_)calendar(_|$)/.test(source) || info?.via === "feed")) return CALENDAR_TEXT;
  return null;
}

/** An object's date field: the source record's, else the default text's own. */
const dateOf = (info: SourceInfo | null, spec: TextSpec | null) =>
  info?.object?.date ?? (spec === MAIL_TEXT ? "date" : spec === CALENDAR_TEXT ? "start" : null);

/** A row's attachments, as a list, from a list or its JSON text. */
function attachmentsOf(row: Row): Attachment[] | null {
  let v = row.attachments;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  return Array.isArray(v) ? v.filter((a) => a && typeof a === "object").map((a) => isLink(a)
    ? { ...a, filename: String(a.title ?? "link"), skipped: a.skipped ?? "link" }
    : { ...a, filename: String(a.filename ?? "attachment") }) : null;
}

/** Whether an attachment is a link to a file kept elsewhere: a fileUrl and no file name of its own. */
function isLink(a: Record<string, unknown>): boolean {
  return typeof a.fileUrl === "string" && (a.filename === undefined || a.filename === null || a.filename === "");
}

/** A filename as a path's last part: each accent taken off, each character Storage does not take as _, at most 200
 * characters with its extension kept, or attachment. */
export function fileName(filename: string): string {
  const plain = String(filename ?? "").normalize("NFKD").replace(/\p{M}/gu, "").replace(/[\u0000-\u001F\u007F-\u009F]/g, " ");
  let name = plain.replace(/[^\w!\-.*'() &$@=;:+,]/g, "_").replace(/ {2,}/g, " ").trim();
  if (!name || /^\.+$/.test(name)) name = "attachment";
  if (name.length > 200) {
    const ext = /\.[^. ]{1,20}$/.exec(name)?.[0] ?? "";
    name = name.slice(0, 200 - ext.length).trim() + ext;
  }
  return name;
}

/** A key as one part of a path: each character other than a letter, a digit, _, . or - written as _. When that changes
 * the key, or the key is empty, only dots or over 200 characters, the cleaned key cut to 190 characters, then - and the
 * first 8 hex digits of the key's SHA-256, so two keys never share a folder. fabrik_attachment_folder gives the same. */
// One character, a letter outside the basic plane too, is one _, as PostgreSQL's fabrik_attachment_folder makes it.
export function keyPart(key: string): string {
  const clean = key.replace(/[^A-Za-z0-9_.\-]/gu, "_");
  if (clean === key && key.length >= 1 && key.length <= 200 && !/^\.+$/.test(key)) return key;
  return `${clean.slice(0, 190)}-${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 8)}`;
}
/** Where a row's attachments are saved. */
export const attachmentFolder = (source: string, key: string) => `sources/${source}/attachments/${keyPart(key)}/`;
/** Whether a path climbs out of its folder, or names the folder itself, by a . or .. part. */
const climbs = (path: string) => path.split("/").some((p) => p === "." || p === "..");

const shown = (v: unknown) => v == null ? "" : String(v);
const plain = (v: unknown): unknown => typeof v === "bigint" ? Number(v) : v instanceof Date ? v.toISOString() : v;

/** Saves each row's attachments, setting path or skipped on each, and the row's list to match. Gives how many were
 * saved and skipped. */
async function saveAttachments(scope: string, source: string, keyField: string, rows: Row[], opts: IntakeOpts) {
  let saved = 0, skipped = 0;
  for (const row of rows) {
    const list = attachmentsOf(row);
    if (!list) continue;
    const key = shown(row[keyField]);
    const folder = attachmentFolder(source, key);
    const used = new Set<string>();
    const suspect = Boolean(opts.suspect?.get(key)?.length);
    for (const att of list) {
      if (att.path) {
        // Saved before the rows were taken, as a session saves a pulled email's attachments: kept only in its folder,
        // and never by a path that climbs out of it.
        const given = String(att.path);
        if (!given.startsWith(folder) || given.length === folder.length || climbs(given)) delete att.path; else { used.add(given); saved++; continue; }
      }
      if (att.skipped) { skipped++; continue; }
      if (suspect) { att.skipped = "suspect"; skipped++; continue; }
      if (!kindOf(att.mime_type ?? null, att.filename)) { att.skipped = "type"; skipped++; continue; }
      if (!opts.attachment) {
        if (Number(att.size ?? 0) > ATTACHMENT_BYTES) { att.skipped = "size"; skipped++; }
        continue;
      }
      let bytes: Uint8Array | null;
      try { bytes = await opts.attachment(row, att); } catch { att.skipped = "failed"; skipped++; continue; }
      if (!bytes || bytes.length > ATTACHMENT_BYTES) { att.skipped = "size"; skipped++; continue; }
      let path = folder + fileName(att.filename);
      for (let n = 2; used.has(path); n++) path = folder + fileName(att.filename).replace(/(\.[^.]*)?$/, `-${n}$1`);
      try {
        await opts.upload(scope, path, bytes, true, att.mime_type || "application/octet-stream");
      } catch {
        att.skipped = "failed"; skipped++; continue;
      }
      used.add(path);
      att.path = path;
      saved++;
    }
    row.attachments = list;
  }
  return { saved, skipped };
}

/** The sections and chunks of a set of rows, as take_rows takes them, numbered from the given ordinals. */
async function textOfRows(rows: Row[], spec: TextSpec, o: { system: string; object: string; key: string; date: string | null }, from = { section: 0, chunk: 0 }) {
  const sections = rowSections(rows, spec, o);
  const chunks = await rowChunks(sections, spec, rows, o.key);
  return {
    sections,
    sectionsJson: sections.map((s, i) => ({ ordinal: from.section + i, place: s.place, body: s.text })),
    chunksJson: chunks.map((c: RowChunk) => ({ ordinal: from.chunk + c.ordinal, place: c.place, body: c.body, section: from.section + c.section, row_key: c.row_key, body_hash: c.body_hash })),
  };
}

/** The new items of a set of rows' sections: each row's key, date, sender, title, text and attachments, whether the
 * person sent it, as a mailbox's Sent folder's rows say, and the reasons it is suspect. fabrik_private.note_new_items
 * counts the attachments file search has still to read, and notes a row the server marked spam as noise. */
function itemsOf(rows: Row[], sections: RowSection[], spec: TextSpec, keyField: string, suspect?: Map<string, SuspectReason[]>) {
  const byKey = new Map(rows.map((r) => [shown(r[keyField]), r]));
  return sections.map((s) => {
    const row = byKey.get(s.key) ?? {};
    const from = ["from", "organiser", "organizer", "sender", "author"].map((f) => fieldText(row[f])).find(Boolean);
    return {
      key: s.key, date: s.date, from: from ? from.slice(0, 200) : null, title: shown(row[spec.title]).slice(0, 200) || null,
      text: s.text, attachments: attachmentsOf(row) ?? [], sent: row.folder === "sent",
      ...(suspect?.get(s.key)?.length ? { suspect: suspect.get(s.key), spam: isSpam(suspect.get(s.key)) } : {}),
    };
  });
}

/** Takes in one page of one object's rows: saves their attachments, writes them as Parquet, records them for search
 * and notes the new items. scope is the source's scope, whose bucket holds the copy. */
export async function intake(sql: Sql, scope: string, source: string, object: string, rows: Row[], opts: IntakeOpts): Promise<IntakeResult> {
  const info = await sourceInfo(sql, source, object);
  const spec = opts.text !== undefined ? opts.text : textOf(source, object, info);
  const keyField = opts.key ?? info?.object?.key ?? "key";
  const dateField = opts.date !== undefined ? opts.date : dateOf(info, spec);
  const system = opts.system ?? info?.system ?? source;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const out: IntakeResult = { rows: rows.length, paths: [], indexed: 0, reused: 0, noted: 0, history: 0, queued: 0, attachments: { saved: 0, skipped: 0 } };
  if (!rows.length) return out;

  out.attachments = await saveAttachments(scope, source, keyField, rows, opts);

  const days = new Map<string, Row[]>();
  for (const row of rows) {
    const day = dayOf(dateField ? row[dateField] : null, today);
    days.set(day, [...(days.get(day) ?? []), row]);
  }
  for (const [day, group] of days) {
    const [file] = toParquet(group, dateField, keyField, today);
    const path = await opts.path(day, group);
    await opts.upload(scope, path, file.bytes, opts.replace ?? false, PARQUET);
    out.paths.push(path);
    if (!spec) continue;
    const t = await textOfRows(group, spec, { system, object, key: keyField, date: dateField });
    if (!t.sections.length) continue;
    const [{ r }] = await sql`select file_search.take_rows(${scope}, ${path}, ${source}, ${object}, ${sql.json(t.sectionsJson as never)}, ${sql.json(t.chunksJson as never)}) as r`;
    out.indexed += Number(r?.chunks ?? 0);
    out.reused += Number(r?.reused ?? 0);
    const items = itemsOf(group, t.sections, spec, keyField, opts.suspect);
    const [{ n }] = await sql`select fabrik_private.note_new_items(${scope}, ${source}, ${object}, ${sql.json(items as never)}, ${opts.history}, ${opts.fetched === true}) as n`;
    out.noted += Number(n?.noted ?? 0);
    out.history += Number(n?.history ?? 0);
    out.queued += Number(n?.queued ?? 0);
  }
  return out;
}

/** An index_copy job's payload: the copy's bucket and path, its source and object, and history, true. */
export type IndexCopyJob = { bucket: string; name: string; source: string; object: string; history?: boolean };

/** Records a copy made before the intake for search, and notes its rows as new items, history when the job says so:
 * reads the Parquet file READ_ROWS rows at a time, and writes no new file. download gives the file's bytes. */
export async function indexCopy(sql: Sql, job: IndexCopyJob, download: (bucket: string, path: string) => Promise<Uint8Array>) {
  if (!/^sources\/[^/]+\/[^/]+\/.+\.parquet$/i.test(job.name ?? "")) throw new Error("An index_copy job names a Parquet file under sources/.");
  const info = await sourceInfo(sql, job.source, job.object);
  const spec = textOf(job.source, job.object, info);
  if (!spec) return { rows: 0, indexed: 0, noted: 0, reason: "the object has no text fields" };
  const dateField = dateOf(info, spec);
  const system = info?.system ?? job.source;
  const bytes = await download(job.bucket, job.name);
  const file = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const metadata = await parquetMetadataAsync(file);
  // The key field the copy holds: the source record's, else the first of the usual ones, as copies made before a field
  // was named key hold another.
  const columns = new Set(metadata.schema.map((c) => c.name));
  const keyField = [info?.object?.key, "key", "id", "message_id", "uid"].find((k): k is string => Boolean(k && columns.has(k)));
  if (!keyField) return { rows: Number(metadata.num_rows), indexed: 0, noted: 0, reason: "the copy has no key field" };
  const total = Number(metadata.num_rows);
  const sections: unknown[] = [], chunks: unknown[] = [];
  const batches: { rows: Row[]; sections: RowSection[] }[] = [];
  for (let rowStart = 0; rowStart < total; rowStart += READ_ROWS) {
    const read = await parquetReadObjects({ file, metadata, rowStart, rowEnd: Math.min(total, rowStart + READ_ROWS) }) as Row[];
    const rows = read.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, plain(v)])));
    const t = await textOfRows(rows, spec, { system, object: job.object, key: keyField, date: dateField }, { section: sections.length, chunk: chunks.length });
    sections.push(...t.sectionsJson);
    chunks.push(...t.chunksJson);
    batches.push({ rows, sections: t.sections });
  }
  if (!sections.length) return { rows: total, indexed: 0, noted: 0 };
  const [{ r }] = await sql`select file_search.take_rows(${job.bucket}, ${job.name}, ${job.source}, ${job.object}, ${sql.json(sections as never)}, ${sql.json(chunks as never)}) as r`;
  let noted = 0;
  for (const b of batches) {
    if (!b.sections.length) continue;
    const items = itemsOf(b.rows, b.sections, spec, keyField);
    const [{ n }] = await sql`select fabrik_private.note_new_items(${job.bucket}, ${job.source}, ${job.object}, ${sql.json(items as never)}, ${job.history !== false}) as n`;
    noted += Number(n?.noted ?? 0);
  }
  return { rows: total, indexed: Number(r?.chunks ?? 0), reused: Number(r?.reused ?? 0), noted };
}
