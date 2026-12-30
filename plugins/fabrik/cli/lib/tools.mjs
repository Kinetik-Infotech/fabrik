import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
const READ_LIMIT = 50 * 1024 * 1024;
import { createHash } from "node:crypto";
import { agentFiles, agentJson, callFunction, callRpc, contentTypeFor, currentUser, downloadObject, folderPath as placeInFolder, listObjects, objectId, placeAt, resumableUpload, sessionAccess, signInLevel, uploadObject, uploadSource, writeAgentFile, PROJECT_REF, ROW_LIMIT, UPLOAD_LIMIT } from "./session.mjs";
import { sessionFolderStatus } from "./session-folder.mjs";
import { readActorFile, writeActorFile } from "./actor-file.mjs";
import { readProjectBrand } from "./brand.mjs";

const MARKETPLACE_NAME = "fabrik";
const RELEASES = new URL("../releases.mjs", import.meta.url);
const EMBED = new URL("../embed.mjs", import.meta.url);
const EXTRACT = new URL("../extract.mjs", import.meta.url);
const UPLOAD_READ_MS = 2 * 60 * 1000;
const EMBEDDING = new URL("./embedding.mjs", import.meta.url);

const SIGN_IN = fileURLToPath(new URL("../sign-in.mjs", import.meta.url));
const folderPath = folder => { if (!folder) return null; try { return realpathSync.native(folder); } catch { return null; } };
export const LOGIN_FUNCTIONS = ["fabrik_open_login", "fabrik_save_login"];
export const LOGIN_IN_CLAUDE = "A shared login's password is opened, typed and generated on the Login card alone. Show the Login card with the fabrik connector's show_logins.";
export const loginFunction = fn => LOGIN_FUNCTIONS.includes(String(fn ?? "").trim().toLowerCase().replaceAll('"', "").replace(/^[a-z_][a-z0-9_]*\./, ""));
const MAX_COPY_BYTES = 50 * 1024 * 1024;
const TAKE_ROWS = 500;
const STORAGE_BUCKET = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const STORAGE_PAGE = 1000;


