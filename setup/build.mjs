#!/usr/bin/env node
// Setup's helper, which fabrik setup --owner imports on the owner's computer, from this folder's files. Run alone, it
// needs Node and no password, key or token beyond the project's publishable key, which is public.
//
//   node build.mjs approve --ref <project reference> --folder <setup folder> [--reset]
//   node build.mjs run --url <project URL> [--key <publishable key>] [--ref <project reference>] <file> [<file> ...]
//   node build.mjs functions
//   node build.mjs guides
//   node build.mjs skills
//   node build.mjs content
//   node build.mjs functions-list
//
// approve prints one SQL statement, which setup runs as postgres through the Management API. It makes the fabrik_setup schema, which
// the fabrik-setup hosted function reads, and approves this folder's setup files by their SHA-256, each to run once:
// setup.sql, file-search.sql, file-search-scopes.sql, schedule.sql with the project reference filled in, and
// first-administrator.sql, with reset.sql too for --reset. It also writes a new sign-in code to the setup folder's
// .fabrik-owner-code, readable by the owner alone, for the owner's first sign-in, and approves the code by its SHA-256
// for a day. The code itself is never printed.
//
// run sends each file, in order, to the fabrik-setup hosted function, which runs it as postgres. It prints one line
// per file, and stops at the first that fails, with the database's message. Exit code 1 then.
//
// functions prints, as JSON, each hosted function setup deploys, in order:
// its name, its verify_jwt setting, its entrypoint and the full path of each of its files, with the name each file
// is deployed under.
//
// guides writes functions/fabrik-apps/guides.ts from the Markdown guides in docs/guides/, for fabrik-apps' guide tool.
// Each guide is one file, named <number>-<topic>.md; the number sets the order and the first line is its "# " title.
//
// skills writes functions/fabrik-apps/skills.ts from the skills in setup/skills/, which fabrik-apps serves under the MCP
// Skills extension, lists in its instructions and gives through its read_skill tool. It is one object from each file's
// path, such as records/SKILL.md, to its text, sorted by path, with no date or build number, so the same skills always
// make the same bytes and a skill's digest changes only when its text does. It also copies the plugin's humanizer checks
// to functions/fabrik-apps/humanizer-checks.mjs, for the connector's check_text tool.
//
// content writes content/content.json, the signed content bundle fabrik update sends through fabrik-upgrade, so a release
// that changes only a card page or a guide needs no deploy: { serial, needs, cards, guides }. cards holds each card page
// from plugins/fabrik/cards, as make-card.ts puts it in card.ts, and guides each guide, as guides writes it to guides.ts.
// needs is CONTENT_API in functions/fabrik-apps/content.ts, the card tools' version the pages need. serial is the
// committed bundle's when nothing in it changed, and one above it otherwise. It also writes
// functions/fabrik-apps/content-serial.ts, the serial of the copy fabrik-apps holds, and copies
// functions/fabrik-upgrade/upgrade-key.ts to functions/fabrik-apps/upgrade-key.ts, which checks the bundle's signature.
// Sign the bundle with node scripts/sign-upgrade.mjs --beside setup/content/content.json.
//
// functions-list writes functions/FUNCTIONS.sha256: one line for each file of each hosted function, its SHA-256 and
// <function>/<the name it is deployed under>, such as fabrik-apps/_shared/extract.ts, as fabrik update checks a
// function's files before deploying them. Sign it with
// node scripts/sign-upgrade.mjs --beside setup/functions/FUNCTIONS.sha256.
//
// sign-in --ref --key --folder [--brand] copies setup/sign-in/ to a new folder outside the repository. It writes
// prod/fabrik.js with the project's address, publishable key, brand (fabrik or beagle) and the product's name. It
// fills the address into _headers, and prints the wrangler
// command that deploys it to the Cloudflare Pages project fabrik-sign-in. It deploys nothing itself.

import process from "node:process";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PROJECT_REF = /^[a-z0-9]{20}$/;
/** The files setup runs through fabrik-setup, in order. */
export const BUILD_FILES = ["setup.sql", "file-search.sql", "file-search-scopes.sql", "schedule.sql", "first-administrator.sql"];
/** The file in the setup folder that holds the owner's sign-in code. */
export const OWNER_CODE_FILE = ".fabrik-owner-code";

