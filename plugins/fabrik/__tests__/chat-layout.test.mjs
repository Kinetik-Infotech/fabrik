// The chat pages' header lines up with the column below it. The line under it runs the window's width. Its logo and
// links start and end where the list of agents or the chat box does. That holds at 1280 and 800 pixels, and at a
// phone's 375. Each check builds the pages and measures them in Chrome at that width.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brandOf } from "../cli/lib/brand.mjs";
import { buildChatPage } from "../cli/chat-page.mjs";

function chromium() {
  const check = fileURLToPath(new URL("../pages/board/", import.meta.url));
  const ran = spawnSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(check)}); import page_check; print(page_check.browser() or "")`], { encoding: "utf-8" });
  return ran.status === 0 && ran.stdout.trim() ? ran.stdout.trim() : null;
}
const BROWSER = chromium();

const RECORD = JSON.parse(readFileSync(new URL("./widgets/brand-record.json", import.meta.url), "utf-8"));
const ADDRESS = "https://x.example/functions/v1/public-agent";
// A main agent and two topics, so the list has a Close link and each agent's page has Home, All agents and its topic's links.
const AGENTS = [
  { slug: "ask", name: "Ask us", purpose: "Answers any question." },
  { slug: "doors", name: "Doors", purpose: "Internal and external doors.", topic: "Products" },
  { slug: "stairs", name: "Stairs", purpose: "Staircases made to measure.", topic: "Products" },
  { slug: "quotes", name: "Quotes", purpose: "How a job is priced.", topic: "Working with us" },
];

/** What the page shows in its header and main column, as left and right edges in pixels. */
const MEASURE = `<script>(function () {
  function box(e) { var b = e && e.getBoundingClientRect(); return b && (b.width || b.height) ? [Math.round(b.left), Math.round(b.right)] : null; }
  function shown(e) { return getComputedStyle(e).display !== "none" && box(e); }
  var header = document.querySelector("header"), h1 = header.querySelector("h1"), logo = header.querySelector("img"), menu = header.querySelector("button.menu");
  var parts = [].slice.call(header.querySelectorAll("a.home, header > img, h1:not(.in-logo), nav, a.close:not([hidden]), button.menu")).filter(shown).map(box);
  var column = document.querySelector("main .topics, main > .agents, main .fabrik-chat");
  document.getElementById("out").textContent = JSON.stringify({ width: document.documentElement.clientWidth, rule: box(header),
    content: [Math.min.apply(null, parts.map(function (p) { return p[0]; })), Math.max.apply(null, parts.map(function (p) { return p[1]; }))],
    column: box(column), menu: menu ? getComputedStyle(menu).display !== "none" : null,
    nameBelowLogo: h1.getBoundingClientRect().top >= logo.getBoundingClientRect().bottom });
})();</script>`;

/** Builds the pages with the Brand record, and measures the page at path, such as "index.html" or "doors/index.html",
 * in Chrome at width pixels. Chrome's window is at least 500 pixels wide, so the page is drawn in a frame that wide. */
function measured(path, width) {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-chat-layout-"));
  try {
    buildChatPage({ brand: brandOf(RECORD), address: ADDRESS, folder, agents: AGENTS });
    const inner = path.replace(/index\.html$/, "measure.html");
    writeFileSync(join(folder, inner), readFileSync(join(folder, path), "utf8").replace("</body>", `<p id="out"></p>${MEASURE}</body>`));
    writeFileSync(join(folder, "frame.html"), `<!doctype html><html><body style="margin:0"><p id="out"></p>` +
      `<iframe src="${inner}" style="border:0;width:${width}px;height:900px" onload="document.getElementById('out').textContent = ` +
      `this.contentDocument.getElementById('out').textContent"></iframe></body></html>`);
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(folder, "profile")}`,
      "--disable-features=MacAppCodeSignClone", "--allow-file-access-from-files", "--hide-scrollbars", "--window-size=1400,1000", "--dump-dom", `file://${join(folder, "frame.html")}`],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    const found = (ran.stdout ?? "").match(/<p id="out">(\{.*?\})<\/p>/);
    assert.ok(found, `Chrome wrote no page: status ${ran.status}, signal ${ran.signal}, ${ran.error ?? ""} ${(ran.stderr ?? "").slice(-500)}`);
    const seen = JSON.parse(found[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
    assert.equal(seen.width, width, "Chrome drew the page at another width");
    return seen;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

for (const width of [1280, 800, 375]) {
  test(`at ${width} pixels the list's logo and Close link line up with the list, under a rule the window's width`, { skip: !BROWSER }, () => {
    const seen = measured("index.html", width);
    assert.deepEqual(seen.content, seen.column);
    assert.deepEqual(seen.rule, [0, width]);
  });

  test(`at ${width} pixels an agent's logo, name and links line up with its chat, under a rule the window's width`, { skip: !BROWSER }, () => {
    const seen = measured("doors/index.html", width);
    assert.deepEqual(seen.content, seen.column);
    assert.deepEqual(seen.rule, [0, width]);
    // On a phone the links fold behind the menu button and the agent's name takes a row of its own under the logo.
    assert.equal(seen.menu, width <= 640);
    assert.equal(seen.nameBelowLogo, width <= 640);
  });
}

test("at 1280 pixels the column is 760 pixels wide, in the middle of the window", { skip: !BROWSER }, () => {
  assert.deepEqual(measured("index.html", 1280).column, [260, 1020]);
  assert.deepEqual(measured("doors/index.html", 1280).column, [260, 1020]);
});
