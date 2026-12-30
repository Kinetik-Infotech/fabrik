import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { asWritten, CLOCKS, DATES, inAnyCase, numberText, readCopies, readForQuery } from "./lib/copy-types.mjs";
import { ident, literal, literals, openDatabase, ROW_GROUP_SIZE } from "./lib/duckdb.mjs";

export const QUERY_USAGE = `Usage: node fabrik.mjs query <query as JSON, or @file> [--project <ref> --email <email>]

query answers a question from one object of a source's copies, with DuckDB on this computer. The query is
{ "source", "object", "columns"?, "filters"?: [{ "column", "op", "value" }], "group"?, "totals"?: [{ "fn", "column"? }],
"order"?: [{ "column", "desc"? }], "limit"?, "versions"? }.

versions is latest, each key's newest row, when left out, or all, every row a copy took. op is one of = != < <= > >= in contains between; in takes a list and
between a list of two; contains on a list or an object searches its JSON. A plain date, such as 2026-05-03, is that whole day in UTC, and a month, such as 2026-05, that whole month. fn is one of count sum min max avg. limit is at most 1000, and 1000 when left out.`;

export const TO_PARQUET_USAGE = `Usage: node fabrik.mjs to-parquet --source <source> --object <object> <file.jsonl> ... [--date <field>] [--key <field>] [--project <ref> --email <email>]

to-parquet writes JSON-lines files as Parquet in the source's folder in Storage. It writes one file for each day of
the rows' dates, sorted by date, then key. --date and --key name the fields, and are the object's own when left out.`;

export const MOST_ROWS = 1000;
const OPS = ["=", "!=", "<", "<=", ">", ">=", "in", "contains", "between"];
const TOTALS = ["count", "sum", "min", "max", "avg"];
const OBJECT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function sourceScope(call, source) {
  const scope = await call("fabrik_query_scope", { p_source: source });
  if (!scope || scope.refused) throw Object.assign(new Error(scope?.problem ?? `fabrik gave nothing for the source ${source}.`), { refused: true });
  return scope;
}

export function objectFolder(scope, object) {
  if (!OBJECT_NAME.test(String(object ?? ""))) throw new Error(`${object} is not an object's name.`);
  return `${String(scope.folder ?? `sources/${scope.source}/`).replace(/\/*$/, "/")}${object}/`;
}

export function newestFirst(a, b) {
  const day = p => /\/(\d{4}-\d{2}-\d{2})\/[^/]+$/.exec(p)?.[1] ?? "", no = p => Number(/\/(\d+)\.parquet$/.exec(p)?.[1] ?? 0);
  return day(b).localeCompare(day(a)) || no(b) - no(a) || b.localeCompare(a);
}

export function takenFirst(a, b) {
  const ta = a.taken ? Date.parse(a.taken) : NaN, tb = b.taken ? Date.parse(b.taken) : NaN;
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
  return newestFirst(a.path, b.path);
}

const TIME = "^\\d{4}-\\d{2}-\\d{2}([Tt ]\\d{2}:\\d{2}(:\\d{2}(\\.\\d{1,9})?)?([Zz]|[+-]\\d{2}(:?\\d{2})?)?)?$";
const UUID = "^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$";
const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;
const isUuidText = value => typeof value === "string" && new RegExp(UUID).test(value);
const NUMBER = "^\\s*[+-]?(\\d+(\\.\\d*)?|\\.\\d+)([eE][+-]?\\d+)?\\s*$";
const LONGEST_BIGINT = 18;
const numberOf = text => `CASE WHEN regexp_matches(${text}, '${NUMBER}') THEN TRY_CAST(trim(${text}) AS DOUBLE) END`;
const isTimed = type => /^(DATE|TIMESTAMP[A-Z_ ]*)$/.test(type);
const isNumeric = type => /^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|U?INTEGER|FLOAT|DOUBLE|DECIMAL.*)$/.test(type);
const numbersIn = (c, type) => isNumeric(type) ? c : type === "BOOLEAN" ? `${c}::INTEGER` : type === "VARCHAR" ? numberOf(c) : "NULL::DOUBLE";
const textIn = (c, type) => isTimed(type) ? `strftime(${c}::TIMESTAMPTZ, '%Y-%m-%dT%H:%M:%S.%gZ')` : isNumeric(type) ? numberText(c) : `${c}::VARCHAR`;
const inSmall = text => `replace(lower(${text}), 'ς', 'σ')`;
const instantOf = text => `CASE WHEN regexp_matches(${text}, '${TIME}') THEN TRY_CAST(upper(${text}) AS TIMESTAMPTZ) END`;
const sameKey = c => `CASE WHEN regexp_matches(${c}, '${UUID}') THEN lower(${c}) ELSE coalesce((${instantOf(c)})::VARCHAR, ${c}) END`;

