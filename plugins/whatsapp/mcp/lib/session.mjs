import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";

export const PROJECT_REF = /^[a-z0-9]{20}$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const ROW_LIMIT = 500;

export const UPLOAD_LIMIT = 6 * 1024 * 1024;

export const FILE_LIMIT = 50 * 1024 * 1024;

const BUCKET = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const CONTENT_TYPES = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".csv": "text/csv", ".json": "application/json", ".txt": "text/plain", ".md": "text/markdown",
  ".zip": "application/zip",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

const EMAIL = /^[^\s@/\\:*?"<>|]+@[^\s@/\\:*?"<>|]+$/;
export const accountEmail = value => {
  const email = String(value ?? "").trim().toLowerCase();
  return EMAIL.test(email) ? email : null;
};

export const sessionDir = ref => join(homedir(), ".config", "supabase-auth", ref);
export const sessionPath = (ref, email) => join(sessionDir(ref), `${email}.json`);

export function projectUrl(value) {
  let url;
  try { url = new URL(String(value).trim()); } catch { return null; }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
  return url.origin;
}

export function refFromUrl(url) {
  const [first, ...rest] = new URL(url).hostname.split(".");
  return PROJECT_REF.test(first) && rest.join(".") === "supabase.co" ? first : null;
}

export function readSession(ref, email) {
  const path = sessionPath(ref, email);
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0))
    throw new Error(`${path} is readable by other users or is a link. Delete it and sign in again.`);
  const value = JSON.parse(readFileSync(path, "utf-8"));
  const fields = ["url", "publishableKey", "email", "refreshToken"];
  if (value?.version !== 1 || !fields.every(one => typeof value[one] === "string" && value[one]) || !projectUrl(value.url))
    throw new Error(`${path} is not a valid session file. Delete it and sign in again.`);
  if (accountEmail(value.email) !== email) throw new Error(`${path} holds a session for ${value.email}. Delete it and sign in again.`);
  return value;
}

