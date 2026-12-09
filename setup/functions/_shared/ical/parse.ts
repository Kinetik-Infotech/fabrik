// An iCalendar feed's events, as RFC 5545 writes them: each event's properties, with its dates as written and the zone
// to read them in. Nothing is turned into UTC here: a repeating event repeats in its own wall clock, so recurrence.ts
// expands it in that clock and turns each occurrence into an instant.

/** One `KEY;PARAM=V:value` line, with its parameters kept. */
export interface IcalProperty {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** The raw RFC 5545 form, unconverted, plus the zone to read it in. */
export interface IcalDateTime {
  value: string;
  /** TZID parameter, or null for a floating or UTC value. */
  tzid: string | null;
  /** True when the value carried VALUE=DATE, which is an all-day event. */
  isDate: boolean;
  /** True when the value ends in `Z` and is therefore already UTC. */
  isUtc: boolean;
}

/** A guest or the person who called the event. Attendees are more common in a real feed than
 * summaries, so dropping them thins every view of an event. */
export interface IcalAttendee {
  /** The CN parameter. Google puts an email here when it has no display name. */
  name: string | null;
  /** Lowercased, from the `mailto:` value. Null for a room or a resource. */
  email: string | null;
  /** `ACCEPTED` / `DECLINED` / `TENTATIVE` / `NEEDS-ACTION`, uppercased. */
  status: string | null;
  /** `REQ-PARTICIPANT`, `OPT-PARTICIPANT`, `CHAIR`, uppercased. */
  role: string | null;
  /** The RSVP parameter: true when the organiser asks for a reply. Null when it isn't given. */
  rsvp: boolean | null;
}

/** A reminder inside an event: what it does and when, as RFC 5545 writes the trigger, such as -PT15M. */
export interface IcalAlarm {
  action: string;
  trigger: string;
  description: string | null;
}

export interface IcalEvent {
  /** RFC 5545 requires UID. An event without one is reported, not invented. */
  uid: string;
  summary: string;
  description: string | null;
  location: string | null;
  start: IcalDateTime;
  /** Null when the event carried DURATION instead, or neither. */
  end: IcalDateTime | null;
  /** RFC 5545 DURATION, raw (`PT1H`, `P1D`). Null when DTEND was given. */
  duration: string | null;
  allDay: boolean;
  /** The RRULE value, unexpanded. `recurrence.ts` owns expansion. */
  rrule: string | null;
  /** Occurrences removed from the series, such as skipping one week. */
  exdates: IcalDateTime[];
  /** Extra occurrences bolted onto the series. */
  rdates: IcalDateTime[];
  /** Set when this event overrides one occurrence of a series sharing its UID. Null on a plain
   *  event and on the series master. */
  recurrenceId: IcalDateTime | null;
  /** `CONFIRMED` / `TENTATIVE` / `CANCELLED`, uppercased, or null. */
  status: string | null;
  /** The event does not consume time. Birthdays and holidays arrive this way, and treating them
   *  as busy blacks out whole days. */
  transparent: boolean;
  /** SEQUENCE, for picking the later of two versions of one occurrence. */
  sequence: number;
  /** Everyone invited, in the order the feed listed them. */
  attendees: IcalAttendee[];
  /** Whoever called the meeting. Null on an event with no organiser. */
  organiser: IcalAttendee | null;
  /** Not an RFC 5545 property. Google, Outlook and RFC 7986 each name it differently, and all
   *  three are read. */
  conferenceUrl: string | null;
  /** The URL property, the event's own page. */
  url: string | null;
  /** CATEGORIES, every word of every line. */
  categories: string[];
  /** Each VALARM inside the event. */
  alarms: IcalAlarm[];
  /** CREATED, LAST-MODIFIED and DTSTAMP, as written, or null. */
  created: string | null;
  lastModified: string | null;
  stamp: string | null;
}

export interface IcalParseResult {
  events: IcalEvent[];
  /** The calendar's METHOD, such as REQUEST or REPLY, uppercased, or null for a plain calendar. */
  method: string | null;
  /** X-WR-CALNAME and X-WR-TIMEZONE, which Google, Apple and Outlook write for a calendar's name and zone. */
  name: string | null;
  zone: string | null;
  /** Never thrown: one malformed event must not cost the others, and a feed that half-parses must
   *  not look like a free week. */
  problems: string[];
}

/** The break and the single whitespace both go. Removing only the break leaves a stray space
 * inside the value, which corrupts a folded URL. */
function unfold(text: string): string {
  return text.replace(/\r\n[ \t]|\n[ \t]|\r[ \t]/g, "");
}

/** RFC 5545 §3.3.11 TEXT escaping, reversed. */
function unescapeText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    i++;
    if (next === "n" || next === "N") out += "\n";
    else if (next === "\\" || next === ";" || next === "," || next === '"') out += next;
    else if (next === undefined) out += "\\";
    else out += next;
  }
  return out;
}

/** The colon that ends the name section is the first one outside a quoted parameter: a quoted
 * value may legally contain one. */
