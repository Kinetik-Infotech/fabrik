import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportMarkdown, renderRecord, slug } from "../cli/lib/export-markdown.mjs";

const SCOPES = [
  { scope_id: "s1", code: "general", display_name: "General", description: "Everyone's records.", is_private: false },
  { scope_id: "s2", code: "owner_private", display_name: "Owner's private", is_private: true },
];
const LISTED = [
  { record_id: "r1-aaaaaaaa", scope_id: "s1", kind: "activity", title: "Plan the launch", saved_by: "Ana Costa" },
  { record_id: "r2-bbbbbbbb", scope_id: "s1", kind: "activity", title: "Book the venue", saved_by: "Ana Costa" },
  { record_id: "r3-cccccccc", scope_id: "s2", kind: "evidence", title: "Plan the launch", saved_by: "Ana Costa" },
  { record_id: "r4-dddddddd", scope_id: "s2", kind: "evidence", title: "Unreadable", saved_by: "Ana Costa" },
];
const SHOWN = {
  "r1-aaaaaaaa": { record_id: "r1-aaaaaaaa", kind: "activity", title: "Plan the launch", scope_name: "General", version_number: 3,
    saved_at: "2026-12-01T10:00:00Z", reason: "Changed the date.",
    payload: { type: "Task", description: "Line one.\nLine two.", state: "pending", tags: [] }, links: [] },
  "r2-bbbbbbbb": { record_id: "r2-bbbbbbbb", kind: "activity", title: "Book the venue", scope_name: "General", version_number: 1,
    payload: { type: "Task" }, links: [
      { relation: "parent", target_record_id: "r1-aaaaaaaa", target_title: "Plan the launch" },
      { relation: "mentions", target_record_id: "gone-0000", target_title: "Old note", target_deleted: true }] },
  "r3-cccccccc": { record_id: "r3-cccccccc", kind: "evidence", title: "Plan the launch", scope_name: "Owner's private", version_number: 1,
    payload: { summary: "A note." }, links: [{ relation: "supports", target_record_id: "r1-aaaaaaaa", target_title: "Plan the launch" }] },
};

/** A stand-in for fabrik's functions: scopes and records two to a page, each later page held to the first's cutoff. */
function fakeCall(calls = []) {
  return async (fn, args) => {
    calls.push([fn, args]);
    const page = (items, at) => ({ items: items.slice(at, at + 2), next_cursor: at + 2 < items.length ? at + 2 : null });
    if (fn === "fabrik_get_scopes") return page(SCOPES, args.p_cursor ?? 0);
    if (fn === "fabrik_find_records") return { ...page(LISTED, args.p_cursor ?? 0), cutoff: 42 };
    if (fn === "fabrik_show_record") {
      if (!SHOWN[args.p_record]) throw new Error("You may not read this record.");
      return SHOWN[args.p_record];
    }
    throw new Error(`unexpected ${fn}`);
  };
}

test("slug makes a safe file name from any title", () => {
  assert.equal(slug("Email: Re: Café order (4 Sept)"), "email-re-cafe-order-4-sept");
  assert.equal(slug("***"), "untitled");
});

