// The Parquet write source-pull and source-watch share: rows as a day's Parquet files, in blocks of 10,000 rows,
// sorted by date, then key, each column typed from its values.
import { parquetWriteBuffer } from "npm:hyparquet-writer@0.18.1";

export const ROW_GROUP_SIZE = 10_000;

/** A row's values as Parquet columns: numbers as DOUBLE, true and false as BOOLEAN, anything else as text, objects as JSON. */
export function columnsOf(rows: Record<string, unknown>[]) {
  const names = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  return names.map((name) => {
    const values = rows.map((r) => r[name]);
    const present = values.filter((v) => v !== null && v !== undefined);
    const type = present.length && present.every((v) => typeof v === "number") ? "DOUBLE"
      : present.length && present.every((v) => typeof v === "boolean") ? "BOOLEAN" : "STRING";
    const data = type === "STRING" ? values.map((v) => v == null ? null : typeof v === "object" ? JSON.stringify(v) : String(v)) : values.map((v) => v ?? null);
    return { name, data, type };
  });
}

/** A row's day: its date field as yyyy-mm-dd, from a date's text or seconds or milliseconds since 1970, or today. */
export function dayOf(value: unknown, today: string): string {
  if (typeof value === "number" && value > 0) return new Date(value > 1e11 ? value : value * 1000).toISOString().slice(0, 10);
  if (typeof value === "string") {
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return new Date(t).toISOString().slice(0, 10);
  }
  return today;
}

/** One page's rows as Parquet files, one a day: { day, bytes, rows } each, sorted by date, then key. */
export function toParquet(rows: Record<string, unknown>[], date: string | null, key: string | null, today: string) {
  const days = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const day = dayOf(date ? row[date] : null, today);
    days.set(day, [...(days.get(day) ?? []), row]);
  }
  const text = (v: unknown) => v == null ? "" : String(v);
  return [...days].map(([day, list]) => {
    list.sort((a, b) => (date ? text(a[date]).localeCompare(text(b[date])) : 0) || (key ? text(a[key]).localeCompare(text(b[key])) : 0));
    return { day, rows: list.length, bytes: parquetWriteBuffer({ columnData: columnsOf(list) as any, rowGroupSize: ROW_GROUP_SIZE }) };
  });
}
