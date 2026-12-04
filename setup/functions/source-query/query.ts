// The query over a source's copies that source-query answers with hyparquet, in the shape fabrik.mjs query takes on a
// person's computer: { source, object, columns?, filters?: [{ column, op, value }], group?, totals?: [{ fn, column? }],
// order?: [{ column, desc? }], limit? }. A file whose day folder, or a block whose lowest and highest values, can't
// match the filters is skipped unread, and only the columns the query names are read.
import { cachedAsyncBuffer, parquetMetadataAsync, parquetReadObjects } from "npm:hyparquet@1.33.2";

export const MOST_ROWS = 1000;
const OPS = ["=", "!=", "<", "<=", ">", ">=", "in", "contains", "between"];
const TOTALS = ["count", "sum", "min", "max", "avg"];
const OBJECT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export type Filter = { column: string; op: string; value: unknown };
export type Total = { fn: string; column?: string };
export type Query = {
  source: string; object: string; columns: string[]; filters: Filter[]; group: string[]; totals: Total[];
  order: { column: string; desc?: boolean }[]; limit: number;
};
/** A file to read: its size and a reader of its bytes from start up to end. */
export type Copy = { path: string; day: string | null; byteLength: number; slice: (start: number, end?: number) => Promise<ArrayBuffer> };
type Row = Record<string, unknown>;

/** A query checked against its shape, or a throw naming what is wrong. */
export function checkQuery(q: any): Query {
  const fail = (why: string): never => { throw new Error(why); };
  if (!q || typeof q !== "object" || Array.isArray(q)) fail("The query is a JSON object.");
  if (typeof q.source !== "string" || !q.source) fail("The query names no source.");
  if (typeof q.object !== "string" || !OBJECT_NAME.test(q.object)) fail("The query names no object.");
  const names = (list: unknown, what: string): string[] => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.some((c) => typeof c !== "string" || !c)) fail(`${what} is a list of field names.`);
    return list as string[];
  };
  const columns = names(q.columns, "columns"), group = names(q.group, "group");
  const filters = q.filters ?? [];
  if (!Array.isArray(filters)) fail("filters is a list.");
  for (const f of filters) {
    if (!f || typeof f.column !== "string" || !OPS.includes(f.op)) fail(`Each filter has a column and an op, one of ${OPS.join(" ")}.`);
    if (f.op === "in" && (!Array.isArray(f.value) || !f.value.length)) fail("An in filter's value is a list.");
    if (f.op === "between" && (!Array.isArray(f.value) || f.value.length !== 2)) fail("A between filter's value is a list of two.");
    if (!["in", "between"].includes(f.op) && (f.value === undefined || typeof f.value === "object")) fail(`A ${f.op} filter's value is one value.`);
  }
  const totals = q.totals ?? [];
  if (!Array.isArray(totals) || totals.some((t: any) => !t || !TOTALS.includes(t.fn) || (t.column !== undefined && typeof t.column !== "string") || (t.fn !== "count" && !t.column)))
    fail(`Each total has an fn, one of ${TOTALS.join(" ")}, and a column, which count may leave out.`);
  const order = q.order ?? [];
  if (!Array.isArray(order) || order.some((o: any) => !o || typeof o.column !== "string")) fail("order is a list of { column, desc }.");
  const limit = q.limit === undefined ? MOST_ROWS : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MOST_ROWS) fail(`limit is a whole number from 1 to ${MOST_ROWS}.`);
  if ((group.length || totals.length) && columns.some((c) => !group.includes(c))) fail("With group or totals, the answer's columns are the group's fields and the totals.");
  return { source: q.source, object: q.object, columns, filters, group, totals, order, limit };
}

/** A value made comparable: a number stays one, a date or time becomes its ISO text, a big integer a number. */
function plain(v: unknown): unknown {
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Date) return v.toISOString();
  return v;
}
/** A value as text to search: a list or struct as its JSON, as DuckDB casts one to VARCHAR on a person's computer. */
function text(v: unknown): string {
  const p = plain(v);
  if (p === null || typeof p !== "object") return String(p);
  return JSON.stringify(p, (_k, x) => typeof x === "bigint" ? Number(x) : x);
}
/** a compared with b: numbers as numbers when both read as one, text otherwise. */
function compare(a: unknown, b: unknown): number {
  const x = plain(a), y = plain(b);
  const nx = typeof x === "number" ? x : typeof x === "string" && x.trim() !== "" ? Number(x) : NaN;
  const ny = typeof y === "number" ? y : typeof y === "string" && y.trim() !== "" ? Number(y) : NaN;
  if (!Number.isNaN(nx) && !Number.isNaN(ny) && (typeof x === "number" || typeof y === "number")) return nx - ny;
  const sx = String(x), sy = String(y);
  return sx < sy ? -1 : sx > sy ? 1 : 0;
}

