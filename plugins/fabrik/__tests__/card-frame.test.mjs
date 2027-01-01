import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CARDS = new URL("../cards/", import.meta.url);
const KIT = readFileSync(new URL("kit.html", CARDS), "utf-8");

function partsOf(html) {
  const script = /<script>\n?([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "";
  const markup = html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<script>[\s\S]*?<\/script>/, "").trim();
  return { markup, script };
}
const code = script => script.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/[^\n]*$/gm, "");
const cards = readdirSync(CARDS).filter(n => n.endsWith(".html") && n !== "kit.html").sort()
  .map(n => ({ name: n.replace(/\.html$/, ""), ...partsOf(readFileSync(new URL(n, CARDS), "utf-8")) }));
const classLists = text => [...text.matchAll(/class=\\?"([^"\\]*)\\?"/g)].map(m => m[1].split(/\s+/));
const failing = check => cards.filter(c => !check(c)).map(c => c.name);

test("the kit holds the frame: the panel, the grid of buttons, the filled button, the status line and their helpers", () => {
  const style = /<style>([\s\S]*?)<\/style>/.exec(KIT)[1];
  assert.match(style, /\n\.fk \{[^}]*max-width: 600px/, "the panel is 600px wide at most");
  assert.match(style, /\n\.fk \{[^}]*border: 1px solid/, "the panel has a 1px rule");
  assert.match(style, /\n\.fk\.wide \{[^}]*max-width: none/, "a wide card takes the full width");
  assert.match(style, /\n\.fk-btn \{[^}]*min-height: 42px/, "a button is 42px tall at least");
  assert.match(style, /\n\.fk-btn\.small \{[^}]*min-height: 32px/, "a row's own button is 32px tall");
  assert.match(style, /\n\.fk-btn\.main \{/, "the main button is filled");
  assert.match(style, /\n\.fk-acts \{[^}]*grid-template-columns: repeat\(2,/, "the buttons are a grid of two columns");
  for (const name of ["fk-list", "fk-h", "fk-said"]) assert.match(style, new RegExp(`\\n\\.${name}[ ,{]`), `the kit styles .${name}`);
  for (const helper of ["actions", "sends", "footer", "working"]) assert.match(KIT, new RegExp(`\\nfunction ${helper}\\(`), `the kit has ${helper}`);
});

test("every card's root is the kit's panel", () => {
  assert.deepEqual(failing(c => /^<[a-z]+ [^>]*\bclass="([^"]* )?fk( [^"]*)?"/.test(c.markup)), []);
});

test("no card draws a second panel inside its own", () => {
  assert.deepEqual(failing(c => classLists(c.markup).concat(classLists(c.script)).filter(l => l.includes("fk")).length === 1), []);
});

test("every card has the grid of buttons and the status line under it", () => {
  assert.deepEqual(failing(c => classLists(c.markup).some(l => l.includes("fk-acts"))), [], "a card has no fk-acts");
  assert.deepEqual(failing(c => /class="fk-acts"[\s\S]*class="fk-said"/.test(c.markup)), [], "a card has no fk-said after its fk-acts");
});

test("every card starts through onResult, which fills the business's name and adds Dashboard and Help", () => {
  assert.deepEqual(failing(c => /\bonResult\(/.test(code(c.script))), []);
  assert.match(KIT, /fk-business/);
});

const DIALOG = /<dialog\b[\s\S]*?<\/dialog>/g;
const filled = text => classLists(text).filter(l => l.includes("fk-btn") && l.includes("main"));

test("every card marks one button as its main one, and no card marks two", () => {
  const aloneInReview = c => /\.cb\.reviewing > :not\(#fk-body\), \.cb\.reviewing #fk-body > :not\(#cb-review\) \{ display: none; \}/.test(readFileSync(new URL(`${c.name}.html`, CARDS), "utf-8"));
  const mains = c => filled(c.markup.replace(DIALOG, "")).concat(filled(code(c.script)).filter(l => !(l.includes("cb-replay") && aloneInReview(c)))).length +
    (code(c.script).match(/\bmain: true\b/g) ?? []).length;
  assert.deepEqual(cards.filter(c => mains(c) !== 1).map(c => `${c.name}: ${mains(c)}`), []);
});

test("a dialog on a card marks one button as its main one at most", () => {
  assert.deepEqual(cards.flatMap(c => (c.markup.match(DIALOG) ?? []).filter(d => filled(d).length > 1).map(() => c.name)), []);
});

test("no card keeps its own copy of the kit's request to Claude", () => {
  assert.deepEqual(failing(c => !/\bcard\.ask\(|function askClaude\(/.test(code(c.script))), []);
});

test("the home card draws each count once", () => {
  const home = cards.find(c => c.name === "home");
  assert.equal((code(home.script).match(/\bcounts\b/g) ?? []).length, 1, "the home card reads its counts in one place");
  assert.doesNotMatch(home.markup + home.script, /hc-stat/);
});

test("every card's status line announces what it says", () => {
  assert.deepEqual(failing(c => /<p class="fk-said" id="fk-said" aria-live="polite">/.test(c.markup)), []);
});

test("a form whose Save is in the grid has that button as its submit button, so Enter saves once and a button that is off stops it", () => {
  const forms = c => [...c.markup.matchAll(/<form\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/form>/g)].map(m => ({ id: m[1], inside: m[2] }));
  const submits = (c, f) => /<button\b[^>]*\btype="submit"/.test(f.inside) ||
    [...c.markup.matchAll(/<button\b[^>]*>/g)].some(b => /\btype="submit"/.test(b[0]) && b[0].includes(`form="${f.id}"`));
  assert.deepEqual(cards.flatMap(c => forms(c).filter(f => !submits(c, f)).map(f => `${c.name}: ${f.id}`)), []);
  assert.ok(cards.flatMap(forms).length >= 7, "the check reads the cards' forms");
});

test("the login card's status line keeps what the card did beside what it couldn't finish", () => {
  const login = cards.find(c => c.name === "login");
  assert.doesNotMatch(code(login.script), /tell\(problem \|\| note\b/, "a problem hides the note set with it");
  assert.match(code(login.script), /tell\(\[problem, note\]\.filter\(Boolean\)\.join\(" "\)/);
});

function chromium() {
  const check = fileURLToPath(new URL("../pages/board/", import.meta.url));
  const ran = spawnSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(check)}); import page_check; print(page_check.browser() or "")`], { encoding: "utf-8" });
  return ran.status === 0 && ran.stdout.trim() ? ran.stdout.trim() : null;
}
const BROWSER = chromium();

function drawnInChrome(name, given, ids = [], { refusal = null, answers = {} } = {}) {
  const style = html => /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
  const own = readFileSync(new URL(`${name}.html`, CARDS), "utf-8");
  const named = text => text.replaceAll("{{product}}", "fabrik");
  const work = mkdtempSync(join(tmpdir(), "fabrik-frame-"));
  const page = join(work, "page.html");
  const shell = `var heard = {}; window.card = { name: ${JSON.stringify(name)}, on: function (m, f) { heard[m] = f; }, ` +
    `call: function (tool) { return Promise.resolve({ structuredContent: ${JSON.stringify(answers)}[tool] || {} }); }, ask: function () { return Promise.resolve(true); }, report: function () { return Promise.resolve(true); } };`;
  const read = `function seen(el) { return !!el && el.getClientRects().length > 0; }
setTimeout(function () {
  heard["ui/notifications/tool-result"](${JSON.stringify(refusal === null ? { content: [], structuredContent: given, _meta: { pass: "p" } } : { content: [{ type: "text", text: refusal }], isError: true })});
  setTimeout(function () {
    var menu = document.querySelector('.fk-head [aria-haspopup="true"]');
    if (menu) menu.click();
    var out = { title: document.querySelector(".fk-head h2").textContent, lines: document.querySelectorAll(".fk > .fk-sub").length,
      acts: Array.prototype.filter.call(document.querySelectorAll("#fk-acts button, #fk-acts a"), seen).map(function (b) { return [b.textContent.trim(), b.classList.contains("main")]; }),
      said: document.getElementById("fk-said").textContent, live: document.querySelectorAll("[aria-live]").length, body: document.getElementById("fk-body").textContent.trim(),
      codes: Array.prototype.map.call(document.querySelectorAll(".fk-code"), function (e) { return e.textContent; }),
      last: document.getElementById("fk-body").lastElementChild.id,
      shown: ${JSON.stringify(ids)}.filter(function (id) { return seen(document.getElementById(id)); }),
      texts: ${JSON.stringify(ids)}.map(function (id) { return document.getElementById(id).textContent.trim(); }) };
    var p = document.createElement("p"); p.id = "out"; p.textContent = JSON.stringify(out); document.body.appendChild(p);
  }, 50);
}, 0);`;
  writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"><style>${style(KIT)}${style(own)}</style></head><body>${named(partsOf(own).markup)}` +
    `<script>${shell}</script><script>(function () {\n${named(partsOf(KIT).script)}\n${named(partsOf(own).script)}\n})();</script><script>${read}</script></body></html>`);
  try {
    const ran = spawnSync(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic", `--user-data-dir=${join(work, "profile")}`,
      "--disable-features=MacAppCodeSignClone", "--virtual-time-budget=2000", "--dump-dom", `file://${page}`], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, killSignal: "SIGTERM" });
    const found = (ran.stdout ?? "").match(/<p id="out">(\{.*?\})<\/p>/);
    assert.ok(found, `Chrome wrote no page: status ${ran.status}, signal ${ran.signal}, ${ran.error ?? ""} ${(ran.stderr ?? "").slice(-500)}`);
    return JSON.parse(found[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("the Slack setup card has one status line, fills Save, and shows Save the scopes only where there is a scope to tick", { skip: !BROWSER }, () => {
  const bare = drawnInChrome("slack-setup", { keys: {}, manifest: {}, scopes: [], channel_scopes: [] }, ["sl-channels-save"]);
  assert.equal(bare.title, "Slack setup");
  assert.equal(bare.live, 1);
  assert.equal(bare.said, "Not saved yet: the bot token, the signing secret, the client ID, the client secret, the Anthropic API key.");
  assert.deepEqual(bare.acts, [["Save", true], ["Dashboard", false], ["Help", false]]);
  assert.deepEqual(bare.shown, []);
  const scoped = drawnInChrome("slack-setup", { keys: {}, manifest: {}, scopes: [{ scope_id: "s1", name: "Workshop" }], channel_scopes: [] }, ["sl-channels-save"]);
  assert.deepEqual(scoped.acts, [["Save", true], ["Save the scopes", false], ["Dashboard", false], ["Help", false]]);
  assert.deepEqual(scoped.shown, ["sl-channels-save"]);
});

test("the Slack card's last row says an administrator sets Slack up, above the buttons, and Connect is the filled button once it is set up", { skip: !BROWSER }, () => {
  const unset = drawnInChrome("slack-connect", { set_up: false, connected: false }, ["sc-state"]);
  assert.deepEqual(unset.texts, ["Slack isn't set up for fabrik yet. Ask your administrator to set it up."]);
  assert.equal(unset.lines, 1);
  assert.equal(unset.last, "sc-state");
  assert.deepEqual(unset.acts, [["Dashboard", false], ["Help", false]]);
  const ready = drawnInChrome("slack-connect", { set_up: true, connected: false, link: "https://slack.example/connect" });
  assert.deepEqual(ready.acts, [["Connect", true], ["Dashboard", false], ["Help", false]]);
});

test("the Slack card asks a person whose marking permission can't read where they last read to allow it again, and doesn't ask once it can", { skip: !BROWSER }, () => {
  const base = { set_up: true, connected: true, marking: true, mark_link: "https://slack.example/mark" };
  const again = drawnInChrome("slack-connect", { ...base, mark_scopes: "read missing" }, ["sc-state"]);
  assert.deepEqual(again.texts, ["Your Slack account is connected, but fabrik can't mark your messages read until you allow it again, so it can read where you last read."]);
  assert.equal(again.last, "sc-state");
  assert.deepEqual(again.acts, [["Let fabrik mark messages read", false], ["Stop marking read", false], ["Disconnect", false], ["Dashboard", false], ["Help", false]]);
  const all = drawnInChrome("slack-connect", { ...base, mark_scopes: "all" }, ["sc-state"]);
  assert.deepEqual(all.texts, ["Your Slack account is connected, and fabrik marks your messages read when you ask."]);
  assert.deepEqual(all.acts, [["Stop marking read", false], ["Disconnect", false], ["Dashboard", false], ["Help", false]]);
});


test("a card given a refusal shows it, and keeps Dashboard and Help alone in its grid, or in its menu once that is opened", { skip: !BROWSER }, () => {
  const REFUSAL = "Only an administrator does this.";
  const foot = name => name === "home" ? [["Help", false]] : name === "help" ? [["Dashboard", true]]
    : [["Dashboard", name === "question" || name === "learned"], ["Help", false]];
  const seen = cards.filter(c => c.name !== "login").map(c => { const d = drawnInChrome(c.name, {}, [], { refusal: REFUSAL }); return { name: c.name, body: d.body, acts: d.acts }; });
  assert.deepEqual(seen.filter(s => s.body !== REFUSAL || JSON.stringify(s.acts) !== JSON.stringify(foot(s.name))), []);
});

test("the entity card shows each source's key once: as its key field's chip, or whole where no copied row gives that chip", { skip: !BROWSER }, () => {
  const keys = [
    { source: "shop", object: "customers", key: "c-1", label: "Quill Example", latest: { key_field: "id", row: { id: "c-1", name: "Quill Example" } } },
    { source: "desk", object: "people", key: "p-9", label: "Quill Example", latest: null },
  ];
  const drawn = drawnInChrome("entity", { entity: "e-1" }, [], { answers: { card_entity: { keys, records: [] } } });
  assert.deepEqual(drawn.codes, ["shop/customers", "desk/people/p-9"]);
});
