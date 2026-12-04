// A repeating event's occurrences within a window, from its RRULE, RDATEs and EXDATEs. The arithmetic is in the event's
// own wall clock, since adding days to an instant in UTC moves the hour across a change of the clocks.

import { normaliseInstant } from "./instant.ts";
import type { IcalDateTime, IcalEvent } from "./parse.ts";

/** A wall-clock instant with no zone attached. */
interface Civil {
  y: number;
  mo: number; // 1-12
  d: number;
  hh: number;
  mm: number;
  ss: number;
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

export interface RRuleParts {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count: number | null;
  /** Raw UNTIL value, in the RFC's own form. */
  until: string | null;
  /** `[ordinal, weekdayIndex]`; ordinal 0 means "every". */
  byday: Array<[number, number]>;
  bymonthday: number[];
  bymonth: number[];
  bysetpos: number[];
  /** Week start, 0=SU. Only affects WEEKLY with INTERVAL > 1. */
  wkst: number;
}

export interface RRuleParseResult {
  parts: RRuleParts | null;
  /** Set when the rule cannot be honoured. Never both with `parts`. */
  problem: string | null;
}

const UNSUPPORTED = ["BYHOUR", "BYMINUTE", "BYSECOND", "BYWEEKNO", "BYYEARDAY"];

export function parseRRule(value: string): RRuleParseResult {
  const raw: Record<string, string> = {};
  for (const piece of value.split(";")) {
    const eq = piece.indexOf("=");
    if (eq === -1) continue;
    raw[piece.slice(0, eq).trim().toUpperCase()] = piece.slice(eq + 1).trim();
  }

  const present = UNSUPPORTED.filter((k) => raw[k] !== undefined);
  if (present.length > 0) {
    return { parts: null, problem: `rule uses ${present.join(" and ")}, which this reader does not expand` };
  }

  const freq = (raw.FREQ ?? "").toUpperCase();
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") {
    return {
      parts: null,
      problem: freq.length === 0 ? "rule has no FREQ" : `rule has FREQ=${freq}, which this reader does not expand`,
    };
  }

  const interval = raw.INTERVAL === undefined ? 1 : Number.parseInt(raw.INTERVAL, 10);
  if (!Number.isFinite(interval) || interval < 1) {
    return { parts: null, problem: `rule has INTERVAL=${raw.INTERVAL}, which is not a positive whole number` };
  }

  const count = raw.COUNT === undefined ? null : Number.parseInt(raw.COUNT, 10);
  if (count !== null && (!Number.isFinite(count) || count < 1)) {
    return { parts: null, problem: `rule has COUNT=${raw.COUNT}, which is not a positive whole number` };
  }

  const byday: Array<[number, number]> = [];
  if (raw.BYDAY !== undefined) {
    for (const token of raw.BYDAY.split(",").map((t) => t.trim()).filter((t) => t.length > 0)) {
      const m = token.toUpperCase().match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
      if (!m) return { parts: null, problem: `rule has BYDAY=${token}, which is not a weekday` };
      byday.push([m[1] ? Number.parseInt(m[1], 10) : 0, WEEKDAYS.indexOf(m[2] as (typeof WEEKDAYS)[number])]);
    }
  }

  const numbers = (key: string, lo: number, hi: number): number[] | null => {
    if (raw[key] === undefined) return [];
    const out: number[] = [];
    for (const token of raw[key].split(",").map((t) => t.trim()).filter((t) => t.length > 0)) {
      const n = Number.parseInt(token, 10);
      if (!Number.isFinite(n) || n === 0 || Math.abs(n) < lo || Math.abs(n) > hi) return null;
      out.push(n);
    }
    return out;
  };

  const bymonthday = numbers("BYMONTHDAY", 1, 31);
  if (bymonthday === null) return { parts: null, problem: `rule has BYMONTHDAY=${raw.BYMONTHDAY}, which is not a day of the month` };
  const bymonth = numbers("BYMONTH", 1, 12);
  if (bymonth === null) return { parts: null, problem: `rule has BYMONTH=${raw.BYMONTH}, which is not a month` };
  const bysetpos = numbers("BYSETPOS", 1, 366);
  if (bysetpos === null) return { parts: null, problem: `rule has BYSETPOS=${raw.BYSETPOS}, which is not a position` };

