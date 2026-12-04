// fabrik export: every record the signed-in person may read, written to a folder on this computer as Markdown, one file
// per record, with a folder for each scope and one inside it for each kind. The person's own read grants decide what is
// written, since every read runs as them.
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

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

/**
 * The export. call(fn, args) runs one fabrik function as the person and throws on a refusal. Returns { ok, folder,
 * records, scopes, failed }, where failed lists each record that could not be read, or { ok: false, problem }.
 */
export async function exportMarkdown({ call, folder, now = new Date(), say = () => {} }) {
  if (existsSync(folder) && readdirSync(folder).length) return { ok: false, problem: `${folder} is not empty. Name an empty or new folder with --to.` };
  const scopeList = (await allPages(cursor => call("fabrik_get_scopes", { p_limit: PAGE, ...(cursor ? { p_cursor: cursor } : {}) }))).items;
  // The first page's cutoff holds every later page to the same moment, so a save during the export can't skip or repeat a record.
  const listed = await allPages((cursor, first) => call("fabrik_find_records", {
    p_limit: PAGE, ...(cursor !== null ? { p_cursor: cursor } : {}), ...(first?.cutoff != null ? { p_cutoff: first.cutoff } : {}) }));
  const records = listed.items;
  say(`Reading ${records.length} records from ${scopeList.length} scopes.`);

  // A folder for each scope, by its name, made unique by its code where two names meet.
  const scopeDir = new Map(), used = new Set();
  for (const s of scopeList) {
    const base = slug(s.display_name || s.code);
    let name = used.has(base) ? `${base}-${slug(s.code)}` : base;
    for (let n = 2; used.has(name); n++) name = `${base}-${slug(s.code)}-${n}`;
    used.add(name);
    scopeDir.set(s.scope_id, name);
  }
  const files = new Map(), taken = new Set();
  for (const r of records) {
    const dir = join(folder, scopeDir.get(r.scope_id) ?? "other", slug(r.kind));
    const base = slug(r.title), id = String(r.record_id).slice(0, 8);
    let file = join(dir, `${base}.md`);
    if (taken.has(file)) file = join(dir, `${base}-${id}.md`);
    // A title can itself read like another record's numbered name, so count on until the name is free.
    for (let n = 2; taken.has(file); n++) file = join(dir, `${base}-${id}-${n}.md`);
    taken.add(file);
    files.set(r.record_id, file);
  }

  const failed = [];
  let done = 0;
  const shown = await eachAtOnce(records, async r => {
    try { return await call("fabrik_show_record", { p_record: r.record_id }); }
    catch (err) { failed.push({ record_id: r.record_id, title: r.title, problem: err instanceof Error ? err.message : String(err) }); return null; }
    finally { if (++done % 100 === 0) say(`Read ${done} of ${records.length}.`); }
  });

  if (existsSync(folder) && readdirSync(folder).length) return { ok: false, problem: `${folder} is not empty. Name an empty or new folder with --to.` };
  mkdirSync(folder, PRIVATE_DIR);
  chmodSync(folder, 0o700);
  records.forEach((r, i) => {
    if (!shown[i]) return;
    const file = files.get(r.record_id);
    mkdirSync(dirname(file), PRIVATE_DIR);
    writeFileSync(file, renderRecord(shown[i], { file, files, savedBy: r.saved_by }), PRIVATE_FILE);
  });

  // README.md: each scope, and each of its records by kind, linked.
  const readme = join(folder, "README.md");
  const lines = [`# fabrik export`, "", `Exported ${now.toISOString()}: ${records.length - failed.length} records from ${scopeList.length} scopes.`, ""];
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
  if (failed.length) lines.push("## Not exported", "", ...failed.map(f => `- ${f.title} (${f.record_id}): ${f.problem}`), "");
  writeFileSync(readme, lines.join("\n"), PRIVATE_FILE);
  return { ok: true, folder, records: records.length - failed.length, scopes: scopeList.length, failed };
}
