#!/usr/bin/env node

import process from "node:process";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PROJECT_REF = /^[a-z0-9]{20}$/;
export const BUILD_FILES = ["setup.sql", "file-search.sql", "file-search-scopes.sql", "schedule.sql", "first-administrator.sql"];
export const OWNER_CODE_FILE = ".fabrik-owner-code";

const EXTRACT = ["extract.ts", "kinds.ts", "pdf-guard.ts", "pdf-crypt.ts", "vendor/sheetjs-0.20.3/xlsx.mjs", "vendor/sheetjs-0.20.3/types/index.d.ts"];
const IMAP = ["imap.ts"];
const MAIL_OUT = [...IMAP, "mail-out.ts"];
const SEND_LATER = [...MAIL_OUT, "windsor.ts"];
const PARQUET = ["parquet.ts"];
const INTAKE = ["intake.ts", "chunk.ts", "kinds.ts", "suspect.ts", ...PARQUET];
const ICAL = ["ical/feed.ts", "ical/parse.ts", "ical/recurrence.ts", "ical/instant.ts", "ical/calendar.ts", "ical/write.ts", "ical/coming.ts"];
const CHESS = ["vendor/chess.js-1.4.0/chess.js"];
export const FUNCTIONS = [
  { name: "fabrik-setup", verify_jwt: false, files: ["index.ts"] },
  { name: "file-search-worker", verify_jwt: false, files: ["index.ts", "text.ts"], shared: [...EXTRACT, "chunk.ts"] },
  { name: "file-search", verify_jwt: true, files: ["index.ts"] },
  { name: "file-search-purge", verify_jwt: true, files: ["index.ts"] },
  { name: "fabrik-upgrade", verify_jwt: true, files: ["index.ts", "upgrade-key.ts"] },
  { name: "graph-reader", verify_jwt: false, files: ["index.ts", "prompt.ts", "read.js"] },
  { name: "public-agent", verify_jwt: false, files: ["index.ts"] },
  { name: "slack-events", verify_jwt: false, files: ["index.ts"], shared: ICAL },
  { name: "source-pull", verify_jwt: false, files: ["index.ts"], shared: INTAKE },
  { name: "source-watch", verify_jwt: false, files: ["index.ts"], shared: [...IMAP, ...INTAKE, ...ICAL, "https.ts"] },
  { name: "source-alert", verify_jwt: false, files: ["index.ts"] },
  { name: "source-query", verify_jwt: true, files: ["index.ts", "query.ts"] },
  { name: "calendar-feed", verify_jwt: false, files: ["index.ts"], shared: ICAL },
  { name: "booking", verify_jwt: false, files: ["index.ts", "confirm.ts", "slots.ts"], shared: ICAL },
  { name: "poker-seat", verify_jwt: false, files: ["index.ts"] },
  { name: "chess-engine", verify_jwt: false, files: ["index.ts", "files.ts"], shared: ["engine-serve.ts"] },
  { name: "poker-engine", verify_jwt: false, files: ["index.ts", "files.ts"], shared: ["engine-serve.ts"] },
  { name: "send-later", verify_jwt: false, files: ["index.ts"], shared: SEND_LATER },
  { name: "fabrik-apps", verify_jwt: false, files: ["index.ts", "tool.ts", "cards.ts", "card.ts", "brand.ts", "brand-core.mjs", "ported.ts", "memory.ts", "objectives.ts", "work.ts", "workflows.ts", "contacts.ts", "voice.ts", "mail.ts", "mail-send.ts", "send-later.ts", "alerts.ts", "social.ts", "guides.ts", "guide-match.ts", "served.ts", "skills.ts", "functions.ts", "humanizer-checks.mjs", "annotations.ts", "connections.ts", "sources.ts", "calendar.ts", "booking.ts", "chess.ts", "chess-engine.ts", "engine-fetch.ts", "chess-openings.ts", "chess-book.ts", "chess-score.ts", "chess-ahead.ts", "chess-coach.ts", "chess-lessons.ts", "chess-endings.ts", "chess-positions.ts", "chess-puzzles.ts", "poker.ts", "poker-rules.ts", "poker-lessons.ts", "poker-engine.ts", "public-agent.ts", "slack.ts", "logins.ts", "home.ts", "help.ts", "show-card.ts", "people.ts", "content.ts", "content-serial.ts", "upgrade-key.ts"], content: ["card.ts", "guides.ts", "content-serial.ts"], shared: [...new Set([...EXTRACT, ...SEND_LATER, "alert-out.ts", ...INTAKE, ...ICAL, ...CHESS])] },
];