/** Whether one row's value passes one filter. A missing value passes none. */
export function passes(value: unknown, f: Filter): boolean {
  if (value === null || value === undefined) return false;
  const c = (w: unknown) => compare(value, w);
  switch (f.op) {
    case "=": return c(f.value) === 0;
    case "!=": return c(f.value) !== 0;
    case "<": return c(f.value) < 0;
    case "<=": return c(f.value) <= 0;
    case ">": return c(f.value) > 0;
    case ">=": return c(f.value) >= 0;
    case "in": return (f.value as unknown[]).some((w) => c(w) === 0);
    case "between": return c((f.value as unknown[])[0]) >= 0 && c((f.value as unknown[])[1]) <= 0;
    case "contains": return text(value).toLowerCase().includes(String(f.value).toLowerCase());
  }
  return false;
}

/** Whether values from min to max could pass the filter. Unknown bounds could. */
export function couldPass(min: unknown, max: unknown, f: Filter): boolean {
  if (min === undefined || min === null || max === undefined || max === null) return true;
  const lo = (w: unknown) => compare(max, w) >= 0, hi = (w: unknown) => compare(min, w) <= 0;
  switch (f.op) {
    case "=": return lo(f.value) && hi(f.value);
    case "<": return compare(min, f.value) < 0;
    case "<=": return hi(f.value);
    case ">": return compare(max, f.value) > 0;
    case ">=": return lo(f.value);
    case "in": return (f.value as unknown[]).some((w) => lo(w) && hi(w));
    case "between": return lo((f.value as unknown[])[0]) && hi((f.value as unknown[])[1]);
  }
  return true;
}

/** Whether a day folder's rows could pass the filters on the object's date field: a day compares as its first and last moment. */
function dayCouldPass(day: string | null, date: string | null, filters: Filter[]): boolean {
  if (!day || !date) return true;
  const dated = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v);
  return filters.filter((f) => f.column === date && f.op !== "contains" && f.op !== "!=" && (Array.isArray(f.value) ? f.value.every(dated) : dated(f.value)))
    .every((f) => couldPass(day, `${day}T23:59:59.999Z~`, f));
}

const totalName = (t: Total) => t.column ? `${t.fn}_${t.column}` : t.fn;

/**
 * The answer's limits: a query that reads more is too large for a hosted function, and becomes a job. Measured with
 * Deno 2.9.7 over a year of made-up orders, one file a day: 300,000 rows (9 MB) took 0.4 to 0.5 s of CPU and at most
 * 96 MB; 1.2 million rows (33 MB) took up to 1.46 s and 200 MB, at the edge of a hosted function's 2 s and 256 MB.
 */
export const LIMITS = { files: 400, bytes: 40 * 1024 * 1024, rows: 500_000 };
export class TooLarge extends Error {}

/**
 * Answers a checked query from an object's copies. date names the object's date field, so day folders outside a
 * filter on it are skipped. Returns the rows, at most q.limit, and what was read.
 */
