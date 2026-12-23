import process from "node:process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const NODE_MAJOR = JSON.parse(readFileSync(resolve(HERE, "../project.json"), "utf8")).node_major;

export function installCommand(platform = process.platform, major = NODE_MAJOR, linux = platform === "linux" ? linuxName() : null) {
  if (platform === "darwin") return `cd "$(mktemp -d)" && curl -fsSLO https://nodejs.org/dist/latest-v${major}.x/SHASUMS256.txt && f=$(awk '/\\.pkg$/{print $2}' SHASUMS256.txt) && curl -fsSLO "https://nodejs.org/dist/latest-v${major}.x/$f" && grep " $f$" SHASUMS256.txt | shasum -a 256 -c && sudo installer -pkg "$f" -target /`;
  if (platform === "win32") return "winget install OpenJS.NodeJS.LTS";
  if (platform === "linux" && linux === "ubuntu") return `sudo snap install node --channel=${major}/stable --classic`;
  if (platform === "linux" && linux === "debian") return `curl -fsSL https://deb.nodesource.com/setup_${major}.x | sudo -E bash - && sudo apt-get install -y nodejs`;
  return `Install Node.js ${major} from https://nodejs.org.`;
}

export function linuxName(file = "/etc/os-release") {
  let text;
  try { text = readFileSync(file, "utf8"); } catch { return null; }
  const field = name => (new RegExp(`^${name}="?([^"\\n]*)"?$`, "m").exec(text)?.[1] ?? "").toLowerCase().split(/\s+/);
  const names = [...field("ID"), ...field("ID_LIKE")];
  return names.includes("ubuntu") ? "ubuntu" : names.includes("debian") ? "debian" : null;
}

export function nodeMismatch(version = process.env.FABRIK_NODE_VERSION || process.versions.node, platform = process.platform) {
  if (Number(String(version).replace(/^v/, "").split(".")[0]) === NODE_MAJOR) return null;
  return `Node is not version ${NODE_MAJOR}. This computer has Node.js ${String(version).replace(/^v/, "")}, and fabrik needs Node.js ${NODE_MAJOR}. Install it with:\n  ${installCommand(platform)}\nThen open a new terminal, and check it with: node -v`;
}
