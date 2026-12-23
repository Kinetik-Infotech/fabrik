import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const RELEASE_NAME = /^\d{8}-\d{6}-[0-9a-f]{7,40}$/;
export const RELEASES_BUCKET = "plugins";
export const PLUGIN_SCOPE_PREFIX = "plugins_";
export const pluginScope = name => `${PLUGIN_SCOPE_PREFIX}${String(name).replaceAll("-", "_")}`;
export const isPluginScope = code => typeof code === "string" && code.startsWith(PLUGIN_SCOPE_PREFIX) && code.length > PLUGIN_SCOPE_PREFIX.length;
export const MARKETPLACE_NAME = "fabrik";
const PAGE = 1000;
const AT_ONCE = 4;
const TRIES = 5;
const WAIT_MS = () => Number(process.env.FABRIK_RETRY_MS ?? 500);

export const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

export const SIGNATURE = "MANIFEST.sig";
export const RELEASE_KEYS = ["XaVuZucND9k08i0e46d2Vy/n53gaph+ZY+x03XWfYxE="];

export function releaseKeysFor(url) {
  let at;
  try { at = new URL(url); } catch { return []; }
  if (at.protocol === "http:" && (at.hostname === "127.0.0.1" || at.hostname === "localhost")) {
    return String(process.env.FABRIK_STAND_IN_RELEASE_KEYS ?? "").split(",").map(k => k.trim()).filter(Boolean);
  }
  return at.protocol === "https:" ? RELEASE_KEYS : [];
}

export const signedBytes = (scope, release, manifest) => Buffer.concat([Buffer.from(`kinetik-release\n${scope}\n${release}\n`), Buffer.from(manifest)]);

export function verifyManifest(bytes, signature, scope, release, keys = []) {
  const covered = signedBytes(scope, release, bytes);
  const text = Buffer.isBuffer(signature) ? signature.toString("utf8").trim() : String(signature ?? "").trim();
  if (!/^[A-Za-z0-9+/]{86}==$/.test(text)) return false;
  const made = Buffer.from(text, "base64");
  return keys.some(key => {
    try { return verify(null, covered, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(key, "base64").toString("base64url") }, format: "jwk" }), made); }
    catch { return false; }
  });
}

export const PUBLISH_MINUTES = 30;
export function pastPublish(name, now = Date.now()) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-/.exec(String(name));
  return !!m && now - Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) > PUBLISH_MINUTES * 60_000;
}
export const UNSIGNED = `${SIGNATURE} missing`;
export const NEVER_SIGNED = `${SIGNATURE} missing, more than ${PUBLISH_MINUTES} minutes after its publish began. Kinetik publishes again, or deletes the release`;
export const BAD_SIGNATURE = `${SIGNATURE} is not Kinetik's signature of this release`;
export const unfinished = problems => problems.length === 1 && (problems[0] === "MANIFEST missing" || problems[0] === UNSIGNED);

export function manifestEntries(text) {
  const entries = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    const match = /^([0-9a-f]{64}) {2}\.\/(.+)$/.exec(line);
    const path = match?.[2];
    if (!match || path.split("/").some(part => part === ".." || part === "." || part === "")) throw new Error(`MANIFEST line unreadable: ${line}`);
    entries.push({ hash: match[1], path });
  }
  return entries;
}