export async function answerQuery(q: Query, copies: Copy[], date: string | null) {
  const read = { files: 0, files_skipped: 0, blocks: 0, blocks_skipped: 0, bytes: 0, rows_scanned: 0 };
  const grouped = q.group.length > 0 || q.totals.length > 0;
  const wanted = new Set<string>([...q.columns, ...q.group, ...q.filters.map((f) => f.column), ...q.totals.flatMap((t) => t.column ? [t.column] : [])]);
  const out: Row[] = [];
  const groups = new Map<string, { keys: Row; acc: { n: number; sum: number; min: unknown; max: unknown; count: number }[] }>();
  let fields: string[] | null = null;
  const picked = copies.filter((c) => dayCouldPass(c.day, date, q.filters));
  read.files_skipped = copies.length - picked.length;
  if (picked.length > LIMITS.files) throw new TooLarge(`The query would read ${picked.length} files; source-query reads at most ${LIMITS.files}.`);
  // Newest day first, so a query with no order and a limit gives the latest rows.
  picked.sort((a, b) => (b.day ?? "").localeCompare(a.day ?? "") || b.path.localeCompare(a.path));
  const counted: Copy[] = picked.map((c) => ({ ...c, slice: async (s: number, e?: number) => {
    const buf = await c.slice(s, e);
    read.bytes += buf.byteLength;
    if (read.bytes > LIMITS.bytes) throw new TooLarge(`The query would read more than ${LIMITS.bytes / 1024 / 1024} MB; source-query reads at most that.`);
    return buf;
  } }));
  files: for (const raw of counted) {
    // Each byte range is fetched once, though the metadata and a block may both need it.
    const file = cachedAsyncBuffer(raw);
    const metadata = await parquetMetadataAsync(file);
    const names = metadata.schema.slice(1).map((s: any) => s.name as string);
    fields ??= names;
    for (const f of [...wanted]) if (!names.includes(f) && !fields.includes(f)) throw new Error(`${f} is not a field of ${q.object}. Its fields: ${names.join(", ")}.`);
    read.files++;
    let rowStart = 0;
    for (const rg of metadata.row_groups) {
      const rows = Number(rg.num_rows);
      const skip = q.filters.some((f) => {
        const col = rg.columns.find((c: any) => c.meta_data?.path_in_schema?.join(".") === f.column);
        const st = col?.meta_data?.statistics;
        return st && !couldPass(st.min_value ?? st.min, st.max_value ?? st.max, f);
      });
      if (skip) { read.blocks_skipped++; rowStart += rows; continue; }
      read.blocks++;
      read.rows_scanned += rows;
      if (read.rows_scanned > LIMITS.rows) throw new TooLarge(`The query would read more than ${LIMITS.rows} rows; source-query reads at most that.`);
      const columns = wanted.size && (grouped || q.columns.length) ? names.filter((n) => wanted.has(n)) : undefined;
      const block = await parquetReadObjects({ file, metadata, columns, rowStart, rowEnd: rowStart + rows }) as Row[];
      rowStart += rows;
      for (const row of block) {
        if (!q.filters.every((f) => passes(row[f.column], f))) continue;
        if (!grouped) {
          out.push(q.columns.length ? Object.fromEntries(q.columns.map((c) => [c, plain(row[c])])) : Object.fromEntries(Object.entries(row).map(([k, v]) => [k, plain(v)])));
          if (!q.order.length && out.length > q.limit) break files;
          continue;
        }
        const keys = Object.fromEntries(q.group.map((g) => [g, plain(row[g])]));
        const id = JSON.stringify(keys);
        let g = groups.get(id);
        if (!g) groups.set(id, g = { keys, acc: q.totals.map(() => ({ n: 0, sum: 0, min: undefined, max: undefined, count: 0 })) });
        q.totals.forEach((t, i) => {
          const a = g!.acc[i];
          a.n++;
          if (!t.column) return;
          const v = plain(row[t.column]);
          if (v === null || v === undefined) return;
          a.count++;
          const num = Number(v);
          if (!Number.isNaN(num)) a.sum += num;
          if (a.min === undefined || compare(v, a.min) < 0) a.min = v;
          if (a.max === undefined || compare(v, a.max) > 0) a.max = v;
        });
      }
    }
  }
  let rows: Row[] = out;
  if (grouped) {
    rows = [...groups.values()].map((g) => ({ ...g.keys, ...Object.fromEntries(q.totals.map((t, i) => {
      const a = g.acc[i];
      const v = t.fn === "count" ? (t.column ? a.count : a.n) : t.fn === "sum" ? a.sum : t.fn === "avg" ? (a.count ? a.sum / a.count : null) : t.fn === "min" ? a.min ?? null : a.max ?? null;
      return [totalName(t), v];
    })) }));
    // Totals over no rows still answer: a count of 0.
    if (!rows.length && !q.group.length) rows = [Object.fromEntries(q.totals.map((t) => [totalName(t), t.fn === "count" ? 0 : t.fn === "sum" ? 0 : null]))];
  }
  if (q.order.length) {
    const shown = new Set(rows.length ? Object.keys(rows[0]) : [...q.group, ...q.columns, ...q.totals.map(totalName)]);
    for (const o of q.order) if (!shown.has(o.column)) throw new Error(`${o.column} is not in the answer, so it can't order it.`);
    rows.sort((a, b) => {
      for (const o of q.order) { const c = compare(a[o.column] ?? "", b[o.column] ?? ""); if (c) return o.desc ? -c : c; }
      return 0;
    });
  }
  const cut = rows.length > q.limit;
  return { rows: rows.slice(0, q.limit), row_count: Math.min(rows.length, q.limit), ...(cut ? { truncated: `first ${q.limit} rows` } : {}), read };
}
