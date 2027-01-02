import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { brandLook, movingLogoHtml, productName } from "./lib/brand.mjs";
import { BOOKING, DomainNotReady, ownDomain } from "./chat-domain.mjs";
import { pageStyle, squarish } from "./chat-page.mjs";
import { publishPage, WRANGLER } from "./sign-in-page.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SOURCE = resolve(HERE, "..", "booking");
export const bookingFolder = (ref, home = homedir()) => join(home, ".config", "fabrik", "booking", ref);
export const bookingProject = BOOKING.project;

const SLUG = /^[a-z0-9-]{1,40}$/;
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const BODY = `<h1 id="title">{{NAME}}</h1><p class="intro" id="intro" hidden></p><p class="facts" id="facts"></p>
<p class="said" id="said" role="status">Loading the open times.</p>
<div class="pick" id="pick" hidden>
<section aria-labelledby="month"><div class="month"><button type="button" id="earlier" aria-label="Earlier month">&#8592;</button><h2 id="month" aria-live="polite"></h2><button type="button" id="later" aria-label="Later month">&#8594;</button></div><div class="grid" id="grid"></div></section>
<section aria-labelledby="day"><h2 id="day" tabindex="-1"></h2><div class="times" id="times"></div><p class="zone" id="zone"></p>
<div class="repeat" id="repeat" hidden><label><input type="checkbox" id="repeats"><span id="repeat-what">Repeat</span></label>
<div id="repeat-how" hidden><label>Every <select id="every">${Array.from({ length: 12 }, (_, i) => `<option>${i + 1}</option>`).join("")}</select> week(s)</label><label><select id="count">${Array.from({ length: 9 }, (_, i) => `<option${i === 2 ? " selected" : ""}>${i + 2}</option>`).join("")}</select> times</label><button type="button" id="repeat-add">Add</button></div></div>
<p class="zone" id="repeated" role="status" hidden></p></section>
</div>
<form id="form" hidden>
<section aria-labelledby="yours"><h2 id="yours" tabindex="-1">Your times</h2><ul class="chosen" id="chosen"></ul></section>
<label>Name<input name="name" autocomplete="name" maxlength="200" required></label>
<label>Email<input name="email" type="email" autocomplete="email" maxlength="320" required></label>
<label>Note <small>Optional</small><textarea name="note" maxlength="2000"></textarea></label>
<div class="company" aria-hidden="true"><input name="company" tabindex="-1" autocomplete="off" aria-label="Company"></div>
<div id="check"></div>
<button class="main" id="book">Book</button>
</form>
<div class="done" id="done" hidden><h2 id="done-title" tabindex="-1">Your time is booked</h2><ul class="chosen" id="done-times" hidden></ul><p id="done-when"></p><a class="main" id="file" download="booking.ics">Add to your calendar</a></div>`;

export function buildBookingPages({ brand, address, folder, pages, project = "fabrik" }) {
  if (!/^https?:\/\/[^\s"'<>]+$/.test(String(address))) throw new Error(`${address} is not the booking function's address.`);
  if (!Array.isArray(pages) || !pages.length) throw new Error("No booking page is turned on, so there's nothing to put up. Ask Claude to make one and turn it on first.");
  for (const p of pages) if (!SLUG.test(String(p?.slug))) throw new Error(`${p?.slug} is not a booking page's slug.`);
  const fill = (text, values) => text.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => values[k]);
  const template = readFileSync(join(SOURCE, "page.html"), "utf8");
  const business = brand?.name?.trim() || "", look = brandLook(project);
  const shown = new Set([business, brand?.logo?.alt ?? ""].map(n => n.trim().toLowerCase()).filter(Boolean));
  const common = {
    STYLE: pageStyle(brand, project), LOGO: movingLogoHtml(brand, "logo", project), ICON: esc(brand?.logo?.icon || (squarish(brand?.logo?.src) ? brand.logo.src : look.mark)),
    BUSINESS: business ? `<p${brand?.logo && shown.has(business.toLowerCase()) ? ' class="in-logo"' : ""}>${esc(business)}</p>` : "",
  };
  const titled = name => esc(business ? `${name} | ${business}` : name);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "index.html"), fill(template, { ...common, TITLE: titled("Book a time"), SCRIPT: "",
    MAIN: `<h1>Book a time</h1><ul class="pages">${pages.map(p => `<li><a href="${p.slug}/"><strong>${esc(p.title)}</strong><span>${Number(p.minutes)} minutes</span></a></li>`).join("")}</ul>` }));
  for (const p of pages) {
    mkdirSync(join(folder, p.slug), { mode: 0o700 });
    writeFileSync(join(folder, p.slug, "index.html"), fill(template, { ...common, TITLE: titled(p.title), MAIN: fill(BODY, { NAME: esc(p.title) }),
      SCRIPT: `<script src="../booking.js" data-address="${esc(address)}" data-page="${p.slug}"></script>` }));
  }
  writeFileSync(join(folder, "booking.js"), readFileSync(join(SOURCE, "booking.js")));
  return ["index.html", ...pages.map(p => `${p.slug}/index.html`), "booking.js"];
}

export async function bookingPage({ ref, url, readBrand, readProjectBrand = async () => "fabrik", readPages, saveAddress, domain, buildOnly = false }, { ask, say, wrangler = WRANGLER, home = homedir(), env = process.env, domains = {} } = {}) {
  const read = async (what, work) => {
    try { return await work(); }
    catch (err) { throw new Error(`fabrik couldn't read ${what}, so the booking pages weren't put up: ${err instanceof Error ? err.message : err}`); }
  };
  const brand = await read("the Brand record", readBrand);
  const pages = (await read("the booking pages", readPages)).filter(p => p.on);
  let project;
  try { project = (await readProjectBrand()) === "beagle" ? "beagle" : "fabrik"; } catch { project = "fabrik"; }
  const folder = bookingFolder(ref, home);
  buildBookingPages({ brand, address: `${url}/functions/v1/booking`, folder, pages, project });
  say(`Built ${pages.length === 1 ? "the booking page" : `${pages.length} booking pages`} in ${brand ? `${brand.name || "the business"}'s brand` : `${productName(project)}'s own look, since ${productName(project)} holds no Brand record`}.`);
  if (buildOnly) return { site: null, pages: pages.map(p => ({ slug: p.slug, title: p.title, page: join(folder, p.slug, "index.html") })), folder };
  const up = await publishPage({ ref, name: bookingProject(ref), folder, what: "booking pages" }, { ask, say, wrangler, home, env });
  const site = await ownDomain({ ref, project: bookingProject(ref), pagesHost: new URL(up.site).host, accountId: up.accountId, token: up.token, given: domain,
    folder, deploy: up.deploy, site: BOOKING }, { ask, say, home, ...domains }).catch(err => {
    if (!(err instanceof DomainNotReady)) throw err;
    if (err.site) { say(err.message); return err.site; }
    say(`${err.message} Meanwhile the pages are at ${up.site}.`);
    return up.site;
  });
  const put = pages.map(p => ({ slug: p.slug, title: p.title, page: `${site}/${p.slug}/` }));
  for (const p of put) {
    try { await saveAddress(p.slug, p.page); }
    catch (err) { say(`fabrik couldn't save the address of ${p.title}: ${err instanceof Error ? err.message : err}. Run booking-page again to save it.`); }
  }
  if (site === up.site) say(`Add ${new URL(site).host} to your Turnstile widget's hostnames in Cloudflare, or the pages' check won't load.`);
  return { site, pages: put, folder };
}