export const USAGE = `Usage: node build.mjs approve --ref <project reference> --folder <setup folder> [--reset]
       node build.mjs run --url <project URL> [--key <publishable key>] [--ref <project reference>] <file> [<file> ...]
       node build.mjs functions
       node build.mjs guides
       node build.mjs skills
       node build.mjs content
       node build.mjs functions-list
       node build.mjs sign-in --ref <project reference> --key <publishable key> --folder <new folder> [--brand fabrik|beagle]`;
export const SIGN_IN_PROJECT = "fabrik-sign-in";
export const SIGN_IN_SITE_URL = "the project's own address, as `wrangler pages project list` shows it under Project Domains (not the address of one deploy), followed by /prod";
export const PUBLISHABLE_KEY = /^sb_publishable_[A-Za-z0-9_-]+$/;

export const SIGN_IN_COMMAND = `wrangler pages deploy . --project-name ${SIGN_IN_PROJECT} --branch main`;

export const SIGN_IN_BRANDS = Object.freeze({ fabrik: "fabrik", beagle: "Beagle" });

export function signIn({ ref, key, folder, brand = "fabrik" }, { here = HERE } = {}) {
  if (!Object.hasOwn(SIGN_IN_BRANDS, brand)) throw new Error(`${brand} is not a brand: it is fabrik or beagle.`);
  if (!PROJECT_REF.test(ref ?? "")) throw new Error(`${ref ?? "--ref"} is not a project reference.`);
  if (!PUBLISHABLE_KEY.test(key ?? "")) throw new Error(`${key ? "That" : "--key"} is not a publishable key: it starts sb_publishable_.`);
  if (!folder) throw new Error("--folder is needed.");
  const out = resolve(folder);
  if (out === resolve(here, "..") || out.startsWith(resolve(here, "..") + sep)) throw new Error(`${folder} is inside the repository. Use a new folder outside it.`);
  if (existsSync(out) && !statSync(out).isDirectory()) throw new Error(`${folder} is a file. Use a new folder.`);
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${folder} is not empty. Use a new folder.`);
  const url = `https://${ref}.supabase.co`;
  mkdirSync(out, { recursive: true });
  cpSync(join(here, "sign-in"), out, { recursive: true });
  writeFileSync(join(out, "prod", "fabrik.js"), `window.FABRIK = ${JSON.stringify({ url, key, name: SIGN_IN_BRANDS[brand], brand })};\n`);
  const headers = readFileSync(join(out, "_headers"), "utf8");
  if (!headers.includes("<project url>")) throw new Error("setup/sign-in/_headers has no <project url> to fill in.");
  writeFileSync(join(out, "_headers"), headers.replaceAll("<project url>", url));
  return { folder: out, command: SIGN_IN_COMMAND, siteUrl: SIGN_IN_SITE_URL };
}

const sha256 = text => createHash("sha256").update(text, "utf8").digest("hex");
const literal = text => `'${String(text).replaceAll("'", "''")}'`;

export function fileText(name, ref, folder = HERE) {
  if (!BUILD_FILES.includes(name) && name !== "reset.sql") throw new Error(`${name} is not one of setup's files: ${[...BUILD_FILES, "reset.sql"].join(", ")}.`);
  const text = readFileSync(join(folder, name), "utf8");
  if (name !== "schedule.sql") return text;
  if (!PROJECT_REF.test(ref ?? "")) throw new Error("schedule.sql needs the project reference.");
  return text.replaceAll("<project reference>", ref);
}

