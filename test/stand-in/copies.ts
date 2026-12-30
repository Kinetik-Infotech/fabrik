import { dirname, join } from "node:path";
import { answerQuery, checkQuery, type Copy, LIMITS, TooLarge } from "../../setup/functions/source-query/query.ts";
import { eventRows } from "../../setup/functions/_shared/ical/feed.ts";
import { intake } from "../../setup/functions/_shared/intake.ts";
import { toParquet as hostedParquet } from "../../setup/functions/_shared/parquet.ts";
import { runQuery, toParquet } from "../../plugins/fabrik/cli/query.mjs";
import { openDatabase } from "../../plugins/fabrik/cli/lib/duckdb.mjs";

type Row = Record<string, unknown>;
type Case = { name: string; date: string; key: string; writes: ["computer" | "hosted", unknown[]][]; query: Row; want: Row[] };

type Asked = [string, unknown, string];
type Held = { name: string; writes: Case["writes"]; asked: Asked[]; column?: string };

let failed = 0;
const check = (name: string, good: boolean, seen: unknown) => {
  console.log(`${good ? "ok -" : "FAIL"} ${name}`);
  if (!good) { failed++; console.log(said(seen)); }
};
const said = (v: unknown) => JSON.stringify(v, (_k, x) => typeof x === "bigint" ? `${x}n` : x);
const same = (a: unknown, b: unknown) => said(a) === said(b);

