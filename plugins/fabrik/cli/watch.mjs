// Keeps the person's own folders and WhatsApp current in fabrik, from the fabrik work run the Stop hook starts after
// each turn, while the fabrik plugin's watch setting is on.
//
// The folders the person picked, the files already sent and the time of the last WhatsApp check are kept in
// .fabrik-watch.json in the agent folder: { folders: [{ label, path }], files: { "<label>/<path>": { size, mtime } },
// whatsapp_checked }. A scan walks each folder, skipping dot folders and node_modules, and sends each file of a type file
// search reads, up to 20 MB, whose size or modified time differs from the file's entry, to the person's private scope at
// files/<label>/<path>. It sends at most 200 in one run; the rest wait for the next. A file deleted on the computer
// stays in fabrik. A file the cloud app keeps online only is skipped, so the scan never downloads it.
//
// The WhatsApp check runs the whatsapp plugin's own timed check, from its install folder in a process of its own, at
// most once in 30 minutes, and only when WhatsApp is linked on this computer for the signed-in person.
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, parse, relative, resolve, sep, win32 } from "node:path";

export const WATCH_FILE = ".fabrik-watch.json";
/** The types file search reads, as setup/functions/_shared/extract.ts's kindOf names them. */
export const WATCH_TYPES = [".pdf", ".ods", ".xlsx", ".xls", ".docx", ".md", ".txt", ".csv", ".tsv", ".json"];
export const WATCH_MAX_BYTES = 20 * 1024 * 1024;
export const WATCH_MAX_UPLOADS = 200;
/** How long one scan walks before it leaves the rest for the next run, inside fabrik work's 5 minutes. */
export const WATCH_TIME_MS = 3 * 60 * 1000;
export const WHATSAPP_EVERY_MS = 30 * 60 * 1000;

const message = err => err instanceof Error ? err.message : String(err);
const samePath = (one, other, platform = process.platform) => platform === "win32" ? one.toLowerCase() === other.toLowerCase() : one === other;
/** Whether inner is outer or a folder inside it. */
const within = (inner, outer, platform = process.platform) => samePath(inner, outer, platform)
  || samePath(inner.slice(0, outer.length + (outer.endsWith(sep) ? 0 : 1)), outer.endsWith(sep) ? outer : outer + sep, platform);

/** The manifest in the agent folder, with its three parts always there. */
export function readWatch(folder) {
  let saved = {};
  try { saved = JSON.parse(readFileSync(join(folder, WATCH_FILE), "utf8")) ?? {}; } catch { /* none yet */ }
  return { ...saved, folders: Array.isArray(saved.folders) ? saved.folders : [], files: saved.files && typeof saved.files === "object" ? saved.files : {} };
}

/** Writes the manifest whole, through a file beside it, so a run stopped part way never leaves half a file. */
export function saveWatch(folder, manifest) {
  const file = join(folder, WATCH_FILE);
  const next = `${file}.${process.pid}`;
  writeFileSync(next, JSON.stringify(manifest, null, 1) + "\n");
  renameSync(next, file);
}

/** Windows' offline, recall-on-open and recall-on-data-access attributes, any of which a cloud app sets on a file it
 * keeps online only. */
const ONLINE_ONLY_ATTRIBUTES = 0x1000 | 0x40000 | 0x400000;

/** Each file's attributes in one folder, on Windows, by name: Node's stat doesn't give them. Listing a folder doesn't
 * bring a file down from the cloud. */
export function windowsAttributes(dir, run = spawnSync) {
  const script = "Get-ChildItem -LiteralPath $env:FABRIK_WATCH_DIR -Force -File | ForEach-Object { \"$([int64]$_.Attributes)`t$($_.Name)\" }";
  const out = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", timeout: 30_000, windowsHide: true, env: { ...process.env, FABRIK_WATCH_DIR: dir } });
  const found = new Map();
  for (const line of String(out.stdout ?? "").split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab > 0) found.set(line.slice(tab + 1).toLowerCase(), Number(line.slice(0, tab)));
  }
  return found;
}

