import { createHash } from "node:crypto";
import { cachedAsyncBuffer, parquetMetadataAsync, parquetRead, snappyUncompress } from "npm:hyparquet@1.33.2";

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

const totalName = (t: Total) => t.column ? `${t.fn}_${t.column}` : t.fn;
const onceEach = (totals: Total[]): Total[] => [...new Map(totals.map((t) => [totalName(t), t])).values()];
function totalNames(q: Query): string[] {
  const used = new Set(q.group);
  return q.totals.map((t) => {
    let name = totalName(t);
    for (let i = 1; used.has(name); i++) name = `${totalName(t)}_${i}`;
    used.add(name);
    return name;
  });
}

export function checkQuery(q: any): Query {
  const fail = (why: string): never => { throw new Error(why); };
  if (!q || typeof q !== "object" || Array.isArray(q)) fail("The query is a JSON object.");
  if (typeof q.source !== "string" || !q.source) fail("The query names no source.");
  if (typeof q.object !== "string" || !OBJECT_NAME.test(q.object)) fail("The query names no object.");
  const names = (list: unknown, what: string): string[] => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.some((c) => typeof c !== "string" || !c)) fail(`${what} is a list of field names.`);
    return [...new Set(list as string[])];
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
  return { source: q.source, object: q.object, columns, filters, group, totals: onceEach(totals), order, limit, versions };
}

const LONG_WHOLE = /^\s*-?\d{16,19}\s*$/;
type Time = Date & { micros?: number; isDay?: boolean };
const PARSERS = {
  dateFromDays(value: number): Date {
    const day: Time = new Date(value * 86_400_000);
    day.isDay = true;
    return day;
  },
  timestampFromMicroseconds(value: bigint): Date {
    const part = (value % 1000n + 1000n) % 1000n, micros = Number(part);
    const time: Time = new Date(Number((value - part) / 1000n));
    if (micros) time.micros = micros;
    return time;
  },
  jsonFromBytes(bytes: Uint8Array | undefined): unknown {
    if (!bytes) return bytes;
    const json = new TextDecoder().decode(bytes);
    return LONG_WHOLE.test(json) ? BigInt(json.trim()) : JSON.parse(json);
  },
};
const reader = { parsers: PARSERS } as Record<string, unknown>;

const inside = (v: unknown): unknown => v instanceof Date && (v as Time).isDay ? v.toISOString().slice(0, 10) : plain(v);
const plainRow = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, plain(v)]));
function plain(v: unknown): unknown {
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(inside);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inside(x)]));
  return v;
}
function text(v: unknown): string {
  const p = plain(v);
  if (p === null || typeof p !== "object") return String(p);
  return JSON.stringify(p);
}

const DAY_MICROS = 86_400_000_000;
const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NUMBER = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?\s*$/i;
const WHOLE = /^-?\d+$/;

