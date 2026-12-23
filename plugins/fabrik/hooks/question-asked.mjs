import { readFileSync, realpathSync } from "node:fs";
import { argv, stdin, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { EXTENDED, sessionAgent } from "./session-rules.mjs";

let yesAsANoun = () => false;
try { ({ yesAsANoun } = await import("../cli/lib/humanizer-checks.mjs")); } catch {}

export const WRAP_UP = "mcp__ccd_turn__wrap_up";
export const REASON = `You asked a question outside the next-step box. Ask it with ${WRAP_UP}, and leave it out of the reply. ` +
  "Where it is about rows or records, show them first on a question card with the connector's show_card, and ask its question word for word. " +
  "Where it has two answers, give them as the two buttons. Where it has more, or none, ask it in the box with no buttons.";
export const DONE_REASON = "End the turn with the next-step box and a Done button, as the card's tool says.";
export const WAITING = ["show_mail_setup", "show_connections_setup", "show_sources_setup", "show_public_agent_setup", "show_add_person",
  "show_entity", "show_logins"];
export const LIST_REASON = "You showed rows as a table in the reply. Show records on the connector's show_records card, and any other rows, " +
  "such as scopes, on a list card with show_card. Leave the table out.";

export const PREVIEW_REASON = "You showed a save's preview as a table in the reply. Show the record on a question card with the connector's " +
  "show_card, ask its question in the box with " + WRAP_UP + ", and leave the table out.";

export const CARD_REASON = "Your reply describes a card, which the person sees for themselves. Leave out each sentence about the card " +
  "or about your own steps, and say only what changed and what you need from them.";
export const YES_REASON = "You wrote yes as a noun, such as \"your yes\" or \"on their Yes\", which nobody says. " +
  "Say approval or approve instead. Ask the plain question, such as \"Save lesson 3?\", and never say what pressing a button does.";

export const NOT_DONE_REASON = "Your reply says what you haven't done or won't do until the person agrees, such as \"Nothing has been saved yet\". " +
  "The question in the box already asks for their approval. Leave that sentence out, and say only what changed and what you need from them.";

export const NOT_DONE = ["Nothing has been saved", "Nothing has been moved", "Nothing has been changed", "Nothing's been saved",
  "Nothing is saved", "Nothing is moved", "Nothing is changed", "Nothing will be saved", "Nothing gets saved",
  "Nothing moves", "Nothing changes", "I haven't saved", "I haven't moved", "I haven't changed", "I have not saved",
  "I have not moved", "I have not changed", "I'll save nothing", "I'll move nothing", "I'll change nothing",
  "I will save nothing", "I won't save", "I won't move", "I won't change", "I will not save"];
const NOT_DONE_ANYWHERE = ["nothing is saved until", "nothing moves until", "nothing changes until", "nothing is saved before"];

export function saysNotDone(text) {
  const plain = String(text ?? "").replace(/[*_`]/g, "").replace(/[\u2018\u2019]/g, "'").toLowerCase();
  if (NOT_DONE_ANYWHERE.some(p => plain.includes(p))) return true;
  const clauses = plain.split(/(?<=[.!?:;]|[.!?]["')\]])\s+|\n+|,\s*(?:and|but|so)\s+|\s+(?:and|but|so)\s+(?=i\b|nothing\b)/);
  return clauses.some(c => NOT_DONE.some(o => c.trim().startsWith(o.toLowerCase())));
}

const POINTS_AT_CARD = /\bcard (above|below)\b/i;
export const describesCard = text => POINTS_AT_CARD.test(String(text ?? ""));

export const OFFERS = ["If you'd like", "If you want", "Want me to", "Shall I", "Should I", "Would you like", "Let me know if"];

const READS = ["search", "list_records", "lookup_by_name", "list_scopes", "project_list", "task_list", "task_ready",
  "contact_list", "contact_lookup", "workflow_list", "get_reference"];

function personWrote(line) {
  if (line?.type !== "user" || line.isMeta || line.isSidechain || line.isCompactSummary) return false;
  const content = line.message?.content;
  if (typeof content === "string") return true;
  return Array.isArray(content) && content.some(b => b?.type === "text") && !content.some(b => b?.type === "tool_result");
}

export function lines(text) {
  return String(text ?? "").split("\n").filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
}

const turnLines = parsed => parsed.slice(parsed.findLastIndex(personWrote) + 1).filter(l => !l.isSidechain);

const turnBlocks = parsed => turnLines(parsed).filter(l => l.type === "assistant")
  .flatMap(l => Array.isArray(l.message?.content) ? l.message.content : []);

const resultText = b => typeof b.content === "string" ? b.content
  : Array.isArray(b.content) ? b.content.map(c => c?.text ?? "").join("\n") : "";

function results(parsed, test) {
  const ids = turnBlocks(parsed).filter(b => b?.type === "tool_use" && test(String(b.name ?? ""), b.input ?? {})).map(b => b.id);
  return turnLines(parsed).filter(l => l.type === "user")
    .flatMap(l => Array.isArray(l.message?.content) ? l.message.content : [])
    .filter(b => b?.type === "tool_result" && ids.includes(b.tool_use_id) && !b.is_error).map(resultText);
}

export const asked = parsed => results(parsed, name => name === WRAP_UP).length > 0;

export const waited = parsed => results(parsed, name => WAITING.some(w => name.startsWith("mcp__") && name.endsWith(`__${w}`))).length > 0;

const drew = (parsed, kind, prefix) => !!prefix && results(parsed, (name, input) => name === `${prefix}show_card` && input.kind === kind).length > 0;

export function connector(text) {
  return String(text ?? "").match(/"(mcp__[^"]+__)show_records"/)?.[1] ?? null;
}

function recordCount(text) {
  let value;
  try { value = JSON.parse(text); } catch { return 0; }
  if (Array.isArray(value)) return value.length;
  if (!value || typeof value !== "object") return 0;
  return Math.max(0, ...Object.values(value).map(v => Array.isArray(v) ? v.length : 0));
}

const readRecords = (parsed, prefix) => results(parsed, name => READS.some(r => name === prefix + r)).some(t => recordCount(t) >= 2);

const SAVES = ["save_record", "link_records", "unlink_records", "save_term", "save_relation_type"];

const previewed = (parsed, prefix) => results(parsed, (name, input) => input.preview === true && SAVES.some(s => name === prefix + s)).length > 0;

const shownOnCard = (parsed, prefix) => results(parsed, name => name === `${prefix}show_records`).length > 0;

export function sentBack(parsed, reason) {
  return turnLines(parsed).some(l => l.attachment?.type === "hook_blocking_error" && l.attachment.blockingError?.blockingError === reason);
}

export function tables(text) {
  let fence = null;
  const rows = String(text ?? "").split("\n").map(l => l.trim()).map(l => {
    const opens = l.match(/^(```|~~~)/)?.[1];
    if (fence) { if (opens === fence) fence = null; return ""; }
    if (opens) { fence = opens; return ""; }
    return l;
  });
  const found = [];
  rows.forEach((l, i) => {
    const rule = rows[i + 1] ?? "";
    if (!l.includes("|") || !rule.includes("|") || !/^\|?[\s|:-]*-[\s|:-]*$/.test(rule)) return;
    let n = 0;
    while ((rows[i + 2 + n] ?? "").includes("|")) n++;
    found.push(n);
  });
  return found;
}

