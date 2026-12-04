// Which chats a check saves in fabrik: the person's save list, kept in choice.json in the keys folder, on this
// computer alone.
//
// Each chat the person has chosen is either saved or skipped. A saved chat goes to fabrik at each check. A skipped
// chat's messages are deleted from this computer at the next check and never reach fabrik. `others` says what happens
// to every chat not on the list: "save", as before there was a list, or "wait", where its messages wait on this
// computer until the person chooses.
//
// A direct chat can reach the check under its phone number or under its LID, WhatsApp's internal id for a person, so a
// choice made under either name holds for both.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { chatKind } from "./handler.mjs";

export const CHOICE = "choice.json";
export const OTHERS = ["save", "wait"];

/** The save list: { others, save: [jid], skip: [jid] }. With no list, every chat is saved. */
export function readChoice(dir) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(join(dir, CHOICE), "utf8")) ?? {}; } catch { /* no list yet */ }
  const jids = list => (Array.isArray(list) ? list.filter(j => chatKind(j)) : []);
  return { others: OTHERS.includes(raw.others) ? raw.others : "save", save: jids(raw.save), skip: jids(raw.skip) };
}

export function writeChoice(dir, choice) {
  const file = join(dir, CHOICE);
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify({ others: choice.others, save: [...new Set(choice.save)], skip: [...new Set(choice.skip)] }, null, 1), { mode: 0o600 });
  renameSync(temp, file);
}

/** A chat's names: its JID, its other JID, and the other one `lids` pairs with either. */
export function namesOf(jid, alt, lids = {}) {
  const names = new Set([jid, alt].filter(Boolean));
  for (const n of [...names]) {
    if (lids[n]) names.add(lids[n]);
    for (const [lid, pn] of Object.entries(lids)) if (pn === n) names.add(lid);
  }
  return names;
}

/** "save", "skip" or "wait" for a chat, by any of its names. */
export function decide(names, choice) {
  const any = list => list.some(j => names.has(j));
  if (any(choice.skip)) return "skip";
  if (any(choice.save)) return "save";
  return choice.others === "wait" ? "wait" : "save";
}

/** The waiting messages split by the list: { save, skip, wait }, each a list of records. */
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
