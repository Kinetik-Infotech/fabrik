// fabrik export: every record the signed-in person may read, written to a folder on this computer as Markdown, one file
// per record, with a folder for each scope and one inside it for each kind. The person's own read grants decide what is
// written, since every read runs as them.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";

export const EXPORT_USAGE = `Usage: node fabrik.mjs export [--to <folder>] [--project <ref> --email <email>]

export writes every record you may read to a folder on this computer as Markdown. The folder holds a folder for each
scope, a folder inside it for each kind, and one file for each record. Each file holds the record's text, its fields
and links to the records it links to. README.md in the folder lists them all.

The folder is fabrik-export-<today> in the current folder, unless --to names another. It must be empty or not there
yet. Files in your scopes stay where they are.`;

/** The payload fields written as text under their own heading, rather than in the record's fields. */
const TEXT_FIELDS = ["summary", "statement", "text", "body", "description", "content", "notes", "note"];
const PAGE = 100;
const AT_ONCE = 8;
// The export holds private records, so only the person who ran it may open its folders and files, and no file is
// written over one already there.
const PRIVATE_DIR = { recursive: true, mode: 0o700 };
const PRIVATE_FILE = { mode: 0o600, flag: "wx" };

/** A name safe as a file or folder name on every computer: lower case, words joined by hyphens. */
export function slug(text, max = 60) {
  const s = String(text ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
  return s || "untitled";
}

/** A value YAML reads back as itself: JSON's quoting for a string, and the value as JSON for anything else. */
const yaml = v => JSON.stringify(v ?? null);

const heading = key => key.charAt(0).toUpperCase() + key.slice(1).replaceAll("_", " ");

/** A path from one file to another, with forward slashes, for a Markdown link. */
const linkPath = (from, to) => relative(dirname(from), to).split(sep).join("/");

/**
 * One record as Markdown. record is fabrik_show_record's answer, file the record's own path in the export, and files
 * a Map of every exported record's id to its path, so each link points at its target's file when the export holds it.
 */
export function renderRecord(record, { file, files = new Map(), savedBy } = {}) {
  const payload = record.payload ?? {};
  const front = [
    ["record_id", record.record_id], ["kind", record.kind], ["type", typeof payload.type === "string" ? payload.type : undefined],
    ["title", record.title], ["scope", record.scope_name], ["version", record.version_number],
    ["saved_at", record.saved_at], ["saved_by", savedBy], ["reason", record.reason],
  ].filter(([, v]) => v !== undefined && v !== null && v !== "");
  const texts = [], rest = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "type") continue;
    const long = typeof value === "string" && (TEXT_FIELDS.includes(key) || value.includes("\n") || value.length > 200);
    if (long && value.trim()) texts.push(`## ${heading(key)}\n\n${value.trim()}`);
    else if (value !== null && value !== "" && !(Array.isArray(value) && !value.length)) rest[key] = value;
  }
  const links = (record.links ?? []).map(l => {
    const target = files.get(l.target_record_id);
    const name = l.target_title || l.target_record_id;
    const to = target && file ? `[${name.replaceAll("]", "\\]")}](<${linkPath(file, target)}>)` : `${name} (${l.target_record_id})`;
    return `- ${l.relation}: ${to}${l.note ? ` (${l.note})` : ""}${l.target_deleted ? ", deleted" : ""}`;
  });
  return [
    "---", ...front.map(([k, v]) => `${k}: ${yaml(v)}`), "---", "",
    `# ${record.title || "Untitled"}`, "",
    ...texts.flatMap(t => [t, ""]),
    ...(links.length ? ["## Links", "", ...links, ""] : []),
    ...(Object.keys(rest).length ? ["## Fields", "", "```json", JSON.stringify(rest, null, 2), "```", ""] : []),
  ].join("\n");
}

/** Every page of a listing that pages by next_cursor. */
async function allPages(fetchPage) {
  const items = [];
  let cursor = null, first = null;
  do {
    const page = await fetchPage(cursor, first);
    first ??= page;
    items.push(...(page.items ?? []));
    cursor = page.next_cursor ?? null;
  } while (cursor !== null);
  return { items, first };
}

/** Runs work on each item, at most AT_ONCE at a time, keeping the order. */
async function eachAtOnce(items, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await work(items[i], i); }
  }));
  return out;
}

/** Every scope and every record the person may read, each record read whole with fabrik_show_record: { scopeList,
 * records, shown, failed }, shown in records' order, null for a record that could not be read, which failed lists. */
