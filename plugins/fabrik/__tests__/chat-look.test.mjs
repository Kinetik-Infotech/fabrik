// Each public agent's chat page in its own look: the Brand record's, or fabrik's or Beagle's own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brandOf } from "../cli/lib/brand.mjs";
import { buildChatPage } from "../cli/chat-page.mjs";

const RECORD = JSON.parse(readFileSync(new URL("./widgets/brand-record.json", import.meta.url), "utf-8"));
const ADDRESS = "https://x.example/functions/v1/public-agent";
const AGENTS = [
  { slug: "chat", name: "Chat", purpose: "" },
  { slug: "fabrik", name: "fabrik", purpose: "", look: "fabrik" },
  { slug: "beagle", name: "Beagle", purpose: "", look: "beagle" },
  { slug: "other", name: "Other", purpose: "", look: "business" },
];

/** Builds the pages with the Brand record, and gives each page's HTML by its slug, the list under "". */
function pages() {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-chat-look-"));
  try {
    buildChatPage({ brand: brandOf(RECORD), address: ADDRESS, folder, agents: AGENTS });
    return Object.fromEntries([["", "index.html"], ...AGENTS.map(a => [a.slug, `${a.slug}/index.html`])]
      .map(([k, f]) => [k, readFileSync(join(folder, f), "utf8")]));
  } finally { rmSync(folder, { recursive: true, force: true }); }
}
const accent = html => html.match(/--accent: light-dark\(([^,]+),/)[1];

test("the list and a business agent take the Brand record's look, and fabrik and beagle agents take their own", () => {
  const p = pages();
  for (const k of ["", "chat", "other"]) assert.equal(accent(p[k]), "#3fa66b", k);
  assert.equal(accent(p.fabrik), "#141414");
  assert.equal(accent(p.beagle), "#e3a82b");
  // The Brand record's logo is on its pages alone.
  const logo = brandOf(RECORD).logo.src;
  for (const k of ["", "chat", "other"]) assert.ok(p[k].includes(logo), k);
  for (const k of ["fabrik", "beagle"]) assert.ok(!p[k].includes(logo), k);
});

test("every agent's chat names the business that keeps its conversations, whatever its look", () => {
  const p = pages();
  for (const a of AGENTS) assert.match(p[a.slug], /data-business="Smith Joinery"/, a.slug);
  assert.match(p.beagle, /<title>Beagle \| Smith Joinery<\/title>/);
});
