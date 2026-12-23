import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { argv, stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";

export const EXTENDED = ["fabrik:assistant"];

function settingsAgent(file) {
  try {
    const agent = JSON.parse(readFileSync(file, "utf8"))?.agent;
    return typeof agent === "string" && agent ? agent : undefined;
  } catch { return undefined; }
}

export function sessionAgent(input, cwd = input?.cwd ?? process.cwd()) {
  if (typeof input?.agent_type === "string" && input.agent_type) return input.agent_type;
  for (let dir = cwd; ; dir = dirname(dir)) {
    const agent = settingsAgent(join(dir, ".claude", "settings.local.json")) ?? settingsAgent(join(dir, ".claude", "settings.json"));
    if (agent) return agent;
    if (dirname(dir) === dir) return null;
  }
}

export function output(input, rules) {
  if (!EXTENDED.includes(sessionAgent(input)) || !rules.trim()) return null;
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: rules } };
}

const real = file => { try { return realpathSync(file); } catch { return file; } };
if (argv[1] && real(fileURLToPath(import.meta.url)) === real(argv[1])) {
  try {
    let text = "";
    for await (const chunk of stdin) text += chunk;
    let input = {};
    try { input = JSON.parse(text); } catch {}
    const out = output(input, readFileSync(argv[2], "utf8"));
    if (out) stdout.write(JSON.stringify(out));
  } catch {}
  process.exit(0);
}