const MONTH = "^\\d{4}-(0[1-9]|1[0-2])$";
const STARTS_AS_DATE = "^\\d{4}-(0[1-9]|1[0-2])-\\d{2}";
const momentIn = text => `CASE WHEN regexp_matches(${text}, '${MONTH}') THEN TRY_CAST(${text} || '-01' AS TIMESTAMPTZ) ELSE ${instantOf(text)} END`;
const isMonth = value => typeof value === "string" && new RegExp(MONTH).test(value);
const midnightOf = day => { const at = Date.parse(`${day}T00:00:00Z`); return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === day ? at : null; };
const IN_TIME = /^(.{10})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2})?)?$/;

function spanOf(value) {
  if (isMonth(value)) {
    const from = midnightOf(`${value}-01`), next = new Date(from);
    return { from, to: next.setUTCMonth(next.getUTCMonth() + 1) - 0.001 };
  }
  if (typeof value !== "string" || !new RegExp(TIME).test(value)) return null;
  const [, day, hour = 0, minute = 0, second = 0, sign, hours = 0, minutes = 0] = IN_TIME.exec(value), midnight = midnightOf(day);
  if (midnight === null || hour > 24 || minute > 59 || second >= 60 || (Number(hour) === 24 && (Number(minute) || Number(second)))) return null;
  if (PLAIN_DAY.test(value)) return { from: midnight, to: midnight + DAY_MS - 0.001 };
  const from = midnight + (hour * 3600 + minute * 60 + Number(second) - (sign === "-" ? -1 : 1) * (hours * 3600 + minutes * 60)) * 1000;
  return { from, to: from };
}
const isMoment = value => spanOf(value) !== null;

const inOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function dayCouldHold(day, f) {
  const asked = Array.isArray(f.value) ? f.value : [f.value], spans = asked.map(spanOf), midnight = midnightOf(day);
  if (midnight === null || spans.includes(null)) return true;
  const against = (at, { from, to }) => at < from ? -1 : at > to ? 1 : 0;
  const some = (i, test) => test(inOrder(day, asked[i]), inOrder(day, asked[i])) || test(against(midnight - DAY_MS, spans[i]), against(midnight + 2 * DAY_MS - 1, spans[i]));
  const equal = (low, high) => low <= 0 && high >= 0;
  switch (f.op) {
    case "=": return some(0, equal);
    case "<": return some(0, low => low < 0);
    case "<=": return some(0, low => low <= 0);
    case ">": return some(0, (_low, high) => high > 0);
    case ">=": return some(0, (_low, high) => high >= 0);
    case "in": return asked.some((_value, i) => some(i, equal));
    case "between": return some(0, (_low, high) => high >= 0) && some(1, low => low <= 0);
  }
  return true;
}

export function filesFor(listed, { filters = [], date = null, latest = true } = {}) {
  const dayIn = path => /\/(\d{4}-\d{2}-\d{2})\/[^/]+$/.exec(path)?.[1];
  const wanted = f => !date || !dayIn(f.path) || filters.filter(asked => asked.column === date).every(asked => dayCouldHold(dayIn(f.path), asked));
  const sorted = [...listed].sort(latest ? takenFirst : (a, b) => newestFirst(a.path, b.path)), last = sorted.map(wanted).lastIndexOf(true);
  const read = sorted.filter((f, i) => wanted(f) || (latest && i < last));
  return { read: read.length ? read : sorted.slice(0, 1), others: read.length ? sorted.filter(f => !read.includes(f)) : sorted.slice(1) };
}

const PLACE = "fabrik_place";
const ROWS_A_FILE = 2 ** 40;

