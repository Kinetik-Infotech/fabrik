// fabrik's mark in a card's header moves as fabrik.tech's motion does: it rises in as the card opens, steps from side to
// side while the card waits on fabrik, and lifts under the pointer. Under reduced motion it stays still. Each check
// reads the kit's own style in Chrome.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FABRIK_MARK } from "../cli/lib/brand.mjs";

const CARDS = new URL("../cards/", import.meta.url);
const KIT = readFileSync(new URL("kit.html", CARDS), "utf-8");

function chromium() {
  const check = fileURLToPath(new URL("../pages/board/", import.meta.url));
  const ran = spawnSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(check)}); import page_check; print(page_check.browser() or "")`], { encoding: "utf-8" });
  return ran.status === 0 && ran.stdout.trim() ? ran.stdout.trim() : null;
}
const BROWSER = chromium();

/** The mark's motion in a card with the kit's style, in Chrome: its animations while the card waits on fabrik and once
 * it has drawn, and the translate each :hover rule on the mark gives, by the media it sits under. */
function motionInChrome({ still = false } = {}) {
  const style = KIT.match(/<style>[\s\S]*?<\/style>/)[0];
  const work = mkdtempSync(join(tmpdir(), "fabrik-motion-"));
  const page = join(work, "page.html");
  writeFileSync(page, `<!doctype html><html><head>${style}</head><body><div class="fk">` +
    `<div class="fk-head"><img class="fk-logo" alt="fabrik" src="${FABRIK_MARK}"><h2>Records</h2></div>` +
    `<div id="fk-body"><p class="fk-sub fk-wait">Reading fabrik…</p></div></div><p id="out"></p><script>` +
    `var mark = document.querySelector(".fk-logo"), out = {};` +
    `out.waiting = getComputedStyle(mark).animationName;` +
    `document.getElementById("fk-body").innerHTML = "<p>Two records</p>";` +
    `out.drawn = getComputedStyle(mark).animationName;` +
    `out.transition = getComputedStyle(mark).transitionProperty + " " + getComputedStyle(mark).transitionDuration;` +
    `out.hover = [];` +
    `(function walk(rules, media) { for (var r of rules) { if (r.cssRules && r.media) walk(r.cssRules, r.media.mediaText);` +
    ` else if (r.selectorText && /fk-logo:hover/.test(r.selectorText)) out.hover.push([media, r.style.translate]); } })(document.styleSheets[0].cssRules, "");` +
    `document.getElementById("out").textContent = JSON.stringify(out);</script></body></html>`);
  try {
    const flags = still ? ["--force-prefers-reduced-motion"] : [];
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", ...flags, "--dump-dom", `file://${page}`], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    const found = (ran.stdout ?? "").match(/<p id="out">(\{.*?\})<\/p>/);
    assert.ok(found, `Chrome wrote no page: status ${ran.status}, signal ${ran.signal}, ${ran.error ?? ""} ${(ran.stderr ?? "").slice(-500)}`);
    return JSON.parse(found[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("the mark rises in as a card opens, steps while it waits on fabrik, and lifts under the pointer", { skip: !BROWSER }, () => {
  const seen = motionInChrome();
  assert.equal(seen.waiting, "fk-mark-in, fk-mark-step");
  assert.equal(seen.drawn, "fk-mark-in");
  assert.equal(seen.transition, "translate 0.25s");
  assert.deepEqual(seen.hover, [["(hover: hover)", "0px -3px"], ["(prefers-reduced-motion: reduce)", "none"]]);
});

test("under reduced motion the mark stays still", { skip: !BROWSER }, () => {
  const seen = motionInChrome({ still: true });
  assert.equal(seen.waiting, "none");
  assert.equal(seen.drawn, "none");
  assert.equal(seen.transition, "none 0s");
});

test("every card's waiting line carries fk-wait, so the mark steps while the card waits", () => {
  for (const name of readdirSync(CARDS).filter(n => n.endsWith(".html"))) {
    const page = readFileSync(new URL(name, CARDS), "utf-8");
    assert.doesNotMatch(page, /<p class="fk-sub">(Reading fabrik|Loading|Reading the copies|Opening the record|Opening)…<\/p>/, name);
  }
});
