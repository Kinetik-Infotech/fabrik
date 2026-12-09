// The skills this connector serves, and the tools that let a session with no fabrik plugin do what those skills say.
// skills.ts holds the skills' files, which setup/build.mjs skills writes from setup/skills/. The catalog is built once
// per cold start and attached to each request's server, so a host that takes the MCP Skills extension (SEP-2640) lists
// them with skills/list and reads them with resources/read, at skill://fabrik/<name>/SKILL.md. A host that ignores the
// extension reads the index the instructions end with, and calls read_skill. The catalog reads no records, so a person
// with no grant gets the skills, as guide gives the guides.
//
// run_function runs one fabrik database function as the person, so the database's grants still apply. It runs only
// the functions functions.ts lists, and refuses any other before calling fabrik. check_text runs the humanizer's
// checks, which the writing skill names. list_files lists a folder of a scope's files in Storage, with the person's own
// token.
import { z } from "npm:zod@4.3.6";
import { memorySkillFiles, type Skill, type SkillSource, SkillsExtension } from "npm:@modelcontextprotocol/server@2.4.0/ext/skills";
import { answer, call, type Ctx, refused, scopeOf, tool } from "./tool.ts";
import { SKILLS } from "./skills.ts";
import { FUNCTIONS, functionsOf } from "./functions.ts";
import { forgetBrand } from "./brand.ts";
import { check } from "./humanizer-checks.mjs";

/** Where every served skill's URI starts. */
export const SKILL_ROOT = "skill://fabrik/";
/** How long a host may keep the skills it read before asking again, and that it keeps them for this person alone. */
const CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "private" as const };

/** The catalog the SDK builds from skills.ts, which checks each skill's name, files and size. */
const catalog = await SkillsExtension.load(memorySkillFiles(SKILLS), { prefix: "fabrik", cacheHint: CACHE_HINT, strict: true });

/** The served skills, sorted by URI. */
export const SERVED: readonly Skill[] = catalog.entries;
/** The served skills' names, in order. */
export const SKILL_NAMES = SERVED.map((s) => String(s.frontmatter.name));
/** Each served file's path in skills.ts, by its URI. */
const PATH_OF = new Map(Object.keys(SKILLS).map((path) => [SKILL_ROOT + path, path]));

/**
 * The catalog, served without directory reads: a host reads each file by the URI skills/list gives it, and needs no
 * listing of a skill's folders. The SDK's own catalog would declare directoryRead, so this source gives its entries
 * and files without it.
 */
const source: SkillSource = {
  list: () => Promise.resolve({ skills: [...SERVED] }),
  get: (uri) => Promise.resolve(SERVED.find((s) => s.uri === uri)),
  read: (uri) => {
    const path = PATH_OF.get(uri);
    return Promise.resolve(path === undefined ? undefined : { text: SKILLS[path], mimeType: "text/markdown" });
  },
  listResources: () => Promise.resolve(SERVED.map((s) => ({
    uri: s.uri, name: String(s.frontmatter.name), description: String(s.frontmatter.description), mimeType: "text/markdown",
  }))),
};
export const SKILLS_EXTENSION = new SkillsExtension({ source, cacheHint: CACHE_HINT, strict: true });

/** A description's first sentence. */
const firstSentence = (text: string) => (/^.*?[.!?](?=\s|$)/s.exec(text.trim())?.[0] ?? text.trim()).replace(/\s+/g, " ");

/** The index the instructions end with: one line for each served skill, with its name, URI and first sentence. Its
 * opening line writes read_skill's call out in full, since an app may call the tool before it has loaded its schema, and
 * then sends only the arguments the instructions show. */
export const READ_SKILL_CALL = 'call read_skill with {"name": "<name>"}, such as {"name": "board"}, the skill\'s name as listed below';
export const SKILL_INDEX = `Before a task, read the skill below that fits it: by its skill:// URI, or ${READ_SKILL_CALL}. ` +
  "A skill named fabrik:<name> is the one named <name> here, unless the fabrik plugin has its own.\n" +
  SERVED.map((s) => `- ${s.frontmatter.name} (${s.uri}): ${firstSentence(String(s.frontmatter.description))}`).join("\n");

const readSkill = tool({
  name: "read_skill",
  description: "Read one of fabrik's skills, which say how to do each kind of work in fabrik: its SKILL.md, or a supporting file with path. " +
    `Give name, one of ${SKILL_NAMES.join(", ")}. It gives the file's text, in Markdown. It reads no records.`,
  input: z.object({
    name: z.string().min(1).max(100).describe("The skill's name, such as records or board."),
    path: z.string().min(1).max(200).optional().describe("A supporting file of the skill, such as references/tools.md. SKILL.md when left out."),
  }),
  run: (_ctx, { name, path }) => {
    const skill = SERVED.find((s) => s.frontmatter.name === name.trim());
    if (!skill) return Promise.resolve(refused(`No skill is named "${name}". The skills are ${SKILL_NAMES.join(", ")}.`));
    const file = `${skill.frontmatter.name}/${(path ?? "SKILL.md").trim().replace(/^\/+/, "")}`;
    if (!(file in SKILLS)) {
      const files = Object.keys(SKILLS).filter((p) => p.startsWith(`${skill.frontmatter.name}/`)).map((p) => p.slice(String(skill.frontmatter.name).length + 1));
      return Promise.resolve(refused(`The ${skill.frontmatter.name} skill has no file "${path}". Its files are ${files.join(", ")}.`));
    }
    return Promise.resolve(answer({ name: skill.frontmatter.name, path: file.slice(String(skill.frontmatter.name).length + 1), uri: SKILL_ROOT + file, text: SKILLS[file] }));
  },
});

