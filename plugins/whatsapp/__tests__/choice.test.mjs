// The save list on its own: a chat's choice by either of its names, and what each choice does to the waiting messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHOICE, decide, namesOf, readChoice, sortByChoice, writeChoice } from "../mcp/choice.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "wa-choice-"));
const KATE = "447111000111@s.whatsapp.net";
const KATE_LID = "151000111@lid";
const GROUP = "1203@g.us";

test("with no list, every chat is saved", () => {
  const d = dir();
  assert.deepEqual(readChoice(d), { others: "save", save: [], skip: [] });
  assert.equal(decide(new Set([KATE]), readChoice(d)), "save");
});

test("a list that can't be read, or holds things that aren't chats, keeps only its chats", () => {
  const d = dir();
  writeFileSync(join(d, CHOICE), JSON.stringify({ others: "never", save: [KATE, "Kate", 3], skip: "all" }));
  assert.deepEqual(readChoice(d), { others: "save", save: [KATE], skip: [] });
  writeFileSync(join(d, CHOICE), "{ cut sho");
  assert.deepEqual(readChoice(d), { others: "save", save: [], skip: [] });
});

test("the list is written for the person alone, each chat once", () => {
  const d = dir();
  writeChoice(d, { others: "wait", save: [KATE, KATE], skip: [GROUP] });
  assert.deepEqual(readChoice(d), { others: "wait", save: [KATE], skip: [GROUP] });
  assert.equal(statSync(join(d, CHOICE)).mode & 0o077, 0);
});

test("a choice made under a chat's phone number holds for its LID, and the other way round", () => {
  const lids = { [KATE_LID]: KATE };
  assert.deepEqual([...namesOf(KATE_LID, "", lids)].sort(), [KATE_LID, KATE].sort());
  assert.deepEqual([...namesOf(KATE, "", lids)].sort(), [KATE_LID, KATE].sort());
  assert.equal(decide(namesOf(KATE_LID, "", lids), { others: "wait", save: [], skip: [KATE] }), "skip");
  assert.equal(decide(namesOf(KATE, "", lids), { others: "wait", save: [KATE_LID], skip: [] }), "save");
});

test("skip wins over save, and others decides every chat not on the list", () => {
  assert.equal(decide(new Set([KATE]), { others: "save", save: [KATE], skip: [KATE] }), "skip");
  assert.equal(decide(new Set([GROUP]), { others: "save", save: [], skip: [] }), "save");
  assert.equal(decide(new Set([GROUP]), { others: "wait", save: [], skip: [] }), "wait");
});

test("waiting messages sort into save, skip and wait, in the order they came", () => {
  const m = (id, chat, alt = "") => ({ id, chat, alt });
  const records = [m("1", KATE), m("2", GROUP), m("3", KATE_LID, KATE), m("4", "447999@s.whatsapp.net")];
  const out = sortByChoice(records, { others: "wait", save: [GROUP], skip: [KATE] });
  assert.deepEqual(out.save.map(r => r.id), ["2"]);
  assert.deepEqual(out.skip.map(r => r.id), ["1", "3"]);
  assert.deepEqual(out.wait.map(r => r.id), ["4"]);
});