const rowsOf = (v: number) => Array.from({ length: 3000 }, (_, i) => ({ id: `k${String((i * 7919) % 3000).padStart(5, "0")}`, v, d: "2026-05-01" }));
const cases: Case[] = [
  ...JSON.parse(Deno.readTextFileSync(new URL("copies.json", import.meta.url))),
  { name: "one call whose 3,000 rows all change between pages, on one day", date: "d", key: "id", writes: [["computer", [rowsOf(1), rowsOf(2)]]],
    query: { totals: [{ fn: "count" }, { fn: "sum", column: "v" }] }, want: [{ count: 3000, sum_v: 6000 }] },
  { name: "an object and a list in one file and text in another are shown as text", date: "d", key: "id",
    writes: [["computer", [[{ id: "a", v: { b: 1, c: "x" }, w: [1, 2], d: "2026-05-01" }]]], ["hosted", [{ id: "b", v: "words", w: "none", d: "2026-05-02" }]]],
    query: { columns: ["id", "v", "w"], order: [{ column: "id" }] }, want: [{ id: "a", v: '{"b":1,"c":"x"}', w: "[1,2]" }, { id: "b", v: "words", w: "none" }] },
  { name: "a key held as JSON in one file and text in another is one key", date: "d", key: "id",
    writes: [["computer", [[{ id: 7, v: 1, d: "2026-05-01" }, { id: "A-9", v: 2, d: "2026-05-01" }]]], ["computer", [[{ id: "7", v: 10, d: "2026-05-02" }, { id: "B-1", v: 20, d: "2026-05-02" }]]]],
    query: { totals: [{ fn: "count" }, { fn: "sum", column: "v" }] }, want: [{ count: 3, sum_v: 32 }] },
  ...[["=", 1], ["between", [10, true]], [">", "2026-05-01T10:00:00Z"]].map(([op, value]) => ({ name: `an object is in no range of numbers or times, ${op}`, date: "d", key: "id",
    writes: [["computer", [[{ id: "a", v: { n: 1 }, d: "2026-05-01" }]]]] as Case["writes"], query: { columns: ["id"], filters: [{ column: "v", op, value }] }, want: [] })),
  { name: "a list is asked for as its JSON", date: "d", key: "id", writes: [["computer", [[{ id: "a", v: [1, 2], d: "2026-05-01" }, { id: "b", v: [3], d: "2026-05-01" }]]]],
    query: { columns: ["id"], filters: [{ column: "v", op: "=", value: "[1,2]" }] }, want: [{ id: "a" }] },
  { name: "lists are ordered as their JSON", date: "d", key: "id", writes: [["computer", [[{ id: "a", v: [9], d: "2026-05-01" }, { id: "b", v: [10], d: "2026-05-01" }]]]],
    query: { columns: ["id", "v"], order: [{ column: "v" }] }, want: [{ id: "b", v: [10] }, { id: "a", v: [9] }] },
  { name: "an object contains its time as shown", date: "d", key: "id", writes: [["computer", [[{ id: "a", v: { at: "2026-05-01T10:00:00Z" }, d: "2026-05-01" }]]]],
    query: { columns: ["id"], filters: [{ column: "v", op: "contains", value: "2026-05-01T10:00:00.000Z" }] }, want: [{ id: "a" }] },
  { name: "a list of words and numbers keeps each as it is", date: "d", key: "id", writes: [["computer", [[{ id: "a", v: [1, "x", null], d: "2026-05-01" }]]]],
    query: { columns: ["v"] }, want: [{ v: [1, "x", null] }] },
  { name: "objects whose fields all differ are shown as objects", date: "d", key: "id", writes: [["computer", [Array.from({ length: 30 }, (_, i) => ({ id: `k${i}`, v: { [`f${i}`]: i }, d: "2026-05-01" }))]]],
    query: { columns: ["v"], filters: [{ column: "id", op: "=", value: "k3" }] }, want: [{ v: { f3: 3 } }] },
  { name: "an object beside true and words is text with no quotes round the words", date: "d", key: "id",
    writes: [["hosted", [{ id: "a", v: true, d: "2026-05-01" }]], ["computer", [[{ id: "b", v: { n: 1 }, d: "2026-05-01" }]]], ["computer", [[{ id: "c", v: { n: 2 }, d: "2026-05-01" }, { id: "e", v: "soon", d: "2026-05-01" }]]]],
    query: { columns: ["id", "v"], order: [{ column: "id" }] }, want: [{ id: "a", v: "true" }, { id: "b", v: '{"n":1}' }, { id: "c", v: '{"n":2}' }, { id: "e", v: "soon" }] },
  { name: "an object in one file and a list in another are shown as text", date: "d", key: "id", writes: [["computer", [[{ id: "a", v: { n: 1 }, d: "2026-05-01" }]]], ["computer", [[{ id: "b", v: ["x"], d: "2026-05-01" }]]]],
    query: { columns: ["id", "v"], order: [{ column: "id" }] }, want: [{ id: "a", v: '{"n":1}' }, { id: "b", v: '["x"]' }] },
  { name: "an object stays one beside a file that leaves it empty", date: "d", key: "id", writes: [["computer", [[{ id: "a", v: { n: 1 }, d: "2026-05-01" }]]], ["hosted", [{ id: "b", v: null, d: "2026-05-02" }]]],
    query: { columns: ["id", "v"], order: [{ column: "id" }] }, want: [{ id: "a", v: { n: 1 } }, { id: "b", v: null }] },
  { name: "a 17-digit key as a number, then as text, is one key", date: "d", key: "id", writes: [["hosted", [{ id: 12345678901234568, v: 1, d: "2026-05-01" }]], ["hosted", [{ id: "12345678901234568", v: 2, d: "2026-05-02" }]]],
    query: { totals: [{ fn: "count" }, { fn: "sum", column: "v" }] }, want: [{ count: 1, sum_v: 2 }] },
  { name: "16-digit keys one apart beside a word stay two", date: "d", key: "id",
    writes: [["computer", ['{"id":9007199254740992,"v":1,"d":"2026-05-01"}\n{"id":9007199254740993,"v":2,"d":"2026-05-01"}\n{"id":"w","v":4,"d":"2026-05-01"}\n']]],
    query: { columns: ["id", "v"], order: [{ column: "v" }] }, want: [{ id: "9007199254740992", v: 1 }, { id: "9007199254740993", v: 2 }, { id: "w", v: 4 }] },
  { name: "numbers beside words are written one way", date: "d", key: "id",
    writes: [["computer", ['{"id":"a","v":10.0,"d":"2026-05-01"}\n{"id":"b","v":1e21,"d":"2026-05-01"}\n{"id":"c","v":"w","d":"2026-05-01"}\n']], ["hosted", [{ id: "e", v: 0.0000001, d: "2026-05-02" }, { id: "f", v: 0.00002, d: "2026-05-02" }, { id: "g", v: -1.5e17, d: "2026-05-02" }]]],
    query: { columns: ["id", "v"], order: [{ column: "id" }] }, want: [{ id: "a", v: "10" }, { id: "b", v: "1e+21" }, { id: "c", v: "w" }, { id: "e", v: "1e-7" }, { id: "f", v: "0.00002" }, { id: "g", v: "-150000000000000000" }] },
  ...(["computer", "hosted"] as const).flatMap((by) => {
    const rows = [{ id: "a", v: 5, t: "soon", d: "2026-05-01" }, { id: "b", v: 0.5, t: "2026-05-01t10:00:00z", d: "2026-05-01" }], writes = [[by, by === "hosted" ? rows : [rows]]] as Case["writes"];
    return [
      { name: `${by}: true is below no number`, date: "d", key: "id", writes, query: { columns: ["id"], filters: [{ column: "v", op: "<", value: true }] }, want: [] },
      { name: `${by}: a time written with a small t and z is a time`, date: "d", key: "id", writes, query: { columns: ["id"], filters: [{ column: "t", op: "=", value: "2026-05-01" }] }, want: [{ id: "b" }] },
    ];
  }),
];