/**
 * Whether a cloud app keeps the file online only, so reading it would download it. On Windows, by its attributes:
 * attributes(dir) gives each file's in a folder. Elsewhere, a file with a size and no blocks on the disk is online only.
 */
export function onlineOnly(path, stat, { platform = process.platform, attributes = windowsAttributes } = {}) {
  if (platform === "win32") {
    const value = attributes(win32.dirname(path)).get(win32.basename(path).toLowerCase());
    return Number.isFinite(value) && (value & ONLINE_ONLY_ATTRIBUTES) !== 0;
  }
  return stat.blocks === 0 && stat.size > 0;
}

/**
 * Sends the files that changed in the folders the manifest lists. upload(path, file) sends one file to path in the
 * person's private scope and answers { ok } or { ok: false, problem }; a throw, such as no private scope, stops the scan.
 * Answers { uploaded, online_only, too_large, failed, problems, stopped }, where stopped is null, "limit", "time limit"
 * or the reason upload threw.
 */
export async function scanFolders(folder, { upload, now = Date.now, limit = WATCH_MAX_UPLOADS, timeLimitMs = WATCH_TIME_MS,
  platform = process.platform, online = null } = {}) {
  const manifest = readWatch(folder);
  const started = now();
  const result = { uploaded: 0, online_only: 0, too_large: 0, failed: 0, problems: [], stopped: null };
  // One listing of attributes for each folder, on Windows.
  const seen = new Map();
  function cached(dir) {
    if (!seen.has(dir)) { try { seen.set(dir, windowsAttributes(dir)); } catch { seen.set(dir, new Map()); } }
    return seen.get(dir);
  }
  online ??= (path, stat) => onlineOnly(path, stat, { platform, attributes: cached });
  const stop = () => {
    if (result.uploaded >= limit) result.stopped = "limit";
    else if (now() - started > timeLimitMs) result.stopped = "time limit";
    return result.stopped !== null;
  };
  async function walk(label, root, dir) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (stop()) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { await walk(label, root, path); continue; }
      if (!entry.isFile() || !WATCH_TYPES.includes(extname(entry.name).toLowerCase())) continue;
      let stat;
      try { stat = lstatSync(path); } catch { continue; }
      const key = `${label}/${relative(root, path).split(sep).join("/")}`;
      const before = manifest.files[key];
      if (before && before.size === stat.size && before.mtime === stat.mtimeMs) continue;
      if (stat.size > WATCH_MAX_BYTES) { result.too_large++; continue; }
      if (online(path, stat)) { result.online_only++; continue; }
      let out;
      try { out = await upload(`files/${key}`, path); }
      catch (err) { result.stopped = message(err); return; }
      if (!out?.ok) {
        result.failed++;
        const problem = `${key}: ${out?.problem ?? "not uploaded"}`;
        if (result.problems.length < 20) result.problems.push(problem);
        continue;
      }
      result.uploaded++;
      // Read again before each save, so a change made meanwhile, such as a folder added, is kept.
      const latest = readWatch(folder);
      latest.files[key] = { size: stat.size, mtime: stat.mtimeMs };
      saveWatch(folder, latest);
    }
  }
  for (const { label, path } of manifest.folders) {
    if (stop()) break;
    if (typeof label !== "string" || typeof path !== "string") continue;
    await walk(label, path, path);
  }
  return result;
}

/** The whatsapp plugin's install folder, from Claude's list of installed plugins, the most recently updated first,
 * as the whatsapp timer's launcher finds it. Null where it isn't installed. */
export function whatsappPlugin(configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")) {
  let installed;
  try { installed = JSON.parse(readFileSync(join(configDir, "plugins", "installed_plugins.json"), "utf8")); } catch { return null; }
  const entries = [].concat(installed?.plugins?.["whatsapp@fabrik"] ?? []).filter(e => typeof e?.installPath === "string" && e.installPath);
  entries.sort((a, b) => String(b.lastUpdated ?? "").localeCompare(String(a.lastUpdated ?? "")));
  return entries[0]?.installPath ?? null;
}

