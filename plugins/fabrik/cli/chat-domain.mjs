import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { promises as dns } from "node:dns";
import https from "node:https";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const API = "https://api.cloudflare.com/client/v4";
export const KEEP = "pages.dev";
export const CHAT = { kept: "chat", sub: "chat", it: "the chat", one: "a chat", pages: "chat pages", command: "chat-page", project: ref => `fabrik-chat-${ref}` };
export const BOOKING = { kept: "booking", sub: "book", it: "the booking page", one: "a booking page", pages: "booking pages", command: "booking-page", project: ref => `fabrik-booking-${ref}`, neverOn: CHAT, staysOnPages: true };
export const choiceFile = (ref, home = homedir(), site = CHAT) => join(home, ".config", "fabrik", site.kept, `${ref}.json`);
export const workerFolder = (ref, home = homedir(), site = CHAT) => join(home, ".config", "fabrik", site.kept, `${ref}-worker`);
export const COMPATIBILITY_DATE = "2026-11-01";

const HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const message = err => err instanceof Error ? err.message : String(err);
const bare = answer => String(answer ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
const enc = encodeURIComponent;

export function readChoice(ref, home = homedir(), site = CHAT) {
  try {
    const host = JSON.parse(readFileSync(choiceFile(ref, home, site), "utf8")).host;
    return host === null || (typeof host === "string" && HOST.test(host)) ? host : undefined;
  } catch { return undefined; }
}
export function keepChoice(ref, host, home = homedir(), site = CHAT) {
  const file = choiceFile(ref, home, site);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ host })}\n`, { mode: 0o600 });
}
const forgetChoice = (ref, home, site) => rmSync(choiceFile(ref, home, site), { force: true });

export function writeWorkerConfig({ ref, name, accountId, folder, home = homedir(), site = CHAT }) {
  const dir = workerFolder(ref, home, site);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "wrangler.json");
  const config = { name, ...(accountId ? { account_id: accountId } : {}), compatibility_date: COMPATIBILITY_DATE,
    workers_dev: false, preview_urls: false, assets: { directory: folder } };
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return file;
}

export class DomainNotReady extends Error {}

async function call(api, token, path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(`${api}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined });
  } catch (err) { return { ok: false, status: 0, errors: [{ message: `fabrik couldn't reach Cloudflare: ${message(err)}` }] }; }
  const got = await res.json().catch(() => ({}));
  return { ok: res.ok && got.success !== false, status: res.status, result: got.result, errors: Array.isArray(got.errors) ? got.errors : [], info: got.result_info };
}
const said = errors => errors.map(e => e.message).filter(Boolean).join(" ") || "nothing more";
const missing = got => got.status === 404 || got.errors.some(e => e.code === 8000021);

function cloudflare(api, token) {
  let key = token();
  return async (path, options) => {
    let got = await call(api, key, path, options);
    if (got.status === 401 || got.status === 403) { key = token(); got = await call(api, key, path, options); }
    return got;
  };
}

export async function listZones({ cf, accountId }) {
  const zones = [];
  for (let page = 1; ; page++) {
    const got = await cf(`/zones?account.id=${enc(accountId)}&per_page=50&page=${page}`);
    if (!got.ok) throw new Error(`Cloudflare didn't list your domains: ${said(got.errors)}`);
    zones.push(...(got.result ?? []).map(z => ({ name: String(z.name).toLowerCase(), type: z.type })));
    if (page >= (got.info?.total_pages ?? 1)) return zones;
  }
}

export const zoneOf = (host, zones) =>
  zones.filter(z => host.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0] ?? null;

const defaultIsDomain = host => dns.resolveSoa(host).then(() => true, () => false);

async function domainOf(host, zones, isDomain) {
  const zone = zoneOf(host, zones);
  if (zone) return zone.name;
  const labels = host.split(".");
  for (let i = 1; i < labels.length - 1; i++) {
    const above = labels.slice(i).join(".");
    if (await isDomain(above)) return above;
  }
  return labels.slice(1).join(".");
}

export async function checkHost(answer, zones, isDomain = defaultIsDomain, site = CHAT) {
  const host = bare(answer);
  if (!HOST.test(host)) return { problem: `${answer} is not an address such as ${site.sub}.example.com.` };
  if (zones.some(z => z.name === host) || await isDomain(host))
    return { problem: `fabrik puts ${site.it} on a subdomain, such as ${site.sub}.${host}, so your website at ${host} stays as it is.` };
  return { host };
}

