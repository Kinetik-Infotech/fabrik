import { readFileSync } from "node:fs";
import process from "node:process";
import { compareVersions, installedPlugins } from "./tools.mjs";

export const NEWEST_RELEASE = "https://raw.githubusercontent.com/Kinetik-Infotech/fabrik/main/plugins/fabrik/.claude-plugin/plugin.json";
export const PLUGIN_COMMANDS = ["claude plugin marketplace update fabrik", "claude plugin update fabrik@fabrik"];
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//;
const VERSION = /^\d+\.\d+\.\d+$/;
const WAIT_MS = 5_000;

export function newestAddress(env = process.env) {
  const given = env.FABRIK_TEST_NEWEST_RELEASE;
  return given && LOOPBACK.test(given) ? given : NEWEST_RELEASE;
}

function versionOf(text) {
  let version;
  try { version = JSON.parse(text)?.version; } catch { return null; }
  return typeof version === "string" && VERSION.test(version) ? version : null;
}

export const runningVersion = () => versionOf(readFileSync(new URL("../../.claude-plugin/plugin.json", import.meta.url), "utf8"));

async function readNewest(address, wait) {
  const res = await fetch(address, { signal: AbortSignal.timeout(wait) });
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
  const version = versionOf(await res.text());
  if (!version) throw new Error("GitHub's answer names no version");
  return version;
}

const reasonOf = err => err?.name === "TimeoutError" ? "GitHub gave no answer in time" : err?.cause?.code ?? err?.message ?? String(err);

export async function pluginState({ running = runningVersion(), listed = installedPlugins()?.fabrik, address = newestAddress(), wait = WAIT_MS } = {}) {
  const installed = listed && compareVersions(listed, running) < 0 ? listed : running;
  try {
    const newest = await readNewest(address, wait);
    return { installed, newest, behind: compareVersions(installed, newest) < 0 };
  } catch (err) {
    return { installed, newest: null, behind: false,
      problem: `fabrik couldn't read its newest release from GitHub, so it can't say whether ${installed} is the newest: ${reasonOf(err)}.` };
  }
}

export const UPDATE_PLUGIN = `Update the plugin first: run ${PLUGIN_COMMANDS.join(", then ")}. Then run this again.`;

export const pluginBehind = ({ installed, newest }) => `The fabrik plugin on this computer is ${installed}, and the newest release is ${newest}. ${UPDATE_PLUGIN}`;