const TODAY = "2026-05-09";
const work = Deno.makeTempDirSync({ prefix: "copies-" });

async function answers(c: Omit<Case, "name" | "query" | "want">, at: string, queries: Row[]) {
  const root = join(work, at), listed: { path: string; taken: string }[] = [];
  let time = Date.parse("2026-06-01T00:00:00Z");
  const inFolder = (prefix: string) => listed.filter((f) => f.path.startsWith(prefix));
  const storage = {
    local: (_bucket: string, path: string) => join(root, path),
    list: async (_bucket: string, prefix: string) => inFolder(prefix).map((f) => f.path),
    listed: async (_bucket: string, prefix: string) => inFolder(prefix),
    upload: async (_bucket: string, path: string, bytes: Uint8Array) => {
      Deno.mkdirSync(dirname(join(root, path)), { recursive: true });
      Deno.writeFileSync(join(root, path), bytes);
      listed.push({ path, taken: new Date(time += 1000).toISOString() });
      return path;
    },
  };
  const call = async () => ({ bucket: "systems", folder: "sources/shop/", source: "shop", system: "Made-up Shop", objects: [{ name: "orders", key: c.key, date: c.date }] });
  const db = await openDatabase();
  try {
    for (const [i, [by, rows]] of c.writes.entries()) {
      if (by === "hosted") {
        await intake((async () => [{ s: null }]) as never, "systems", "shop", "orders", rows as Row[], {
          history: true, text: null, key: c.key, date: c.date, system: "Made-up Shop", today: TODAY,
          path: (day: string) => `sources/shop/orders/${day}/${inFolder(`sources/shop/orders/${day}/`).length + 1}.parquet`,
          upload: async (scope: string, path: string, bytes: Uint8Array) => { await storage.upload(scope, path, new Uint8Array(bytes)); },
        } as never);
        continue;
      }
      const files = rows.map((page, j) => {
        const file = join(work, `${at}-${i}-${j}.jsonl`);
        Deno.writeTextFileSync(file, typeof page === "string" ? page : (page as Row[]).map((row) => JSON.stringify(row)).join("\n") + "\n");
        return file;
      });
      const wrote = await toParquet({ source: "shop", object: "orders", files } as never, { call, storage, db, today: TODAY } as never);
      if (!wrote.ok) throw new Error(JSON.stringify(wrote));
    }
    const got: { computer: any; hosted: any }[] = [];
    for (const asked of queries) {
    const query = { source: "shop", object: "orders", ...asked };
    const computer = await runQuery(query, { call, storage, db } as never).then((r: any) => r.ok ? r.rows : r.problem, (err: Error) => err.message);
    const copies: Copy[] = listed.map(({ path, taken }) => {
      const bytes = Deno.readFileSync(join(root, path));
      return { path, taken, day: path.split("/").at(-2)!, byteLength: bytes.length, slice: async (s: number, e?: number) => bytes.slice(s, e).buffer };
    });
    const hosted = await answerQuery(checkQuery(query), copies, c.date, c.key).then((r) => r.rows, (err: Error) => err.message);
    got.push({ computer, hosted });
    }
    return got;
  } finally { db.close(); }
}

