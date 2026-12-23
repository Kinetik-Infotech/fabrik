import { execFile, spawn } from "node:child_process";
import process from "node:process";
import { API, apiBase } from "../management.mjs";

export const SERVICE = "fabrik";
const SECURITY = "/usr/bin/security";
const REF = /^[a-z0-9]{20}$/;

export function keeper({ base = apiBase(), env = process.env, platform = process.platform } = {}) {
  if (base !== API) return env.FABRIK_TEST_SECURITY ? [process.execPath, env.FABRIK_TEST_SECURITY] : null;
  return platform === "darwin" ? [SECURITY] : null;
}

const run = (cmd, args) => new Promise(resolve => {
  execFile(cmd[0], [...cmd.slice(1), ...args], { encoding: "utf8", timeout: 15_000 }, (err, stdout) => resolve({ ok: !err, code: err?.code ?? 0, out: stdout }));
});

export async function keptToken(ref, { cmd = keeper() } = {}) {
  if (!cmd || !REF.test(ref)) return null;
  const got = await run(cmd, ["find-generic-password", "-s", SERVICE, "-a", ref, "-w"]);
  const token = got.ok ? got.out.trim() : "";
  return token || null;
}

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

export async function forgetToken(ref, { cmd = keeper() } = {}) {
  if (!cmd || !REF.test(ref)) return false;
  return (await run(cmd, ["delete-generic-password", "-s", SERVICE, "-a", ref])).ok;
}