export function approve({ ref, folder, reset = false }, { here = HERE, code = randomBytes(32).toString("hex") } = {}) {
  if (!PROJECT_REF.test(ref ?? "")) throw new Error(`${ref ?? "--ref"} is not a project reference.`);
  if (!folder || !existsSync(folder)) throw new Error(`${folder ?? "--folder"} is not a folder.`);
  const codeFile = join(resolve(folder), OWNER_CODE_FILE);
  writeFileSync(codeFile, `${code}\n`, { mode: 0o600 });
  try { chmodSync(codeFile, 0o600); } catch {}
  const files = [...(reset ? ["reset.sql"] : []), ...BUILD_FILES];
  const rows = files.map(name => `(${literal(sha256(fileText(name, ref, here)))}, ${literal(name)})`).join(",\n ");
  const sql = `create schema if not exists fabrik_setup;
revoke all on schema fabrik_setup from public, anon, authenticated;
create table if not exists fabrik_setup.approved (sha256 text primary key, name text not null, approved_at timestamptz not null default now());
create table if not exists fabrik_setup.owner_code (sha256 text primary key, expires_at timestamptz not null);
create table if not exists fabrik_setup.person (auth_user_id uuid primary key, name text not null, email text not null, role text not null);
revoke all on all tables in schema fabrik_setup from public, anon, authenticated;
delete from fabrik_setup.approved;
insert into fabrik_setup.approved (sha256, name) values
 ${rows};
delete from fabrik_setup.owner_code;
insert into fabrik_setup.owner_code (sha256, expires_at) values (${literal(sha256(code))}, now() + interval '1 day');
select name from fabrik_setup.approved order by approved_at, name;`;
  return { sql, codeFile };
}

export async function runFile(url, key, name, text) {
  const headers = { "Content-Type": "text/plain; charset=utf-8", ...(key ? { apikey: key } : {}) };
  let res;
  try { res = await fetch(`${url.replace(/\/+$/, "")}/functions/v1/fabrik-setup/sql`, { method: "POST", headers, body: text }); }
  catch (err) { return { ok: false, problem: `the project could not be reached: ${err?.cause?.code ?? err?.message ?? err}` }; }
  const body = await res.json().catch(() => null);
  if (res.ok && body?.ok) return { ok: true };
  return { ok: false, problem: body?.problem ?? `fabrik-setup answered HTTP ${res.status}` };
}

export const GUIDES_FOLDER = resolve(HERE, "..", "docs", "guides");
export const GUIDES_FILE = join(HERE, "functions", "fabrik-apps", "guides.ts");

export function readGuides(folder = GUIDES_FOLDER) {
  return readdirSync(folder).filter(name => name.endsWith(".md")).sort().map(name => {
    const named = /^\d+-([a-z0-9-]+)\.md$/.exec(name);
    if (!named) throw new Error(`${name} in ${folder} is not named <number>-<topic>.md.`);
    const text = readFileSync(join(folder, name), "utf8").replace(/\r\n?/g, "\n").replace(/^<img [^>]*>\n+/, "");
    const title = /^# (.+)\n/.exec(text)?.[1];
    if (!title) throw new Error(`${name} does not open with a "# " title.`);
    return { topic: named[1], title, text };
  });
}

export function guidesSource(folder = GUIDES_FOLDER) {
  return `export const GUIDES: { topic: string; title: string; text: string }[] = ${JSON.stringify(readGuides(folder), null, 2)};\n`;
}

export const SKILLS_FOLDER = join(HERE, "skills");
export const SKILLS_FILE = join(HERE, "functions", "fabrik-apps", "skills.ts");
export const CHECKS_SOURCE = resolve(HERE, "..", "plugins", "fabrik", "cli", "lib", "humanizer-checks.mjs");
export const CHECKS_FILE = join(HERE, "functions", "fabrik-apps", "humanizer-checks.mjs");

