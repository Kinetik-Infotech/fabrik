export const MODEL = "claude-haiku-5-5";
export const MAX_TOKENS = 16000;

export const LIMITS = { entities: 100, relations: 200, name: 200, type: 100, description: 2000 };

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

export function systemPrompt(rules, classes, relationships, instances = []) {
  return `${rules}\n\n**The glossary's classes:**\n\n${classes.map(r => `- ${r.term}`).join("\n")}\n\n**The glossary's relationships:**\n\n${
    relationships.map(r => `- ${r.term}, from a ${r.from_class} to a ${r.to_class}`).join("\n") || "- The glossary has no relationships yet. Give no relations."}${
    instances.length ? `\n\n**The glossary's terms of a class:**\n\n${instances.map(r =>
      `- ${r.term}, a ${r.class}${r.broader ? ` under ${r.broader}` : ""}: ${r.definition}`).join("\n")}` : ""}`;
}

export function partBlock(text, id = null) {
  return `${id ? `<part id="${id}">` : "<part>"}\n${String(text).replace(/<(?=\s*\/?\s*part\b)/gi, "&lt;")}\n</part>`;
}
