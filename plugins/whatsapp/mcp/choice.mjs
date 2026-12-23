import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { chatKind } from "./handler.mjs";

export const CHOICE = "choice.json";
export const OTHERS = ["save", "wait"];

export function readChoice(dir) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(join(dir, CHOICE), "utf8")) ?? {}; } catch { }
  const jids = list => (Array.isArray(list) ? list.filter(j => chatKind(j)) : []);
  return { others: OTHERS.includes(raw.others) ? raw.others : "save", save: jids(raw.save), skip: jids(raw.skip) };
}

export function writeChoice(dir, choice) {
  const file = join(dir, CHOICE);
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ others: choice.others, save: [...new Set(choice.save)], skip: [...new Set(choice.skip)] }, null, 1), { mode: 0o600 });
  renameSync(temp, file);
}

export function namesOf(jid, alt, lids = {}) {
  const names = new Set([jid, alt].filter(Boolean));
  for (const n of [...names]) {
    if (lids[n]) names.add(lids[n]);
    for (const [lid, pn] of Object.entries(lids)) if (pn === n) names.add(lid);
  }
  return names;
}

export function decide(names, choice) {
  const any = list => list.some(j => names.has(j));
  if (any(choice.skip)) return "skip";
  if (any(choice.save)) return "save";
  return choice.others === "wait" ? "wait" : "save";
}

export function sortByChoice(records, choice, lids = {}) {
  const out = { save: [], skip: [], wait: [] };
  const known = new Map();
  for (const r of records) {
    const key = `${r.chat} ${r.alt ?? ""}`;
    if (!known.has(key)) known.set(key, decide(namesOf(r.chat, r.alt, lids), choice));
    out[known.get(key)].push(r);
  }
  return out;
}
