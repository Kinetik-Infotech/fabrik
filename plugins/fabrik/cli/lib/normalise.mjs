import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cacheRoot } from "./embedding.mjs";
import { npmPackages, sqlFile, statements } from "./duckdb.mjs";

const npm = (name, version, bytes, integrity) => ({ name, version, bytes, integrity, tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz` });

export const NORMALISE_PACKAGES = [
  npm("libphonenumber-js", "1.13.17", 1908438, "sha512-V92dxRHhYTsHF5B6IjR8rtKW6qL7xKuERPFFqZt7XQl8A+NikbwEzjhxGpM+R6JnWjaL7/wokWSdTG/eyYAscQ=="),
  npm("any-ascii", "0.3.3", 219975, "sha512-8hm+zPrc1VnlxD5eRgMo9F9k2wEMZhbZVLKwA/sPKIt6ywuz7bI9uV/yb27uvc8fv8q6Wl2piJT51q1saKX0Jw=="),
];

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

const UK_POSTCODE = /\b([A-Z]{1,2}[0-9][A-Z0-9]?)\s*([0-9][A-Z]{2})\b/i;
const OTHER_POSTCODE = /\b([0-9]{5}(?:-[0-9]{4})?|[0-9]{4,6}|[A-Z][0-9][A-Z]\s?[0-9][A-Z][0-9])\s*$/i;

let loaded = null;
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

export async function loadNormalisers(options) {
  const { parsePhone, anyAscii } = await loadPackages(options);
  const text = value => value === null || value === undefined ? "" : String(value).trim();
  const latin = value => { const t = text(value); return t ? anyAscii(t.normalize("NFC")) : null; };
  const plain = value => {
    const t = latin(value);
    if (!t) return null;
    const out = t.toLowerCase().replace(/&/g, " and ").replace(/(\w)\.(?=\w\.)/g, "$1").replace(/[^a-z0-9]+/g, " ").trim();
    return out || null;
  };
  const company = value => {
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
      } catch { }
      const digits = t.replace(/[^0-9+]/g, "");
      return digits.length >= 6 ? digits : null;
    },
    email(value) {
      const t = text(value).replace(/^mailto:/i, "").replace(/^<|>$/g, "").trim().toLowerCase();
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ? t : null;
    },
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
    postcode(value) {
      const t = text(value);
      if (!t) return null;
      const uk = UK_POSTCODE.exec(t);
      return uk ? `${uk[1]} ${uk[2]}`.toUpperCase() : t.toUpperCase().replace(/\s+/g, " ");
    },
    company,
    name: company,
    words: value => (company(value) ?? "").split(" ").filter(Boolean),
  };
}

export async function wordWeights(db, names, normalisers) {
  const rows = names.map((name, id) => ({ id, words: normalisers.words(name) }));
  await db.run("CREATE OR REPLACE TEMP TABLE clean (id INTEGER, words VARCHAR[])");
  for (const row of rows) await db.run("INSERT INTO clean VALUES ($1, list_filter(string_split($2, ' '), lambda w: w <> ''))", [row.id, row.words.join(" ")]);
  await db.run(statements(sqlFile("match.sql"))[0]);
  return new Map((await db.all("SELECT word, weight FROM weights")).map(r => [r.word, r.weight]));
}
