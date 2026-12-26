import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readActor } from "./actor-file.mjs";
import { accountEmail, PROJECT_REF } from "./session.mjs";

const real = path => { try { return realpathSync.native(path); } catch { return null; } };
const samePath = (one, other) => process.platform === "win32" ? one.toLowerCase() === other.toLowerCase() : one === other;
const isDir = path => { try { return statSync(path).isDirectory(); } catch { return false; } };
const configFolder = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const MARKETPLACE = "fabrik";
const SESSION_COPY = /^(\d{4}-\d{2}-\d{2}|undated)-.+-[0-9a-f]{8}\.md$/;
const TRANSCRIPTS = 20, MAX_TRANSCRIPT = 50 * 1024 * 1024, LOG_LINES = 5;

export function agentSetting(folder) {
  try {
    const agent = JSON.parse(readFileSync(join(folder, ".claude", "settings.json"), "utf-8"))?.agent;
    return typeof agent === "string" && agent.trim() ? agent.trim() : null;
  } catch { return null; }
}

export function madeBySetup(folder, home = homedir()) {
  let names = [];
  try { names = readdirSync(join(folder, "sessions")); } catch { }
  if (names.some(name => name === ".uploaded.json" || SESSION_COPY.test(name))) return true;
  const parent = real(dirname(folder)), root = real(home);
  return isDir(join(folder, "uploads")) && Boolean(parent && root && samePath(parent, root));
}

function lastUpload(folder) {
  try { return Math.max(0, ...Object.values(JSON.parse(readFileSync(join(folder, "sessions", ".uploaded.json"), "utf-8"))).filter(Number.isFinite)); }
  catch { return 0; }
}

export function uploadProblems(folder, lines = LOG_LINES) {
  let text;
  try { text = readFileSync(join(folder, "sessions", "upload-problems.log"), "utf-8"); } catch { return []; }
  const since = lastUpload(folder);
  return text.replaceAll("\r\n", "\n").split("\n").filter(line => line.trim())
    .filter(line => { const at = Date.parse(line.split(" ")[0]); return !Number.isFinite(at) || at > since; }).slice(-lines);
}

export const FABRIK_PLUGIN = "fabrik";
export const ASSISTANT = `${FABRIK_PLUGIN}:assistant`;
const KNOWN_AGENTS = [ASSISTANT];
const STARTED_BY_THE_ASSISTANT = [`${FABRIK_PLUGIN}:worker`];

export function fabrikAgents(folder) {
  let files = [];
  try { files = readdirSync(join(folder, "agents")).filter(f => f.endsWith(".md")).sort(); } catch { return []; }
  return files.map(file => {
    let name = file.slice(0, -3);
    try { name = /^---\r?\n[\s\S]*?^name:\s*(\S+)\s*$/m.exec(readFileSync(join(folder, "agents", file), "utf-8"))?.[1] ?? name; } catch { }
    return `${FABRIK_PLUGIN}:${name}`;
  }).filter(agent => !STARTED_BY_THE_ASSISTANT.includes(agent));
}

export function installedAgents(configDir = configFolder()) {
  let plugins;
  try { plugins = JSON.parse(readFileSync(join(configDir, "plugins", "installed_plugins.json"), "utf-8"))?.plugins ?? {}; } catch { return KNOWN_AGENTS; }
  const entries = plugins[`${FABRIK_PLUGIN}@${MARKETPLACE}`];
  const agents = new Set(Array.isArray(entries) ? entries.flatMap(entry => fabrikAgents(entry?.installPath ?? "")) : []);
  return agents.size ? [...agents] : KNOWN_AGENTS;
}

export const projectFolder = (folder, configDir = configFolder()) =>
  join(configDir, "projects", folder.replace(/[^a-zA-Z0-9]/g, "-"));

function toolTexts(entry) {
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return [];
  const texts = [];
  for (const block of content) {
    if (block?.type !== "tool_result") continue;
    if (typeof block.content === "string") texts.push(block.content);
    else if (Array.isArray(block.content)) for (const part of block.content) if (typeof part?.text === "string") texts.push(part.text);
  }
  return texts;
}