export function workflowPlugin(text) {
  let entries;
  try { entries = manifestEntries(text); } catch { return null; }
  const names = new Set(entries.map(e => /^plugins\/([a-z0-9]+(?:-[a-z0-9]+)*)\//.exec(e.path)?.[1] ?? ""));
  const [name] = names;
  return names.size === 1 && name ? name : null;
}

export function check(folder, bucket = RELEASES_BUCKET) {
  const manifest = join(folder, "MANIFEST");
  if (!existsSync(manifest)) return ["MANIFEST missing"];
  const problems = [];
  for (const line of readFileSync(manifest, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try { [entry] = manifestEntries(line); } catch (err) { problems.push(err.message); continue; }
    const file = join(folder, ...entry.path.split("/"));
    if (!existsSync(file)) { problems.push(`./${entry.path} missing`); continue; }
    if (sha256(readFileSync(file)) !== entry.hash) problems.push(`./${entry.path} changed`);
  }
  if (!problems.length && bucket === RELEASES_BUCKET) {
    let name;
    try { name = JSON.parse(readFileSync(join(folder, ".claude-plugin", "marketplace.json"), "utf8")).name; } catch { name = undefined; }
    if (name !== MARKETPLACE_NAME) problems.push(`./.claude-plugin/marketplace.json names the marketplace ${JSON.stringify(name)}, not ${MARKETPLACE_NAME}`);
  } else if (!problems.length) {
    const plugin = workflowPlugin(readFileSync(manifest, "utf8"));
    if (!plugin || pluginScope(plugin) !== bucket) problems.push(`it holds files outside plugins/<name>, for the one plugin the ${bucket} scope keeps`);
    else if (!existsSync(join(folder, "plugins", plugin, ".claude-plugin", "plugin.json"))) problems.push(`./plugins/${plugin}/.claude-plugin/plugin.json missing`);
  }
  return problems;
}

async function answer(response) {
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (response.ok) return { ok: true, body };
  const said = body?.msg ?? body?.message ?? body?.error_description ?? body?.error;
  const missing = response.status === 404 || String(body?.statusCode) === "404";
  return { ok: false, status: response.status, missing, problem: typeof said === "string" ? said : `HTTP ${response.status}` };
}

async function call(url, options) {
  try { return await fetch(url, options); }
  catch (err) { return { failed: `fabrik at ${new URL(url).origin} could not be reached: ${err?.cause?.code ?? err?.message ?? err}` }; }
}
const passing = got => !got.ok && !got.missing && ![400, 401, 403, 409].includes(got.status)
  && !/row-level security|already exists|Invalid API key|JWT/i.test(String(got.problem));

async function again(attempt) {
  let got;
  for (let i = 0; i < TRIES; i++) {
    if (i) await new Promise(done => setTimeout(done, WAIT_MS() * 2 ** (i - 1)));
    got = await attempt();
    if (!passing(got)) return got;
  }
  return got;
}

const ask = (url, options) => again(async () => {
  const response = await call(url, options);
  return response.failed ? { ok: false, problem: response.failed } : answer(response);
});

const encode = path => path.split("/").map(encodeURIComponent).join("/");
const auth = access => ({ apikey: access.key, Authorization: `Bearer ${access.token}` });

export async function listFolder(access, bucket, prefix = "") {
  const entries = [];
  for (let offset = 0; ; offset += PAGE) {
    const got = await ask(`${access.url}/storage/v1/object/list/${bucket}`, {
      method: "POST",
      headers: { ...auth(access), "Content-Type": "application/json" },
      body: JSON.stringify({ prefix, limit: PAGE, offset, sortBy: { column: "name", order: "asc" } }),
    });
    if (!got.ok) return got;
    if (!Array.isArray(got.body)) return { ok: false, problem: `Storage's list of ${bucket} was not a list.` };
    entries.push(...got.body.filter(one => one.name !== ".emptyFolderPlaceholder").map(one => ({ name: one.name, folder: one.id === null })));
    if (got.body.length < PAGE) return { ok: true, entries };
  }
}

export async function listFiles(access, bucket, prefix) {
  const listed = await listFolder(access, bucket, prefix);
  if (!listed.ok) return listed;
  const paths = [];
  for (const entry of listed.entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (!entry.folder) { paths.push(path); continue; }
    const under = await listFiles(access, bucket, path);
    if (!under.ok) return under;
    paths.push(...under.paths);
  }
  return { ok: true, paths };
}

export async function listReleases(access, bucket = RELEASES_BUCKET) {
  const listed = await listFolder(access, bucket, "");
  if (!listed.ok) return listed;
  return { ok: true, names: listed.entries.filter(e => e.folder && RELEASE_NAME.test(e.name)).map(e => e.name).sort().reverse() };
}

export function downloadFile(access, bucket, path) {
  return again(() => downloadOnce(access, bucket, path));
}

async function downloadOnce(access, bucket, path) {
  const response = await call(`${access.url}/storage/v1/object/authenticated/${bucket}/${encode(path)}`, { headers: auth(access) });
  if (response.failed) return { ok: false, problem: response.failed };
  if (!response.ok) return answer(response);
  try { return { ok: true, body: Buffer.from(await response.arrayBuffer()) }; }
  catch (err) { return { ok: false, problem: `the download stopped: ${err?.cause?.code ?? err?.message ?? err}` }; }
}

async function each(items, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; results[i] = await work(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, worker));
  return results;
}

export async function downloadRelease(access, name, folder, bucket = RELEASES_BUCKET) {
  const manifest = await downloadFile(access, bucket, `${name}/MANIFEST`);
  if (!manifest.ok) return [manifest.missing ? "MANIFEST missing" : `MANIFEST could not be downloaded: ${manifest.problem}`];
  const signature = await downloadFile(access, bucket, `${name}/${SIGNATURE}`);
  if (!signature.ok && !signature.missing) return [`${SIGNATURE} could not be downloaded: ${signature.problem}`];
  if (!signature.ok) return [pastPublish(name) ? NEVER_SIGNED : UNSIGNED];
  if (!verifyManifest(manifest.body, signature.body, bucket, name, releaseKeysFor(access.url))) return [BAD_SIGNATURE];
  let entries;
  try { entries = manifestEntries(manifest.body.toString("utf8")); } catch (err) { return [err.message]; }
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "MANIFEST"), manifest.body);
  writeFileSync(join(folder, SIGNATURE), signature.body);
  const problems = await each(entries, async ({ path }) => {
    const got = await downloadFile(access, bucket, `${name}/${path}`);
    if (!got.ok) return got.missing ? `./${path} missing` : `./${path} could not be downloaded: ${got.problem}`;
    const file = join(folder, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, got.body);
    return null;
  });
  const failed = problems.filter(Boolean);
  return failed.length ? failed : check(folder, bucket);
}