export function writeSession(ref, email, session) {
  const dir = sessionDir(ref);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dirname(dir), 0o700);
  chmodSync(dir, 0o700);
  const target = sessionPath(ref, email);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error(`${target} is a link. Delete it and sign in again.`);
  const temporary = join(dir, `.${process.pid}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ version: 1, ...session }, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try { renameSync(temporary, target); }
  catch (err) { rmSync(temporary, { force: true }); throw err; }
  return target;
}

async function answer(response, { keepBody = false } = {}) {
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (response.ok) return { ok: true, body };
  const said = body?.msg ?? body?.message ?? body?.error_description ?? body?.error ?? body?.problem;
  const failed = { ok: false, status: response.status, code: body?.error_code ?? body?.code, problem: typeof said === "string" ? said : `HTTP ${response.status}` };
  if (typeof body?.details === "string" && body.details !== "") {
    try { failed.details = JSON.parse(body.details); } catch { failed.details = body.details; }
  }
  return keepBody && body !== null ? { ...failed, body } : failed;
}

const headers = (key, token) => ({
  apikey: key,
  "Content-Type": "application/json",
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
});

export async function passwordSignIn(url, key, email, password) {
  return answer(await fetch(`${url}/auth/v1/token?grant_type=password`, { method: "POST", headers: headers(key), body: JSON.stringify({ email, password }) }));
}

export async function refreshSession(url, key, refreshToken) {
  return answer(await fetch(`${url}/auth/v1/token?grant_type=refresh_token`, { method: "POST", headers: headers(key), body: JSON.stringify({ refresh_token: refreshToken }) }));
}

export const verifiedFactors = user => (Array.isArray(user?.factors) ? user.factors : []).filter(f => f?.factor_type === "totp" && f?.status === "verified");

export function signInLevel(accessToken) {
  try { return JSON.parse(Buffer.from(String(accessToken).split(".")[1], "base64url").toString("utf-8")).aal === "aal2" ? "aal2" : "aal1"; }
  catch { return "aal1"; }
}

export async function enrolFactor(url, key, accessToken, friendlyName) {
  return answer(await fetch(`${url}/auth/v1/factors`, { method: "POST", headers: headers(key, accessToken), body: JSON.stringify({ factor_type: "totp", friendly_name: friendlyName, issuer: friendlyName }) }));
}

export async function removeFactor(url, key, accessToken, factorId) {
  return answer(await fetch(`${url}/auth/v1/factors/${encodeURIComponent(factorId)}`, { method: "DELETE", headers: headers(key, accessToken) }));
}

export async function verifyFactor(url, key, accessToken, factorId, code) {
  const challenge = await answer(await fetch(`${url}/auth/v1/factors/${encodeURIComponent(factorId)}/challenge`, { method: "POST", headers: headers(key, accessToken), body: "{}" }));
  if (!challenge.ok) return challenge;
  return answer(await fetch(`${url}/auth/v1/factors/${encodeURIComponent(factorId)}/verify`, { method: "POST", headers: headers(key, accessToken), body: JSON.stringify({ challenge_id: challenge.body.id, code }) }));
}

const ACCESS_MARGIN = 60_000;
const LOCK_STALE = 30_000;
const LOCK_WAIT = 10_000;
export const RATE_LIMITED = "Supabase is limiting sign-in renewals from this computer. Try again in a minute; the sign-in is still saved.";

const fresh = saved => typeof saved?.accessToken === "string" && saved.accessToken !== "" && Number(saved.expiresAt) - ACCESS_MARGIN > Date.now();
const fromSaved = saved => ({ ok: true, url: saved.url, key: saved.publishableKey, token: saved.accessToken, expiresAt: Number(saved.expiresAt) });

async function takeLock(ref, email) {
  const path = `${sessionPath(ref, email)}.lock`;
  const until = Date.now() + LOCK_WAIT;
  for (let pause = 100; ; pause = Math.min(pause * 1.5, 1000)) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(path, { force: true });
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
    try { if (Date.now() - lstatSync(path).mtimeMs > LOCK_STALE) { rmSync(path, { force: true }); continue; } }
    catch { continue; }
    if (Date.now() + pause > until) return null;
    await new Promise(done => setTimeout(done, pause));
  }
}

export async function sessionAccess(ref, email) {
  const before = readSession(ref, email);
  if (!before) return { ok: false, problem: `No session is saved for ${email} on project ${ref}.`, missing: true };
  if (fresh(before)) return fromSaved(before);
  const release = await takeLock(ref, email);
  if (!release) return { ok: false, problem: `Another program held the sign-in for ${email} for ${LOCK_WAIT / 1000} seconds. Try again in a minute; the sign-in is still saved.` };
  try {
    const saved = readSession(ref, email);
    if (!saved) return { ok: false, problem: `No session is saved for ${email} on project ${ref}.`, missing: true };
    if (fresh(saved)) return fromSaved(saved);
    const renewed = await refreshSession(saved.url, saved.publishableKey, saved.refreshToken);
    if (!renewed.ok && renewed.status === 429) return { ok: false, problem: RATE_LIMITED, rateLimited: true };
    if (!renewed.ok) return { ok: false, problem: renewed.problem, status: renewed.status };
    const user = renewed.body.user?.email;
    if (accountEmail(user) !== email) return { ok: false, problem: `The saved session is for ${user}, not ${email}.`, wrongUser: user };
    const expiresAt = renewed.body.expires_at ? renewed.body.expires_at * 1000 : Date.now() + renewed.body.expires_in * 1000;
    const { version: _version, ...kept } = saved;
    writeSession(ref, email, { ...kept, refreshToken: renewed.body.refresh_token, accessToken: renewed.body.access_token, expiresAt });
    return { ok: true, url: saved.url, key: saved.publishableKey, token: renewed.body.access_token, expiresAt };
  } finally {
    release();
  }
}

export async function setPassword(url, key, accessToken, password) {
  return answer(await fetch(`${url}/auth/v1/user`, { method: "PUT", headers: headers(key, accessToken), body: JSON.stringify({ password }) }));
}

export async function currentUser(url, key, accessToken) {
  return answer(await fetch(`${url}/auth/v1/user`, { headers: headers(key, accessToken) }));
}

export async function callRpc(url, key, accessToken, fn, schema, args = {}) {
  if (!NAME.test(String(fn))) return { ok: false, problem: `Not a function name: ${fn}` };
  if (schema !== undefined && !NAME.test(String(schema))) return { ok: false, problem: `Not a schema name: ${schema}` };
  if (args === null || typeof args !== "object" || Array.isArray(args)) return { ok: false, problem: "args must be an object of named arguments." };
  const profile = schema ? { "Content-Profile": schema, "Accept-Profile": schema } : {};
  const result = await answer(await fetch(`${url}/rest/v1/rpc/${fn}`, { method: "POST", headers: { ...headers(key, accessToken), ...profile }, body: JSON.stringify(args) }));
  if (result.ok && result.body?.refused === true)
    return { ok: false, status: 403, code: "42501", problem: typeof result.body.problem === "string" ? result.body.problem : "Refused" };
  if (result.ok && Array.isArray(result.body) && result.body.length > ROW_LIMIT)
    return { ok: true, body: result.body.slice(0, ROW_LIMIT), truncated: `first ${ROW_LIMIT} of ${result.body.length} rows` };
  return result;
}

const FUNCTION = /^[a-z0-9][a-z0-9_-]{0,62}$/;

export async function callFunction(url, key, accessToken, name, body = {}) {
  if (!FUNCTION.test(String(name))) return { ok: false, problem: `Not a hosted function name: ${name}` };
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { ok: false, problem: "body must be a JSON object." };
  return answer(await fetch(`${url}/functions/v1/${name}`, { method: "POST", headers: headers(key, accessToken), body: JSON.stringify(body) }), { keepBody: true });
}

function objectPath(path, { folder = false } = {}) {
  const value = String(path ?? "");
  if (value.length > 1024 || value.startsWith("/")) return null;
  const parts = (folder ? value.replace(/\/$/, "") : value).split("/");
  if (folder && value === "") return "";
  if (parts.some(part => part === "" || part === "." || part === "..")) return null;
  return parts.map(encodeURIComponent).join("/");
}

export const AGENT_FILES_LIMIT = 50;

export function agentFiles(folder, limit = AGENT_FILES_LIMIT) {
  if (!folder) return null;
  let files;
  try {
    files = readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isFile() && !entry.name.startsWith("."));
  } catch {
    return null;
  }
  const changed = name => { try { return lstatSync(join(folder, name)).mtimeMs; } catch { return 0; } };
  const names = files.map(entry => ({ name: entry.name, at: changed(entry.name) }))
    .sort((a, b) => b.at - a.at || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit)
    .map(one => one.name);
  return { names, count: files.length };
}

const samePath = (one, other) => process.platform === "win32" ? one.toLowerCase() === other.toLowerCase() : one === other;

export function uploadSource(folder, file, contentType) {
  if (folder && basename(String(file ?? "")).startsWith(".")) return { ok: false, problem: `${file} is hidden. Only files directly inside ${folder} that are not hidden can be uploaded.` };
  const source = folderFile(folder, file, { kind: "agent", limit: FILE_LIMIT, action: "uploaded" });
  if (!source.ok) return source;
  const type = contentType ?? CONTENT_TYPES[extname(source.name).toLowerCase()] ?? "application/octet-stream";
  return { ...source, contentType: type };
}

export function folderPath(folder, file, { kind, nested = false, action = "read" }) {
  const where = `${kind} folder`;
  const only = nested ? `Only files and folders inside ${folder}` : "Only files directly inside it";
  if (!folder) return { ok: false, problem: `No ${where} is set for this agent. The person sets ${kind}_folder in the fabrik plugin's settings.` };
  if (!isAbsolute(String(file ?? ""))) return { ok: false, problem: `The file must be given as a full path inside ${folder}.` };
  let root;
  try { root = realpathSync.native(folder); } catch { return { ok: false, problem: `The ${where} ${folder} does not exist.` }; }
  const target = resolve(file);
  const base = [resolve(folder), root].find(one => samePath(target, one) || samePath(target.slice(0, one.length + 1), one + sep));
  if (base === undefined) return { ok: false, problem: `${file} is outside the ${where}, ${folder}. ${only} can be ${action}.` };
  const parts = target.slice(base.length + 1).split(sep).filter(Boolean);
  if (!nested && parts.length !== 1) {
    return { ok: false, problem: `${file} is ${parts.length ? "in a folder within" : "outside"} the ${where}, ${folder}. ${only} can be ${action}.` };
  }
  if (nested && parts.some(part => part.startsWith("."))) return { ok: false, problem: `${file} is hidden, or in a hidden folder. Only files and folders inside ${folder} that are not hidden can be ${action}.` };
  for (let depth = 1; depth < parts.length; depth++) {
    const on = join(root, ...parts.slice(0, depth));
    let named;
    try { named = lstatSync(on); } catch { return { ok: false, problem: `No such folder: ${join(base, ...parts.slice(0, depth))}` }; }
    if (named.isSymbolicLink()) return { ok: false, problem: `${join(base, ...parts.slice(0, depth))} is a link. ${only} can be ${action}.` };
    if (!named.isDirectory()) return { ok: false, problem: `${join(base, ...parts.slice(0, depth))} is not a folder.` };
  }
  const linked = nested ? only : `Only files directly inside ${folder}`;
  return { ok: true, root, name: parts.at(-1) ?? basename(root), path: join(root, ...parts), parts, linked, action };
}