const DASH = 45, COLON = 58, DOT = 46, PLUS = 43, SPACE = 32, T = 84, Z = 90, LOWER = 32;
function digits(v: string, at: number, many: number): number {
  let n = 0;
  for (let i = at; i < at + many; i++) {
    const d = v.charCodeAt(i) - 48;
    if (!(d >= 0 && d <= 9)) return NaN;
    n = n * 10 + d;
  }
  return n;
}
const daysIn = (year: number, month: number) => month === 2 ? (year % 4 === 0 && year % 100 !== 0 || year % 400 === 0 ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
const midnightOf = (v: string, year: number, month: number, day: number) => year < 100 ? Date.parse(`${v.slice(0, 10)}T00:00:00Z`) : Date.UTC(year, month - 1, day);

export function microsOf(v: unknown): number | null {
  if (v instanceof Date) return v.getTime() * 1000 + ((v as Time).micros ?? 0);
  if (typeof v !== "string" || v.length < 10 || v.charCodeAt(4) !== DASH || v.charCodeAt(7) !== DASH) return null;
  const year = digits(v, 0, 4), month = digits(v, 5, 2), day = digits(v, 8, 2);
  if (!(year >= 0 && month >= 1 && month <= 12 && day >= 1 && day <= daysIn(year, month))) return null;
  const midnight = midnightOf(v, year, month, day);
  if (v.length === 10) return midnight * 1000;
  const between = v.charCodeAt(10), hour = digits(v, 11, 2), minute = digits(v, 14, 2);
  if ((between | LOWER) !== (T | LOWER) && between !== SPACE || v.charCodeAt(13) !== COLON || !(hour <= 24 && minute <= 59)) return null;
  let at = 16, second = 0, micros = 0;
  if (v.charCodeAt(at) === COLON) {
    second = digits(v, 17, 2);
    if (!(second <= 59)) return null;
    if (v.charCodeAt(at = 19) === DOT) {
      const start = ++at;
      while (digits(v, at, 1) >= 0) at++;
      if (at === start || at - start > 9) return null;
      micros = Number(v.slice(start, Math.min(at, start + 6)).padEnd(6, "0"));
    }
  }
  if (hour === 24 && (minute || second || micros)) return null;
  let offset = 0;
  if (at < v.length && !((v.charCodeAt(at) | LOWER) === (Z | LOWER) && at + 1 === v.length)) {
    const sign = v.charCodeAt(at) === DASH ? -1 : v.charCodeAt(at) === PLUS ? 1 : 0, rest = v.charCodeAt(at + 3) === COLON ? at + 4 : at + 3;
    const minutes = v.length === at + 3 ? 0 : v.length === rest + 2 ? digits(v, rest, 2) : NaN;
    offset = sign * (digits(v, at + 1, 2) * 60 + minutes);
    if (!sign || Number.isNaN(offset)) return null;
  }
  return (midnight + ((hour * 60 + minute - offset) * 60 + second) * 1000) * 1000 + micros;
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
const pastSurrogates = (unit: number) => unit >= 0xe000 ? unit - 0x800 : unit >= 0xd800 ? unit + 0x2000 : unit;
function order(a: number | bigint | string, b: number | bigint | string): number {
  if (typeof a !== "string" || typeof b !== "string") return a < b ? -1 : a > b ? 1 : 0;
  if (a === b) return 0;
  const shorter = Math.min(a.length, b.length);
  for (let i = 0; i < shorter; i++) {
    const x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x !== y) return pastSurrogates(x) - pastSurrogates(y);
  }
  return a.length - b.length;
}

const shownAs = (v: unknown) => v !== null && typeof v === "object" && !(v instanceof Date) ? text(v) : plain(v);
function compare(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return order(a, b);
  if (a instanceof Date && b instanceof Date) return order(microsOf(a)!, microsOf(b)!);
  const x = shownAs(a), y = shownAs(b);
  const nx = typeof x === "number" ? x : typeof x === "string" && NUMBER.test(x) ? Number(x) : NaN;
  const ny = typeof y === "number" ? y : typeof y === "string" && NUMBER.test(y) ? Number(y) : NaN;
  if (!Number.isNaN(nx) && !Number.isNaN(ny) && (isNumber(a) || isNumber(b))) return isWhole(a) && isWhole(b) ? order(BigInt(a as string), BigInt(b as string)) : nx - ny;
  return order(String(x), String(y));
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const STARTS_AS_DATE = /^\d{4}-(0[1-9]|1[0-2])-\d{2}/;
const momentOf = (v: unknown): number | null => microsOf(typeof v === "string" && v.length === 7 && MONTH.test(v) ? `${v}-01` : v);
type Span = { from: number; to: number };
function spanOf(asked: unknown): Span | null {
  const from = momentOf(asked);
  if (from === null) return null;
  if (PLAIN_DAY.test(asked as string)) return { from, to: from + DAY_MICROS - 1 };
  if (!MONTH.test(asked as string)) return { from, to: from };
  const first = new Date(from / 1000);
  return { from, to: first.setUTCMonth(first.getUTCMonth() + 1) * 1000 - 1 };
}
const spans = new WeakMap<Filter, (Span | null)[]>();
const valuesOf = (f: Filter): unknown[] => Array.isArray(f.value) ? f.value : [f.value];
function spansOf(f: Filter): (Span | null)[] {
  let known = spans.get(f);
  if (!known) spans.set(f, known = valuesOf(f).map(spanOf));
  return known;
}

function against(value: unknown, asked: unknown, span: Span | null): number {
  if (span) {
    const held = momentOf(value);
    if (held !== null) return held < span.from ? -1 : held > span.to ? 1 : 0;
    return typeof value === "string" && STARTS_AS_DATE.test(value) ? order(value, asked as string) : NaN;
  }
  if (value instanceof Date || (typeof asked === "boolean" && isNumber(value))) return NaN;
  if (value !== null && typeof value === "object") return isNumber(asked) ? NaN : order(text(value), String(asked));
  if (isNumber(value) !== isNumber(asked) && [value, asked].some((v) => typeof v === "string" && !NUMBER.test(v))) return NaN;
  if (typeof value === "string" && typeof asked === "string" && UUID.test(asked)) return order(value.toLowerCase(), asked.toLowerCase());
  return compare(value, asked);
}
const inSmall = (v: string) => v.replaceAll("İ", "i").toLowerCase().replaceAll("ς", "σ");
export function passes(value: unknown, f: Filter): boolean {
  if (value === null || value === undefined) return false;
  if (f.op === "contains") return inSmall(text(value)).includes(inSmall(String(f.value)));
  const asked = valuesOf(f), days = spansOf(f), at = (i: number) => against(value, asked[i], days[i]);
  switch (f.op) {
    case "=": return at(0) === 0;
    case "!=": return at(0) !== 0;
    case "<": return at(0) < 0;
    case "<=": return at(0) <= 0;
    case ">": return at(0) > 0;
    case ">=": return at(0) >= 0;
    case "in": return asked.some((_w, i) => at(i) === 0);
    case "between": return at(0) >= 0 && at(1) <= 0;
  }
  return false;
}

type Reach = { low: number; high: number };
function reachesOf(min: unknown, max: unknown, asked: unknown, span: Span | null): Reach[] | null {
  const between = (a: unknown, b: unknown): Reach => ({ low: against(a, asked, span), high: against(b, asked, span) });
  if (min instanceof Date && max instanceof Date) return span ? [between(min, max)] : null;
  if (isNumber(min) && isNumber(max)) return isNumber(asked) || (typeof asked === "string" && NUMBER.test(asked)) ? [between(min, max)] : null;
  if (typeof min !== "string" || typeof max !== "string" || typeof asked !== "string") return null;
  if (UUID.test(asked)) return [{ low: order(min, asked.toLowerCase()), high: order(max, asked.toUpperCase()) }];
  const words = { low: order(min, asked), high: order(max, asked) };
  if (!span) return [words];
  const first = momentOf(min.slice(0, 10)), last = momentOf(max.slice(0, 10));
  return first === null || last === null ? null : [words, between(new Date((first - DAY_MICROS) / 1000), new Date((last + 2 * DAY_MICROS) / 1000 - 1))];
}
export function couldPass(min: unknown, max: unknown, f: Filter): boolean {
  if (min === undefined || min === null || max === undefined || max === null) return true;
  const asked = valuesOf(f), days = spansOf(f);
  const reaches = (i: number, test: (r: Reach) => boolean) => reachesOf(min, max, asked[i], days[i])?.some(test) ?? true;
  const ordered = (i: number, test: (r: Reach) => boolean) => typeof asked[i] === "string" && UUID.test(asked[i] as string) || reaches(i, test);
  const equal = (r: Reach) => r.low <= 0 && r.high >= 0;
  switch (f.op) {
    case "=": return reaches(0, equal);
    case "<": return ordered(0, (r) => r.low < 0);
    case "<=": return ordered(0, (r) => r.low <= 0);
    case ">": return ordered(0, (r) => r.high > 0);
    case ">=": return ordered(0, (r) => r.high >= 0);
    case "in": return asked.some((_w, i) => reaches(i, equal));
    case "between": return ordered(0, (r) => r.high >= 0) && ordered(1, (r) => r.low <= 0);
  }
  return true;
}

function dayCouldPass(day: string | null, date: string | null, filters: Filter[]): boolean {
  if (!day || !date) return true;
  return filters.filter((f) => f.column === date && spansOf(f).every(Boolean)).every((f) => couldPass(day, day, f));
}

type Kind = "text" | "number" | "boolean" | "uuid" | "time" | "date" | "clock" | "json" | "nested" | "list" | "empty";
type Field = { name: string; kind: Kind; whole: boolean; large: boolean };
const TIMED: Kind[] = ["time", "date"];
const BOUNDED: Kind[] = ["text", "uuid", ...TIMED];

const columnIn = (rg: any, name: string) => rg.columns.find((c: any) => c.meta_data?.path_in_schema?.length === 1 && c.meta_data.path_in_schema[0] === name);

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
    const stats = metadata.row_groups.map((rg: any) => columnIn(rg, name)?.meta_data);
    const kind: Kind = num_children ? (is("LIST", "LIST") ? "list" : "nested")
      : stats.every((m: any) => m?.statistics?.null_count !== undefined && Number(m.statistics.null_count) === Number(m.num_values)) ? "empty"
      : is("JSON", "JSON") ? "json" : is("UTF8", "STRING") ? "text" : is("TIMESTAMP", "TIMESTAMP") ? "time" : is("DATE", "DATE") ? "date" : is("TIME_M", "TIME") ? "clock"
      : logical?.type === "UUID" ? "uuid" : type === "BOOLEAN" ? "boolean" : "number";
    const whole = kind === "number" && String(type).startsWith("INT") && !is("DECIMAL", "DECIMAL");
    const far = (v: unknown) => typeof v === "bigint" && !Number.isSafeInteger(Number(v));
    out.push({ name, kind, whole, large: whole && stats.some((m: any) => far(m?.statistics?.min_value ?? m?.statistics?.min) || far(m?.statistics?.max_value ?? m?.statistics?.max)) });
  }
  return out;
}