export function questions(text) {
  let fence = null, count = 0;
  for (const line of String(text ?? "").split("\n")) {
    const opens = line.match(/^\s*(```|~~~)/)?.[1];
    if (fence) { if (opens === fence) fence = null; continue; }
    if (opens) { fence = opens; continue; }
    if (/^\s*(>|\|)/.test(line)) continue;
    count += (line.replace(/`[^`]*`/g, "").match(/\?(?=\s|$|["')\]*_])/g) ?? []).length;
  }
  return count;
}

const texts = parsed => turnBlocks(parsed).filter(b => b?.type === "text" && typeof b.text === "string").map(b => b.text);

const reply = parsed => texts(parsed).at(-1) ?? "";

const asks = parsed => turnBlocks(parsed).filter(b => b?.type === "tool_use" && b.name === WRAP_UP).map(b => String(b.input?.ask ?? ""));

const boxTexts = parsed => turnBlocks(parsed).filter(b => b?.type === "tool_use" && b.name === WRAP_UP)
  .flatMap(b => [String(b.input?.recap ?? ""), String(b.input?.ask ?? "")]);

const lastLine = parsed => reply(parsed).trim().split("\n").filter(l => l.trim()).at(-1) ?? "";

export function endsOnQuestion(parsed) {
  return questions(lastLine(parsed)) > 0;
}

export function offers(text) {
  const last = String(text ?? "").trim().replace(/[*_`]/g, "").split(/(?<=[.!?])\s+/).at(-1) ?? "";
  return OFFERS.some(o => last.toLowerCase().startsWith(o.toLowerCase()));
}

export const hasBox = text => String(text ?? "").includes(`"name":"${WRAP_UP}"`);

export function decide(input, text) {
  if (input?.stop_hook_active === true || !EXTENDED.includes(sessionAgent(input))) return null;
  const parsed = lines(text);
  const prefix = connector(text);
  if (hasBox(text) && !asked(parsed) && !sentBack(parsed, REASON) && (drew(parsed, "question", prefix) || endsOnQuestion(parsed) || offers(lastLine(parsed))))
    return { decision: "block", reason: REASON };
  if (hasBox(text) && !asked(parsed) && !sentBack(parsed, DONE_REASON) && waited(parsed)) return { decision: "block", reason: DONE_REASON };
  if (!sentBack(parsed, YES_REASON) && [...texts(parsed), ...asks(parsed)].some(t => yesAsANoun(t))) return { decision: "block", reason: YES_REASON };
  if (prefix && !sentBack(parsed, LIST_REASON) && !shownOnCard(parsed, prefix) && !drew(parsed, "list", prefix) && readRecords(parsed, prefix)
    && tables(reply(parsed)).some(n => n >= 2 && n <= 50)) return { decision: "block", reason: LIST_REASON };
  if (prefix && !sentBack(parsed, PREVIEW_REASON) && !drew(parsed, "question", prefix) && previewed(parsed, prefix) && tables(reply(parsed)).length > 0)
    return { decision: "block", reason: PREVIEW_REASON };
  if (!sentBack(parsed, CARD_REASON) && describesCard(reply(parsed))) return { decision: "block", reason: CARD_REASON };
  if (!sentBack(parsed, NOT_DONE_REASON) && [...texts(parsed), ...boxTexts(parsed)].some(saysNotDone))
    return { decision: "block", reason: NOT_DONE_REASON };
  return null;
}

const real = file => { try { return realpathSync(file); } catch { return file; } };
if (argv[1] && real(fileURLToPath(import.meta.url)) === real(argv[1])) {
  try {
    let text = "";
    for await (const chunk of stdin) text += chunk;
    const input = JSON.parse(text);
    const ours = input?.transcript_path && input.stop_hook_active !== true && EXTENDED.includes(sessionAgent(input));
    const block = ours ? decide(input, readFileSync(input.transcript_path, "utf-8")) : null;
    if (block) stdout.write(JSON.stringify(block));
  } catch {}
  process.exit(0);
}
