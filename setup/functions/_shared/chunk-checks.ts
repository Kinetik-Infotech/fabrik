// Run with: deno test --allow-read --allow-env --allow-net --allow-sys --allow-import chunk-checks.ts
// Named so node --test, run in the fabrik plugin, leaves this Deno file alone.
import { assert, assertEquals } from "jsr:@std/assert@1";
import { CALENDAR_TEXT, CHUNK_SIZE, FIELD_BYTES, htmlText, MAIL_TEXT, ownText, rowChunks, rowSections, type TextSpec } from "./chunk.ts";

const MAIL = { system: "example_mail", object: "messages", key: "key", date: "date" };

Deno.test("a Gmail quote is cut at its On … wrote: line", () => {
  const body = "Thanks, the samples arrived.\n\nOn Mon, 1 Dec 2026 at 10:00, Sam Example <sam@example.com> wrote:\n> Did the samples arrive?\n> Sam";
  assertEquals(ownText(body), "Thanks, the samples arrived.");
});

Deno.test("a Gmail quote whose On … wrote: line wraps over two lines is cut at its first line", () => {
  const body = "Friday works for us.\n\nOn Mon, 1 Dec 2026 at 10:00, Sam Example <\nsam@example.com> wrote:\n\n> Can we meet on Friday?";
  assertEquals(ownText(body), "Friday works for us.");
});

Deno.test("an Outlook From: and Sent: block is cut", () => {
  const body = "Please find the price list attached.\r\n\r\nFrom: Sam Example <sam@example.com>\r\nSent: 01 December 2026 10:00\r\nTo: Alex Sample\r\nSubject: Prices\r\n\r\nCould you send prices?";
  assertEquals(ownText(body), "Please find the price list attached.");
});

Deno.test("a From: line with no Sent: or Date: near it stays", () => {
  const body = "From: the warehouse, three pallets.\nThey arrive on Tuesday.";
  assertEquals(ownText(body), body);
});

Deno.test("an -----Original Message----- line is cut", () => {
  assertEquals(ownText("Agreed.\n\n-----Original Message-----\nFrom: Sam\nWill you agree?"), "Agreed.");
});

Deno.test("a line of underscores is cut", () => {
  assertEquals(ownText("Booked for noon.\n________________________________\nFrom: Sam\nSent: Monday\nBook noon?"), "Booked for noon.");
});

Deno.test("a closing block of > lines is cut", () => {
  assertEquals(ownText("Yes, ship it.\n\n> Shall I ship it?\n> Sam\n"), "Yes, ship it.");
});

Deno.test("a > line in the middle of the body stays", () => {
  const body = "You asked:\n> which colour?\nBlue, please.";
  assertEquals(ownText(body), body);
});

Deno.test("the signature is cut at the last -- line", () => {
  assertEquals(ownText("See you at nine.\n\n-- \nAlex Sample\nExample Trading Ltd"), "See you at nine.");
});

Deno.test("a body that would be left empty is kept whole", () => {
  const body = "> Only a quote\n> and nothing else";
  assertEquals(ownText(body), body);
  assertEquals(ownText("-- \nAlex Sample"), "-- \nAlex Sample");
});

Deno.test("an HTML body becomes text with its line breaks, and its quote is cut", () => {
  const body = `<html><head><style>p{color:red}</style></head><body><div dir="ltr">Thanks &amp; see you <b>Friday</b>.<br>Alex</div>
<div class="gmail_quote"><div class="gmail_attr">On Mon, 1 Dec 2026 at 10:00, Sam Example &lt;sam@example.com&gt; wrote:<br></div>
<blockquote class="gmail_quote"><p>Friday?</p></blockquote></div></body></html>`;
  assertEquals(htmlText(body), "Thanks & see you Friday .\nAlex\n\nOn Mon, 1 Dec 2026 at 10:00, Sam Example <sam@example.com> wrote:\n\nFriday?");
  assertEquals(ownText(htmlText(body)), "Thanks & see you Friday .\nAlex");
});

Deno.test("an Outlook HTML reply loses its From: and Sent: block", () => {
  const body = `<div>Order confirmed.</div><hr><div id="divRplyFwdMsg"><b>From:</b> Sam Example<br><b>Sent:</b> Monday<br><b>Subject:</b> Order</div><div>Confirm?</div>`;
  assertEquals(ownText(htmlText(body)), "Order confirmed.");
});

Deno.test("plain text that is not HTML is left as it is", () => {
  assertEquals(htmlText("a < b and c </ d"), "a < b and c </ d");
  assertEquals(htmlText("Plain text"), "Plain text");
});

