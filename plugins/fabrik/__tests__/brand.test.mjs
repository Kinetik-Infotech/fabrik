// The brand module's reads and styles, and the card kits' check that text in the brand's accent reads on the chat's
// background.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brandOf, BRANDS, defaultPrintStyle, FABRIK_MARK, fontImport, headLogoHtml, LOGO_CSS, logoHtml, MAX_LOGO, MAX_MOVING, movingLogoHtml, movingOf, printStyle, readBrand } from "../cli/lib/brand.mjs";
import { buildChatPage, pageStyle, pictureSize, squarish } from "../cli/chat-page.mjs";
import { createTools, pageLook } from "../cli/lib/pages.mjs";

const RECORD = JSON.parse(readFileSync(new URL("./widgets/brand-record.json", import.meta.url), "utf-8"));
const GENERAL = { scope_id: "0b6c1f5e-0000-4000-8000-0000000000aa", code: "general" };

/** A fake fabrik: General, then pages of model records whose titles hold the word, the Brand record on the page given. */
function fabrikWith({ brandOnPage = 1, pages = 1, version = RECORD.version_id } = {}) {
  const calls = [];
  const call = async (fn, args) => {
    calls.push(fn);
    if (fn === "fabrik_get_scopes") return { items: [GENERAL], next_cursor: null };
    if (fn === "fabrik_find_records") {
      const page = args.p_cursor === null ? 1 : args.p_cursor;
      const items = Array.from({ length: 100 }, (_, i) => ({ record_id: `r${page}-${i}`, title: `Brand review ${page}-${i}`, version_id: `v${page}-${i}` }));
      if (page === brandOnPage) items[50] = { record_id: RECORD.record_id, title: "Brand", version_id: version };
      return { items, next_cursor: page < pages ? page + 1 : null };
    }
    if (fn === "fabrik_show_record") return RECORD;
    throw new Error(`no ${fn}`);
  };
  return { call, calls };
}

test("readBrand reads each page of title matches until the Brand record, past the first 100", async () => {
  const { call } = fabrikWith({ brandOnPage: 2, pages: 3 });
  const brand = await readBrand(call);
  assert.equal(brand?.name, "Smith Joinery");
});

