import { stdout, stderr } from "node:process";
import { API, apiBase, askHidden, managementClient, Refused } from "./management.mjs";

export { API, apiBase };

export const CONNECTOR_SETTINGS_USAGE = `Usage: node fabrik.mjs connector-settings --url <project URL> --site <sign-in page address>

connector-settings makes the five settings fabrik needs in your Supabase project.
It asks for a Supabase access token, which you make at https://supabase.com/dashboard/account/tokens.
Give the token a short expiry, and delete it on that page once
every line says done.

The signing key takes two runs, 20 minutes apart. The first run says when to run it again, and exits 3.

--url is your project's address, https://<project reference>.supabase.co.
--site is your sign-in page's address on Cloudflare Pages, such as https://fabrik-sign-in.pages.dev.`;

export const TOKEN_PAGE = "https://supabase.com/dashboard/account/tokens";
const PROJECT_URL = /^https:\/\/([a-z]{20})\.supabase\.co\/?$/;
export const SITE = /^https:\/\/[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const ASYMMETRIC = ["ES256", "RS256"];
export const AUTHORIZATION_PATH = "/oauth/consent";
export const siteUrl = site => `${site.replace(/\/+$/, "")}/prod`;

export function options(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i];
    if (word !== "--url" && word !== "--site") throw new Error(`${word} is not an option of connector-settings.`);
    if (argv[i + 1] === undefined) throw new Error(`${word} needs a value.`);
    out[word.slice(2)] = argv[++i];
  }
  if (out.url === undefined || out.site === undefined) throw new Error("connector-settings needs --url and --site.");
  const ref = PROJECT_URL.exec(out.url)?.[1];
  if (!ref) throw new Error(`${out.url} is not a Supabase project's address, such as https://abcdefghijklmnopqrst.supabase.co.`);
  const site = out.site.replace(/\/+$/, "").toLowerCase();
  if (!SITE.test(site)) throw new Error(`${out.site} is not a web address such as https://fabrik-sign-in.pages.dev.`);
  return { ref, site };
}

function client(api, ref) {
  return (method, path, body, options) => api.call(method, `/v1/projects/${encodeURIComponent(ref)}${path}`, body, options);
}

const inUseAsymmetric = keys => keys.find(k => k.status === "in_use" && ASYMMETRIC.includes(k.algorithm));
const standbyAsymmetric = keys => keys.find(k => k.status === "standby" && ASYMMETRIC.includes(k.algorithm));
const throttled = err => err instanceof Refused && err.status === 429;

async function signingKey(call) {
  let { keys = [] } = await call("GET", "/config/auth/signing-keys");
  if (inUseAsymmetric(keys)) return { state: "already", before: keys };
  try {
    if (!keys.some(k => k.status === "in_use")) {
      const legacy = await call("GET", "/config/auth/signing-keys/legacy", undefined, { allow404: true });
      if (!legacy) await call("POST", "/config/auth/signing-keys/legacy", undefined, { allow404: true });
      keys = (await call("GET", "/config/auth/signing-keys")).keys ?? [];
    }
    const standby = standbyAsymmetric(keys);
    if (standby) {
      await call("PATCH", `/config/auth/signing-keys/${standby.id}`, { status: "in_use" });
      return { state: "switched", before: keys };
    }
    await call("POST", "/config/auth/signing-keys", { algorithm: "ES256", status: "standby" });
    return { state: "created", before: keys };
  } catch (err) {
    if (throttled(err)) return { state: "throttled", before: keys };
    throw err;
  }
}

const LINES = site => [
  { name: "OAuth server, with dynamic OAuth apps", holds: c => c.oauth_server_enabled === true && c.oauth_server_allow_dynamic_registration === true,
    change: { oauth_server_enabled: true, oauth_server_allow_dynamic_registration: true } },
  { name: `Authorization path ${AUTHORIZATION_PATH}`, holds: c => c.oauth_server_authorization_path === AUTHORIZATION_PATH,
    change: { oauth_server_authorization_path: AUTHORIZATION_PATH } },
  { name: `Site URL ${siteUrl(site)}`, holds: c => c.site_url === siteUrl(site), change: { site_url: siteUrl(site) } },
  { name: "Public sign-up off", holds: c => c.disable_signup === true, change: { disable_signup: true } },
];
const KEY_LINE = "Asymmetric signing key";