async function openForQuery(db, storage, scope, q, { key, date, asked }) {
  const listed = await parquetIn(storage, scope, q.object);
  if (!listed.length) return { files: 0 };
  const { read, others } = filesFor(listed, { filters: q.filters, date, latest: Boolean(key) });
  const readable = await db.readable(storage, scope.bucket, read.map(f => f.path));
  const { from, names } = await readForQuery(db, readable);
  let elsewhere = [];
  if (others.length && asked.some(name => !names.includes(name)))
    elsewhere = (await db.all(`SELECT column_name FROM (DESCRIBE SELECT * FROM read_parquet(${literals(await db.readable(storage, scope.bucket, others.map(f => f.path)))}, union_by_name = true))`)).map(f => f.column_name);
  const empty = [...new Set(asked)].filter(name => !inAnyCase(names, name) && elsewhere.includes(name));
  const ranks = readable.map((path, i) => `(${literal(path)}, ${i})`).join(", ");
  await db.run(`CREATE OR REPLACE TEMP VIEW placed AS SELECT r.* EXCLUDE (fabrik_file, file_row_number)${empty.map(name => `, NULL::VARCHAR AS ${ident(name)}`).join("")},
    k.fabrik_rank * ${ROWS_A_FILE} - r.file_row_number AS ${PLACE} FROM ${from} r JOIN (VALUES ${ranks}) k(fabrik_path, fabrik_rank) ON r.fabrik_file = k.fabrik_path`);
  const named = key && inAnyCase(names, key), k = named && await keyIn(db, "placed", named);
  await db.run(`CREATE OR REPLACE TEMP VIEW src AS SELECT * FROM placed${k ? ` QUALIFY ${k} IS NULL OR row_number() OVER (PARTITION BY ${k} ORDER BY ${PLACE}) = 1` : ""}`);
  return { files: read.length, others: elsewhere.filter(name => !inAnyCase(names, name) && !empty.includes(name)) };
}

async function keyIn(db, from, key) {
  const [{ column_type: type }] = await db.all(`SELECT column_type FROM (DESCRIBE SELECT ${ident(key)} FROM ${from})`);
  return type === "VARCHAR" ? sameKey(`nullif(${ident(key)}, '')`) : ident(key);
}

const parquetIn = async (storage, scope, object) => (storage.listed ? await storage.listed(scope.bucket, objectFolder(scope, object))
  : (await storage.list(scope.bucket, objectFolder(scope, object))).map(path => ({ path, taken: null }))).filter(f => f.path.endsWith(".parquet"));

export async function openCopies(db, storage, scope, object, view = "src") {
  const paths = (await parquetIn(storage, scope, object)).map(f => f.path);
  if (!paths.length) return { files: 0, paths };
  const { from } = await readCopies(db, await db.readable(storage, scope.bucket, paths));
  await db.run(`CREATE OR REPLACE TEMP VIEW ${ident(view)} AS SELECT * EXCLUDE (fabrik_file, file_row_number) FROM ${from}`);
  return { files: paths.length, paths };
}

const lastCopy = (scope, object) => (scope.objects ?? []).find(o => o?.name === object)?.last_copy ?? scope.last_copy ?? null;

export function checkQuery(q) {
  const fail = why => { throw new Error(`${why} ${QUERY_USAGE.split("\n\n").slice(1).join(" ")}`); };
  if (!q || typeof q !== "object" || Array.isArray(q)) fail("The query is a JSON object.");
  if (typeof q.source !== "string" || !q.source) fail("The query names no source.");
  if (typeof q.object !== "string" || !OBJECT_NAME.test(q.object)) fail("The query names no object.");
  const names = (list, what) => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.some(c => typeof c !== "string" || !c)) fail(`${what} is a list of field names.`);
    return [...new Set(list)];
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
  if (!Array.isArray(totals) || totals.some(t => !t || !TOTALS.includes(t.fn) || (t.column !== undefined && typeof t.column !== "string") || (t.fn !== "count" && !t.column)))
    fail(`Each total has an fn, one of ${TOTALS.join(" ")}, and a column, which count may leave out.`);
  const order = q.order ?? [];
  if (!Array.isArray(order) || order.some(o => !o || typeof o.column !== "string")) fail("order is a list of { column, desc }.");
  const limit = q.limit === undefined ? MOST_ROWS : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MOST_ROWS) fail(`limit is a whole number from 1 to ${MOST_ROWS}.`);
  const versions = q.versions ?? "latest";
  if (versions !== "latest" && versions !== "all") fail("versions is latest or all.");
  return { source: q.source, object: q.object, columns, filters, group, totals: [...new Map(totals.map(t => [totalName(t), t])).values()], order, limit, versions };
}