export function readSkills(folder = SKILLS_FOLDER) {
  const out = [];
  const walk = (dir, under) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = under ? `${under}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(dir, e.name), path);
      else if (e.isFile()) out.push({ path, text: readFileSync(join(dir, e.name), "utf8") });
      else throw new Error(`${path} in ${folder} is neither a file nor a folder.`);
    }
  };
  walk(folder, "");
  for (const { path } of out) if (!/^[a-z0-9-]+\/(SKILL\.md|references\/[a-z0-9-]+\.md)$/.test(path)) throw new Error(`${path} in ${folder} is not a skill's SKILL.md or a file in its references.`);
  for (const { path, text } of out) {
    if (!path.endsWith("/SKILL.md")) continue;
    const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text.replace(/\r\n?/g, "\n"))?.[1];
    if (front === undefined) throw new Error(`${path} in ${folder} has no frontmatter. A skill's SKILL.md opens with ---, its name and description, and --- again.`);
    if (/^allowed-tools\s*:/m.test(front)) throw new Error(`${path} in ${folder} sets allowed-tools, which a Claude app ignores in a connector's skill. Take it out.`);
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function skillsSource(folder = SKILLS_FOLDER) {
  const files = Object.fromEntries(readSkills(folder).map(({ path, text }) => [path, text]));
  return `export const SKILLS: Record<string, string> = ${JSON.stringify(files, null, 2)};\n`;
}

export function checksSource(source = CHECKS_SOURCE) {
  return readFileSync(source, "utf8");
}

export function functions(here = HERE) {
  return FUNCTIONS.map(f => {
    const own = f.shared ? `${f.name}/` : "";
    return {
      name: f.name, verify_jwt: f.verify_jwt, entrypoint_path: `${own}index.ts`,
      files: [
        ...f.files.map(name => ({ name: `${own}${name}`, path: join(here, "functions", f.name, name), ...(f.content?.includes(name) ? { content: true } : {}) })),
        ...(f.shared ?? []).map(name => ({ name: `_shared/${name}`, path: join(here, "functions", "_shared", name) })),
      ],
    };
  });
}

export const FUNCTIONS_LIST = join(HERE, "functions", "FUNCTIONS.sha256");
export function functionsList(here = HERE) {
  return functions(here).flatMap(f => f.files.map(x => `${createHash("sha256").update(readFileSync(x.path)).digest("hex")}  ${f.name}/${x.name}\n`)).join("");
}

export const CARDS_FOLDER = resolve(HERE, "..", "plugins", "fabrik", "cards");
export const CONTENT_FILE = join(HERE, "content", "content.json");
export const CONTENT_SERIAL_FILE = join(HERE, "functions", "fabrik-apps", "content-serial.ts");
const CONTENT_TS = join(HERE, "functions", "fabrik-apps", "content.ts");
const KEY_FROM = join(HERE, "functions", "fabrik-upgrade", "upgrade-key.ts");
export const KEY_COPY = join(HERE, "functions", "fabrik-apps", "upgrade-key.ts");

export function readCards(folder = CARDS_FOLDER) {
  const parts = {
    "/*CHESS_JS*/": chessRules(CHESS_JS),
    "/*QRCODE_JS*/": qrcodeLibrary(),
    "/*CHESS_PIECES*/": chessPieces(join(folder, "chess-pieces")),
    "/*VAULT_CRYPTO*/": readFileSync(join(folder, "vault-crypto.js"), "utf8"),
    "/*WORDLIST*/": readFileSync(join(folder, "eff-short-words.js"), "utf8"),
    "/*PASSWORD_TOOLS*/": readFileSync(join(folder, "password-tools.js"), "utf8"),
    "__FRAUNCES__": readFileSync(join(folder, "fraunces-subset.woff2")).toString("base64"),
  };
  const page = name => Object.entries(parts).reduce((text, [mark, code]) => text.replace(mark, () => code), readFileSync(join(folder, name), "utf8"));
  return Object.fromEntries(readdirSync(folder).filter(n => n.endsWith(".html")).sort().map(n => [n.replace(/\.html$/, ""), page(n)]));
}

const CHESS_JS = join(HERE, "functions", "_shared", "vendor", "chess.js-1.4.0", "chess.js");
function chessRules(file) {
  return readFileSync(file, "utf8").replace(/^export \{[^}]*\};\n/m, "").replace(/^\/\/# sourceMappingURL=.*$/m, "");
}
export const QRCODE_JS = join(HERE, "functions", "_shared", "vendor", "qrcode-generator-1.4.4", "qrcode.js");
export function qrcodeLibrary(file = QRCODE_JS) {
  const text = readFileSync(file);
  const sums = readFileSync(join(dirname(file), "SHA256SUMS"), "utf8");
  const want = new RegExp(`^([0-9a-f]{64})  ${basename(file).replace(/\./g, "\\.")}$`, "m").exec(sums)?.[1];
  if (createHash("sha256").update(text).digest("hex") !== want) throw new Error(`${basename(file)} does not match SHA256SUMS`);
  return text.toString("utf8");
}
function chessPieces(dir) {
  if (!existsSync(dir)) return "{}";
  const pieces = {};
  for (const name of readdirSync(dir).filter(n => /^Chess_[kqrbnp][ld]t45\.svg$/.test(n)).sort()) {
    const [, piece, side] = /^Chess_([kqrbnp])([ld])t45\.svg$/.exec(name);
    const svg = readFileSync(join(dir, name), "utf8").replace(/^<\?xml[^>]*\?>\s*/, "").replace(/^<!DOCTYPE[^>]*>\s*/, "")
      .replace(/\s+width="45"\s+height="45"/, ' viewBox="0 0 45 45"').trim();
    if (!/^<svg[^>]* viewBox="0 0 45 45"/.test(svg)) throw new Error(`${name} has no width and height of 45 to scale by`);
    pieces[(side === "l" ? "w" : "b") + piece.toUpperCase()] = svg;
  }
  return JSON.stringify(pieces);
}

export function contentApi(file = CONTENT_TS) {
  const found = /^export const CONTENT_API = ([0-9]+);$/m.exec(readFileSync(file, "utf8"));
  if (!found) throw new Error(`${file} holds no CONTENT_API.`);
  return Number(found[1]);
}

export function committedContent(file = CONTENT_FILE) {
  const out = spawnSync("git", ["show", `HEAD:./${basename(file)}`], { cwd: dirname(file), encoding: "utf8" });
  if (out.status !== 0) return null;
  try { return JSON.parse(out.stdout); } catch { return null; }
}

export function contentSource({ cards = readCards(), guides = readGuides(), needs = contentApi(), committed = committedContent() } = {}) {
  const same = committed && committed.needs === needs && JSON.stringify(committed.cards) === JSON.stringify(cards) && JSON.stringify(committed.guides) === JSON.stringify(guides);
  const serial = same ? committed.serial : (committed?.serial ?? 0) + 1;
  return `${JSON.stringify({ serial, needs, cards, guides }, null, 1)}\n`;
}

export const contentSerialSource = serial => `export const BUILT_SERIAL = ${serial};\n`;

function options(argv) {
  const out = { files: [] };
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word === "--reset") out.reset = true;
    else if (["--ref", "--folder", "--url", "--key", "--brand"].includes(word)) {
      if (argv[i + 1] === undefined) throw new Error(`${word} needs a value.`);
      out[word.slice(2)] = argv[++i];
    } else if (word.startsWith("--")) throw new Error(`${word} is not an option.`);
    else out.files.push(word);
  }
  return out;
}