const CONTENT_TYPES = { ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json", ".md": "text/markdown" };
const contentType = path => CONTENT_TYPES[/\.[^./]+$/.exec(path)?.[0] ?? ""] ?? "application/octet-stream";

export function uploadFile(access, bucket, path, body, { upsert = false } = {}) {
  return ask(`${access.url}/storage/v1/object/${bucket}/${encode(path)}`, {
    method: "POST",
    headers: { ...auth(access), "Content-Type": contentType(path), "x-upsert": upsert ? "true" : "false" },
    body,
  });
}

export async function uploadFiles(access, bucket, files, options) {
  const results = await each(files, ([path, body]) => uploadFile(access, bucket, path, body, options).then(r => (r.ok ? r : { ...r, path })));
  return results.find(r => !r.ok) ?? { ok: true };
}

export async function deleteFiles(access, bucket, paths) {
  let deleted = 0;
  for (let i = 0; i < paths.length; i += PAGE) {
    const got = await ask(`${access.url}/storage/v1/object/${bucket}`, {
      method: "DELETE",
      headers: { ...auth(access), "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: paths.slice(i, i + PAGE) }),
    });
    if (!got.ok) return got;
    deleted += Array.isArray(got.body) ? got.body.length : 0;
  }
  return { ok: true, deleted };
}

export async function deleteRelease(access, name, bucket = RELEASES_BUCKET) {
  const listed = await listFiles(access, bucket, name);
  if (!listed.ok) return listed;
  const gone = await deleteFiles(access, bucket, listed.paths);
  return gone.ok ? { ...gone, of: listed.paths.length } : gone;
}