Deno.test("a mail row's section is its title, its labels, a blank line and its own text", () => {
  const rows = [
    { key: "7-inbox-1", subject: "Prices", from: [{ name: "Sam Example", address: "sam@example.com" }], to: "alex@example.com", date: "2026-12-01T10:00:00Z", text: "Attached.\n\nOn Mon, Sam wrote:\n> send" },
  ];
  assertEquals(rowSections(rows, MAIL_TEXT, MAIL), [{
    key: "7-inbox-1",
    date: "2026-12-01T10:00:00.000Z",
    place: "example_mail › messages › Prices (2026-12-01)",
    text: "Prices\nfrom: Sam Example <sam@example.com>\nto: alex@example.com\ndate: 2026-12-01T10:00:00Z\n\nAttached.",
  }]);
});

Deno.test("a row with no title and no body is left out", () => {
  const rows = [{ key: "a", subject: "", text: "" }, { key: "b", subject: null }, { key: "c", text: "Body only" }];
  const got = rowSections(rows, MAIL_TEXT, { ...MAIL, date: null });
  assertEquals(got.map((s) => [s.key, s.place, s.text]), [["c", "example_mail › messages › c", "Body only"]]);
});

Deno.test("a calendar row uses the calendar's fields, its organiser read from the JSON text the feed keeps", () => {
  const rows = [{ uid: "e1", summary: "Supplier visit", start: "2026-12-03T09:00:00Z", location: "Unit 4",
    organiser: JSON.stringify({ name: "Alex Sample", email: "alex@example.com", status: null, role: null }), description: "Bring the samples." }];
  const got = rowSections(rows, CALENDAR_TEXT, { system: "example_cal", object: "events", key: "uid", date: "start" });
  assertEquals(got[0].text, "Supplier visit\nstart: 2026-12-03T09:00:00Z\nlocation: Unit 4\norganiser: Alex Sample <alex@example.com>\n\nBring the samples.");
});

Deno.test("a calendar row gives the person's own response, from the attendee marked self, as Google Calendar keeps it", () => {
  const row = (attendees: unknown) => ({ id: "g1", summary: "Access review", description: "Let me know if this time doesn't work!", attendees });
  const spec = { system: "example_cal", object: "events", key: "id", date: null };
  const text = (attendees: unknown) => rowSections([row(attendees)], CALENDAR_TEXT, spec)[0].text;
  const two = (status: string) => [{ email: "sam@example.com", organizer: true, responseStatus: "accepted" }, { email: "kim@example.com", self: true, responseStatus: status }];
  assertEquals(text(two("accepted")), "Access review\nYour response: accepted\n\nLet me know if this time doesn't work!");
  assertEquals(text(JSON.stringify(two("declined"))).split("\n")[1], "Your response: declined", "attendees kept as JSON text");
  assertEquals(text(two("needsAction")).split("\n")[1], "Your response: not answered");
  assertEquals(text(two("tentative")).split("\n")[1], "Your response: maybe");
  assertEquals(text([{ email: "sam@example.com", responseStatus: "accepted" }]), "Access review\n\nLet me know if this time doesn't work!", "no attendee is the person");
  assertEquals(rowSections([{ key: "m", subject: "Hi", text: "x", attendees: two("accepted") }], MAIL_TEXT, { ...MAIL, date: null })[0].text, "Hi\n\nx", "only a calendar row");
});

Deno.test("a short row is one chunk carrying its key and the SHA-256 of its text", async () => {
  const rows = [{ key: "k1", subject: "Hello", text: "Short note." }];
  const chunks = await rowChunks(rowSections(rows, MAIL_TEXT, { ...MAIL, date: null }), MAIL_TEXT, rows);
  assertEquals(chunks.length, 1);
  assertEquals(chunks[0].body, "Hello\n\nShort note.");
  assertEquals(chunks[0].row_key, "k1");
  const expected = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("Hello\n\nShort note.")))].map((b) => b.toString(16).padStart(2, "0")).join("");
  assertEquals(chunks[0].body_hash, expected);
  assertEquals(chunks[0].body_hash.length, 64);
});

Deno.test("the same row gives the same body_hash each time, and a changed row a different one", async () => {
  const rows = [{ key: "k1", subject: "Hello", text: "Same words." }];
  const once = await rowChunks(rowSections(rows, MAIL_TEXT, { ...MAIL, date: null }), MAIL_TEXT, rows);
  const again = await rowChunks(rowSections(rows, MAIL_TEXT, { ...MAIL, date: null }), MAIL_TEXT, rows);
  assertEquals(once[0].body_hash, again[0].body_hash);
  const changed = [{ key: "k1", subject: "Hello", text: "Other words." }];
  const other = await rowChunks(rowSections(changed, MAIL_TEXT, { ...MAIL, date: null }), MAIL_TEXT, changed);
  assert(other[0].body_hash !== once[0].body_hash);
});

