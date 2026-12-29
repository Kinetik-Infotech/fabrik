import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { brandLook, fontImport, movingLogoHtml, LOGO_CSS, pairOf, productName, stack } from "./lib/brand.mjs";
import { publishPage, WRANGLER } from "./sign-in-page.mjs";
import { DomainNotReady, ownDomain } from "./chat-domain.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SOURCE = resolve(HERE, "..", "public-agent");
export const chatFolder = (ref, home = homedir()) => join(home, ".config", "fabrik", "chat", ref);
export const chatProject = ref => `fabrik-chat-${ref}`;
export const widgetLine = (site, slug) => `<script src="${site}/widget.js" data-agent="${slug}" async></script>`;

const DEFAULTS = {
  fabrik: {
    tokens: {
      ink: ["#141414", "#f2f3f5"], paper: ["#f7f8fa", "#0e0f11"], muted: ["#5b6470", "#9aa1ab"],
      rule: ["rgba(20,20,20,.12)", "rgba(242,243,245,.14)"], accent: ["#141414", "#f2f3f5"],
    },
    fonts: {
      heading: { family: "Inter", google: true, fallback: ["Helvetica Neue", "Arial", "sans-serif"] },
      body: { family: "Inter", google: true, fallback: ["Helvetica Neue", "Arial", "sans-serif"] },
    },
  },
  beagle: {
    tokens: {
      ink: ["#1b2433", "#f6f1e7"], paper: ["#f6f1e7", "#111827"], muted: ["#545f70", "#b9c1cd"],
      rule: ["#d3d0c9", "#3a4150"], accent: ["#e3a82b", "#f0be4c"],
    },
    fonts: {
      heading: { family: "Fraunces", google: true, fallback: ["Georgia", "serif"] },
      body: { family: "Inter", google: true, fallback: ["Helvetica Neue", "Arial", "sans-serif"] },
    },
  },
};
const defaultsOf = project => DEFAULTS[project === "beagle" ? "beagle" : "fabrik"];

