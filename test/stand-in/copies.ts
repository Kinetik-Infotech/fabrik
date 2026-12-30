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

if (Deno.args[0] === "in-little-memory") {
  const [, query, ...paths] = Deno.args;
  const copies: Copy[] = paths.map((path, i) => ({ path: `sources/shop/orders/2026-05-01/${i + 1}.parquet`, day: "2026-05-01", taken: null, byteLength: Deno.statSync(path).size,
    slice: async (s, e) => Deno.readFileSync(path).slice(s, e).buffer }));
  const answer = await answerQuery(checkQuery(JSON.parse(query)), copies, "d", "id").then((r) => ({ rows: r.row_count, first: r.rows[0] }), (err) => ({ too_large: err instanceof TooLarge, problem: err.message }));
  console.log(JSON.stringify(answer));
  Deno.exit(0);
}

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

const D = "2026-05-01", LATER = "2026-05-20", byId = [{ column: "id" }];
const one = (name: string, writes: Case["writes"], query: Row, want: Row[]): Case => ({ name, date: "d", key: "id", writes, query, want });
const taken = (...rows: Row[]) => ["computer", [rows]] as Case["writes"][number];
const pulled = (...rows: Row[]) => ["hosted", rows] as Case["writes"][number];
const tied = (prefix: string, d: string) => Array.from({ length: 12 }, (_, i) => ({ id: `${prefix}${String(i).padStart(2, "0")}`, v: i % 3, d }));
cases.push(
  one("a list of decimals is asked for as it is shown", [taken({ id: "a", v: [1.5, 2, 3, 4], d: D })], { columns: ["id"], filters: [{ column: "v", op: "=", value: "[1.5,2,3,4]" }] }, [{ id: "a" }]),
  one("words inside a list keep a .0", [taken({ id: "a", v: ["ratio:1.0,ok", 1], d: D })], { columns: ["v"], filters: [{ column: "v", op: "contains", value: "1.0,ok" }] }, [{ v: ["ratio:1.0,ok", 1] }]),
  one("a date inside an object is asked for as it is shown", [taken({ id: "a", v: { on: "2026-05-02" }, d: D })], { columns: ["v"], filters: [{ column: "v", op: "=", value: '{"on":"2026-05-02"}' }] }, [{ v: { on: "2026-05-02" } }]),
  one("an object read as text writes its numbers and times as the objects do", [taken({ id: "a", v: { n: 1.5, at: "2026-05-01T10:00:00Z" }, d: D }, { id: "b", v: { n: 2, at: null }, d: D }), taken({ id: "c", v: 7, d: D })],
    { columns: ["id", "v"], order: byId }, [{ id: "a", v: '{"n":1.5,"at":"2026-05-01T10:00:00.000Z"}' }, { id: "b", v: '{"n":2,"at":null}' }, { id: "c", v: "7" }]),
  one("objects with other fields in each file keep their own", [taken({ id: "a", v: { n: 1 }, d: D }), taken({ id: "b", v: { m: "x" }, d: D }), taken({ id: "c", v: { n: "q" }, d: D })],
    { columns: ["id", "v"], order: byId }, [{ id: "a", v: { n: 1 } }, { id: "b", v: { m: "x" } }, { id: "c", v: { n: "q" } }]),
  one("an empty object beside text is {}", [taken({ id: "a", v: {}, d: D }), pulled({ id: "b", v: "x", d: D })], { columns: ["id", "v"], order: byId }, [{ id: "a", v: "{}" }, { id: "b", v: "x" }]),
  ...(["10:00", "11:30"] as const).map((value, i) => one(`a time of day is kept as it was given, ${value}`, [taken({ id: "a", v: "10:00", w: { at: "09:15" }, d: D }, { id: "b", v: "11:30", w: { at: "09:45" }, d: D })],
    { columns: ["id", "v", "w"], filters: [{ column: "v", op: "=", value }] }, [i ? { id: "b", v: "11:30", w: { at: "09:45" } } : { id: "a", v: "10:00", w: { at: "09:15" } }])),
  one("a UUID compares with other text", [taken({ id: "a", v: "3f2504e0-4f89-41d3-9a0c-0305e82c3301", d: D })], { columns: ["id"], filters: [{ column: "v", op: ">", value: "1" }, { column: "v", op: "<", value: "x" }] }, [{ id: "a" }]),
  ...["Infinity", "NaN", "soon"].map((value) => one(`a number is in no range of the word ${value}`, [taken({ id: "a", v: 1.5, d: D })], { columns: ["id"], filters: [{ column: "v", op: "<=", value }] }, [])),
  one("a number past every whole number is asked for", [taken({ id: "a", v: 1e21, d: D }, { id: "b", v: 5, d: D })], { columns: ["id"], filters: [{ column: "v", op: ">=", value: 1e21 }] }, [{ id: "a" }]),
  one("text is ordered by its characters, pictures last", [pulled({ id: "a", v: "🍎", d: D }, { id: "b", v: "ﬁle", d: D }, { id: "c", v: "z", d: D })], { columns: ["v"], order: [{ column: "v" }] }, [{ v: "z" }, { v: "ﬁle" }, { v: "🍎" }]),
  one("text beside pictures is found", [pulled({ id: "a", v: "🍎", d: D }, { id: "b", v: "ﬁle", d: D })], { columns: ["id"], filters: [{ column: "v", op: "=", value: "ﬁle" }] }, [{ id: "b" }]),
  one("sums of decimals are the sum as written", [pulled({ id: "a", v: "12.50", w: 0.1, d: D }, { id: "b", v: "9.99", w: 0.2, d: D }, { id: "c", v: "100.00", w: 0.3, d: D })],
    { totals: [{ fn: "sum", column: "v" }, { fn: "avg", column: "v" }, { fn: "sum", column: "w" }] }, [{ sum_v: 122.49, avg_v: 40.83, sum_w: 0.6 }]),
  one("sums of large whole numbers are exact", [["computer", ['{"id":"a","v":9007199254740993,"d":"2026-05-01"}\n{"id":"b","v":5,"d":"2026-05-01"}\n']]], { totals: [{ fn: "sum", column: "v" }] }, [{ sum_v: "9007199254740998" }]),
  one("a day's rows are typed by the files the question reads", [pulled({ id: "b", v: "x", w: 1, d: D }), pulled({ id: "a", v: 5, d: LATER })], { filters: [{ column: "d", op: "=", value: LATER }] }, [{ id: "a", v: 5, d: LATER }]),
  one("a field only an older file holds is empty on a later day", [pulled({ id: "b", w: 1, d: D }), pulled({ id: "a", d: LATER })], { columns: ["id", "w"], filters: [{ column: "d", op: "=", value: LATER }] }, [{ id: "a", w: null }]),
  one("a day no file holds can still be ordered", [pulled({ id: "a", d: D })], { filters: [{ column: "d", op: "=", value: "2027-01-01" }], order: byId }, []),
  one("a list cut short gives the newest file's last rows", [pulled(...tied("a", D)), taken(...tied("b", LATER))], { columns: ["id"], limit: 3 }, [{ id: "b11" }, { id: "b10" }, { id: "b09" }]),
  one("rows that tie are cut the same way", [pulled(...tied("a", D)), taken(...tied("b", LATER))], { columns: ["id", "v"], order: [{ column: "v" }], limit: 5 }, ["b09", "b06", "b03", "b00", "a09"].map((id) => ({ id, v: 0 }))),
  one("groups that tie are cut the same way", [pulled(...tied("a", D)), taken(...tied("b", LATER))], { group: ["id"], totals: [{ fn: "count" }], order: [{ column: "count", desc: true }], limit: 2 }, [{ id: "b11", count: 1 }, { id: "b10", count: 1 }]),
  one("a date with no end beside dates is kept as it was given", [taken({ id: "a", v: "2026-05-01", d: D }, { id: "b", v: "Infinity", d: D }, { id: "c", v: null, d: D })], { columns: ["id", "v"], order: byId }, [{ id: "a", v: "2026-05-01" }, { id: "b", v: "Infinity" }, { id: "c", v: null }]),
  one("a row whose own date has no end is kept", [taken({ id: "a", d: D }, { id: "b", d: "infinity" })], { columns: ["id", "d"], order: byId }, [{ id: "a", d: D }, { id: "b", d: "infinity" }]),
  one("a time with no end inside an object is kept as it was given", [taken({ id: "a", v: { until: "-infinity" }, d: D }, { id: "b", v: { until: "2026-05-01T10:00:00Z" }, d: D })], { columns: ["id", "v"], order: byId }, [{ id: "a", v: { until: "-infinity" } }, { id: "b", v: { until: "2026-05-01T10:00:00Z" } }]),
  one("text that starts with a byte-order mark keeps it", [taken({ id: "a", v: "\uFEFFx", w: { s: "\uFEFFy" }, d: D })], { columns: ["v", "w"], filters: [{ column: "v", op: "=", value: "\uFEFFx" }] }, [{ v: "\uFEFFx", w: { s: "\uFEFFy" } }]),
  one("an object under a field spelled with a capital in one file is one field", [taken({ id: "a", V: { n: 1 }, d: D }), taken({ id: "b", V: "x", d: D }), pulled({ id: "c", v: 2, d: LATER })], { columns: ["id", "v"], order: byId }, [{ id: "a", v: '{"n":1}' }, { id: "b", v: "x" }, { id: "c", v: "2" }]),
  one("a time of day beside a date in one object is kept as it was given", [taken({ id: "a", v: { on: "2026-05-02", at: "10:00" }, d: D })], { columns: ["v"] }, [{ v: { on: "2026-05-02", at: "10:00" } }]),
  one("a field whose name holds the word TIME keeps its name and value", [taken({ id: "a", v: { "OPEN TIME FROM": "x", at: "10:00" }, d: D })], { columns: ["v"] }, [{ v: { "OPEN TIME FROM": "x", at: "10:00" } }]),
  one("a time of day is not lost beside a field that differs by a capital", [taken({ id: "a", at: "10:00", At: "11:00", d: D })], {}, [{ id: "a", at: "10:00", At_1: "11:00:00", d: "2026-05-01T00:00:00.000Z" }]),
  one("a field named constructor is empty where a file does not hold it", [pulled({ id: "a", d: D }), taken({ id: "b", constructor: false, d: D })], { columns: ["id", "constructor"], order: byId }, [{ id: "a", constructor: null }, { id: "b", constructor: false }] as unknown as Row[]),
  one("a fraction of a second before 1970 is on its own day", [taken({ id: "a", v: "1969-12-31T23:59:59.999999Z", d: D }), pulled({ id: "b", v: "soon", d: D })], { columns: ["id", "v"], order: byId }, [{ id: "a", v: "1969-12-31T23:59:59.999999Z" }, { id: "b", v: "soon" }]),
  one("a field spelled with a capital in an older file is one field, named as the newest file has it", [pulled({ id: "a", Email: "x", d: D }), pulled({ id: "b", email: 5, d: LATER })], { columns: ["id", "email"], order: byId }, [{ id: "a", email: "x" }, { id: "b", email: "5" }]),
  one("so is the key, and an older row is still replaced", [pulled({ ID: "a", v: 1, d: D }, { ID: "b", v: 2, d: D }), pulled({ id: "a", v: 3, d: LATER })], { columns: ["id", "v"], order: byId }, [{ id: "a", v: 3 }, { id: "b", v: 2 }]),
  one("a field asked for in other capitals on a day no file holds is refused in the same words", [pulled({ id: "a", v: 1, d: D })], { totals: [{ fn: "sum", column: "V" }], filters: [{ column: "d", op: "=", value: "2027-01-01" }] }, "V is not a field of orders. Its fields: id, v, d." as unknown as Row[]),
  one("a field with a dot in its name is not taken for a field inside an object", [taken({ id: "a", a: { b: 1 }, "a.b": 100, d: D }, { id: "b", a: { b: 2 }, "a.b": 200, d: D })], { columns: ["id", "a.b"], filters: [{ column: "a.b", op: "=", value: 100 }] }, [{ id: "a", "a.b": 100 }]),
  one("nor is it empty because the field inside the object is", [taken({ id: "a", a: { b: null }, "a.b": "x", d: D }), pulled({ id: "b", "a.b": 5, d: LATER })], { columns: ["id", "a.b"], order: byId }, [{ id: "a", "a.b": "x" }, { id: "b", "a.b": "5" }]),
  one("a time in the year 9999 beside text keeps its fraction of a second", [taken({ id: "a", v: "9999-12-31T23:59:59.999999Z", d: D }), pulled({ id: "b", v: "open", d: D })], { columns: ["id", "v"], order: byId }, [{ id: "a", v: "9999-12-31T23:59:59.999999Z" }, { id: "b", v: "open" }]),
  one("Greek and Turkish capitals are found by their small letters", [pulled({ id: "a", v: "ΟΔΟΣ", d: D }, { id: "b", v: "İzmir", d: D })], { columns: ["id"], filters: [{ column: "v", op: "contains", value: "οδος" }] }, [{ id: "a" }]),
  one("a dotted capital I is found by a small i", [pulled({ id: "a", v: "ΟΔΟΣ", d: D }, { id: "b", v: "İzmir", d: D })], { columns: ["id"], filters: [{ column: "v", op: "contains", value: "izmir" }] }, [{ id: "b" }]),
  one("a field asked for twice is given once", [taken({ id: "a", v: 1, d: D })], { columns: ["id", "id", "v"] }, [{ id: "a", v: 1 }]),
  one("a group and a total asked for twice are given once", [taken({ id: "a", v: 1, d: D })], { group: ["v", "v"], totals: [{ fn: "count" }, { fn: "count" }] }, [{ v: 1, count: 1 }]),
  one("a total named as the group's field keeps both", [taken({ id: "a", count: 5, d: D })], { group: ["count"], totals: [{ fn: "count" }], order: [{ column: "count_1" }] }, [{ count: 5, count_1: 1 }]),
  one("an order by a field no file holds is refused in the same words", [pulled({ id: "a", d: D })], { order: [{ column: "later" }] }, "later is not a field of orders. Its fields: id, d." as unknown as Row[]),
);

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

  const long = Array.from({ length: 12_000 }, (_, i) => ({ id: `l-${i}`, v: i, note: `${i} ${"pallet ".repeat(400)}`, d: "2026-05-01" }));
  const [wide] = hostedParquet(long, "d", "id", TODAY), wideBytes = new Uint8Array(wide.bytes);
  const wideCopy: Copy = { ...copy, byteLength: wideBytes.length, slice: async (s, e) => wideBytes.slice(s, e).buffer };
  const askWide = (q: Row) => answerQuery(checkQuery({ source: "shop", object: "orders", ...q }), [wideCopy], "d", "id").then((r) => r.rows.length, (err) => err);
  const longGroups = await askWide({ group: ["note"], totals: [{ fn: "count" }] }), longMost = await askWide({ group: ["id"], totals: [{ fn: "max", column: "note" }] });
  check("groups of long text are too large before they fill the function's memory", [longGroups, longMost].every((err) => err instanceof TooLarge && /characters at once/.test(err.message)), [String(longGroups), String(longMost)]);
  const longList = await askWide({ columns: ["note", "v"], order: [{ column: "v" }], limit: 100 });
  check("an ordered list of long rows holds only what its limit needs", longList === 100, String(longList));

  const heavy = Array.from({ length: 5000 }, (_, i) => ({ id: `h-${i}`, v: i, note: `${i} “${"pallet ".repeat(1500)}`, d: "2026-05-01" }));
  const [block] = hostedParquet(heavy, "d", "id", TODAY), blockBytes = new Uint8Array(block.bytes);
  const askBlock = (bytes: Uint8Array, q: Row) => answerQuery(checkQuery({ source: "shop", object: "orders", ...q }), [{ ...copy, byteLength: bytes.length, slice: async (s, e) => bytes.slice(s, e).buffer }], "d", "id").catch((err) => err);
  const paged = await askBlock(blockBytes, { columns: ["id"], filters: [{ column: "note", op: "contains", value: " “pallet" }], limit: 3 });
  check("a block of many pages is read a few pages at a time, however large it is", same(paged.rows, [{ id: "h-999" }, { id: "h-998" }, { id: "h-997" }]), paged.rows ?? String(paged));
  const counts = await Promise.all([{}, { versions: "all" }].map((q) => askBlock(blockBytes, { totals: [{ fn: "count" }], ...q })));
  check("a count of rows unpacks no field but the key", counts.every((r) => same(r.rows, [{ count: 5000 }]) && r.read.unpacked < 1024 * 1024), counts.map((r) => r.read ?? String(r)));
  const onePage = join(work, "one-page.parquet"), duck = await openDatabase();
  try { await duck.run(`COPY (SELECT 'h-' || i AS id, i || ' “' || repeat('pallet ', 1500) AS note, '2026-05-01' AS d FROM range(5000) r(i)) TO '${onePage}' (FORMAT parquet, ROW_GROUP_SIZE 10240)`); } finally { duck.close(); }
  const inOneBlock = await askBlock(Deno.readFileSync(onePage), { columns: ["note"], limit: 1 });
  check("a block in one page too large to unpack in the function's memory is too large", inOneBlock instanceof TooLarge && /MB at once/.test(inOneBlock.message), String(inOneBlock));

  const named = Deno.readFileSync(onePage), madeBy = new TextEncoder().encode("DuckDB version"), at = named.findLastIndex((_, i) => madeBy.every((b, n) => named[i + n] === b));
  named.set(new TextEncoder().encode("hyparquet     "), at);
  const saidPaged = await askBlock(named, { columns: ["note"], limit: 1 });
  check("a file is held to what its pages unpack to, whatever wrote it", at > 0 && saidPaged instanceof TooLarge && /MB at once/.test(saidPaged.message), String(saidPaged));
  const uneven = Array.from({ length: 10000 }, (_, i) => ({ id: `u-${i}`, v: i, note: i < 9000 ? "" : `${i} “${"pallet ".repeat(10000)}`, more: i < 9000 ? "" : `${i} “${"carton ".repeat(8000)}`, d: "2026-05-01" }));
  const [lopsided] = hostedParquet(uneven, "d", "id", TODAY), lopsidedBytes = new Uint8Array(lopsided.bytes);
  const endHeavy = await askBlock(lopsidedBytes, { columns: ["id", "more"], filters: [{ column: "note", op: "contains", value: "9500 “pallet" }] });
  check("a block whose long rows are together is read in smaller steps there", endHeavy.rows?.length === 1 && endHeavy.rows[0].id === "u-9500" && endHeavy.rows[0].more.length === 56006, endHeavy.rows?.map((r: Row) => r.id) ?? String(endHeavy));

  const [wideTaken] = await answers({ writes: [["computer", [heavy]]], date: "d", key: "id" }, "wide", [{ columns: ["id"], filters: [{ column: "note", op: "contains", value: "4999 “pallet" }] }]);
  check("wide rows written on the computer are in blocks small enough for the hosted query", same(wideTaken.hosted, [{ id: "h-4999" }]) && same(wideTaken.computer, wideTaken.hosted), wideTaken);

  const inLittleMemory = async (name: string, query: Row, files: Uint8Array[]) => {
    const paths = files.map((bytes, i) => { const path = join(work, `${name}-${i}.parquet`); Deno.writeFileSync(path, bytes); return path; });
    const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), { stdout: "piped", stderr: "piped", args: ["run", "--quiet", "--no-lock", "--v8-flags=--max-old-space-size=100", "--allow-net", "--allow-env", "--allow-read", "--allow-sys", "--allow-ffi",
      "--allow-import", new URL(import.meta.url).pathname, "in-little-memory", JSON.stringify({ source: "shop", object: "orders", ...query }), ...paths] }).output();
    return code ? { died: new TextDecoder().decode(stderr).slice(-300) } : JSON.parse(new TextDecoder().decode(stdout));
  };
  const sparse = Array.from({ length: 10_000 }, (_, i) => ({ id: `w-${i}`, d: "2026-05-01", ...Object.fromEntries(Array.from({ length: 300 }, (_, k) => [`field_${k}`, (i * 31 + k * 17) % 100 < 5 ? i + k : null])) }));
  const hostedFile = (rows: Row[]) => new Uint8Array(hostedParquet(rows, "d", "id", TODAY)[0].bytes);
  const lines = Array.from({ length: 6000 }, (_, i) => ({ id: `o-${i}`, d: "2026-05-01", lines: Array.from({ length: 5 }, (_, n) => Object.fromEntries(Array.from({ length: 30 }, (_, k) => [`f${k}`, k % 3 ? n * k : `val${n}`]))) }));
  const linesFile = join(work, "lines-one-block.parquet"), linesRows = join(work, "lines.jsonl"), writer = await openDatabase();
  Deno.writeTextFileSync(linesRows, lines.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const keyFiles = [0, 1, 2, 3].map((f) => join(work, `long-keys-${f}.parquet`));
  try {
    for (const [f, file] of keyFiles.entries()) await writer.run(`COPY (SELECT 'https://shop.example.test/' || repeat('orders/', 50) || i AS id, 1 AS v, '2026-05-01' AS d FROM range(${f * 90_000}, ${(f + 1) * 90_000}) r(i)) TO '${file}' (FORMAT parquet, ROW_GROUP_SIZE 10240)`);
    await writer.run(`COPY (SELECT * FROM read_json('${linesRows}', format = 'newline_delimited')) TO '${linesFile}' (FORMAT parquet, ROW_GROUP_SIZE 10240)`);
  } finally { writer.close(); }
  const [wideRows, keyed, opened] = await Promise.all([
    inLittleMemory("sparse", {}, [hostedFile(sparse)]),
    inLittleMemory("keys", { totals: [{ fn: "sum", column: "v" }] }, keyFiles.map((path) => Deno.readFileSync(path))),
    inLittleMemory("lines", { limit: 5 }, [Deno.readFileSync(linesFile)]),
  ]);
  check("rows of many mostly empty fields are read in little memory", wideRows.rows === 1000, wideRows);
  check("hundreds of thousands of long keys are told apart in little memory", same(keyed.first, { sum_v: 360_000 }), keyed);
  check("a block of more lists of objects than the function's memory holds is too large", opened.too_large === true && /inside lists and objects/.test(opened.problem), opened);
  const [linesTaken] = await answers({ writes: [["computer", [lines]]], date: "d", key: "id" }, "lines", [{ columns: ["lines"], filters: [{ column: "id", op: "=", value: "o-4321" }] }]);
  check("lists of objects written on the computer are in blocks the hosted query reads", same(linesTaken.hosted, [{ lines: lines[4321].lines }]) && same(linesTaken.computer, linesTaken.hosted), JSON.stringify(linesTaken).slice(0, 600));
  const patchy = Array.from({ length: 40_000 }, (_, i) => ({ id: `p-${String(i).padStart(5, "0")}`, i: 1, note: i < 36_000 ? "" : `${i} “${"pallet ".repeat(1200)}`, d: "2026-05-01" }));
  const [patchyTaken] = await answers({ writes: [["computer", [patchy]]], date: "d", key: "id" }, "patchy", [{ columns: ["id"], filters: [{ column: "note", op: "contains", value: "39999 “pallet" }] }]);
  check("long rows that are together are written in blocks the hosted query reads", same(patchyTaken.hosted, [{ id: "p-39999" }]) && same(patchyTaken.computer, patchyTaken.hosted), patchyTaken);

  const again = Array.from({ length: 900 }, (_, i) => ({ id: `s-${i % 400}`, v: i, w: i % 5, d: "2026-05-01" })), stepped = new Uint8Array(hostedParquet(again, "d", null, TODAY)[0].bytes);
  const asks: Row[] = [{ limit: 7 }, { columns: ["id", "v", "w"], order: [{ column: "w" }], limit: 9 }, { group: ["w"], totals: [{ fn: "count" }, { fn: "sum", column: "v" }] }, { columns: ["v"], versions: "all", limit: 4 }];
  const whole = await Promise.all(asks.map((q) => askBlock(stepped, q))), usualStep = LIMITS.step;
  LIMITS.step = 700;
  const inSteps = await Promise.all(asks.map((q) => askBlock(stepped, q)));
  LIMITS.step = usualStep;
  check("a block read a few rows at a time gives the rows and reads the bytes it gives whole", inSteps.every((r, i) => same(r.rows, whole[i].rows) && r.read?.bytes === whole[i].read?.bytes) && same(whole[0].rows[0].v, 899), inSteps.map((r) => r.rows ?? String(r)));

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
