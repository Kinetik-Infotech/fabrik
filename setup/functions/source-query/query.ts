import { cachedAsyncBuffer, parquetMetadataAsync, parquetReadObjects } from "npm:hyparquet@1.33.2";

export const MOST_ROWS = 1000;
const OPS = ["=", "!=", "<", "<=", ">", ">=", "in", "contains", "between"];
const TOTALS = ["count", "sum", "min", "max", "avg"];
const OBJECT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export type Filter = { column: string; op: string; value: unknown };
export type Total = { fn: string; column?: string };
export type Query = {
  source: string; object: string; columns: string[]; filters: Filter[]; group: string[]; totals: Total[];
  order: { column: string; desc?: boolean }[]; limit: number; versions: "latest" | "all";
};
export type Copy = { path: string; day: string | null; byteLength: number; taken?: string | null; slice: (start: number, end?: number) => Promise<ArrayBuffer> };
type Row = Record<string, unknown>;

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
  const versions = q.versions ?? "latest";
  if (versions !== "latest" && versions !== "all") fail("versions is latest or all.");
  return { source: q.source, object: q.object, columns, filters, group, totals, order, limit, versions };
}

type Time = Date & { micros?: number };
const PARSERS = {
  timestampFromMicroseconds(value: bigint): Date {
    const time: Time = new Date(Number(value / 1000n)), micros = Number(value % 1000n);
    if (micros) time.micros = micros;
    return time;
  },
};
const reader = { parsers: PARSERS } as Record<string, unknown>;

function plain(v: unknown): unknown {
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]));
  return v;
}
function text(v: unknown): string {
  const p = plain(v);
  if (p === null || typeof p !== "object") return String(p);
  return JSON.stringify(p);
}

const DAY_MICROS = 86_400_000_000;
const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2})?)?)?$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NUMBER = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?\s*$/i;
const WHOLE = /^-?\d+$/;

export function microsOf(v: unknown): number | null {
  if (v instanceof Date) return v.getTime() * 1000 + ((v as Time).micros ?? 0);
  if (typeof v !== "string" || v.length < 10 || v[4] !== "-") return null;
  const m = TIME.exec(v);
  if (!m) return null;
  const day = Date.parse(`${m[1]}T00:00:00Z`), at = Date.parse(`${m[1]}T${m[2] ?? "00:00"}:${m[3] ?? "00"}Z`);
  if (Number.isNaN(at) || new Date(day).toISOString().slice(0, 10) !== m[1]) return null;
  const offset = m[5] ? (Number(m[6]) * 60 + Number(m[7] ?? 0)) * (m[5] === "-" ? -1 : 1) : 0;
  return (at - offset * 60_000) * 1000 + Number((m[4] ?? "").slice(0, 6).padEnd(6, "0"));
}

export function keyText(v: unknown): string {
  if (typeof v === "string" && v.length === 36 && UUID.test(v)) return v.toLowerCase();
  const micros = microsOf(v);
  if (micros === null) return typeof v === "bigint" ? v.toString() : text(v);
  const part = ((micros % 1000) + 1000) % 1000;
  const iso = new Date((micros - part) / 1000).toISOString();
  return part ? `${iso.slice(0, -1)}${String(part).padStart(3, "0")}Z` : iso;
}

const isNumber = (v: unknown) => typeof v === "number" || typeof v === "bigint";
const isWhole = (v: unknown) => typeof v === "bigint" || (typeof v === "number" && Number.isSafeInteger(v)) || (typeof v === "string" && WHOLE.test(v));
const order = (a: number | bigint | string, b: number | bigint | string) => a < b ? -1 : a > b ? 1 : 0;