export const AGAIN = 3;

export async function makeSettings({ ref, site }, token, base = apiBase(), api = managementClient(token, base)) {
  const call = client(api, ref);
  const lines = [];
  let doing = KEY_LINE;
  try {
    const key = await signingKey(call);
    doing = "OAuth server and Site URL";
    const config = await call("GET", "/config/auth");
    const settings = LINES(site);
    const missing = settings.filter(s => !s.holds(config));
    if (missing.length) {
      await call("PATCH", "/config/auth", Object.assign({}, ...missing.map(s => s.change)));
    }
    doing = "Reading the settings back";
    const { keys = [] } = await call("GET", "/config/auth/signing-keys");
    const after = await call("GET", "/config/auth");
    let ok = true;
    if (key.state === "throttled") lines.push(`${KEY_LINE}: Supabase asks to wait. Run this command again in 5 minutes.`);
    else if (key.state === "created") {
      if (standbyAsymmetric(keys) || inUseAsymmetric(keys)) lines.push(`${KEY_LINE}: created. Run this command again in 20 minutes to start using it.`);
      else { ok = false; lines.push(`${KEY_LINE}: failed. Supabase shows no ES256 or RS256 key on standby.`); }
    } else {
      const previous = key.before.find(k => k.status === "in_use");
      const kept = key.state === "already" || !previous || keys.some(k => k.id === previous.id && k.status === "previously_used");
      const signing = inUseAsymmetric(keys);
      if (signing && kept) lines.push(`${KEY_LINE}: ${key.state === "switched" ? "done" : "already done"}.`);
      else {
        ok = false;
        lines.push(signing
          ? `${KEY_LINE}: failed. The old key was not kept as previously used, so tokens it signed may be refused.`
          : `${KEY_LINE}: failed. Supabase still shows no ES256 or RS256 key in use.`);
      }
    }
    for (const s of settings) {
      if (s.holds(after)) lines.push(`${s.name}: ${missing.includes(s) ? "done" : "already done"}.`);
      else { ok = false; lines.push(`${s.name}: failed. Supabase did not keep it.`); }
    }
    const later = key.state === "created" || key.state === "throttled";
    return { code: ok ? (later ? AGAIN : 0) : 1, lines };
  } catch (err) {
    if (err instanceof Refused && (err.status === 401 || err.status === 403)) {
      lines.push(`Supabase refused the token: ${err.message}. Make a new one at ${TOKEN_PAGE}, and run this again.`);
    } else {
      lines.push(`${doing}: failed. Supabase said: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { code: 1, lines };
  }
}

export async function connectorSettings(argv) {
  let given;
  try { given = options(argv); }
  catch (err) { stderr.write(`${err instanceof Error ? err.message : err}\n${CONNECTOR_SETTINGS_USAGE}\n`); return 2; }
  const base = apiBase();
  if (base !== API) stdout.write(`This run talks to a test stand-in at ${base}, not to Supabase. Paste no real token.\n`);
  stdout.write(`Make a Supabase access token at ${TOKEN_PAGE}, with a short expiry, and paste it here. Delete it on that page once every line says done.\n`);
  let token;
  try { token = await askHidden("Supabase access token: "); }
  catch (err) { stderr.write(`Stopped: ${err instanceof Error ? err.message : err}\n`); return 1; }
  if (!token) { stderr.write("No token was pasted. Run this again, and paste the token at the prompt.\n"); return 1; }
  const { code, lines } = await makeSettings(given, token, base);
  token = undefined;
  stdout.write(lines.map(line => `${line}\n`).join(""));
  return code;
}
