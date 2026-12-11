// fabrik import maxy --ssh <host>: exports a Maxy account on the computer Maxy runs on, such as a Raspberry Pi, and
// brings the export back to a new folder here, over one SSH connection. ssh asks for the password or key passphrase
// itself, once, on the terminal. The connection carries the plugin's exporter there as a tar stream on stdin, runs
// maxy-remote.mjs with Node, and carries the export back as a tar stream on stdout. Its temporary folder there is
// removed when the connection ends. The import then checks every file's sha256 before it saves anything.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The plugin's import folder, which holds the exporter and its label map. */
export const IMPORT_FOLDER = fileURLToPath(new URL("../../import/", import.meta.url));
/** The files sent to the computer Maxy runs on. */
export const SENT = ["maxy-remote.mjs", "maxy-export.mjs", "maxy-labels.json"];
const NAME = /^[A-Za-z0-9_-]+$/;
// A host as ssh takes it: an alias from ~/.ssh/config, a name or an address, with a user before an @. Never an option.
const HOST = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9[][A-Za-z0-9._:[\]-]*$/;

/** The command run there, through sh whatever the account's own shell. Node is looked for where installers put it. */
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

/** Checks the options. Returns a problem, or null. */
export function checkSshOptions({ host, brand, account }) {
  if (!host || host.startsWith("-") || !HOST.test(host)) return `${host ? `${host} is not` : "--ssh needs"} a computer to reach, such as pi@raspberrypi.local or a name from ~/.ssh/config.`;
  if (brand !== undefined && !NAME.test(brand)) return "--brand takes the install's folder name, such as maxy-code.";
  if (account !== undefined && !NAME.test(account)) return "--account takes an account id: letters, digits, - and _.";
  return null;
}

/** The new folder here the export goes into, named for the computer and the time. */
export function exportFolder(cwd, host, now = new Date()) {
  const where = host.replace(/^.*@/, "").replace(/[^A-Za-z0-9.-]/g, "-");
  return resolve(cwd, `maxy-export-${where}-${now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`);
}

const ended = child => new Promise(res => {
  let done = false;
  child.on("error", err => { if (!done) { done = true; res({ code: null, error: err }); } });
  child.on("close", code => { if (!done) { done = true; res({ code }); } });
});

/** Runs the export there and unpacks it into folder. Returns { ok: true, folder } or { ok: false, problem }.
 * ssh and tar name the programs, for tests. */
export async function fetchExport({ host, brand, account, folder, ssh = "ssh", tar = "tar", log = () => {} }) {
  const problem = checkSshOptions({ host, brand, account });
  if (problem) return { ok: false, problem };
  if (existsSync(folder)) return { ok: false, problem: `${folder} already exists. Remove it, or run from another folder.` };
  mkdirSync(folder, { recursive: true });
  const fail = text => { rmSync(folder, { recursive: true, force: true }); return { ok: false, problem: text }; };
  log(`Connecting to ${host}. ssh asks for its password here if it needs one.`);
  const pack = spawn(tar, ["-cf", "-", "-C", IMPORT_FOLDER, ...SENT], { stdio: ["ignore", "pipe", "inherit"] });
  // ServerAliveInterval keeps a long export's quiet connection open.
  const remote = spawn(ssh, ["-o", "ServerAliveInterval=30", "--", host, remoteCommand(brand, account)], { stdio: ["pipe", "pipe", "inherit"] });
  const unpack = spawn(tar, ["-xf", "-", "-C", folder], { stdio: ["pipe", "inherit", "inherit"] });
  for (const s of [remote.stdin, unpack.stdin]) s.on("error", () => {});
  pack.stdout.pipe(remote.stdin);
  remote.stdout.pipe(unpack.stdin);
  // A reader that ends early, such as ssh that cannot connect, leaves its writer blocked on a full pipe: drain it.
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