async function sideBySide<T, R>(list: T[], run: (one: T, at: number) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (next < list.length) { const at = next++; out[at] = await run(list[at], at); } }));
  return out;
}

const lettered = (days: unknown[]): Row[] => days.map((d, i) => ({ id: "abcdefgh"[i], d, seen: d }));
const byEither = (name: string, days: unknown[], asked: Asked[], columns = ["d"]): Held[] => (["computer", "hosted"] as const)
  .flatMap((by) => columns.map((column) => ({ name: `${name}, ${by} copy${column === "d" ? "" : ", on a field that is not the object's date"}`, column, asked, writes: [[by, by === "hosted" ? lettered(days) : [lettered(days)]]] as Case["writes"] })));
const wholeDays: Asked[] = [
  ["between", ["2026-05-02", "2026-05-03"], "bc"], ["=", "2026-05-03", "c"], ["!=", "2026-05-03", "abd"], ["<", "2026-05-03", "ab"], ["<=", "2026-05-03", "abc"], [">", "2026-05-02", "cd"],
  [">=", "2026-05-02", "bcd"], ["in", ["2026-05-01", "2026-05-03"], "ac"], [">=", "2026-05-06", ""],
];
const wholeMonths: Asked[] = [
  ["=", "2026-05", "bc"], ["!=", "2026-05", "ad"], ["<", "2026-05", "a"], ["<=", "2026-05", "abc"], [">", "2026-05", "d"], [">=", "2026-05", "bcd"], ["in", ["2026-04", "2026-06"], "ad"],
  ["between", ["2026-05", "2026-05"], "bc"], ["between", ["2026-04", "2026-05"], "abc"], ["between", ["2026-05-02", "2026-06"], "cd"], ["=", "2025-12", ""], ["<=", "9999-12", "abcd"], [">", "1970-01", "abcd"],
];
const both = ["d", "seen"];
const page = (...rows: Row[]) => ["computer", [rows]] as Case["writes"][number];
const clash: Asked[] = [["=", "2026-05-02", "a"], [">=", "2026-05-02", "ad"], ["!=", "2026-05-02", "bcd"], ["=", "soon", "c"], ["in", ["soon", "2026-05-03"], "cd"], ["=", "2026-05", "ad"], ["contains", "soo", "c"]];
const words = page({ id: "c", d: "soon" }), dates = page({ id: "a", d: "2026-05-02" }, { id: "d", d: "2026-05-03" });
const sets: Held[] = [
  ...byEither("whole days over dates", ["2026-05-01", "2026-05-02", "2026-05-03", "2026-05-04"], wholeDays, both),
  ...byEither("whole days over times", ["2026-05-01T23:59:59", "2026-05-02T00:00:00", "2026-05-03T18:30:00", "2026-05-04T00:00:00"], wholeDays, both),
  ...byEither("whole days over times in a zone", ["2026-05-02T00:30:00+01:00", "2026-05-01T22:00:00-05:00", "2026-05-04T00:30:00+01:00", "2026-05-03T23:30:00-05:00"], wholeDays, both),
  ...byEither("whole days over dates and times", ["2026-05-01", "2026-05-02T00:00:00Z", "2026-05-03 18:30:00", "2026-05-03T23:30:00-05:00"], wholeDays, both),
  ...byEither("whole months over dates", ["2026-04-30", "2026-05-01", "2026-05-31", "2026-06-01"], wholeMonths, both),
  ...byEither("whole months over times", ["2026-04-30T23:59:59", "2026-05-01T00:00:00", "2026-05-31T23:59:59.9999", "2026-06-01T00:00:00"], wholeMonths, both),
  ...byEither("whole months over times in a zone", ["2026-05-01T00:30:00+01:00", "2026-04-30T22:00:00-05:00", "2026-06-01T00:30:00+01:00", "2026-05-31T23:30:00-05:00"], wholeMonths, both),
  ...byEither("whole months over dates and months", ["2026-04", "2026-05", "2026-05-31", "2026-06"], wholeMonths, both),
  ...byEither("a value that is only a month is its first moment", ["2026-04", "2026-05", "2026-05-31", "2026-06"],
    [["=", "2026-05-01", "b"], [">=", "2026-05-01", "bcd"], ["<", "2026-05-01", "a"], [">", "2026-05-01", "cd"], ["<=", "2026-05-01T00:00:00Z", "ab"]]),
  ...byEither("a time asked for is that moment, in any zone", ["2026-05-01T23:59:59", "2026-05-02T00:00:00", "2026-05-03T18:30:00", "2026-05-04T00:00:00"],
    [["=", "2026-05-03T19:30:00+01:00", "c"], ["<=", "2026-05-03T18:30:00Z", "abc"], ["<", "2026-05-03T18:30", "ab"], [">", "2026-05-03T13:30:00-05:00", "d"], ["between", ["2026-05-02T12:00:00Z", "2026-05-03"], "c"]]),
  ...byEither("a fraction of a second before midnight is on its own day", ["2026-05-02T23:59:59.9999", "2026-05-02T23:59:59.9999999Z", "2026-05-03T23:59:59.9999Z", "2026-05-04T00:00:00.000001Z"],
    [["=", "2026-05-02", "ab"], ["=", "2026-05-03", "c"], ["=", "2026-05-04", "d"], ["<=", "2026-05-02", "ab"], [">", "2026-05-03", "d"]]),
  ...byEither("text that is no date is in no range of dates", ["", "soon", "2026-05-3", "2026-05 to confirm", "2026-13-01", "2026-05-03"],
    [["<=", "2026-06-01", "f"], [">=", "2026-05-02", "f"], ["<", "2026-05-03", ""], ["!=", "2026-05-03", "abcde"], ["=", "2026-05", "f"], [">=", "2026-05", "f"]]),
  ...byEither("text that starts as a date still compares", ["2026-05-01", "2026-05-03 at noon", "2026-06-01"], [["<=", "2026-06-01", "abc"], [">=", "2026-05-02", "bc"], ["=", "2026-05-03", ""], [">", "2026-05", "bc"], ["between", ["2026-05-02", "2026-05-31"], "b"]]),
  ...byEither("dates beside numbers are found by their day", ["2026-05-02", 1777852800, "2026-05-03T10:00:00Z", null],
    [["=", "2026-05-02", "a"], [">=", "2026-05-03", "c"], ["<=", "2026-05-03", "ac"], ["!=", "2026-05-02", "bc"], ["in", ["2026-05-03", "2026-05-09"], "c"]]),
  ...byEither("a number is in no range of dates", [1777766400, 1777852800, null, 1777939200], [["=", "2026-05-03", ""], [">=", "2026-05-01", ""], ["<=", "2026-05", ""], ["!=", "2026-05-03", "abd"]]),
  ...byEither("nor is a list", [["2026-05-02"], ["2026-05-03", "2026-05-04"], null, []], [["=", "2026-05-02", ""], [">=", "2026-05-01", ""], ["<=", "2026-05-09", ""], ["!=", "2026-05-02", "abd"]]),
  { name: "JSON in one file, then text in another", writes: [page({ id: "a", d: "2026-05-02" }, { id: "b", d: 5 }), page({ id: "c", d: "soon" }, { id: "d", d: "2026-05-03T10:00:00Z" })], asked: clash },
  { name: "text in one file, then JSON in another", writes: [page({ id: "c", d: "soon" }, { id: "d", d: "2026-05-03T10:00:00Z" }), page({ id: "a", d: "2026-05-02" }, { id: "b", d: 5 })], asked: clash },
  { name: "a number in one file, a date in the next, then text", writes: [page({ id: "b", d: 5 }), dates, words], asked: clash },
  { name: "an object in one file, a date in the next, then text", writes: [page({ id: "b", d: { on: "2026-05-02" } }), dates, words], asked: clash },
  { name: "a list in one file, then text", writes: [page({ id: "b", d: ["2026-05-02"] }), dates, words], asked: clash },
];

