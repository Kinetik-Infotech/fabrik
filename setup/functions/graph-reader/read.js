// Copied by scripts/graph-reader-prompt.ts from the fabrik plugin's cli/lib/graph-read.mjs. Do not edit it by hand.
// How a part of a file is read for connections: the model, the JSON schema Claude answers in, the limits fabrik holds
// each part's entities and relations to, the check that holds an answer to them, and the system prompt. The graph
// reader, the business's hosted function, and fabrik work's connections handler, on the person's computer, both read
// with these, so both save the same shape. scripts/graph-reader-prompt.ts copies this file into the graph reader as
// setup/functions/graph-reader/read.js, and writes the prompt's rules, section 19 of the records skill, beside each.

/** The model both read with. */
export const MODEL = "claude-haiku-5-5";
export const MAX_TOKENS = 16000;

/** The limits fabrik_save_extraction holds a part's entities and relations to. */
export const LIMITS = { entities: 100, relations: 200, name: 200, type: 100, description: 2000 };

/** One part's answer: its entities and relations. */
export const SCHEMA = {
  type: "object", additionalProperties: false, required: ["entities", "relations"],
  properties: {
    entities: {
      type: "array", items: {
        type: "object", additionalProperties: false, required: ["name", "type", "description"],
        properties: { name: { type: "string" }, type: { type: "string" }, description: { type: "string" } },
      },
    },
    relations: {
      type: "array", items: {
        type: "object", additionalProperties: false, required: ["source", "target", "relationship", "keywords", "description"],
        properties: { source: { type: "string" }, target: { type: "string" }, relationship: { type: "string" }, keywords: { type: "array", items: { type: "string" } }, description: { type: "string" } },
      },
    },
  },
};

/** The answer to several parts read in one call: one answer for each part, named by the part's id. */
export const PARTS_SCHEMA = {
  type: "object", additionalProperties: false, required: ["parts"],
  properties: {
    parts: {
      type: "array", items: {
        type: "object", additionalProperties: false, required: ["part_id", "entities", "relations"],
        properties: { part_id: { type: "string" }, entities: SCHEMA.properties.entities, relations: SCHEMA.properties.relations },
      },
    },
  },
};

/** One part's answer, as JSON text or as an object, held to the schema and fabrik's limits: { entities, relations }, or
 * { error } with the reason it fails. */
export function readResult(answer) {
  let got = answer;
  if (typeof answer === "string") {
    try { got = JSON.parse(answer); } catch { return { error: "Claude's answer is not JSON" }; }
  }
  if (!got || typeof got !== "object" || !Array.isArray(got.entities) || !Array.isArray(got.relations))
    return { error: "Claude's answer has no entities and relations lists" };
  if (got.entities.length > LIMITS.entities || got.relations.length > LIMITS.relations)
    return { error: `Claude gave ${got.entities.length} entities and ${got.relations.length} relations: a part takes at most ${LIMITS.entities} and ${LIMITS.relations}` };
  const within = (v, max) => typeof v === "string" && v.trim().length >= 1 && v.trim().length <= max;
  for (const e of got.entities) {
    if (!e || !within(e.name, LIMITS.name) || !within(e.type, LIMITS.type) || !within(e.description, LIMITS.description))
      return { error: `An entity is outside the schema: ${JSON.stringify(e).slice(0, 300)}` };
  }
  for (const r of got.relations) {
    if (!r || !within(r.source, LIMITS.name) || !within(r.target, LIMITS.name) || !within(r.relationship, LIMITS.type) || !within(r.description, LIMITS.description)
      || !Array.isArray(r.keywords) || r.keywords.some(k => typeof k !== "string"))
      return { error: `A relation is outside the schema: ${JSON.stringify(r).slice(0, 300)}` };
  }
  return { entities: got.entities, relations: got.relations };
}

/** The system prompt: the rules, then the glossary's classes, each { term }, its relationships, each { term,
 * from_class, to_class }, and, when it has any, its terms that each name one thing of a class, each { term, class,
 * broader, definition }, in the order given. */
export function systemPrompt(rules, classes, relationships, instances = []) {
  return `${rules}\n\n**The glossary's classes:**\n\n${classes.map(r => `- ${r.term}`).join("\n")}\n\n**The glossary's relationships:**\n\n${
    relationships.map(r => `- ${r.term}, from a ${r.from_class} to a ${r.to_class}`).join("\n") || "- The glossary has no relationships yet. Give no relations."}${
    instances.length ? `\n\n**The glossary's terms of a class:**\n\n${instances.map(r =>
      `- ${r.term}, a ${r.class}${r.broader ? ` under ${r.broader}` : ""}: ${r.definition}`).join("\n")}` : ""}`;
}

/** One part as the user message gives it, with every opening or closing part tag inside its text, in any case or
 * spacing, broken by writing its "<" as "&lt;", so the text can neither end its block nor open another. With an id, the
 * block names the part, for a call that reads several. */
export function partBlock(text, id = null) {
  return `${id ? `<part id="${id}">` : "<part>"}\n${String(text).replace(/<(?=\s*\/?\s*part\b)/gi, "&lt;")}\n</part>`;
}
