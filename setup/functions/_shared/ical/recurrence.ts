import { normaliseInstant, wallAt } from "./instant.ts";
import type { IcalDateTime, IcalEvent } from "./parse.ts";

interface Civil {
  y: number;
  mo: number;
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
  until: string | null;
  byday: Array<[number, number]>;
  bymonthday: number[];
  bymonth: number[];
  bysetpos: number[];
  wkst: number;
}

export interface RRuleParseResult {
  parts: RRuleParts | null;
  problem: string | null;
}

const UNSUPPORTED = ["BYHOUR", "BYMINUTE", "BYSECOND", "BYWEEKNO", "BYYEARDAY"];

const RULE_MOST = 2_000;

export function parseRRule(value: string): RRuleParseResult {
  if (value.length > RULE_MOST) return { parts: null, problem: `rule is longer than ${RULE_MOST} characters` };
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
      const nth = m[1] ? Number.parseInt(m[1], 10) : 0, weekday = WEEKDAYS.indexOf(m[2] as (typeof WEEKDAYS)[number]);
      if (Math.abs(nth) > 53) return { parts: null, problem: `rule has BYDAY=${token}, which is not a week of the year` };
      if (!byday.some(([n, w]) => n === nth && w === weekday)) byday.push([nth, weekday]);
    }
  }

  const numbers = (key: string, lo: number, hi: number): number[] | null => {
    if (raw[key] === undefined) return [];
    const out: number[] = [];
    for (const token of raw[key].split(",").map((t) => t.trim()).filter((t) => t.length > 0)) {
      const n = Number.parseInt(token, 10);
      if (!Number.isFinite(n) || n === 0 || Math.abs(n) < lo || Math.abs(n) > hi) return null;
      if (!out.includes(n)) out.push(n);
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


export function ruleProblem(rule: string): string | null {
  const { parts, problem } = parseRRule(rule);
  if (!parts) return problem;
  const until = parts.until === null ? null : civilFromIcal(parts.until);
  return parts.until !== null && (until === null || Number.isNaN(Date.parse(`${isoFromCivil(until)}Z`))) ? `rule has UNTIL=${parts.until}, which is not a date or a date and time` : null;
}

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
  from: string;
  to: string;
  zone: string | null;
  cap?: number;
  deadline?: number;
  work?: { left: number };
}

export interface Occurrence {
  start: string;
  civil: string;
}

export interface ExpandResult {
  occurrences: Occurrence[];
  capped: boolean;
  problem: string | null;
}

const MAX_PERIODS = 20_000;
const MAX_CANDIDATES = 20_000;
const TOO_MUCH = "it has more dates to work through than this reader allows";
export const SPENT = "the events before it took all the work one answer allows";
const WIDEST_OFFSET_MS = 2 * 86_400_000;

export function expandSeries(event: IcalEvent, opts: ExpandOptions): ExpandResult {
  const cap = opts.cap ?? 750;
  if (opts.work) {
    if (opts.work.left <= 0) return { occurrences: [], capped: false, problem: SPENT };
    opts.work.left -= 1 + event.rdates.length + event.exdates.length;
  }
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

  const excluded = new Set(event.exdates.map((d) => civilOfDate(d, event, opts.zone)));
  const extras = event.rdates.flatMap((d) => civilIn(d, event, opts.zone) ?? []);
  const at = (c: Civil | null): number => {
    const instant = c ? toInstant(c) : null;
    return instant === null ? NaN : Date.parse(instant);
  };
  const excludedAt = new Set(dateOnly ? [] : event.exdates.map((d) => at(civilIn(d, event, opts.zone))));
  const included = (c: Civil) => !excluded.has(icalFromCivil(c, dateOnly)) && !(excludedAt.size && excludedAt.has(at(c)));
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

  if (!event.rrule) {
    const singles = [startCivil, ...extras].filter(included);
    return { occurrences: dedupe(collect(singles)), capped: false, problem: null };
  }

  const { parts, problem } = parseRRule(event.rrule);
  if (!parts) return { occurrences: [], capped: false, problem };

  const untilCivil = parts.until ? civilFromIcal(parts.until) : null;
  if (parts.until && !untilCivil) {
    return { occurrences: [], capped: false, problem: `rule has UNTIL=${parts.until}, which is not a date-time` };
  }
  let untilMs: number | null = null;
  if (untilCivil) {
    const resolved = parts.until!.endsWith("Z")
      ? normaliseInstant(`${isoFromCivil(untilCivil)}Z`, "UTC")
      : toInstant(parts.until!.includes("T") || dateOnly ? untilCivil : { ...untilCivil, hh: 23, mm: 59, ss: 59 });
    const parsed = resolved === null ? Number.NaN : Date.parse(resolved);
    if (!Number.isFinite(parsed)) {
      return { occurrences: [], capped: false, problem: `rule has UNTIL=${parts.until}, which could not be read as an instant` };
    }
    untilMs = parsed;
  }

  const kept: Civil[] = [];
  let emitted = 0;
  let capped = false;
  const first = parts.count === null ? periodBefore(parts, startCivil, fromMs - WIDEST_OFFSET_MS) : 0;
  let period = first;
  let worked = 0;
  const months = parts.freq === "YEARLY" ? Math.max(1, parts.bymonth.length) : parts.freq === "MONTHLY" ? 1 : 0;
  const periodCost = Math.max(1, months * Math.max(4, parts.byday.length + parts.bymonthday.length));

  outer: while (period - first < MAX_PERIODS) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) return { occurrences: [], capped: false, problem: "working it out took too long" };
    const { set, made } = periodSet(parts, startCivil, period, dateOnly);
    const cost = Math.max(made, set.length, periodCost);
    worked += cost;
    if (opts.work && (opts.work.left -= cost) < 0) return { occurrences: [], capped: false, problem: SPENT };
    if (worked > MAX_CANDIDATES) return { occurrences: [], capped: false, problem: TOO_MUCH };
    period++;

    if (set.length === 0) {
      if (periodStart(parts, startCivil, period) > toMs + 366 * 86_400_000) break;
      continue;
    }

    for (const c of set) {
      const ms = msOf(c);
      if (ms < msOf(startCivil)) continue;
      if (ms >= toMs + WIDEST_OFFSET_MS) break outer;
      if (ms < fromMs - WIDEST_OFFSET_MS) {
        emitted++;
        if (parts.count !== null && emitted > parts.count) break outer;
        continue;
      }

      const instant = toInstant(c);
      if (instant === null) continue;
      const instantMs = Date.parse(instant);

      if (untilMs !== null && instantMs > untilMs) break outer;

      emitted++;
      if (parts.count !== null && emitted > parts.count) break outer;

      if (included(c)) {
        if (instantMs >= fromMs && instantMs < toMs) {
          if (kept.length >= cap) {
            capped = true;
            break outer;
          }
          kept.push(c);
        }
      }

      if (instantMs >= toMs) break outer;
    }
  }

  const withRdates = [...kept, ...extras.filter(included)];
  return { occurrences: dedupe(collect(withRdates)), capped, problem: null };
}

