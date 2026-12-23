import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { backupRecords } from "./lib/export-markdown.mjs";
import { lastLine, supabase } from "./lib/supabase-cli.mjs";

export const STATE_FILE = ".fabrik-backup.json";
export const INDEX_FILE = "backup.json";
export const EVERY_DAYS = 7;
export const PLAN_DAYS = { free: 0, pro: 7, team: 14, enterprise: 30 };
const AT_ONCE = 4;
const PAGE = 1000;
const DAY = 24 * 60 * 60 * 1000;

export const BACKUP_USAGE = `Usage: node fabrik.mjs backup [--to <folder>] [--every <days>] [--project <ref> --email <email>]
       node fabrik.mjs backup --check [--every <days>]

backup copies what Supabase's own backups leave out to a folder on this computer or a drive: every file in each scope's
bucket you may read, checked against Storage, and every record you may read, as Markdown. Supabase backs up the database
alone, and only on a paid plan.

The first backup needs --to, an empty or new folder. Later runs use the same folder, copy only the files that changed,
check every copy already there, and write only the records that changed. Nothing is deleted from the backup: a file or
record gone from fabrik keeps its copy. --to with another folder starts a new backup there.

--check answers in JSON: where the backup is, when the last one was made, whether one is due, and the project's own
Supabase backups: its plan, its daily backups and how long they are kept, and Point-in-Time Recovery. --every sets how
many days may pass between backups, ${EVERY_DAYS} unless set.`;

const days = ms => Math.floor(ms / DAY);

function realPath(path) {
  const whole = resolve(path);
  if (existsSync(whole)) return realpathSync(whole);
  const up = dirname(whole);
  return up === whole ? whole : join(realPath(up), basename(whole));
}

export function readState(agentFolder) {
  const file = join(agentFolder, STATE_FILE);
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

function writeJson(file, value) {
  const part = `${file}.part`;
  writeFileSync(part, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(part, file);
}

function everyDays(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : null;
}

export async function supabaseBackups(ref, { client = null, cli = null } = {}) {
  let plan = null, body, via;
  try {
    if (client) {
      via = "token";
      const project = await client.call("GET", `/v1/projects/${encodeURIComponent(ref)}`);
      const org = project?.organization_slug ?? project?.organization_id;
      if (org) try { plan = (await client.call("GET", `/v1/organizations/${encodeURIComponent(org)}`))?.plan ?? null; } catch { plan = null; }
      body = await client.call("GET", `/v1/projects/${encodeURIComponent(ref)}/database/backups`);
    } else if (cli) {
      via = "cli";
      const work = mkdtempSync(join(tmpdir(), "fabrik-backups-"));
      let got;
      try { got = await supabase(["backups", "list", "--project-ref", ref, "--output", "json", "--workdir", work], { cmd: cli }); }
      finally { rmSync(work, { recursive: true, force: true }); }
      if (!got.ok) return { read: false, problem: `The Supabase CLI didn't list the project's backups: ${lastLine(got.err) || lastLine(got.out) || `it answered ${got.code}`}` };
      body = JSON.parse(got.out.slice(got.out.indexOf("{")));
    } else return { read: false, problem: "fabrik has no Supabase sign-in for this project, so it could not read the project's own backups." };
  } catch (err) {
    return { read: false, problem: `Supabase did not give the project's backups: ${err instanceof Error ? err.message : err}` };
  }
  const done = (body?.backups ?? []).filter(b => b?.status === "COMPLETED").map(b => b.inserted_at).filter(Boolean).sort();
  const pitr = body?.pitr_enabled === true;
  const physical = body?.physical_backup_data ?? {};
  const pitrDays = pitr && physical.earliest_physical_backup_date_unix && physical.latest_physical_backup_date_unix
    ? Math.round((physical.latest_physical_backup_date_unix - physical.earliest_physical_backup_date_unix) / 86400) : null;
  return {
    read: true, via, plan,
    daily: !pitr && (done.length > 0 || (plan !== null && PLAN_DAYS[plan] > 0)),
    kept_days: pitr ? pitrDays : plan in PLAN_DAYS ? PLAN_DAYS[plan] : done.length || null,
    pitr, backups: done.length, newest: done.at(-1) ?? null, oldest: done[0] ?? null,
    covers: "the database: records, settings and the list of files", leaves_out: "the files themselves, in Storage",
  };
}

export function copyPath(folder, bucket, path) {
  const parts = String(path).split("/");
  if (parts.some(p => !p || p === "." || p === ".." || p.includes("\0") || p.includes("\\"))) return null;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(bucket)) return null;
  return join(folder, "files", bucket, ...parts);
}

export function fileSha256(file) {
  if (!existsSync(file)) return null;
  const hash = createHash("sha256"), buffer = Buffer.alloc(1024 * 1024);
  const fd = openSync(file, "r");
  try { for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, n)); }
  finally { closeSync(fd); }
  return hash.digest("hex");
}