function heldAsText(files: Field[][]): Set<string> {
  const kinds = new Map<string, Set<Kind>>();
  for (const f of files.flat()) if (f.kind !== "empty") kinds.set(f.name, (kinds.get(f.name) ?? new Set()).add(f.kind));
  const numbers = (name: string) => files.flat().filter((f) => f.name === name && f.kind === "number");
  const mixesLarge = (name: string) => numbers(name).some((f) => f.large) && numbers(name).some((f) => !f.whole);
  return new Set([...kinds].filter(([name, k]) => (k.has("json") || k.has("clock") || mixesLarge(name) || (k.size > 1 && ![...k].every((x) => TIMED.includes(x))))).map(([name]) => name));
}

function clockText(micros: number): string {
  const part = (micros % 1_000_000).toString().padStart(6, "0").replace(/0+$/, "");
  const two = (unit: number) => String(Math.floor(micros / 1_000_000 / unit) % 60).padStart(2, "0");
  return `${String(Math.floor(micros / 3_600_000_000)).padStart(2, "0")}:${two(60)}:${two(1)}${part ? `.${part}` : ""}`;
}

const TIME_PARTS = ["dateTime", "date", "timeZone"];
function asText(v: unknown, field: Field): unknown {
  if (v === null || v === undefined) return v;
  if (field.kind === "clock") return clockText(Number(v));
  if (typeof v === "object" && !(v instanceof Date)) {
    const parts = Object.keys(v);
    if (field.kind !== "nested" || Array.isArray(v) || !parts.length || !parts.every((part) => TIME_PARTS.includes(part))) return text(v);
    const { dateTime, date } = v as Row;
    return asText(dateTime ?? date ?? null, { ...field, kind: dateTime ? "time" : "date" });
  }
  if (!(v instanceof Date)) return String(v);
  const iso = v.toISOString();
  if (field.kind === "date") return iso.slice(0, 10);
  const micros = `${iso.slice(-4, -1)}${String((v as Time).micros ?? 0).padStart(3, "0")}`.replace(/0+$/, "");
  return `${iso.slice(0, -5)}${micros ? `.${micros}` : ""}Z`;
}


