// Made by plugins/fabrik/cards/make-card.ts from plugins/fabrik/cli/lib/brand.mjs. Run make-card.ts again; do not edit.
// The business's brand, as fabrik keeps it: one model record in General titled Brand. Its brand node's attributes hold
// the palette, six tokens each with a light and a dark value, the heading and body fonts, and the logo, a small copy as
// a data address, with a second copy for dark mode where the logo's own has dark text, a moving copy, an SVG, for a
// page's header, and a square icon for where the logo shows small. readBrand reads it as the signed-in person; brandOf keeps only the values that are a colour, a font's
// name or a picture's data address, so no value can carry markup or a style of its own into a page.
// printStyle dresses the printed pages and decks, and the chat page takes the palette, fonts and logo. No card takes the
// Brand record: every card keeps its project's own look, fabrik's or Beagle's, as BRANDS gives them. Where there is no
// Brand record, a printed page takes the project's look, with defaultPrintStyle. plugins/fabrik/cards/make-card.ts
// copies this file to the fabrik-apps connector as brand-core.mjs, whose brand.ts takes each brand's mark from it.

/** The palette's tokens. accent_text is the accent deepened for legible text on paper. */
export const TOKENS = ["ink", "paper", "muted", "rule", "accent", "accent_text"];
const COLOUR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const FONT = /^[A-Za-z0-9][A-Za-z0-9 -]{0,59}$/;
const GENERIC = new Set(["serif", "sans-serif", "monospace", "cursive", "system-ui", "ui-serif", "ui-sans-serif", "ui-monospace"]);
const PICTURE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
/** The longest logo copy a page takes, in characters of its data address: a picture 200 pixels across. */
export const MAX_LOGO = 300_000;
/** A moving logo: an SVG data address. A page shows it only through an <img>, where a browser runs none of its code. */
const MOVING = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/;
/** The longest moving logo a page takes, in characters of its data address. */
export const MAX_MOVING = 64_000;
/** What a moving logo may not hold, though an <img> would run none of it: code, other documents, outside addresses and
 * entities. Its own fragments, such as url(#clip), are allowed. */
