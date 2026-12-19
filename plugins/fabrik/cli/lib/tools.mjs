// The Supabase Auth user's tools: `whoami`, `rpc`, `call_function`, `upload_file`, `list_files`, `download_file`, `read_file`
// and `mail_download_attachment`, under that user's own rights;
// `check_plugins`, which compares the plugins installed from the fabrik marketplace with
// the newest release in the Plugins scope, with cli/releases.mjs, changes nothing, and gives what the
// session's folder holds, as session-folder.mjs reads it; and `copy_to_agent_folder`, which copies a file
// into the agent folder; and `take_rows_file`, which takes a file's rows into fabrik through the connector. The MCP server and the fabrik plugin's terminal command both make them with createTools, from
// the same settings.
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

// The marketplace every client's plugins are installed from, as cli/releases.mjs names it.
const MARKETPLACE_NAME = "fabrik";
// check_plugins reads the releases with the fabrik plugin's cli/releases.mjs, loaded when it runs, so the other tools
// need nothing outside this folder.
const RELEASES = new URL("../releases.mjs", import.meta.url);
// upload_file makes the uploaded file's vectors with ../embed.mjs's run, loaded when it runs, on the model ./embedding.mjs loads.
const EMBED = new URL("../embed.mjs", import.meta.url);
// It first reads the uploaded file's text on this computer with ../extract.mjs, loaded when it runs.
const EXTRACT = new URL("../extract.mjs", import.meta.url);
/** How long upload_file reads the file it uploaded on this computer before it leaves it to the hosted worker. */
const UPLOAD_READ_MS = 2 * 60 * 1000;
const EMBEDDING = new URL("./embedding.mjs", import.meta.url);

const SIGN_IN = fileURLToPath(new URL("../sign-in.mjs", import.meta.url));
// The agent folder with links and a trailing slash resolved, so two plugins' settings can be compared.
const folderPath = folder => { if (!folder) return null; try { return realpathSync.native(folder); } catch { return null; } };
// The functions that open or save a shared login's password. In a Claude Code session, where CLAUDECODE is set, rpc
// refuses them: a person opens, types and generates a password on the Login card alone, and runs them in Terminal
// or PowerShell outside Claude.
export const LOGIN_FUNCTIONS = ["fabrik_open_login", "fabrik_save_login"];
export const LOGIN_IN_CLAUDE = "A shared login's password is opened, typed and generated on the Login card alone. Show the Login card with the fabrik connector's show_logins.";
export const loginFunction = fn => LOGIN_FUNCTIONS.includes(String(fn ?? "").trim().toLowerCase().replaceAll('"', "").replace(/^[a-z_][a-z0-9_]*\./, ""));
// The largest file copy_to_agent_folder copies.
const MAX_COPY_BYTES = 50 * 1024 * 1024;
// The most rows the connector's take_rows takes in one call.
const TAKE_ROWS = 500;
// A bucket's name, as Storage takes it, and how many entries storage.list asks for at a time.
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
    description: "Take a page of a source's rows into fabrik from a file, as the signed-in person, through the fabrik-apps connector's take_rows, so no row is retyped. The file is JSON: a page a connector gave, such as Google Calendar's list_events answer, that Claude Code saved as a tool result for this session, or a file directly inside the agent folder. list names the rows' list inside it, such as events; the file itself, or its events, rows or items, when left out. Sends the rows in calls of at most 500, every field as the file holds it, and stops at the first refusal. Returns the rows taken, the paths, indexed, noted and history, summed over the calls.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "The source, as fabrik_list_sources gives it, such as calendar." },
        object: { type: "string", description: "The source's object, such as events." },
        rows_file: { type: "string", description: "The file's full path." },
        list: { type: "string", description: "The rows' list in the file, as dotted names, such as events or data.items." },
        history: { type: "boolean", description: "true while the object's history_done is false. false when left out." },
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

/** One tool of the fabrik-apps connector called as the signed-in person, outside any MCP session: { ok: true, text }, the
 * text of its answer, or { ok: false, problem }, its refusal. The connector answers in JSON or in a server-sent event. */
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

/** The plugins installed from the fabrik marketplace, as { name: version }, from installed_plugins.json in the
 * Claude config folder. A plugin installed at more than one scope gives its user scope's version. Null where the
 * file cannot be read. */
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