export const LIMITS = { files: 400, bytes: 40 * 1024 * 1024, unpacked: 160 * 1024 * 1024, rows: 400_000, groups: 25_000, held: 24_000_000, block: 32 * 1024 * 1024, step: 4 * 1024 * 1024, cells: 4_000_000, nested: 400_000 };
export class TooLarge extends Error {}
const TRIMMED_OVER = 4_000_000;
const MOST_ORDERED_ROWS_HELD = 5_000;
const lengthOf = (v: unknown): number => typeof v === "string" ? v.length : v !== null && typeof v === "object" && !(v instanceof Date) ? text(v).length : 0;
type Tally = { n: number; whole: bigint; sum: number; lost: number; numbers: number; min: unknown; max: unknown; count: number };
function add(a: Tally, v: unknown): void {
  a.numbers++;
  if (typeof v === "bigint") { a.whole += v; return; }
  const more = Number(v), sum = a.sum + more;
  a.lost += Math.abs(a.sum) >= Math.abs(more) ? (a.sum - sum) + more : (more - sum) + a.sum;
  a.sum = sum;
}
const fifteenDigits = (n: number) => Number.isInteger(n) ? n : Number(n.toPrecision(15));
const FIELD_HELD = 8, TOTAL_HELD = 40;
const lengthOfRow = (row: Row) => Object.values(row).reduce((sum: number, v) => sum + FIELD_HELD + lengthOf(v), 0);
const LONG_KEY = 64;
const keyHeld = (k: string) => k.length > LONG_KEY ? `sha256:${createHash("sha256").update(k).digest("hex")}` : k;

