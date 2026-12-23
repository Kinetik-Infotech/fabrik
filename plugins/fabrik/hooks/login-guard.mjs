import { realpathSync } from "node:fs";
import { argv, stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";

export const LOGIN_REFUSED = "A shared login's password is opened, typed and generated on the Login card alone. Show the Login card with the fabrik connector's show_logins.";
const LOGIN_FUNCTIONS = ["fabrik_open_login", "fabrik_save_login"];
const LOGIN_TOOLS = ["login_open", "login_save", "login_remove", "vault_call", "login_pass"];
export const LOGIN_TEXT = /fabrik_(open|save)_login|fabrik_vault\b|vault_call\b|login_(open|save)|login_pass\b|login_secret_|decrypted_secret|_crypto_aead|\bvault\b"?\s*\.\s*(?:u&)?"?(?!md\b)[a-z_\\]|\bvault\b"?\s*(?:\.\s*)?(?:\/\*|--)|\bu&"/i;

export function withoutComments(s) {
  let out = "", i = 0;
  while (i < s.length) {
    if (s.startsWith("/*", i)) {
      let depth = 1;
      i += 2;
      while (i < s.length && depth > 0) {
        if (s.startsWith("/*", i)) { depth++; i += 2; }
        else if (s.startsWith("*/", i)) { depth--; i += 2; }
        else i++;
      }
      out += " ";
    } else if (s.startsWith("--", i)) {
      while (i < s.length && s[i] !== "\n" && s[i] !== "\r") i++;
      out += " ";
    } else out += s[i++];
  }
  return out;
}

export function textsOf(input) {
  const out = [];
  (function walk(v) {
    if (typeof v === "string") out.push(
      v,
      withoutComments(v).replaceAll('"', ""),
      withoutComments(v).replace(/[^\p{L}\p{N}_.&\\]+/gu, " "),
    );
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  })(input);
  return out;
}
const namesRoute = input => textsOf(input).some(s => LOGIN_TEXT.test(s));

export function toolOf(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(name ?? ""));
  return m ? { server: m[1], tool: m[2] } : { server: null, tool: String(name ?? "") };
}

export function loginCall(toolName, input = {}) {
  const { server, tool } = toolOf(toolName);
  if (server) {
    const fn = String(input?.function ?? "").trim().toLowerCase().replaceAll('"', "").replace(/^[a-z_][a-z0-9_]*\./, "");
    if (tool === "rpc" && LOGIN_FUNCTIONS.includes(fn)) return true;
    if (LOGIN_TOOLS.includes(tool)) return true;
    if (tool === "card_call") return LOGIN_TOOLS.includes(String(input?.name ?? "").trim());
    return namesRoute(input);
  }
  if (["Bash", "PowerShell"].includes(tool)) return namesRoute(input?.command ?? "");
  if (["Agent", "Task"].includes(tool)) return namesRoute(input?.prompt ?? "");
  return false;
}

const real = file => { try { return realpathSync(file); } catch { return file; } };
if (argv[1] && real(fileURLToPath(import.meta.url)) === real(argv[1])) {
  let text = "";
  for await (const chunk of stdin) text += chunk;
  let call;
  try { call = JSON.parse(text); } catch { process.exit(0); }
  if (loginCall(call?.tool_name, call?.tool_input)) stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: LOGIN_REFUSED } }));
}