export const TOOLS = [
  {
    name: "whoami",
    description: "The Supabase Auth user this agent is signed in as: its id and email address, the project's reference as projectRef, the agent folder, as set and as agentFolderPath, resolved, the files directly inside it, as agentFiles, the newest 50 names, newest first, with agentFileCount, how many there are, the schema rpc uses when a call names none, as defaultSchema, secondFactor, true when the sign-in gave a code from an authenticator app, and brand, the project's brand, fabrik or beagle, which it also keeps in the folder's actor file for the desktop app's look. upload_file reads a file directly inside the agent folder, rpc reads and writes JSON there, and download_file writes there.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "rpc",
    description: `Call one database function through Supabase's REST API, as the signed-in user. Returns at most ${ROW_LIMIT} rows.`,
    inputSchema: {
      type: "object",
      properties: {
        function: { type: "string", description: "The function's name." },
        schema: { type: "string", description: "The exposed schema it is in. Omit for the default schema whoami shows." },
        args: { type: "object", description: "Named arguments.", additionalProperties: true },
        file_args: {
          type: "object",
          description: "JSON from files, placed into args before the call. Each key is a JSON pointer into args, such as /p_request/payload, and each value the full path of a JSON file directly inside the agent folder whoami shows. The empty pointer takes the whole of args from the file.",
          additionalProperties: { type: "string" },
        },
        result_file: { type: "string", description: "The full path of a new file directly inside the agent folder, which the result is written to as JSON. A file already there is never replaced. The reply then says where the result went, not what it is." },
      },
      required: ["function"],
      additionalProperties: false,
    },
  },
  {
    name: "call_function",
    description: "Call one of the project's hosted functions (Supabase Edge Functions) with a JSON body, as the signed-in user. The function decides what the user may do.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The hosted function's name." },
        body: { type: "object", description: "The JSON body to send. Omit to send an empty object.", additionalProperties: true },
        result_file: { type: "string", description: "The full path of a new file directly inside the agent folder, which the reply is written to as JSON. A file already there is never replaced. The reply then says where the result went, not what it is." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "upload_file",
    description: "Upload one local file, up to 50 MB, from this agent's agent folder into a Supabase Storage bucket, as the signed-in user. A file over 6 MB goes with Supabase Storage's resumable upload, in parts. The project's storage policies decide where it may go. It then reads the file's text on this computer, with file search's own reader, for up to 2 minutes, or waits up to 2 minutes for file search to take it, and makes the file's vectors on this computer for up to 1 minute, once the gte-small model is here. Its answer's search says how that went: state embedded with the vectors made and the runtime used, or why not, such as not_embedded while the model is not on this computer yet, which fabrik embed downloads.",
    inputSchema: {
      type: "object",
      properties: {
        bucket: { type: "string", description: "The bucket's name." },
        path: { type: "string", description: "Where the file goes inside the bucket, such as name.pdf or a folder like reports/name.pdf. The project's policies decide which buckets the signed-in user may write to; in buckets set up by the storage-access skill, that is the user's permission in the bucket's scope, whatever the path." },
        file: { type: "string", description: "The file's full path, directly inside the agent folder whoami shows, not in a folder within it. A hidden file or a link is refused." },
        content_type: { type: "string", description: "The file's type. Omit to take it from the file's extension." },
        overwrite: { type: "boolean", description: "Replace a file already at that path. Off unless asked for." },
      },
      required: ["bucket", "path", "file"],
      additionalProperties: false,
    },
  },
  {
    name: "list_files",
    description: `List the files in one folder of a Supabase Storage bucket that the signed-in user may see. Returns at most ${ROW_LIMIT} entries.`,
    inputSchema: {
      type: "object",
      properties: {
        bucket: { type: "string", description: "The bucket's name." },
        prefix: { type: "string", description: "The folder inside the bucket. Omit for the top." },
      },
      required: ["bucket"],
      additionalProperties: false,
    },
  },
  {
    name: "download_file",
    description: "Download one file, up to 50 MB, from a Supabase Storage bucket into a new file directly inside the agent folder whoami shows, as the signed-in user. The project's storage policies decide what the user may download. Returns the file's full path, its size, its type and its SHA-256.",
    inputSchema: {
      type: "object",
      properties: {
        bucket: { type: "string", description: "The bucket's name." },
        path: { type: "string", description: "The file's path inside the bucket, such as name.pdf or reports/name.pdf." },
        file: { type: "string", description: "The full path of a new file directly inside the agent folder, which the download is written to. A file already there is never replaced." },
      },
      required: ["bucket", "path", "file"],
      additionalProperties: false,
    },
  },
  {
    name: "mail_download_attachment",
    description: "Download one attachment of an email, of any type, such as a PDF, as the signed-in user. It goes into a new file directly inside the agent folder whoami shows. It reads the attachment from a mailbox set up in fabrik with the fabrik-apps connector, and changes nothing in fabrik or in the mailbox. Name the attachment by the message's uid and uid_validity and the attachment's part, as the connector's mail_read, mail_search or mail_fetch_body give them. The file may be at most 25 MB. Administrators only. Returns the file's full path, its size, its type and its SHA-256.",
    inputSchema: {
      type: "object",
      properties: {
        mailbox: { type: "string", description: "The mailbox's name, as mail_list_mailboxes gives it. Omit for the only mailbox set up." },
        folder: { type: "string", enum: ["inbox", "sent", "drafts"], description: "The folder the message is in. inbox when omitted." },
        uid: { type: ["integer", "string"], description: "The message's uid." },
        uid_validity: { type: ["integer", "string"], description: "The uid_validity given with the uid." },
        part: { type: "string", description: "The attachment's part, such as 2 or 1.3." },
        file: { type: "string", description: "The full path of a new file directly inside the agent folder, which the attachment is written to. A file already there is never replaced, and a hidden name is refused." },
      },
      required: ["uid", "uid_validity", "part", "file"],
      additionalProperties: false,
    },
  },
  {
    name: "check_plugins",
    description: "Compare the plugins installed on this computer from the fabrik marketplace with the newest release in the business's Plugins scope in fabrik, signed in as the person. It reads the newest release with a MANIFEST that carries Kinetik's signature and whose plugin.json files match it, and changes nothing in fabrik or on the computer. Returns the release, and behind: each installed plugin whose version is lower than the release's, with both versions. With behind empty, or no release in the scope, the reply says nothing about plugins. Also returns sessionFolder, the session's folder: its full path, hasActorFile, hasAgentSetting and agent, madeBySetup, isAgentFolder and connected. A disconnected folder setup made also gives earlier: the agent, the email and the project its earlier sessions had, and reconnect: the command that connects it again. uploadProblems holds the last lines of the folder's sessions/upload-problems.log written since its last upload.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "take_rows_file",
    description: "Take a page of a source's rows into fabrik from a file, as the signed-in person, through the fabrik-apps connector's take_rows, so no row is retyped. The file is JSON: a page a connector gave, such as Google Calendar's list_events answer, that Claude Code saved as a tool result for this session, or a file directly inside the agent folder. list names the rows' list inside it, such as events; the file itself, or its events, rows or items, when left out. Sends the rows in calls of at most 500, every field as the file holds it, and stops at the first refusal. With changed_field and changed_since, sends only the rows changed after that time, and every row whose field holds no time with its zone. With changed_field alone, or a changed_since later than now, sends every row. With dated_field and dated_from too, also sends every row dated from then on, whenever it changed. Returns the rows taken, unchanged, the rows left out, latest, the paths, indexed, noted and history, summed over the calls. latest is the latest time in changed_field among the rows sent, never earlier than changed_since, and null when there is neither.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "The source, as fabrik_list_sources gives it, such as calendar." },
        object: { type: "string", description: "The source's object, such as events." },
        rows_file: { type: "string", description: "The file's full path." },
        list: { type: "string", description: "The rows' list in the file, as dotted names, such as events or data.items." },
        history: { type: "boolean", description: "true while the object's history_done is false. false when left out." },
        changed_field: { type: "string", description: "The field that holds when a row last changed, such as updated. The answer's latest is read from it." },
        changed_since: { type: "string", description: "The object's cursor, an ISO time with its zone, such as 2026-12-20T10:06:49Z. Only rows changed after it are sent. Give changed_field with it." },
        dated_field: { type: "string", description: "The field that holds the row's own date, such as start. A date inside it, as Google Calendar gives, is read from its dateTime or date. Give it with dated_from." },
        dated_from: { type: "string", description: "A date, such as 2027-12-19, or an ISO time with its zone. Rows dated from then on are sent even when they haven't changed." },
      },
      required: ["source", "object", "rows_file"],
      additionalProperties: false,
    },
  },
  {
    name: "copy_to_agent_folder",
    description: "Copy a file from a folder added to this session into the agent folder, as a new file, for an upload or a tool that works on the agent folder's files. The fabrik plugin's hook allows the agents only a file in a folder added to the session when it started. The source is a file, not a link or a folder, of 50 MB at most. The new file is directly inside the agent folder; nothing is replaced. Returns the new file's path, size and SHA-256.",
    inputSchema: {
      type: "object",
      properties: {
        source_file: { type: "string", description: "The file to copy, as a full path in a folder added to the session." },
        new_file: { type: "string", description: "The new file, as a full path directly inside the agent folder." },
      },
      required: ["source_file", "new_file"],
      additionalProperties: false,
    },
  },
];

