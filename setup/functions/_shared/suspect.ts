import he from "npm:he@1.2.0";

export type SuspectCheck = "authentication" | "spam" | "reply_to" | "look_alike" | "link";
export type SuspectReason = { check: SuspectCheck; why: string };

export type MailFacts = {
  headers: { key: string; value: string }[];
  flags?: Iterable<string> | null;
  from?: string | null;
  replyTo?: (string | null | undefined)[] | null;
  html?: string | null;
};

const TWO_LABEL = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "com.au", "net.au", "org.au", "co.nz", "org.nz", "co.za", "com.br",
  "co.jp", "co.in", "com.sg", "com.cn", "co.kr", "com.mx", "com.hk", "com.tr", "co.il", "com.ar", "com.my",
]);

export function cleanDomain(domain: string): string {
  const d = String(domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  return d.includes("xn--") ? domainToUnicode(d) : d;
}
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
    if (n < 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}

export function domainOf(address: string | null | undefined): string | null {
  const m = /@([^@\s<>()"',;]+)\s*>?\s*$/.exec(String(address ?? "").trim());
  return m ? cleanDomain(m[1]) : null;
}

export function baseDomain(domain: string): string {
  const labels = cleanDomain(domain).split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  return labels.slice(TWO_LABEL.has(labels.slice(-2).join(".")) ? -3 : -2).join(".");
}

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

function shownHost(text: string): string | null {
  const t = text.trim().replace(/[.,;:!?)]+$/, "");
  const m = /^(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(?::\d+)?(?:[/?#]\S*)?$/i.exec(t);
  return m ? cleanDomain(m[1]) : null;
}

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

export function topResults(headers: MailFacts["headers"]): Record<string, string[]> | null {
  const top = headers.find((h) => h.key === "authentication-results");
  if (!top) return null;
  const body = top.value.includes(";") ? top.value.slice(top.value.indexOf(";") + 1) : "";
  const plain = body.replace(/\([^()]*\)/g, " ");
  const out: Record<string, string[]> = {};
  for (const m of plain.matchAll(/(?:^|[;\s])(dmarc|spf|dkim)\s*=\s*([a-z]+)/gi)) (out[m[1].toLowerCase()] ??= []).push(m[2].toLowerCase());
  return out;
}

export function provenDomain(headers: MailFacts["headers"] | null | undefined): string | null {
  const top = (headers ?? []).find((h) => h.key === "authentication-results");
  if (!top || !top.value.includes(";") || top.value.includes('"')) return null;
  let body = top.value.slice(top.value.indexOf(";") + 1);
  for (let before = ""; before !== body;) { before = body; body = body.replace(/\([^()]*\)/g, " "); }
  if (/[()]/.test(body)) return null;
  const dmarc = body.split(";").map((part) => part.trim()).filter((part) => /^dmarc\s*=/i.test(part));
  if (dmarc.length !== 1 || !/^dmarc\s*=\s*pass(?:\s|$)/i.test(dmarc[0])) return null;
  const from = [...dmarc[0].matchAll(/(?:^|\s)header\.from\s*=\s*(\S+)/gi)].map((found) => cleanDomain(found[1]));
  return from.length === 1 && from[0] ? from[0] : null;
}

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

export const isSpam = (reasons: SuspectReason[] | null | undefined) => (reasons ?? []).some((r) => r.check === "spam");

export const headersOf = (lines: { key: string; line: string }[] | null | undefined) =>
  (lines ?? []).map((h) => ({ key: String(h.key).toLowerCase(), value: String(h.line).replace(/^[^:]*:/, "").replace(/\r?\n[ \t]+/g, " ").trim() }));