function compare(a: unknown, b: unknown): number {
  if (a instanceof Date && b instanceof Date) return order(microsOf(a)!, microsOf(b)!);
  const x = plain(a), y = plain(b);
  const nx = typeof x === "number" ? x : typeof x === "string" && NUMBER.test(x) ? Number(x) : NaN;
  const ny = typeof y === "number" ? y : typeof y === "string" && NUMBER.test(y) ? Number(y) : NaN;
  if (!Number.isNaN(nx) && !Number.isNaN(ny) && (isNumber(a) || isNumber(b))) return isWhole(a) && isWhole(b) ? order(BigInt(a as string), BigInt(b as string)) : nx - ny;
  return order(String(x), String(y));
}

function against(value: unknown, asked: unknown): number {
  const at = microsOf(asked);
  if (at !== null) {
    const held = microsOf(value);
    if (held !== null) return PLAIN_DAY.test(asked as string) ? (held < at ? -1 : held >= at + DAY_MICROS ? 1 : 0) : order(held, at);
  }
  if (value instanceof Date) return NaN;
  if (isNumber(value) !== isNumber(asked) && [value, asked].some((v) => typeof v === "string" && !NUMBER.test(v))) return NaN;
  if (typeof value === "string" && typeof asked === "string" && UUID.test(asked)) return order(value.toLowerCase(), asked.toLowerCase());
  return compare(value, asked);
}

