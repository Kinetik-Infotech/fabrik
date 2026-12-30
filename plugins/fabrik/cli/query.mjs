import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { numberText, readCopies } from "./lib/copy-types.mjs";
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
const isUuidText = value => typeof value === "string" && new RegExp(UUID).test(value);
const NUMBER = "^\\s*[+-]?(\\d+(\\.\\d*)?|\\.\\d+)([eE][+-]?\\d+)?\\s*$";
const LONGEST_BIGINT = 18;
const numberOf = text => `CASE WHEN regexp_matches(${text}, '${NUMBER}') THEN TRY_CAST(trim(${text}) AS DOUBLE) END`;
const isTimed = type => /^(DATE|TIMESTAMP[A-Z_ ]*)$/.test(type);
const isNumeric = type => /^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|U?INTEGER|FLOAT|DOUBLE|DECIMAL.*)$/.test(type);
const numbersIn = (c, type) => isNumeric(type) ? c : type === "BOOLEAN" ? `${c}::INTEGER` : type === "VARCHAR" ? numberOf(c) : "NULL::DOUBLE";
const textIn = (c, type) => isTimed(type) ? `strftime(${c}::TIMESTAMPTZ, '%Y-%m-%dT%H:%M:%S.%gZ')` : isNumeric(type) ? numberText(c) : `${c}::VARCHAR`;
const NESTED_AS_HOSTED = [
  ['([:\\[,]-?\\d+)\\.0([,}\\]])', '\\1\\2'],
  ['"(\\d{4}-\\d{2}-\\d{2}) (\\d{2}:\\d{2}:\\d{2})\\.?(\\d*)\\+00"', '"\\1T\\2.\\3000Z"'],
  ['("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3})\\d*Z"', '\\1Z"'],
];
const nestedText = c => NESTED_AS_HOSTED.reduce((text, [from, to]) => `regexp_replace(${text}, '${from}', '${to}', 'g')`, `to_json(${c})::VARCHAR`);
const instantOf = text => `CASE WHEN regexp_matches(${text}, '${TIME}') THEN TRY_CAST(upper(${text}) AS TIMESTAMPTZ) END`;
const sameKey = c => `CASE WHEN regexp_matches(${c}, '${UUID}') THEN lower(${c}) ELSE coalesce((${instantOf(c)})::VARCHAR, ${c}) END`;

const MONTH = "^\\d{4}-(0[1-9]|1[0-2])$";
const STARTS_AS_DATE = "^\\d{4}-(0[1-9]|1[0-2])-\\d{2}";
const momentIn = text => `CASE WHEN regexp_matches(${text}, '${MONTH}') THEN TRY_CAST(${text} || '-01' AS TIMESTAMPTZ) ELSE ${instantOf(text)} END`;
const isMonth = value => typeof value === "string" && new RegExp(MONTH).test(value);
function isMoment(value) {
  if (isMonth(value)) return true;
  if (typeof value !== "string" || !new RegExp(TIME).test(value)) return false;
  const day = value.slice(0, 10), midnight = new Date(`${day}T00:00:00Z`);
  const time = value.length === 10 ? "00:00" : value.slice(11, 16), seconds = value[16] === ":" ? value.slice(17, 19) : "00";
  return !Number.isNaN(midnight.getTime()) && midnight.toISOString().slice(0, 10) === day && !Number.isNaN(Date.parse(`${day}T${time}:${seconds}Z`));
}

export async function openCopies(db, storage, scope, object, view = "src", { key = null, jsonAsText = false } = {}) {
  const listed = (storage.listed ? await storage.listed(scope.bucket, objectFolder(scope, object))
    : (await storage.list(scope.bucket, objectFolder(scope, object))).map(path => ({ path, taken: null }))).filter(f => f.path.endsWith(".parquet"));
  const paths = listed.map(f => f.path);
  if (!paths.length) return { files: 0, paths };
  const readable = await db.readable(storage, scope.bucket, paths);
  const { from: all, names } = await readCopies(db, readable, { jsonAsText });
  if (!key || !names.includes(key)) {
    await db.run(`CREATE OR REPLACE TEMP VIEW ${ident(view)} AS SELECT * EXCLUDE (fabrik_file, file_row_number) FROM ${all}`);
    return { files: paths.length, paths };
  }
  const local = new Map(paths.map((p, i) => [p, readable[i]]));
  const ranks = [...listed].sort(takenFirst).map((f, i) => `(${literal(local.get(f.path))}, ${i})`).join(", ");
  const [{ column_type: keyType }] = await db.all(`SELECT column_type FROM (DESCRIBE SELECT ${ident(key)} FROM ${all})`);
  const k = keyType === "VARCHAR" ? sameKey(`nullif(${ident(key)}, '')`) : ident(key);
  await db.run(`CREATE OR REPLACE TEMP VIEW ${ident(view)} AS SELECT * EXCLUDE (fabrik_file, file_row_number, fabrik_rank) FROM (
    SELECT r.*, k.fabrik_rank FROM ${all} r JOIN (VALUES ${ranks}) k(fabrik_path, fabrik_rank) ON r.fabrik_file = k.fabrik_path)
    QUALIFY ${k} IS NULL OR row_number() OVER (PARTITION BY ${k} ORDER BY fabrik_rank, file_row_number DESC) = 1`);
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
    return list;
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
  return { source: q.source, object: q.object, columns, filters, group, totals, order, limit, versions };
}

const totalName = t => t.column ? `${t.fn}_${t.column}` : t.fn;