const totalName = t => t.column ? `${t.fn}_${t.column}` : t.fn;
function totalNames(q) {
  const used = new Set(q.group);
  return q.totals.map(t => {
    let name = totalName(t);
    for (let i = 1; used.has(name); i++) name = `${totalName(t)}_${i}`;
    used.add(name);
    return name;
  });
}

const fifteenDigits = n => `CASE WHEN ${n} = trunc(${n}) THEN ${n} ELSE format('{:.15g}', ${n})::DOUBLE END`;

export function querySql(q, fields, others = []) {
  const types = new Map(fields.filter(f => f.column_name !== PLACE).map(f => [f.column_name, f.column_type]));
  const known = name => { if (!types.has(name)) throw new Error(`${name} is not a field of ${q.object}. Its fields: ${[...types.keys(), ...others].join(", ")}.`); return ident(name); };
  const params = [];
  const param = value => { params.push(typeof value === "number" ? String(value) : value); return `$${params.length}`; };
  const isJson = name => types.get(name) === "JSON";
  const inText = (c, type) => type === "JSON" ? `${c}::VARCHAR` : c;
  const inTime = (held, op, value) => {
    const at = `TRY_CAST(${param(isMonth(value) ? `${value}-01` : value.toUpperCase())}::VARCHAR AS TIMESTAMPTZ)`;
    if (!PLAIN_DAY.test(value) && !isMonth(value)) return `${held} ${op} ${at}`;
    const next = `${at} + INTERVAL 1 ${isMonth(value) ? "MONTH" : "DAY"}`;
    return { "=": `(${held} >= ${at} AND ${held} < ${next})`, "<": `${held} < ${at}`, "<=": `${held} < ${next}`, ">": `${held} >= ${next}`, ">=": `${held} >= ${at}` }[op];
  };
  const compared = (c, type, op, value) => {
    if (isMoment(value)) {
      if (isTimed(type)) return inTime(`${c}::TIMESTAMPTZ`, op, value);
      if (type !== "VARCHAR") return "false";
      const held = `(${momentIn(c)})`;
      return `CASE WHEN ${held} IS NULL THEN regexp_matches(${c}, '${STARTS_AS_DATE}') AND ${c} ${op} ${param(value)} ELSE ${inTime(held, op, value)} END`;
    }
    if (isTimed(type) || (typeof value === "boolean" && isNumeric(type))) return "false";
    if (type === "JSON") return typeof value === "number" ? "false" : `${c}::VARCHAR ${op} ${param(String(value))}`;
    if (type === "UUID") return compared(`${c}::VARCHAR`, "VARCHAR", op, value);
    if (type === "VARCHAR") {
      if (typeof value === "number") return `${numberOf(c)} ${op} ${param(value)}::DOUBLE`;
      if (isUuidText(value)) return `lower(${c}) ${op} ${param(value.toLowerCase())}`;
      return `${c} ${op} ${param(String(value))}`;
    }
    if (isNumeric(type) && typeof value === "string" && !new RegExp(NUMBER).test(value)) return "false";
    if (type === "BOOLEAN") return `${c}::VARCHAR ${op} ${param(String(value))}`;
    if (/INT/.test(type) && String(value).length > LONGEST_BIGINT && /^-?\d+$/.test(String(value))) return `${c}::HUGEINT ${op} TRY_CAST(${param(String(value))} AS HUGEINT)`;
    if (/INT/.test(type) && !/^-?\d+$/.test(String(value))) return `${c}::DOUBLE ${op} TRY_CAST(${param(value)} AS DOUBLE)`;
    return `${c} ${op} TRY_CAST(${param(value)} AS ${type})`;
  };
  const where = q.filters.map(f => {
    const c = known(f.column), type = types.get(f.column);
    const is = (op, value) => compared(c, type, op, value);
    switch (f.op) {
      case "in": return `(${f.value.map(value => is("=", value)).join(" OR ")})`;
      case "between": return `(${is(">=", f.value[0])} AND ${is("<=", f.value[1])})`;
      case "contains": return `contains(${inSmall(textIn(c, type))}, ${inSmall(param(String(f.value)))})`;
      case "!=": return `(${c} IS NOT NULL AND NOT coalesce(${is("=", f.value)}, false))`;
      default: return is(f.op, f.value);
    }
  });
  const parsed = [];
  const shownAs = name => {
    const c = known(name);
    if (!isJson(name)) return c;
    parsed.push(name);
    return `src.${c}::VARCHAR AS ${c}`;
  };
  const total = (t, as) => {
    if (!t.column) return "count(*)";
    const c = known(t.column), type = types.get(t.column), numbers = numbersIn(c, type), whole = /INT/.test(type) || type === "BOOLEAN";
    if (t.fn === "sum") return whole ? `coalesce(sum(${numbers}), 0)` : `coalesce(${fifteenDigits(`fsum(${numbers})`)}, 0)`;
    if (t.fn === "avg") return fifteenDigits(whole ? `avg(${numbers})` : `(fsum(${numbers}) / count(${numbers}))`);
    if (t.fn !== "count" && isJson(t.column)) parsed.push(as);
    return `${t.fn}(${inText(c, type)})`;
  };
  const named = totalNames(q), totals = q.totals.map((t, i) => `${total(t, named[i])} AS ${ident(named[i])}`);
  const grouped = q.group.length > 0 || totals.length > 0;
  const shown = grouped ? [...q.group.map(shownAs), ...totals] : (q.columns.length ? q.columns : [...types.keys()]).map(shownAs);
  if (grouped && q.columns.some(c => !q.group.includes(c))) throw new Error("With group or totals, the answer's columns are the group's fields and the totals.");
  const names = new Set([...(grouped ? q.group : q.columns.length ? q.columns : types.keys()), ...named]);
  const order = q.order.map(o => {
    if (!grouped && !q.columns.length) known(o.column);
    if (!names.has(o.column)) throw new Error(`${o.column} is not in the answer, so it can't order it.`);
    return `${ident(o.column)}${o.desc ? " DESC" : ""}`;
  });
  const sql = [`SELECT ${shown.join(", ")} FROM src`,
    where.length ? `WHERE ${where.join(" AND ")}` : "",
    q.group.length ? `GROUP BY ${q.group.map(name => inText(`src.${ident(name)}`, types.get(name))).join(", ")}` : "",
    `ORDER BY ${[...order, grouped ? `min(${PLACE})` : PLACE].join(", ")}`,
    `LIMIT ${q.limit + 1}`].filter(Boolean).join(" ");
  return { sql, params, parsed };
}