export function passes(value: unknown, f: Filter): boolean {
  if (value === null || value === undefined) return false;
  const c = (w: unknown) => against(value, w);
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

function boundsFor(min: unknown, max: unknown, asked: unknown): [unknown, unknown] | null {
  const timed = microsOf(asked) !== null;
  if (min instanceof Date && max instanceof Date) return timed ? [min, max] : null;
  if (isNumber(min) && isNumber(max)) return isNumber(asked) || (typeof asked === "string" && NUMBER.test(asked)) ? [min, max] : null;
  if (typeof min !== "string" || typeof max !== "string" || typeof asked !== "string" || UUID.test(asked)) return null;
  if (!timed) return [min, max];
  const first = microsOf(min.slice(0, 10)), last = microsOf(max.slice(0, 10));
  return first === null || last === null ? null : [new Date((first - DAY_MICROS) / 1000), new Date((last + 2 * DAY_MICROS) / 1000)];
}

export function couldPass(min: unknown, max: unknown, f: Filter): boolean {
  if (min === undefined || min === null || max === undefined || max === null) return true;
  const within = (w: unknown, test: (low: number, high: number) => boolean) => {
    const bounds = boundsFor(min, max, w);
    return !bounds || test(against(bounds[0], w), against(bounds[1], w));
  };
  const couldEqual = (w: unknown) => typeof w === "string" && UUID.test(w) && typeof min === "string" && typeof max === "string"
    ? min <= w.toLowerCase() && max >= w.toUpperCase() : within(w, (low, high) => low <= 0 && high >= 0);
  switch (f.op) {
    case "=": return couldEqual(f.value);
    case "<": return within(f.value, (low) => low < 0);
    case "<=": return within(f.value, (low) => low <= 0);
    case ">": return within(f.value, (_low, high) => high > 0);
    case ">=": return within(f.value, (_low, high) => high >= 0);
    case "in": return (f.value as unknown[]).some(couldEqual);
    case "between": return within((f.value as unknown[])[0], (_low, high) => high >= 0) && within((f.value as unknown[])[1], (low) => low <= 0);
  }
  return true;
}

function dayCouldPass(day: string | null, date: string | null, filters: Filter[]): boolean {
  if (!day || !date) return true;
  return filters.filter((f) => f.column === date && (Array.isArray(f.value) ? f.value : [f.value]).every((v) => typeof v === "string" && microsOf(v) !== null))
    .every((f) => couldPass(day, day, f));
}

type Kind = "text" | "number" | "boolean" | "uuid" | "time" | "date" | "json" | "nested" | "empty";
type Field = { name: string; kind: Kind };
const TIMED: Kind[] = ["time", "date"];
const BOUNDED: Kind[] = ["text", "uuid", ...TIMED];

function fieldsOf(metadata: any): Field[] {
  const schema = metadata.schema, out: Field[] = [];
  const after = (at: number): number => {
    let next = at + 1;
    for (let i = 0; i < (schema[at].num_children ?? 0); i++) next = after(next);
    return next;
  };
  for (let at = 1; at < schema.length; at = after(at)) {
    const { name, type, num_children, converted_type: converted, logical_type: logical } = schema[at];
    const is = (old: string, now: string) => String(converted ?? "").startsWith(old) || logical?.type === now;
    const stats = metadata.row_groups.map((rg: any) => rg.columns.find((c: any) => c.meta_data?.path_in_schema?.join(".") === name)?.meta_data);
    const kind: Kind = num_children ? "nested"
      : stats.every((m: any) => m?.statistics?.null_count !== undefined && Number(m.statistics.null_count) === Number(m.num_values)) ? "empty"
      : is("JSON", "JSON") ? "json" : is("UTF8", "STRING") ? "text" : is("TIMESTAMP", "TIMESTAMP") ? "time" : is("DATE", "DATE") ? "date"
      : logical?.type === "UUID" ? "uuid" : type === "BOOLEAN" ? "boolean" : "number";
    out.push({ name, kind });
  }
  return out;
}

function heldAsText(files: Field[][]): Set<string> {
  const kinds = new Map<string, Set<Kind>>();
  for (const f of files.flat()) if (f.kind !== "empty") kinds.set(f.name, (kinds.get(f.name) ?? new Set()).add(f.kind));
  return new Set([...kinds].filter(([, k]) => !k.has("nested") && (k.has("json") || (k.size > 1 && ![...k].every((x) => TIMED.includes(x))))).map(([name]) => name));
}

function asText(v: unknown, field: Field): unknown {
  if (v === null || v === undefined || (typeof v === "object" && !(v instanceof Date))) return v;
  if (!(v instanceof Date)) return String(v);
  const iso = v.toISOString();
  if (field.kind === "date") return iso.slice(0, 10);
  const micros = (((microsOf(v)! % 1_000_000) + 1_000_000) % 1_000_000).toString().padStart(6, "0").replace(/0+$/, "");
  return `${iso.slice(0, 19)}${micros ? `.${micros}` : ""}Z`;
}

const totalName = (t: Total) => t.column ? `${t.fn}_${t.column}` : t.fn;

export const LIMITS = { files: 400, bytes: 40 * 1024 * 1024, unpacked: 160 * 1024 * 1024, rows: 400_000, groups: 25_000 };
export class TooLarge extends Error {}
const LEAST_ROWS_HELD = 1000;

const fileNo = (path: string) => Number(/\/(\d+)\.parquet$/.exec(path)?.[1] ?? 0);
export const newestFirst = (a: Copy, b: Copy) => (b.day ?? "").localeCompare(a.day ?? "") || fileNo(b.path) - fileNo(a.path) || b.path.localeCompare(a.path);
export const takenFirst = (a: Copy, b: Copy) => {
  const ta = a.taken ? Date.parse(a.taken) : NaN, tb = b.taken ? Date.parse(b.taken) : NaN;
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
  return newestFirst(a, b);
};

export async function answerQuery(q: Query, copies: Copy[], date: string | null, key: string | null = null) {
  const read = { files: 0, files_skipped: 0, blocks: 0, blocks_skipped: 0, bytes: 0, unpacked: 0, rows_scanned: 0, keys_checked: 0 };
  const grouped = q.group.length > 0 || q.totals.length > 0;
  const wanted = new Set<string>([...q.columns, ...q.group, ...q.filters.map((f) => f.column), ...q.totals.flatMap((t) => t.column ? [t.column] : [])]);
  const out: Row[] = [];
  const groups = new Map<string, { keys: Row; acc: { n: number; sum: number; numbers: number; min: unknown; max: unknown; count: number }[] }>();
  const latest = q.versions !== "all" && Boolean(key);
  const seen = new Set<string>();
  const mayRead = (rows: number, columns: any[]) => {
    read.unpacked += columns.reduce((sum: number, c: any) => sum + Number(c.meta_data?.total_uncompressed_size ?? 0), 0);
    if (read.unpacked > LIMITS.unpacked) throw new TooLarge(`The query would unpack more than ${LIMITS.unpacked / 1024 / 1024} MB; source-query unpacks at most that.`);
    if (read.rows_scanned + read.keys_checked + rows > LIMITS.rows) throw new TooLarge(`The query would read more than ${LIMITS.rows} rows; source-query reads at most that.`);
  };
  const counter = (c: Copy): Copy => ({ ...c, slice: async (s: number, e?: number) => {
    const buf = await c.slice(s, e);
    read.bytes += buf.byteLength;
    if (read.bytes > LIMITS.bytes) throw new TooLarge(`The query would read more than ${LIMITS.bytes / 1024 / 1024} MB; source-query reads at most that.`);
    return buf;
  } });
  const sorted = [...copies].sort(latest ? takenFirst : newestFirst).map((c) => ({ copy: c, wanted: dayCouldPass(c.day, date, q.filters) }));
  const lastWanted = sorted.map((s) => s.wanted).lastIndexOf(true);
  const visit = sorted.filter((s, i) => s.wanted || (latest && i < lastWanted));
  read.files_skipped = copies.length - visit.length;
  if (visit.length > LIMITS.files) throw new TooLarge(`The query would read ${visit.length} files; source-query reads at most ${LIMITS.files}.`);
  const opened = [];
  for (const v of visit) {
    const file = cachedAsyncBuffer(counter(v.copy));
    opened.push({ ...v, file, metadata: await parquetMetadataAsync(file, reader) });
  }
  const namesOf = (m: any) => fieldsOf(m).map((f) => f.name);
  const held = opened.map((o) => fieldsOf(o.metadata));
  const texts = heldAsText(held);
  const fields = [...new Set(held.flatMap((list) => list.map((f) => f.name)))];
  const unknown = [...wanted].filter((f) => !fields.includes(f));
  if (unknown.length) {
    const others = sorted.filter((s) => !visit.includes(s));
    for (const o of others) {
      if (!unknown.length) break;
      const names = namesOf(await parquetMetadataAsync(cachedAsyncBuffer(counter(o.copy))));
      for (const n of names) if (!fields.includes(n)) fields.push(n);
      unknown.splice(0, unknown.length, ...unknown.filter((f) => !names.includes(f)));
    }
    if (unknown.length) throw new Error(`${unknown[0]} is not a field of ${q.object}. Its fields: ${fields.join(", ")}.`);
  }
  const answered = grouped ? [...q.group, ...q.totals.map(totalName)] : q.columns.length ? q.columns : fields;
  for (const o of q.order) if (!answered.includes(o.column)) throw new Error(`${o.column} is not in the answer, so it can't order it.`);
  const inOrder = (rows: Row[]) => rows.sort((a, b) => {
    for (const o of q.order) {
      const x = a[o.column] ?? null, y = b[o.column] ?? null;
      if (x === null && y === null) continue;
      if (x === null || y === null) return x === null ? 1 : -1;
      const c = compare(x, y);
      if (c) return o.desc ? -c : c;
    }
    return 0;
  });
  const mostHeld = Math.max(LEAST_ROWS_HELD, 2 * (q.limit + 1));
  const isNewest = (row: Row): boolean => {
    const v = row[key!];
    if (v === null || v === undefined) return true;
    const k = keyText(v);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  files: for (const [at, o] of opened.entries()) {
    const { file, metadata } = o;
    const names = held[at].map((f) => f.name);
    const turned = held[at].filter((f) => texts.has(f.name) && f.kind !== "text");
    const unbounded = new Set(turned.filter((f) => !BOUNDED.includes(f.kind)).map((f) => f.name));
    const keyHere = latest && names.includes(key!);
    read.files++;
    let start = 0;
    const blocks = metadata.row_groups.map((rg: any) => {
      const rows = Number(rg.num_rows), rowStart = start;
      start += rows;
      return { rg, rows, rowStart };
    });
    if (keyHere) blocks.reverse();
    for (const { rg, rows, rowStart } of blocks) {
      const columnsNamed = (wants: (name: string) => boolean) => rg.columns.filter((c: any) => wants(c.meta_data?.path_in_schema?.[0]));
      const skip = !o.wanted || q.filters.some((f) => {
        const col = rg.columns.find((c: any) => c.meta_data?.path_in_schema?.join(".") === f.column);
        const st = col?.meta_data?.statistics;
        if (!names.includes(f.column)) return true;
        return st && !unbounded.has(f.column) && !couldPass(st.min_value ?? st.min, st.max_value ?? st.max, f);
      });
      if (skip) {
        read.blocks_skipped++;
        if (!keyHere) continue;
        mayRead(rows, columnsNamed((n) => n === key));
        read.keys_checked += rows;
        const held = await parquetReadObjects({ ...reader, file, metadata, columns: [key!], rowStart, rowEnd: rowStart + rows }) as Row[];
        for (const row of held) isNewest(row);
        continue;
      }
      const reading = wanted.size && (grouped || q.columns.length) ? names.filter((n) => wanted.has(n) || (keyHere && n === key)) : undefined;
      mayRead(rows, columnsNamed((n) => !reading || reading.includes(n)));
      read.blocks++;
      read.rows_scanned += rows;
      const block = await parquetReadObjects({ ...reader, file, metadata, columns: reading, rowStart, rowEnd: rowStart + rows }) as Row[];
      const replaced = new Uint8Array(keyHere ? block.length : 0);
      for (let i = replaced.length - 1; i >= 0; i--) if (!isNewest(block[i])) replaced[i] = 1;
      for (const [i, row] of block.entries()) {
        if (replaced[i]) continue;
        for (const f of turned) if (f.name in row) row[f.name] = asText(row[f.name], f);
        if (!q.filters.every((f) => passes(row[f.column], f))) continue;
        if (!grouped) {
          out.push(Object.fromEntries(answered.map((c) => [c, row[c] ?? null])));
          if (!q.order.length && out.length > q.limit) break files;
          if (out.length >= mostHeld) inOrder(out).length = q.limit + 1;
          continue;
        }
        const values = q.group.map((g) => row[g] ?? null);
        const id = JSON.stringify(values.map((v) => v instanceof Date ? microsOf(v) : plain(v)));
        let g = groups.get(id);
        if (!g && groups.size >= LIMITS.groups) throw new TooLarge(`The query would give more than ${LIMITS.groups} groups; source-query keeps at most that.`);
        if (!g) groups.set(id, g = { keys: Object.fromEntries(q.group.map((name, i) => [name, values[i]])), acc: q.totals.map(() => ({ n: 0, sum: 0, numbers: 0, min: undefined, max: undefined, count: 0 })) });
        q.totals.forEach((t, i) => {
          const a = g!.acc[i];
          a.n++;
          if (!t.column) return;
          const v = row[t.column];
          if (v === null || v === undefined) return;
          a.count++;
          if (isNumber(v) || typeof v === "boolean" || (typeof v === "string" && NUMBER.test(v))) { a.sum += Number(v); a.numbers++; }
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
      const v = t.fn === "count" ? (t.column ? a.count : a.n) : t.fn === "sum" ? a.sum : t.fn === "avg" ? (a.numbers ? a.sum / a.numbers : null) : t.fn === "min" ? a.min ?? null : a.max ?? null;
      return [totalName(t), v];
    })) }));
    if (!rows.length && !q.group.length) rows = [Object.fromEntries(q.totals.map((t) => [totalName(t), t.fn === "count" ? 0 : t.fn === "sum" ? 0 : null]))];
  }
  if (q.order.length) inOrder(rows);
  const cut = rows.length > q.limit;
  return { rows: rows.slice(0, q.limit).map((row) => plain(row) as Row), row_count: Math.min(rows.length, q.limit), ...(cut ? { truncated: `first ${q.limit} rows` } : {}), read };
}
