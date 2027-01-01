import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { workerFolder } from "./chat-domain.mjs";

export const npxCommand = ({ platform = process.platform, execPath = process.execPath } = {}) =>
  platform === "win32" ? [execPath, join(dirname(execPath), "node_modules", "npm", "bin", "npx-cli.js")] : ["npx"];
export const wranglerCommand = options => [...npxCommand(options), "--yes", "wrangler@4.123.0"];
export const WRANGLER = wranglerCommand();
export const SCOPES = ["account:read", "user:read", "pages:write", "zone:read", "workers:write", "workers_scripts:write"];
export const wranglerHome = (home = homedir()) => join(home, ".config", "fabrik", "wrangler");
export const accountsFile = (home = homedir()) => join(wranglerHome(home), "accounts.json");
export const FOREIGN_CREDENTIALS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL", "CLOUDFLARE_ACCOUNT_ID",
  "CF_API_TOKEN", "CF_API_KEY", "CF_EMAIL", "CF_ACCOUNT_ID"];

export function wranglerEnv(env, home = homedir()) {
  const own = wranglerHome(home);
  const out = { ...env };
  for (const name of FOREIGN_CREDENTIALS) delete out[name];
  return { ...out, HOME: own, USERPROFILE: own, XDG_CONFIG_HOME: own, npm_config_userconfig: env.npm_config_userconfig ?? join(home, ".npmrc"),
    WRANGLER_SEND_METRICS: "false", WRANGLER_NO_SKILLS_UPDATE_PROMPTS: "true" };
}

const readAccounts = home => { try { return JSON.parse(readFileSync(accountsFile(home), "utf8")) ?? {}; } catch { return {}; } };
const workerAccount = (ref, home) => {
  try { const id = JSON.parse(readFileSync(join(workerFolder(ref, home), "wrangler.json"), "utf8")).account_id; return typeof id === "string" && id ? id : null; }
  catch { return null; }
};
export const pageFolder = (ref, home = homedir()) => join(home, ".config", "fabrik", "sign-in", ref);
export const pagesProject = ref => `fabrik-sign-in-${ref}`;

class PageStopped extends Error {}

const missingNpx = where => new PageStopped(`npx, which comes with Node.js, is not ${where}. Install Node.js again from https://nodejs.org, open a new terminal, then run this command again.`);

const EMAIL_NOT_VERIFIED = /\[code: 8000077\]/;
const emailNotVerified = email => `Cloudflare puts no page up until your account's email address${email ? `, ${email},` : ""} is verified. Open the email Cloudflare sent there when you made the account, and choose its link. `
  + "If you can't find it, check your spam folder. To get a new one, open My Profile at https://dash.cloudflare.com/profile and choose Send verification email. If My Profile already shows the address as verified, give Cloudflare's support the code 8000077. Otherwise, verify the address before you run this command again.";

function lastLines(text, count = 6) {
  return text.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-count).join("\n");
}

export function putUpSignInPage({ ref, folder }, options = {}) {
  return putUpPage({ ref, name: pagesProject(ref), folder, what: "sign-in page" }, options);
}

export async function putUpPage(page, options = {}) {
  return (await publishPage(page, options)).site;
}