export function parseLine(line: string): IcalProperty | null {
  let inQuotes = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon === -1) return null;

  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);

  // Parameters are separated by `;`, again not inside quotes.
  const parts: string[] = [];
  let current = "";
  inQuotes = false;
  for (const ch of head) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ";" && !inQuotes) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);

  const name = (parts.shift() ?? "").trim().toUpperCase();
  if (name.length === 0) return null;

  const params: Record<string, string> = {};
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    params[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim();
  }

  return { name, params, value };
}

/** CN is often the email again rather than a display name, so the name is kept verbatim and
 * what to show is left to whoever shows it. */
export function toAttendee(prop: IcalProperty): IcalAttendee {
  const value = prop.value.trim();
  const email = /^mailto:/i.test(value) ? value.slice(7).trim().toLowerCase() || null : null;
  const name = prop.params.CN ? unescapeText(prop.params.CN).trim() || null : null;
  return {
    name,
    email,
    status: prop.params.PARTSTAT?.trim().toUpperCase() ?? null,
    role: prop.params.ROLE?.trim().toUpperCase() ?? null,
    rsvp: prop.params.RSVP === undefined ? null : prop.params.RSVP.trim().toUpperCase() === "TRUE",
  };
}

function toDateTime(prop: IcalProperty, raw: string): IcalDateTime {
  const value = raw.trim();
  return {
    value,
    tzid: prop.params.TZID ?? null,
    isDate: (prop.params.VALUE ?? "").toUpperCase() === "DATE" || /^\d{8}$/.test(value),
    isUtc: value.endsWith("Z"),
  };
}

/** Every failure lands in problems, never in silence: an empty calendar and a free week are the
 * same picture. */
export function parseIcal(text: string): IcalParseResult {
  const events: IcalEvent[] = [];
  const problems: string[] = [];

  if (text.trim().length === 0) {
    problems.push("the feed returned an empty body");
    return { events, problems, method: null, name: null, zone: null };
  }

  const lines = unfold(text).split(/\r\n|\n|\r/);

  if (!lines.some((l) => l.trim().toUpperCase() === "BEGIN:VCALENDAR")) {
    // The common cause is an HTML login page at the feed URL, which is what a revoked address looks
    // like. Say which, rather than reporting an empty calendar.
    const looksLikeHtml = /^\s*<(?:!doctype|html)/i.test(text);
    problems.push(
      looksLikeHtml
        ? "the feed returned a web page, not a calendar: the address may have been revoked"
        : "the feed is not iCalendar: no BEGIN:VCALENDAR",
    );
    return { events, problems, method: null, name: null, zone: null };
  }

  let inEvent = false;
  let nested = 0;
  let props: IcalProperty[] = [];
  // The VALARM being read, or null, and each one read in the event so far.
  let alarm: IcalProperty[] | null = null;
  let alarms: IcalProperty[][] = [];
  // Inside a VTIMEZONE or another component outside any event, whose properties are not the calendar's.
  let outside = 0;
  let method: string | null = null, name: string | null = null, zone: string | null = null;
  let index = 0;
  let closed = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const upper = line.toUpperCase();

    if (upper === "BEGIN:VEVENT") {
      inEvent = true;
      nested = 0;
      props = [];
      alarm = null;
      alarms = [];
      index++;
      continue;
    }

    if (inEvent) {
      // VALARM and an inline VTIMEZONE nest inside an event. Their properties are not the event's.
      if (upper.startsWith("BEGIN:")) {
        nested++;
        if (nested === 1 && upper === "BEGIN:VALARM") alarm = [];
        continue;
      }
      if (upper.startsWith("END:") && upper !== "END:VEVENT") {
        if (nested === 1 && alarm) {
          alarms.push(alarm);
          alarm = null;
        }
        if (nested > 0) nested--;
        continue;
      }
      if (upper === "END:VEVENT") {
        inEvent = false;
        const built = buildEvent(props, index, problems, alarms);
        if (built) events.push(built);
        props = [];
        continue;
      }
      if (nested > 0) {
        const inner = nested === 1 && alarm ? parseLine(line) : null;
        if (inner) alarm!.push(inner);
        continue;
      }

      const prop = parseLine(line);
      if (prop) props.push(prop);
      else problems.push(`event ${index}: a line with no colon was skipped`);
      continue;
    }

    if (upper === "END:VCALENDAR") closed = true;
    else if (upper.startsWith("BEGIN:") && upper !== "BEGIN:VCALENDAR") outside++;
    else if (upper.startsWith("END:")) outside = Math.max(0, outside - 1);
    else if (outside === 0) {
      const prop = parseLine(line);
      if (prop?.name === "METHOD") method = prop.value.trim().toUpperCase() || null;
      else if (prop?.name === "X-WR-CALNAME") name = unescapeText(prop.value).trim() || null;
      else if (prop?.name === "X-WR-TIMEZONE") zone = prop.value.trim() || null;
    }
  }

  if (inEvent) problems.push(`event ${index}: the file ended inside it, so the feed is cut short`);
  if (!closed) problems.push("the feed has no END:VCALENDAR, so it may be cut short");

  return { events, problems, method, name, zone };
}