export async function main(argv, { say = line => process.stdout.write(`${line}\n`), fail = line => process.stderr.write(`${line}\n`) } = {}) {
  const [command, ...rest] = argv;
  let o;
  try { o = options(rest); } catch (err) { fail(`${err.message}\n${USAGE}`); return 2; }
  try {
    if (command === "approve") {
      const { sql, codeFile } = approve(o);
      say(sql);
      fail(`The owner's sign-in code is in ${codeFile}.`);
      return 0;
    }
    if (command === "functions") { say(JSON.stringify(functions(), null, 2)); return 0; }
    if (command === "functions-list") {
      writeFileSync(FUNCTIONS_LIST, functionsList());
      say(`Wrote ${FUNCTIONS_LIST}. Sign it: node scripts/sign-upgrade.mjs --beside ${FUNCTIONS_LIST}`);
      return 0;
    }
    if (command === "content") {
      const text = contentSource();
      const { serial } = JSON.parse(text);
      mkdirSync(dirname(CONTENT_FILE), { recursive: true });
      writeFileSync(CONTENT_FILE, text);
      writeFileSync(CONTENT_SERIAL_FILE, contentSerialSource(serial));
      writeFileSync(KEY_COPY, readFileSync(KEY_FROM, "utf8"));
      say(`Wrote ${CONTENT_FILE}, serial ${serial}. Sign it: node scripts/sign-upgrade.mjs --beside ${CONTENT_FILE}`);
      return 0;
    }
    if (command === "guides") {
      writeFileSync(GUIDES_FILE, guidesSource());
      say(`Wrote ${GUIDES_FILE} from ${readGuides().length} guides.`);
      return 0;
    }
    if (command === "skills") {
      writeFileSync(SKILLS_FILE, skillsSource());
      writeFileSync(CHECKS_FILE, checksSource());
      say(`Wrote ${SKILLS_FILE} from ${readSkills().length} files, and ${CHECKS_FILE}.`);
      return 0;
    }
    if (command === "sign-in") {
      const made = signIn(o);
      say(`The sign-in page is in ${made.folder}. Deploy it from there:\n  cd ${made.folder} && ${made.command}\nThen set the Site URL to ${made.siteUrl}.`);
      return 0;
    }
    if (command === "run") {
      const ref = o.ref ?? /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(o.url ?? "")?.[1];
      if (!o.url || !o.files.length) throw new Error(`run needs --url and at least one file.\n${USAGE}`);
      for (const name of o.files) {
        const ran = await runFile(o.url, o.key, name, fileText(name, ref));
        if (!ran.ok) { fail(`${name}: failed: ${ran.problem}`); return 1; }
        say(`${name}: done`);
      }
      return 0;
    }
    fail(USAGE);
    return 2;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