export function earlierSessions(folder, configDir = configFolder()) {
  const dir = projectFolder(folder, configDir);
  let files;
  try {
    files = readdirSync(dir).filter(name => name.endsWith(".jsonl"))
      .map(name => { const path = join(dir, name); try { const s = statSync(path); return { path, at: s.mtimeMs, size: s.size }; } catch { return null; } })
      .filter(f => f && f.size <= MAX_TRANSCRIPT).sort((a, b) => b.at - a.at).slice(0, TRANSCRIPTS);
  } catch { return { agent: null, email: null, projectRef: null }; }
  const valid = new Set(installedAgents(configDir));
  const agentsSeen = new Map();
  const accounts = new Map();
  for (const file of files) {
    let text;
    try { text = readFileSync(file.path, "utf-8"); } catch { continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const named = typeof entry?.agentSetting === "string" ? entry.agentSetting.trim() : "";
      if (valid.has(named)) agentsSeen.set(named, (agentsSeen.get(named) ?? 0) + 1);
      for (const t of toolTexts(entry)) {
        let answer;
        try { answer = JSON.parse(t); } catch { continue; }
        const r = answer?.result;
        if (answer?.ok !== true || typeof r?.email !== "string" || typeof r?.projectRef !== "string") continue;
        const email = accountEmail(r.email);
        if (!email || !PROJECT_REF.test(r.projectRef)) continue;
        const key = `${email} ${r.projectRef}`;
        accounts.set(key, (accounts.get(key) ?? 0) + 1);
      }
    }
  }
  const ranked = [...accounts].map(([key, count]) => [...key.split(" "), count]).sort((a, b) => b[2] - a[2]);
  const [email = null, projectRef = null] = ranked[0] ?? [];
  const agent = [...agentsSeen].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { agent, email, projectRef };
}

export function ownEmail(configDir = configFolder()) {
  try {
    const email = JSON.parse(readFileSync(join(configDir, "settings.json"), "utf-8"))?.pluginConfigs?.[`fabrik@${MARKETPLACE}`]?.options?.auth_email;
    return typeof email === "string" ? accountEmail(email) : null;
  } catch { return null; }
}

export const agentByName = () => ASSISTANT;

const AGENT_NAME = /^[a-z0-9-]+:[a-z0-9-]+$/;
const posixQuote = v => `'${String(v).replaceAll("'", "'\\''")}'`;
const powershellQuote = v => `'${String(v).replaceAll("'", "''")}'`;

export function reconnectCommand(folder, { setting = null, earlier, configDir, platform = process.platform }) {
  const own = ownEmail(configDir);
  const email = accountEmail(earlier?.email) ?? own;
  const emailFrom = !email ? null : email === earlier?.email ? "the folder's earlier sessions" : "the fabrik plugin's settings";
  const fabriks = new Set(installedAgents(configDir));
  const named = [setting, earlier?.agent].find(a => typeof a === "string" && AGENT_NAME.test(a) && fabriks.has(a));
  const agent = named ?? agentByName(folder);
  const agentFrom = named === setting && setting ? "the folder's agent setting" : named ? "the folder's earlier sessions" : "fabrik's own agent";
  const q = platform === "win32" ? powershellQuote : posixQuote;
  const options = `--email ${q(email)} --agent ${q(agent)}`;
  const command = !email ? null : platform === "win32"
    ? `node "$env:USERPROFILE\\.claude\\plugins\\marketplaces\\${MARKETPLACE}\\plugins\\fabrik\\cli\\fabrik.mjs" setup --folder ${q(folder)} ${options}`
    : `node ~/.claude/plugins/marketplaces/${MARKETPLACE}/plugins/fabrik/cli/fabrik.mjs setup --folder ${q(folder)} ${options}`;
  return { folder, email, emailFrom, agent, agentFrom, shell: platform === "win32" ? "PowerShell" : "Terminal", command };
}

export function sessionFolderStatus(session, { agentFolders = [], configDir = configFolder(), platform = process.platform } = {}) {
  const path = session && real(session);
  if (!path || !isDir(path)) return null;
  const actor = readActor(path);
  const agent = agentSetting(path);
  const isAgentFolder = agentFolders.some(f => { const r = f && real(f); return r && samePath(r, path); });
  const status = {
    path,
    hasActorFile: Boolean(actor?.ok),
    ...(actor && !actor.ok ? { actorFileProblem: actor.problem } : {}),
    hasAgentSetting: Boolean(agent),
    agent,
    madeBySetup: madeBySetup(path),
    isAgentFolder,
  };
  status.connected = (status.hasActorFile || isAgentFolder) && status.hasAgentSetting;
  if (!status.connected && status.madeBySetup) {
    status.earlier = earlierSessions(path, configDir);
    status.reconnect = reconnectCommand(path, { setting: agent, earlier: status.earlier, configDir, platform });
  }
  status.uploadProblems = uploadProblems(path);
  return status;
}