async function askHost({ zones, pagesHost, ask, say, isDomain, site }) {
  zones.forEach((z, i) => say(`${i + 1}. ${z.name}`));
  for (;;) {
    const answer = (await ask(zones.length
      ? `Which domain is ${site.it} for? Type its number, or another domain. Press Return to keep ${pagesHost}: `
      : `Which domain is ${site.it} for, such as example.com? Press Return to keep ${pagesHost}: `)).trim().toLowerCase();
    if (!answer || answer === KEEP) return null;
    const n = Number(answer);
    const domain = Number.isInteger(n) ? zones[n - 1]?.name : bare(answer);
    if (!domain || !HOST.test(domain)) { say(`${answer} is not one of the numbers or a domain such as example.com.`); continue; }
    const parent = domain.slice(domain.indexOf(".") + 1);
    const isHost = !zones.some(z => z.name === domain) && (zoneOf(domain, zones) !== null
      || (parent.includes(".") && !await isDomain(domain) && await isDomain(parent)));
    if (isHost) {
      const checked = await checkHost(domain, zones, isDomain, site);
      if (checked.host) return checked.host;
      say(checked.problem);
      continue;
    }
    for (;;) {
      const sub = (await ask(`Which subdomain of ${domain}? Press Return for ${site.sub}: `)).trim().toLowerCase() || site.sub;
      if (!LABEL.test(sub)) { say(`${sub} is not a subdomain such as ${site.sub} or help.`); continue; }
      const checked = await checkHost(`${sub}.${domain}`, zones, isDomain, site);
      if (checked.host) return checked.host;
      say(checked.problem);
    }
  }
}

export async function dnsAnswers(host, target, onCloudflare, lookups = dns) {
  const cname = await lookups.resolveCname(host).catch(() => []);
  if (cname.some(c => c.toLowerCase().replace(/\.$/, "") === target)) return true;
  return onCloudflare && (await lookups.resolve4(host).catch(() => [])).length > 0;
}
const defaultOnCloudflare = domain => dns.resolveNs(domain)
  .then(ns => ns.length > 0 && ns.every(n => n.toLowerCase().endsWith(".ns.cloudflare.com")), () => false);

export async function cloudflareAddress(host, get = fetch) {
  try {
    const res = await get(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
      { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(10_000) });
    const body = await res.json();
    return (body.Answer ?? []).find(a => a.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(a.data))?.data ?? null;
  } catch { return null; }
}

export const reachWith = ({ address = cloudflareAddress, request = https.request, port = 443 } = {}) => async host => {
  const ip = await address(host);
  if (!ip) return false;
  return new Promise(done => {
    const req = request({
      host, servername: host, port, method: "HEAD", path: "/", timeout: 10_000,
      lookup: (_name, options, back) => options?.all ? back(null, [{ address: ip, family: 4 }]) : back(null, ip, 4),
    }, res => { res.resume(); done(res.statusCode >= 200 && res.statusCode < 300); });
    req.on("timeout", () => req.destroy());
    req.on("error", () => done(false));
    req.end();
  });
};
const defaultReach = reachWith();
const defaultPause = ms => new Promise(done => setTimeout(done, ms));
const turnstile = (host, pagesHost, site) =>
  `Add ${host} under Hostname management in the Turnstile widget, beside ${pagesHost}, or ${site.it} can't check visitors there.`;
const notFinished = (host, tries, every, it, site) => {
  const minutes = Math.max(1, Math.round(tries * every / 60_000));
  return new DomainNotReady(`Cloudflare hasn't finished setting up ${host} after ${minutes === 1 ? "a minute" : `${minutes} minutes`}. ` +
    `${it}Run ${site.command} again later, and it carries on from here.`);
};