const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function luminance(hex) {
  let h = hex.slice(1);
  if (h.length === 3) h = [...h].map(c => c + c).join("");
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function onColour(hex) {
  const l = luminance(hex);
  return (l + 0.05) / (luminance("#111111") + 0.05) > 1.05 / (l + 0.05) ? "#111111" : "#ffffff";
}

const token = (brand, name, project) => pairOf(brand, name) ?? defaultsOf(project).tokens[name];

export function pictureSize(dataAddress) {
  let b;
  try { b = Buffer.from(String(dataAddress).slice(String(dataAddress).indexOf(",") + 1), "base64"); } catch { return null; }
  const at = (i, n) => i + n <= b.length;
  if (at(0, 24) && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (at(0, 10) && b.toString("latin1", 0, 3) === "GIF") return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (at(0, 30) && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
    const kind = b.toString("latin1", 12, 16);
    if (kind === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (kind === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === "VP8L") { const v = b.readUInt32LE(21); return { width: 1 + (v & 0x3fff), height: 1 + ((v >> 14) & 0x3fff) }; }
    return null;
  }
  if (at(0, 4) && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; at(i, 9);) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xff) { i += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

export function squarish(dataAddress) {
  const s = pictureSize(dataAddress);
  return !!s && s.width > 0 && s.height > 0 && Math.max(s.width, s.height) <= 1.25 * Math.min(s.width, s.height);
}

export function pageStyle(brand, project = "fabrik") {
  const own = defaultsOf(project).fonts;
  const fonts = { heading: brand?.fonts.heading ?? own.heading, body: brand?.fonts.body ?? own.body };
  const [ink, paper, muted, rule, accent] = ["ink", "paper", "muted", "rule", "accent"].map(n => token(brand, n, project));
  const pair = ([l, d]) => `light-dark(${l}, ${d})`;
  return `${fontImport({ fonts })}:root {
  color-scheme: light dark;
  --ink: ${pair(ink)}; --paper: ${pair(paper)}; --muted: ${pair(muted)}; --rule: ${pair(rule)};
  --accent: ${pair(accent)}; --on-accent: ${pair(accent.map(onColour))};
  --card: color-mix(in srgb, var(--paper) 92%, var(--ink)); --refused: light-dark(#b3261e, #ff8a80);
  --heading-font: ${stack(fonts.heading)}; --body-font: ${stack(fonts.body)};
}${brand?.logo?.dark ? `\n${LOGO_CSS.trimEnd()}` : ""}`;
}

const MENU = '<button class="menu" type="button" aria-expanded="false" aria-controls="agent-nav" aria-label="Menu">' +
  '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" d="M4 7h16M4 12h16M4 17h16"/></svg></button>';
const MENU_SCRIPT = `<script>(function () { var b = document.querySelector("header button.menu"), n = document.getElementById("agent-nav");
  if (!b || !n) return;
  b.parentNode.classList.add("has-menu");
  function set(open) { b.setAttribute("aria-expanded", String(open)); n.classList.toggle("open", open); }
  b.addEventListener("click", function () { set(b.getAttribute("aria-expanded") !== "true"); });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && b.getAttribute("aria-expanded") === "true") { var inside = b === document.activeElement || n.contains(document.activeElement); set(false); if (inside) b.focus(); } });
})();</script>`;

const SLUG = /^[a-z0-9-]{1,40}$/;
export const MOST_LINKED = 12;

const byText = (a, b) => a.localeCompare(b, "en", { sensitivity: "base", numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
const topicOf = a => String(a?.topic ?? "").replace(/\s+/g, " ").trim();
const greetingOf = a => String(a?.greeting ?? "").replace(/\r\n?/g, "\n").trim();
const questionsOf = a => (Array.isArray(a?.questions) ? a.questions : []).map(q => String(q ?? "").replace(/\s+/g, " ").trim()).filter(Boolean);
const escAttribute = v => String(v ?? "").replace(/[&"]/g, c => (c === "&" ? "&amp;" : "&quot;"));

export function topicGroups(agents) {
  const groups = new Map();
  for (const a of agents) {
    const topic = topicOf(a), key = topic.toLowerCase();
    if (!groups.has(key)) groups.set(key, { topic, agents: [], spellings: new Map() });
    const g = groups.get(key);
    g.agents.push(a);
    g.spellings.set(topic, (g.spellings.get(topic) ?? 0) + 1);
  }
  for (const g of groups.values()) {
    g.agents.sort((x, y) => byText(x.name, y.name) || byText(x.slug, y.slug));
    g.topic = [...g.spellings].sort(([s, n], [t, m]) => m - n || (s < t ? -1 : s > t ? 1 : 0))[0][0];
    delete g.spellings;
  }
  return [...groups.values()].sort((x, y) => (!x.topic) - (!y.topic) || byText(x.topic, y.topic));
}

export function mainAgent(agents) {
  const none = agents.filter(a => !topicOf(a));
  return none.length === 1 && none.length < agents.length ? none[0] : null;
}

export function buildChatPage({ brand, address, folder, agents, project = "fabrik" }) {
  if (!/^https?:\/\/[^\s"'<>]+$/.test(String(address))) throw new Error(`${address} is not the public-agent function's address.`);
  if (!Array.isArray(agents) || !agents.length) throw new Error("fabrik has no public agent yet, so there's no chat page to put up. Add an agent first.");
  for (const a of agents) if (!SLUG.test(String(a?.slug))) throw new Error(`${a?.slug} is not an agent's slug.`);
  const business = brand?.name?.trim() || "";
  const fill = (text, values) => text.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => values[k]);
  const template = readFileSync(join(SOURCE, "page.html"), "utf8");
  const drawn = (b, p) => {
    const look = brandLook(p);
    const shown = new Set([b?.name?.trim() || "", b?.logo?.alt ?? ""].map(n => n.trim().toLowerCase()).filter(Boolean));
    const icon = b?.logo?.icon, mark = icon || b?.logo?.src || (look.brand === "fabrik" ? "" : look.mark);
    return {
      style: pageStyle(b, p), logo: movingLogoHtml(b, "logo", p),
      heading: name => `<h1${b?.logo && shown.has(name.trim().toLowerCase()) ? ' class="in-logo"' : ""}>${esc(name)}</h1>`,
      icon: esc(icon || (squarish(b?.logo?.src) ? b.logo.src : look.mark)),
      marks: `${mark ? ` data-mark="${esc(mark)}"` : ""}${b?.logo?.dark && !icon ? ` data-mark-dark="${esc(b.logo.dark)}"` : ""}`,
      seen: (b?.logo?.src ? b.logo.alt?.trim() || b?.name?.trim() : look.product) || "Logo",
    };
  };
  const home = drawn(brand, project);
  const lookOf = a => a?.look === "fabrik" || a?.look === "beagle" ? drawn(null, a.look) : home;
  const groups = topicGroups(agents), topical = groups.some(g => g.topic), main = mainAgent(agents);
  const items = (list, kind = "agents") => `<ul class="${kind}">${list.map(a => `<li><a href="${a.slug}/"><strong>${esc(a.name)}</strong>` +
    `${a.purpose?.trim() ? `<span>${esc(a.purpose.trim())}</span>` : ""}</a></li>`).join("")}</ul>`;
  const list = !topical ? items(groups[0].agents) : `<div class="topics">${main ? items([main], "agents main") : ""}${groups
    .filter(g => g.topic || !main).map(g => `<section><h2>${esc(g.topic || "Other agents")}</h2>${items(g.agents)}</section>`).join("")}</div>`;
  const close = `<a class="close" href="${main ? `${main.slug}/` : "./"}"${main ? "" : " hidden"} aria-label="Close the list of agents">` +
    `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>Close</a>`;
  const logoTo = (d, href) => href ? `<a class="home" href="${href}" aria-label="${esc(d.seen)}: home">${d.logo}</a>` : d.logo;
  const slugs = JSON.stringify(agents.map(a => a.slug));
  const back = `<script>(function () { var from = new URLSearchParams(location.search).get("from"), close = document.querySelector("a.close");
  if (close && ${slugs}.indexOf(from) >= 0) { close.href = from + "/"; close.hidden = false; } })();</script>`;
  const root = fill(template, { TITLE: esc(business || "Ask a question"), HEADING: home.heading(business || "Ask a question"), STYLE: home.style, LOGO: logoTo(home, main && `${main.slug}/`), ICON: home.icon,
    NAV: agents.length > 1 ? close : "", MAIN: list, SCRIPT: agents.length > 1 ? back : "" });
  const [accent] = token(brand, "accent", project);
  const fallback = agents.some(a => a.slug === "chat") ? "chat" : "";
  const widget = fill(readFileSync(join(SOURCE, "widget.js"), "utf8"), { ACCENT: accent, ON_ACCENT: onColour(accent), AGENT: fallback });
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "index.html"), root);
  const groupOf = new Map(groups.flatMap(g => g.agents.map(a => [a.slug, g])));
  const nav = slug => {
    if (agents.length < 2) return "";
    const g = groupOf.get(slug), others = g.agents.filter(o => o.slug !== slug);
    const shown = others.length <= MOST_LINKED ? others : [];
    const label = g.topic ? `${esc(g.topic)}: other agents` : "Other agents";
    const home = main && main.slug !== slug ? `<a href="../${main.slug}/">Home</a>` : "";
    return MENU + `<nav id="agent-nav" aria-label="${label}">${home}<a href="../?from=${slug}">All agents</a>` +
      `${g.topic && shown.length ? `<span class="topic">${esc(g.topic)}</span>` : ""}${shown
        .map(o => `<a href="../${o.slug}/"${o.purpose?.trim() ? ` title="${esc(o.purpose.trim())}"` : ""}>${esc(o.name)}</a>`).join("")}</nav>${MENU_SCRIPT}`;
  };
  for (const a of agents) {
    const d = lookOf(a);
    mkdirSync(join(folder, a.slug), { mode: 0o700 });
    writeFileSync(join(folder, a.slug, "index.html"), fill(template, {
      TITLE: esc(business ? `${a.name} | ${business}` : a.name), HEADING: d.heading(a.name), STYLE: d.style, LOGO: logoTo(d, main && main.slug !== a.slug && `../${main.slug}/`), ICON: d.icon, NAV: nav(a.slug),
      MAIN: '<div id="fabrik-chat"></div>', SCRIPT: `<script src="../chat.js" data-address="${esc(address)}" data-agent="${a.slug}"${business ? ` data-business="${esc(business)}"` : ""}` +
        `${greetingOf(a) ? ` data-greeting="${escAttribute(greetingOf(a))}"` : ""}` +
        `${questionsOf(a).length ? ` data-questions="${escAttribute(JSON.stringify(questionsOf(a)))}"` : ""}${d.marks}></script>`,
    }));
  }
  writeFileSync(join(folder, "chat.js"), readFileSync(join(SOURCE, "chat.js")));
  writeFileSync(join(folder, "widget.js"), widget);
  return ["index.html", ...agents.map(a => `${a.slug}/index.html`), "chat.js", "widget.js"];
}

export async function chatPage({ ref, url, readBrand, readProjectBrand = async () => "fabrik", readAgents, savePage, domain }, { ask, say, wrangler = WRANGLER, home = homedir(), env = process.env, domains = {} } = {}) {
  let brand, agents, project;
  try { brand = await readBrand(); }
  catch (err) { throw new Error(`fabrik couldn't read the Brand record, so the chat page wasn't put up: ${err instanceof Error ? err.message : err}`); }
  try { agents = await readAgents(); }
  catch (err) { throw new Error(`fabrik couldn't read the public agents, so the chat page wasn't put up: ${err instanceof Error ? err.message : err}`); }
  try { project = (await readProjectBrand()) === "beagle" ? "beagle" : "fabrik"; } catch { project = "fabrik"; }
  const folder = chatFolder(ref, home);
  buildChatPage({ brand, address: `${url}/functions/v1/public-agent`, folder, agents, project });
  say(brand ? `Built ${agents.length === 1 ? "the chat page" : `${agents.length} chat pages`} in ${brand.name || "the business"}'s brand.`
    : `Built the chat pages in ${productName(project)}'s own look, since ${productName(project)} holds no Brand record.`);
  const put = await publishPage({ ref, name: chatProject(ref), folder, what: "chat page" }, { ask, say, wrangler, home, env });
  const site = await ownDomain({ ref, project: chatProject(ref), pagesHost: new URL(put.site).host, accountId: put.accountId, token: put.token, given: domain,
    folder, deploy: put.deploy },
    { ask, say, home, ...domains }).catch(err => {
    if (!(err instanceof DomainNotReady)) throw err;
    if (err.site) { say(err.message); return err.site; }
    say(`${err.message} Meanwhile the pages are at ${put.site}.`);
    return put.site;
  });
  try { await savePage(site); }
  catch (err) { say(`fabrik couldn't save the address for AGENTS.md: ${err instanceof Error ? err.message : err}. The agents can't give each other's addresses until chat-page runs again.`); }
  return { site, agents: agents.map(a => ({ slug: a.slug, name: a.name, page: `${site}/${a.slug}/`, widget: widgetLine(site, a.slug) })), folder };
}
