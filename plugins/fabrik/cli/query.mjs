// fabrik query and fabrik to-parquet: a source's copies on this computer, with DuckDB, as the person signed in.
//
//   node fabrik.mjs query <query as JSON, or @file> [--project <ref> --email <email>]
//   node fabrik.mjs to-parquet --source <source> --object <object> <file.jsonl> ... [--date <field>] [--key <field>] [--project <ref> --email <email>]
//
// Each first asks fabrik_query_scope whether the person may read the source's scope, and opens no file when it refuses.
// A query's answer names the system and the date of the last copy. to-parquet writes the agent's JSON-lines files as
// Parquet in the source's folder, one file for each day of the rows' dates, as
// <bucket>/sources/<source>/<object>/<yyyy-mm-dd>/<n>.parquet, sorted by date, then key, in blocks of 10,240 rows.
//
// The profile, match and drift jobs in work.mjs read the copies with the same openCopies.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ident, literal, literals, openDatabase, ROW_GROUP_SIZE } from "./lib/duckdb.mjs";

export const QUERY_USAGE = `Usage: node fabrik.mjs query <query as JSON, or @file> [--project <ref> --email <email>]

query answers a question from one object of a source's copies, with DuckDB on this computer. The query is
{ "source", "object", "columns"?, "filters"?: [{ "column", "op", "value" }], "group"?, "totals"?: [{ "fn", "column"? }],
"order"?: [{ "column", "desc"? }], "limit"?, "versions"? }.

versions is latest, each key's newest row, when left out, or all, every row a copy took. op is one of = != < <= > >= in contains between; in takes a list and
between a list of two. fn is one of count sum min max avg. limit is at most 1000, and 1000 when left out.`;

export const TO_PARQUET_USAGE = `Usage: node fabrik.mjs to-parquet --source <source> --object <object> <file.jsonl> ... [--date <field>] [--key <field>] [--project <ref> --email <email>]

to-parquet writes JSON-lines files as Parquet in the source's folder in Storage. It writes one file for each day of
the rows' dates, sorted by date, then key. --date and --key name the fields, and are the object's own when left out.`;

export const MOST_ROWS = 1000;
const OPS = ["=", "!=", "<", "<=", ">", ">=", "in", "contains", "between"];
const TOTALS = ["count", "sum", "min", "max", "avg"];
/** An object's name: no folder may be climbed out of through it. */
const OBJECT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The source's scope as fabrik_query_scope gives it, or a throw with its refusal. */
export async function sourceScope(call, source) {
  const scope = await call("fabrik_query_scope", { p_source: source });
  if (!scope || scope.refused) throw Object.assign(new Error(scope?.problem ?? `fabrik gave nothing for the source ${source}.`), { refused: true });
  return scope;
}

/** The folder of one object's copies inside the scope's bucket, ending in a slash. */
export function objectFolder(scope, object) {
  if (!OBJECT_NAME.test(String(object ?? ""))) throw new Error(`${object} is not an object's name.`);
  return `${String(scope.folder ?? `sources/${scope.source}/`).replace(/\/*$/, "/")}${object}/`;
}

/** A copy's place, latest day first: the later day folder, then the higher file number in it, as take_rows numbers them. */
export function newestFirst(a, b) {
  const day = p => /\/(\d{4}-\d{2}-\d{2})\/[^/]+$/.exec(p)?.[1] ?? "", no = p => Number(/\/(\d+)\.parquet$/.exec(p)?.[1] ?? 0);
  return day(b).localeCompare(day(a)) || no(b) - no(a) || b.localeCompare(a);
}

/**
 * Copies, as { path, taken }, latest copy first: the file written last, then as newestFirst. A day folder is the day of a
 * row's date field, not of its copy, so a row whose date moved has its newest version in an older folder.
 */
export function takenFirst(a, b) {
  const ta = a.taken ? Date.parse(a.taken) : NaN, tb = b.taken ? Date.parse(b.taken) : NaN;
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
  return newestFirst(a.path, b.path);
}

/**
 * The view src over one object's copies, in db: { files, paths } with the Storage paths read. An object with no copy
 * yet gives files 0 and no view. With key, each key gives only its row from the newest file, so a row taken again
 * replaces the one before; a row with no key is kept.
 */
