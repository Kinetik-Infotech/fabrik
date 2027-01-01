import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readGuides } from "../../setup/build.mjs";
import { alsoCalled, findGuide } from "../../setup/functions/fabrik-apps/guide-match.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GUIDES = readGuides();
const topicOf = (q) => findGuide(q, GUIDES)?.guide.topic ?? null;

const ASKED = {
  "Set up my Living Memory": "connected-systems",
  "set up living memory": "connected-systems",
  "Make fabrik remember everything my apps hold": "connected-systems",
  "Can you sync my CRM?": "connected-systems",
  "Back up my apps": "connected-systems",
  "Pull in my Xero": "connected-systems",
  "Keep a copy of my Shopify orders": "connected-systems",
  "Connect my systems": "connected-systems",
  "Build me a data lake": "connected-systems",
  "How do I back up fabrik?": "backups",
  "Does Supabase back up my files?": "backups",
  "I deleted a file by mistake": "backups",
  "Remember this meeting": "records-and-scopes",
  "Make a note of what Sam decided": "records-and-scopes",
  "Where's my vault?": "password-vault",
  "Store my API keys": "password-vault",
  "Do my VAT return": "making-tax-digital",
  "What did Priya say on WhatsApp?": "more-plugins",
  "Put a chatbot on my website": "website-chat",
  "Invite a colleague": "adding-a-person",
  "Write posts that sound like me": "importing",
  "Catch up on the news on LinkedIn": "browsers",
  "Compare prices for a new laptop": "browsers",
  "What's my to do list?": "projects-and-tasks",
  "Is fabrik on the latest version?": "setup-and-upgrades",
  "I forgot my password": "forgotten-password",
  "How much does it cost?": "costs-and-limits",
  "Something went wrong": "getting-help",
  "Why is fabrik so slow?": "project-health",
  "Is fabrik healthy?": "project-health",
  "Watch fabrik for problems": "project-health",
  "Call yourself Ada": "what-fabrik-is",
  "How do I add my calendar?": "other-connectors",
  "How do I set up a mailbox?": "email",
  "How do I upload a file?": "files-and-search",
  "How do I use fabrik with Claude?": "claude-apps",
  "Write our constitution": "constitution-and-objectives",
  "Who owns fabrik?": "constitution-and-objectives",
  "What may Claude do without asking?": "constitution-and-objectives",
  "Reduce our debtor days": "constitution-and-objectives",
  "Improve our working capital": "constitution-and-objectives",
  "How are my objectives going?": "constitution-and-objectives",
  "Make a product photo of my serum": "pictures",
  "Make me a picture for my website": "pictures",
  "Generate an image for Friday's post": "pictures",
  "Can you make pictures?": "pictures",
  "Change the picture so the bottle is on the left": "pictures",
  "What does a picture cost?": "pictures",
  "How do I add Replicate?": "pictures",
  "Show me a picture of the board": "drawing-and-printing",
  "Save this picture of the receipt": "files-and-search",
  "What is the weather in Paris?": null,
};

test("each way of asking finds the guide it needs", () => {
  const wrong = Object.entries(ASKED).filter(([q, t]) => topicOf(q) !== t).map(([q, t]) => `${q}: ${topicOf(q)}, not ${t}`);
  assert.deepEqual(wrong, []);
});

test("every guide gives other names under its title, and no name is given to two guides", () => {
  const seen = new Map();
  for (const g of GUIDES) {
    const names = alsoCalled(g.text);
    assert.ok(names.length > 0, `${g.topic} gives no other names`);
    assert.match(g.text, /^# .+\n\n<!-- Also called: /, `${g.topic}'s other names are not the line under its title`);
    for (const n of names) {
      assert.ok(!seen.has(n), `"${n}" is given to ${seen.get(n)} and ${g.topic}`);
      seen.set(n, g.topic);
      assert.equal(topicOf(n), g.topic, `"${n}" finds ${topicOf(n)}, not ${g.topic}`);
    }
  }
});
