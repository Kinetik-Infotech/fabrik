// fabrik update's deploy through the person's own Supabase CLI login. The CLI keeps its login itself, in the operating
// system's keyring or its own file, and fabrik never reads it or sets SUPABASE_ACCESS_TOKEN. supabase runs with
// execFile, never through a shell, with no standard input.
//
// cliFor(ref) answers true when supabase is on the PATH and `supabase projects list --output json` lists the project,
// so the login reaches it. cliDeploy(ref, f) writes one function's files to a new temporary folder, as
// supabase/functions/<name>/, runs `supabase functions deploy <name> --project-ref <ref> --use-api --workdir <folder>`,
// with --no-verify-jwt where its verify_jwt is false, and deletes the folder. --use-api bundles on Supabase's side, with
// no Docker. It throws with the CLI's last line when the CLI fails. cliList(ref) gives each deployed function's slug and
// verify_jwt, from `supabase functions list --project-ref <ref> --output json`. Each takes cmd, the CLI as [command,
// ...args], which update.mjs gives as a stand-in for the plugin's tests.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** How long one CLI command may take: a deploy bundles on Supabase's side. */
const WAIT = 5 * 60_000;

/** Runs the CLI, cmd, with args. Answers { ok, code, out, err }; code is ENOENT when supabase isn't on the PATH. */
export function supabase(args, { cmd = ["supabase"], env = process.env } = {}) {
  return new Promise(resolve => {
    execFile(cmd[0], [...cmd.slice(1), ...args], { encoding: "utf8", timeout: WAIT, maxBuffer: 16 * 1024 * 1024, env, windowsHide: true }, (err, out, errText) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, out: out ?? "", err: errText ?? "" });
    }).stdin?.end();
  });
}

/** The last line the CLI wrote that says something, leaving out its notice of a newer version. */
export function lastLine(text) {
  const lines = String(text).split("\n").map(l => l.trim()).filter(l => l && !/new version of Supabase CLI|recommend updating/i.test(l));
  return lines.at(-1) ?? "";
}

/** True when the CLI is on the PATH and its login lists the project. */
export async function cliFor(ref, opts = {}) {
  const got = await supabase(["projects", "list", "--output", "json"], opts);
  if (!got.ok) return false;
  try {
    const projects = JSON.parse(got.out);
    return Array.isArray(projects) && projects.some(p => p?.ref === ref || p?.id === ref);
  } catch { return false; }
}

/** Deploys one function, as build.mjs's functions() gives it, through the CLI. */
export async function cliDeploy(ref, f, opts = {}) {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-deploy-"));
  try {
    const dir = join(folder, "supabase", "functions", f.name);
    for (const x of f.files) {
      const to = join(dir, x.name);
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, readFileSync(x.path));
    }
    const args = ["functions", "deploy", f.name, "--project-ref", ref, "--use-api", "--workdir", folder, ...(f.verify_jwt ? [] : ["--no-verify-jwt"])];
    const got = await supabase(args, opts);
    if (!got.ok) throw new Error(`The Supabase CLI didn't deploy ${f.name}: ${lastLine(got.err) || lastLine(got.out) || `it answered ${got.code}`}`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Each deployed function's slug and verify_jwt, through the CLI. */
export async function cliList(ref, opts = {}) {
  const got = await supabase(["functions", "list", "--project-ref", ref, "--output", "json"], opts);
  if (!got.ok) throw new Error(`The Supabase CLI didn't list the project's functions: ${lastLine(got.err) || lastLine(got.out)}`);
  return JSON.parse(got.out).map(f => ({ slug: f.slug, verify_jwt: f.verify_jwt }));
}