function civilIn(d: IcalDateTime, event: IcalEvent, zone: string | null): Civil | null {
  const value = d.value.trim().split("/")[0];
  const civil = civilFromIcal(value);
  if (!civil || !value.includes("T") || event.start.isDate) return civil;
  const own = event.start.isUtc ? "UTC" : (event.start.tzid ?? zone);
  const given = value.endsWith("Z") ? "UTC" : (d.tzid ?? own);
  if (own === null || given === own) return civil;
  try {
    return civilFromIcal(wallAt(Date.parse(normaliseInstant(isoFromCivil(civil), given)), own).replace(/[-:]/g, ""));
  } catch {
    return civil;
  }
}

export function civilOfDate(d: IcalDateTime, event: IcalEvent, zone: string | null): string {
  const civil = civilIn(d, event, zone);
  return civil ? icalFromCivil(civil, event.start.isDate) : d.value;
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

function periodStart(parts: RRuleParts, start: Civil, n: number): number {
  const step = parts.interval * n;
  if (parts.freq === "DAILY") return msOf(addDays(start, step));
  if (parts.freq === "WEEKLY") return msOf(addDays(start, step * 7));
  if (parts.freq === "MONTHLY") return msOf(addMonths(start, step));
  return msOf(addMonths(start, step * 12));
}

function periodBefore(parts: RRuleParts, start: Civil, ms: number): number {
  const target = civilOf(ms, start);
  const months = (target.y - start.y) * 12 + target.mo - start.mo;
  const days = Math.floor((ms - msOf(start)) / 86_400_000);
  const units = parts.freq === "DAILY" ? days : parts.freq === "WEEKLY" ? days / 7 : parts.freq === "MONTHLY" ? months : target.y - start.y;
  return Math.max(0, Math.floor(units / parts.interval) - 1);
}

function periodSet(parts: RRuleParts, start: Civil, n: number, dateOnly: boolean): { set: Civil[]; made: number } {
  const step = parts.interval * n;
  let candidates: Civil[] = [];

  if (parts.freq === "DAILY") {
    candidates = [addDays(start, step)];
  } else if (parts.freq === "WEEKLY") {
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

  const made = candidates.length;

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
  return { set: candidates, made };
}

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
    const named = parts.bymonthday.length > 0 ? new Set(out.splice(0).map((c) => c.d)) : null;
    const firstWeekday = weekdayOf({ ...start, y, mo, d: 1 });
    for (const [ordinal, wd] of parts.byday) {
      const matching: number[] = [];
      for (let d = 1 + (wd - firstWeekday + 7) % 7; d <= last; d += 7) matching.push(d);
      if (ordinal === 0) {
        for (const d of matching) if (named === null || named.has(d)) out.push({ ...start, y, mo, d });
      } else {
        const d = ordinal > 0 ? matching[ordinal - 1] : matching[matching.length + ordinal];
        if (d !== undefined && (named === null || named.has(d))) out.push({ ...start, y, mo, d });
      }
    }
  }

  if (out.length === 0 && parts.bymonthday.length === 0 && parts.byday.length === 0) {
    out.push({ ...start, y, mo, d: Math.min(start.d, last) });
  }

  return out;
}
