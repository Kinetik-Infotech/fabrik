// The checks a mailbox's check makes on each inbox message before it saves anything, from the message's headers, its
// flags, its addresses and its HTML. A message is suspect when:
//
// - the topmost Authentication-Results header, the one the receiving server added, gives dmarc=fail, or spf=fail with
//   no dkim=pass. Lower Authentication-Results headers are passed over: a sender can write them (RFC 8601, section 5);
// - the server marked it spam: the $Junk or Junk flag, or X-Spam-Flag: YES;
// - its Reply-To domain differs from its From domain, and neither is a domain the person has written to from this
//   mailbox's Sent folder. Until the mailbox has written to anyone, this check is not made;
// - its From domain is within two letters, or one look-alike character, of a domain the person has written to,
//   without being that domain;
// - an HTML link's visible text is a web address on a different domain from the link's target.
//
// A message with none of these headers is not suspect for lacking them. Each reason is one plain sentence that names no
// web address of the message's own, since the card that shows it shows none.

import he from "npm:he@1.2.0";

/** Which check found a message suspect. spam is the server's own mark. */
export type SuspectCheck = "authentication" | "spam" | "reply_to" | "look_alike" | "link";
export type SuspectReason = { check: SuspectCheck; why: string };

/** What the checks read of one message. headers are in the message's order, the topmost first, each key in lower case
 * and each value unfolded. */
export type MailFacts = {
  headers: { key: string; value: string }[];
  flags?: Iterable<string> | null;
  from?: string | null;
  replyTo?: (string | null | undefined)[] | null;
  html?: string | null;
};

// The public suffixes of two labels that a business's domain is often under, so that its own name is the third label.
const TWO_LABEL = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "com.au", "net.au", "org.au", "co.nz", "org.nz", "co.za", "com.br",
  "co.jp", "co.in", "com.sg", "com.cn", "co.kr", "com.mx", "com.hk", "com.tr", "co.il", "com.ar", "com.my",
]);