const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

const zonedTime = (value) => typeof value === "string" && ZONED_TIME.test(value) ? Date.parse(value) : NaN;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const FURTHEST_BEHIND_UTC = 12 * 3600_000;

function latestPossible(value) {
  const given = value && typeof value === "object" ? value.dateTime ?? value.date : value;
  if (typeof given !== "string") return NaN;
  if (DAY.test(given)) return Date.parse(given) + FURTHEST_BEHIND_UTC;
  return LOCAL_TIME.test(given) ? Date.parse(`${given}Z`) + FURTHEST_BEHIND_UTC : zonedTime(given);
}

function changedRows(rows, args) {
  const given = (value) => value !== undefined && value !== null;
  const { changed_field: field, changed_since: since, dated_field: datedField, dated_from: datedFrom } = args;
  if (!field && given(since)) return { ok: false, problem: "Give changed_field with changed_since." };
  if (given(datedField) !== given(datedFrom)) return { ok: false, problem: "Give dated_field and dated_from together, or neither." };
  const cursor = given(since) ? zonedTime(since) : -Infinity;
  if (Number.isNaN(cursor)) return { ok: false, problem: "changed_since must be an ISO time with its zone, such as 2026-12-20T10:06:49Z." };
  const from = !given(datedFrom) ? Infinity : DAY.test(datedFrom) ? Date.parse(datedFrom) : zonedTime(datedFrom);
  if (Number.isNaN(from)) return { ok: false, problem: "dated_from must be a date, such as 2027-12-19, or an ISO time with its zone." };
  if (!field) return { ok: true, rows };
  const usable = cursor <= Date.now();
  const after = usable ? cursor : -Infinity;
  const unchanged = (r) => zonedTime(r[field]) <= after;
  const datedBefore = (r) => !given(datedFrom) || latestPossible(r[datedField]) < from;
  const taken = rows.filter((r) => !(unchanged(r) && datedBefore(r)));
  let latest = usable && given(since) ? since : null;
  for (const r of taken) if (zonedTime(r[field]) > (latest === null ? -Infinity : zonedTime(latest))) latest = r[field];
  return { ok: true, rows: taken, latest };
}

async function connectorTool(url, key, accessToken, name, args) {
  let res;
  try {
    res = await fetch(`${url}/functions/v1/fabrik-apps`, {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
  } catch (err) { return { ok: false, problem: `fabrik's connector could not be reached: ${err?.cause?.code ?? err?.message ?? err}` }; }
  const text = await res.text();
  const events = /text\/event-stream/i.test(res.headers.get("content-type") ?? "")
    ? text.split(/\r?\n\r?\n/).map(e => e.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).replace(/^ /, "")).join("\n")) : [text];
  const msg = events.map(e => { try { return JSON.parse(e); } catch { return null; } }).find(m => m?.id === 1);
  if (!msg) return { ok: false, problem: `fabrik's connector answered HTTP ${res.status}: ${text.slice(0, 300)}` };
  if (msg.error) return { ok: false, problem: String(msg.error.message ?? "fabrik's connector refused the call.") };
  const said = msg.result?.content?.[0]?.text ?? "";
  if (msg.result?.isError) return { ok: false, problem: said || "fabrik's connector refused the call." };
  return { ok: true, text: said };
}

export function installedPlugins(configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")) {
  let plugins;
  try { plugins = JSON.parse(readFileSync(join(configDir, "plugins", "installed_plugins.json"), "utf8"))?.plugins ?? {}; } catch { return null; }
  const installed = {};
  for (const [id, entries] of Object.entries(plugins)) {
    const [name, marketplace] = id.split("@");
    if (marketplace !== MARKETPLACE_NAME || !Array.isArray(entries) || !entries.length) continue;
    const entry = entries.find(e => e?.scope === "user") ?? entries[0];
    if (typeof entry?.version === "string") installed[name] = entry.version;
  }
  return installed;
}