  const wkstIndex = raw.WKST === undefined ? 1 : WEEKDAYS.indexOf(raw.WKST.toUpperCase() as (typeof WEEKDAYS)[number]);

  return {
    parts: {
      freq,
      interval,
      count,
      until: raw.UNTIL ?? null,
      byday,
      bymonthday,
      bymonth,
      bysetpos,
      wkst: wkstIndex === -1 ? 1 : wkstIndex,
    },
    problem: null,
  };
}

// Date.UTC is used only to count days and months. UTC has no daylight saving, so it cannot
// introduce the shift this module exists to avoid.

function civilFromIcal(value: string): Civil | null {
  const dt = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  if (dt) {
    return { y: +dt[1], mo: +dt[2], d: +dt[3], hh: +dt[4], mm: +dt[5], ss: +dt[6] };
  }
  const d = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (d) return { y: +d[1], mo: +d[2], d: +d[3], hh: 0, mm: 0, ss: 0 };
  return null;
}

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

function icalFromCivil(c: Civil, dateOnly: boolean): string {
  const day = `${pad(c.y, 4)}${pad(c.mo)}${pad(c.d)}`;
  return dateOnly ? day : `${day}T${pad(c.hh)}${pad(c.mm)}${pad(c.ss)}`;
}

/** ISO-ish `YYYY-MM-DDTHH:MM:SS`, the shape `normaliseInstant` reads. */
function isoFromCivil(c: Civil): string {
  return `${pad(c.y, 4)}-${pad(c.mo)}-${pad(c.d)}T${pad(c.hh)}:${pad(c.mm)}:${pad(c.ss)}`;
}

const msOf = (c: Civil): number => Date.UTC(c.y, c.mo - 1, c.d, c.hh, c.mm, c.ss);

function civilOf(ms: number, template: Civil): Civil {
  const d = new Date(ms);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    hh: template.hh,
    mm: template.mm,
    ss: template.ss,
  };
}

const addDays = (c: Civil, n: number): Civil => civilOf(msOf(c) + n * 86_400_000, c);

/** Add months, clamping to the end of a short month (31 Jan + 1 month = 28 Feb). */
function addMonths(c: Civil, n: number): Civil {
  const total = (c.y * 12 + (c.mo - 1)) + n;
  const y = Math.floor(total / 12);
  const mo = (total % 12) + 1;
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { ...c, y, mo, d: Math.min(c.d, last) };
}

const weekdayOf = (c: Civil): number => new Date(msOf(c)).getUTCDay();
const daysInMonth = (y: number, mo: number): number => new Date(Date.UTC(y, mo, 0)).getUTCDate();

export interface ExpandOptions {
  /** Window start, canonical UTC. Occurrences before this are not returned. */
  from: string;
  /** Window end, canonical UTC, exclusive. */
  to: string;
  /** The zone the wall clock is read in. Null for a value that already carries an offset, or for a
   *  floating value the caller reads as UTC. */
  zone: string | null;
  /** Refuse to return more than this many occurrences. Default 750. */
  cap?: number;
}

export interface Occurrence {
  /** Canonical UTC instant. */
  start: string;
  /** The raw wall clock this came from: the key EXDATE and RECURRENCE-ID match on. */
  civil: string;
}

export interface ExpandResult {
  occurrences: Occurrence[];
  /** True when `cap` stopped the walk. */
  capped: boolean;
  /** Set when the rule could not be expanded. The caller keeps the series as one event. */
  problem: string | null;
}

/** Periods walked before giving up, so a malformed rule cannot spin forever. */
const MAX_PERIODS = 20_000;

/** Every occurrence of `event` inside the window. A non-recurring event returns itself when it
 *  lands in the window, so the caller has one code path for both. */
