import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const IMPORT_FOLDER = fileURLToPath(new URL("../../import/", import.meta.url));
export const SENT = ["maxy-remote.mjs", "maxy-export.mjs", "maxy-labels.json"];
const NAME = /^[A-Za-z0-9_-]+$/;
const HOST = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9[][A-Za-z0-9._:[\]-]*$/;

export function remoteCommand(brand = "", account = "") {
  const script = [
    'd=$(mktemp -d "${TMPDIR:-/tmp}/fabrik-maxy.XXXXXX") || exit 1',
    'trap "rm -rf \\"$d\\"" EXIT',
    'tar -xf - -C "$d" || exit 1',
    'PATH="$PATH:/usr/local/bin:/opt/homebrew/bin"',
    'command -v node >/dev/null || { echo "fabrik: Node is not installed on this computer." >&2; exit 3; }',
    'node "$d/maxy-remote.mjs" "$1" "$2" "$d/out" >&2 || exit $?',
    'tar -cf - -C "$d/out" .',
  ].join("\n");
  return `sh -c '${script}' fabrik '${brand}' '${account}'`;
}

export function checkSshOptions({ host, brand, account }) {
  if (!host || host.startsWith("-") || !HOST.test(host)) return `${host ? `${host} is not` : "--ssh needs"} a computer to reach, such as pi@raspberrypi.local or a name from ~/.ssh/config.`;
  if (brand !== undefined && !NAME.test(brand)) return "--brand takes the install's folder name, such as maxy-code.";
  if (account !== undefined && !NAME.test(account)) return "--account takes an account id: letters, digits, - and _.";
  return null;
}

export function exportFolder(cwd, host, now = new Date()) {
  const where = host.replace(/^.*@/, "").replace(/[^A-Za-z0-9.-]/g, "-");
  return resolve(cwd, `maxy-export-${where}-${now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`);
}

const ended = child => new Promise(res => {
  let done = false;
  child.on("error", err => { if (!done) { done = true; res({ code: null, error: err }); } });
  child.on("close", code => { if (!done) { done = true; res({ code }); } });
});

export async function fetchExport({ host, brand, account, folder, ssh = "ssh", tar = "tar", log = () => {} }) {
  const problem = checkSshOptions({ host, brand, account });
  if (problem) return { ok: false, problem };
  if (existsSync(folder)) return { ok: false, problem: `${folder} already exists. Remove it, or run from another folder.` };
  mkdirSync(folder, { recursive: true });
  const fail = text => { rmSync(folder, { recursive: true, force: true }); return { ok: false, problem: text }; };
  log(`Connecting to ${host}. ssh asks for its password here if it needs one.`);
  const pack = spawn(tar, ["-cf", "-", "-C", IMPORT_FOLDER, ...SENT], { stdio: ["ignore", "pipe", "inherit"] });
  const remote = spawn(ssh, ["-o", "ServerAliveInterval=30", "--", host, remoteCommand(brand, account)], { stdio: ["pipe", "pipe", "inherit"] });
  const unpack = spawn(tar, ["-xf", "-", "-C", folder], { stdio: ["pipe", "inherit", "inherit"] });
  for (const s of [remote.stdin, unpack.stdin]) s.on("error", () => {});
  pack.stdout.pipe(remote.stdin);
  remote.stdout.pipe(unpack.stdin);
  const drain = (reader, writer) => { const go = () => { writer.stdout.unpipe(); writer.stdout.resume(); }; reader.on("close", go); reader.on("error", go); };
  drain(remote, pack);
  drain(unpack, remote);
  const [packed, ran, unpacked] = await Promise.all([ended(pack), ended(remote), ended(unpack)]);
  if (packed.error) return fail(`tar could not run on this computer: ${packed.error.message}`);
  if (ran.error) return fail(`ssh could not run on this computer: ${ran.error.message}. Install OpenSSH's client.`);
  if (ran.code === 255) return fail(`ssh could not reach ${host}, or the sign-in there failed. Its own message is above.`);
  if (ran.code === 4) return fail(`Choose the install or account on ${host} from those named above, with --brand or --account.`);
  if (ran.code !== 0) return fail(`The export on ${host} stopped (exit ${ran.code}). Its own message is above.`);
  if (unpacked.error || unpacked.code !== 0) return fail(`The export could not be unpacked into ${folder}.`);
  if (!existsSync(join(folder, "manifest.json"))) return fail(`The export from ${host} holds no manifest.json: ${readdirSync(folder).join(", ") || "nothing"}.`);
  return { ok: true, folder };
}