test("readBrand gives no brand, soon, where fabrik never answers", async () => {
  const started = Date.now();
  const brand = await readBrand(() => new Promise(() => {}), { wait: 100 });
  assert.equal(brand, null);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test("strict, readBrand throws where fabrik refuses or never answers, and gives null only where there is no Brand record", async () => {
  await assert.rejects(readBrand(() => Promise.reject(new Error("refused")), { strict: true }), /refused/);
  await assert.rejects(readBrand(() => new Promise(() => {}), { wait: 100, strict: true }), /in time/);
  const none = await readBrand(async fn => fn === "fabrik_get_scopes" ? { items: [{ code: "general", scope_id: "g" }] } : { items: [] }, { strict: true });
  assert.equal(none, null);
});

test("with a person's cache, a second read of the same version skips General and the record, and a new version reads it", async () => {
  const cache = {};
  const first = fabrikWith();
  await readBrand(first.call, { cache });
  assert.deepEqual(first.calls, ["fabrik_get_scopes", "fabrik_find_records", "fabrik_show_record"]);
  const again = fabrikWith();
  assert.equal((await readBrand(again.call, { cache }))?.name, "Smith Joinery");
  assert.deepEqual(again.calls, ["fabrik_find_records"]);
  const changed = fabrikWith({ version: "another-version" });
  await readBrand(changed.call, { cache });
  assert.deepEqual(changed.calls, ["fabrik_find_records", "fabrik_show_record"]);
});

test("a font's fallbacks are each quoted, so a name starting with a digit keeps the stack valid", () => {
  const brand = brandOf({ payload: { graph: { nodes: [{ type: "brand", label: "X", attributes: { fonts: { body: { family: "Inter", fallback: "3Dumb, Arial, serif" } } } }] } } });
  assert.match(printStyle(brand), /--body-font: "Inter", "3Dumb", "Arial", serif;/);
});

test("a deck's title slide takes the logo whatever the order of its class's names", async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-brand-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(join(work, "deck.html"), '<!doctype html><html><head><title>Deck</title></head><body><section class="title slide"><h1>Harbour</h1></section>' +
    '<section class="slide"><footer class="x band"><span>2026</span></footer></section><section class="subtitle slide"></section></body></html>');
  const tools = createTools({ agentFolder: work, readBrand: async () => brandOf(RECORD) });
  const made = JSON.parse((await tools.callTool("embed_pictures", { page_file: join(work, "deck.html"), new_file: join(work, "deck-print.html"), style: "deck" })).content[0].text);
  assert.equal(made.look, "brand", JSON.stringify(made));
  const html = readFileSync(join(work, "deck-print.html"), "utf-8");
  assert.match(html, /<section class="title slide">\n<img class="brand-logo"/);
  assert.match(html, /<footer class="x band"><img class="brand-logo"/);
  assert.match(html, /<section class="subtitle slide"><\/section>/, "subtitle is not title");
});

// ---- The dark-mode logo ----

const ATTRIBUTES = RECORD.payload.graph.nodes[0].attributes;
const DARK = "data:image/png;base64,ZGFyaw==";
/** The Brand record with its logo's attributes changed as given. */
const withLogo = logo => ({ ...RECORD, payload: { ...RECORD.payload, graph: { ...RECORD.payload.graph, nodes: [{ ...RECORD.payload.graph.nodes[0], attributes: { ...ATTRIBUTES, logo } }] } } });
const DARK_RECORD = withLogo({ ...ATTRIBUTES.logo, dark: { path: "brand/logo-dark.png", data_address: DARK } });

test("brandOf takes a dark-mode logo by the logo's own rules, and only beside a logo", () => {
  assert.equal(brandOf(DARK_RECORD).logo.dark, DARK);
  assert.equal(brandOf(RECORD).logo.dark, undefined, "a brand with no dark-mode logo has none");
  for (const data_address of ["data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "javascript:alert(1)", `data:image/png;base64,${"A".repeat(MAX_LOGO)}`, 7]) {
    const brand = brandOf(withLogo({ ...ATTRIBUTES.logo, dark: { path: "brand/logo-dark.png", data_address } }));
    assert.equal(brand.logo.dark, undefined, `${String(data_address).slice(0, 30)} is no dark-mode logo`);
    assert.ok(brand.logo.src, "the logo stays");
  }
  const alone = brandOf(withLogo({ dark: { path: "brand/logo-dark.png", data_address: DARK } }));
  assert.equal(alone.logo, null, "with no logo, the dark-mode copy is left out");
});

// ---- The square icon ----

const ICON = "data:image/png;base64,aWNvbg==";
const ICON_RECORD = withLogo({ ...ATTRIBUTES.logo, icon: { path: "brand/icon.png", data_address: ICON } });
const ICON_DARK_RECORD = withLogo({ ...ATTRIBUTES.logo, icon: { path: "brand/icon.png", data_address: ICON }, dark: { path: "brand/logo-dark.png", data_address: DARK } });

test("brandOf takes a square icon by the logo's own rules, and only beside a logo", () => {
  assert.equal(brandOf(ICON_RECORD).logo.icon, ICON);
  assert.equal(brandOf(RECORD).logo.icon, undefined, "a brand with no icon has none");
  for (const data_address of ["data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", "javascript:alert(1)", `data:image/png;base64,${"A".repeat(MAX_LOGO)}`, 7]) {
    const brand = brandOf(withLogo({ ...ATTRIBUTES.logo, icon: { path: "brand/icon.png", data_address } }));
    assert.equal(brand.logo.icon, undefined, `${String(data_address).slice(0, 30)} is no icon`);
    assert.ok(brand.logo.src, "the logo stays");
  }
  assert.equal(brandOf(withLogo({ icon: { path: "brand/icon.png", data_address: ICON } })).logo, null, "with no logo, the icon is left out");
});

/** A PNG's data address of the size given, its pixels left out: a page's checks read only its header. */
const png = (width, height) => {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(0x89504e47, 0); head.writeUInt32BE(0x0d0a1a0a, 4); head.writeUInt32BE(13, 8); head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(width, 16); head.writeUInt32BE(height, 20);
  return `data:image/png;base64,${head.toString("base64")}`;
};
const WIDE = png(200, 48);

test("a chat page's tab shows the icon, or a logo about as tall as it is wide, and the look's mark in place of a wide logo", t => {
  const work = mkdtempSync(join(tmpdir(), "fabrik-chat-icon-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const agents = [{ slug: "help", name: "Help", purpose: "" }, { slug: "sales", name: "Sales", purpose: "" }];
  const wide = { ...ATTRIBUTES.logo, data_address: WIDE }, icon = { path: "brand/icon.png", data_address: ICON };
  for (const [name, logo, tab] of [["square logo", ATTRIBUTES.logo, ATTRIBUTES.logo.data_address], ["nearly square logo", { ...ATTRIBUTES.logo, data_address: png(120, 100) }, png(120, 100)],
    ["wide logo", wide, FABRIK_MARK], ["wide logo and icon", { ...wide, icon }, ICON]]) {
    const brand = brandOf(withLogo(logo));
    buildChatPage({ brand, address: "https://x.example/functions/v1/public-agent", folder: join(work, name), agents });
    for (const file of ["index.html", "help/index.html"]) {
      const html = readFileSync(join(work, name, file), "utf-8");
      assert.ok(html.includes(`<link rel="icon" href="${tab}">`), `${name} ${file}`);
      assert.ok(html.includes(`<img class="logo" alt="Smith Joinery" src="${brand.logo.src}">`), `${name} ${file}: the header shows the logo`);
    }
  }
  // Beagle's look puts its own paw in place of a wide logo.
  buildChatPage({ brand: brandOf(withLogo(wide)), project: "beagle", address: "https://x.example/functions/v1/public-agent", folder: join(work, "beagle"), agents });
  assert.ok(readFileSync(join(work, "beagle", "index.html"), "utf-8").includes(`<link rel="icon" href="${BRANDS.beagle.mark}">`));
});

test("pictureSize reads a PNG's, GIF's, JPEG's and WebP's width and height from its header, and none from anything else", () => {
  assert.deepEqual(pictureSize(WIDE), { width: 200, height: 48 });
  const gif = Buffer.from("GIF89a\xc8\x00\x30\x00", "latin1");
  assert.deepEqual(pictureSize(`data:image/gif;base64,${gif.toString("base64")}`), { width: 200, height: 48 });
  // A JPEG: its start, a comment segment, then its frame, 48 tall and 200 wide.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x04, 0x61, 0x62, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x30, 0x00, 0xc8, 0x03]);
  assert.deepEqual(pictureSize(`data:image/jpeg;base64,${jpeg.toString("base64")}`), { width: 200, height: 48 });
  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "latin1"); webp.write("WEBPVP8X", 8, "latin1"); webp.writeUIntLE(199, 24, 3); webp.writeUIntLE(47, 27, 3);
  assert.deepEqual(pictureSize(`data:image/webp;base64,${webp.toString("base64")}`), { width: 200, height: 48 });
  for (const v of [ICON, "data:image/png;base64,", "", undefined]) assert.equal(pictureSize(v), null, String(v));
  assert.equal(squarish(WIDE), false);
  assert.equal(squarish(png(100, 125)), true);
  assert.equal(squarish(png(100, 126)), false);
  assert.equal(squarish(ICON), false, "a picture whose size can't be read is not square");
});

test("a card's header takes both logos, the dark one hidden, while paper takes the light logo only", () => {
  const brand = brandOf(DARK_RECORD);
  const head = headLogoHtml(brand, "fk-logo");
  assert.match(head, /^<img class="fk-logo" data-scheme="light" alt="[^"]*" src="data:image\/png;base64,[^"]+"><img class="fk-logo" data-scheme="dark" alt="[^"]*" src="data:image\/png;base64,ZGFyaw==" hidden>$/);
  assert.equal(logoHtml(brand, "brand-logo"), `<img class="brand-logo" alt="${brand.logo.alt}" src="${brand.logo.src}">`);
  assert.doesNotMatch(headLogoHtml(brandOf(RECORD), "fk-logo"), /data-scheme/, "with no dark-mode logo, one <img> as before");
});

test("a deck takes the light logo, even where the brand has a dark-mode one", async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-brand-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(join(work, "deck.html"), '<!doctype html><html><head><title>Deck</title></head><body><section class="slide title"><h1>Harbour</h1></section></body></html>');
  const tools = createTools({ agentFolder: work, readBrand: async () => brandOf(DARK_RECORD) });
  await tools.callTool("embed_pictures", { page_file: join(work, "deck.html"), new_file: join(work, "deck-print.html"), style: "deck" });
  const html = readFileSync(join(work, "deck-print.html"), "utf-8");
  assert.match(html, /<img class="brand-logo"/);
  assert.doesNotMatch(html, /ZGFyaw==|data-scheme/);
});

test("a chat page's style shows the dark-mode logo in dark mode only where the brand has one", () => {
  assert.ok(pageStyle(brandOf(DARK_RECORD)).includes(LOGO_CSS.trim()));
  assert.ok(!pageStyle(brandOf(RECORD)).includes("data-scheme"));
  assert.ok(!pageStyle(null).includes("data-scheme"));
});

/** The Chromium browser the print skill finds, or null. */
function chromium() {
  const check = fileURLToPath(new URL("../pages/board/", import.meta.url));
  const ran = spawnSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(check)}); import page_check; print(page_check.browser() or "")`], { encoding: "utf-8" });
  return ran.status === 0 && ran.stdout.trim() ? ran.stdout.trim() : null;
}
const BROWSER = chromium();

/** What legibleAccent, from fabrik's cards' kit, leaves the accent text as, on a background, in the browser. */
function accentAfterCheck(background, accentText) {
  const kit = readFileSync(new URL("../cards/kit.html", import.meta.url), "utf-8");
  const fn = kit.match(/\nfunction legibleAccent\(el, prop, fallback\) \{\n[\s\S]*?\n\}\n/)[0];
  const work = mkdtempSync(join(tmpdir(), "fabrik-brand-"));
  const page = join(work, "page.html");
  writeFileSync(page, `<!doctype html><html><head><style>:root { --color-background-primary: ${background}; --fg: rgb(1, 2, 3); --fk-accent-text: ${accentText}; }</style></head>` +
    `<body><p id="out"></p><script>${fn}legibleAccent(document.documentElement, "--fk-accent-text", "var(--fg)");` +
    `var s = document.createElement("span"); s.style.color = "var(--fk-accent-text)"; document.body.appendChild(s);` +
    `document.getElementById("out").textContent = "[" + getComputedStyle(s).color + "]";</script></body></html>`);
  try {
    // No copy of Chrome left in the temporary folder: Chrome on macOS removes that copy only when it quits by itself.
    // Past its time, spawnSync sends SIGTERM and waits for Chrome to end. Under load Chrome can end with status 2
    // after writing the page, so the page is read whatever the status.
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", "--dump-dom", `file://${page}`], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    const found = (ran.stdout ?? "").match(/<p id="out">\[([^\]]*)\]<\/p>/);
    assert.ok(found, `Chrome wrote no page: status ${ran.status}, signal ${ran.signal}, ${ran.error ?? ""} ${(ran.stderr ?? "").slice(-500)}`);
    return found[1];
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("text in the brand's accent that reads on the chat's background keeps the accent", { skip: !BROWSER }, () => {
  assert.equal(accentAfterCheck("#ffffff", "#1f6b41"), "rgb(31, 107, 65)");
});

test("text in the brand's accent that does not read on the chat's background takes the chat's own text colour", { skip: !BROWSER }, () => {
  // The light accent_text, darkened for white paper, on a dark chat: 2.9 to 1.
  assert.equal(accentAfterCheck("#262624", "#1f6b41"), "rgb(1, 2, 3)");
});

/** Which logos each page shows in the browser, with the computer in light or dark mode, in one run of Chrome: for each
 * page, its <img>s of the class given, each as its data-scheme or "one" where it has none, only those the page shows. */
function logosOnPages(pages, mode) {
  const work = mkdtempSync(join(tmpdir(), "fabrik-brand-"));
  const page = join(work, "page.html");
  const frames = pages.map(({ html }, n) => `<iframe id="f${n}" srcdoc="${html.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></iframe>`).join("");
  const classes = JSON.stringify(pages.map(p => p.cls));
  writeFileSync(page, `<!doctype html><html><body>${frames}<p id="out"></p><script>window.onload = function () {` +
    `document.getElementById("out").textContent = "[" + ${classes}.map(function (cls, n) { var d = document.getElementById("f" + n).contentDocument;` +
    `return Array.prototype.filter.call(d.querySelectorAll("img." + cls), function (i) { return d.defaultView.getComputedStyle(i).display !== "none"; })` +
    `.map(function (i) { return i.getAttribute("data-scheme") || "one"; }).join(","); }).join("|") + "]"; };</script></body></html>`);
  try {
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", `--blink-settings=preferredColorScheme=${mode === "dark" ? 0 : 1}`, "--virtual-time-budget=5000", "--dump-dom", `file://${page}`],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    const found = (ran.stdout ?? "").match(/<p id="out">\[([^\]]*)\]<\/p>/);
    assert.ok(found, `Chrome wrote no page: status ${ran.status}, signal ${ran.signal}, ${ran.error ?? ""} ${(ran.stderr ?? "").slice(-500)}`);
    return found[1].split("|");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("the chat page shows the dark-mode logo in dark mode only, and a brand without one shows its logo in both", { skip: !BROWSER }, async t => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-brand-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const pages = [];
  for (const record of [DARK_RECORD, RECORD]) {
    const brand = brandOf(record), folder = join(work, `chat-${pages.length}`);
    buildChatPage({ brand, address: "https://x.example/functions/v1/public-agent", folder, agents: [{ slug: "help", name: "Help", purpose: "" }] });
    pages.push({ html: readFileSync(join(folder, "index.html"), "utf-8"), cls: "logo" });
  }
  assert.deepEqual(logosOnPages(pages, "light"), ["light", "one"]);
  assert.deepEqual(logosOnPages(pages, "dark"), ["dark", "one"]);
});

test("a chat page hides a heading that is the business's own name beside its logo, and shows every other heading", t => {
  const work = mkdtempSync(join(tmpdir(), "fabrik-chat-heading-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const agents = [{ slug: "joinery", name: "smith JOINERY", purpose: "" }, { slug: "help", name: "Help", purpose: "" }];
  const headings = (brand, folder) => {
    buildChatPage({ brand, address: "https://x.example/functions/v1/public-agent", folder, agents });
    return ["index.html", "joinery/index.html", "help/index.html"].map(f => readFileSync(join(folder, f), "utf-8").match(/<h1[^>]*>[^<]*<\/h1>/)[0]);
  };
  assert.deepEqual(headings(brandOf(RECORD), join(work, "logo")),
    ['<h1 class="in-logo">Smith Joinery</h1>', '<h1 class="in-logo">smith JOINERY</h1>', "<h1>Help</h1>"]);
  const alt = { ...brandOf(RECORD), logo: { ...brandOf(RECORD).logo, alt: "Smith & Sons" } };
  buildChatPage({ brand: alt, address: "https://x.example/functions/v1/public-agent", folder: join(work, "alt"), agents: [{ slug: "sons", name: "smith & sons", purpose: "" }] });
  assert.equal(readFileSync(join(work, "alt", "sons", "index.html"), "utf-8").match(/<h1[^>]*>[^<]*<\/h1>/)[0], '<h1 class="in-logo">smith &amp; sons</h1>');
  const plain = { ...brandOf(RECORD), logo: null };
  assert.deepEqual(headings(plain, join(work, "plain")), ["<h1>Smith Joinery</h1>", "<h1>smith JOINERY</h1>", "<h1>Help</h1>"]);
});

/** The mark an agent page's chat box shows beside an answer, with the computer in light or dark mode: "light" or "dark"
 * for the brand's logo of that name, "one" for the logo of a brand with no dark-mode copy, "icon" for the brand's square
 * icon, or "fabrik" for fabrik's mark. */
function answerMark(brand, mode) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-mark-")));
  try {
    buildChatPage({ brand, address: "http://127.0.0.1:9/functions/v1/public-agent", folder: join(work, "site"), agents: [{ slug: "help", name: "Help", purpose: "" }] });
    const page = join(work, "site", "help", "check.html");
    const marks = JSON.stringify({ light: brand?.logo?.dark ? brand.logo.src : null, dark: brand?.logo?.dark ?? null, one: brand?.logo?.dark ? null : brand?.logo?.src ?? null,
      icon: brand?.logo?.icon ?? null, fabrik: FABRIK_MARK });
    writeFileSync(page, readFileSync(join(work, "site", "help", "index.html"), "utf-8").replace("</body>", `<p id="out"></p><script>(function () {
  var li = document.createElement("li"); li.className = "a"; document.querySelector(".fabrik-chat ol").appendChild(li);
  var shown = getComputedStyle(li, "::before").backgroundImage, marks = ${marks};
  document.getElementById("out").textContent = "[" + Object.keys(marks).filter(function (k) { return marks[k] && shown === 'url("' + marks[k] + '")'; }).join(",") + "]";
})();</script></body>`));
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", `--blink-settings=preferredColorScheme=${mode === "dark" ? 0 : 1}`, "--virtual-time-budget=3000", "--dump-dom", `file://${page}`],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    const found = (ran.stdout ?? "").match(/<p id="out">\[([^\]]*)\]<\/p>/);
    assert.ok(found, `Chrome wrote no page: status ${ran.status}, signal ${ran.signal}, ${ran.error ?? ""} ${(ran.stderr ?? "").slice(-500)}`);
    return found[1];
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("an agent page's script tag gives the brand's logo and its dark-mode copy as the answers' mark, and none without a logo", t => {
  const work = mkdtempSync(join(tmpdir(), "fabrik-chat-mark-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const tag = (brand, name) => {
    buildChatPage({ brand, address: "https://x.example/functions/v1/public-agent", folder: join(work, name), agents: [{ slug: "help", name: "Help", purpose: "" }] });
    return readFileSync(join(work, name, "help", "index.html"), "utf-8").match(/<script src="\.\.\/chat\.js"[^>]*>/)[0];
  };
  const dark = brandOf(DARK_RECORD), one = brandOf(RECORD);
  assert.ok(tag(dark, "dark").endsWith(` data-mark="${dark.logo.src}" data-mark-dark="${dark.logo.dark}">`));
  assert.ok(tag(one, "one").endsWith(` data-mark="${one.logo.src}">`));
  assert.ok(!/data-mark/.test(tag({ ...one, logo: null }, "plain")));
  assert.ok(!/data-mark/.test(tag(null, "none")));
  // A brand's icon is the mark in both modes, so the dark-mode logo is no mark.
  assert.ok(tag(brandOf(ICON_DARK_RECORD), "icon").endsWith(` data-mark="${ICON}">`));
});

test("each answer shows the brand's logo, its dark-mode copy in dark mode, and fabrik's mark only where the brand has no logo", { skip: !BROWSER }, () => {
  const dark = brandOf(DARK_RECORD), one = brandOf(RECORD);
  assert.deepEqual(["light", "dark"].map(mode => answerMark(dark, mode)), ["light", "dark"]);
  assert.deepEqual(["light", "dark"].map(mode => answerMark(one, mode)), ["one", "one"]);
  assert.deepEqual(["light", "dark"].map(mode => answerMark(null, mode)), ["fabrik", "fabrik"]);
  assert.equal(answerMark({ ...one, logo: null }, "light"), "fabrik");
});

test("with a square icon, each answer shows it in light and dark mode, in place of the logo and its dark-mode copy", { skip: !BROWSER }, () => {
  assert.deepEqual(["light", "dark"].map(mode => answerMark(brandOf(ICON_RECORD), mode)), ["icon", "icon"]);
  assert.deepEqual(["light", "dark"].map(mode => answerMark(brandOf(ICON_DARK_RECORD), mode)), ["icon", "icon"]);
});

/** What an agent page's header does in the browser at the window width given: whether the menu button and the nav show,
 * and the button's aria-expanded, first as loaded, then after a click on the button, then after Escape, and whether the
 * button has the focus then. Last, with the menu open again and the focus in the chat box, the same after Escape, and
 * whether the chat box keeps the focus. */
function menuAt(width) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-menu-")));
  try {
    const agents = [{ slug: "main", name: "Ask us", purpose: "" }, { slug: "ethics", name: "Behavioural science ethics", purpose: "", topic: "Behavioural science" },
      { slug: "nudges", name: "Nudges", purpose: "", topic: "Behavioural science" }, { slug: "trials", name: "Trials", purpose: "", topic: "Behavioural science" }];
    buildChatPage({ brand: brandOf(RECORD), address: "http://127.0.0.1:9/functions/v1/public-agent", folder: join(work, "site"), agents });
    const page = join(work, "site", "ethics", "check.html");
    writeFileSync(page, readFileSync(join(work, "site", "ethics", "index.html"), "utf-8").replace("</body>", `<p id="out"></p><script>(function () {
  var b = document.querySelector("header button.menu"), n = document.getElementById("agent-nav");
  function state() { return [getComputedStyle(b).display !== "none" ? "button" : "-", getComputedStyle(n).display !== "none" ? "nav" : "-", b.getAttribute("aria-expanded")].join(" "); }
  var seen = [state()]; b.focus(); b.click(); seen.push(state());
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); seen.push(state(), document.activeElement === b ? "focus" : "no focus");
  var box = document.querySelector("input[type=text]"); b.click(); box.focus();
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); seen.push(state(), document.activeElement === box ? "box keeps focus" : "box lost focus");
  document.getElementById("out").textContent = "[" + seen.join("|") + "]";
})();</script></body>`));
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", `--window-size=${width},800`, "--virtual-time-budget=3000", "--dump-dom", `file://${page}`],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    const found = (ran.stdout ?? "").match(/<p id="out">\[([^\]]*)\]<\/p>/);
    assert.ok(found, `Chrome wrote no page: status ${ran.status}, signal ${ran.signal}, ${ran.error ?? ""} ${(ran.stderr ?? "").slice(-500)}`);
    return found[1].split("|");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("at 375 pixels an agent page's nav folds behind the menu button, which opens it and closes it again on Escape, leaving the chat box its focus", { skip: !BROWSER }, () => {
  assert.deepEqual(menuAt(375), ["button - false", "button nav true", "button - false", "focus", "button - false", "box keeps focus"]);
});

test("at desktop width an agent page's nav shows inline and the menu button is hidden", { skip: !BROWSER }, () => {
  assert.equal(menuAt(1280)[0], "- nav false");
});

/** How an agent page lays out its header and its Send button in the browser at the width given, for the agent named.
 * The page loads in an iframe of that width, since headless Chrome's window is never narrower than 500 pixels.
 * heading: "own row" where the heading sits below the logo and the menu button and spans the header's width, "beside"
 * where it shares the logo's row, or "hidden" where it is kept for screen readers alone. logoAndMenu: "one row" where
 * the logo and the menu button share a row and both fit the width. send: what the button shows, "icon" or "word", then
 * its accessible name, its width and height in pixels, its opacity while disabled, and its outline style once it has
 * the focus. */
function headerAt(width, name) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-header-")));
  try {
    const agents = [{ slug: "main", name: "Ask us", purpose: "" }, { slug: "ethics", name, purpose: "", topic: "Behavioural science" },
      { slug: "nudges", name: "Nudges", purpose: "", topic: "Behavioural science" }];
    buildChatPage({ brand: brandOf(RECORD), address: "http://127.0.0.1:9/functions/v1/public-agent", folder: join(work, "site"), agents });
    const html = readFileSync(join(work, "site", "ethics", "index.html"), "utf-8").replace("</body>", `<script>(function () {
  var header = document.querySelector("header"), h = header.querySelector("h1"), logo = header.querySelector("img.logo").getBoundingClientRect();
  var menu = header.querySelector("button.menu").getBoundingClientRect(), r = h.getBoundingClientRect(), cs = getComputedStyle(header);
  var inner = header.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  var heading = h.classList.contains("in-logo") ? (r.width <= 1 ? "hidden" : "shown") : r.top >= Math.max(logo.bottom, menu.bottom) && r.width >= inner - 1 ? "own row" : r.top < logo.bottom ? "beside" : "other";
  var logoAndMenu = menu.width === 0 ? "no menu" : menu.top < logo.bottom && logo.top < menu.bottom && menu.right <= innerWidth ? "one row" : "not one row";
  var b = document.querySelector(".fabrik-chat button"), s = b.getBoundingClientRect();
  var shows = getComputedStyle(b.querySelector("svg")).display !== "none" ? "icon" : getComputedStyle(b.querySelector(".label")).display !== "none" ? "word" : "nothing";
  b.disabled = true; var dim = getComputedStyle(b).opacity; b.disabled = false;
  b.focus(); var ring = getComputedStyle(b).outlineStyle;
  parent.document.getElementById("out").textContent = "[" + [heading, logoAndMenu, shows, b.getAttribute("aria-label"), Math.round(s.width) + "x" + Math.round(s.height), dim, ring, innerWidth].join("|") + "]";
})();</script></body>`);
    // The frame's srcdoc takes the page's own address as its base, so the page's ../chat.js still loads.
    const page = join(work, "site", "ethics", "check.html");
    writeFileSync(page, `<!doctype html><html><body style="margin:0"><iframe style="border:0;width:${width}px;height:800px" srcdoc="${html.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"></iframe><p id="out"></p></body></html>`);
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", `--window-size=${Math.max(width, 500) + 40},900`, "--virtual-time-budget=3000", "--dump-dom", `file://${page}`],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    const found = (ran.stdout ?? "").match(/<p id="out">\[([^\]]*)\]<\/p>/);
    assert.ok(found, `Chrome wrote no page: status ${ran.status}, signal ${ran.signal}, ${ran.error ?? ""} ${(ran.stderr ?? "").slice(-500)}`);
    const seen = found[1].split("|");
    assert.equal(seen.pop(), String(width), "the page's width in its frame");
    return seen;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("at 375 pixels an agent page's heading takes its own row under the logo and the menu button, and Send is a 48-pixel icon named Send", { skip: !BROWSER }, () => {
  const [heading, logoAndMenu, ...send] = headerAt(375, "Behavioural science ethics");
  assert.deepEqual([heading, logoAndMenu], ["own row", "one row"]);
  assert.deepEqual(send, ["icon", "Send", "48x48", "0.55", "solid"]);
});

test("at 375 pixels a heading the logo already shows stays hidden", { skip: !BROWSER }, () => {
  assert.equal(headerAt(375, "Smith Joinery")[0], "hidden");
});

test("at desktop width an agent page's heading sits beside the logo and Send shows its word", { skip: !BROWSER }, () => {
  const [heading, , shows, name] = headerAt(1280, "Behavioural science ethics");
  assert.deepEqual([heading, shows, name], ["beside", "word", "Send"]);
});

// ---- The moving logo ----

const svg = text => `data:image/svg+xml;base64,${Buffer.from(text).toString("base64")}`;
const STILL_UNDER = "@media (prefers-reduced-motion: reduce){.p{display:none}}";
const MOVING = svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@keyframes a{to{opacity:0}}.p{animation:a 1s infinite}${STILL_UNDER}</style><clipPath id="c"><rect width="10" height="10"/></clipPath><path class="p" clip-path="url(#c)" d="M0 0H10"/></svg>`);
const MOVING_RECORD = withLogo({ ...ATTRIBUTES.logo, animated: { path: "brand/logo-animated.svg", data_address: MOVING } });

test("movingOf takes a safe SVG that stands still for reduced motion, and refuses code, outside addresses and the rest", () => {
  assert.equal(movingOf(MOVING), true);
  assert.equal(movingOf(svg('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>')), true, "an SVG that doesn't move needs no reduced-motion rule");
  const refused = {
    "a script": `<svg><script>alert(1)</script><style>${STILL_UNDER}</style></svg>`,
    "an event handler": `<svg onload="alert(1)"><style>${STILL_UNDER}</style></svg>`,
    "an outside use": '<svg><use href="https://example.com/a.svg#x"/></svg>',
    "an outside xlink": '<svg><a xlink:href="javascript:alert(1)"><path/></a></svg>',
    "an outside url()": "<svg><style>.a{fill:url(https://example.com/x)}</style></svg>",
    "an @import": '<svg><style>@import "https://example.com/x.css";</style></svg>',
    "a foreign object": "<svg><foreignObject><div/></foreignObject></svg>",
    "an embedded image": '<svg><image href="#x"/></svg>',
    "an entity": '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x "y">]><svg/>',
    "movement with no reduced-motion rule": "<svg><style>@keyframes a{}</style></svg>",
    "an SMIL animation with no reduced-motion rule": '<svg><animate attributeName="x"/></svg>',
    "a page, not an SVG": "<html><body/></html>",
  };
  for (const [what, text] of Object.entries(refused)) assert.equal(movingOf(svg(text)), false, `refuses ${what}`);
  assert.equal(movingOf("data:image/png;base64,ZGFyaw=="), false, "a PNG is no moving logo");
  assert.equal(movingOf("data:image/svg+xml,<svg/>"), false, "only a base64 data address");
  assert.equal(movingOf(svg(`<svg><style>${STILL_UNDER}</style><!--${"x".repeat(MAX_MOVING)}--></svg>`)), false, "too long");
});

test("brandOf takes a moving logo only beside a logo, and a chat page's header shows it while the tab and answers keep the still one", t => {
  const brand = brandOf(MOVING_RECORD);
  assert.equal(brand.logo.moving, MOVING);
  assert.equal(brandOf(RECORD).logo.moving, undefined);
  assert.equal(brandOf(withLogo({ ...ATTRIBUTES.logo, animated: { data_address: svg("<svg><script/></svg>") } })).logo.moving, undefined, "an unsafe one is left out");
  assert.equal(brandOf(withLogo({ animated: { data_address: MOVING } })).logo, null, "with no logo, the moving copy is left out");
  assert.equal(movingLogoHtml(brandOf(RECORD), "logo"), headLogoHtml(brandOf(RECORD), "logo"), "with no moving logo, the header is as before");
  assert.match(movingLogoHtml(brand, "logo"), /^<img class="logo" alt="[^"]*" src="data:image\/svg\+xml;base64,[^"]+">$/);

  const work = mkdtempSync(join(tmpdir(), "fabrik-chat-moving-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  buildChatPage({ brand, address: "https://x.example/functions/v1/public-agent", folder: work, agents: [{ slug: "help", name: "Help", purpose: "" }] });
  const html = readFileSync(join(work, "help/index.html"), "utf-8");
  assert.ok(html.includes(`src="${MOVING}"`), "the header shows the moving logo");
  assert.ok(!/rel="icon"[^>]*image\/svg/.test(html) && html.includes(brand.logo.src), "the tab's icon and the answers' mark keep the still logo");
});

// ---- The project's brand on printed pages and chat pages ----

/** The page tools in a new folder, with the Brand record and the project's brand given. */
function printTools(t, { record = null, project = "fabrik" } = {}) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "fabrik-print-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const readProjectBrand = typeof project === "function" ? project : async () => project;
  return { work, tools: createTools({ agentFolder: work, readBrand: async () => record && brandOf(record), readProjectBrand }) };
}
const answerOf = async (tools, name, args) => JSON.parse((await tools.callTool(name, args)).content[0].text);

test("with no Brand record, a report takes the project's own palette and fonts, and its product's name", async t => {
  for (const [project, ink, paper, read] of [["fabrik", "#141414", "#f7f8fa", "Read from fabrik (organisational knowledge base):"], ["beagle", "#1b2433", "#f6f1e7", "Read from Beagle:"]]) {
    const { work, tools } = printTools(t, { project });
    writeFileSync(join(work, "report.md"), "# Harbour report\n\nThe harbour opened.\n");
    const made = await answerOf(tools, "report_page", { markdown_file: join(work, "report.md"), page_file: join(work, "report.html"),
      prepared_for: "The board", prepared_by: "Ana Pereira", read_at: "1 March 2026, 10:00 UK time", project_owner: "Ana Pereira" });
    assert.equal(made.look, "plain", JSON.stringify(made));
    const html = readFileSync(join(work, "report.html"), "utf-8");
    assert.ok(html.includes(`--ink: ${ink};`) && html.includes(`--paper: ${paper};`), `${project}'s palette`);
    assert.ok(html.includes(`<strong>${read}</strong>`), `${project}'s Read from line`);
    assert.doesNotMatch(html, /<img class="brand-logo"/);
    assert.ok(html.includes(`main::after { background-image: url("${BRANDS[project].mark}"); }`), `${project}'s mark ends the report`);
  }
});

test("the glossary page is printed from the project's product, and a failed brand read is fabrik", async t => {
  for (const [project, product] of [["beagle", "Beagle"], ["fabrik", "fabrik"], [async () => { throw new Error("refused"); }, "fabrik"]]) {
    const { work, tools } = printTools(t, { project });
    writeFileSync(join(work, "glossary.json"), JSON.stringify({ part: "glossary", rows: [] }));
    const made = await answerOf(tools, "draw_reference", { reference_file: join(work, "glossary.json"), page_file: join(work, "glossary.html") });
    assert.ok(made.ok, JSON.stringify(made));
    assert.match(readFileSync(join(work, "glossary.html"), "utf-8"), new RegExp(`Printed from ${product} on `));
  }
});

test("a Brand record's palette goes over the project's own, and the deck's foot shows the project's mark", async t => {
  const deck = '<!doctype html><html><head><title>Deck</title></head><body><section class="slide"><footer class="band"><span>2026</span></footer></section></body></html>';
  for (const [project, mark, ink] of [["beagle", BRANDS.beagle.mark, "#1b2433"], ["fabrik", FABRIK_MARK, "#141414"]]) {
    const { work, tools } = printTools(t, { project });
    writeFileSync(join(work, "deck.html"), deck);
    const made = await answerOf(tools, "embed_pictures", { page_file: join(work, "deck.html"), new_file: join(work, "deck-print.html"), style: "deck" });
    assert.equal(made.look, "plain");
    const html = readFileSync(join(work, "deck-print.html"), "utf-8");
    assert.ok(html.includes(`<img class="fabrik-mark" alt="${BRANDS[project].product}" src="${mark}"></footer>`), `${project}'s mark`);
    assert.ok(html.includes(`--ink: ${ink};`));
  }
  const style = pageLook(brandOf(RECORD), "beagle");
  assert.ok(style.indexOf(defaultPrintStyle("beagle")) < style.indexOf(printStyle(brandOf(RECORD)).replace(fontImport(brandOf(RECORD)), "")), "the record's tokens come after the project's");
  assert.ok(!fontImport(brandOf(RECORD)) || style.startsWith(fontImport(brandOf(RECORD))), "the font @import stays first");
});

test("a chat page with no Brand record takes the project's own look and mark", t => {
  const work = mkdtempSync(join(tmpdir(), "fabrik-chat-look-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const page = project => {
    buildChatPage({ brand: null, project, address: "https://x.example/functions/v1/public-agent", folder: join(work, project), agents: [{ slug: "help", name: "Help", purpose: "" }] });
    return readFileSync(join(work, project, "help", "index.html"), "utf-8");
  };
  const beagle = page("beagle"), fabrik = page("fabrik");
  assert.ok(beagle.includes("--accent: light-dark(#e3a82b, #f0be4c)") && beagle.includes('"Fraunces"'));
  assert.ok(beagle.includes(`data-mark="${BRANDS.beagle.mark}"`) && beagle.includes(`<link rel="icon" href="${BRANDS.beagle.mark}">`));
  assert.ok(fabrik.includes("--accent: light-dark(#141414, #f2f3f5)") && !fabrik.includes("Fraunces"));
  assert.ok(!/data-mark/.test(fabrik) && fabrik.includes(`<link rel="icon" href="${FABRIK_MARK}">`));
});