export function expandSeries(event: IcalEvent, opts: ExpandOptions): ExpandResult {
  const cap = opts.cap ?? 750;
  const dateOnly = event.start.isDate;
  const zone = event.start.isUtc ? "UTC" : (event.start.tzid ?? opts.zone);

  const startCivil = civilFromIcal(event.start.value);
  if (!startCivil) {
    return { occurrences: [], capped: false, problem: `DTSTART "${event.start.value}" is not a date-time` };
  }

  const toInstant = (c: Civil): string | null => {
    try {
      return normaliseInstant(event.start.isUtc ? `${isoFromCivil(c)}Z` : isoFromCivil(c), zone);
    } catch {
      return null;
    }
  };

  const fromMs = Date.parse(opts.from);
  const toMs = Date.parse(opts.to);

  const collect = (civils: Civil[]): Occurrence[] => {
    const out: Occurrence[] = [];
    for (const c of civils) {
      const instant = toInstant(c);
      if (instant === null) continue;
      const ms = Date.parse(instant);
      if (ms >= fromMs && ms < toMs) out.push({ start: instant, civil: icalFromCivil(c, dateOnly) });
    }
    return out;
  };

  // No rule: the event is its own only occurrence, plus any RDATEs.
  if (!event.rrule) {
    const singles = [startCivil, ...rdateCivils(event.rdates)];
    return { occurrences: dedupe(collect(singles)), capped: false, problem: null };
  }

  const { parts, problem } = parseRRule(event.rrule);
  if (!parts) return { occurrences: [], capped: false, problem };

  const untilCivil = parts.until ? civilFromIcal(parts.until) : null;
  if (parts.until && !untilCivil) {
    return { occurrences: [], capped: false, problem: `rule has UNTIL=${parts.until}, which is not a date-time` };
  }
  // UNTIL is in UTC when it carries Z, so compare on the instant. A conversion that fails must
  // refuse, since every comparison against NaN is false.
  let untilMs: number | null = null;
  if (untilCivil) {
    const resolved = parts.until!.endsWith("Z")
      ? normaliseInstant(`${isoFromCivil(untilCivil)}Z`, "UTC")
      : toInstant(untilCivil);
    const parsed = resolved === null ? Number.NaN : Date.parse(resolved);
    if (!Number.isFinite(parsed)) {
      return { occurrences: [], capped: false, problem: `rule has UNTIL=${parts.until}, which could not be read as an instant` };
    }
    untilMs = parsed;
  }

  const excluded = new Set(event.exdates.map((d) => d.value.trim()));

  const kept: Civil[] = [];
  let emitted = 0;
  let capped = false;
  let period = 0;

  outer: while (period < MAX_PERIODS) {
    const set = periodSet(parts, startCivil, period, dateOnly);
    period++;

    if (set.length === 0) {
      // An empty period is normal, a BYMONTH filter skipping eleven months of the year. The window
      // and MAX_PERIODS are what end the walk.
      if (periodStart(parts, startCivil, period) > toMs + 366 * 86_400_000) break;
      continue;
    }

    for (const c of set) {
      const ms = msOf(c);
      if (ms < msOf(startCivil)) continue; // RFC: the series starts at DTSTART.

      const instant = toInstant(c);
      if (instant === null) continue;
      const instantMs = Date.parse(instant);

      if (untilMs !== null && instantMs > untilMs) break outer;

      emitted++;
      if (parts.count !== null && emitted > parts.count) break outer;

      if (!excluded.has(icalFromCivil(c, dateOnly))) {
        if (instantMs >= fromMs && instantMs < toMs) {
          if (kept.length >= cap) {
            capped = true;
            break outer;
          }
          kept.push(c);
        }
      }

      if (instantMs >= toMs && parts.count === null) break outer;
    }

    if (parts.count === null && periodStart(parts, startCivil, period) > toMs) break;
  }

  const withRdates = [...kept, ...rdateCivils(event.rdates).filter((c) => !excluded.has(icalFromCivil(c, dateOnly)))];
  return { occurrences: dedupe(collect(withRdates)), capped, problem: null };
}

function rdateCivils(rdates: IcalDateTime[]): Civil[] {
  const out: Civil[] = [];
  for (const r of rdates) {
    // RDATE may carry a period (`start/end`); only the start is an occurrence.
    const c = civilFromIcal(r.value.split("/")[0]);
    if (c) out.push(c);
  }
  return out;
}

function dedupe(list: Occurrence[]): Occurrence[] {
  const seen = new Set<string>();
  const out: Occurrence[] = [];
  for (const o of list.sort((a, b) => a.start.localeCompare(b.start))) {
    if (seen.has(o.start)) continue;
    seen.add(o.start);
    out.push(o);
  }
  return out;
}