try {
  const answered = await sideBySide(cases, (c, at) => answers(c, `case-${at}`, [c.query]));
  for (const [at, c] of cases.entries()) {
    const [got] = answered[at];
    check(`${c.name}: both queries give the right rows`, same(got.computer, c.want) && same(got.hosted, c.want), { ...got, want: c.want });
  }

  const held = await sideBySide(sets, (s, at) => answers({ date: "d", key: "id", writes: s.writes }, `set-${at}`,
    s.asked.map(([op, value]) => ({ columns: ["id"], filters: [{ column: s.column ?? "d", op, value }], order: [{ column: "id" }] }))));
  for (const [at, s] of sets.entries()) {
    const ids = (rows: unknown) => Array.isArray(rows) ? rows.map((r) => r.id).join("") : String(rows);
    const wrong = s.asked.flatMap(([op, value, want], i) => (["computer", "hosted"] as const)
      .filter((by) => ids(held[at][i][by]) !== want).map((by) => `${by} ${op} ${JSON.stringify(value)}: ${ids(held[at][i][by]) || "none"}, not ${want || "none"}`));
    check(`${s.name}: ${s.asked.length} questions, each asked of both queries`, !wrong.length, wrong);
  }

  const many = Array.from({ length: LIMITS.groups + 1 }, (_, i) => ({ id: `k-${i}`, v: (i * 7919) % (LIMITS.groups + 1), d: "2026-05-01" }));
  const [file] = hostedParquet(many, "d", "id", TODAY);
  const bytes = new Uint8Array(file.bytes);
  const copy: Copy = { path: "sources/shop/orders/2026-05-01/1.parquet", day: "2026-05-01", taken: "2026-06-01T00:00:00Z", byteLength: bytes.length, slice: async (s, e) => bytes.slice(s, e).buffer };
  const ask = (q: Row) => answerQuery(checkQuery({ source: "shop", object: "orders", ...q }), [copy], "d", "id");
  const tooMany = await ask({ group: ["id"], totals: [{ fn: "count" }] }).then(() => null, (err) => err);
  check(`a query of more than ${LIMITS.groups} groups is too large, so it becomes a job`, tooMany instanceof TooLarge, String(tooMany));
  const last = await ask({ columns: ["v"], order: [{ column: "v", desc: true }], limit: 3 });
  check("an ordered list with a limit gives the first of every row read, not of the rows held", same(last.rows, [0, 1, 2].map((n) => ({ v: LIMITS.groups - n }))) && last.truncated === "first 3 rows", last);

  const long = Array.from({ length: 6000 }, (_, i) => ({ id: `l-${i}`, v: i, note: `${i} ${"pallet ".repeat(1000)}`, d: "2026-05-01" }));
  const [wide] = hostedParquet(long, "d", "id", TODAY), wideBytes = new Uint8Array(wide.bytes);
  const wideCopy: Copy = { ...copy, byteLength: wideBytes.length, slice: async (s, e) => wideBytes.slice(s, e).buffer };
  const askWide = (q: Row) => answerQuery(checkQuery({ source: "shop", object: "orders", ...q }), [wideCopy], "d", "id").then((r) => r.rows.length, (err) => err);
  const longGroups = await askWide({ group: ["note"], totals: [{ fn: "count" }] }), longMost = await askWide({ group: ["id"], totals: [{ fn: "max", column: "note" }] });
  check("groups of long text are too large before they fill the function's memory", longGroups instanceof TooLarge && longMost instanceof TooLarge, [String(longGroups), String(longMost)]);
  const longList = await askWide({ columns: ["note", "v"], order: [{ column: "v" }], limit: 100 });
  check("an ordered list of long rows holds only what its limit needs", longList === 100, String(longList));

  let looked = 0;
  const [other] = hostedParquet([{ id: "x", d: "2026-05-01" }], "d", "id", TODAY), page = new Uint8Array(other.bytes);
  const spread: Copy[] = Array.from({ length: LIMITS.files + 50 }, (_, i) => {
    const day = new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
    return { path: `sources/shop/orders/${day}/1.parquet`, day, taken: `${day}T12:00:00Z`, byteLength: page.length, slice: async (s, e) => { looked++; return page.slice(s, e).buffer; } };
  });
  const missing = await answerQuery(checkQuery({ source: "shop", object: "orders", columns: ["nowhere"], versions: "all", filters: [{ column: "d", op: "=", value: "2024-01-10" }] }), spread, "d", "id").then(() => null, (err) => err);
  check("a field no file holds is looked for in no more files than the limit", missing instanceof TooLarge && looked > 0 && looked <= LIMITS.files, [String(missing), looked]);

  const feed = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:tide@example.test", "DTSTAMP:20260501T000000Z", "DTSTART:20260502T090000Z", "DTEND:20260502T100000Z",
    "RDATE:20260509T090000Z,20260520T090000Z", "SUMMARY:Tide check", "END:VEVENT", "BEGIN:VEVENT", "UID:tide@example.test", "DTSTAMP:20260501T000000Z",
    "RECURRENCE-ID:20260509T090000Z", "DTSTART:20260509T140000Z", "DTEND:20260509T150000Z", "SUMMARY:Tide check, moved", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
  const { rows } = eventRows(feed, { from: new Date("2026-04-01"), to: new Date("2026-07-01") });
  check("an event repeated by a list of dates gives each date its own recurrence_id, and a changed date replaces its own alone",
    same(rows.map((r) => r.start), ["2026-05-02T09:00:00.000Z", "2026-05-09T14:00:00.000Z", "2026-05-20T09:00:00.000Z"])
      && new Set(rows.map((r) => r.recurrence_id)).size === 3 && rows.every((r) => r.recurrence_id), rows);

  const london = "TZID=Europe/London", vevent = (...lines: string[]) => ["BEGIN:VEVENT", "UID:ferry@example.test", "DTSTAMP:20260501T000000Z", "SUMMARY:Ferry", ...lines, "END:VEVENT"];
  const starts = (...events: string[][]) => eventRows(["BEGIN:VCALENDAR", "VERSION:2.0", ...events.flat(), "END:VCALENDAR", ""].join("\r\n"), { from: new Date("2026-04-01"), to: new Date("2026-07-01") }).rows.map((r) => r.start);
  const inUtc = starts(vevent(`DTSTART;${london}:20260502T090000`, "RDATE:20260509T080000Z"));
  check("an extra date given in UTC keeps its moment on an event in another zone", same(inUtc, ["2026-05-02T08:00:00.000Z", "2026-05-09T08:00:00.000Z"]), inUtc);
  const movedInUtc = starts(vevent(`DTSTART;${london}:20260502T090000`, `RDATE;${london}:20260509T090000`), vevent("RECURRENCE-ID:20260509T080000Z", `DTSTART;${london}:20260509T140000`));
  check("a changed date named in UTC replaces its own", same(movedInUtc, ["2026-05-02T08:00:00.000Z", "2026-05-09T13:00:00.000Z"]), movedInUtc);
  const removed = [starts(vevent("DTSTART:20260502T090000Z", "RRULE:FREQ=WEEKLY;COUNT=3", "EXDATE:20260509T090000Z")), starts(vevent("DTSTART:20260502T090000Z", "RDATE:20260509T090000Z,20260516T090000Z", "EXDATE:20260509T090000Z"))];
  check("a removed date given in UTC is left out, by rule or by list of dates", removed.every((got) => same(got, ["2026-05-02T09:00:00.000Z", "2026-05-16T09:00:00.000Z"])), removed);
} finally { Deno.removeSync(work, { recursive: true }); }

if (failed) { console.log(`FAIL ${failed} checks of the copies' queries`); Deno.exit(1); }
console.log("PASS: copies");