const fileNo = (path: string) => Number(/\/(\d+)\.parquet$/.exec(path)?.[1] ?? 0);
export const newestFirst = (a: Copy, b: Copy) => (b.day ?? "").localeCompare(a.day ?? "") || fileNo(b.path) - fileNo(a.path) || b.path.localeCompare(a.path);
export const takenFirst = (a: Copy, b: Copy) => {
  const ta = a.taken ? Date.parse(a.taken) : NaN, tb = b.taken ? Date.parse(b.taken) : NaN;
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
  return newestFirst(a, b);
};

const small = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
function respell(metadata: any, spelled: Map<string, string>): void {
  const { schema } = metadata, own = new Map<string, string>(), used = new Set<string>();
  for (let at = 1, left = schema[0].num_children ?? 0; left; left--) {
    const name = schema[at].name;
    let one = name;
    for (let i = 1; used.has(small(one)); i++) one = `${name}_${i}`;
    used.add(small(one));
    if (!spelled.has(small(one))) spelled.set(small(one), one);
    own.set(name, schema[at].name = spelled.get(small(one))!);
    for (let inside = 1; inside; inside--) inside += schema[at++].num_children ?? 0;
  }
  for (const { meta_data: m } of metadata.row_groups.flatMap((rg: any) => rg.columns)) if (m) m.path_in_schema = [own.get(m.path_in_schema[0]) ?? m.path_in_schema[0], ...m.path_in_schema.slice(1)];
}