/** A domain in lower case, its trailing dot taken off and an internationalised one written in its own letters. */
export function cleanDomain(domain: string): string {
  const d = String(domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  return d.includes("xn--") ? domainToUnicode(d) : d;
}
/** punycode's labels in their own letters, as RFC 3492 decodes them. A label that does not decode is kept as written. */
function domainToUnicode(d: string): string {
  return d.split(".").map((label) => label.startsWith("xn--") ? decodePunycode(label.slice(4)) ?? label : label).join(".");
}
function decodePunycode(input: string): string | null {
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  const out: number[] = [];
  const at = input.lastIndexOf("-");
  for (let j = 0; j < Math.max(0, at); j++) out.push(input.charCodeAt(j));
  let n = 128, i = 0, bias = 72;
  for (let idx = at > 0 ? at + 1 : 0; idx < input.length;) {
    const oldi = i;
    for (let w = 1, k = base; ; k += base) {
      if (idx >= input.length) return null;
      const c = input.charCodeAt(idx++);
      // A letter or a digit, as RFC 3492 reads them; anything else ends the decoding.
      const digit = c >= 48 && c <= 57 ? c - 22 : c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 97 : base;
      if (digit >= base) return null;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const len = out.length + 1;
    let delta = i - oldi;
    delta = oldi === 0 ? Math.floor(delta / damp) : delta >> 1;
    delta += Math.floor(delta / len);
    let k = 0;
    for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
    bias = Math.floor(k + ((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / len);
    i %= len;
    // A label that decodes past the last code point, or to a surrogate, is no domain's: it is kept as written.
    if (n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}

/** The domain of an address, such as example.com for "Ann <ann@example.com>", or null. */
export function domainOf(address: string | null | undefined): string | null {
  const m = /@([^@\s<>()"',;]+)\s*>?\s*$/.exec(String(address ?? "").trim());
  return m ? cleanDomain(m[1]) : null;
}

/** The part of a domain a business registers: its last two labels, or three under a suffix such as co.uk. */
export function baseDomain(domain: string): string {
  const labels = cleanDomain(domain).split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  return labels.slice(TWO_LABEL.has(labels.slice(-2).join(".")) ? -3 : -2).join(".");
}

// Letters and digits that read as another letter, written as that letter, so that two domains that look the same
// compare the same. Pairs of letters such as rn for m are replaced first.
const PAIRS: [RegExp, string][] = [[/rn/g, "m"], [/vv/g, "w"], [/cl/g, "d"]];
const LOOKS: Record<string, string> = {
  "0": "o", "1": "l", "i": "l", "|": "l", "3": "e", "5": "s", "а": "a", "е": "e", "о": "o", "р": "p", "с": "c",
  "у": "y", "х": "x", "і": "l", "ј": "j", "ԁ": "d", "ɡ": "g", "ο": "o", "α": "a", "ν": "v",
  "ι": "l", "ı": "l", "ӏ": "l",
};
const skeleton = (s: string) => {
  let out = [...s.normalize("NFKC").toLowerCase()].map((c) => LOOKS[c] ?? c).join("");
  for (const [from, to] of PAIRS) out = out.replace(from, to);
  return out;
};

/** How many letters two texts differ by: added, taken out or changed. */
export function distance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** The known domain a domain looks like without being it, or null. A domain the person has written to is never a
 * look-alike. One differing by one letter must have a name, the part before its suffix, of 4 letters or more, and one
 * differing by two letters one of 7 or more, so short names that differ are not taken for each other. */
export function lookAlike(domain: string, known: Iterable<string>): string | null {
  const d = baseDomain(domain);
  const bases = new Set([...known].map(baseDomain).filter(Boolean));
  if (!d || bases.has(d)) return null;
  for (const k of bases) {
    if (skeleton(d) === skeleton(k)) return k;
    const name = k.split(".")[0];
    const apart = distance(d, k);
    if ((apart === 1 && name.length >= 4) || (apart === 2 && name.length >= 7)) return k;
  }
  return null;
}

/** The web address a text shows, such as www.example.com or https://example.com/sign-in, as its host, or null. */
function shownHost(text: string): string | null {
  const t = text.trim().replace(/[.,;:!?)]+$/, "");
  const m = /^(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(?::\d+)?(?:[/?#]\S*)?$/i.exec(t);
  return m ? cleanDomain(m[1]) : null;
}

/** Each HTML link whose visible text is a web address on another domain than the one it goes to. */
export function disguisedLinks(html: string): { shown: string; target: string }[] {
  const out: { shown: string; target: string }[] = [];
  const anchor = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
  for (const m of String(html ?? "").slice(0, 2_000_000).matchAll(anchor)) {
    const href = he.decode(m[1] ?? m[2] ?? m[3] ?? "", { isAttributeValue: true }).trim();
    const text = he.decode(m[4].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
    const shown = shownHost(text);
    if (!shown) continue;
    let target: string;
    try {
      const url = new URL(href);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      target = cleanDomain(url.hostname);
    } catch { continue; }
    if (baseDomain(shown) !== baseDomain(target)) out.push({ shown, target });
  }
  return out;
}

/** The results the topmost Authentication-Results header gives, such as { dmarc: ["fail"], dkim: ["pass", "none"] }, or
 * null when the message has none. The authserv-id before the first ; is passed over. */
export function topResults(headers: MailFacts["headers"]): Record<string, string[]> | null {
  const top = headers.find((h) => h.key === "authentication-results");
  if (!top) return null;
  const body = top.value.includes(";") ? top.value.slice(top.value.indexOf(";") + 1) : "";
  // Comments, in brackets, are passed over, so a result written inside one is not read.
  const plain = body.replace(/\([^()]*\)/g, " ");
  const out: Record<string, string[]> = {};
  for (const m of plain.matchAll(/(?:^|[;\s])(dmarc|spf|dkim)\s*=\s*([a-z]+)/gi)) (out[m[1].toLowerCase()] ??= []).push(m[2].toLowerCase());
  return out;
}

/** The reasons a message is suspect, none when it is not. knownDomains are the domains the person has written to from
 * this mailbox. */
export function suspectReasons(m: MailFacts, knownDomains: Iterable<string>): SuspectReason[] {
  const reasons: SuspectReason[] = [];
  const known = [...knownDomains].map(cleanDomain).filter(Boolean);
  const results = topResults(m.headers ?? []);
  if (results) {
    if (results.dmarc?.includes("fail")) {
      reasons.push({ check: "authentication", why: "The mail server that received it says it failed DMARC, the check that it really comes from the sender's domain." });
    } else if (results.spf?.includes("fail") && !results.dkim?.includes("pass")) {
      reasons.push({ check: "authentication", why: "The mail server that received it says it failed SPF and has no valid DKIM signature, so it may not come from the sender's domain." });
    }
  }
  const flags = [...(m.flags ?? [])].map((f) => String(f).toLowerCase());
  const spamFlag = (m.headers ?? []).some((h) => h.key === "x-spam-flag" && h.value.trim().toUpperCase() === "YES");
  if (flags.includes("$junk") || flags.includes("junk") || spamFlag) reasons.push({ check: "spam", why: "The mail server marked it as spam." });
  const from = domainOf(m.from);
  const bases = new Set(known.map(baseDomain));
  if (from && bases.size) {
    const replies = (m.replyTo ?? []).map(domainOf).filter((d): d is string => Boolean(d));
    if (replies.some((r) => baseDomain(r) !== baseDomain(from) && !bases.has(baseDomain(r)) && !bases.has(baseDomain(from)))) {
      reasons.push({ check: "reply_to", why: "A reply would go to a different domain from the sender's, and you have written to neither." });
    }
  }
  if (from && lookAlike(from, known)) {
    reasons.push({ check: "look_alike", why: "The sender's domain looks like the domain of someone you have written to, but it isn't that domain." });
  }
  if (m.html && disguisedLinks(m.html).length) {
    reasons.push({ check: "link", why: "A link shows one web address as its text but goes to a different one." });
  }
  return reasons;
}

/** Whether the server marked the message spam. */
export const isSpam = (reasons: SuspectReason[] | null | undefined) => (reasons ?? []).some((r) => r.check === "spam");

/** A message's headers as the checks read them, from mailparser's headerLines: each key in lower case, each value
 * after its colon, unfolded. */
export const headersOf = (lines: { key: string; line: string }[] | null | undefined) =>
  (lines ?? []).map((h) => ({ key: String(h.key).toLowerCase(), value: String(h.line).replace(/^[^:]*:/, "").replace(/\r?\n[ \t]+/g, " ").trim() }));
