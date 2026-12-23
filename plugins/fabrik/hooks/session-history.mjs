import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { env, execPath, stdin } from "node:process";
import { fileURLToPath } from "node:url";
import { copySession, uploaded } from "./session-copy.mjs";
import { actorFolder } from "../cli/lib/actor-file.mjs";
import { readLock, workOff } from "../cli/work.mjs";
import { connection } from "./session-upload.mjs";

const setting = value => { const t = value?.trim(); return t && !/^\$\{.*\}$/.test(t) ? t : undefined; };
const samePath = (one, other) => process.platform === "win32" ? one.toLowerCase() === other.toLowerCase() : one === other;
const real = path => { try { return realpathSync.native(path); } catch { return null; } };

export function sessionFolder(cwd, options = env) {
  const session = real(cwd ?? "");
  if (!session) return null;
  const actor = actorFolder(session);
  if (actor) return { folder: actor, connection: "actor" };
  const folder = setting(options.CLAUDE_PLUGIN_OPTION_AGENT_FOLDER);
  const root = folder && real(folder);
  if (root && samePath(session, root)) return { folder: root, connection: "settings" };
  return null;
}

const modified = path => { try { return statSync(path).mtimeMs; } catch { return 0; } };

export function copySessions(jsonlFiles, sessionsFolder) {
  mkdirSync(sessionsFolder, { recursive: true });
  const known = new Map();
  for (const name of readdirSync(sessionsFolder)) if (name.endsWith(".md")) known.set(name.slice(-11, -3), join(sessionsFolder, name));
  const written = [], replaced = [];
  for (const jsonl of jsonlFiles) {
    const before = known.get(jsonl.split(/[\\/]/).at(-1).slice(0, 8));
    if (before && modified(before) >= modified(jsonl)) continue;
    const copy = copySession(jsonl);
    if (!copy) continue;
    const file = join(sessionsFolder, copy.name);
    writeFileSync(file, copy.text);
    written.push(file);
    if (before && basename(before) !== copy.name) {
      rmSync(before, { force: true });
      replaced.push(basename(before));
    }
  }
  return { written, replaced };
}

export function run(input, options = env, upload = startUpload, work = startWork) {
  const at = sessionFolder(input?.cwd, options);
  const transcript = input?.transcript_path;
  if (!at || !transcript) return { written: [], replaced: [] };
  const copied = copyAndUpload(input, at, transcript, upload);
  if (input.hook_event_name === "Stop") copied.work = shouldWork(at.folder, options) ? work(at, options) !== false : false;
  return copied;
}

export function shouldWork(folder, options = env) {
  return !workOff(options) && !readLock(folder);
}

function startWork(at, options) {
  const script = fileURLToPath(new URL("../cli/fabrik.mjs", import.meta.url));
  const args = [script, "work"];
  if (at.connection === "settings") {
    const who = connection();
    if (!who) return false;
    args.push("--project", who.ref, "--email", who.email);
  }
  const child = spawn(execPath, args, { cwd: at.folder, env: options, detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
  return true;
}

function copyAndUpload(input, at, transcript, upload) {
  const sessionsFolder = join(at.folder, "sessions");
  let files = [transcript];
  if (input.hook_event_name === "SessionStart") {
    const project = dirname(transcript);
    files = readdirSync(project).filter(name => name.endsWith(".jsonl")).map(name => join(project, name));
  }
  const copied = copySessions(files, sessionsFolder);
  if (input.hook_event_name === "SessionStart") {
    const done = uploaded(sessionsFolder);
    for (const name of readdirSync(sessionsFolder)) {
      const file = join(sessionsFolder, name);
      if (name.endsWith(".md") && done[name] !== modified(file) && !copied.written.includes(file)) copied.written.push(file);
    }
  }
  if (copied.written.length || copied.replaced.length) upload(sessionsFolder, at.connection, copied);
  return copied;
}

function startUpload(sessionsFolder, which, { written, replaced }) {
  const script = fileURLToPath(new URL("./session-upload.mjs", import.meta.url));
  const names = [...written.map(file => basename(file)), ...replaced.map(name => `-${name}`)];
  const child = spawn(execPath, [script, sessionsFolder, which, ...names], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

if (process.argv[1] && real(fileURLToPath(import.meta.url)) === real(process.argv[1])) {
  let text = "";
  for await (const chunk of stdin) text += chunk;
  try { run(JSON.parse(text)); } catch { }
}