export function folderFile(folder, file, { kind, limit, nested = false, action: verb }) {
  const found = folderPath(folder, file, { kind, nested, action: verb });
  if (!found.ok) return found;
  const { name, path, linked, action } = found;
  if (!found.parts.length) return { ok: false, problem: `${file} is not a file.` };
  if (constants.O_NOFOLLOW === undefined) {
    let named;
    try { named = lstatSync(path); } catch { return { ok: false, problem: `No such file: ${file}` }; }
    if (named.isSymbolicLink()) return { ok: false, problem: `${file} is a link. ${linked} can be ${action}.` };
  }
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (err) {
    if (err?.code === "ELOOP" || err?.code === "EMLINK") return { ok: false, problem: `${file} is a link. ${linked} can be ${action}.` };
    if (err?.code === "EACCES" || err?.code === "EPERM") return { ok: false, problem: `${file} cannot be read by this agent.` };
    if (err?.code === "ENOENT") return { ok: false, problem: `No such file: ${file}` };
    return { ok: false, problem: `${file} could not be opened: ${err?.message ?? err}` };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) return { ok: false, problem: `${file} is not a file.` };
    const most = `${limit / (1024 * 1024)} MB`;
    if (opened.size > limit) return { ok: false, problem: `${file} is over ${most}, the largest file these tools ${found.action === "uploaded" ? "upload" : "read"}.` };
    const buffer = Buffer.allocUnsafe(opened.size + 1);
    let length = 0, read;
    while (length < buffer.length && (read = readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += read;
    if (length !== opened.size) return { ok: false, problem: `${file} changed while it was being read. Try again.` };
    return { ok: true, name, body: buffer.subarray(0, length) };
  } finally {
    closeSync(fd);
  }
}

export function agentJson(folder, file) {
  if (!folder) return { ok: false, problem: "No agent folder is set for this agent. The person sets agent_folder in the fabrik plugin's settings." };
  const source = folderFile(folder, file, { kind: "agent", limit: UPLOAD_LIMIT });
  if (!source.ok) return source;
  try {
    return { ok: true, value: JSON.parse(source.body.toString("utf-8")) };
  } catch (err) {
    return { ok: false, problem: `${file} is not JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function writeAgentFile(folder, file, text, { check = false } = {}) {
  if (!folder) return { ok: false, problem: "No agent folder is set for this agent. The person sets agent_folder in the fabrik plugin's settings." };
  if (!isAbsolute(String(file ?? ""))) return { ok: false, problem: `The file must be given as a full path inside ${folder}.` };
  let root;
  try { root = realpathSync.native(folder); } catch { return { ok: false, problem: `The agent folder ${folder} does not exist.` }; }
  const name = basename(file);
  const parent = resolve(dirname(file));
  if (!samePath(parent, resolve(folder)) && !samePath(parent, root) || name === "" || name === "." || name === ".." || name.startsWith(".")) {
    return { ok: false, problem: `${file} is not a file name directly inside the agent folder, ${folder}.` };
  }
  if (check) {
    try { lstatSync(join(root, name)); return { ok: false, problem: `${file} already exists. Name a new file; nothing is replaced.` }; }
    catch (err) { if (err?.code !== "ENOENT") return { ok: false, problem: `${file} could not be checked: ${err?.message ?? err}` }; }
    return { ok: true };
  }
  let fd;
  try { fd = openSync(join(root, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600); }
  catch (err) {
    if (err?.code === "EEXIST") return { ok: false, problem: `${file} already exists. Name a new file; nothing is replaced.` };
    return { ok: false, problem: `${file} could not be written: ${err?.message ?? err}` };
  }
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { ok: true, file: join(parent, name), bytes: Buffer.byteLength(text) };
}

export function placeAt(target, pointer, value) {
  if (pointer === "") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, problem: "A file placed at the empty pointer must hold a JSON object." };
    return { ok: true, value };
  }
  if (!String(pointer).startsWith("/")) return { ok: false, problem: `Not a JSON pointer: ${pointer}` };
  const keys = pointer.slice(1).split("/").map(part => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  const copy = structuredClone(target);
  let place = copy;
  for (const key of keys.slice(0, -1)) {
    if (place === null || typeof place !== "object" || Array.isArray(place) || !(key in place)) return { ok: false, problem: `${pointer} does not lead to a place in args.` };
    place = place[key];
  }
  if (place === null || typeof place !== "object" || Array.isArray(place)) return { ok: false, problem: `${pointer} does not lead to a place in args.` };
  place[keys.at(-1)] = value;
  return { ok: true, value: copy };
}

export const contentTypeFor = name => CONTENT_TYPES[extname(String(name)).toLowerCase()] ?? "application/octet-stream";

export const RESUMABLE_PART = 6 * 1024 * 1024;
export const PART_RETRIES = 2;
const FINAL_REFUSALS = new Set([401, 403, 413]);

async function tusAnswer(response) {
  const text = await response.text();
  let said = text, status = response.status;
  try {
    const body = JSON.parse(text);
    said = body?.message ?? body?.error ?? text;
    if (/^\d{3}$/.test(String(body?.statusCode ?? ""))) status = Number(body.statusCode);
  } catch { }
  return { ok: false, status, problem: String(said || `HTTP ${response.status}`).trim() };
}

async function heldTo(place, auth) {
  try {
    const head = await fetch(place, { method: "HEAD", headers: auth });
    const offset = head.headers.get("upload-offset");
    return head.ok && offset !== null && /^\d+$/.test(offset) ? Number(offset) : null;
  } catch { return null; }
}

const currentToken = async accessToken => typeof accessToken === "function" ? accessToken() : accessToken;

export async function resumableUpload(url, key, accessToken, bucket, path, size, read, contentType, overwrite = false) {
  if (!BUCKET.test(String(bucket))) return { ok: false, problem: `Not a bucket name: ${bucket}` };
  if (!objectPath(path)) return { ok: false, problem: `Not a path inside a bucket: ${path}` };
  const b64 = value => Buffer.from(String(value)).toString("base64");
  const auth = async () => ({ apikey: key, Authorization: `Bearer ${await currentToken(accessToken)}`, "Tus-Resumable": "1.0.0",
    "x-upsert": overwrite ? "true" : "false" });
  const said = err => err instanceof Error ? err.message : String(err);
  let made;
  try { made = await fetch(`${url}/storage/v1/upload/resumable`, { method: "POST", headers: { ...await auth(), "Upload-Length": String(size),
    "Upload-Metadata": [`bucketName ${b64(bucket)}`, `objectName ${b64(path)}`, `contentType ${b64(contentType)}`, `cacheControl ${b64("3600")}`].join(",") } }); }
  catch (err) { return { ok: false, problem: `The upload of ${path} could not be started: ${said(err)}` }; }
  if (made.status !== 201 || !made.headers.get("location")) return tusAnswer(made);
  await made.body?.cancel();
  const place = new URL(made.headers.get("location"), url).href;
  const stopped = async answer => {
    try { const gone = await fetch(place, { method: "DELETE", headers: await auth() }); await gone.body?.cancel(); } catch { }
    return answer;
  };
  let offset = 0;
  while (offset < size) {
    const part = Buffer.alloc(Math.min(RESUMABLE_PART, size - offset));
    if (read(part, part.length, offset) !== part.length) return stopped({ ok: false, problem: `${path} changed while it was being uploaded. Try again.` });
    let sent, failed, now, tries = 0;
    for (let attempt = 0; attempt <= PART_RETRIES; attempt++) {
      let headers;
      try { headers = await auth(); }
      catch (err) { return stopped({ ok: false, problem: `The upload of ${path} stopped at byte ${offset} of ${size}: ${said(err)}` }); }
      if (attempt > 0 && await heldTo(place, headers) === offset + part.length) { failed = null; now = offset + part.length; break; }
      tries++;
      try { sent = await fetch(place, { method: "PATCH", headers: { ...headers, "Upload-Offset": String(offset), "Content-Type": "application/offset+octet-stream" }, body: part }); }
      catch (err) { failed = { problem: said(err) }; continue; }
      if (sent.status === 204) { failed = null; now = Number(sent.headers.get("upload-offset")); await sent.body?.cancel(); break; }
      failed = await tusAnswer(sent);
      if (FINAL_REFUSALS.has(failed.status)) break;
    }
    if (failed) return stopped({ ok: false, partFailed: true, problem: `The upload of ${path} stopped at byte ${offset} of ${size}, after ${tries} ${tries === 1 ? "try" : "tries"}: ${failed.problem}` });
    if (now !== offset + part.length) return stopped({ ok: false, problem: `Supabase took ${path} to byte ${now}, not ${offset + part.length}.` });
    offset = now;
  }
  return { ok: true, body: { Key: `${bucket}/${path}` } };
}

export async function uploadObject(url, key, accessToken, bucket, path, body, contentType, overwrite = false) {
  if (!BUCKET.test(String(bucket))) return { ok: false, problem: `Not a bucket name: ${bucket}` };
  const encoded = objectPath(path);
  if (!encoded) return { ok: false, problem: `Not a path inside a bucket: ${path}` };
  return answer(await fetch(`${url}/storage/v1/object/${bucket}/${encoded}`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${accessToken}`, "Content-Type": contentType, "x-upsert": overwrite ? "true" : "false" },
    body,
  }));
}