const md5Of = etag => { const m = /^"?([0-9a-f]{32})"?$/i.exec(String(etag ?? "")); return m ? m[1].toLowerCase() : null; };

async function eachAtOnce(items, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
    while (next < items.length) { const i = next++; await work(items[i], i); }
  }));
}

async function copyOne(store, f, to) {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  const part = `${to}.part`;
  const got = await store.download(f.bucket, f.path, part);
  if (!got.ok) { rmSync(part, { force: true }); return got; }
  const md5 = md5Of(f.etag);
  const problem = f.size !== null && got.size !== f.size ? `the copy is ${got.size} bytes, and Storage's is ${f.size}`
    : md5 && got.md5 !== md5 ? "the copy's MD5 is not Storage's"
    : fileSha256(part) !== got.sha256 ? "the copy read back from disk is not what was written" : null;
  if (problem) { rmSync(part, { force: true }); return { ok: false, problem }; }
  renameSync(part, to);
  return { ok: true, sha256: got.sha256 };
}

export async function backupFiles({ buckets, store, folder, kept = {}, now = new Date(), say = () => {}, save = () => {} }) {
  const at = now.toISOString();
  const listed = [], failed = [];
  for (const bucket of buckets) {
    try { for (const f of await store.list(bucket)) listed.push({ bucket, ...f }); }
    catch (err) { failed.push({ file: `${bucket}/`, problem: err instanceof Error ? err.message : String(err) }); }
  }
  const unlisted = new Set(failed.map(f => f.file.slice(0, -1)));
  mkdirSync(join(folder, "files"), { recursive: true, mode: 0o700 });
  const folds = existsSync(join(folder, "FILES"));
  const claimed = new Map(), clash = new Map();
  for (const f of listed) {
    const to = copyPath(folder, f.bucket, f.path);
    if (!to || !folds) continue;
    const name = to.normalize("NFC").toLowerCase(), key = `${f.bucket}/${f.path}`;
    if (claimed.has(name)) clash.set(key, claimed.get(name)); else claimed.set(name, key);
  }
  const index = {};
  let copied = 0, checked = 0, repaired = 0, bytes = 0, done = 0;
  say(`Backing up ${listed.length} files from ${buckets.length - unlisted.size} buckets.`);
  await eachAtOnce(listed, async f => {
    const key = `${f.bucket}/${f.path}`, was = kept[key];
    const to = copyPath(folder, f.bucket, f.path);
    try {
      if (!to) { failed.push({ file: key, problem: "its name can't be a file name on this computer" }); if (was) index[key] = was; return; }
      if (clash.has(key)) {
        failed.push({ file: key, problem: `the backup folder can't hold it beside ${clash.get(key)}, whose name differs only in upper and lower case. Rename one of them in fabrik.` });
        if (was) index[key] = was;
        return;
      }
      const same = was && !was.gone_since && was.size === f.size && was.etag === f.etag && was.updated === f.updated;
      if (same && existsSync(to) && statSync(to).size === was.size && fileSha256(to) === was.sha256) { checked++; index[key] = was; return; }
      const out = await copyOne(store, f, to);
      if (!out.ok) { failed.push({ file: key, problem: out.problem }); if (was) index[key] = was; return; }
      if (same) repaired++; else copied++;
      bytes += f.size ?? 0;
      index[key] = { size: f.size, etag: f.etag, updated: f.updated, sha256: out.sha256, copied_at: at };
    } finally {
      if (++done % 50 === 0) { say(`Backed up ${done} of ${listed.length} files.`); save({ ...kept, ...index }); }
    }
  });
  let gone = 0;
  for (const [key, was] of Object.entries(kept)) {
    if (index[key]) continue;
    const bucket = key.slice(0, key.indexOf("/"));
    if (unlisted.has(bucket)) { index[key] = was; continue; }
    index[key] = { ...was, gone_since: was.gone_since ?? at };
    gone++;
  }
  return { files: listed.length, copied, checked, repaired, gone, failed, bytes, index };
}