class StepTooLarge extends Error {}
type Reading = { file: any; metadata: any; columns: string[] };
type Step = { columns: [string, { from: number; values: ArrayLike<unknown> }[]][]; rowStart: number; rowEnd: number };
async function readStep(from: Reading, rowStart: number, rowEnd: number): Promise<Step> {
  let unpacked = 0;
  const SNAPPY = (packed: Uint8Array, length: number): Uint8Array => {
    unpacked += length;
    if (unpacked > LIMITS.block) throw new StepTooLarge();
    const page = new Uint8Array(length);
    snappyUncompress(packed, page);
    return page;
  };
  const chunks = new Map<string, { from: number; values: ArrayLike<unknown> }[]>(from.columns.map((name) => [name, []]));
  if (from.columns.length) await parquetRead({ ...reader, ...from, compressors: { SNAPPY }, rowStart, rowEnd,
    onChunk: ({ columnName, columnData, rowStart: at }: any) => { chunks.get(columnName)!.push({ from: at, values: columnData }); } });
  return { columns: [...chunks], rowStart, rowEnd };
}
const ROWS_BUILT = 200;
function* rowsIn({ columns, rowStart, rowEnd }: Step): Generator<Row[]> {
  for (let end = rowEnd; end > rowStart; end -= ROWS_BUILT) {
    const start = Math.max(rowStart, end - ROWS_BUILT), rows: Row[] = Array.from({ length: end - start }, () => ({}));
    for (const [name, chunks] of columns) {
      let at = chunks.length - 1;
      for (let i = end - 1; i >= start; i--) {
        while (at > 0 && chunks[at].from > i) at--;
        rows[i - start][name] = chunks[at]?.values[i - chunks[at].from];
      }
    }
    yield rows;
  }
}
async function* readSteps(from: Reading, rowStart: number, rowEnd: number): AsyncGenerator<Row[]> {
  let step: Step;
  try { step = await readStep(from, rowStart, rowEnd); }
  catch (err) {
    if (!(err instanceof StepTooLarge)) throw err;
    if (rowEnd - rowStart < 2) throw new TooLarge(`The query would unpack more than ${LIMITS.block / 1024 / 1024} MB at once; source-query unpacks at most that.`);
    const middle = Math.floor((rowStart + rowEnd) / 2);
    yield* readSteps(from, middle, rowEnd);
    yield* readSteps(from, rowStart, middle);
    return;
  }
  yield* rowsIn(step);
}

const PLAIN_LIST = 3;
const nestedValues = (m: any): number => {
  const depth = m?.path_in_schema?.length ?? 0;
  return depth < 2 ? 0 : Number(m.num_values) / (depth > PLAIN_LIST ? 1 : 3);
};
const isInPages = (metadata: any): boolean => String(metadata.created_by).startsWith("hyparquet");