/**
 * The hosted functions, in the order setup deploys them. fabrik-setup runs the setup files; the file search
 * functions follow, each with every file it imports; then fabrik-upgrade, which applies signed upgrades for an
 * administrator, graph-reader, which stays off until an administrator adds their own Anthropic API key, and
 * public-agent, which answers the chat box on the owner's website once an administrator adds its key, and
 * slack-events, which answers people in the business's own Slack app once an administrator adds its keys, and
 * calendar-feed, which gives each calendar whose feed is on to Google, Apple or Outlook. Last,
 * fabrik-apps, the connector every Claude client reaches fabrik through, which checks each person's token itself.
 *
 * shared names the files of functions/_shared a function imports, as ../_shared/<file>. Such a function is deployed as
 * the Supabase CLI deploys one: its own files under <name>/, the shared ones under _shared/, and its entrypoint
 * <name>/index.ts, so each import finds the same file deployed as on this computer.
 */
/** The shared extractor, and the vendored SheetJS it imports. */
const EXTRACT = ["extract.ts", "kinds.ts", "pdf-guard.ts", "pdf-crypt.ts", "vendor/sheetjs-0.20.3/xlsx.mjs", "vendor/sheetjs-0.20.3/types/index.d.ts"];
/** The mailbox connection, shared by the connector's mail tools and source-watch. */
const IMAP = ["imap.ts"];
/** The Parquet writer, shared by source-pull and source-watch. */
const PARQUET = ["parquet.ts"];
/** The intake, every copier's one path into fabrik, and the chunker, Parquet writer, file kinds and suspect mail checks it uses. */
const INTAKE = ["intake.ts", "chunk.ts", "kinds.ts", "suspect.ts", ...PARQUET];
/** A calendar feed's checks, its parser and its repeats, fabrik's own calendars' events and occurrences, and the
 * iCalendar they are written as. */
const ICAL = ["ical/feed.ts", "ical/parse.ts", "ical/recurrence.ts", "ical/instant.ts", "ical/calendar.ts", "ical/write.ts"];
// A file marked content is part of the content bundle too: a change to it alone needs no deploy, so it is left out of
// the hash that says a function changed.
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
  { name: "fabrik-apps", verify_jwt: false, files: ["index.ts", "tool.ts", "cards.ts", "card.ts", "brand.ts", "brand-core.mjs", "ported.ts", "memory.ts", "work.ts", "workflows.ts", "contacts.ts", "voice.ts", "mail.ts", "mail-send.ts", "guides.ts", "guide-match.ts", "served.ts", "skills.ts", "functions.ts", "humanizer-checks.mjs", "annotations.ts", "connections.ts", "sources.ts", "calendar.ts", "public-agent.ts", "slack.ts", "logins.ts", "home.ts", "help.ts", "show-card.ts", "people.ts", "content.ts", "content-serial.ts", "upgrade-key.ts"], content: ["card.ts", "guides.ts", "content-serial.ts"], shared: [...new Set([...EXTRACT, ...IMAP, ...INTAKE, ...ICAL])] },
];

export const USAGE = `Usage: node build.mjs approve --ref <project reference> --folder <setup folder> [--reset]
       node build.mjs run --url <project URL> [--key <publishable key>] [--ref <project reference>] <file> [<file> ...]
       node build.mjs functions
       node build.mjs guides
       node build.mjs skills
       node build.mjs content
       node build.mjs functions-list
       node build.mjs sign-in --ref <project reference> --key <publishable key> --folder <new folder> [--brand fabrik|beagle]`;
/** The Cloudflare Pages project each person's sign-in page is deployed to, and the address its pages open at. */
export const SIGN_IN_PROJECT = "fabrik-sign-in";
/**
 * Where the Site URL comes from. Cloudflare Pages addresses are shared by every account, so a person's project may be
 * named fabrik-sign-in-<suffix>.pages.dev, not fabrik-sign-in.pages.dev: the address is never worked out from the project name.
 */
export const SIGN_IN_SITE_URL = "the project's own address, as `wrangler pages project list` shows it under Project Domains (not the address of one deploy), followed by /prod";
export const PUBLISHABLE_KEY = /^sb_publishable_[A-Za-z0-9_-]+$/;

export const SIGN_IN_COMMAND = `wrangler pages deploy . --project-name ${SIGN_IN_PROJECT} --branch main`;

/** The brands a project takes, and the product's name a person reads for each. */
export const SIGN_IN_BRANDS = Object.freeze({ fabrik: "fabrik", beagle: "Beagle" });

/**
 * Makes the sign-in page's folder for one project: setup/sign-in/ copied to a new folder, with prod/fabrik.js holding
 * the project's address, publishable key, brand and the brand's product name, and _headers limiting the pages' connections to that address. It deploys
 * nothing; the owner runs SIGN_IN_COMMAND in the folder it returns. The folder must be new or empty, and outside the repository.
 */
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