/** -1, 0 or 1 as version a is lower than, the same as, or higher than b, by each dotted number in turn. */
export function compareVersions(a, b) {
  const one = String(a).split(/[.+-]/).map(Number), other = String(b).split(/[.+-]/).map(Number);
  for (let i = 0; i < Math.max(one.length, other.length); i++) {
    const x = Number.isFinite(one[i]) ? one[i] : 0, y = Number.isFinite(other[i]) ? other[i] : 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * The plain values of a result written to a file, so the agent can report it without reading it.
 * Each object gives its strings, numbers, booleans and nulls, down to four objects deep. Each list
 * gives its length, and an object deeper than that gives how many fields it has. A string over 200
 * characters is left out.
 */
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

/**
 * The tools for one Auth user of one project: `ref`, `email`, the agent folder, whisper.cpp's settings,
 * the session's folder and the agent folders the settings name, for check_plugins, and the Claude config
 * folder. Returns the tools' list and `callTool`, which answers as MCP content.
 */
export function createTools({ ref, email, agentFolder = null, defaultSchema = null, sessionFolder = null, agentFolders = [],
  configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), uploadVectors = true }) {
  /** One argument, quoted for the user's shell. Windows paths and checked addresses hold no `"`. */
  const quote = value => process.platform === "win32" ? `"${value}"` : `'${String(value).replaceAll("'", `'\\''`)}'`;
  const signInCommand = saved => ["node", quote(SIGN_IN), ...(saved ? ["--project", quote(ref), "--email", quote(email)] : [])].join(" ");
  const signedOut = (why, saved) =>
    `${why} The user signs in at a terminal with: ${signInCommand(saved)}. Never ask for the password in chat.`;

  let cached = null;
  let refreshing = null;

  /** A current access token, refreshed a minute before it expires. Concurrent calls share one refresh. */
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

  /** Writes brand into the agent folder's actor file when the file names this person in this project and holds
   * another brand. The desktop app's look reads it there. A file that can't be written keeps its brand. */
  function keepBrand(brand) {
    if (!agentFolder) return;
    try {
      const actor = readActorFile(agentFolder);
      if (!actor?.ok || actor.value.project_ref !== ref || actor.value.auth_email !== email) return;
      if ((actor.value.brand ?? "fabrik") === brand) return;
      writeActorFile(agentFolder, { projectRef: ref, email, brand });
    } catch { /* the look keeps the brand the file holds */ }
  }

  async function callHostedFunction(args) {
    if (args.result_file !== undefined) {
      // Asked before the call, so a reply with nowhere to go is never asked for.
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

  /** The current access token, for a request made long after access() was asked; throws when the session has ended. */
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
    // Over 6 MB, Supabase advises its resumable upload, which sends the file in parts and sends a failed part again.
    // Its parts can outlast the token, so each part, and the id's lookup, asks for a current one.
    const resumable = source.body.length > UPLOAD_LIMIT;
    const out = resumable
      ? await resumableUpload(session.url, session.key, currentToken, args.bucket, args.path, source.body.length,
        (buffer, length, position) => source.body.copy(buffer, 0, position, position + length), source.contentType, overwrite)
      : await uploadObject(session.url, session.key, session.token, args.bucket, args.path, source.body, source.contentType, overwrite);
    if (!out.ok) return out;
    const id = resumable ? await objectId(session.url, session.key, currentToken, args.bucket, args.path) : out.body?.Id;
    const result = { key: out.body?.Key, id: id ?? undefined, bytes: source.body.length, contentType: source.contentType };
    // A program that uploads many files, such as the session copies' hook or fabrik import maxy, sets uploadVectors
    // false, so it never waits for each file's text: fabrik embed, or the worker within the hour, makes their vectors.
    return { ok: true, result: uploadVectors ? { ...result, search: await embedUpload(result.id) } : result };
  }

  /** One fabrik function as the signed-in person: its answer, or a throw carrying the database's code. */
  async function call(fn, args) {
    const session = await access();
    if (!session.ok) throw new Error(session.problem);
    const out = await callRpc(session.url, session.key, session.token, fn, "fabrik", args);
    if (out.ok) return out.body;
    // A project without the function: its upgrade is not applied yet.
    const problem = out.code === "PGRST202" && /_embedding$/.test(fn)
      ? "This fabrik does not take vectors made on a computer yet: an administrator applies fabrik's upgrade 0030-embed-on-the-device and file search's 0011-embed-on-the-device with fabrik update. Until then, fabrik makes them itself within the hour."
      : out.code === "PGRST202" && /_text$/.test(fn)
        ? "This fabrik does not take files' text read on a computer yet: an administrator applies fabrik's upgrade 0042-text-on-the-device and file search's 0018-text-on-the-device with fabrik update. Until then, fabrik reads them itself within the hour."
        : out.problem;
    throw Object.assign(new Error(problem), { code: out.code, status: out.status });
  }

  /** The uploaded file's text, read on this computer with file-search-worker's own reader, as extract.mjs reads it, so
   * fabrik's hosted worker need not. A project without file search's upgrade 0018-text-on-the-device, or a file this
   * computer cannot read, leaves it to the worker, and the vectors then wait for its text as before. */
  async function readUpload(id) {
    try {
      const { extractWaiting } = await import(EXTRACT.href);
      const done = await extractWaiting({ call, download: (bucket, path) => storage.download(bucket, path), file: id, limit: 1, timeLimitMs: UPLOAD_READ_MS });
      return done.files[0] ?? null;
    } catch { return null; }
  }

  /** The uploaded file's vectors, made on this computer once its text is read here or by the worker, and how that went.
   * A model not on this computer yet is not downloaded here: fabrik embed downloads it. */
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

  /**
   * One file directly inside the agent folder, of any size, with Supabase Storage's resumable upload: for a file over
   * upload_file's 50 MB, which fabrik import maxy sends. The same folder rules as upload_file: no hidden file, no link,
   * nothing outside the folder. Never replaces a file. Answers { ok, result } or { ok: false, status, problem }.
   */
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
    // Asked before the download, so a file with nowhere to go is never fetched.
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

  /**
   * Storage as the signed-in person, for the device jobs and fabrik query, which read and write a source's copies:
   *  - list(bucket, prefix): the path of every file under the folder prefix, in its subfolders too, in name order.
   *  - listed(bucket, prefix): the same files as { path, taken }, taken being when the file was last written.
   *  - sign(bucket, paths): a signed address for each path, valid for an hour, in the same order.
   *  - download(bucket, path): the file's bytes, up to 1 GB.
   *  - upload(bucket, path, bytes, contentType): puts a new file there; a file already there is never replaced.
   * Each throws with Storage's own reason.
   */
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
            // Supabase lists a subfolder as an entry with no id.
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

  /** One attachment's bytes from the fabrik-apps connector's mail_attachment_bytes, which tools/list does not show,
   * written into a new file directly in the agent folder. */
  async function downloadAttachment(args) {
    // Asked before the call, so an attachment with nowhere to go is never fetched.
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
    // Files are read, and placed, before anything is sent, so a bad file sends nothing.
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

  /**
   * Each installed plugin behind the newest release in the Plugins scope: the newest with a MANIFEST that carries
   * Kinetik's signature and whose plugin.json files match it, as fabrik sync passes over a release that fails its check. A scope with no release, or none the person
   * may read, leaves every plugin as installed from Kinetik's public marketplace, and none is behind.
   */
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
      // A release with no signature of Kinetik's, or one that does not verify: fabrik sync passes it over too.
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
      // A plugin.json the MANIFEST lists that is missing or changed: fabrik sync passes this release over too.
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

  /** The rows a file holds, from a file directly inside the agent folder or a tool result Claude Code saved: { ok, rows }. */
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
    // A tool result Claude Code saved may hold the tool's content blocks: the page is the first text block.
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

  /** A file's rows taken into fabrik through the connector's take_rows, 500 at a time, as the person. */
  async function takeRowsFile(args) {
    const got = rowsFileRows(args.rows_file, args.list);
    if (!got.ok) return got;
    if (!got.rows.length) return { ok: true, result: { rows: 0, calls: 0, paths: [] } };
    const session = await access();
    if (!session.ok) return session;
    const sum = { rows: 0, calls: 0, paths: [], indexed: 0, noted: 0, history: 0 };
    for (let at = 0; at < got.rows.length; at += TAKE_ROWS) {
      const page = got.rows.slice(at, at + TAKE_ROWS);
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

  /** Copies a file, not a link or a folder, from a full path into a new file directly inside the agent folder. */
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

  return { TOOLS, callTool, uploadResumable, call, storage };
}