export async function runQuery(query, { call, storage, db: given, open = openDatabase } = {}) {
  let q;
  try { q = checkQuery(query); } catch (err) { return { ok: false, problem: err.message }; }
  let scope;
  try { scope = await sourceScope(call, q.source); } catch (err) { return { ok: false, ...(err.refused ? { refused: true } : {}), problem: err.message }; }
  const db = given ?? await open();
  try {
    const own = (scope.objects ?? []).find(o => o?.name === q.object) ?? {};
    const grouped = q.group.length || q.totals.length;
    const asked = [...q.columns, ...q.group, ...q.filters.map(f => f.column), ...q.totals.flatMap(t => t.column ?? []), ...(grouped || q.columns.length ? [] : q.order.map(o => o.column))];
    const copies = await openForQuery(db, storage, scope, q, { key: q.versions === "all" ? null : scope.via === "feed" ? "key" : own.key ?? null, date: own.date ?? null, asked });
    const said = { system: scope.system ?? q.source, source: q.source, object: q.object, last_copy: lastCopy(scope, q.object) };
    if (!copies.files) return { ok: true, ...said, rows: [], row_count: 0, note: `${said.system} has no copy of ${q.object} yet.` };
    const fields = await db.all("SELECT column_name, column_type FROM (DESCRIBE src)");
    let built;
    try { built = querySql(q, fields, copies.others); } catch (err) { return { ok: false, problem: err.message }; }
    const rows = await db.all(built.sql, built.params);
    for (const row of rows) for (const name of built.parsed) if (row[name] !== null) row[name] = JSON.parse(row[name]);
    const cut = rows.length > q.limit;
    return { ok: true, ...said, files: copies.files, row_count: Math.min(rows.length, q.limit), rows: rows.slice(0, q.limit),
      ...(cut ? { truncated: `first ${q.limit} rows` } : {}),
      note: `From ${said.system}, ${q.object}, ${said.last_copy ? `as last copied on ${String(said.last_copy).slice(0, 10)}` : "with no date of its last copy"}.` };
  } finally {
    if (!given) db.close();
  }
}