function backupFolder(folder, ref, email) {
  if (!existsSync(folder)) return { ok: true, index: null };
  if (!statSync(folder).isDirectory()) return { ok: false, problem: `${folder} is a file, not a folder.` };
  const indexFile = join(folder, INDEX_FILE);
  if (!existsSync(indexFile)) {
    if (readdirSync(folder).length) return { ok: false, problem: `${folder} holds other files. Name an empty or new folder, or one that holds a fabrik backup.` };
    return { ok: true, index: null };
  }
  let index;
  try { index = JSON.parse(readFileSync(indexFile, "utf8")); } catch { return { ok: false, problem: `${indexFile} can't be read, so this backup can't be brought up to date. Name a new folder.` }; }
  if (index.project_ref !== ref) return { ok: false, problem: `${folder} holds a backup of another fabrik, project ${index.project_ref}. Name another folder.` };
  if (index.made_by !== email) return { ok: false, problem: `${folder} holds ${index.made_by}'s backup. Name a folder of your own.` };
  return { ok: true, index };
}

export async function runBackup({ call, store, who, agentFolder, folder = null, every = null, now = new Date(), say = () => {} }) {
  const state = readState(agentFolder) ?? {};
  const target = folder ? resolve(agentFolder, folder) : state.folder;
  if (!target) return { ok: false, problem: "Name the folder for the backup with --to: a new or empty folder on this computer or a drive." };
  if (!folder && !existsSync(target)) return { ok: false, problem: `The backup folder ${target} isn't there. Connect the drive it is on, or name a new folder with --to.` };
  const chosen = backupFolder(target, who.ref, who.email);
  if (!chosen.ok) return chosen;
  const inside = realPath(target), agent = realPath(agentFolder);
  if (inside === agent || inside.startsWith(agent + sep))
    return { ok: false, problem: "The backup can't go inside the agent folder. Name a folder elsewhere, such as on a drive." };
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const index = chosen.index ?? { version: 1, project_ref: who.ref, made_by: who.email, made_at: now.toISOString(), runs: [], files: {}, records: {} };
  const indexFile = join(target, INDEX_FILE);
  const save = files => writeJson(indexFile, { ...index, files });

  const scopes = [];
  for (let cursor = null; ;) {
    const page = await call("fabrik_get_scopes", { p_limit: 100, ...(cursor ? { p_cursor: cursor } : {}) });
    scopes.push(...(page.items ?? []));
    cursor = page.next_cursor ?? null;
    if (cursor === null) break;
  }
  const buckets = scopes.filter(s => s.enabled !== false).map(s => s.code);
  const files = await backupFiles({ buckets, store, folder: target, kept: index.files, now, say, save });
  index.files = files.index;
  save(index.files);
  say("Backing up the records.");
  const records = await backupRecords({ call, folder: join(target, "records"), kept: index.records, now, say });
  index.records = records.index;

  const run = { at: now.toISOString(), finished_at: new Date().toISOString(), complete: !files.failed.length && !records.failed.length,
    files: files.files, copied: files.copied, checked: files.checked, repaired: files.repaired, files_gone: files.gone, bytes: files.bytes,
    records: records.records, records_written: records.written, records_gone: records.gone,
    failed: [...files.failed, ...records.failed.map(f => ({ record: f.title, problem: f.problem }))] };
  index.runs = [...(index.runs ?? []), { ...run, failed: run.failed.length }].slice(-50);
  writeJson(indexFile, index);
  writeFileSync(join(target, "README.md"), readme(index, run), { mode: 0o600 });
  writeJson(join(agentFolder, STATE_FILE), { folder: target, every_days: every ?? state.every_days ?? EVERY_DAYS, last_at: run.at, last: { ...run, failed: run.failed.length } });
  return { ok: true, folder: target, ...run };
}