export function querySql(q, fields) {
  const types = new Map(fields.map(f => [f.column_name, f.column_type]));
  const known = name => { if (!types.has(name)) throw new Error(`${name} is not a field of ${q.object}. Its fields: ${[...types.keys()].join(", ")}.`); return ident(name); };
  const params = [];
  const param = value => { params.push(value); return `$${params.length}`; };
  const nested = name => !scalar(types.get(name));
  const scalar = type => /^[A-Z][A-Z0-9_ ]*(\(\d+(, ?\d+)?\))?$/.test(type);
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
    if (!scalar(type)) return typeof value === "number" ? "false" : `${nestedText(c)} ${op} ${param(String(value))}`;
    if (type === "VARCHAR") {
      if (typeof value === "number") return `${numberOf(c)} ${op} ${param(value)}::DOUBLE`;
      if (isUuidText(value)) return `lower(${c}) ${op} ${param(value.toLowerCase())}`;
      return `${c} ${op} ${param(String(value))}`;
    }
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
      case "contains": return `contains(lower(${scalar(type) ? textIn(c, type) : nestedText(c)}), lower(${param(String(f.value))}))`;
      case "!=": return `(${c} IS NOT NULL AND NOT coalesce(${is("=", f.value)}, false))`;
      default: return is(f.op, f.value);
    }
  });
  const parsed = new Set();
  const inJson = (name, as = name) => {
    if (!nested(name) || !/\b(JSON|MAP)\b/.test(types.get(name))) return ident(name);
    parsed.add(as);
    return nestedText(ident(name));
  };
  const shownAs = name => { const c = known(name), json = inJson(name); return json === c ? c : `${json} AS ${c}`; };
  const total = t => {
    if (!t.column) return "count(*)";
    const c = known(t.column), numbers = numbersIn(c, types.get(t.column));
    return t.fn === "sum" ? `coalesce(sum(${numbers}), 0)` : t.fn === "avg" ? `avg(${numbers})` : nested(t.column) && t.fn !== "count" ? `arg_${t.fn}(${inJson(t.column, totalName(t))}, ${nestedText(c)})` : `${t.fn}(${c})`;
  };
  const totals = q.totals.map(t => `${total(t)} AS ${ident(totalName(t))}`);
  const grouped = q.group.length > 0 || totals.length > 0;
  const shown = grouped ? [...q.group.map(shownAs), ...totals] : (q.columns.length ? q.columns : [...types.keys()]).map(shownAs);
  if (grouped && q.columns.some(c => !q.group.includes(c))) throw new Error("With group or totals, the answer's columns are the group's fields and the totals.");
  const names = new Set([...(grouped ? q.group : q.columns.length ? q.columns : types.keys()), ...q.totals.map(totalName)]);
  const order = q.order.map(o => {
    if (!names.has(o.column)) throw new Error(`${o.column} is not in the answer, so it can't order it.`);
    return `${types.has(o.column) && nested(o.column) ? nestedText(`src.${ident(o.column)}`) : ident(o.column)}${o.desc ? " DESC" : ""}`;
  });
  const sql = [`SELECT ${shown.join(", ")} FROM src`,
    where.length ? `WHERE ${where.join(" AND ")}` : "",
    q.group.length ? `GROUP BY ${q.group.map(name => `src.${ident(name)}`).join(", ")}` : "",
    order.length ? `ORDER BY ${order.join(", ")}` : "",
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
    const copies = await openCopies(db, storage, scope, q.object, "src", { jsonAsText: true, key: q.versions === "all" ? null : scope.via === "feed" ? "key" : own.key ?? null });
    const said = { system: scope.system ?? q.source, source: q.source, object: q.object, last_copy: lastCopy(scope, q.object) };
    if (!copies.files) return { ok: true, ...said, rows: [], row_count: 0, note: `${said.system} has no copy of ${q.object} yet.` };
    const fields = await db.all("SELECT column_name, column_type FROM (DESCRIBE src)");
    let built;
    try { built = querySql(q, fields); } catch (err) { return { ok: false, problem: err.message }; }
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
    const columns = (await db.all("SELECT column_name FROM (DESCRIBE incoming)")).map(c => c.column_name).filter(name => name !== "fabrik_page");
    if (date && !columns.includes(date)) return { ok: false, problem: `The rows have no field ${date}, the object's date. Name it with --date.` };
    if (key && !columns.includes(key)) return { ok: false, problem: `The rows have no field ${key}, the object's key. Name it with --key.` };
    const d = date ? ident(date) : null, said = d && `trim(${d}::VARCHAR, '"')`;
    const day = d ? `coalesce(strftime(coalesce(TRY_CAST(${said} AS TIMESTAMP),
      CASE WHEN TRY_CAST(${d}::VARCHAR AS DOUBLE) > 1e11 THEN to_timestamp(TRY_CAST(${d}::VARCHAR AS DOUBLE) / 1000)::TIMESTAMP
           WHEN TRY_CAST(${d}::VARCHAR AS DOUBLE) > 0 THEN to_timestamp(TRY_CAST(${d}::VARCHAR AS DOUBLE))::TIMESTAMP END), '%Y-%m-%d'),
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
      await db.run(`COPY (SELECT * EXCLUDE (fabrik_day, fabrik_page_no, fabrik_row, fabrik_replaced) FROM dated WHERE fabrik_day = ${literal(day)} AND fabrik_replaced = ${replaced}
        ORDER BY ${order.join(", ")}) TO ${literal(out)} (FORMAT parquet, ROW_GROUP_SIZE ${ROW_GROUP_SIZE})`);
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