const BLOCK_BYTES = 8 * 1024 * 1024;
const BLOCK_VALUES = 400_000;
const FEWEST_IN_BLOCK = 2048;
async function rowsInBlock(db, rows, order) {
  const [{ bytes, values }] = await db.all(`SELECT max(bytes) AS bytes, max(inside) AS values FROM (SELECT sum(strlen(row)) AS bytes, sum(strlen(row) - strlen(replace(row, ',', ''))) AS inside
    FROM (SELECT to_json(fabrik_held)::VARCHAR AS row, (row_number() OVER (ORDER BY ${order}) - 1) // ${FEWEST_IN_BLOCK} AS block FROM (${rows}) fabrik_held) GROUP BY block)`);
  const blocks = Math.min(Math.floor(BLOCK_BYTES / Math.max(1, bytes ?? 1)), Math.floor(BLOCK_VALUES / Math.max(1, values ?? 1)));
  return Math.min(ROW_GROUP_SIZE, FEWEST_IN_BLOCK * Math.max(1, blocks));
}

async function keepAsWritten(db, files, fields) {
  const written = list => `incoming i POSITIONAL JOIN (SELECT * FROM read_json(${literals(files)}, format = 'newline_delimited', columns = {${list.map(f => `${literal(f.column_name)}: ${literal(f.as)}`).join(", ")}})) w`;
  const kept = [];
  for (const { column_name, column_type } of fields) {
    const c = ident(column_name), dated = asWritten(column_type, DATES) !== column_type;
    const endless = dated && (await db.all(`SELECT coalesce(bool_or(regexp_matches(${c}::VARCHAR, '\\binfinity\\b')), false) AS endless FROM incoming`))[0].endless;
    const f = { column_name, as: asWritten(endless ? asWritten(column_type, DATES) : column_type, CLOCKS) };
    if (f.as === column_type) continue;
    const [{ same }] = await db.all(`SELECT coalesce(bool_and(w.${c}::${column_type} IS NOT DISTINCT FROM i.${c}), true) AS same FROM ${written([f])}`).catch(() => [{ same: false }]);
    if (same) kept.push(f);
  }
  if (kept.length) await db.run(`CREATE OR REPLACE TEMP TABLE incoming AS SELECT i.* REPLACE (${kept.map(f => `w.${ident(f.column_name)} AS ${ident(f.column_name)}`).join(", ")}) FROM ${written(kept)}`);
}