export async function publishPage({ ref, name, folder, what }, { ask, say, wrangler = WRANGLER, home = homedir(), env = process.env } = {}) {
  if (/[\\/]npx-cli\.js$/.test(wrangler[1] ?? "") && !existsSync(wrangler[1])) throw missingNpx(`at ${wrangler[1]}`);
  const base = wranglerEnv(env, home);
  const runFolder = join(wranglerHome(home), "run");
  mkdirSync(runFolder, { recursive: true, mode: 0o700 });
  let accountId = null;
  const run = (args, { terminal = false } = {}) => {
    const ran = spawnSync(wrangler[0], [...wrangler.slice(1), ...args], {
      cwd: runFolder, encoding: "utf8", env: accountId ? { ...base, CLOUDFLARE_ACCOUNT_ID: accountId } : base,
      stdio: terminal ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
    });
    if (ran.error?.code === "ENOENT") throw missingNpx("on this terminal's PATH");
    return { ok: ran.status === 0, out: ran.stdout ?? "", text: `${ran.stdout ?? ""}${ran.stderr ?? ""}` };
  };
  const json = ran => { try { return JSON.parse(ran.out); } catch { return null; } };
  const whoami = () => { const ran = run(["whoami", "--json"]); return json(ran) ?? { loggedIn: false }; };
  const failed = (what, ran) => new PageStopped(EMAIL_NOT_VERIFIED.test(ran.text) ? emailNotVerified(me.email)
    : `${what} failed. Cloudflare's Wrangler said:\n${lastLines(ran.text) || "nothing"}`);

  say(`Putting your ${what} up on Cloudflare Pages. The first time, this downloads Cloudflare's Wrangler tool, which takes a minute.`);
  let me = whoami();
  const lacking = () => Array.isArray(me.tokenPermissions) ? SCOPES.filter(s => !me.tokenPermissions.includes(s)) : [];
  if (!me.loggedIn || lacking().length) {
    say(me.loggedIn ? `fabrik needs Cloudflare's permission to read your domains and put your ${what === "booking pages" ? what : "chat pages"} on them. A browser window opens for Cloudflare. Allow Wrangler, then come back here.`
      : "A browser window opens for Cloudflare. Sign in, or make a free account, and allow Wrangler. Then come back here.");
    run(["login", "--scopes", ...SCOPES], { terminal: true });
    me = whoami();
    if (!me.loggedIn) throw new PageStopped("Cloudflare's sign-in did not finish. Wrangler waits two minutes for you to sign in and allow it in the browser.");
    if (lacking().length) throw new PageStopped(`Cloudflare's sign-in didn't give fabrik ${lacking().join(" and ")}. Run the command again, and allow Wrangler everything it asks for in the browser.`);
  }
  const accounts = Array.isArray(me.accounts) ? me.accounts : [];
  const named = a => a.name === a.id ? a.id : `${a.name} (${a.id})`;
  const saved = readAccounts(home);
  const earlier = saved[ref] ? null : workerAccount(ref, home);
  const target = saved[ref] ?? (earlier ? accounts.find(a => a.id === earlier) ?? { id: earlier, name: earlier } : null);
  if (target) {
    if (!accounts.some(a => a.id === target.id)) {
      const holds = accounts.length ? `the Cloudflare account${accounts.length > 1 ? "s" : ""} ${accounts.map(named).join(", ")}` : "no Cloudflare account";
      throw new PageStopped(`fabrik's Cloudflare sign-in is ${me.email ?? "someone"}, with ${holds}, but this fabrik's pages are on the Cloudflare account ${named(target)}. fabrik put nothing up. `
        + `To sign fabrik in to Cloudflare as a person on ${target.name}, delete the folder ${join(wranglerHome(home), ".wrangler")}, then run this command again in a terminal, and sign in in the browser.`);
    }
    accountId = target.id;
    if (!saved[ref]) writeFileSync(accountsFile(home), `${JSON.stringify({ ...saved, [ref]: { id: target.id, name: target.name } }, null, 2)}\n`, { mode: 0o600 });
  } else {
    if (accounts.length > 1) {
      accounts.forEach((a, i) => say(`${i + 1}. ${a.name}`));
      while (!accountId) {
        const n = Number((await ask(`Which Cloudflare account is for fabrik's ${what}? Type its number: `)).trim());
        if (Number.isInteger(n) && n >= 1 && n <= accounts.length) accountId = accounts[n - 1].id;
      }
    } else if (accounts.length === 1) {
      say(`fabrik's Cloudflare sign-in, ${me.email ?? "someone"}, has one Cloudflare account: ${named(accounts[0])}.`);
      const answer = (await ask(`Type 'yes' to put this fabrik's ${what} on ${named(accounts[0])}. Every later run puts its pages there too: `)).trim().toLowerCase();
      if (answer !== "yes") throw new PageStopped(`fabrik put nothing up. To put this fabrik's pages on another Cloudflare account, delete the folder ${join(wranglerHome(home), ".wrangler")}. `
        + "Then run this command again in a terminal, and sign in in the browser as a person on that account.");
      accountId = accounts[0].id;
    } else throw new PageStopped(`fabrik's Cloudflare sign-in, ${me.email ?? "someone"}, has no Cloudflare account to put your ${what} on.`);
    const chosen = accounts.find(a => a.id === accountId);
    writeFileSync(accountsFile(home), `${JSON.stringify({ ...saved, [ref]: { id: chosen.id, name: chosen.name } }, null, 2)}\n`, { mode: 0o600 });
  }
  say(`Signed in to Cloudflare as ${me.email ?? "you"}.`);

  const listed = () => {
    const ran = run(["pages", "project", "list", "--json"]);
    const rows = json(ran);
    if (!ran.ok || !Array.isArray(rows)) throw failed("Listing your Cloudflare Pages projects", ran);
    return rows.find(r => r["Project Name"] === name);
  };
  if (!listed()) {
    const made = run(["pages", "project", "create", name, "--production-branch", "main"]);
    if (!made.ok) throw failed(`Creating the Pages project ${name}`, made);
  }
  const deployed = run(["pages", "deploy", folder, "--project-name", name, "--branch", "main"]);
  if (!deployed.ok) throw failed(`Putting your ${what} up`, deployed);
  const domain = String(listed()?.["Project Domains"] ?? "").split(",").map(d => d.trim()).find(d => /^[a-z0-9-]+\.pages\.dev$/.test(d));
  if (!domain) throw new PageStopped(`Cloudflare shows no pages.dev address for ${name}.`);
  const token = () => {
    const ran = run(["auth", "token", "--json"]);
    const got = json(ran)?.token;
    if (!ran.ok || typeof got !== "string" || !got) throw failed("Reading fabrik's Cloudflare sign-in", ran);
    return got;
  };
  const deploy = (config, what) => {
    const ran = run(["deploy", "--config", config]);
    if (!ran.ok) throw failed(`Putting ${what} up`, ran);
  };
  return { site: `https://${domain}`, accountId, token, deploy };
}
