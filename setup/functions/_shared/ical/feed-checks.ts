import { assertEquals } from "jsr:@std/assert@1";
import { eventRows, MAX_FEED_EVENTS, MAX_FEED_ROWS, MAX_FEED_WORK } from "./feed.ts";

const WINDOW = { from: new Date("2026-11-04T00:00:00Z"), to: new Date("2027-12-04T00:00:00Z") };
const event = (n: number, rule = "") => ["BEGIN:VEVENT", `UID:e${n}@example.test`, "DTSTAMP:20261101T000000Z", "DTSTART:20261201T090000Z",
  "DTEND:20261201T093000Z", `SUMMARY:Stand-up ${n}`, ...(rule ? [`RRULE:${rule}`] : []), "END:VEVENT"].join("\r\n");
const calendar = (events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Example//EN", ...events, "END:VCALENDAR", ""].join("\r\n");

Deno.test("a feed's walk makes every row within the caps", () => {
  const got = eventRows(calendar([event(1, "FREQ=DAILY;COUNT=10"), event(2)]), WINDOW);
  assertEquals(got.rows.length, 11);
  assertEquals(got.too_large, undefined);
});

Deno.test("a feed of many repeating events stops at the total row cap, and gives no rows, so nothing is copied in part", () => {
  const many = Array.from({ length: 200 }, (_, i) => event(i, "FREQ=DAILY"));
  const got = eventRows(calendar(many), WINDOW);
  assertEquals(MAX_FEED_ROWS, 50_000);
  assertEquals(got.too_large, true);
  assertEquals(got.rows.length, 0);
  assertEquals(got.problems, ["the calendar holds more events in its window than fabrik copies"]);
  assertEquals(eventRows(calendar([event(1, "FREQ=DAILY;COUNT=10"), event(2)]), WINDOW, { events: 10, rows: 10 }).too_large, true);
});

Deno.test("a feed with more events than the event cap is refused before its walk", () => {
  const got = eventRows(calendar([event(1), event(2), event(3)]), WINDOW, { events: 2, rows: MAX_FEED_ROWS });
  assertEquals(got.too_large, true);
  assertEquals(got.events, 3);
  assertEquals(got.problems, ["the calendar holds more events than fabrik copies"]);
  assertEquals(MAX_FEED_EVENTS, 20_000);
});

Deno.test("a feed's series share one limit on work: many that cost much and give no row are refused as too large", () => {
  const costly = Array.from({ length: 2000 }, (_, i) => event(i, "FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30"));
  const got = eventRows(calendar(costly), WINDOW);
  assertEquals(MAX_FEED_WORK, 1_000_000);
  assertEquals(got.too_large, true);
  assertEquals(got.rows.length, 0);
  assertEquals(got.problems, ["the calendar holds more repeating events than fabrik copies"]);
  assertEquals(eventRows(calendar(costly.slice(0, 200)), WINDOW).too_large, undefined);
});
