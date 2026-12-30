import type postgres from "npm:postgres@3.4.9";
import { parquetMetadataAsync, parquetReadObjects } from "npm:hyparquet@1.33.2";
import { CALENDAR_TEXT, fieldText, MAIL_TEXT, rowChunks, type RowChunk, rowSections, type RowSection, type TextSpec } from "./chunk.ts";
import { createHash } from "node:crypto";
import { dayOf, toParquet } from "./parquet.ts";
import { kindOf } from "./kinds.ts";
import { isSpam, type SuspectReason } from "./suspect.ts";

export const ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const READ_ROWS = 500;
const PARQUET = "application/vnd.apache.parquet";

export type Attachment = { filename: string; size?: number; mime_type?: string; part?: string; path?: string; skipped?: string; [k: string]: unknown };
type Row = Record<string, unknown>;
type Sql = postgres.Sql | postgres.TransactionSql;

export type IntakeOpts = {
  history: boolean;
  upload: (bucket: string, path: string, bytes: ArrayBuffer | Uint8Array, replace: boolean, type: string) => Promise<void>;
  path: (day: string, rows: Row[]) => string | Promise<string>;
  replace?: boolean;
  attachment?: (row: Row, att: Attachment) => Promise<Uint8Array | null>;
  text?: TextSpec | null;
  system?: string;
  key?: string;
  date?: string | null;
  today?: string;
  suspect?: Map<string, SuspectReason[]>;
  fetched?: boolean;
};

export type IntakeResult = {
  rows: number; paths: string[]; indexed: number; reused: number; noted: number; history: number; queued: number;
  attachments: { saved: number; skipped: number };
};

type ObjectSpec = { name?: string; key?: string; date?: string; text?: unknown; history_done?: boolean };
type SourceInfo = { scope: string; system: string; via: string | null; object: ObjectSpec | null };

export async function sourceInfo(sql: Sql, source: string, object: string): Promise<SourceInfo | null> {
  const [{ s }] = await sql`select fabrik_private.source_of(${source}) as s`;
  if (!s?.scope) return null;
  const objects = Array.isArray(s.detail?.objects) ? s.detail.objects as ObjectSpec[] : [];
  return { scope: String(s.scope), system: String(s.detail?.system ?? source), via: s.detail?.via ?? null, object: objects.find((o) => o?.name === object) ?? null };
}

const mailLike = (source: string, object: string, info: SourceInfo | null) =>
  object === "messages" && (/(^|_)mail(_|$)/.test(source) || info?.via === "mailbox");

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

const dateOf = (info: SourceInfo | null, spec: TextSpec | null) =>
  info?.object?.date ?? (spec === MAIL_TEXT ? "date" : spec === CALENDAR_TEXT ? "start" : null);

function attachmentsOf(row: Row): Attachment[] | null {
  let v = row.attachments;
  if (typeof v === "string") { try { v = JSON.parse(v); } catch { return null; } }
  return Array.isArray(v) ? v.filter((a) => a && typeof a === "object").map((a) => isLink(a)
    ? { ...a, filename: String(a.title ?? "link"), skipped: a.skipped ?? "link" }
    : { ...a, filename: String(a.filename ?? "attachment") }) : null;
}

function isLink(a: Record<string, unknown>): boolean {
  return typeof a.fileUrl === "string" && (a.filename === undefined || a.filename === null || a.filename === "");
}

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

export function keyPart(key: string): string {
  const clean = key.replace(/[^A-Za-z0-9_.\-]/gu, "_");
  if (clean === key && key.length >= 1 && key.length <= 200 && !/^\.+$/.test(key)) return key;
  return `${clean.slice(0, 190)}-${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 8)}`;
}
export const attachmentFolder = (source: string, key: string) => `sources/${source}/attachments/${keyPart(key)}/`;
const climbs = (path: string) => path.split("/").some((p) => p === "." || p === "..");

const shown = (v: unknown) => v == null ? "" : String(v);
const plain = (v: unknown): unknown => typeof v === "bigint" ? Number(v) : v instanceof Date ? v.toISOString() : v;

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

async function textOfRows(rows: Row[], spec: TextSpec, o: { system: string; object: string; key: string; date: string | null }, from = { section: 0, chunk: 0 }) {
  const sections = rowSections(rows, spec, o);
  const chunks = await rowChunks(sections, spec, rows, o.key);
  return {
    sections,
    sectionsJson: sections.map((s, i) => ({ ordinal: from.section + i, place: s.place, body: s.text })),
    chunksJson: chunks.map((c: RowChunk) => ({ ordinal: from.chunk + c.ordinal, place: c.place, body: c.body, section: from.section + c.section, row_key: c.row_key, body_hash: c.body_hash })),
  };
}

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
  const oldestDayFirst = [...days].sort(([a], [b]) => a < b ? -1 : 1);
  for (const [day, group] of oldestDayFirst) {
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

export type IndexCopyJob = { bucket: string; name: string; source: string; object: string; history?: boolean };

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
