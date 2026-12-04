// An instant as one shape, toISOString()'s, from an iCalendar date-time: one that carries its own offset as it is, and a
// wall clock with no offset read in the zone it names.

/** Throws when a zone is not one Intl knows by its IANA name. */
export function validateTimezone(tz: string): void {
  if (!tz || tz.trim().length === 0) throw new Error("Timezone is required but was empty");
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
  } catch {
    throw new Error(`Invalid timezone: "${tz}", expected an IANA name such as "Europe/London"`);
  }
}

/** Ends with Z or a numeric offset from UTC, such as +01:00 or -0500. */
const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/;

/** The zone's wall clock's parts at an instant. */
function partsAt(ms: number, zone: string): Record<string, string> {
  const dtf = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  return Object.fromEntries(dtf.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}

/** How far the zone is ahead of UTC at an instant, to the second. */
function offsetMsAt(ms: number, zone: string): number {
  const p = partsAt(ms, zone);
  // en-GB gives midnight as hour 24.
  const wallUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return wallUtc - Math.floor(ms / 1000) * 1000;
}

/** The zone's wall clock at an instant, as a wall clock with no offset is written. */
function wallAt(ms: number, zone: string): string {
  const p = partsAt(ms, zone);
  return `${p.year}-${p.month}-${p.day}T${String(+p.hour % 24).padStart(2, "0")}:${p.minute}:${p.second}`;
}

/** An ISO 8601 date-time as toISOString() gives it. A wall clock with no offset is read in zone; a wall clock a change
 * of the clocks skips or repeats is read as the earlier instant that shows it, or, when none does, the later one. */
export function normaliseInstant(raw: string, zone: string | null): string {
  const trimmed = raw.trim();
  if (HAS_ZONE.test(trimmed)) {
    const ms = Date.parse(trimmed);
    if (Number.isNaN(ms)) throw new Error(`Unparseable instant: "${raw}"`);
    return new Date(ms).toISOString();
  }
  if (!zone) throw new Error(`Instant "${raw}" carries no offset and no zone to read it in`);
  validateTimezone(zone);
  const naive = Date.parse(`${trimmed}Z`);
  if (Number.isNaN(naive)) throw new Error(`Unparseable instant: "${raw}"`);
  const DAY_MS = 86_400_000;
  const before = naive - offsetMsAt(naive - DAY_MS, zone);
  const after = naive - offsetMsAt(naive + DAY_MS, zone);
  const valid = [before, after].filter((ms) => wallAt(ms, zone) === trimmed);
  return new Date(valid.length > 0 ? Math.min(...valid) : Math.max(before, after)).toISOString();
}