export async function openCopies(db, storage, scope, object, view = "src", { key = null } = {}) {
  const listed = (storage.listed ? await storage.listed(scope.bucket, objectFolder(scope, object))
    : (await storage.list(scope.bucket, objectFolder(scope, object))).map(path => ({ path, taken: null }))).filter(f => f.path.endsWith(".parquet"));
  const paths = listed.map(f => f.path);
  if (!paths.length) return { files: 0, paths };
  const readable = await db.readable(storage, scope.bucket, paths);
  const all = `read_parquet(${literals(readable)}, union_by_name = true, filename = 'fabrik_file')`;
  const fields = key ? (await db.all(`SELECT column_name FROM (DESCRIBE SELECT * FROM ${all})`)).map(f => f.column_name) : [];
  if (!key || !fields.includes(key)) {
    await db.run(`CREATE OR REPLACE TEMP VIEW ${ident(view)} AS SELECT * EXCLUDE (fabrik_file) FROM ${all}`);
    return { files: paths.length, paths };
  }
  const local = new Map(paths.map((p, i) => [p, readable[i]]));
  const ranks = [...listed].sort(takenFirst).map((f, i) => `(${literal(local.get(f.path))}, ${i})`).join(", ");
  const k = ident(key);
  await db.run(`CREATE OR REPLACE TEMP VIEW ${ident(view)} AS SELECT * EXCLUDE (fabrik_file, fabrik_rank) FROM (
    SELECT r.*, k.fabrik_rank FROM ${all} r JOIN (VALUES ${ranks}) k(fabrik_path, fabrik_rank) ON r.fabrik_file = k.fabrik_path)
    QUALIFY ${k} IS NULL OR row_number() OVER (PARTITION BY ${k} ORDER BY fabrik_rank) = 1`);
  return { files: paths.length, paths };
}

/** The last copy's date: the object's own, or the source's. */
const lastCopy = (scope, object) => (scope.objects ?? []).find(o => o?.name === object)?.last_copy ?? scope.last_copy ?? null;

/** A query checked against its shape: the query, or a throw naming what is wrong. */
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

/** A total's name in the answer, such as count or sum_amount. */
const totalName = t => t.column ? `${t.fn}_${t.column}` : t.fn;

/**
 * The SQL and parameters for a checked query over the view src, whose fields and their types are given. Every name is
 * quoted, every value is a parameter, and a name src doesn't hold is refused.
 */
export function querySql(q, fields) {
  const types = new Map(fields.map(f => [f.column_name, f.column_type]));
  const known = name => { if (!types.has(name)) throw new Error(`${name} is not a field of ${q.object}. Its fields: ${[...types.keys()].join(", ")}.`); return ident(name); };
  const params = [];
  const param = value => { params.push(value); return `$${params.length}`; };
  // A value compared with a field of a plain type is read as that type, so a date given as text compares as a date.
  const as = (column, value) => /^[A-Z][A-Z0-9_ ]*(\(\d+(, ?\d+)?\))?$/.test(types.get(column)) ? `TRY_CAST(${param(value)} AS ${types.get(column)})` : param(value);
  const where = q.filters.map(f => {
    const c = known(f.column);
    const plainColumn = /^[A-Z][A-Z0-9_ ]*(\(\d+(, ?\d+)?\))?$/.test(types.get(f.column)) ? c : `${c}::VARCHAR`;
    const one = v => plainColumn === c ? as(f.column, v) : param(String(v));
    switch (f.op) {
      case "in": return `${plainColumn} IN (${f.value.map(one).join(", ")})`;
      case "between": return `${plainColumn} BETWEEN ${one(f.value[0])} AND ${one(f.value[1])}`;
      case "contains": return `contains(lower(${c}::VARCHAR), lower(${param(String(f.value))}))`;
      case "!=": return `${plainColumn} <> ${one(f.value)}`;
      default: return `${plainColumn} ${f.op} ${one(f.value)}`;
    }
  });
  const totals = q.totals.map(t => `${t.fn}(${t.column ? known(t.column) : "*"}) AS ${ident(totalName(t))}`);
  const grouped = q.group.length > 0 || totals.length > 0;
  const shown = grouped ? [...q.group.map(known), ...totals] : (q.columns.length ? q.columns.map(known) : ["*"]);
  if (grouped && q.columns.some(c => !q.group.includes(c))) throw new Error("With group or totals, the answer's columns are the group's fields and the totals.");
  const names = new Set([...(grouped ? q.group : q.columns.length ? q.columns : types.keys()), ...q.totals.map(totalName)]);
  const order = q.order.map(o => {
    if (!names.has(o.column)) throw new Error(`${o.column} is not in the answer, so it can't order it.`);
    return `${ident(o.column)}${o.desc ? " DESC" : ""}`;
  });
  const sql = [`SELECT ${shown.join(", ")} FROM src`,
    where.length ? `WHERE ${where.join(" AND ")}` : "",
    q.group.length ? `GROUP BY ${q.group.map(ident).join(", ")}` : "",
    order.length ? `ORDER BY ${order.join(", ")}` : "",
    // One row more than asked for says the answer was cut short.
    `LIMIT ${q.limit + 1}`].filter(Boolean).join(" ");
  return { sql, params };
}

/**
 * Answers one query from a source's copies. call runs a fabrik function as the person, storage reads their Storage, and
 * db, when given, is an open database the run leaves open. Returns { ok, system, source, object, last_copy, rows, ... }
 * or { ok: false, refused?, problem }. A source the person may not read is refused before any file is opened.
 */