function readme(index, run) {
  const files = Object.values(index.files), kept = files.filter(f => !f.gone_since);
  return [
    "# fabrik backup", "",
    `A backup of fabrik project ${index.project_ref}, made by ${index.made_by}. Last brought up to date ${run.at}.`, "",
    `- \`files/\`: ${kept.length} files from fabrik's Storage, a folder for each scope, as fabrik holds them.${files.length > kept.length ? ` ${files.length - kept.length} more are no longer in fabrik, and keep their copies here.` : ""}`,
    `- \`records/\`: ${run.records} records as Markdown, a folder for each scope. records/README.md lists them.`,
    "- `backup.json`: each file's size and SHA-256, each record's file, and each run.", "",
    "Supabase's own backups hold fabrik's database, and not these files. Keep this folder somewhere only you can open: it holds private records and files.",
    "",
  ].join("\n");
}

export async function checkBackup({ agentFolder, ref, every = null, now = new Date(), readSupabase = async () => ({ read: false, problem: "not read" }) }) {
  const state = readState(agentFolder) ?? {};
  if (every !== null) writeJson(join(agentFolder, STATE_FILE), { ...state, every_days: every });
  const everyDays = every ?? state.every_days ?? EVERY_DAYS;
  const age = state.last_at ? days(now - new Date(state.last_at)) : null;
  const complete = state.last?.complete !== false;
  return {
    ok: true, folder: state.folder ?? null, folder_here: state.folder ? existsSync(state.folder) : null, every_days: everyDays,
    last_at: state.last_at ?? null, age_days: age, last: state.last ?? null,
    due: !state.last_at || age >= everyDays || !complete,
    supabase: await readSupabase(ref),
  };
}

export function backupArgs(argv) {
  const out = { check: false, to: null, every: null, sign: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check") out.check = true;
    else if (["--to", "--every", "--project", "--email"].includes(a)) {
      if (argv[i + 1] === undefined) return { problem: `${a} needs a value.` };
      const v = argv[++i];
      if (a === "--to") out.to = v;
      else if (a === "--every") { out.every = everyDays(v); if (out.every === null) return { problem: "--every is a whole number of days, from 1 to 365." }; }
      else out.sign.push(a, v);
    } else return { problem: `${a} is not an option. ${BACKUP_USAGE}` };
  }
  if (out.check && out.to) return { problem: "--check reads the backup's settings; run backup --to without --check to back up." };
  return out;
}

export function storageStore(access) {
  const session = async () => { const s = await access(); if (!s.ok) throw new Error(s.problem); return s; };
  return {
    async list(bucket) {
      const files = [];
      const walk = async folder => {
        for (let offset = 0; ; offset += PAGE) {
          const s = await session();
          const res = await fetch(`${s.url}/storage/v1/object/list/${bucket}`, {
            method: "POST",
            headers: { apikey: s.key, Authorization: `Bearer ${s.token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ prefix: folder, limit: PAGE, offset, sortBy: { column: "name", order: "asc" } }),
          });
          const body = await res.json().catch(() => null);
          if (!res.ok) throw new Error(`${bucket}/${folder} could not be listed: ${body?.message ?? body?.error ?? `HTTP ${res.status}`}`);
          for (const one of body ?? []) {
            const path = folder ? `${folder}/${one.name}` : one.name;
            if (one.id === null) await walk(path);
            else files.push({ path, size: one.metadata?.size ?? null, etag: one.metadata?.eTag ?? null, updated: one.updated_at ?? one.created_at ?? null });
          }
          if ((body ?? []).length < PAGE) break;
        }
      };
      await walk("");
      return files;
    },
    async download(bucket, path, to) {
      const s = await session();
      const res = await fetch(`${s.url}/storage/v1/object/authenticated/${bucket}/${path.split("/").map(encodeURIComponent).join("/")}`, {
        headers: { apikey: s.key, Authorization: `Bearer ${s.token}` },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        return { ok: false, problem: `Storage refused the download: ${body?.message ?? body?.error ?? `HTTP ${res.status}`}` };
      }
      const sha = createHash("sha256"), md5 = createHash("md5");
      const fd = openSync(to, "w", 0o600);
      let size = 0;
      try {
        for await (const chunk of res.body ?? []) { sha.update(chunk); md5.update(chunk); writeSync(fd, chunk); size += chunk.length; }
      } finally { closeSync(fd); }
      return { ok: true, size, sha256: sha.digest("hex"), md5: md5.digest("hex") };
    },
  };
}
