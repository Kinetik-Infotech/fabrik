import { dirname, join } from "node:path";
import { answerQuery, checkQuery, type Copy, LIMITS, TooLarge } from "../../setup/functions/source-query/query.ts";
import { eventRows } from "../../setup/functions/_shared/ical/feed.ts";
import { intake } from "../../setup/functions/_shared/intake.ts";
import { toParquet as hostedParquet } from "../../setup/functions/_shared/parquet.ts";
import { runQuery, toParquet } from "../../plugins/fabrik/cli/query.mjs";
import { openDatabase } from "../../plugins/fabrik/cli/lib/duckdb.mjs";

type Row = Record<string, unknown>;
type Case = { name: string; date: string; key: string; writes: ["computer" | "hosted", unknown[]][]; query: Row; want: Row[] };

let failed = 0;
const check = (name: string, good: boolean, seen: unknown) => {
  console.log(`${good ? "ok -" : "FAIL"} ${name}`);
  if (!good) { failed++; console.log(JSON.stringify(seen)); }
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const rowsOf = (v: number) => Array.from({ length: 3000 }, (_, i) => ({ id: `k${String((i * 7919) % 3000).padStart(5, "0")}`, v, d: "2026-05-01" }));
const cases: Case[] = [
  ...JSON.parse(Deno.readTextFileSync(new URL("copies.json", import.meta.url))),
  { name: "one call whose 3,000 rows all change between pages, on one day", date: "d", key: "id", writes: [["computer", [rowsOf(1), rowsOf(2)]]],
    query: { totals: [{ fn: "count" }, { fn: "sum", column: "v" }] }, want: [{ count: 3000, sum_v: 6000 }] },
];

const TODAY = "2026-05-09";
const work = Deno.makeTempDirSync({ prefix: "fabrik-copies-" });

async function answers(c: Case, at: number) {
  const root = join(work, String(at)), listed: { path: string; taken: string }[] = [];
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
          path: (day) => `sources/shop/orders/${day}/${inFolder(`sources/shop/orders/${day}/`).length + 1}.parquet`,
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
    const query = { source: "shop", object: "orders", ...c.query };
    const computer = await runQuery(query, { call, storage, db } as never).then((r: any) => r.ok ? r.rows : r.problem, (err: Error) => err.message);
    const copies: Copy[] = listed.map(({ path, taken }) => {
      const bytes = Deno.readFileSync(join(root, path));
      return { path, taken, day: path.split("/").at(-2)!, byteLength: bytes.length, slice: async (s: number, e?: number) => bytes.slice(s, e).buffer };
    });
    const hosted = await answerQuery(checkQuery(query), copies, c.date, c.key).then((r) => r.rows, (err: Error) => err.message);
    return { computer, hosted };
  } finally { db.close(); }
}

try {
  for (const [at, c] of cases.entries()) {
    const got = await answers(c, at);
    check(`${c.name}: both queries give the right rows`, same(got.computer, c.want) && same(got.hosted, c.want), { ...got, want: c.want });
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