export async function toParquet({ source, object, files, date, key }, { call, storage, db: given, open = openDatabase, today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!Array.isArray(files) || !files.length) return { ok: false, problem: "Name at least one JSON-lines file." };
  let scope, folder;
  try { scope = await sourceScope(call, source); folder = objectFolder(scope, object); }
  catch (err) { return { ok: false, ...(err.refused ? { refused: true } : {}), problem: err.message }; }
  const own = (scope.objects ?? []).find(o => o?.name === object) ?? {};
  date ??= own.date ?? null;
  key ??= own.key ?? null;
  const db = given ?? await open();
  const work = mkdtempSync(join(tmpdir(), "fabrik-parquet-"));
  try {
    await db.run(`CREATE OR REPLACE TEMP TABLE incoming AS SELECT * FROM read_json(${literals(files)}, format = 'newline_delimited', union_by_name = true, filename = 'fabrik_page')`);
    const incoming = (await db.all("SELECT column_name, column_type FROM (DESCRIBE incoming)")).filter(c => c.column_name !== "fabrik_page"), columns = incoming.map(c => c.column_name);
    await keepAsWritten(db, files, incoming);
    if (date && !columns.includes(date)) return { ok: false, problem: `The rows have no field ${date}, the object's date. Name it with --date.` };
    if (key && !columns.includes(key)) return { ok: false, problem: `The rows have no field ${key}, the object's key. Name it with --key.` };
    const d = date ? ident(date) : null, said = d && `trim(${d}::VARCHAR, '"')`;
    const day = d ? `coalesce(strftime(coalesce(CASE WHEN isfinite(TRY_CAST(${said} AS TIMESTAMP)) THEN TRY_CAST(${said} AS TIMESTAMP) END,
      CASE WHEN isfinite(TRY_CAST(${d}::VARCHAR AS DOUBLE)) AND TRY_CAST(${d}::VARCHAR AS DOUBLE) > 1e11 THEN to_timestamp(TRY_CAST(${d}::VARCHAR AS DOUBLE) / 1000)::TIMESTAMP
           WHEN isfinite(TRY_CAST(${d}::VARCHAR AS DOUBLE)) AND TRY_CAST(${d}::VARCHAR AS DOUBLE) > 0 THEN to_timestamp(TRY_CAST(${d}::VARCHAR AS DOUBLE))::TIMESTAMP END), '%Y-%m-%d'),
      CASE WHEN regexp_matches(${said}, '${STARTS_AS_DATE}') THEN left(${said}, 10) WHEN regexp_matches(${said}, '${MONTH}') THEN ${said} || '-01' END, $1)` : "$1";
    await db.run(`CREATE OR REPLACE TEMP TABLE numbered AS SELECT * EXCLUDE (fabrik_page), ${day} AS fabrik_day,
      list_position(${literals(files)}, fabrik_page) AS fabrik_page_no, row_number() OVER () AS fabrik_row FROM incoming`, [today]);
    const newestLast = ["fabrik_page_no", d, "fabrik_row"].filter(Boolean);
    const keyed = key && `nullif(${ident(key)}::VARCHAR, '')`;
    const replaced = key ? `${keyed} IS NOT NULL AND row_number() OVER (PARTITION BY ${sameKey(keyed)} ORDER BY ${newestLast.map(c => `${c} DESC NULLS LAST`).join(", ")}) > 1` : "false";
    await db.run(`CREATE OR REPLACE TEMP TABLE dated AS SELECT *, ${replaced} AS fabrik_replaced FROM numbered`);
    const parts = (await db.all("SELECT fabrik_day AS day, fabrik_replaced AS replaced, count(*) AS rows FROM dated GROUP BY 1, 2 ORDER BY 2 DESC, 1")).filter(r => DAY.test(r.day));
    const order = [d, key ? ident(key) : null, "fabrik_row"].filter(Boolean);
    const paths = [];
    let rows = 0;
    for (const { day, replaced, rows: n } of parts) {
      const taken = (await storage.list(scope.bucket, `${folder}${day}/`)).map(p => Number(/\/(\d+)\.parquet$/.exec(p)?.[1] ?? 0));
      const path = `${folder}${day}/${Math.max(0, ...taken) + 1}.parquet`;
      const out = join(work, `${day}.parquet`);
      const inPart = `FROM dated WHERE fabrik_day = ${literal(day)} AND fabrik_replaced = ${replaced}`;
      await db.run(`COPY (SELECT * EXCLUDE (fabrik_day, fabrik_page_no, fabrik_row, fabrik_replaced) ${inPart}
        ORDER BY ${order.join(", ")}) TO ${literal(out)} (FORMAT parquet, ROW_GROUP_SIZE ${await rowsInBlock(db, `SELECT * ${inPart}`, order.join(", "))})`);
      paths.unshift(await storage.upload(scope.bucket, path, readFileSync(out), "application/vnd.apache.parquet"));
      rows += n;
    }
    const [span] = d ? await db.all(`SELECT max(${d})::VARCHAR AS newest, min(${d})::VARCHAR AS oldest FROM incoming`) : [{}];
    return { ok: true, source, object, rows, files: files.map(f => basename(f)), paths, newest: span.newest ?? null, oldest: span.oldest ?? null };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (!given) db.close();
  }
}