export async function objectId(url, key, accessToken, bucket, path) {
  const encoded = objectPath(path);
  if (!BUCKET.test(String(bucket)) || !encoded) return null;
  try {
    const out = await answer(await fetch(`${url}/storage/v1/object/info/${bucket}/${encoded}`, { headers: { apikey: key, Authorization: `Bearer ${await currentToken(accessToken)}` } }));
    const id = out.ok ? out.body?.id ?? out.body?.Id : null;
    return typeof id === "string" && id ? id : null;
  } catch { return null; }
}

export async function listObjects(url, key, accessToken, bucket, prefix = "") {
  if (!BUCKET.test(String(bucket))) return { ok: false, problem: `Not a bucket name: ${bucket}` };
  if (objectPath(prefix, { folder: true }) === null) return { ok: false, problem: `Not a folder inside a bucket: ${prefix}` };
  const result = await answer(await fetch(`${url}/storage/v1/object/list/${bucket}`, {
    method: "POST",
    headers: headers(key, accessToken),
    body: JSON.stringify({ prefix: String(prefix ?? "").replace(/\/$/, ""), limit: ROW_LIMIT + 1 }),
  }));
  if (!result.ok || !Array.isArray(result.body)) return result;
  const files = result.body.map(one => ({ name: one.name, folder: one.id === null, size: one.metadata?.size ?? null, updated: one.updated_at ?? null }));
  if (files.length > ROW_LIMIT) return { ok: true, body: files.slice(0, ROW_LIMIT), truncated: `first ${ROW_LIMIT} entries` };
  return { ok: true, body: files };
}

export async function downloadObject(url, key, accessToken, bucket, path, limit) {
  if (!BUCKET.test(String(bucket))) return { ok: false, problem: `Not a bucket name: ${bucket}` };
  const encoded = objectPath(path);
  if (!encoded) return { ok: false, problem: `Not a path inside a bucket: ${path}` };
  const response = await fetch(`${url}/storage/v1/object/authenticated/${bucket}/${encoded}`, {
    headers: { apikey: key, Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) return answer(response);
  const most = `${limit / (1024 * 1024)} MB`;
  const tooLarge = { ok: false, problem: `${bucket}/${path} is over ${most}, the largest file download_file downloads.` };
  if (Number(response.headers.get("content-length")) > limit) { await response.body?.cancel(); return tooLarge; }
  const parts = [];
  let length = 0;
  for await (const part of response.body ?? []) {
    length += part.length;
    if (length > limit) return tooLarge;
    parts.push(part);
  }
  return { ok: true, body: Buffer.concat(parts, length), contentType: response.headers.get("content-type") };
}