/** A setup file's text as fabrik-setup runs it: schedule.sql with the project reference filled in. */
export function fileText(name, ref, folder = HERE) {
  if (!BUILD_FILES.includes(name) && name !== "reset.sql") throw new Error(`${name} is not one of setup's files: ${[...BUILD_FILES, "reset.sql"].join(", ")}.`);
  const text = readFileSync(join(folder, name), "utf8");
  if (name !== "schedule.sql") return text;
  if (!PROJECT_REF.test(ref ?? "")) throw new Error("schedule.sql needs the project reference.");
  return text.replaceAll("<project reference>", ref);
}

/** The statement that makes fabrik_setup and approves the files and the owner's code, and the code file it wrote. */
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

/** Sends one file to fabrik-setup. Returns { ok, problem }. */
export async function runFile(url, key, name, text) {
  const headers = { "Content-Type": "text/plain; charset=utf-8", ...(key ? { apikey: key } : {}) };
  let res;
  try { res = await fetch(`${url.replace(/\/+$/, "")}/functions/v1/fabrik-setup/sql`, { method: "POST", headers, body: text }); }
  catch (err) { return { ok: false, problem: `the project could not be reached: ${err?.cause?.code ?? err?.message ?? err}` }; }
  const body = await res.json().catch(() => null);
  if (res.ok && body?.ok) return { ok: true };
  return { ok: false, problem: body?.problem ?? `fabrik-setup answered HTTP ${res.status}` };
}

/** The folder of fabrik's guides, and the file guides writes from them. */
export const GUIDES_FOLDER = resolve(HERE, "..", "docs", "guides");
export const GUIDES_FILE = join(HERE, "functions", "fabrik-apps", "guides.ts");

/** The guides in folder, in order: each one's topic, from its file name, its title, from its first line, and its text. */
export function readGuides(folder = GUIDES_FOLDER) {
  return readdirSync(folder).filter(name => name.endsWith(".md")).sort().map(name => {
    const named = /^\d+-([a-z0-9-]+)\.md$/.exec(name);
    if (!named) throw new Error(`${name} in ${folder} is not named <number>-<topic>.md.`);
    // A guide may open with fabrik's mark, a line of its own, for GitHub. The guide tool's text leaves it out.
    const text = readFileSync(join(folder, name), "utf8").replace(/\r\n?/g, "\n").replace(/^<img [^>]*>\n+/, "");
    const title = /^# (.+)\n/.exec(text)?.[1];
    if (!title) throw new Error(`${name} does not open with a "# " title.`);
    return { topic: named[1], title, text };
  });
}

/** guides.ts's text, made from the guides in folder. */
export function guidesSource(folder = GUIDES_FOLDER) {
  return "// Made by setup/build.mjs guides from docs/guides/. Run it again; do not edit.\n" +
    `export const GUIDES: { topic: string; title: string; text: string }[] = ${JSON.stringify(readGuides(folder), null, 2)};\n`;
}

/** The skills fabrik-apps serves, and the file skills writes from them. */
export const SKILLS_FOLDER = join(HERE, "skills");
export const SKILLS_FILE = join(HERE, "functions", "fabrik-apps", "skills.ts");
/** The plugin's humanizer checks, and the copy skills writes for fabrik-apps' check_text. */
export const CHECKS_SOURCE = resolve(HERE, "..", "plugins", "fabrik", "cli", "lib", "humanizer-checks.mjs");
export const CHECKS_FILE = join(HERE, "functions", "fabrik-apps", "humanizer-checks.mjs");

/** Every file of the skills in folder, as { path, text }, sorted by path: records/SKILL.md, design/references/tools.md. */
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
  // A Claude app ignores allowed-tools in a connector's skill (SEP-2640), so a served skill sets none. A SKILL.md is read
  // with its line endings made \n, so one saved on Windows is checked too, and one with no frontmatter is refused.
  for (const { path, text } of out) {
    if (!path.endsWith("/SKILL.md")) continue;
    const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text.replace(/\r\n?/g, "\n"))?.[1];
    if (front === undefined) throw new Error(`${path} in ${folder} has no frontmatter. A skill's SKILL.md opens with ---, its name and description, and --- again.`);
    if (/^allowed-tools\s*:/m.test(front)) throw new Error(`${path} in ${folder} sets allowed-tools, which a Claude app ignores in a connector's skill. Take it out.`);
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** skills.ts's text, made from the skills in folder: the same skills always give the same bytes. */
export function skillsSource(folder = SKILLS_FOLDER) {
  const files = Object.fromEntries(readSkills(folder).map(({ path, text }) => [path, text]));
  return "// Made by setup/build.mjs skills from setup/skills/. Run it again; do not edit.\n" +
    `export const SKILLS: Record<string, string> = ${JSON.stringify(files, null, 2)};\n`;
}

