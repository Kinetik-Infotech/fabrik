import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { bookingFolder, bookingPage, buildBookingPages } from "../cli/booking-page.mjs";
import { bookingPageCommand } from "../cli/fabrik.mjs";

const ADDRESS = "https://x.example/functions/v1/booking";
const PAGE = { slug: "tasting", title: "Cake & <tea>", minutes: 30, on: true };
const folderFor = t => {
  const work = mkdtempSync(join(tmpdir(), "fabrik-booking-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return work;
};

test("each booking page is built with its title escaped, its address and its slug, and the first page lists them", t => {
  const folder = join(folderFor(t), "site");
  const files = buildBookingPages({ brand: null, address: ADDRESS, folder, pages: [PAGE, { slug: "visit", title: "Visit", minutes: 60, on: true }] });
  assert.deepEqual(files, ["index.html", "tasting/index.html", "visit/index.html", "booking.js"]);
  for (const f of files) assert.ok(existsSync(join(folder, f)), f);
  const page = readFileSync(join(folder, "tasting/index.html"), "utf8");
  assert.match(page, /<h1 id="title">Cake &amp; &lt;tea&gt;<\/h1>/);
  assert.match(page, /<script src="\.\.\/booking\.js" data-address="https:\/\/x\.example\/functions\/v1\/booking" data-page="tasting"><\/script>/);
  assert.doesNotMatch(page, /\{\{|undefined/);
  const list = readFileSync(join(folder, "index.html"), "utf8");
  assert.match(list, /<a href="tasting\/"><strong>Cake &amp; &lt;tea&gt;<\/strong><span>30 minutes<\/span>/);
  assert.match(list, /<a href="visit\/">/);
  assert.doesNotMatch(list, /\{\{|undefined/);
});

test("the script reads every element the page holds", t => {
  const folder = join(folderFor(t), "site");
  buildBookingPages({ brand: null, address: ADDRESS, folder, pages: [PAGE] });
  const page = readFileSync(join(folder, "tasting/index.html"), "utf8");
  for (const [, id] of readFileSync(join(folder, "booking.js"), "utf8").matchAll(/\bat\("([a-z-]+)"\)/g)) assert.ok(page.includes(`id="${id}"`), id);
});

test("no page is built with no booking page on, a wrong slug or a wrong address", t => {
  const folder = join(folderFor(t), "site");
  assert.throws(() => buildBookingPages({ brand: null, address: ADDRESS, folder, pages: [] }), /No booking page is turned on/);
  assert.throws(() => buildBookingPages({ brand: null, address: ADDRESS, folder, pages: [{ ...PAGE, slug: "../x" }] }), /not a booking page's slug/);
  assert.throws(() => buildBookingPages({ brand: null, address: "javascript:1", folder, pages: [PAGE] }), /function's address/);
  assert.ok(!existsSync(folder));
});

test("--build-only builds the pages that are on, puts nothing up and saves no address", async t => {
  const home = folderFor(t), said = [], saved = [];
  const out = await bookingPage({ ref: "abc", url: "https://x.example", readBrand: async () => null, readPages: async () => [PAGE, { ...PAGE, slug: "off", on: false }],
    saveAddress: async (...a) => saved.push(a), buildOnly: true }, { ask: async () => assert.fail("asked"), say: line => said.push(line), home, wrangler: ["/no/such/program"] });
  assert.equal(out.site, null);
  assert.deepEqual(out.pages.map(p => p.slug), ["tasting"]);
  assert.ok(existsSync(join(bookingFolder("abc", home), "tasting/index.html")));
  assert.ok(!existsSync(join(bookingFolder("abc", home), "off")));
  assert.deepEqual(saved, []);
  assert.match(said.join("\n"), /Built the booking page in fabrik's own look/);
});

test("the introduction and the title run the full width of the page", t => {
  const folder = join(folderFor(t), "site");
  buildBookingPages({ brand: null, address: ADDRESS, folder, pages: [PAGE] });
  const page = readFileSync(join(folder, "tasting/index.html"), "utf8");
  assert.doesNotMatch(page, /\dch\b|text-wrap/);
});

test("--domain needs a value, and --build-only takes none", async () => {
  assert.match((await bookingPageCommand(["--domain"])).problem, /--domain needs a value/);
  assert.match((await bookingPageCommand(["--domain", "book.example.com", "--build-only"])).problem, /puts nothing up, so it takes no --domain/);
});

const SCRIPT = readFileSync(new URL("../booking/booking.js", import.meta.url), "utf8");
const START = "2027-02-01T10:00:00.000Z";
const settle = () => new Promise(r => setTimeout(r, 5));

async function bookOnPage(answer, zone = "Asia/Tokyo") {
  const parts = {}, posted = [], made = { file: null };
  const element = () => ({ listeners: {}, style: {}, attributes: {}, children: [], hidden: false, textContent: "",
    addEventListener(name, work) { this.listeners[name] = work; }, setAttribute(name, value) { this.attributes[name] = value; },
    appendChild(child) { this.children.push(child); }, focus() {} });
  const at = id => parts[id] ??= element();
  at("form").elements = Object.fromEntries(["name", "email", "note", "company"].map(k => [k, { value: "" }]));
  Object.assign(at("form").elements, { name: { value: "Ada" }, email: { value: " ada@customer.example " }, note: { value: "Hello" } });
  const window = { turnstile: { render: () => 1, getResponse: () => "token", reset() {} } };
  const DateTimeFormat = () => ({ resolvedOptions: () => ({ timeZone: zone }) });
  vm.runInNewContext(SCRIPT, { window, Intl: { DateTimeFormat }, TextEncoder, Blob, setTimeout, crypto: { randomUUID: () => "11111111-2222-4333-8444-555555555555" },
    URL: { createObjectURL: blob => { made.file = blob; return "blob:x"; } },
    document: { currentScript: { getAttribute: name => name === "data-page" ? "tasting" : ADDRESS }, getElementById: at, createElement: element, head: element() },
    fetch: async (url, options) => {
      if (options) posted.push(JSON.parse(options.body));
      const body = options ? { booked: true, title: "Cake tasting", location: null, start: START, end: "2027-02-01T11:00:00.000Z", ...answer }
        : { title: "Cake tasting", minutes: 60, sitekey: "x", slots: [START] };
      return { ok: true, status: 200, json: async () => body };
    } });
  await settle();
  at("times").children.at(-1).listeners.click();
  at("form").listeners.submit({ preventDefault() {} });
  await settle();
  return { posted, done: at("done-when").textContent, file: await made.file.text() };
}

test("the page sends the visitor's zone with the booking", async () => {
  const { posted } = await bookOnPage({ uid: "one@fabrik", emailed: true });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].zone, "Asia/Tokyo");
  assert.equal(posted[0].email, " ada@customer.example ");
});

test("the page says a confirmation is on its way only when one is", async () => {
  assert.match((await bookOnPage({ uid: "one@fabrik", emailed: true })).done, /Asia\/Tokyo time\. A confirmation is on its way to ada@customer\.example\.$/);
  assert.match((await bookOnPage({ uid: "one@fabrik", emailed: false })).done, /Asia\/Tokyo time\.$/);
});

test("the calendar file has the uid of the event in fabrik, and one of its own when the answer gives none", async () => {
  const { file } = await bookOnPage({ uid: "one@fabrik", emailed: true });
  assert.match(file, /\r\nUID:one@fabrik\r\n/);
  assert.match(file, /\r\nDTSTART:20270201T100000Z\r\nDTEND:20270201T110000Z\r\nSUMMARY:Cake tasting\r\n/);
  assert.match((await bookOnPage({})).file, /\r\nUID:11111111-2222-4333-8444-555555555555@fabrik\r\n/);
});