function buildEvent(
  props: IcalProperty[],
  index: number,
  problems: string[],
  alarms: IcalProperty[][] = [],
): IcalEvent | null {
  const first = (name: string): IcalProperty | undefined => props.find((p) => p.name === name);
  const all = (name: string): IcalProperty[] => props.filter((p) => p.name === name);

  const uidProp = first("UID");
  const startProp = first("DTSTART");

  // A series is keyed on UID and an occurrence on UID plus RECURRENCE-ID. With no UID a re-ingest
  // duplicates rather than updates.
  if (!uidProp || uidProp.value.trim().length === 0) {
    problems.push(`event ${index}: no UID, so it was skipped`);
    return null;
  }
  if (!startProp || startProp.value.trim().length === 0) {
    problems.push(`event ${index} (${uidProp.value.trim()}): no DTSTART, so it was skipped`);
    return null;
  }

  const start = toDateTime(startProp, startProp.value);
  const endProp = first("DTEND");
  const durationProp = first("DURATION");
  const recurrenceIdProp = first("RECURRENCE-ID");

  // These may repeat, and each line may itself hold a comma-separated list. Both have to be
  // flattened or skipping three weeks loses two.
  const spread = (name: string): IcalDateTime[] =>
    all(name).flatMap((p) =>
      p.value
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v.length > 0)
        .map((v) => toDateTime(p, v)),
    );

  const sequenceRaw = first("SEQUENCE")?.value.trim() ?? "0";
  const sequence = Number.parseInt(sequenceRaw, 10);

  return {
    uid: uidProp.value.trim(),
    summary: unescapeText(first("SUMMARY")?.value ?? "").trim(),
    description: first("DESCRIPTION") ? unescapeText(first("DESCRIPTION")!.value) : null,
    location: first("LOCATION") ? unescapeText(first("LOCATION")!.value).trim() : null,
    start,
    end: endProp ? toDateTime(endProp, endProp.value) : null,
    duration: durationProp ? durationProp.value.trim() : null,
    allDay: start.isDate,
    rrule: first("RRULE")?.value.trim() ?? null,
    exdates: spread("EXDATE"),
    rdates: spread("RDATE"),
    recurrenceId: recurrenceIdProp ? toDateTime(recurrenceIdProp, recurrenceIdProp.value) : null,
    status: first("STATUS")?.value.trim().toUpperCase() ?? null,
    transparent: (first("TRANSP")?.value.trim().toUpperCase() ?? "OPAQUE") === "TRANSPARENT",
    sequence: Number.isFinite(sequence) ? sequence : 0,
    attendees: all("ATTENDEE").map(toAttendee),
    organiser: uniqueOrganiser(all("ORGANIZER")),
    conferenceUrl: conferenceOf(props),
    url: /^https?:\/\//i.test(first("URL")?.value.trim() ?? "") ? first("URL")!.value.trim() : null,
    categories: all("CATEGORIES").flatMap((p) => splitText(p.value)).map((c) => c.trim()).filter((c) => c.length > 0),
    alarms: alarms.flatMap((a) => {
      const trigger = a.find((p) => p.name === "TRIGGER")?.value.trim();
      if (!trigger) return [];
      const description = a.find((p) => p.name === "DESCRIPTION");
      return [{
        action: (a.find((p) => p.name === "ACTION")?.value.trim() || "DISPLAY").toUpperCase(),
        trigger: trigger.toUpperCase(),
        description: description ? unescapeText(description.value).trim() || null : null,
      }];
    }),
    created: first("CREATED")?.value.trim() || null,
    lastModified: first("LAST-MODIFIED")?.value.trim() || null,
    stamp: first("DTSTAMP")?.value.trim() || null,
  };
}

/** A TEXT list, split on the commas RFC 5545 doesn't escape, each value unescaped. */
function splitText(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      current += raw[i] + raw[i + 1];
      i++;
    } else if (raw[i] === ",") {
      out.push(unescapeText(current));
      current = "";
    } else current += raw[i];
  }
  out.push(unescapeText(current));
  return out;
}

/** The organiser, or null. A second one is ignored rather than guessed between. */
function uniqueOrganiser(props: IcalProperty[]): IcalAttendee | null {
  return props.length === 0 ? null : toAttendee(props[0]);
}

/** Ordered by what real feeds carry, not by what the specification prefers: neither provider
 * writes the standard property yet. */
function conferenceOf(props: IcalProperty[]): string | null {
  for (const name of ["X-GOOGLE-CONFERENCE", "X-MICROSOFT-SKYPETEAMSMEETINGURL", "CONFERENCE"]) {
    const found = props.find((p) => p.name === name);
    const value = found?.value.trim();
    if (value && /^https?:\/\//i.test(value)) return value;
  }
  return null;
}
