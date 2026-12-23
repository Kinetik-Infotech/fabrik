import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const WAIT = 5 * 60_000;

export function supabase(args, { cmd = ["supabase"], env = process.env } = {}) {
  return new Promise(resolve => {
    execFile(cmd[0], [...cmd.slice(1), ...args], { encoding: "utf8", timeout: WAIT, maxBuffer: 16 * 1024 * 1024, env, windowsHide: true }, (err, out, errText) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, out: out ?? "", err: errText ?? "" });
    }).stdin?.end();
  });
}

export function lastLine(text) {
  const lines = String(text).split("\n").map(l => l.trim()).filter(l => l && !/new version of Supabase CLI|recommend updating/i.test(l));
  return lines.at(-1) ?? "";
}

export async function cliFor(ref, opts = {}) {
  const got = await supabase(["projects", "list", "--output", "json"], opts);
  if (!got.ok) return false;
  try {
    const projects = JSON.parse(got.out);
    return Array.isArray(projects) && projects.some(p => p?.ref === ref || p?.id === ref);
  } catch { return false; }
}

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

export async function cliList(ref, opts = {}) {
  const got = await supabase(["functions", "list", "--project-ref", ref, "--output", "json"], opts);
  if (!got.ok) throw new Error(`The Supabase CLI didn't list the project's functions: ${lastLine(got.err) || lastLine(got.out)}`);
  return JSON.parse(got.out).map(f => ({ slug: f.slug, verify_jwt: f.verify_jwt }));
}