const UNSAFE_SVG = /<script|<foreignObject|<iframe|<object|<embed|<image|<!ENTITY|<!DOCTYPE|\bon[a-z]+\s*=|javascript:|@import|(?:xlink:)?href\s*=\s*["'](?!#)|url\(\s*["']?(?!#)/i;
/** Whether it moves at all: then it must stand still for a visitor who asks for reduced motion. */
const MOVES = /@keyframes|<animate|<set\b/i;

/** How long a page waits for the brand before it takes its plain look. */
export const BRAND_WAIT_MS = 5000;

const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** A font's fallbacks: each a font's name or a generic family, ending in a generic one. */
function fallbackOf(text) {
  const names = String(text ?? "").split(",").map(n => n.trim()).filter(n => FONT.test(n));
  return names.some(n => GENERIC.has(n)) ? names : [...names, "sans-serif"];
}

/** Whether a value is a logo's copy a page may take: a PNG, JPEG, GIF or WebP data address of at most MAX_LOGO. */
const pictureOf = v => typeof v === "string" && v.length <= MAX_LOGO && PICTURE.test(v);

/** Whether a value is a moving logo a page may take: an SVG data address of at most MAX_MOVING, holding nothing
 * UNSAFE_SVG names, that stands still under prefers-reduced-motion where it moves. */
export function movingOf(v) {
  if (typeof v !== "string" || v.length > MAX_MOVING || !MOVING.test(v)) return false;
  let svg;
  try { svg = atob(v.slice(v.indexOf(",") + 1)); } catch { return false; }
  if (!/^\s*(?:<\?xml[^>]*\?>\s*)?<svg[\s>]/i.test(svg) || UNSAFE_SVG.test(svg)) return false;
  return !MOVES.test(svg) || /prefers-reduced-motion\s*:\s*reduce/i.test(svg);
}

/** The brand from fabrik_show_record's answer for the Brand record, or null where it holds nothing a page can use. */
export function brandOf(record) {
  const nodes = record?.payload?.graph?.nodes;
  const node = Array.isArray(nodes) ? nodes.find(n => n?.type === "brand") : null;
  const a = node?.attributes;
  if (!a || typeof a !== "object") return null;
  const palette = { light: {}, dark: {} };
  for (const mode of ["light", "dark"]) {
    for (const token of TOKENS) {
      const c = a.palette?.[mode]?.[token];
      if (typeof c === "string" && COLOUR.test(c.trim())) palette[mode][token] = c.trim().toLowerCase();
    }
  }
  const fonts = {};
  for (const role of ["heading", "body"]) {
    const f = a.fonts?.[role];
    if (typeof f?.family === "string" && FONT.test(f.family.trim())) fonts[role] = { family: f.family.trim(), google: f.source === "google", fallback: fallbackOf(f.fallback) };
  }
  const l = a.logo;
  const logo = pictureOf(l?.data_address)
    ? { src: l.data_address, alt: typeof l.alt === "string" && l.alt.trim() ? l.alt.trim() : String(node.label ?? "") } : null;
  // The dark-mode copy goes with the logo only: with no logo, there is nothing for it to stand in for.
  if (logo && pictureOf(l.dark?.data_address)) logo.dark = l.dark.data_address;
  // The moving copy goes with the logo only too. It turns itself light in dark mode, as the dark copy does.
  if (logo && movingOf(l.animated?.data_address)) logo.moving = l.animated.data_address;
  // The square icon goes with the logo only too. A chat page shows it as the tab's icon and beside each answer.
  if (logo && pictureOf(l.icon?.data_address)) logo.icon = l.icon.data_address;
  if (!Object.keys(palette.light).length && !Object.keys(palette.dark).length && !Object.keys(fonts).length && !logo) return null;
  return { name: String(node.label ?? ""), palette, fonts, logo };
}

/** A font's family and fallbacks as CSS gives them: a generic family as it is, and every font's name in quotes. */
export const stack = f => [`"${f.family}"`, ...f.fallback.map(n => GENERIC.has(n) ? n : `"${n}"`)].join(", ");
/** The brand's [light, dark] values of a token, each falling back on the other, or null where it gives neither. */
export const pairOf = (brand, token) => {
  const light = brand?.palette.light[token] ?? brand?.palette.dark[token], dark = brand?.palette.dark[token] ?? light;
  return light ? [light, dark] : null;
};
/** The @import of the brand's Google Fonts, or nothing. */
export function fontImport(brand) {
  const families = [...new Set(["heading", "body"].map(r => brand.fonts[r]).filter(f => f?.google).map(f => f.family))];
  return families.length ? `@import url("https://fonts.googleapis.com/css2?${families.map(f => `family=${f.replace(/ /g, "+")}:wght@400;600`).join("&")}&display=swap");\n` : "";
}
const declarations = pairs => pairs.filter(([, v]) => v).map(([k, v]) => `  ${k}: ${v};`).join("\n");

/** A printed page's or a deck's brand: paper, so the light palette whole, and the fonts. The print skill's report.css,
 * deck.css and A4 pages read these tokens. */
export function printStyle(brand) {
  const p = brand.palette.light;
  return `${fontImport(brand)}:root {\n${declarations([
    ["--ink", p.ink], ["--paper", p.paper], ["--muted", p.muted], ["--rule", p.rule], ["--accent", p.accent], ["--accent-text", p.accent_text],
    ["--heading-font", brand.fonts.heading && stack(brand.fonts.heading)], ["--body-font", brand.fonts.body && stack(brand.fonts.body)],
  ])}\n}\n`;
}

/** The brand's logo as an <img> of the class given, or nothing. It is the light logo always, as paper takes it. */
export const logoHtml = (brand, cls) => brand?.logo ? `<img class="${cls}" alt="${esc(brand.logo.alt)}" src="${brand.logo.src}">` : "";

/** The brand's logo for a page on screen, as <img> of the class given, or nothing. With a dark-mode copy it is
 * two: the light logo, then the dark one, hidden. LOGO_CSS on the page shows the one that fits the light or dark mode
 * the page is in. */
export const themedLogoHtml = (brand, cls) => brand?.logo?.dark
  ? `<img class="${cls}" data-scheme="light" alt="${esc(brand.logo.alt)}" src="${brand.logo.src}">` +
    `<img class="${cls}" data-scheme="dark" alt="${esc(brand.logo.alt)}" src="${brand.logo.dark}" hidden>`
  : logoHtml(brand, cls);

/** A page's style that shows its dark logo in dark mode and its light logo otherwise, for a page whose root is
 * color-scheme: light dark, so its palette's light-dark() follows the same mode. */
export const LOGO_CSS = `@media (prefers-color-scheme: dark) {
  img[data-scheme="light"] { display: none; }
  img[data-scheme="dark"] { display: inline; }
}
`;

/** fabrik's mark, the ink tile with its white f, as a data address. */
export const FABRIK_MARK = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0OCA0OCI+PHJlY3Qgd2lkdGg9IjQ4IiBoZWlnaHQ9IjQ4IiByeD0iMTEiIGZpbGw9IiMxNDE0MTQiLz48cGF0aCBkPSJNMjYuODcgMzUuNDhRMjYuODcgMzYuMDkgMjcuMDcgMzYuNDJRMjcuMjcgMzYuNzUgMjcuNzYgMzYuODFMMjkuODggMzcuMDlRMzAuMzcgMzcuMTQgMzAuNTggMzcuNDFRMzAuNzkgMzcuNjcgMzAuNzkgMzguMDVRMzAuNzkgMzkgMjkuNjQgMzlIMTcuNTlRMTcuMDggMzkgMTYuNzcgMzguNzZRMTYuNDYgMzguNTIgMTYuNDYgMzguMVExNi40NiAzNy43MSAxNi42NyAzNy40NlExNi44OSAzNy4yMiAxNy4zNiAzNy4wOEwxOC4xNSAzNi44N1ExOC43MSAzNi43IDE4LjkzIDM2LjRRMTkuMTQgMzYuMDkgMTkuMTQgMzUuNTVWMjMuNjdRMTkuMTQgMjMuMzMgMTguOTcgMjMuMDhRMTguNzkgMjIuODMgMTguMjkgMjIuNjNMMTcuMiAyMi4yM1ExNi41OCAyMS45NSAxNi4zNSAyMS42OVExNi4xMSAyMS40NCAxNi4xMSAyMS4xUTE2LjExIDIwLjczIDE2LjM5IDIwLjQ4UTE2LjY3IDIwLjI0IDE3LjI1IDIwLjI0SDIwLjU0TDE5LjE3IDIwLjgyVjIwLjNRMTkuMTcgMTkuODMgMTguODMgMTkuMzVRMTguNDggMTguODggMTguMDMgMTguM1ExNy41NyAxNy43MiAxNy4yMiAxNi45NFExNi44OCAxNi4xNSAxNi44OCAxNS4wNlExNi44OCAxMi4zIDE4LjkzIDEwLjY1UTIwLjk3IDkgMjQuNjcgOVEyNy4wNCA5IDI4LjY0IDkuNzRRMzAuMjUgMTAuNDcgMzEuMDcgMTEuNjlRMzEuODkgMTIuOSAzMS44OSAxNC4zM1EzMS44OSAxNS45MiAzMS4wMSAxNi43NFEzMC4xMyAxNy41NiAyOC43NSAxNy41NlEyNy4yMSAxNy41NiAyNi4yOCAxNi42M1EyNS4zNCAxNS43MSAyNS4zNCAxNC4xNVYxMi4zNVEyNS4zNCAxMS41IDI0Ljg5IDExLjFRMjQuNDMgMTAuNjkgMjMuNjcgMTAuNjlRMjIuNzMgMTAuNjkgMjIuMjUgMTEuMjhRMjEuNzYgMTEuODYgMjEuNzYgMTIuOTVRMjEuNzYgMTQuMDIgMjIuMjIgMTQuODhRMjIuNjggMTUuNzQgMjMuMzcgMTYuNDVRMjQuMDYgMTcuMTcgMjQuNzQgMTcuOFEyNS40MyAxOC40NCAyNS44OSAxOS4wN1EyNi4zNSAxOS42OSAyNi4zNSAyMC4zOFYyMS4yN0wyNS42MSAyMC4yNEgzMC4xMVEzMC42MiAyMC4yNCAzMC45MiAyMC40NVEzMS4yMSAyMC42NiAzMS4yMSAyMS4wNlEzMS4yMSAyMS42NyAzMC42MSAyMi4wOFEzMC4wMSAyMi40OSAyOC42NyAyMi40OUgyNi44N1oiIGZpbGw9IiNGRkZGRkYiLz48L3N2Zz4K";

/** Beagle's mark, the paw of brand/beagle.png at 64 pixels, as a data address. */
export const BEAGLE_MARK = "data:image/png;base64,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";

/** The two looks a fabrik project takes, by the brand fabrik_brand() gives: fabrik, for a business, and Beagle, for one
 * person's own life. Each gives the product's name a person reads, its mark, and the palette and fonts a printed page
 * takes where the business keeps no Brand record. fabrik's are fabrik.tech's near-monochrome look; Beagle's are cream,
 * navy and gold. */
export const BRANDS = Object.freeze({
  fabrik: Object.freeze({
    brand: "fabrik", product: "fabrik", mark: FABRIK_MARK,
    palette: { ink: "#141414", paper: "#f7f8fa", muted: "#5b6470", rule: "rgba(20,20,20,.12)", accent: "#141414", accent_text: "#141414" },
    fonts: { heading: "\"Inter\", system-ui, sans-serif", body: "\"Inter\", system-ui, sans-serif" },
  }),
  beagle: Object.freeze({
    brand: "beagle", product: "Beagle", mark: BEAGLE_MARK,
    palette: { ink: "#1b2433", paper: "#f6f1e7", muted: "#545f70", rule: "rgba(27,36,51,.18)", accent: "#e3a82b", accent_text: "#1b2433" },
    fonts: { heading: "\"Fraunces\", Georgia, serif", body: "system-ui, sans-serif" },
  }),
});

/** The brand's own look, by its name: fabrik's for any name that isn't beagle. */
export const brandLook = (name) => BRANDS[name === "beagle" ? "beagle" : "fabrik"];

/** The product's name a person reads, for a brand's name: Beagle or fabrik. */
export const productName = (name) => brandLook(name).product;

/** The brand's mark as an <img> of the class given: fabrik's f, or Beagle's paw for beagle. */
export const markHtml = (cls, name = "fabrik") => {
  const look = brandLook(name);
  return `<img class="${cls}" alt="${look.product}" src="${look.mark}">`;
};

/** A printed page's or a deck's look where the business keeps no Brand record: the project's brand's palette and fonts,
 * as printStyle gives a Brand record's. */
export function defaultPrintStyle(name) {
  const { palette: p, fonts } = brandLook(name);
  return `:root {\n${declarations([
    ["--ink", p.ink], ["--paper", p.paper], ["--muted", p.muted], ["--rule", p.rule], ["--accent", p.accent], ["--accent-text", p.accent_text],
    ["--heading-font", fonts.heading], ["--body-font", fonts.body],
  ])}\n}\n`;
}

/** The brand's logo for the screen where it has one, and the project's mark otherwise, as <img> of the class given. */
export const headLogoHtml = (brand, cls, name = "fabrik") => themedLogoHtml(brand, cls) || markHtml(cls, name);

/** A page's header logo: the brand's moving logo where it has one, as one <img>, and headLogoHtml's otherwise. */
export const movingLogoHtml = (brand, cls, name = "fabrik") => brand?.logo?.moving
  ? `<img class="${cls}" alt="${esc(brand.logo.alt)}" src="${brand.logo.moving}">` : headLogoHtml(brand, cls, name);

/** The value of work, or null where work fails or takes longer than ms. With strict, a failure or the wait running out
 * throws instead. The timer never keeps the process alive. */
async function within(ms, work, strict = false) {
  let timer;
  const late = new Promise((done, fail) => {
    timer = setTimeout(() => strict ? fail(new Error("fabrik didn't answer in time.")) : done(null), ms);
    if (typeof timer === "object") timer?.unref?.();
    else if (typeof Deno !== "undefined") Deno.unrefTimer?.(timer);
  });
  const done = Promise.resolve().then(work);
  try { return await Promise.race([strict ? done : done.catch(() => null), late]); } finally { clearTimeout(timer); }
}

/**
 * The Brand record in General, read with call(fn, args), which runs one fabrik function as the signed-in person and
 * gives its result or throws. The newest model record in General titled Brand, in any case, is the brand. With none, no
 * grant to read General, a refusal, or no answer within BRAND_WAIT_MS, there is no brand, and the page keeps its
 * plain look. With strict, a refusal or no answer in time throws, and null means fabrik holds no Brand record.
 *
 * cache, where it is given, is one person's own: it keeps General's scope and the Brand version last read, so a later
 * read with the same version in force makes two calls, and skips the record, whose logo is the bulk of it.
 */
export function readBrand(call, { cache = null, wait = BRAND_WAIT_MS, strict = false } = {}) {
  return within(wait, async () => {
    let general = cache?.general ?? null;
    if (!general) {
      let cursor = null;
      do {
        const page = await call("fabrik_get_scopes", { p_cursor: cursor, p_limit: 100 });
        general = (page?.items ?? []).find(s => s.code === "general") ?? null;
        cursor = page?.next_cursor ?? null;
      } while (cursor && !general);
      if (!general) return null;
      if (cache) cache.general = general;
    }
    // The title search matches any title holding the word, newest first, so each page is read until the Brand record.
    let hit = null, cursor = null;
    do {
      const found = await call("fabrik_find_records", { p_kind: "model", p_scope_id: general.scope_id, p_title: "Brand", p_cutoff: null, p_cursor: cursor, p_limit: 100 });
      hit = (found?.items ?? []).find(r => String(r.title ?? "").trim().toLowerCase() === "brand") ?? null;
      cursor = found?.next_cursor ?? null;
    } while (cursor && !hit);
    if (!hit) return null;
    if (cache?.version_id && cache.version_id === hit.version_id) return cache.brand;
    const brand = brandOf(await call("fabrik_show_record", { p_record: hit.record_id }));
    if (cache) Object.assign(cache, { version_id: hit.version_id, brand });
    return brand;
  }, strict);
}

/** The project's brand, beagle or fabrik, read with call(fn, args) as the signed-in person from fabrik_brand(). A
 * project that never set one, a project without the function, a refusal or no answer within wait is fabrik. */
export async function readProjectBrand(call, { wait = BRAND_WAIT_MS } = {}) {
  const got = await within(wait, () => call("fabrik_brand", {}));
  return got?.brand === "beagle" ? "beagle" : "fabrik";
}
