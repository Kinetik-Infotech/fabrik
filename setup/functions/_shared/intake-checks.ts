// Run with: deno test --allow-read --allow-env --allow-net --allow-sys --allow-import intake-checks.ts
// Named so node --test, run in the fabrik plugin, leaves this Deno file alone.
import { assertEquals, assertNotEquals } from "jsr:@std/assert@1";
import { attachmentFolder, intake, keyPart } from "./intake.ts";

// The database, as far as an intake with no text fields reads it: no source record.
// deno-lint-ignore no-explicit-any
const sql: any = () => Promise.resolve([{ s: null }]);
sql.json = (v: unknown) => v;

Deno.test("a key is its own folder when it is clean, and two keys that clean alike get folders of their own", () => {
  assertEquals(keyPart("5000-inbox-6"), "5000-inbox-6");
  assertEquals(keyPart("200/inbox/7"), "200_inbox_7-c29485ad");
  // A letter outside the basic plane is one _, as fabrik_attachment_folder in PostgreSQL makes it.
  assertEquals(keyPart("a\u{1F600}b"), "a_b-6fba5b2e");
  assertNotEquals(keyPart("200/inbox/7"), keyPart("200_inbox_7"));
  assertNotEquals(keyPart("a+b"), keyPart("a/b"));
  assertEquals(keyPart(".."), "..-5ec1f7e7");
  assertEquals(keyPart("x".repeat(201)).length, 199);
  assertEquals(attachmentFolder("mail_box", "AA/b="), "sources/mail_box/attachments/AA_b_-" + keyPart("AA/b=").slice(-8) + "/");
});

Deno.test("an attachment saved before the rows keeps its path only inside its row's folder, never by a path that climbs out", async () => {
  const folder = attachmentFolder("mail_box", "9-inbox-1");
  const rows = [{
    key: "9-inbox-1", date: "2026-12-01T10:00:00Z", attachments: [
      { filename: "a.pdf", mime_type: "application/pdf", path: `${folder}a.pdf` },
      { filename: "b.pdf", mime_type: "application/pdf", path: `${folder}../9-inbox-2/b.pdf` },
      { filename: "c.pdf", mime_type: "application/pdf", path: "sources/mail_box/attachments/9-inbox-2/c.pdf" },
    ],
  }];
  const uploaded: string[] = [];
  await intake(sql, "systems", "mail_box", "messages", rows, {
    history: true, text: null, key: "key", date: "date", path: (day) => `sources/mail_box/messages/${day}/1.parquet`,
    upload: (_b, path) => { uploaded.push(path); return Promise.resolve(); },
  });
  assertEquals((rows[0].attachments as { path?: string }[]).map((a) => a.path ?? null), [`${folder}a.pdf`, null, null]);
  assertEquals(uploaded, ["sources/mail_box/messages/2026-12-01/1.parquet"]);
});

Deno.test("a calendar event's Drive links are kept as links, by their titles, and nothing is fetched or saved for them", async () => {
  const rows = [{
    id: "ev1", updated: "2026-12-07T15:28:42Z", attachments: [
      { fileUrl: "https://drive.example.com/file/1/view", title: "Review - Recording" },
      { fileUrl: "https://docs.example.com/document/2/edit", title: "Meeting notes" },
    ],
  }];
  const uploaded: string[] = [];
  let fetched = 0;
  const out = await intake(sql, "systems", "calendar_work", "events", rows, {
    history: true, text: null, key: "id", date: "updated", path: (day) => `sources/calendar_work/events/${day}/1.parquet`,
    upload: (_b, path) => { uploaded.push(path); return Promise.resolve(); },
    attachment: () => { fetched++; return Promise.resolve(new Uint8Array(1)); },
  });
  assertEquals((rows[0].attachments as unknown as { filename: string; skipped?: string; fileUrl: string }[]).map((a) => [a.filename, a.skipped, a.fileUrl]), [
    ["Review - Recording", "link", "https://drive.example.com/file/1/view"], ["Meeting notes", "link", "https://docs.example.com/document/2/edit"]]);
  assertEquals(out.attachments, { saved: 0, skipped: 2 });
  assertEquals(fetched, 0);
  assertEquals(uploaded, ["sources/calendar_work/events/2026-12-07/1.parquet"]);
});
