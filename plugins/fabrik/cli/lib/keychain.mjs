// The Supabase access token fabrik update keeps for one project, in the person's login Keychain, on a Mac alone. It is a
// generic password item with service fabrik and account the project's reference, which /usr/bin/security writes, reads
// and deletes. keepToken writes the item's command to `security -i` on its standard input, so the token is never on a
// command line, where ps would show it. An item security made is read back by security with no dialog. On another
// system each function answers null or does nothing.
//
// Beside a stand-in for the Management API, the plugin's tests, the login Keychain is never used: FABRIK_TEST_SECURITY
// names a stand-in for /usr/bin/security, and with none no token is kept. A real run never runs another program.
import { execFile, spawn } from "node:child_process";
import process from "node:process";
import { API, apiBase } from "../management.mjs";

export const SERVICE = "fabrik";
const SECURITY = "/usr/bin/security";
const REF = /^[a-z0-9]{20}$/;

/** The program that keeps tokens, as [command, ...args], or null where there is none. base is the Management API's
 * address: beside a stand-in, only FABRIK_TEST_SECURITY's stand-in is used. */
export function keeper({ base = apiBase(), env = process.env, platform = process.platform } = {}) {
  if (base !== API) return env.FABRIK_TEST_SECURITY ? [process.execPath, env.FABRIK_TEST_SECURITY] : null;
  return platform === "darwin" ? [SECURITY] : null;
}

const run = (cmd, args) => new Promise(resolve => {
  execFile(cmd[0], [...cmd.slice(1), ...args], { encoding: "utf8", timeout: 15_000 }, (err, stdout) => resolve({ ok: !err, code: err?.code ?? 0, out: stdout }));
});

/** The token kept for ref, or null when none is kept, or on another system. */
export async function keptToken(ref, { cmd = keeper() } = {}) {
  if (!cmd || !REF.test(ref)) return null;
  const got = await run(cmd, ["find-generic-password", "-s", SERVICE, "-a", ref, "-w"]);
  const token = got.ok ? got.out.trim() : "";
  return token || null;
}

/** Keeps token for ref, replacing one kept before. Answers true once it is kept, false on another system. A token that
 * holds a character security's line reader would split is refused, so the line can't run a second command. */
export async function keepToken(ref, token, { cmd = keeper() } = {}) {
  if (!cmd) return false;
  if (!REF.test(ref)) throw new Error(`${ref} is not a project reference.`);
  if (!/^[A-Za-z0-9_.-]{20,400}$/.test(token)) throw new Error("That doesn't look like a Supabase access token, so it was not kept.");
  const child = spawn(cmd[0], [...cmd.slice(1), "-i"], { stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  child.stderr.on("data", d => { err += d; });
  child.stdin.end(`add-generic-password -U -s ${SERVICE} -a ${ref} -w ${token}\n`);
  const code = await new Promise(resolve => { child.on("close", resolve); child.on("error", () => resolve(-1)); });
  if (code !== 0 || err.trim()) throw new Error(`The login Keychain didn't keep the token: ${err.trim() || `security answered ${code}`}`);
  return true;
}

/** Deletes the token kept for ref. Answers true when one was deleted. */
export async function forgetToken(ref, { cmd = keeper() } = {}) {
  if (!cmd || !REF.test(ref)) return false;
  return (await run(cmd, ["delete-generic-password", "-s", SERVICE, "-a", ref])).ok;
}