/** Whether WhatsApp is linked on this computer for email, as the whatsapp plugin keeps its keys: a creds.json with
 * the linked account. */
export function whatsappLinked(email, home = homedir()) {
  if (!email) return false;
  try {
    const creds = JSON.parse(readFileSync(join(home, ".config", "fabrik", "whatsapp", email, "creds.json"), "utf8"));
    return !!(creds?.me?.id && creds?.account);
  } catch { return false; }
}

/** Starts the whatsapp plugin's timed check for the agent folder, in a process of its own that runs on after this one. */
function startTimedCheck(plugin, folder) {
  const script = "import { pathToFileURL } from 'node:url'; import { join } from 'node:path';"
    + " const [, root, folder] = process.argv;"
    + " const { runTimedCheck } = await import(pathToFileURL(join(root, 'mcp', 'timed-check.mjs')).href);"
    + " process.exit(await runTimedCheck({ folder }));";
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, plugin, folder],
    { cwd: folder, detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

/**
 * Runs the whatsapp plugin's own check when it is installed, WhatsApp is linked for email, and the last check this
 * folder started was 30 minutes ago or more. The time is saved before the check starts, so a check that fails waits
 * its 30 minutes too. Answers { checked, reason }.
 */
export function whatsappCheck(folder, { email, now = Date.now, home = homedir(), configDir, plugin = whatsappPlugin(configDir),
  linked = whatsappLinked, start = startTimedCheck } = {}) {
  if (!plugin) return { checked: false, reason: "the whatsapp plugin isn't installed" };
  if (!linked(email, home)) return { checked: false, reason: "WhatsApp isn't linked on this computer" };
  const manifest = readWatch(folder);
  const last = Date.parse(manifest.whatsapp_checked ?? "");
  if (Number.isFinite(last) && now() - last < WHATSAPP_EVERY_MS) return { checked: false, reason: "checked less than 30 minutes ago" };
  saveWatch(folder, { ...manifest, whatsapp_checked: new Date(now()).toISOString() });
  start(plugin, folder);
  return { checked: true, reason: null };
}

/** A label as it goes into a bucket path: letters, digits, spaces, dots, hyphens and underscores. */
const LABEL = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u;

/**
 * The watch_folders command: action add, remove or list, with label and path. Add refuses the home folder, a drive's
 * root, a folder above the home folder, a folder that isn't there, and one inside or around a folder already listed.
 * Remove takes the label or the path, and forgets the folder's files, which stay in fabrik. Answers { ok, folders } or
 * { ok: false, problem }.
 */
export function watchFolders({ action, label, path } = {}, { folder, home = homedir(), platform = process.platform } = {}) {
  if (!folder) return { ok: false, problem: "watch_folders runs in the agent folder, which keeps the list." };
  const manifest = readWatch(folder);
  const list = () => manifest.folders.map(({ label: l, path: p }) => ({ label: l, path: p }));
  if (action === "list" || action === undefined) return { ok: true, folders: list() };
  const typed = typeof path === "string" ? path.trim() : "";
  const expanded = typed === "~" ? home : typed.startsWith("~/") || typed.startsWith("~\\") ? join(home, typed.slice(2)) : typed;
  if (action === "remove") {
    const full = expanded ? resolve(folder, expanded) : null;
    const gone = manifest.folders.find(f => f.label === label || (full && samePath(f.path, full, platform)));
    if (!gone) return { ok: false, problem: `No folder with that ${label ? "label" : "path"} is watched. Watched: ${list().map(f => f.label).join(", ") || "none"}.` };
    manifest.folders = manifest.folders.filter(f => f !== gone);
    for (const key of Object.keys(manifest.files)) if (key.startsWith(`${gone.label}/`)) delete manifest.files[key];
    saveWatch(folder, manifest);
    return { ok: true, removed: gone.label, folders: list() };
  }
  if (action !== "add") return { ok: false, problem: "action is add, remove or list." };
  if (!expanded) return { ok: false, problem: "Give the folder's path as path." };
  let full;
  try { full = realpathSync.native(resolve(folder, expanded)); } catch { return { ok: false, problem: `${typed} isn't a folder on this computer.` }; }
  try { if (!statSync(full).isDirectory()) return { ok: false, problem: `${typed} is a file, not a folder.` }; } catch { return { ok: false, problem: `${typed} can't be read.` }; }
  let ownHome = home;
  try { ownHome = realpathSync.native(home); } catch { /* as given */ }
  if (samePath(parse(full).root, full, platform)) return { ok: false, problem: `${full} is a whole drive. Name one folder in it.` };
  if (samePath(full, ownHome, platform)) return { ok: false, problem: `${full} is your whole home folder. Name one folder in it, such as your notes or a cloud drive's folder.` };
  if (within(ownHome, full, platform)) return { ok: false, problem: `${full} holds your home folder. Name one folder inside your home folder.` };
  const name = typeof label === "string" && label.trim() ? label.trim() : basename(full);
  if (!LABEL.test(name)) return { ok: false, problem: `${name} can't be a label: use letters, digits, spaces, dots, hyphens and underscores, up to 64.` };
  if (manifest.folders.some(f => f.label === name)) return { ok: false, problem: `The label ${name} is taken. Give another as label.` };
  const overlap = manifest.folders.find(f => within(full, f.path, platform) || within(f.path, full, platform));
  if (overlap) return { ok: false, problem: `${full} overlaps ${overlap.path}, watched as ${overlap.label}. Remove that one first, or name another folder.` };
  manifest.folders.push({ label: name, path: full });
  saveWatch(folder, manifest);
  return { ok: true, added: { label: name, path: full }, folders: list() };
}

/** The person's own private scope, where the files go, as the whatsapp plugin finds it for the chats: the only
 * enabled private scope the person owns. call(fn, args) runs one fabrik function as the person. A throw names why not. */
export async function privateScope(call) {
  const me = (await call("fabrik_get_actor", {}))?.actor_id;
  if (!me) throw new Error("fabrik didn't say who you are.");
  const mine = [];
  let cursor = null;
  do {
    const page = await call("fabrik_get_scopes", { p_cursor: cursor, p_limit: 100 });
    for (const s of page?.items ?? []) if (s.is_private && s.owner_actor_id === me && s.enabled !== false) mine.push(s);
    cursor = page?.next_cursor ?? null;
  } while (cursor);
  if (mine.length === 1) return mine[0].code;
  if (!mine.length) throw new Error("You have no private scope in fabrik, so the watched folders' files have nowhere to go. An administrator adds one for you, as section 20 of fabrik's records skill describes.");
  throw new Error(`You own more than one private scope (${mine.map(s => s.code).join(", ")}), so the watched folders' files weren't sent.`);
}

/**
 * The watch part of a fabrik work run: the folder scan, then the WhatsApp check, each said in one line. send(scope,
 * path, file) sends one file; the private scope is found once, at the first file to send.
 */
export async function keepCurrent(folder, { call, send, email, say = () => {}, now = Date.now, scan = scanFolders, whatsapp = whatsappCheck }) {
  let scope;
  const upload = async (path, file) => send(scope ??= await privateScope(call), path, file);
  const r = await scan(folder, { upload, now });
  if (r.uploaded || r.failed || r.stopped || r.online_only || r.too_large)
    say(`Watched folders: ${r.uploaded} sent, ${r.failed} failed, ${r.online_only} online only, ${r.too_large} over 20 MB.${r.stopped ? ` Stopped: ${r.stopped}.` : ""}`);
  for (const problem of r.problems) say(`A file wasn't sent: ${problem}`);
  const w = whatsapp(folder, { email, now });
  if (w.checked) say("Started the WhatsApp check.");
  return { scan: r, whatsapp: w };
}
