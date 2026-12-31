const clocks = new Map<string, Intl.DateTimeFormat>();

export function validateTimezone(tz: string): void {
  if (!tz || tz.trim().length === 0) throw new Error("Timezone is required but was empty");
  if (clocks.has(tz)) return;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
  } catch {
    throw new Error(`Invalid timezone: "${tz}", expected an IANA name such as "Europe/London"`);
  }
}

const HAS_ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/;

function partsAt(ms: number, zone: string): Record<string, string> {
  let dtf = clocks.get(zone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    clocks.set(zone, dtf);
  }
  return Object.fromEntries(dtf.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}

function offsetMsAt(ms: number, zone: string): number {
  const p = partsAt(ms, zone);
  const wallUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return wallUtc - Math.floor(ms / 1000) * 1000;
}

export function wallAt(ms: number, zone: string): string {
  const p = partsAt(ms, zone);
  return `${p.year}-${p.month}-${p.day}T${String(+p.hour % 24).padStart(2, "0")}:${p.minute}:${p.second}`;
}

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