export async function answerQuery(q: Query, copies: Copy[], date: string | null, key: string | null = null) {
  const read = { files: 0, files_skipped: 0, blocks: 0, blocks_skipped: 0, bytes: 0, unpacked: 0, rows_scanned: 0, keys_checked: 0 };
  const grouped = q.group.length > 0 || q.totals.length > 0;
  const wanted = new Set<string>([...q.columns, ...q.group, ...q.filters.map((f) => f.column), ...q.totals.flatMap((t) => t.column ? [t.column] : [])]);
  const out: Row[] = [];
  const groups = new Map<string, { keys: Row; acc: Tally[] }>();
  const latest = q.versions !== "all" && Boolean(key);
  const seen = new Set<string>();
  const mayRead = (rows: number, columns: any[], inPages: boolean): number => {
    const block = columns.reduce((sum: number, c: any) => sum + Number(c.meta_data?.total_uncompressed_size ?? 0), 0);
    if (!inPages && block > LIMITS.block) throw new TooLarge(`The query would unpack more than ${LIMITS.block / 1024 / 1024} MB at once; source-query unpacks at most that.`);
    read.unpacked += block;
    if (read.unpacked > LIMITS.unpacked) throw new TooLarge(`The query would unpack more than ${LIMITS.unpacked / 1024 / 1024} MB; source-query unpacks at most that.`);
    if (read.rows_scanned + read.keys_checked + rows > LIMITS.rows) throw new TooLarge(`The query would read more than ${LIMITS.rows} rows; source-query reads at most that.`);
    const nested = columns.reduce((sum: number, c: any) => sum + nestedValues(c.meta_data), 0);
    if (nested > LIMITS.nested) throw new TooLarge(`The query would open more than ${LIMITS.nested} values inside lists and objects at once; source-query opens at most that.`);
    const cells = columns.reduce((sum: number, c: any) => sum + Number(c.meta_data?.num_values ?? 0), 0);
    return Math.ceil(rows / Math.max(1, inPages ? Math.ceil(block / LIMITS.step) : 1, Math.ceil(cells / LIMITS.cells)));
  };
  async function* rowsOf(file: any, metadata: any, columns: string[], rowStart: number, rows: number, step: number): AsyncGenerator<Row[]> {
    for (let end = rows; end > 0; end -= step) {
      yield* readSteps({ file, metadata, columns }, rowStart + Math.max(0, end - step), rowStart + end);
    }
  }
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
  const opened: { copy: Copy; wanted: boolean; file: any; metadata: any }[] = [], spelled = new Map<string, string>();
  for (const v of visit) {
    const file = cachedAsyncBuffer(counter(v.copy));
    const metadata = await parquetMetadataAsync(file, reader);
    respell(metadata, spelled);
    opened.push({ ...v, file, metadata });
  }
  if (key) {
    if (!spelled.has(small(key))) spelled.set(small(key), key);
    key = spelled.get(small(key))!;
  }
  const namesOf = (m: any) => fieldsOf(m).map((f) => f.name);
  const held = opened.map((o) => fieldsOf(o.metadata));
  const texts = heldAsText(held);
  const fields = [...new Set(held.flatMap((list) => list.map((f) => f.name)))];
  const known = [...fields], missing = [...new Set([...wanted, ...(grouped || q.columns.length ? [] : q.order.map((o) => o.column))])].filter((f) => !fields.includes(f));
  const unknown = [...missing];
  if (unknown.length) {
    const others = sorted.filter((s) => !visit.includes(s));
    for (const [looked, o] of others.entries()) {
      if (!unknown.length) break;
      if (visit.length + looked >= LIMITS.files) throw new TooLarge(`The query would read more than ${LIMITS.files} files to find its fields; source-query reads at most that.`);
      const metadata = await parquetMetadataAsync(cachedAsyncBuffer(counter(o.copy)), reader);
      respell(metadata, spelled);
      const names = namesOf(metadata);
      for (const n of names) if (!known.includes(n)) known.push(n);
      unknown.splice(0, unknown.length, ...unknown.filter((f) => !names.includes(f)));
    }
    if (unknown.length) throw new Error(`${unknown[0]} is not a field of ${q.object}. Its fields: ${known.join(", ")}.`);
    fields.push(...missing);
  }
  const named = totalNames(q), answered = grouped ? [...q.group, ...named] : q.columns.length ? q.columns : fields;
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
  let holding = 0;
  const hold = (length: number) => {
    holding += length;
    if (holding > LIMITS.held) throw new TooLarge(`The query would hold more than ${LIMITS.held / 1_000_000} million characters at once; source-query holds at most that.`);
  };
  const isNewest = (row: Row): boolean => {
    const v = row[key!];
    if (v === null || v === undefined || v === "") return true;
    const k = keyHeld(keyText(v));
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
  files: for (const [at, o] of opened.entries()) {
    const { file, metadata } = o, inPages = isInPages(metadata);
    o.file = null;
    const names = held[at].map((f) => f.name);
    const turned = held[at].filter((f) => texts.has(f.name) && f.kind !== "text");
    const unbounded = new Set(turned.filter((f) => !BOUNDED.includes(f.kind)).map((f) => f.name));
    const inherited = fields.filter((name) => name in Object.prototype && !names.includes(name));
    const keyHere = latest && names.includes(key!);
    read.files++;
    let start = 0;
    const blocks = metadata.row_groups.map((rg: any) => {
      const rows = Number(rg.num_rows), rowStart = start;
      start += rows;
      return { rg, rows, rowStart };
    });
    blocks.reverse();
    for (const { rg, rows, rowStart } of blocks) {
      const columnsNamed = (wants: (name: string) => boolean) => rg.columns.filter((c: any) => wants(c.meta_data?.path_in_schema?.[0]));
      const skip = !o.wanted || q.filters.some((f) => {
        const col = columnIn(rg, f.column);
        const st = col?.meta_data?.statistics;
        if (!names.includes(f.column)) return true;
        return st && !unbounded.has(f.column) && !couldPass(st.min_value ?? st.min, st.max_value ?? st.max, f);
      });
      if (skip) {
        read.blocks_skipped++;
        if (!keyHere) continue;
        const step = mayRead(rows, columnsNamed((n) => n === key), inPages);
        read.keys_checked += rows;
        for await (const held of rowsOf(file, metadata, [key!], rowStart, rows, step)) for (const row of held.reverse()) isNewest(row);
        continue;
      }
      const reading = grouped || q.columns.length ? names.filter((n) => wanted.has(n) || (keyHere && n === key)) : names;
      const step = mayRead(rows, columnsNamed((n) => reading.includes(n)), inPages);
      read.blocks++;
      read.rows_scanned += rows;
      for await (const block of rowsOf(file, metadata, reading, rowStart, rows, step)) for (let row = block.pop(); row; row = block.pop()) {
        if (keyHere && !isNewest(row)) continue;
        for (const name of inherited) row[name] = null;
        for (const f of turned) if (f.name in row) row[f.name] = asText(row[f.name], f);
        if (!q.filters.every((f) => passes(row[f.column], f))) continue;
        if (!grouped) {
          const kept = Object.fromEntries(answered.map((c) => [c, row[c] ?? null])), length = lengthOfRow(kept);
          out.push(kept);
          if (q.order.length && out.length > q.limit + 1 && (out.length >= MOST_ORDERED_ROWS_HELD || holding + length > (out.length > 2 * q.limit + 2 ? TRIMMED_OVER : LIMITS.held))) {
            inOrder(out).length = q.limit + 1;
            holding = 0;
            hold(out.reduce((sum, r) => sum + lengthOfRow(r), 0));
          } else hold(length);
          if (!q.order.length && out.length > q.limit) break files;
          continue;
        }
        const values = q.group.map((g) => row[g] ?? null);
        const id = JSON.stringify(values.map((v) => v instanceof Date ? microsOf(v) : plain(v)));
        let g = groups.get(id);
        if (!g && groups.size >= LIMITS.groups) throw new TooLarge(`The query would give more than ${LIMITS.groups} groups; source-query keeps at most that.`);
        if (!g) hold(id.length * 2 + q.totals.length * TOTAL_HELD);
        if (!g) groups.set(id, g = { keys: Object.fromEntries(q.group.map((name, i) => [name, values[i]])), acc: q.totals.map(() => ({ n: 0, whole: 0n, sum: 0, lost: 0, numbers: 0, min: undefined, max: undefined, count: 0 })) });
        q.totals.forEach((t, i) => {
          const a = g!.acc[i];
          a.n++;
          if (!t.column) return;
          const v = row[t.column];
          if (v === null || v === undefined) return;
          a.count++;
          if (isNumber(v) || typeof v === "boolean" || (typeof v === "string" && NUMBER.test(v))) add(a, v);
          if (t.fn === "min" && (a.min === undefined || compare(v, a.min) < 0)) { hold(lengthOf(v) - lengthOf(a.min)); a.min = v; }
          if (t.fn === "max" && (a.max === undefined || compare(v, a.max) > 0)) { hold(lengthOf(v) - lengthOf(a.max)); a.max = v; }
        });
      }
    }
  }
  let rows: Row[] = out;
  if (grouped) {
    const allWhole = (name: string) => held.every((list) => list.every((f) => f.name !== name || f.kind === "empty" || f.whole)) && !texts.has(name);
    rows = [...groups.values()].map((g) => ({ ...g.keys, ...Object.fromEntries(q.totals.map((t, i) => {
      const a = g.acc[i];
      const sum = a.sum + a.lost + Number(a.whole);
      const v = t.fn === "count" ? (t.column ? a.count : a.n) : t.fn === "sum" ? (allWhole(t.column!) && Number.isInteger(a.sum) ? a.whole + BigInt(a.sum) : fifteenDigits(sum)) : t.fn === "avg" ? (a.numbers ? fifteenDigits(sum / a.numbers) : null) : t.fn === "min" ? a.min ?? null : a.max ?? null;
      return [named[i], v];
    })) }));
    if (!rows.length && !q.group.length) rows = [Object.fromEntries(q.totals.map((t, i) => [named[i], t.fn === "count" ? 0 : t.fn === "sum" ? 0 : null]))];
  }
  if (q.order.length) inOrder(rows);
  const cut = rows.length > q.limit;
  return { rows: rows.slice(0, q.limit).map(plainRow), row_count: Math.min(rows.length, q.limit), ...(cut ? { truncated: `first ${q.limit} rows` } : {}), read };
}