/** humanizer-checks.mjs's text for fabrik-apps: the plugin's file, under a line naming where it came from. */
export function checksSource(source = CHECKS_SOURCE) {
  return "// Made by setup/build.mjs skills from plugins/fabrik/cli/lib/humanizer-checks.mjs. Run it again; do not edit.\n" + readFileSync(source, "utf8");
}

/** Each function to deploy, with the name each file is deployed under, its full path, and content true on a file the
 * content bundle holds too. */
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

/** The list of every hosted function's files, FUNCTIONS.sha256, as fabrik update checks it. */
export const FUNCTIONS_LIST = join(HERE, "functions", "FUNCTIONS.sha256");
/** FUNCTIONS.sha256's text: one line per file, its SHA-256, two spaces, the function's name, / and the name the file
 * is deployed under, in order. */
export function functionsList(here = HERE) {
  return functions(here).flatMap(f => f.files.map(x => `${createHash("sha256").update(readFileSync(x.path)).digest("hex")}  ${f.name}/${x.name}\n`)).join("");
}

/** The folder of the card pages, and the content bundle's folder and file. */
export const CARDS_FOLDER = resolve(HERE, "..", "plugins", "fabrik", "cards");
export const CONTENT_FILE = join(HERE, "content", "content.json");
export const CONTENT_SERIAL_FILE = join(HERE, "functions", "fabrik-apps", "content-serial.ts");
const CONTENT_TS = join(HERE, "functions", "fabrik-apps", "content.ts");
const KEY_FROM = join(HERE, "functions", "fabrik-upgrade", "upgrade-key.ts");
export const KEY_COPY = join(HERE, "functions", "fabrik-apps", "upgrade-key.ts");

/** Each card page, by its file's name, as make-card.ts puts it in card.ts. login.html takes the vault's locking code,
 * vault-crypto.js, where it says /*VAULT_CRYPTO*\/, the word list, eff-short-words.js, where it says /*WORDLIST*\/,
 * the generator and strength check, password-tools.js, where it says /*PASSWORD_TOOLS*\/, and kit.html the Fraunces
 * subset, fraunces-subset.woff2, as base64, where it says __FRAUNCES__. */
export function readCards(folder = CARDS_FOLDER) {
  const parts = {
    "/*VAULT_CRYPTO*/": readFileSync(join(folder, "vault-crypto.js"), "utf8"),
    "/*WORDLIST*/": readFileSync(join(folder, "eff-short-words.js"), "utf8"),
    "/*PASSWORD_TOOLS*/": readFileSync(join(folder, "password-tools.js"), "utf8"),
    "__FRAUNCES__": readFileSync(join(folder, "fraunces-subset.woff2")).toString("base64"),
  };
  const page = name => Object.entries(parts).reduce((text, [mark, code]) => text.replace(mark, () => code), readFileSync(join(folder, name), "utf8"));
  return Object.fromEntries(readdirSync(folder).filter(n => n.endsWith(".html")).sort().map(n => [n.replace(/\.html$/, ""), page(n)]));
}

/** CONTENT_API in content.ts: the card tools' version the pages need. */
export function contentApi(file = CONTENT_TS) {
  const found = /^export const CONTENT_API = ([0-9]+);$/m.exec(readFileSync(file, "utf8"));
  if (!found) throw new Error(`${file} holds no CONTENT_API.`);
  return Number(found[1]);
}

/** The bundle the last commit holds, or null. */
export function committedContent(file = CONTENT_FILE) {
  const out = spawnSync("git", ["show", `HEAD:./${basename(file)}`], { cwd: dirname(file), encoding: "utf8" });
  if (out.status !== 0) return null;
  try { return JSON.parse(out.stdout); } catch { return null; }
}

/** The content bundle's text: the committed serial when cards, guides and needs are the same, and one above it otherwise. */
export function contentSource({ cards = readCards(), guides = readGuides(), needs = contentApi(), committed = committedContent() } = {}) {
  const same = committed && committed.needs === needs && JSON.stringify(committed.cards) === JSON.stringify(cards) && JSON.stringify(committed.guides) === JSON.stringify(guides);
  const serial = same ? committed.serial : (committed?.serial ?? 0) + 1;
  return `${JSON.stringify({ serial, needs, cards, guides }, null, 1)}\n`;
}

/** content-serial.ts's text, for a bundle of serial. */
export const contentSerialSource = serial => "// Made by setup/build.mjs content: the serial of the content bundle whose cards and guides card.ts and guides.ts hold.\n" +
  `// Run it again; do not edit.\nexport const BUILT_SERIAL = ${serial};\n`;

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