/** The wall-clock ms at which period `n` begins, used only to end the walk. */
function periodStart(parts: RRuleParts, start: Civil, n: number): number {
  const step = parts.interval * n;
  if (parts.freq === "DAILY") return msOf(addDays(start, step));
  if (parts.freq === "WEEKLY") return msOf(addDays(start, step * 7));
  if (parts.freq === "MONTHLY") return msOf(addMonths(start, step));
  return msOf(addMonths(start, step * 12));
}

/** Every candidate in one period, sorted, after BY* expansion, filtering and BYSETPOS. */
function periodSet(parts: RRuleParts, start: Civil, n: number, dateOnly: boolean): Civil[] {
  const step = parts.interval * n;
  let candidates: Civil[] = [];

  if (parts.freq === "DAILY") {
    candidates = [addDays(start, step)];
  } else if (parts.freq === "WEEKLY") {
    // Anchor on the week containing DTSTART, counted from WKST so that
    // INTERVAL=2 means the same pair of weeks a client meant.
    const offsetToWeekStart = (weekdayOf(start) - parts.wkst + 7) % 7;
    const weekStart = addDays(start, -offsetToWeekStart + step * 7);
    const days = parts.byday.length > 0 ? parts.byday.map(([, wd]) => wd) : [weekdayOf(start)];
    candidates = days.map((wd) => addDays(weekStart, (wd - parts.wkst + 7) % 7));
  } else if (parts.freq === "MONTHLY") {
    const anchor = addMonths({ ...start, d: 1 }, step);
    candidates = monthCandidates(parts, anchor, start);
  } else {
    const anchorYear = start.y + step;
    const months = parts.bymonth.length > 0 ? parts.bymonth : [start.mo];
    for (const mo of months) {
      candidates.push(...monthCandidates(parts, { ...start, y: anchorYear, mo, d: 1 }, start));
    }
  }

  if (parts.bymonth.length > 0 && parts.freq !== "YEARLY") {
    candidates = candidates.filter((c) => parts.bymonth.includes(c.mo));
  }
  if (parts.freq === "DAILY") {
    if (parts.byday.length > 0) candidates = candidates.filter((c) => parts.byday.some(([, wd]) => wd === weekdayOf(c)));
    if (parts.bymonthday.length > 0) {
      candidates = candidates.filter((c) => parts.bymonthday.includes(c.d) || parts.bymonthday.includes(c.d - daysInMonth(c.y, c.mo) - 1));
    }
  }

  candidates.sort((a, b) => msOf(a) - msOf(b));

  if (parts.bysetpos.length > 0) {
    const picked: Civil[] = [];
    for (const pos of parts.bysetpos) {
      const idx = pos > 0 ? pos - 1 : candidates.length + pos;
      if (idx >= 0 && idx < candidates.length) picked.push(candidates[idx]);
    }
    candidates = picked.sort((a, b) => msOf(a) - msOf(b));
  }

  void dateOnly;
  return candidates;
}

/** Days within one month selected by BYMONTHDAY or BYDAY, or DTSTART's own day. */
function monthCandidates(parts: RRuleParts, monthAnchor: Civil, start: Civil): Civil[] {
  const { y, mo } = monthAnchor;
  const last = daysInMonth(y, mo);
  const out: Civil[] = [];

  if (parts.bymonthday.length > 0) {
    for (const md of parts.bymonthday) {
      const d = md > 0 ? md : last + md + 1;
      if (d >= 1 && d <= last) out.push({ ...start, y, mo, d });
    }
  }

  if (parts.byday.length > 0) {
    for (const [ordinal, wd] of parts.byday) {
      const matching: number[] = [];
      for (let d = 1; d <= last; d++) {
        if (weekdayOf({ ...start, y, mo, d }) === wd) matching.push(d);
      }
      if (ordinal === 0) {
        for (const d of matching) out.push({ ...start, y, mo, d });
      } else {
        const d = ordinal > 0 ? matching[ordinal - 1] : matching[matching.length + ordinal];
        if (d !== undefined) out.push({ ...start, y, mo, d });
      }
    }
  }

  if (out.length === 0 && parts.bymonthday.length === 0 && parts.byday.length === 0) {
    // Neither given: the day of the month DTSTART fell on, clamped short months.
    out.push({ ...start, y, mo, d: Math.min(start.d, last) });
  }

  return out;
}