Deno.test("a 3,000-character row is cut into pieces that each start with its title and labels", async () => {
  const sentence = "The delivery to the north warehouse moves to Thursday morning. ";
  const text = sentence.repeat(Math.ceil(3000 / sentence.length)).slice(0, 3000);
  const rows = [{ key: "long-1", subject: "Delivery change", from: "sam@example.com", text }];
  const sections = rowSections(rows, MAIL_TEXT, { ...MAIL, date: null });
  const chunks = await rowChunks(sections, MAIL_TEXT, rows);
  assert(chunks.length >= 3, `got ${chunks.length} chunks`);
  for (const [i, c] of chunks.entries()) {
    assert(c.body.startsWith("Delivery change\nfrom: sam@example.com\n\n"), c.body.slice(0, 60));
    assert(c.body.length <= CHUNK_SIZE, `chunk ${i} is ${c.body.length} long`);
    assertEquals([c.ordinal, c.row_key, c.section, c.place], [i, "long-1", 0, "example_mail › messages › Delivery change"]);
  }
  const bodies = chunks.map((c) => c.body.slice("Delivery change\nfrom: sam@example.com\n\n".length)).join(" ");
  assert(bodies.includes("north warehouse"));
});

Deno.test("rows with run set are joined by chat, in date order, and a 30-minute gap starts a new chunk", async () => {
  const spec: TextSpec = { title: "sender", body: ["text"], labels: [], run: { by: "chat", gap_minutes: 30 }, quote: false };
  const rows = [
    { id: "m3", chat: "team", sender: "Alex", text: "Done.", at: "2026-12-01T10:40:00Z" },
    { id: "m1", chat: "team", sender: "Sam", text: "Can you check the order?", at: "2026-12-01T10:00:00Z" },
    { id: "m2", chat: "team", sender: "Alex", text: "Checking now.", at: "2026-12-01T10:05:00Z" },
    { id: "x1", chat: "suppliers", sender: "Kim", text: "Price list sent.", at: "2026-12-01T10:01:00Z" },
  ];
  const sections = rowSections(rows, spec, { system: "example_chat", object: "messages", key: "id", date: "at" });
  const chunks = await rowChunks(sections, spec, rows);
  assertEquals(chunks.map((c) => [c.row_key, c.body]), [
    ["m1", "Sam\n\nCan you check the order?\n\nAlex\n\nChecking now."],
    ["m3", "Alex\n\nDone."],
    ["x1", "Kim\n\nPrice list sent."],
  ]);
  assertEquals(chunks.map((c) => c.ordinal), [0, 1, 2]);
  assertEquals(chunks[0].section, 1);
});

Deno.test("a gap just under 30 minutes keeps the run going", async () => {
  const spec: TextSpec = { title: "sender", body: ["text"], labels: [], run: { by: "chat", gap_minutes: 30 }, quote: false };
  const rows = [
    { id: "a", chat: "team", sender: "Sam", text: "One.", at: "2026-12-01T10:00:00Z" },
    { id: "b", chat: "team", sender: "Sam", text: "Two.", at: "2026-12-01T10:29:00Z" },
  ];
  const chunks = await rowChunks(rowSections(rows, spec, { system: "s", object: "o", key: "id", date: "at" }), spec, rows);
  assertEquals(chunks.length, 1);
});

Deno.test("only a mail object's body loses its quoted lines: a note's own > lines and On … wrote: lines stay", () => {
  const text = "Steps for the release:\n\nOn Monday, Sam wrote:\n> the old notes said to wait";
  const notes: TextSpec = { title: "title", body: ["text"], labels: [], run: null, quote: false };
  assertEquals(rowSections([{ key: "n1", title: "Release", text }], notes, { system: "s", object: "notes", key: "key", date: null })[0].text, `Release\n\n${text}`);
  assertEquals(rowSections([{ key: "m1", subject: "Release", text }], MAIL_TEXT, { ...MAIL, date: null })[0].text, "Release\n\nSteps for the release:");
});

Deno.test("each field of a row keeps at most 64 KB of text", () => {
  const rows = [{ key: "big", subject: "x".repeat(FIELD_BYTES * 2), text: "é".repeat(FIELD_BYTES) }];
  const [s] = rowSections(rows, { ...MAIL_TEXT, labels: [] }, { ...MAIL, date: null });
  const [title, body] = s.text.split("\n\n");
  assertEquals(title.length, FIELD_BYTES);
  assertEquals(new TextEncoder().encode(body).length, FIELD_BYTES);
});