export function compareVersions(a, b) {
  const one = String(a).split(/[.+-]/).map(Number), other = String(b).split(/[.+-]/).map(Number);
  for (let i = 0; i < Math.max(one.length, other.length); i++) {
    const x = Number.isFinite(one[i]) ? one[i] : 0, y = Number.isFinite(other[i]) ? other[i] : 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function summarise(body, depth = 0) {
  const plain = value => value === null || ["string", "number", "boolean"].includes(typeof value);
  if (plain(body)) return body;
  if (Array.isArray(body)) return { items: body.length };
  if (depth >= 4) return { fields: Object.keys(body).length };
  return Object.fromEntries(Object.entries(body)
    .filter(([, value]) => !(typeof value === "string" && value.length > 200))
    .map(([key, value]) => [key, summarise(value, depth + 1)]));
}

const asContent = payload => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

export function createTools({ ref, email, agentFolder = null, defaultSchema = null, sessionFolder = null, agentFolders = [],
  configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), uploadVectors = true }) {
  const quote = value => process.platform === "win32" ? `"${value}"` : `'${String(value).replaceAll("'", `'\\''`)}'`;
  const signInCommand = saved => ["node", quote(SIGN_IN), ...(saved ? ["--project", quote(ref), "--email", quote(email)] : [])].join(" ");
  const signedOut = (why, saved) =>
    `${why} The user signs in at a terminal with: ${signInCommand(saved)}. Never ask for the password in chat.`;

  let cached = null;
  let refreshing = null;

  async function access() {
    if (cached && cached.expiresAt - 60_000 > Date.now()) return { ok: true, ...cached };
    refreshing ??= refresh().finally(() => { refreshing = null; });
    return refreshing;
  }

  async function refresh() {
    cached = null;
    let opened;
    try { opened = await sessionAccess(ref, email); }
    catch (err) { return { ok: false, problem: err instanceof Error ? err.message : String(err) }; }
    if (opened.missing) return { ok: false, problem: signedOut(`No Supabase session is saved for ${email} on project ${ref}.`, false) };
    if (opened.wrongUser) return { ok: false, problem: signedOut(`The saved session is for ${opened.wrongUser}, but this agent is set up for ${email}.`, false) };
    if (opened.rateLimited) return { ok: false, problem: opened.problem };
    if (!opened.ok && opened.status) return { ok: false, problem: signedOut(`Supabase ended the session: ${opened.problem}.`, true) };
    if (!opened.ok) return { ok: false, problem: opened.problem };

    cached = { url: opened.url, key: opened.key, token: opened.token, expiresAt: opened.expiresAt };
    return { ok: true, ...cached };
  }


  async function whoami() {
    const session = await access();
    if (!session.ok) return session;
    const user = await currentUser(session.url, session.key, session.token);
    if (!user.ok) return user;
    const files = agentFiles(agentFolder);
    const brand = await readProjectBrand(call);
    keepBrand(brand);
    return { ok: true, result: { id: user.body.id, email: user.body.email, projectRef: ref, agentFolder, agentFolderPath: folderPath(agentFolder),
      agentFiles: files?.names ?? null, agentFileCount: files?.count ?? null, ...(files && files.count > files.names.length ? { agentFilesTruncated: `newest ${files.names.length} of ${files.count}` } : {}),
      defaultSchema: defaultSchema ?? "public", secondFactor: signInLevel(session.token) === "aal2", brand } };
  }

  function keepBrand(brand) {
    if (!agentFolder) return;
    try {
      const actor = readActorFile(agentFolder);
      if (!actor?.ok || actor.value.project_ref !== ref || actor.value.auth_email !== email) return;
      if ((actor.value.brand ?? "fabrik") === brand) return;
      writeActorFile(agentFolder, { projectRef: ref, email, brand });
    } catch { }
  }

  async function callHostedFunction(args) {
    if (args.result_file !== undefined) {
      const free = writeAgentFile(agentFolder, args.result_file, "", { check: true });
      if (!free.ok) return free;
    }
    const session = await access();
    if (!session.ok) return session;
    const out = await callFunction(session.url, session.key, session.token, args.name, args.body ?? {});
    if (!out.ok) return out;
    if (args.result_file === undefined) return { ok: true, result: out.body };
    const written = writeAgentFile(agentFolder, args.result_file, JSON.stringify(out.body, null, 1) + "\n");
    if (!written.ok) return { ...written, problem: `The call succeeded, but its reply was not saved: ${written.problem}` };
    return { ok: true, resultFile: written.file, bytes: written.bytes, summary: summarise(out.body) };
  }

  async function currentToken() {
    const now = await access();
    if (!now.ok) throw new Error(now.problem);
    return now.token;
  }

  async function uploadFile(args) {
    const source = uploadSource(agentFolder, args.file, args.content_type);
    if (!source.ok) return source;
    const session = await access();
    if (!session.ok) return session;
    const overwrite = args.overwrite === true;
    const resumable = source.body.length > UPLOAD_LIMIT;
    const out = resumable
      ? await resumableUpload(session.url, session.key, currentToken, args.bucket, args.path, source.body.length,
        (buffer, length, position) => source.body.copy(buffer, 0, position, position + length), source.contentType, overwrite)
      : await uploadObject(session.url, session.key, session.token, args.bucket, args.path, source.body, source.contentType, overwrite);
    if (!out.ok) return out;
    const id = resumable ? await objectId(session.url, session.key, currentToken, args.bucket, args.path) : out.body?.Id;
    const result = { key: out.body?.Key, id: id ?? undefined, bytes: source.body.length, contentType: source.contentType };
    return { ok: true, result: uploadVectors ? { ...result, search: await embedUpload(result.id) } : result };
  }

  async function call(fn, args) {
    const session = await access();
    if (!session.ok) throw new Error(session.problem);
    const out = await callRpc(session.url, session.key, session.token, fn, "fabrik", args);
    if (out.ok) return out.body;
    const problem = out.code === "PGRST202" && /_embedding$/.test(fn)
      ? "This fabrik does not take vectors made on a computer yet: an administrator applies fabrik's upgrade 0030-embed-on-the-device and file search's 0011-embed-on-the-device with fabrik update. Until then, fabrik makes them itself within the hour."
      : out.code === "PGRST202" && /_text$/.test(fn)
        ? "This fabrik does not take files' text read on a computer yet: an administrator applies fabrik's upgrade 0042-text-on-the-device and file search's 0018-text-on-the-device with fabrik update. Until then, fabrik reads them itself within the hour."
        : out.problem;
    throw Object.assign(new Error(problem), { code: out.code, status: out.status });
  }

  async function connector(name, args) {
    const session = await access();
    if (!session.ok) throw new Error(session.problem);
    const out = await connectorTool(session.url, session.key, session.token, name, args);
    if (!out.ok) throw new Error(out.problem);
    return JSON.parse(out.text);
  }

  async function readUpload(id) {
    try {
      const { extractWaiting } = await import(EXTRACT.href);
      const done = await extractWaiting({ call, download: (bucket, path) => storage.download(bucket, path), file: id, limit: 1, timeLimitMs: UPLOAD_READ_MS });
      return done.files[0] ?? null;
    } catch { return null; }
  }

  async function embedUpload(id) {
    if (typeof id !== "string" || !id) return { state: "unknown", note: "Storage gave no id for the file, so fabrik embed makes its vectors." };
    await readUpload(id);
    try {
      const { embeddingReady, loadModel, firstDownload, megabytes } = await import(EMBEDDING.href);
      if (!embeddingReady())
        return { state: "not_embedded", note: `The gte-small model is not on this computer yet. The file is found by its words once its text is taken, and by its meaning once its vectors are made. fabrik embed downloads the model once, about ${megabytes(firstDownload())}, and makes them. Otherwise fabrik makes them itself within the hour.` };
      const { embedWaiting, UPLOAD_CLAIM_SIZE, UPLOAD_EMBED_MS, UPLOAD_WAIT_MS } = await import(EMBED.href);
      const model = await loadModel({ download: false });
      const done = await embedWaiting({ call, model, file: id, limit: UPLOAD_CLAIM_SIZE, waitMs: UPLOAD_WAIT_MS, timeLimitMs: UPLOAD_EMBED_MS });
      const made = done.embedded.chunk + done.embedded.sentence;
      if (done.file === null) return { state: "not_indexed", note: "File search does not index this file's scope, or you may not change files there, so this computer makes no vectors for it." };
      if (done.stopped === "text not taken yet") return { state: "waiting_for_text", note: "File search did not take the file's text within 2 minutes. It is found by its words once it does. It is found by its meaning once fabrik embed makes its vectors, or fabrik makes them itself within the hour." };
      if (done.file?.state !== "extracted") return { state: done.file?.state ?? "unknown", note: done.file?.error ?? "File search has no text of this file." };
      return { state: "embedded", vectors: made, failed: done.failed, runtime: done.runtime, note: done.stopped === "time limit"
        ? "Some of the file's parts still wait for their vectors: fabrik embed makes them. Until then, they are found by their words."
        : "The file is found by its words and by its meaning." };
    } catch (err) {
      return { state: "not_embedded", note: `The file's vectors were not made on this computer: ${err instanceof Error ? err.message : String(err)}. It is found by its words, and fabrik embed makes them.` };
    }
  }

  async function uploadResumable({ bucket, path, file }) {
    const found = placeInFolder(agentFolder, file, { kind: "agent", action: "uploaded" });
    if (!found.ok) return found;
    if (found.name.startsWith(".")) return { ok: false, problem: `${file} is hidden. Only files that are not hidden can be uploaded.` };
    let fd;
    try { fd = openSync(found.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
    catch (err) { return { ok: false, problem: err?.code === "ELOOP" ? `${file} is a link.` : `${file} could not be opened: ${err?.message ?? err}` }; }
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile()) return { ok: false, problem: `${file} is not a file.` };
      const session = await access();
      if (!session.ok) return session;
      const out = await resumableUpload(session.url, session.key, currentToken, bucket, path, opened.size,
        (buffer, length, position) => readSync(fd, buffer, 0, length, position), contentTypeFor(found.name));
      if (!out.ok) return out;
      return { ok: true, result: { key: out.body.Key, bytes: opened.size, contentType: contentTypeFor(found.name) } };
    } finally { closeSync(fd); }
  }

  async function listFiles(args) {
    const session = await access();
    if (!session.ok) return session;
    const out = await listObjects(session.url, session.key, session.token, args.bucket, args.prefix);
    if (!out.ok) return out;
    return { ok: true, result: out.body, ...(out.truncated ? { truncated: out.truncated } : {}) };
  }

  async function downloadFile(args) {
    const free = writeAgentFile(agentFolder, args.file, "", { check: true });
    if (!free.ok) return free;
    const session = await access();
    if (!session.ok) return session;
    const out = await downloadObject(session.url, session.key, session.token, args.bucket, args.path, READ_LIMIT);
    if (!out.ok) return out;
    const written = writeAgentFile(agentFolder, args.file, out.body);
    if (!written.ok) return { ...written, problem: `The download succeeded, but it was not saved: ${written.problem}` };
    return { ok: true, result: { file: written.file, bytes: written.bytes, contentType: out.contentType, sha256: createHash("sha256").update(out.body).digest("hex") } };
  }

  const storage = {
    async list(bucket, prefix = "") {
      return (await storage.listed(bucket, prefix)).map(f => f.path);
    },
    async listed(bucket, prefix = "") {
      if (!STORAGE_BUCKET.test(String(bucket))) throw new Error(`Not a bucket name: ${bucket}`);
      const session = await access();
      if (!session.ok) throw new Error(session.problem);
      const files = [];
      const walk = async folder => {
        for (let offset = 0; ; offset += STORAGE_PAGE) {
          const res = await fetch(`${session.url}/storage/v1/object/list/${bucket}`, {
            method: "POST",
            headers: { apikey: session.key, Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ prefix: folder, limit: STORAGE_PAGE, offset, sortBy: { column: "name", order: "asc" } }),
          });
          const body = await res.json().catch(() => null);
          if (!res.ok) throw new Error(`${bucket}/${folder} could not be listed: ${body?.message ?? body?.error ?? `HTTP ${res.status}`}`);
          for (const one of body ?? []) {
            const path = folder ? `${folder}/${one.name}` : one.name;
            if (one.id === null) await walk(path); else files.push({ path, taken: one.updated_at ?? one.created_at ?? null });
          }
          if ((body ?? []).length < STORAGE_PAGE) break;
        }
      };
      await walk(String(prefix).replace(/\/+$/, ""));
      return files;
    },
    async sign(bucket, paths) {
      if (!STORAGE_BUCKET.test(String(bucket))) throw new Error(`Not a bucket name: ${bucket}`);
      const session = await access();
      if (!session.ok) throw new Error(session.problem);
      const res = await fetch(`${session.url}/storage/v1/object/sign/${bucket}`, {
        method: "POST",
        headers: { apikey: session.key, Authorization: `Bearer ${session.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ expiresIn: 3600, paths }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !Array.isArray(body)) throw new Error(`${bucket}'s files could not be signed: ${body?.message ?? body?.error ?? `HTTP ${res.status}`}`);
      const byPath = new Map(body.map(one => [one.path, one]));
      return paths.map(path => {
        const one = byPath.get(path);
        if (!one?.signedURL) throw new Error(`${bucket}/${path} could not be signed: ${one?.error ?? "Storage gave no address"}`);
        return `${session.url}/storage/v1${one.signedURL}`;
      });
    },
    async download(bucket, path) {
      const session = await access();
      if (!session.ok) throw new Error(session.problem);
      const out = await downloadObject(session.url, session.key, session.token, bucket, path, 1024 * 1024 * 1024);
      if (!out.ok) throw new Error(`${bucket}/${path} could not be downloaded: ${out.problem}`);
      return out.body;
    },
    async upload(bucket, path, bytes, contentType = "application/octet-stream") {
      const session = await access();
      if (!session.ok) throw new Error(session.problem);
      const out = bytes.length > UPLOAD_LIMIT
        ? await resumableUpload(session.url, session.key, currentToken, bucket, path, bytes.length,
          (buffer, length, position) => bytes.copy(buffer, 0, position, position + length), contentType)
        : await uploadObject(session.url, session.key, session.token, bucket, path, bytes, contentType, false);
      if (!out.ok) throw new Error(`${bucket}/${path} could not be uploaded: ${out.problem}`);
      return `${bucket}/${path}`;
    },
  };

  async function downloadAttachment(args) {
    const free = writeAgentFile(agentFolder, args.file, "", { check: true });
    if (!free.ok) return free;
    const part = String(args.part ?? "");
    if (!/^\d+(\.\d+)*$/.test(part)) return { ok: false, problem: "part is the attachment's part, such as 2 or 1.3." };
    const uid = Number(args.uid);
    if (!Number.isInteger(uid) || uid < 1) return { ok: false, problem: "uid is the message's uid, a whole number." };
    const session = await access();
    if (!session.ok) return session;
    const call = { uid, uid_validity: String(args.uid_validity ?? ""), part,
      ...(args.mailbox === undefined ? {} : { mailbox: String(args.mailbox) }), ...(args.folder === undefined ? {} : { folder: String(args.folder) }) };
    const out = await connectorTool(session.url, session.key, session.token, "mail_attachment_bytes", call);
    if (!out.ok) return out;
    let got;
    try { got = JSON.parse(out.text); } catch { return { ok: false, problem: "fabrik's connector gave the attachment in a form this plugin does not read. Update the plugin and fabrik." }; }
    const body = Buffer.from(String(got.base64 ?? ""), "base64");
    got.base64 = undefined;
    if (body.length !== got.size) return { ok: false, problem: `The attachment came cut short: ${body.length} of ${got.size} bytes. Nothing was written.` };
    const written = writeAgentFile(agentFolder, args.file, body);
    if (!written.ok) return { ...written, problem: `The attachment was read, but it was not saved: ${written.problem}` };
    return { ok: true, result: { file: written.file, bytes: written.bytes, contentType: got.content_type, filename: got.filename, sha256: createHash("sha256").update(body).digest("hex") } };
  }

  async function rpc(args) {
    if (process.env.CLAUDECODE && loginFunction(args.function)) return { ok: false, problem: LOGIN_IN_CLAUDE };
    let callArgs = args.args ?? {};
    for (const [pointer, file] of Object.entries(args.file_args ?? {})) {
      const read = agentJson(agentFolder, file);
      if (!read.ok) return read;
      const placed = placeAt(callArgs, pointer, read.value);
      if (!placed.ok) return placed;
      callArgs = placed.value;
    }
    if (args.result_file !== undefined) {
      const free = writeAgentFile(agentFolder, args.result_file, "", { check: true });
      if (!free.ok) return free;
    }
    const session = await access();
    if (!session.ok) return session;
    const out = await callRpc(session.url, session.key, session.token, args.function, args.schema ?? defaultSchema ?? undefined, callArgs);
    if (!out.ok) return out;
    const reply = { ok: true, result: out.body, ...(out.truncated ? { truncated: out.truncated } : {}) };
    if (args.result_file === undefined) return reply;
    const written = writeAgentFile(agentFolder, args.result_file, JSON.stringify(out.body, null, 1) + "\n");
    if (!written.ok) return { ...written, problem: `The call succeeded, but its result was not saved: ${written.problem}` };
    return { ok: true, resultFile: written.file, bytes: written.bytes, summary: summarise(out.body), ...(out.truncated ? { truncated: out.truncated } : {}) };
  }

  async function checkPlugins() {
    const installed = installedPlugins(configDir);
    if (!installed) return { ok: false, problem: "This computer's list of installed plugins, installed_plugins.json in the Claude config folder, could not be read." };
    const session = await access();
    if (!session.ok) return session;
    const { downloadFile: downloadReleaseFile, listReleases, manifestEntries, releaseKeysFor, sha256, verifyManifest, RELEASES_BUCKET, SIGNATURE } = await import(RELEASES.href);
    const releaseAccess = { url: session.url, key: session.key, token: session.token };
    const listed = await listReleases(releaseAccess);
    if (!listed.ok) return { ok: false, problem: `The releases in fabrik could not be listed: ${listed.problem}` };
    const plugins = Object.keys(installed).sort();
    const none = "No plugin is behind. The reply says nothing about plugins or versions.";
    for (const name of listed.names) {
      const manifest = await downloadReleaseFile(releaseAccess, RELEASES_BUCKET, `${name}/MANIFEST`);
      if (!manifest.ok) {
        if (manifest.missing) continue;
        return { ok: false, problem: `The MANIFEST of release ${name} could not be read: ${manifest.problem}` };
      }
      const signature = await downloadReleaseFile(releaseAccess, RELEASES_BUCKET, `${name}/${SIGNATURE}`);
      if (!signature.ok && !signature.missing) return { ok: false, problem: `The ${SIGNATURE} of release ${name} could not be read: ${signature.problem}` };
      if (!signature.ok || !verifyManifest(manifest.body, signature.body, RELEASES_BUCKET, name, releaseKeysFor(releaseAccess.url))) continue;
      let hashes;
      try { hashes = new Map(manifestEntries(manifest.body.toString("utf8")).map(e => [e.path, e.hash])); } catch { continue; }
      const files = [];
      for (const plugin of plugins) {
        const path = `plugins/${plugin}/.claude-plugin/plugin.json`;
        files.push(hashes.has(path) ? { plugin, path, got: await downloadReleaseFile(releaseAccess, RELEASES_BUCKET, `${name}/${path}`) } : null);
      }
      const failed = files.find(f => f && !f.got.ok && !f.got.missing);
      if (failed) return { ok: false, problem: `${failed.plugin}'s plugin.json in release ${name} could not be read: ${failed.got.problem}` };
      if (files.some(f => f && (!f.got.ok || sha256(f.got.body) !== hashes.get(f.path)))) continue;
      const behind = [];
      for (const f of files) {
        if (!f) continue;
        let released;
        try { released = JSON.parse(f.got.body.toString("utf8")).version; } catch { released = undefined; }
        if (typeof released !== "string") return { ok: false, problem: `${f.plugin}'s plugin.json in release ${name} names no version.` };
        if (compareVersions(installed[f.plugin], released) < 0) behind.push({ plugin: f.plugin, installed: installed[f.plugin], released });
      }
      return behind.length ? { ok: true, release: name, behind } : { ok: true, release: name, behind, reply: none };
    }
    return { ok: true, release: null, behind: [], reply: `The Plugins scope shows ${email} no release, so the plugins stay as installed from Kinetik's public marketplace. ${none}` };
  }

  function rowsFileRows(file, list) {
    if (!isAbsolute(String(file ?? ""))) return { ok: false, problem: "rows_file must be a full path." };
    let stat, real;
    try { stat = lstatSync(file); real = realpathSync.native(file); } catch { return { ok: false, problem: `No such file: ${file}` }; }
    if (stat.isSymbolicLink() || !stat.isFile()) return { ok: false, problem: `${file} is not a file.` };
    if (stat.size > MAX_COPY_BYTES) return { ok: false, problem: `${file} is ${stat.size} bytes, over the ${MAX_COPY_BYTES}-byte limit.` };
    const sep = real.includes("\\") ? "\\" : "/";
    const parent = real.slice(0, real.lastIndexOf(sep));
    const agent = folderPath(agentFolder), config = folderPath(configDir);
    const inAgent = agent !== null && parent === agent;
    const rel = config !== null && real.startsWith(config + sep) ? real.slice(config.length + 1).split(sep) : [];
    const inResults = rel.length === 5 && rel[0] === "projects" && rel[3] === "tool-results";
    if (!inAgent && !inResults) return { ok: false, problem: `${file} is neither directly inside the agent folder nor a tool result Claude Code saved. Save the page there first.` };
    let value;
    try { value = JSON.parse(readFileSync(real, "utf8")); } catch (err) { return { ok: false, problem: `${file} is not JSON: ${err instanceof Error ? err.message : err}` }; }
    if (Array.isArray(value) && value[0]?.type === "text" && typeof value[0].text === "string") {
      try { value = JSON.parse(value[0].text); } catch { return { ok: false, problem: `${file} holds text, not a JSON page.` }; }
    }
    let rows = value;
    if (list) for (const part of String(list).replace(/^\./, "").split(".").filter(Boolean)) rows = rows?.[part];
    else if (!Array.isArray(value)) rows = value?.events ?? value?.rows ?? value?.items;
    if (!Array.isArray(rows)) {
      const keys = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).join(", ") : "";
      return { ok: false, problem: `${list ? `${list} in ${file}` : file} is not a list of rows.${keys ? ` The file holds: ${keys}. Name the list with list.` : ""}` };
    }
    if (rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))) return { ok: false, problem: "Each row is a JSON object." };
    return { ok: true, rows };
  }

  async function takeRowsFile(args) {
    const got = rowsFileRows(args.rows_file, args.list);
    if (!got.ok) return got;
    const changed = changedRows(got.rows, args);
    if (!changed.ok) return changed;
    const rows = changed.rows, unchanged = got.rows.length - rows.length;
    const latest = changed.latest === undefined ? {} : { latest: changed.latest };
    if (!rows.length) return { ok: true, result: { rows: 0, unchanged, ...latest, calls: 0, paths: [] } };
    const session = await access();
    if (!session.ok) return session;
    const sum = { rows: 0, unchanged, ...latest, calls: 0, paths: [], indexed: 0, noted: 0, history: 0 };
    for (let at = 0; at < rows.length; at += TAKE_ROWS) {
      const page = rows.slice(at, at + TAKE_ROWS);
      const out = await connectorTool(session.url, session.key, session.token, "take_rows",
        { source: String(args.source ?? ""), object: String(args.object ?? ""), rows: page, ...(args.history === undefined ? {} : { history: args.history === true || args.history === "true" }) });
      if (!out.ok) return { ok: false, problem: `Rows ${at + 1} to ${at + page.length} were refused: ${out.problem}`, taken: sum };
      let answer;
      try { answer = JSON.parse(out.text); } catch { answer = {}; }
      sum.calls++;
      sum.rows += Number(answer.rows ?? page.length);
      for (const path of answer.paths ?? []) if (!sum.paths.includes(path)) sum.paths.push(path);
      for (const k of ["indexed", "noted", "history"]) sum[k] += Number(answer[k] ?? 0);
    }
    return { ok: true, result: sum };
  }

  function copyIn(source, newFile) {
    if (!isAbsolute(String(source ?? ""))) return { ok: false, problem: "source_file must be a full path." };
    const free = writeAgentFile(agentFolder, newFile, "", { check: true });
    if (!free.ok) return free;
    let stat;
    try { stat = lstatSync(source); } catch { return { ok: false, problem: `No such file: ${source}` }; }
    if (stat.isSymbolicLink()) return { ok: false, problem: `${source} is a link. Copy the file it points to.` };
    if (!stat.isFile()) return { ok: false, problem: `${source} is not a file.` };
    if (stat.size > MAX_COPY_BYTES) return { ok: false, problem: `${source} is ${stat.size} bytes, over the ${MAX_COPY_BYTES}-byte limit.` };
    const body = readFileSync(source);
    const written = writeAgentFile(agentFolder, newFile, body);
    if (!written.ok) return written;
    return { ok: true, file: written.file, bytes: written.bytes, sha256: createHash("sha256").update(body).digest("hex") };
  }

  async function callTool(name, args) {
    if (!ref || !PROJECT_REF.test(ref))
      return asContent({ ok: false, problem: "SUPABASE_PROJECT_REF is not set to a project reference in this server's settings." });
    if (!email)
      return asContent({ ok: false, problem: "SUPABASE_AUTH_EMAIL is not set to the Auth user's email address in this server's settings." });
    try {
      if (name === "whoami") return asContent(await whoami());
      if (name === "rpc") return asContent(await rpc(args ?? {}));
      if (name === "call_function") return asContent(await callHostedFunction(args ?? {}));
      if (name === "upload_file") return asContent(await uploadFile(args ?? {}));
      if (name === "list_files") return asContent(await listFiles(args ?? {}));
      if (name === "download_file") return asContent(await downloadFile(args ?? {}));
      if (name === "mail_download_attachment") return asContent(await downloadAttachment(args ?? {}));
      if (name === "check_plugins") {
        const folder = sessionFolderStatus(sessionFolder, { agentFolders, configDir });
        return asContent({ ...await checkPlugins(), ...(folder ? { sessionFolder: folder } : {}) });
      }
      if (name === "copy_to_agent_folder") return asContent(copyIn(args?.source_file, args?.new_file));
      if (name === "take_rows_file") return asContent(await takeRowsFile(args ?? {}));
      return asContent({ ok: false, problem: `No such tool: ${name}` });
    } catch (err) {
      return asContent({ ok: false, problem: `${name} failed: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  return { TOOLS, callTool, uploadResumable, call, connector, storage };
}