export async function runQuery(query, { call, storage, db: given, open = openDatabase } = {}) {
  let q;
  try { q = checkQuery(query); } catch (err) { return { ok: false, problem: err.message }; }
  let scope;
  try { scope = await sourceScope(call, q.source); } catch (err) { return { ok: false, ...(err.refused ? { refused: true } : {}), problem: err.message }; }
  const db = given ?? await open();
  try {
    const own = (scope.objects ?? []).find(o => o?.name === q.object) ?? {};
    const copies = await openCopies(db, storage, scope, q.object, "src", { key: q.versions === "all" ? null : scope.via === "feed" ? "key" : own.key ?? null });
    const said = { system: scope.system ?? q.source, source: q.source, object: q.object, last_copy: lastCopy(scope, q.object) };
    if (!copies.files) return { ok: true, ...said, rows: [], row_count: 0, note: `${said.system} has no copy of ${q.object} yet.` };
    const fields = await db.all("SELECT column_name, column_type FROM (DESCRIBE src)");
    let built;
    try { built = querySql(q, fields); } catch (err) { return { ok: false, problem: err.message }; }
    const rows = await db.all(built.sql, built.params);
    const cut = rows.length > q.limit;
    return { ok: true, ...said, files: copies.files, row_count: Math.min(rows.length, q.limit), rows: rows.slice(0, q.limit),
      ...(cut ? { truncated: `first ${q.limit} rows` } : {}),
      note: `From ${said.system}, ${q.object}, ${said.last_copy ? `as last copied on ${String(said.last_copy).slice(0, 10)}` : "with no date of its last copy"}.` };
  } finally {
    if (!given) db.close();
  }
}

/**
 * Writes JSON-lines files as Parquet into the source's folder, one file for each day of the rows' dates; a row with no
 * date the database reads goes under today. Each new file takes the next free number in its day's folder, so nothing is
 * replaced. Returns { ok, rows, paths, newest, oldest } or { ok: false, refused?, problem }.
 */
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
    await db.run(`CREATE OR REPLACE TEMP TABLE incoming AS SELECT * FROM read_json(${literals(files)}, format = 'newline_delimited', union_by_name = true)`);
    const columns = (await db.all("SELECT column_name FROM (DESCRIBE incoming)")).map(c => c.column_name);
    if (date && !columns.includes(date)) return { ok: false, problem: `The rows have no field ${date}, the object's date. Name it with --date.` };
    if (key && !columns.includes(key)) return { ok: false, problem: `The rows have no field ${key}, the object's key. Name it with --key.` };
    // The day of each row's date: a date or time, text the database reads as one, or seconds or milliseconds since 1970.
    const d = date ? ident(date) : null;
    const day = d ? `coalesce(strftime(coalesce(TRY_CAST(trim(${d}::VARCHAR, '"') AS TIMESTAMP),
      CASE WHEN TRY_CAST(${d}::VARCHAR AS DOUBLE) > 1e11 THEN to_timestamp(TRY_CAST(${d}::VARCHAR AS DOUBLE) / 1000)::TIMESTAMP
           WHEN TRY_CAST(${d}::VARCHAR AS DOUBLE) > 0 THEN to_timestamp(TRY_CAST(${d}::VARCHAR AS DOUBLE))::TIMESTAMP END), '%Y-%m-%d'), $1)` : "$1";
    await db.run(`CREATE OR REPLACE TEMP TABLE dated AS SELECT *, ${day} AS fabrik_day FROM incoming`, [today]);
    const days = (await db.all("SELECT fabrik_day AS day, count(*) AS rows FROM dated GROUP BY 1 ORDER BY 1 DESC")).filter(r => DAY.test(r.day));
    const order = [d, key ? ident(key) : null].filter(Boolean);
    const paths = [];
    let rows = 0;
    for (const { day, rows: n } of days) {
      const taken = (await storage.list(scope.bucket, `${folder}${day}/`)).map(p => Number(/\/(\d+)\.parquet$/.exec(p)?.[1] ?? 0));
      const path = `${folder}${day}/${Math.max(0, ...taken) + 1}.parquet`;
      const out = join(work, `${day}.parquet`);
      await db.run(`COPY (SELECT * EXCLUDE (fabrik_day) FROM dated WHERE fabrik_day = ${literal(day)}${order.length ? ` ORDER BY ${order.join(", ")}` : ""}) TO ${literal(out)} (FORMAT parquet, ROW_GROUP_SIZE ${ROW_GROUP_SIZE})`);
      paths.push(await storage.upload(scope.bucket, path, readFileSync(out), "application/vnd.apache.parquet"));
      rows += n;
    }
    const [span] = d ? await db.all(`SELECT max(${d})::VARCHAR AS newest, min(${d})::VARCHAR AS oldest FROM incoming`) : [{}];
    return { ok: true, source, object, rows, files: files.map(f => basename(f)), paths, newest: span.newest ?? null, oldest: span.oldest ?? null };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (!given) db.close();
  }
}