async function readAll(call, say) {
  const scopeList = (await allPages(cursor => call("fabrik_get_scopes", { p_limit: PAGE, ...(cursor ? { p_cursor: cursor } : {}) }))).items;
  // The first page's cutoff holds every later page to the same moment, so a save during the read can't skip or repeat a record.
  const listed = await allPages((cursor, first) => call("fabrik_find_records", {
    p_limit: PAGE, ...(cursor !== null ? { p_cursor: cursor } : {}), ...(first?.cutoff != null ? { p_cutoff: first.cutoff } : {}) }));
  const records = listed.items;
  say(`Reading ${records.length} records from ${scopeList.length} scopes.`);
  const failed = [];
  let done = 0;
  const shown = await eachAtOnce(records, async r => {
    try { return await call("fabrik_show_record", { p_record: r.record_id }); }
    catch (err) { failed.push({ record_id: r.record_id, title: r.title, problem: err instanceof Error ? err.message : String(err) }); return null; }
    finally { if (++done % 100 === 0) say(`Read ${done} of ${records.length}.`); }
  });
  return { scopeList, records, shown, failed };
}

/** A folder name for each scope, by its name, made unique by its code where two names meet. */
function scopeFolders(scopeList) {
  const scopeDir = new Map(), used = new Set();
  for (const s of scopeList) {
    const base = slug(s.display_name || s.code);
    let name = used.has(base) ? `${base}-${slug(s.code)}` : base;
    for (let n = 2; used.has(name); n++) name = `${base}-${slug(s.code)}-${n}`;
    used.add(name);
    scopeDir.set(s.scope_id, name);
  }
  return scopeDir;
}

/** The folder a record's file goes in, and the file name its title gives. */
const placeOf = (folder, scopeDir, r) => ({ dir: join(folder, scopeDir.get(r.scope_id) ?? "other", slug(r.kind)), base: slug(r.title), id: String(r.record_id).slice(0, 8) });

/**
 * Each record's file: Map of record_id to path. taken holds paths no record may take, and keep, a Map of record_id to
 * the path an earlier backup gave it, keeps that path while the record's scope, kind and title still give it, so two
 * records of one title keep their own names from one backup to the next.
 */
function placeRecords(folder, scopeDir, records, { taken = new Set(), keep = new Map() } = {}) {
  const files = new Map();
  for (const r of records) {
    const was = keep.get(r.record_id);
    if (!was) continue;
    const { dir, base, id } = placeOf(folder, scopeDir, r);
    const name = basename(was);
    if (dirname(was) === dir && (name === `${base}.md` || name.startsWith(`${base}-${id}`)) && !taken.has(was)) { taken.add(was); files.set(r.record_id, was); }
  }
  for (const r of records) {
    if (files.has(r.record_id)) continue;
    const { dir, base, id } = placeOf(folder, scopeDir, r);
    let file = join(dir, `${base}.md`);
    if (taken.has(file)) file = join(dir, `${base}-${id}.md`);
    // A title can itself read like another record's numbered name, so count on until the name is free.
    for (let n = 2; taken.has(file); n++) file = join(dir, `${base}-${id}-${n}.md`);
    taken.add(file);
    files.set(r.record_id, file);
  }
  return files;
}

/** README.md's text: each scope, and each of its records by kind, linked, then what was left out and what is gone. */
function readmeText(readme, { title, said, scopeList, records, shown, files, failed, gone = [], leftOut = "Not exported" }) {
  const lines = [`# ${title}`, "", said, ""];
  for (const s of scopeList) {
    const mine = records.filter((r, i) => r.scope_id === s.scope_id && shown[i]);
    lines.push(`## ${s.display_name || s.code}${s.is_private ? " (private)" : ""}`, "");
    if (s.description) lines.push(s.description, "");
    if (!mine.length) { lines.push("No records.", ""); continue; }
    for (const kind of [...new Set(mine.map(r => r.kind))].sort()) {
      lines.push(`### ${heading(kind)}`, "");
      for (const r of mine.filter(m => m.kind === kind).sort((a, b) => String(a.title).localeCompare(String(b.title))))
        lines.push(`- [${String(r.title || "Untitled").replaceAll("]", "\\]")}](<${linkPath(readme, files.get(r.record_id))}>)`);
      lines.push("");
    }
  }
  if (failed.length) lines.push(`## ${leftOut}`, "", ...failed.map(f => `- ${f.title} (${f.record_id}): ${f.problem}`), "");
  if (gone.length) lines.push("## No longer in fabrik", "", "Deleted in fabrik, or no longer yours to read, since the backup kept them.", "",
    ...gone.map(g => `- [${String(g.title || "Untitled").replaceAll("]", "\\]")}](<${linkPath(readme, g.path)}>), gone since ${g.gone_since}`), "");
  return lines.join("\n");
}

/**
 * The export. call(fn, args) runs one fabrik function as the person and throws on a refusal. Returns { ok, folder,
 * records, scopes, failed }, where failed lists each record that could not be read, or { ok: false, problem }.
 */
