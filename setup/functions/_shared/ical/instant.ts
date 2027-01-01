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

const OTHER_NAMES: Record<string, string> = {
  "AUS Central Standard Time": "Australia/Darwin", "AUS Eastern Standard Time": "Australia/Sydney", "Alaskan Standard Time": "America/Anchorage",
  "Arab Standard Time": "Asia/Riyadh", "Arabian Standard Time": "Asia/Dubai", "Argentina Standard Time": "America/Buenos_Aires", "Atlantic Standard Time": "America/Halifax",
  "Canada Central Standard Time": "America/Regina", "Cen. Australia Standard Time": "Australia/Adelaide", "Central America Standard Time": "America/Guatemala",
  "Central Europe Standard Time": "Europe/Budapest", "Central European Standard Time": "Europe/Warsaw", "Central Standard Time": "America/Chicago",
  "Central Standard Time (Mexico)": "America/Mexico_City", "China Standard Time": "Asia/Shanghai", "E. Africa Standard Time": "Africa/Nairobi",
  "E. Australia Standard Time": "Australia/Brisbane", "E. Europe Standard Time": "Europe/Chisinau", "E. South America Standard Time": "America/Sao_Paulo",
  "Eastern Standard Time": "America/New_York", "Egypt Standard Time": "Africa/Cairo", "FLE Standard Time": "Europe/Kiev", "GMT Standard Time": "Europe/London",
  "GTB Standard Time": "Europe/Bucharest", "Greenwich Standard Time": "Atlantic/Reykjavik", "Hawaiian Standard Time": "Pacific/Honolulu", "India Standard Time": "Asia/Calcutta",
  "Israel Standard Time": "Asia/Jerusalem", "Korea Standard Time": "Asia/Seoul", "Morocco Standard Time": "Africa/Casablanca", "Mountain Standard Time": "America/Denver",
  "New Zealand Standard Time": "Pacific/Auckland", "Pacific Standard Time": "America/Los_Angeles", "Pakistan Standard Time": "Asia/Karachi", "Romance Standard Time": "Europe/Paris",
  "Russian Standard Time": "Europe/Moscow", "SA Pacific Standard Time": "America/Bogota", "SE Asia Standard Time": "Asia/Bangkok", "Singapore Standard Time": "Asia/Singapore",
  "South Africa Standard Time": "Africa/Johannesburg", "Taipei Standard Time": "Asia/Taipei", "Tokyo Standard Time": "Asia/Tokyo", "Turkey Standard Time": "Europe/Istanbul",
  "US Eastern Standard Time": "America/Indianapolis", "US Mountain Standard Time": "America/Phoenix", "UTC": "UTC", "W. Australia Standard Time": "Australia/Perth",
  "W. Central Africa Standard Time": "Africa/Lagos", "W. Europe Standard Time": "Europe/Berlin", "West Asia Standard Time": "Asia/Tashkent",
  "CET": "Europe/Brussels", "MET": "Europe/Brussels", "EET": "Europe/Athens", "WET": "Europe/Lisbon", "EST": "America/Panama", "MST": "America/Phoenix", "HST": "Pacific/Honolulu",
  "EST5EDT": "America/New_York", "CST6CDT": "America/Chicago", "MST7MDT": "America/Denver", "PST8PDT": "America/Los_Angeles", "Etc/UTC": "UTC", "Etc/GMT": "UTC", "GMT": "UTC", "Z": "UTC",
};
const AREA = /(?:^|\/)([A-Z][A-Za-z_]*(?:\/[A-Z][A-Za-z_-]*){1,2}|Etc\/GMT(?:\+(?:\d|1[0-2])|-(?:\d|1[0-4])))$/;
const zones = new Map<string, string | null>();

export function zoneNamed(name: string | null | undefined): string | null {
  const given = (name ?? "").trim();
  if (!given) return null;
  let known = zones.get(given);
  if (known === undefined) {
    known = Object.hasOwn(OTHER_NAMES, given) ? OTHER_NAMES[given] : null;
    for (const tried of known ? [] : [given, AREA.exec(given)?.[1]]) {
      if (!tried || !AREA.test(`/${tried}`) || tried.length > 64) continue;
      try { new Intl.DateTimeFormat("en-GB", { timeZone: tried }); known = tried; break; } catch { continue; }
    }
    if (zones.size < 1000) zones.set(given, known);
  }
  return known;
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

function exactOffset(ms: number, zone: string): number {
  const p = partsAt(ms, zone);
  const wallUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return wallUtc - Math.floor(ms / 1000) * 1000;
}

const DAY_MS = 86_400_000;
const daysOffsets = new Map<string, number | null>();

export function offsetMsAt(ms: number, zone: string): number {
  const day = Math.floor(ms / DAY_MS), key = `${zone}|${day}`;
  let all = daysOffsets.get(key);
  if (all === undefined) {
    const start = exactOffset(day * DAY_MS, zone);
    all = start === exactOffset((day + 1) * DAY_MS, zone) ? start : null;
    if (daysOffsets.size >= 20_000) daysOffsets.clear();
    daysOffsets.set(key, all);
  }
  return all ?? exactOffset(ms, zone);
}

export function wallAt(ms: number, zone: string): string {
  return new Date(Math.floor(ms / 1000) * 1000 + offsetMsAt(ms, zone)).toISOString().slice(0, 19);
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
  const before = naive - offsetMsAt(naive - DAY_MS, zone);
  const after = naive - offsetMsAt(naive + DAY_MS, zone);
  const valid = [before, after].filter((ms) => wallAt(ms, zone) === trimmed);
  return new Date(valid.length > 0 ? Math.min(...valid) : Math.max(before, after)).toISOString();
}