test("a record is front matter, its title, its text under headings, its links and its other fields", () => {
  const md = renderRecord(SHOWN["r1-aaaaaaaa"], { savedBy: "Ana Costa" });
  assert.match(md, /^---\nrecord_id: "r1-aaaaaaaa"\nkind: "activity"\ntype: "Task"\ntitle: "Plan the launch"\nscope: "General"\nversion: 3\n/);
  assert.match(md, /saved_by: "Ana Costa"\nreason: "Changed the date."\n---\n\n# Plan the launch\n\n## Description\n\nLine one.\nLine two.\n/);
  assert.match(md, /## Fields\n\n```json\n\{\n  "state": "pending"\n\}\n```/);
  assert.doesNotMatch(md, /tags|## Links/);
});

test("the export writes every readable record by scope and kind, links them, and lists the rest", async () => {
  const folder = join(mkdtempSync(join(tmpdir(), "export-")), "out");
  const calls = [];
  const out = await exportMarkdown({ call: fakeCall(calls), folder, now: new Date("2026-12-04T09:00:00Z") });
  assert.equal(out.ok, true);
  assert.equal(out.records, 3);
  assert.equal(out.scopes, 2);
  assert.deepEqual(out.failed.map(f => f.record_id), ["r4-dddddddd"]);
  // Every page after the first is held to the first page's cutoff.
  assert.deepEqual(calls.filter(([fn]) => fn === "fabrik_find_records").map(([, a]) => a.p_cutoff), [undefined, 42]);

  const venue = readFileSync(join(folder, "general/activity/book-the-venue.md"), "utf8");
  assert.match(venue, /- parent: \[Plan the launch\]\(<plan-the-launch\.md>\)/);
  assert.match(venue, /- mentions: Old note \(gone-0000\), deleted/);
  const note = readFileSync(join(folder, "owner-s-private/evidence/plan-the-launch.md"), "utf8");
  assert.match(note, /- supports: \[Plan the launch\]\(<\.\.\/\.\.\/general\/activity\/plan-the-launch\.md>\)/);
  assert.match(note, /## Summary\n\nA note\./);
  assert.equal(existsSync(join(folder, "owner-s-private/evidence/unreadable.md")), false);

  // Only the person who ran the export may open it.
  if (process.platform !== "win32") {
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(statSync(join(folder, "general/activity")).mode & 0o777, 0o700);
    assert.equal(statSync(join(folder, "general/activity/book-the-venue.md")).mode & 0o777, 0o600);
    assert.equal(statSync(join(folder, "README.md")).mode & 0o777, 0o600);
  }

  const readme = readFileSync(join(folder, "README.md"), "utf8");
  assert.match(readme, /3 records from 2 scopes/);
  assert.match(readme, /## Owner's private \(private\)/);
  assert.match(readme, /- \[Book the venue\]\(<general\/activity\/book-the-venue\.md>\)/);
  assert.match(readme, /## Not exported\n\n- Unreadable \(r4-dddddddd\): You may not read this record\./);
});

test("two records with one title in one folder each get their own file", async () => {
  const folder = join(mkdtempSync(join(tmpdir(), "export-")), "out");
  const call = async (fn, args) => {
    if (fn === "fabrik_get_scopes") return { items: [SCOPES[0]], next_cursor: null };
    if (fn === "fabrik_find_records") return { items: [LISTED[0], { ...LISTED[1], title: "Plan the launch" }], next_cursor: null, cutoff: 1 };
    return { ...SHOWN[args.p_record], title: "Plan the launch" };
  };
  await exportMarkdown({ call, folder });
  assert.ok(existsSync(join(folder, "general/activity/plan-the-launch.md")));
  assert.ok(existsSync(join(folder, "general/activity/plan-the-launch-r2-bbbbb.md")));
});

test("the export refuses a folder that already holds files, and reads nothing", async () => {
  const folder = mkdtempSync(join(tmpdir(), "export-"));
  writeFileSync(join(folder, "keep.txt"), "mine");
  const calls = [];
  const out = await exportMarkdown({ call: fakeCall(calls), folder });
  assert.equal(out.ok, false);
  assert.match(out.problem, /is not empty/);
  assert.equal(calls.length, 0);
});

test("a title that reads like another record's numbered file name still gets a file of its own", async () => {
  const folder = join(mkdtempSync(join(tmpdir(), "export-")), "out");
  const listed = [LISTED[0], { ...LISTED[1], record_id: "r5-eeeeeeee", title: "Plan the launch r2-bbbbb" }, { ...LISTED[1], title: "Plan the launch" }];
  const call = async (fn, args) => {
    if (fn === "fabrik_get_scopes") return { items: [SCOPES[0]], next_cursor: null };
    if (fn === "fabrik_find_records") return { items: listed, next_cursor: null, cutoff: 1 };
    const r = listed.find(l => l.record_id === args.p_record);
    return { ...SHOWN["r1-aaaaaaaa"], record_id: r.record_id, title: r.title };
  };
  const out = await exportMarkdown({ call, folder });
  assert.equal(out.records, 3);
  assert.ok(existsSync(join(folder, "general/activity/plan-the-launch-r2-bbbbb.md")));
  assert.ok(existsSync(join(folder, "general/activity/plan-the-launch-r2-bbbbb-2.md")));
});