const runFunction = tool({
  name: "run_function",
  description: "Run one fabrik database function as the signed-in person, for a task the connector has no tool for, as fabrik's skills name it. " +
    "Give function, its name, and args, its arguments by their own names, such as p_record_id. fabrik's grants decide what it reads and changes, " +
    "and a refusal comes back in fabrik's own words. " +
    `It reads with ${functionsOf("read").join(", ")}. ` +
    `It changes fabrik with ${functionsOf("change").join(", ")}. ` +
    "Before running a change, show the person exactly what it will change and wait for their approval. It runs no other function.",
  input: z.object({
    function: z.string().min(1).max(100).describe("The function's name, such as fabrik_get_history."),
    args: z.record(z.string(), z.unknown()).optional().describe("The function's arguments, by their own names, such as {\"p_record_id\": \"...\"}. None when left out."),
  }),
  run: (ctx, a) => {
    const name = a.function.trim();
    if (!Object.hasOwn(FUNCTIONS, name)) {
      return Promise.resolve(refused(`run_function does not run ${name}; call guide with what you want to do in fabrik.`));
    }
    // A change of the brand shows on the next card at once, not after the 10 minutes the brand is kept.
    if (name === "fabrik_set_brand") return call(ctx, name, a.args ?? {}).then((r) => { forgetBrand(); return r; });
    return call(ctx, name, a.args ?? {});
  },
});

/** The most a check_text call takes, in characters. */
const TEXT_LIMIT = 200_000;

