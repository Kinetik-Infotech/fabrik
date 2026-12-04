// Cleans values before the match job compares records from two systems, so the same thing written two ways compares
// equal: phone numbers to E.164, email addresses to lower case, addresses split into parts with the postcode apart,
// names in other alphabets written in Latin letters, and company suffixes such as Ltd and Limited made one.
//
// Phone numbers are read with libphonenumber-js and names written in Latin letters with any-ascii, both at exact
// versions, downloaded on first use into ~/.cache/fabrik/npm/ (FABRIK_CACHE names another folder), each tarball checked
// against npm's SHA-512, as duckdb.mjs downloads DuckDB.
//
// How much each name word counts is worked out in DuckDB at the start of each match job, by match.sql's first
// statement: a word in few of the person's records, such as a rare surname, counts for more than one in many, such as
// Smith or Ltd.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cacheRoot } from "./embedding.mjs";
import { npmPackages, sqlFile, statements } from "./duckdb.mjs";

const npm = (name, version, bytes, integrity) => ({ name, version, bytes, integrity, tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` });

/** The two packages, each at an exact version, with npm's SHA-512 of its tarball and its size. */
export const NORMALISE_PACKAGES = [
  npm("libphonenumber-js", "1.13.17", 1908438, "sha512-V92dxRHhYTsHF5B6IjR8rtKW6qL7xKuERPFFqZt7XQl8A+NikbwEzjhxGpM+R6JnWjaL7/wokWSdTG/eyYAscQ=="),
  npm("any-ascii", "0.3.3", 219975, "sha512-8hm+zPrc1VnlxD5eRgMo9F9k2wEMZhbZVLKwA/sPKIt6ywuz7bI9uV/yb27uvc8fv8q6Wl2piJT51q1saKX0Jw=="),
];

// Company suffixes, each written one way. A suffix counts only as a whole word.
const SUFFIXES = [
  [/\b(limited|ltd)\b/g, "ltd"],
  [/\b(public limited company|plc)\b/g, "plc"],
  [/\b(limited liability company|llc)\b/g, "llc"],
  [/\b(limited liability partnership|llp)\b/g, "llp"],
  [/\b(incorporated|inc)\b/g, "inc"],
  [/\b(corporation|corp)\b/g, "corp"],
  [/\b(company|co)\b/g, "co"],
  [/\b(gesellschaft mit beschrankter haftung|gmbh)\b/g, "gmbh"],
  [/\b(proprietary|pty)\b/g, "pty"],
];

/** A UK postcode, anywhere in the text. */
const UK_POSTCODE = /\b([A-Z]{1,2}[0-9][A-Z0-9]?)\s*([0-9][A-Z]{2})\b/i;
/** A US ZIP code, a run of 4 to 6 digits elsewhere, or a Canadian postcode, at the end of an address. */
const OTHER_POSTCODE = /\b([0-9]{5}(?:-[0-9]{4})?|[0-9]{4,6}|[A-Z][0-9][A-Z]\s?[0-9][A-Z][0-9])\s*$/i;

let loaded = null;
/** libphonenumber-js and any-ascii, loaded once in this process. */
function loadPackages({ env = process.env, fetcher = fetch, say = () => {} } = {}) {
  loaded ??= (async () => {
    const folder = await npmPackages(join(cacheRoot(env), "npm", NORMALISE_PACKAGES.map(p => `${p.name}-${p.version}`).join("+")), NORMALISE_PACKAGES,
      { fetcher, say, what: "the phone number and alphabet tables the match job cleans values with" });
    const module = name => import(pathToFileURL(join(folder, "node_modules", name, name === "any-ascii" ? "any-ascii.js" : "index.js")).href);
    const [phones, ascii] = await Promise.all([module("libphonenumber-js"), module("any-ascii")]);
    return { parsePhone: phones.parsePhoneNumberFromString, anyAscii: ascii.default };
  })().catch(err => { loaded = null; throw err; });
  return loaded;
}

/**
 * The cleaners: { phone(value, country), email(value), address(value), latin(value), company(value), name(value),
 * words(value) }. Each gives null for an empty value.
 */
export async function loadNormalisers(options) {
  const { parsePhone, anyAscii } = await loadPackages(options);
  const text = value => value === null || value === undefined ? "" : String(value).trim();
  const latin = value => { const t = text(value); return t ? anyAscii(t.normalize("NFC")) : null; };
  /** Lower case Latin letters and digits, words split by single spaces, & made "and". */
  const plain = value => {
    const t = latin(value);
    if (!t) return null;
    const out = t.toLowerCase().replace(/&/g, " and ").replace(/(\w)\.(?=\w\.)/g, "$1").replace(/[^a-z0-9]+/g, " ").trim();
    return out || null;
  };
  const company = value => {
    // L.L.C. and P.L.C. lose their dots in plain, as llc and plc.
    let t = plain(value);
    if (!t) return null;
    for (const [pattern, one] of SUFFIXES) t = t.replace(pattern, one);
    return t.replace(/\s+/g, " ").trim();
  };
  return {
    latin,
    phone(value, country) {
      const t = text(value);
      if (!t) return null;
      try {
        const parsed = parsePhone(t, country ? { defaultCountry: String(country).toUpperCase() } : undefined);
        if (parsed?.isPossible()) return parsed.number;
      } catch { /* not a number it reads */ }
      const digits = t.replace(/[^0-9+]/g, "");
      return digits.length >= 6 ? digits : null;
    },
    email(value) {
      const t = text(value).replace(/^mailto:/i, "").replace(/^<|>$/g, "").trim().toLowerCase();
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ? t : null;
    },
    /** An address's parts, each plain, with the postcode apart in upper case: { parts, postcode }. */
    address(value) {
      const t = latin(value);
      if (!t) return null;
      let postcode = null, rest = t;
      const uk = UK_POSTCODE.exec(t);
      if (uk) { postcode = `${uk[1]} ${uk[2]}`.toUpperCase(); rest = t.replace(uk[0], " "); }
      else {
        const other = OTHER_POSTCODE.exec(t.replace(/[,\s]+$/, ""));
        if (other) { postcode = other[1].toUpperCase().replace(/\s+/g, " "); rest = t.replace(/[,\s]+$/, "").slice(0, other.index); }
      }
      const parts = rest.split(/[,\n;]+/).map(plain).filter(Boolean);
      return { parts, postcode };
    },
    /** A postcode alone, as address gives it, or the value in upper case with single spaces. */
    postcode(value) {
      const t = text(value);
      if (!t) return null;
      const uk = UK_POSTCODE.exec(t);
      return uk ? `${uk[1]} ${uk[2]}`.toUpperCase() : t.toUpperCase().replace(/\s+/g, " ");
    },
    company,
    /** A person's or a company's name, plain, with any company suffix made one. */
    name: company,
    /** A name's words, as company gives them. */
    words: value => (company(value) ?? "").split(" ").filter(Boolean),
  };
}

/**
 * How much each word of the names counts, as match.sql works it out over the person's records: a Map of word to
 * weight. names is a list of names, each one record's.
 */
export async function wordWeights(db, names, normalisers) {
  const rows = names.map((name, id) => ({ id, words: normalisers.words(name) }));
  await db.run("CREATE OR REPLACE TEMP TABLE clean (id INTEGER, words VARCHAR[])");
  // A word holds no space, so the words go as one text, split again in DuckDB.
  for (const row of rows) await db.run("INSERT INTO clean VALUES ($1, list_filter(string_split($2, ' '), lambda w: w <> ''))", [row.id, row.words.join(" ")]);
  await db.run(statements(sqlFile("match.sql"))[0]);
  return new Map((await db.all("SELECT word, weight FROM weights")).map(r => [r.word, r.weight]));
}
