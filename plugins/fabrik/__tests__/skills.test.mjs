// The fabrik plugin's skills and its agent, read as files: each connector tool a skill names is one fabrik-apps
// serves, each skill the agent names is a folder of skills, the routine skills pass the humanizer's checks, and no
// skill names another product's commands. Run with: node scripts/test.mjs plugins/fabrik/__tests__/skills.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check } from "../cli/lib/humanizer-checks.mjs";
import { CHECKS_FILE, checksSource, GUIDES_FILE, guidesSource, readGuides, readSkills, SKILLS_FILE, skillsSource } from "../../../setup/build.mjs";

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)));
const ROOT = resolve(PLUGIN, "..", "..");
// The skills the fabrik-apps connector serves, and the skills that stay in the plugin, since they need the computer.
const SERVED_SKILLS = join(ROOT, "setup", "skills");
const PLUGIN_SKILLS = join(PLUGIN, "skills");
// Most checks below read a served skill.
const SKILLS = SERVED_SKILLS;
/** The folder a skill is in: the connector's or the plugin's. */
const folderOf = (name) => (existsSync(join(SERVED_SKILLS, name)) ? SERVED_SKILLS : PLUGIN_SKILLS);
const read = (...parts) => readFileSync(join(...parts), "utf-8");

// The connector's tools, each made with tool({ name: ... }) in the hosted function's source.
const CONNECTOR = join(ROOT, "setup", "functions", "fabrik-apps");
const TOOLS = new Set(readdirSync(CONNECTOR).filter((f) => f.endsWith(".ts"))
  .flatMap((f) => [...read(CONNECTOR, f).matchAll(/tool\(\{\s*name:\s*"([a-z_]+)"/g)].map((m) => m[1])));
// The fabrik command's own tools and their arguments, which skills name beside the connector's.
const CLI = ["tools.mjs", "pages.mjs"].map((f) => read(PLUGIN, "cli", "lib", f)).join("\n");
const COMMAND = new Set([...CLI.matchAll(/name:\s*"([a-z_]+)"/g)].map((m) => m[1]));
const ARGUMENTS = new Set([...CLI.matchAll(/\b([a-z_]+):\s*\{\s*type:/g)].map((m) => m[1]));
// Claude's own tools that search its catalogue of connectors and plugins, which the design skill's stock-take names.
const CLIENT = new Set(["search_mcp_registry", "suggest_connectors", "SearchPlugins"]);
// The tools of Claude in Chrome and of the desktop app's built-in browser, which only the browse skills name.
const BROWSE_SKILLS = ["browse", "catch-up", "save-page", "fill-form", "compare", "research"];
const CHROME = ["browser_batch", "computer", "file_upload", "find", "form_input", "get_page_text", "gif_creator", "javascript_tool",
  "list_connected_browsers", "navigate", "read_console_messages", "read_network_requests", "read_page", "resize_window", "select_browser",
  "switch_browser", "tabs_close_mcp", "tabs_context_mcp", "tabs_create_mcp", "upload_image"];
const BUILT_IN = ["browser_batch", "computer", "find", "form_input", "get_page_text", "javascript_tool", "navigate", "preview_list",
  "preview_logs", "preview_start", "preview_stop", "read_console_messages", "read_network_requests", "read_page", "resize_window",
  "tabs_close", "tabs_context", "tabs_create", "tabs_select"];
const BROWSER = new Set([...CHROME, ...BUILT_IN]);
// A name in backticks shaped like a browser tool: one of theirs, or one starting or ending as only theirs do.
const BROWSER_NAME = (word) => BROWSER.has(word) || /^(tabs|preview|browser)_|_mcp$/.test(word);
// A tool's name starts with what it does. A name in backticks that starts this way, with more words after it, is
// taken to name a tool.
const TOOL_NAME = /^(search|get|list|save|link|unlink|show|read|upload|remember|update|lookup|delete|restore|ingest)(_[a-z]+)+$/;

/** Every Markdown file of a skill, its references included. */
function skillFiles(name) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (e.name.endsWith(".md")) out.push(join(dir, e.name));
    }
  };
  walk(join(folderOf(name), name));
  return out;
}
const namesIn = (folder) => readdirSync(folder, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
const SERVED_NAMES = namesIn(SERVED_SKILLS), PLUGIN_NAMES = namesIn(PLUGIN_SKILLS);
const SKILL_NAMES = [...SERVED_NAMES, ...PLUGIN_NAMES];
const ROUTINE_SKILLS = ["business", "purpose", "interview", "design"];
const GUIDE_SKILLS = ["getting-started", "support"];

test("the connector's tools are read from its source", () => {
  for (const name of ["search", "get_record", "list_records", "save_record", "link_records", "show_graph"]) assert.ok(TOOLS.has(name), name);
});

test("every connector tool a skill names is one fabrik-apps serves", () => {
  const unknown = [];
  for (const name of SKILL_NAMES) {
    for (const file of skillFiles(name)) {
      for (const [, word] of read(file).matchAll(/`([a-z][a-z_]*)`/g)) {
        const browser = BROWSE_SKILLS.includes(name) && BROWSER.has(word);
        if (TOOL_NAME.test(word) && !TOOLS.has(word) && !COMMAND.has(word) && !ARGUMENTS.has(word) && !CLIENT.has(word) && !browser) unknown.push(`${name}: ${word}`);
      }
    }
  }
  assert.deepEqual([...new Set(unknown)], []);
});

test("every browser tool a skill names is one of Claude in Chrome's or the built-in browser's, in a browse skill", () => {
  const wrong = [];
  for (const name of SKILL_NAMES) {
    for (const file of skillFiles(name)) {
      for (const [, word] of read(file).matchAll(/`([a-z][a-z_]*)`/g)) {
        if (!BROWSER_NAME(word) || TOOLS.has(word) || COMMAND.has(word)) continue;
        if (!BROWSE_SKILLS.includes(name) || !BROWSER.has(word)) wrong.push(`${name}: ${word}`);
      }
    }
  }
  for (const name of BROWSE_SKILLS) assert.ok(SKILL_NAMES.includes(name), `no skill ${name}`);
  assert.deepEqual([...new Set(wrong)], []);
});

test("every skill the agent loads is a folder of the plugin's skills, and every skill it reads is one the connector serves", () => {
  const agent = read(PLUGIN, "agents", "assistant.md");
  const loaded = [...new Set([...agent.matchAll(/fabrik:([a-z][a-z-]*)/g)].map((m) => m[1]))];
  assert.deepEqual(loaded.filter((name) => !existsSync(join(PLUGIN_SKILLS, name, "SKILL.md"))), []);
  const read_ = [...new Set([...agent.matchAll(/the `([a-z][a-z-]*)` skill/g)].map((m) => m[1]))];
  for (const name of [...ROUTINE_SKILLS, ...GUIDE_SKILLS]) assert.ok(read_.includes(name), `the agent never reads the ${name} skill`);
  assert.deepEqual(read_.filter((name) => !SERVED_NAMES.includes(name)), []);
  assert.match(agent, /read each one that is missing with its `read_skill` tool/);
  assert.match(agent, /no `read_skill` tool, it hasn't been updated yet/);
});

// The functions run_function runs, read from the connector's functions.ts, and the three fabrik_ names a served skill
// may hold that it never runs: a schema, and the two functions that carry a shared login's password.
const FUNCTION_LIST = [...read(CONNECTOR, "functions.ts").matchAll(/^\s+(fabrik_[a-z_]+): "(read|change)",$/gm)].map((m) => ({ name: m[1], kind: m[2] }));
// fabrik_claim_extraction and fabrik_record_extractions are called only by fabrik work on the computer.
const LEFT_OUT = ["fabrik_private", "fabrik_save" + "_login", "fabrik_open" + "_login", "fabrik_claim_extraction", "fabrik_record_extractions"];

test("no skill is both served by the connector and kept in the plugin", () => {
  assert.ok(SERVED_NAMES.length === 25 && PLUGIN_NAMES.length === 12, `${SERVED_NAMES.length} served, ${PLUGIN_NAMES.length} in the plugin`);
  assert.deepEqual(SERVED_NAMES.filter((name) => PLUGIN_NAMES.includes(name)), []);
  for (const name of SERVED_NAMES) assert.match(read(SERVED_SKILLS, name, "SKILL.md"), new RegExp(`^---\nname: ${name}\n`), name);
});

test("no served skill names the fabrik command, a host's prefixed tool name or a business", () => {
  const wrong = [];
  for (const name of SERVED_NAMES) {
    for (const file of skillFiles(name)) {
      const text = read(file).replaceAll("https://github.com/Kinetik-Infotech/fabrik", "");
      for (const word of ["fabrik.mjs", "mcp__", "Kinetik"]) if (text.includes(word)) wrong.push(`${file.slice(ROOT.length + 1)}: ${word}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("every fabrik function a served skill names is one run_function runs, or one it leaves out", () => {
  const names = new Set(FUNCTION_LIST.map((f) => f.name));
  assert.ok(names.size >= 40, `functions.ts lists ${names.size}`);
  const missing = new Set();
  for (const name of SERVED_NAMES) for (const file of skillFiles(name)) {
    for (const [word] of read(file).matchAll(/\bfabrik_[a-z_]+/g)) if (!names.has(word) && !LEFT_OUT.includes(word)) missing.add(word);
  }
  assert.deepEqual([...missing], []);
  assert.deepEqual(LEFT_OUT.filter((name) => names.has(name)), []);
});

test("each function run_function runs is a read exactly when fabrik defines it as stable, or as volatile only to log its refusal", () => {
  const sql = [join(ROOT, "setup", "setup.sql"), ...readdirSync(join(ROOT, "setup", "upgrades")).filter((f) => f.endsWith(".sql")).map((f) => join(ROOT, "setup", "upgrades", f))]
    .map((f) => read(f)).join("\n");
  const wrong = [];
  for (const { name, kind } of FUNCTION_LIST) {
    const defs = [...sql.matchAll(new RegExp(`create (?:or replace )?function fabrik\\.${name}\\([\\s\\S]*?\\bas \\$[\\s\\S]*?\\$\\w*\\$;?\\n`, "gi"))].map((m) => m[0]);
    if (!defs.length) { wrong.push(`${name}: not defined`); continue; }
    const head = defs.at(-1).slice(0, defs.at(-1).search(/\bas \$/i));
    const stable = /\blanguage\s+\w+\s+stable\b/i.test(head);
    // A read that refuses logs the refusal, which a stable function can't: PostgREST runs one read only.
    const logsRefusal = /fabrik_private\.log_refusal\(/.test(defs.at(-1));
    if (kind === "read" ? !(stable || logsRefusal) : stable) wrong.push(`${name}: ${kind}, but ${stable ? "stable" : "not stable"}`);
  }
  assert.deepEqual(wrong, []);
});

test("build.mjs skills refuses a skill whose frontmatter sets allowed-tools, and no served skill sets it", () => {
  const folder = mkdtempSync(join(tmpdir(), "fabrik-skills-"));
  try {
    for (const name of ["plain", "tooled"]) mkdirSync(join(folder, name));
    writeFileSync(join(folder, "plain", "SKILL.md"), "---\nname: plain\ndescription: Use when testing.\n---\n\nBody.\n");
    assert.equal(readSkills(folder).length, 1);
    writeFileSync(join(folder, "tooled", "SKILL.md"), "---\nname: tooled\ndescription: Use when testing.\nallowed-tools: Bash\n---\n\nBody.\n");
    assert.throws(() => readSkills(folder), /tooled\/SKILL\.md .* sets allowed-tools/);
    assert.throws(() => skillsSource(folder), /sets allowed-tools/);
    // The same, saved with Windows line endings, and a SKILL.md with no frontmatter at all.
    writeFileSync(join(folder, "tooled", "SKILL.md"), "---\r\nname: tooled\r\ndescription: Use when testing.\r\nallowed-tools: Bash\r\n---\r\n\r\nBody.\r\n");
    assert.throws(() => readSkills(folder), /tooled\/SKILL\.md .* sets allowed-tools/);
    writeFileSync(join(folder, "tooled", "SKILL.md"), "allowed-tools: Bash\n\nBody.\n");
    assert.throws(() => readSkills(folder), /tooled\/SKILL\.md .* has no frontmatter/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
  assert.equal(readSkills().length, 35);
});

// Each sentence of a skill's Markdown, a line break ending one too.
const sentencesOf = (text) => text.split(/(?<=[.!?])\s+|\n/);

test("a plugin skill names a served skill as the connector's, never as fabrik:<name>, which the Skill tool cannot load", () => {
  const wrong = [];
  for (const name of PLUGIN_NAMES) for (const file of skillFiles(name)) {
    for (const [, named] of read(file).matchAll(/fabrik:([a-z][a-z-]*)/g)) if (SERVED_NAMES.includes(named)) wrong.push(`${name}: fabrik:${named}`);
  }
  assert.deepEqual([...new Set(wrong)], []);
});

test("a served skill names a plugin skill only in a sentence that says it needs the fabrik plugin", () => {
  const wrong = [];
  for (const name of SERVED_NAMES) for (const file of skillFiles(name)) {
    for (const sentence of sentencesOf(read(file))) {
      for (const [, named] of sentence.matchAll(/`fabrik:([a-z][a-z-]*)`/g)) {
        if (PLUGIN_NAMES.includes(named) && !/fabrik plugin/.test(sentence)) wrong.push(`${file.slice(ROOT.length + 1)}: ${sentence.slice(0, 120)}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("a served skill names a tool only the plugin has only in a section that says it needs the fabrik plugin", () => {
  // The plugin's own tools that the connector has no tool of the same name for.
  const pluginOnly = [...COMMAND].filter((t) => !TOOLS.has(t));
  const wrong = [];
  for (const name of SERVED_NAMES) for (const file of skillFiles(name)) {
    // A section runs from one heading to the next, and the text before the first heading is the skill's opening.
    for (const section of read(file).split(/\n(?=#{2,3} )/)) {
      const words = [...new Set([...section.matchAll(/`([a-z][a-z_]*)`/g)].map((m) => m[1]).filter((w) => pluginOnly.includes(w)))];
      if (words.length && !/fabrik plugin/.test(section)) wrong.push(`${file.slice(ROOT.length + 1)}: ${section.split("\n")[0].slice(0, 60)}: ${words.join(", ")}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("each tool the connector says to read a skill before is a connector tool, and its skill is served and names it", () => {
  const served = read(CONNECTOR, "served.ts");
  const block = /export const SKILL_OF[^{]*\{([\s\S]*?)\}\);/.exec(served)?.[1] ?? "";
  // Every entry, its key quoted or not, so an entry the pattern can't read fails rather than drops out.
  const entries = block.split(/,\s*/).map((e) => e.trim()).filter(Boolean);
  const pairs = entries.map((e) => /^"?([a-z_]+)"?: "([a-z-]+)"$/.exec(e)).map((m, i) => m ? [m[1], m[2]] : [entries[i], null]);
  const noSkill = [.../export const NO_SKILL[^[]*\[([\s\S]*?)\]\);/.exec(served)?.[1].matchAll(/"([a-z_]+)"/g) ?? []].map((m) => m[1]);
  // The records skill's opening paragraph names every tool, so a tool mapped to records must be named after it.
  const recordsSteps = skillFiles("records").map((f) => read(f)).join("\n").split("\n").filter((l) => !l.startsWith("Every task is a call to a tool")).join("\n");
  const wrong = [];
  for (const [tool, skill] of pairs) {
    if (skill === null) wrong.push(`${tool}: not an entry this test reads`);
    else if (!TOOLS.has(tool)) wrong.push(`${tool}: not a connector tool`);
    else if (!SERVED_NAMES.includes(skill)) wrong.push(`${tool}: ${skill} is not a served skill`);
    else {
      // The skill a tool names is the served skill whose steps name the tool most, the records skill's opening list aside.
      const count = (name) => (name === "records" ? recordsSteps : skillFiles(name).map((f) => read(f)).join("\n")).split(`\`${tool}\``).length - 1;
      const most = Math.max(...SERVED_NAMES.map(count));
      if (count(skill) === 0) wrong.push(`${tool}: the ${skill} skill's steps never name it`);
      else if (count(skill) < most) wrong.push(`${tool}: ${SERVED_NAMES.filter((n) => count(n) === most).join(", ")} names it more than ${skill}`);
    }
  }
  assert.deepEqual(wrong, []);
  // Every connector tool names a skill or is left out on purpose, and none is both.
  const mapped = pairs.map(([tool]) => tool);
  assert.deepEqual([...TOOLS].filter((t) => !mapped.includes(t) && !noSkill.includes(t)).sort(), [], "tools with no skill and not in NO_SKILL");
  assert.deepEqual(mapped.filter((t) => noSkill.includes(t)), [], "tools in both lists");
  assert.deepEqual(noSkill.filter((t) => !TOOLS.has(t)), [], "NO_SKILL names a tool the connector doesn't have");
});

test("skills.ts and the connector's humanizer checks are what build.mjs skills makes, the same bytes each time", () => {
  assert.equal(read(SKILLS_FILE), skillsSource());
  assert.equal(skillsSource(), skillsSource());
  assert.equal(read(CHECKS_FILE), checksSource());
  const served = readSkills();
  assert.equal(served.length, 35);
  assert.deepEqual(served.map((f) => f.path), [...served.map((f) => f.path)].sort());
});

test("the routine skills and their references pass the humanizer's checks", () => {
  for (const name of ROUTINE_SKILLS) {
    const files = skillFiles(name);
    assert.ok(files.length > 0, `${name} has no skill`);
    for (const file of files) assert.deepEqual(check(read(file)), [], file);
  }
  for (const file of ["tools.md", "execution-and-authority.md"]) assert.ok(existsSync(join(SKILLS, "design", "references", file)), file);
});

test("the paragraph the email guide gives the status block passes the humanizer's checks", () => {
  const paragraph = read(join(ROOT, "docs", "guides", "10-email.md")).split("\n").find((l) => l.includes("The Keep this mailbox current switch"));
  assert.ok(paragraph, "the email guide has no status block paragraph");
  assert.deepEqual(check(paragraph), []);
});

test("each guide a skill names is one of fabrik's guides", () => {
  const guides = readGuides();
  const topics = new Set(guides.map((g) => g.topic));
  assert.equal(topics.size, guides.length, "two guides share a topic");
  const unknown = [];
  for (const name of SKILL_NAMES) {
    for (const file of skillFiles(name)) {
      for (const m of read(file).matchAll(/The guide is `([a-z0-9-]+)`|`([a-z0-9-]+)` guide\b/g)) {
        const topic = m[1] ?? m[2];
        if (!topics.has(topic)) unknown.push(`${name}: ${topic}`);
      }
    }
  }
  assert.deepEqual(unknown, []);
});

/** The getting-started skill's stages: each numbered section after the mode, by its heading and its text. */
function stages() {
  const text = read(SKILLS, "getting-started", "SKILL.md");
  return [...text.matchAll(/\n## (\d+)\. ([^\n]+)\n([\s\S]*?)(?=\n## |$)/g)].map((m) => ({ heading: m[2], text: m[3] }));
}

test("getting started is one conversation, with no lessons, its stages running from the business to the design in force", () => {
  const text = read(SKILLS, "getting-started", "SKILL.md");
  assert.doesNotMatch(text, /\blessons?\b/i);
  const skills = ["fabrik:business", "fabrik:purpose", "fabrik:interview", "fabrik:design"];
  // Each routine skill is named first in its own stage, and the stages come in Decided's order.
  const all = stages();
  const first = skills.map((skill) => all.findIndex((s) => s.text.includes(`\`${skill}\``)));
  first.forEach((at, i) => assert.ok(at >= 0, `no stage names ${skills[i]}`));
  assert.deepEqual([...first].sort((a, b) => a - b), first, `the stages name ${skills.join(", ")} out of order`);
  const order = ["who", "business", "objective", "today", "design", "in force"];
  const at = order.map((word) => all.findIndex((s) => s.heading.toLowerCase().includes(word)));
  order.forEach((word, i) => assert.ok(at[i] >= 0, `no stage's heading names ${word}`));
  assert.deepEqual([...at].sort((a, b) => a - b), at, `the stages' headings run out of order: ${all.map((s) => s.heading).join(" / ")}`);
  // The stage that saves objectives names their records, and the end shows what is left on a list card.
  assert.match(text, /`Objective: <name>`/);
  assert.match(all[0].text, /When no objective's routine has a purpose statement yet, it starts at section 4/, "section 1 has no stage for objectives without a routine");
  assert.match(all.at(-1)?.text ?? "", /list card/, "the last stage shows no list card");
});

test("the agent offers getting started when it finds no business profile, with Start and Not now", () => {
  const agent = read(PLUGIN, "agents", "assistant.md");
  const start = agent.slice(agent.indexOf("## At the start of a session"), agent.indexOf("\n## ", agent.indexOf("## At the start of a session") + 1));
  assert.match(start, /`list_records` with `kind` `model` and `title` `Business profile`/);
  assert.match(start, /"Start" and "Not now"/);
  assert.match(start, /`Getting started: not now`/, "the offer no longer heeds an owner's saved no");
  assert.doesNotMatch(start, /lesson/i);
  // An actor who is not an administrator gets no getting-started offer, so the business skill is offered instead.
  assert.match(agent, /With none, and no getting-started offer made in this session, offer the business skill once/);
  assert.doesNotMatch(read(PLUGIN, "card-rules.md"), /Start lesson/);
});

test("objectives are their own records, and a routine's purpose statement supports its objective", () => {
  const business = read(SKILLS, "business", "SKILL.md");
  assert.doesNotMatch(business, /`objective`/, "the profile's graph still holds objective nodes");
  assert.match(business, /`Objective: <name>`/);
  assert.match(business, /`properties`[^\n]*`outcome`[^\n]*`measure`/);
  const purpose = read(SKILLS, "purpose", "SKILL.md");
  assert.match(purpose, /`properties` `objective`/, "the purpose statement doesn't name its objective");
  assert.match(purpose, /in General[^\n]*`supports` link to the objective/, "the link to the objective isn't limited to General");
  // list_records matches the word anywhere in a title, so each skill that finds objectives keeps only their titles.
  assert.match(business, /keeps only the records whose title starts `Objective: `/);
  assert.match(read(SKILLS, "getting-started", "SKILL.md"), /keeping only titles that start `Objective: `/);
  assert.match(business, /replaces `properties` whole/);
});

test("getting started asks who fabrik is for before any other question, and saves the answer", () => {
  const all = stages();
  // Section 1 only finds where getting started stands; the first stage that asks the person anything is who it's for.
  assert.match(all[1]?.heading ?? "", /^Who fabrik is for$/, `the stage after where it stands is ${all[1]?.heading}`);
  assert.match(all[1].text, /a business, for their own life, or both/);
  assert.match(all[1].text, /`Getting started: who fabrik is for`/);
  assert.match(all[0].text, /With no record titled `Getting started: who fabrik is for`, it starts at section 2/);
  // A life alone has no business stage, and the agent offers getting started only with neither record.
  assert.match(all[1].text, /the person's own life alone[^\n]*skips section 3/);
  const agent = read(PLUGIN, "agents", "assistant.md");
  assert.match(agent, /When it finds none, call `list_records` with `kind` `evidence` and `title` `Getting started`/);
  assert.match(agent, /`Getting started: who fabrik is for`/, "the offer is made though the person said fabrik is for their life");
});

test("the business skill asks for the website and social media profiles before any other question", () => {
  const business = read(SKILLS, "business", "SKILL.md");
  const at = business.indexOf("\n## 2. ");
  assert.ok(at > 0, "the business skill has no section 2");
  const section = business.slice(at, business.indexOf("\n## ", at + 1));
  const asks = section.split(/(?<=\.)\s+/).filter((s) => /\basks?\b/.test(s));
  assert.match(asks[0] ?? "", /website and social media profiles/, `the first question is: ${asks[0]}`);
  assert.match(section, /`fabrik:brand`/, "the brand is not read from the website");
  assert.match(section, /only for the fields still missing/);
  assert.match(section, /can't be read/, "a page that can't be read is not named");
});

test("an objective is the outcome of one routine, with a personal or business scope", () => {
  for (const name of ["business", "getting-started"]) {
    const text = read(SKILLS, name, "SKILL.md");
    assert.match(text, /An objective is the outcome (the person wants from|of) one routine/, name);
    for (const example of ["triage my email", "plan the family's meals each week", "automate creating invoices", "create content for my social channels"])
      assert.ok(text.includes(example), `${name} lacks the example ${example}`);
  }
  const business = read(SKILLS, "business", "SKILL.md");
  assert.match(business, /`properties`[^\n]*`scope`, `personal` or `business`/);
  assert.doesNotMatch(business, /be paid for every job within a month/, "an objective is still a business result");
});

test("no stage asks which activities serve an objective", () => {
  for (const name of ["business", "getting-started", "purpose"]) {
    const text = read(SKILLS, name, "SKILL.md");
    assert.doesNotMatch(text, /activities (that )?serve|activities behind|which activities/i, name);
    assert.doesNotMatch(text, /`activities`/, `${name} still saves activities on an objective`);
  }
});

test("the interview asks whether each application must stay, and the design keeps the ones that must", () => {
  for (const name of ["interview", "design"]) assert.match(read(SKILLS, name, "SKILL.md"), /must stay/, name);
  // The answer is in the record's summary, not its title, so a changed answer is a new version of the same record.
  assert.match(read(SKILLS, "interview", "SKILL.md"), /titled `<routine>: application <application>`[^\n]*A changed answer is a new version/);
});

test("a guide saved with Windows line endings reads the same as one saved with Unix line endings", () => {
  const folder = mkdtempSync(join(tmpdir(), "guides-"));
  try {
    writeFileSync(join(folder, "01-files.md"), "# Files and search\r\n\r\nUpload a file.\r\n");
    assert.deepEqual(readGuides(folder), [{ topic: "files", title: "Files and search", text: "# Files and search\n\nUpload a file.\n" }]);
  } finally { rmSync(folder, { recursive: true }); }
});

test("guides.ts is what build.mjs guides makes from docs/guides", () => {
  assert.equal(readFileSync(GUIDES_FILE, "utf-8"), guidesSource(), "run node setup/build.mjs guides");
});

test("the guides, the getting-started and support skills and the README pass the humanizer's checks", () => {
  // A guide's line of other names, under its title, is a list for the guide tool, not prose.
  for (const g of readGuides()) assert.deepEqual(check(g.text.replace(/^<!-- Also called: .+? -->$/m, "")), [], g.topic);
  for (const name of GUIDE_SKILLS) for (const file of skillFiles(name)) assert.deepEqual(check(read(file)), [], file);
  assert.deepEqual(check(read(ROOT, "README.md")), [], "README.md");
});

// read_skill gives a file's text in the conversation only while it is well under what a client shows of a tool's answer. The
// records skill, at 114,000 characters, came back saved to a file instead, so no agent could read it.
const SERVED_FILE_LIMIT = 40000;

test(`every served skill file is under ${SERVED_FILE_LIMIT.toLocaleString("en-GB")} characters, so read_skill gives it whole`, () => {
  const over = readSkills().filter((f) => f.text.length >= SERVED_FILE_LIMIT).map((f) => `${f.path}: ${f.text.length}`);
  assert.deepEqual(over, [], "split each into a short SKILL.md and files in its references folder");
});

test("the records skill's SKILL.md names every file of its references folder, and each section is in the file it names", () => {
  const index = read(SKILLS, "records", "SKILL.md");
  const files = readdirSync(join(SKILLS, "records", "references"));
  for (const f of files) assert.match(index, new RegExp("`references/" + f.replace(".", "\\.") + "`"), f);
  for (const [, file, list] of index.matchAll(/\*\*`references\/([a-z-]+\.md)`\*\*, [^\n]*:\n\n((?:- [^\n]+\n?)+)/g)) {
    const text = read(SKILLS, "records", "references", file);
    for (const [, title] of list.matchAll(/^- (?:Section )?(.+)$/gm)) assert.ok(text.includes(`\n## ${title}\n`), `${title} is not in ${file}`);
  }
  for (let n = 1; n <= 23; n++) assert.match(index, new RegExp(`^- Section ${n}\\. `, "m"), `section ${n}`);
});

test("every pointer to a section of the records skill names the file that holds it", () => {
  const pointers = [...SERVED_NAMES.filter((n) => n !== "records").flatMap(skillFiles), ...skillFiles("actor"), ...skillFiles("print"), join(PLUGIN, "agents", "assistant.md")];
  for (const file of pointers) {
    const text = read(file);
    assert.doesNotMatch(text, /records`? skill's (section|"|problems)/, file);
    for (const [, n, ref] of text.matchAll(/[Ss]ections? (\d+)[^.]*? of the (?:connector's )?`(?:fabrik:)?records` skill's `references\/([a-z-]+\.md)`/g)) {
      assert.match(read(SKILLS, "records", "references", ref), new RegExp(`\\n## ${n}\\. `), `${file}: section ${n} is not in ${ref}`);
    }
  }
});

test("the records skill's routine in force passes the humanizer's checks", () => {
  const records = read(SKILLS, "records", "references", "routines-and-problems.md");
  const at = records.indexOf("## The routine in force");
  assert.ok(at > 0, "the records skill has no section The routine in force");
  const section = records.slice(at, records.indexOf("\n## ", at + 1));
  assert.deepEqual(check(section), []);
  for (const name of ["list_records", "get_record", "search"]) assert.match(section, new RegExp("`" + name + "`"));
});

test("the records skill follows each step's attributes, and offers a gap as a new version before going on", () => {
  const records = read(SKILLS, "records", "references", "routines-and-problems.md");
  const at = records.indexOf("## The routine in force");
  const section = records.slice(at, records.indexOf("\n## ", at + 1));
  for (const name of ["confirmed_by", "auto_for", "cases", "settings"]) assert.match(section, new RegExp("`" + name + "`"), name);
  assert.match(section, /never given a default/);
  assert.match(section, /Hands a step over to the person where its `settings` lack a value/);
  assert.match(section, /whatever `auto_for` says/);
  assert.match(section, /offers the change as a new version of the routine before the work goes on/);
  // Only `nobody` runs a step without asking: a routine saved without `confirmed_by` still asks.
  assert.match(section, /`confirmed_by` is `nobody`, or its `auto_for`/);
  assert.match(section, /`confirmed_by` is missing or empty asks the person who asked/);
  assert.doesNotMatch(section, /`confirmed_by` is empty|At a gap/);
  assert.match(section, /not a `gap` node, which is part of the routine/);
  const agent = read(PLUGIN, "agents", "assistant.md");
  assert.match(agent, /Offer the change as a new version of the routine before you go on/);
  assert.match(agent, /`confirmed_by` is missing or empty waits until the person confirms it/);
  assert.match(agent, /A `gap` node is part of the routine, and needs no change/);
  assert.doesNotMatch(agent, /When the person asks to work differently from the routine, do as they ask\. Then offer/);
});

test("no skill or the agent gives a step attribute a value, such as a person, a customer or an amount", () => {
  const files = [...SKILL_NAMES.flatMap(skillFiles), join(PLUGIN, "agents", "assistant.md")];
  const step = /`(confirmed_by|auto_for|cases|settings)`/;
  const value = /[\w.%+-]+@[\w-]+\.[\w.]+|[£$€]\s?\d|"(auto_for|customers|sources|cases|settings)"\s*:\s*[[{]\s*["\d{[]/;
  const found = files.flatMap((file) => read(file).split("\n").filter((line) => step.test(line) && value.test(line)).map((line) => `${file}: ${line}`));
  assert.deepEqual(found, []);
});

test("an SOP is printed from the version in force, not an approved version", () => {
  for (const file of [join(PLUGIN_SKILLS, "print", "SKILL.md"), join(PLUGIN_SKILLS, "print", "sop_page.py"), join(PLUGIN, "cli", "lib", "pages.mjs")]) {
    const text = read(file);
    assert.doesNotMatch(text, /approved (model )?version|approved design/i, file);
    assert.match(text, /version in force/, file);
  }
});

test("no skill, nor the agent or the README, names another product's commands or names", () => {
  const files = [...SKILL_NAMES.flatMap(skillFiles), join(PLUGIN, "agents", "assistant.md"), join(ROOT, "README.md")];
  // The other product's names, its short name and its command prefix, in base64 so this file doesn't spell them out.
  const [prefix, short, ...full] = ["aHRf", "aGVk", "SFVNVkk=", "SHVtYW50cmE="].map((b) => Buffer.from(b, "base64").toString());
  const pattern = new RegExp(`\\b${prefix}[a-z_]+|\`${short}\\b|\\b${short}:[a-z]|${full.join("|")}`, "g");
  const found = files.flatMap((file) => [...read(file).matchAll(pattern)].map((m) => `${file}: ${m[0]}`));
  assert.deepEqual(found, []);
});

test("fabrik's copy of the humanizer's checks is the humanizer's file below its header", () => {
  const copy = read(PLUGIN, "cli", "lib", "humanizer-checks.mjs");
  const source = read(ROOT, "plugins", "humanizer", "skills", "translate", "references", "checks.mjs");
  assert.equal(copy.slice(copy.indexOf("\n\n") + 2), source);
});

test("no text the agent or the person reads uses yes as a noun", () => {
  const files = [
    join(PLUGIN, "agents", "assistant.md"), join(PLUGIN, "card-rules.md"),
    ...SKILL_NAMES.flatMap(skillFiles),
    ...readdirSync(join(ROOT, "docs", "guides")).filter((f) => f.endsWith(".md")).map((f) => join(ROOT, "docs", "guides", f)),
    join(ROOT, "README.md"), join(ROOT, "AGENT-SETUP.md"),
    ...readdirSync(CONNECTOR).filter((f) => f.endsWith(".ts")).map((f) => join(CONNECTOR, f)),
  ];
  const found = files.flatMap((file) => check(read(file)).filter((x) => x.rule === "yes-as-a-noun").map((x) => `${file}: ${x.at}`));
  assert.deepEqual(found, []);
});

test("the business skill asks which applications the business can't work without, and not what it must work within", () => {
  const skill = readFileSync(new URL("../../../setup/skills/business/SKILL.md", import.meta.url), "utf-8");
  assert.match(skill, /which of those applications the business can't work without/);
  assert.match(skill, /`essential` true/);
  assert.doesNotMatch(skill, /must work within|`constraint`/);
});

// The skills that need the card rules and the question hook, which reach only a session on fabrik's agent. Run
// elsewhere, such as in fabrik's source folder, each stops before it asks or saves anything.
const AGENT_SKILLS = ["getting-started", "business", "interview", "design", "purpose", "brand"];

test("each skill that needs fabrik's agent opens by checking the session runs as fabrik:assistant", () => {
  for (const name of AGENT_SKILLS) {
    const body = read(SKILLS, name, "SKILL.md").replace(/^---\n[\s\S]*?\n---\n/, "").trim();
    const opening = body.split(/\n## /)[0].split("\n").slice(1).join("\n").trim().split(/\n\n/).slice(0, 2).join("\n\n");
    assert.match(opening, /^This skill runs only as fabrik's assistant, `fabrik:assistant`\./, name);
    assert.match(opening, /`\.claude\/settings\.json`/, name);
    assert.match(opening, /`~\/fabrik`/, name);
    assert.match(opening, /stop/i, name);
  }
});