const checkText = tool({
  name: "check_text",
  description: "Check a text against the plain-English rules that can be checked: no em-dash, no sentence over 25 words, no paragraph over 6 sentences, " +
    "no inflated or self-narrating words, one name for each thing, and the others the writing skill marks. Give text, in Markdown or plain text. " +
    "It gives each finding with its rule, the words it is about and the line they are on, or no findings. It reads no records.",
  input: z.object({
    text: z.string().min(1).max(TEXT_LIMIT).describe("The text to check."),
  }),
  run: (_ctx, { text }) => {
    const plain = text.replaceAll("\r\n", "\n");
    const lines = plain.split("\n");
    const findings = (check(plain) as { rule: string; at: string }[]).map(({ rule, at }) => {
      const words = String(at).replace(/^\d+ sentences: /, "");
      // An em-dash finding gives advice, not words, and a short word is found by itself.
      const short = rule === "em-dash" ? /[—–]/ : words.length <= 8 ? new RegExp(`\\b${words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") : null;
      if (short) return { rule, at, line: lines.findIndex((l) => short.test(l)) + 1 };
      let line = 0;
      for (const size of [70, 50, 30]) {
        const probe = words.slice(0, size);
        const found = probe.length > 8 ? lines.flatMap((l, i) => (l.includes(probe) ? [i + 1] : [])) : [];
        if (found.length === 1 || (found.length && size === 30)) { line = found[0]; break; }
      }
      return { rule, at, line };
    });
    return Promise.resolve(answer({ findings }));
  },
});

/** The most entries list_files gives. */
const FILE_LIMIT = 500;

const listFiles = tool({
  name: "list_files",
  description: `List one folder of a fabrik scope's files, as the signed-in person: each entry's name, whether it is a folder, its size and when it last changed. ` +
    `Gives at most ${FILE_LIMIT} entries, and truncated when there are more. Under sources/, the newest date folder comes first. Give prefix, a folder's path, for the files in it. Needs read permission in the scope.`,
  input: z.object({
    scope: z.string().min(1).describe("The scope, by its scope_id, code or name, as list_scopes gives them."),
    prefix: z.string().max(500).optional().describe("A folder inside the scope, such as reports or reports/2026. The top when left out."),
  }),
  run: async (ctx, a) => {
    const prefix = (a.prefix ?? "").trim().replace(/^\/+|\/+$/g, "");
    if (prefix.split("/").some((part) => part === "." || part === "..") || /[\\\u0000-\u001f]/.test(prefix)) {
      return refused(`"${a.prefix}" is not a folder inside a scope.`);
    }
    const scope = await scopeOf(ctx, a.scope);
    if (typeof scope === "string") return refused(scope);
    const res = await ctx.project(`/storage/v1/object/list/${encodeURIComponent(scope.code)}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      // A source's copies sit in date folders, so under sources/ the newest comes first.
      body: JSON.stringify({ prefix, limit: FILE_LIMIT + 1, ...(/^sources(\/|$)/.test(prefix) ? { sortBy: { column: "name", order: "desc" } } : {}) }),
    });
    // deno-lint-ignore no-explicit-any
    const body: any = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(body)) return refused(`Storage could not list ${scope.name}'s files: ${body?.message ?? body?.error ?? `HTTP ${res.status}`}`);
    // Storage lists a folder as an entry with no id.
    // deno-lint-ignore no-explicit-any
    const files = body.map((one: any) => ({ name: one.name, folder: one.id === null, size: one.metadata?.size ?? null, updated: one.updated_at ?? null }));
    return answer({
      scope: scope.code, prefix, files: files.slice(0, FILE_LIMIT),
      ...(files.length > FILE_LIMIT ? { truncated: `first ${FILE_LIMIT} entries` } : {}),
    });
  },
});

/**
 * The skill to read before each tool, as each served skill's steps use the tool: an app may call a tool without reading
 * the instructions' index, so the tool's description opens by naming its skill, as a call. A tool the records skill names
 * only in its opening list of every tool, or that several skills share alike, such as the importers' contact tools, has
 * none. The plugin's skills test checks each skill is served and names its tools.
 */
export const SKILL_OF: Readonly<Record<string, string>> = Object.freeze({
  search: "records", get_record: "records", list_records: "records", save_record: "records", link_records: "records",
  unlink_records: "records", list_scopes: "records", read_file: "records", upload_file: "records", list_files: "records",
  tag_file: "records", tagged_files: "records", delete_record: "records", restore_record: "records", run_function: "records",
  show_logins: "records", show_add_person: "records", mail_draft: "records", mail_draft_send: "records", mail_send: "records",
  mail_reply: "records", mail_signature_set: "records", mail_save_attachment: "records", mail_fetch_attachment: "records",
  show_board: "board", show_graph: "graph", show_home: "outstanding",
  get_reference: "reference", save_term: "reference", save_relation_type: "reference",
  check_text: "writing", guide: "support", show_help: "support", show_connections_setup: "connections",
  calendar: "calendar", event_create: "calendar", event_update: "calendar", event_cancel: "calendar", calendar_save: "calendar",
  calendar_import: "calendar", show_calendar: "calendar",
  query_copies: "sources", take_rows: "sources", show_entity: "sources", show_learned: "sources", show_sources_setup: "sources",
  project_create: "projects", project_get: "projects", project_list: "projects", project_update: "projects",
  project_complete: "projects", task_create: "projects", task_get: "projects", task_list: "projects", task_ready: "projects",
  task_update: "projects", task_complete: "projects",
  public_agents_list: "public-agent", public_agent_create: "public-agent", public_agent_change: "public-agent",
  public_agent_remove: "public-agent", public_agent_settings: "public-agent", public_agent_settings_change: "public-agent",
  public_instructions_get: "public-agent", public_instructions_save: "public-agent", public_knowledge_get: "public-agent",
  public_knowledge_save: "public-agent", public_conversations_list: "public-agent", public_conversation_get: "public-agent",
  public_conversations_delete: "public-agent", show_public_agent_setup: "public-agent",
  show_slack_setup: "slack", show_slack_connect: "slack",
});

/**
 * The tools that name no skill, each on purpose, so a tool that drops out of SKILL_OF or a new tool with neither shows in
 * the plugin's skills test: every connector tool is in one list or the other.
 */
export const NO_SKILL: readonly string[] = Object.freeze([
  // The records skill names these only in its opening list of every tool.
  "contact_delete", "contact_export", "contact_list", "group_create", "group_manage",
  "workflow_save", "workflow_get", "workflow_list", "workflow_delete",
  "voice_get_conditioning", "voice_record_feedback", "show_records", "show_card", "show_mail_setup",
  "mail_check", "mail_list_mailboxes", "mail_read", "mail_search", "mail_fetch_body",
  "mail_draft_edit", "mail_draft_list", "mail_delete",
  // Several skills use these alike: the records, projects and import skills.
  "remember", "update_record", "ingest_document", "lookup_by_name", "contact_create", "contact_lookup", "contact_update",
  "voice_tag_content", "voice_distil_profile",
  // Every session calls these, before any skill fits.
  "profile_get", "profile_update", "read_skill",
  // Only a card calls these.
  "card_call", "card_page",
  // Only the fabrik plugin's mail_download_attachment calls this, and tools/list does not show it.
  "mail_attachment_bytes",
]);

/** What a tool's description opens with: the skill to read first, written as the call. Empty for a tool with none. */
export const skillFirst = (tool: string) => SKILL_OF[tool] ? `Read the ${SKILL_OF[tool]} skill first: read_skill {"name": "${SKILL_OF[tool]}"}. ` : "";

/** The tools of this file, in the order Claude lists them. */
export const SERVED_TOOLS = [readSkill, runFunction, checkText, listFiles];