export async function ownDomain({ ref, project, pagesHost, accountId, token, given, folder, deploy, site = CHAT }, {
  ask, say, home = homedir(), api = API, every = 10_000, tries = 90, pause = defaultPause, resolve = dnsAnswers,
  reach = defaultReach, isDomain = defaultIsDomain, onCloudflare = defaultOnCloudflare,
} = {}) {
  const cf = cloudflare(api, token);
  const zones = await listZones({ cf, accountId });
  let host;
  if (given !== undefined) {
    if (given.trim().toLowerCase() === KEEP) host = null;
    else {
      const checked = await checkHost(given, zones, isDomain, site);
      if (checked.problem) throw new Error(checked.problem);
      host = checked.host;
    }
  } else {
    host = readChoice(ref, home, site);
    if (host === undefined) {
      try { host = await askHost({ zones, pagesHost, ask, say, isDomain, site }); }
      catch (err) {
        throw new Error(`${message(err)} Name ${site.it}'s address with --domain, such as --domain ${site.sub}.${zones[0]?.name ?? "example.com"}, or --domain ${KEEP} to keep ${pagesHost}.`);
      }
    }
  }
  if (host === null) { keepChoice(ref, null, home, site); return `https://${pagesHost}`; }

  const domainsOf = name => `/accounts/${enc(accountId)}/pages/projects/${enc(name)}/domains`;
  if (site.neverOn) {
    const other = site.neverOn;
    const there = readChoice(ref, home, other) === host ? { ok: true } : await cf(`${domainsOf(other.project(ref))}/${enc(host)}`);
    if (there.ok) throw new Error(`${host} is the address of your ${other.pages}. Choose another address with --domain, such as --domain ${site.sub}.${host.slice(host.indexOf(".") + 1)}.`);
    if (!missing(there)) throw new DomainNotReady(`Cloudflare didn't say whether ${host} is on your ${other.pages}: ${said(there.errors)}`);
  }

  const refused = why => { forgetChoice(ref, home, site); return new DomainNotReady(why); };
  const zone = zoneOf(host, zones);
  const pages = domainsOf(project);
  const onPages = `${pages}/${enc(host)}`;
  let got = await cf(onPages);
  if (!got.ok && !missing(got)) throw new DomainNotReady(`Cloudflare didn't say whether ${host} is on your ${site.pages}: ${said(got.errors)}`);
  if (site.staysOnPages && got.ok && got.result?.status === "active") {
    const known = readChoice(ref, home, site) === host;
    keepChoice(ref, host, home, site);
    say(`${host} is ready.`);
    if (!known) say(turnstile(host, pagesHost, site));
    return `https://${host}`;
  }

  if (zone?.type === "full") {
    const released = got.ok;
    const putBack = async why => {
      if (released) {
        const back = await cf(pages, { method: "POST", body: { name: host } });
        if (back.ok) {
          keepChoice(ref, host, home, site);
          const err = new DomainNotReady(`${why} fabrik put ${host} back on your ${site.pages} on Pages, so ${site.it} stays up there.`);
          err.site = `https://${host}`;
          return err;
        }
      }
      return refused(why);
    };
    const name = host.slice(0, -(zone.name.length + 1));
    const record = `${host} already has a DNS record, so Cloudflare can't make the one ${site.it} needs. Delete the record named ${name} on Cloudflare's DNS page for ${zone.name}, https://dash.cloudflare.com/${accountId}/${zone.name}/dns/records.`;
    if (released) {
      got = await cf(onPages, { method: "DELETE" });
      if (!got.ok) throw new DomainNotReady(`Cloudflare didn't take ${host} off your ${site.pages} on Pages: ${said(got.errors)}`);
      say(`Took ${host} off your ${site.pages} on Pages, so the ${site.pages}' Worker can have it.`);
    }
    try { deploy(writeWorkerConfig({ ref, name: project, accountId, folder, home, site }), `your ${site.pages}' Worker`); }
    catch (err) { throw await putBack(message(err)); }
    const domains = `/accounts/${enc(accountId)}/workers/scripts/${enc(project)}/domains`;
    const origins = [{ hostname: host, zone_name: zone.name }];
    let held;
    for (;;) {
      got = await cf(`${domains}/changeset?replace_state=true`, { method: "POST", body: origins });
      if (!got.ok) throw await putBack(`Cloudflare didn't say whether ${host} can be your ${site.pages}' address: ${said(got.errors)}`);
      const change = got.result ?? {};
      const taken = (change.updated ?? []).find(d => d.modified);
      if (taken) {
        const other = taken.id ? await cf(`/accounts/${enc(accountId)}/workers/domains/${enc(taken.id)}`) : { ok: false };
        throw await putBack(`${host} is already the address of ${other.ok && other.result?.service ? `the Worker ${other.result.service}` : "another Worker"} on Cloudflare. Choose another address with --domain.`);
      }
      held = (change.updated ?? []).some(d => d.hostname === host);
      if (!(change.conflicting ?? []).length) break;
      if (released) throw await putBack(`${record} Then run ${site.command} again: ${site.it} is off line from when the record goes until then.`);
      keepChoice(ref, host, home, site);
      say(record);
      try { await ask(`Press Return once the record named ${name} is deleted: `); }
      catch { throw new DomainNotReady(`${host} still has its DNS record. Once it's deleted, run ${site.command} again.`); }
    }
    if (!held) {
      got = await cf(`${domains}/records`, { method: "PUT", body: { override_scope: true, override_existing_origin: false, override_existing_dns_record: false, origins } });
      if (!got.ok) throw await putBack(got.errors.some(e => e.code === 100117 || /externally managed DNS/i.test(e.message ?? ""))
        ? `${record} Then run ${site.command} again: ${site.it} is off line from when the record goes until then.`
        : `Cloudflare didn't make ${host} your ${site.pages}' address: ${said(got.errors)}`);
      say(`Cloudflare is making the DNS record and certificate for ${host}.`);
    }
    keepChoice(ref, host, home, site);
    for (let i = 0; i < tries; i++) {
      if (await reach(host)) {
        say(`${host} is ready.`);
        if (!held) say(turnstile(host, pagesHost, site));
        return `https://${host}`;
      }
      await pause(every);
    }
    throw notFinished(host, tries, every, "", site);
  }

  const domain = await domainOf(host, zones, isDomain);
  if (zones.length && await onCloudflare(domain))
    throw refused(`${domain}'s DNS is on another Cloudflare account. Cloudflare keeps ${site.it}'s address only on the account that holds its domain, so ${site.one} at ${host} would stop answering within minutes. Choose a domain on this account, or move ${domain} to this account first.`);
  const wasActive = got.ok && got.result?.status === "active";
  if (!got.ok) {
    got = await cf(pages, { method: "POST", body: { name: host } });
    if (!got.ok) throw refused(`Cloudflare didn't add ${host} to your ${site.pages}: ${said(got.errors)}`);
    say(`Added ${host} to your ${site.pages} on Cloudflare.`);
  }
  keepChoice(ref, host, home, site);
  const record = `Name ${host.slice(0, -(domain.length + 1))}, type CNAME, target ${pagesHost}`;
  say(zones.length
    ? `Your domain's DNS isn't on this Cloudflare account. Add this record where you manage the DNS of ${domain}: ${record}. fabrik waits for it.`
    : `fabrik can't see the domains on this Cloudflare account. If ${domain}'s DNS isn't on Cloudflare, add this record where you manage it: ${record}. fabrik waits for it.`);
  let seen = false, last = null, retried = false;
  for (let i = 0; i < tries; i++) {
    if (i > 0) got = await cf(onPages);
    const d = got.result ?? {};
    if (got.ok && d.status === "active") {
      say(`${host} is ready.`);
      if (!wasActive) say(turnstile(host, pagesHost, site));
      return `https://${host}`;
    }
    if (got.ok && ["error", "blocked", "deactivated"].includes(d.status)) {
      const why = d.validation_data?.error_message || d.verification_data?.error_message || `Cloudflare says ${d.status}.`;
      if (d.status === "error" && !retried) {
        retried = true;
        say(`Cloudflare says ${host} has an error: ${why} fabrik asks it to check again.`);
        got = await cf(onPages, { method: "PATCH" });
        last = null;
        await pause(every);
        continue;
      }
      throw refused(`Cloudflare couldn't set up ${host}: ${why}`);
    }
    if (got.ok && d.status !== last) { last = d.status; say(`Cloudflare is setting up ${host}: ${d.status}.`); }
    if (!seen && await resolve(host, pagesHost, false)) { seen = true; say(`fabrik sees the CNAME record for ${host}.`); }
    await pause(every);
  }
  throw notFinished(host, tries, every, `It says ${last ?? "nothing"}. `, site);
}