export async function exportMarkdown({ call, folder, now = new Date(), say = () => {} }) {
  if (existsSync(folder) && readdirSync(folder).length) return { ok: false, problem: `${folder} is not empty. Name an empty or new folder with --to.` };
  const { scopeList, records, shown, failed } = await readAll(call, say);
  const files = placeRecords(folder, scopeFolders(scopeList), records);

  if (existsSync(folder) && readdirSync(folder).length) return { ok: false, problem: `${folder} is not empty. Name an empty or new folder with --to.` };
  mkdirSync(folder, PRIVATE_DIR);
  chmodSync(folder, 0o700);
  records.forEach((r, i) => {
    if (!shown[i]) return;
    const file = files.get(r.record_id);
    mkdirSync(dirname(file), PRIVATE_DIR);
    writeFileSync(file, renderRecord(shown[i], { file, files, savedBy: r.saved_by }), PRIVATE_FILE);
  });

  const readme = join(folder, "README.md");
  writeFileSync(readme, readmeText(readme, { title: "fabrik export", said: `Exported ${now.toISOString()}: ${records.length - failed.length} records from ${scopeList.length} scopes.`,
    scopeList, records, shown, files, failed }), PRIVATE_FILE);
  return { ok: true, folder, records: records.length - failed.length, scopes: scopeList.length, failed };
}

/** Writes text to file unless the file already holds it: true when it wrote. Private where the drive keeps modes. */
function writeChanged(file, text) {
  if (existsSync(file) && readFileSync(file, "utf8") === text) return false;
  mkdirSync(dirname(file), PRIVATE_DIR);
  writeFileSync(file, text, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* a drive that keeps no modes */ }
  return true;
}

/**
 * The entries of a backup's records index whose path is a Markdown file inside the records folder: each part of the
 * path neither empty, . nor .., with no backslash or NUL. backup.json can be edited by hand, and a later run removes a
 * moved record's old file, so an entry pointing anywhere else is dropped and its file never touched.
 */
export function keptRecords(kept) {
  const safe = path => typeof path === "string" && path.endsWith(".md")
    && path.split("/").every(p => p && p !== "." && p !== ".." && !p.includes("\\") && !p.includes("\0"));
  return Object.fromEntries(Object.entries(kept && typeof kept === "object" ? kept : {}).filter(([, k]) => safe(k?.path)));
}

/**
 * The records part of fabrik backup: the same files as the export, in folder, brought up to date. Every record is read
 * again, and a file is written only when its text changed. A record whose title moved it has its old file removed. A
 * record an earlier backup holds that the person can no longer read keeps its file, listed in README.md under "No longer
 * in fabrik", and a record that could not be read this time keeps the file it had. kept is the last backup's index,
 * { [record_id]: { path, title, gone_since? } }, path relative to folder. Returns { ok, records, written, moved,
 * unchanged, gone, failed, index }, index being the new kept.
 */
export async function backupRecords({ call, folder, kept: given = {}, now = new Date(), say = () => {} }) {
  const kept = keptRecords(given);
  const { scopeList, records, shown, failed } = await readAll(call, say);
  const abs = rel => join(folder, ...String(rel).split("/"));
  const rel = file => relative(folder, file).split(sep).join("/");
  const listed = new Set(records.map(r => r.record_id));
  const unread = new Set(failed.map(f => f.record_id));
  const at = now.toISOString();
  const gone = Object.entries(kept).filter(([id]) => !listed.has(id)).map(([id, k]) => ({ record_id: id, title: k.title, path: abs(k.path), gone_since: k.gone_since ?? at }));
  // A gone record's file, and the file of a record that could not be read, keep their names.
  const taken = new Set(gone.map(g => g.path));
  const held = new Map();
  for (const id of unread) if (kept[id]) { taken.add(abs(kept[id].path)); held.set(id, abs(kept[id].path)); }
  const keep = new Map(Object.entries(kept).filter(([id]) => listed.has(id) && !unread.has(id)).map(([id, k]) => [id, abs(k.path)]));
  const files = placeRecords(folder, scopeFolders(scopeList), records.filter(r => !unread.has(r.record_id)), { taken, keep });
  for (const [id, path] of held) files.set(id, path);

  mkdirSync(folder, PRIVATE_DIR);
  // A moved record's old file is removed only when no record has its name now: another record may have taken it this run.
  const placed = new Set(files.values());
  let written = 0, moved = 0, unchanged = 0;
  records.forEach((r, i) => {
    if (!shown[i]) return;
    const file = files.get(r.record_id);
    if (writeChanged(file, renderRecord(shown[i], { file, files, savedBy: r.saved_by }))) written++; else unchanged++;
    const was = kept[r.record_id] && abs(kept[r.record_id].path);
    if (was && was !== file && !placed.has(was) && existsSync(was)) { rmSync(was); moved++; }
  });
  const readme = join(folder, "README.md");
  writeChanged(readme, readmeText(readme, { title: "fabrik records",
    said: `Backed up ${at}: ${records.length - failed.length} records from ${scopeList.length} scopes.`, scopeList, records, shown, files, failed, gone, leftOut: "Not backed up" }));

  const index = {};
  records.forEach(r => { if (files.has(r.record_id)) index[r.record_id] = { path: rel(files.get(r.record_id)), title: r.title }; });
  for (const g of gone) index[g.record_id] = { path: rel(g.path), title: g.title, gone_since: g.gone_since };
  return { ok: true, records: records.length - failed.length, written, moved, unchanged, gone: gone.length, failed, index };
}
