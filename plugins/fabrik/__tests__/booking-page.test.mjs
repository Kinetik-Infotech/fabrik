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

async function bookOnPage(answer, zone = "Asia/Tokyo", { slots = [START], gap = 0, until, tzid = "Europe/London", reloads = true, drive } = {}) {
  const parts = {}, posted = [], made = { file: null, focused: null };
  const element = () => ({ listeners: {}, style: {}, attributes: {}, children: [], hidden: false, textContent: "",
    addEventListener(name, work) { this.listeners[name] = work; }, setAttribute(name, value) { this.attributes[name] = value; },
    appendChild(child) { this.children.push(child); }, getAttribute(name) { return this.attributes[name]; }, focus() { made.focused = this; }, scrollIntoView() {} });
  const clearing = e => Object.defineProperty(e, "textContent", { get() { return this.text ?? ""; }, set(v) { this.text = v; if (!v) this.children = []; } });
  const at = id => parts[id] ??= clearing(element());
  at("form").elements = Object.fromEntries(["name", "email", "note", "company"].map(k => [k, { value: "" }]));
  Object.assign(at("form").elements, { name: { value: "Ada" }, email: { value: " ada@customer.example " }, note: { value: "Hello" } });
  const window = { turnstile: { render: () => 1, getResponse: () => "token", reset() {} } };
  const DateTimeFormat = () => ({ resolvedOptions: () => ({ timeZone: zone }) });
  vm.runInNewContext(SCRIPT, { window, Intl: { DateTimeFormat }, TextEncoder, Blob, setTimeout, crypto: { randomUUID: () => "11111111-2222-4333-8444-555555555555" },
    URL: { createObjectURL: blob => { made.file = blob; return "blob:x"; } },
    document: { currentScript: { getAttribute: name => name === "data-page" ? "tasting" : ADDRESS }, getElementById: at, createElement: element, head: element(), body: {}, get activeElement() { return made.focused; } },
    fetch: async (url, options) => {
      if (options) posted.push(JSON.parse(options.body));
      else if (posted.length && !reloads) throw new TypeError("Failed to fetch");
      const body = options ? { booked: true, title: "Cake tasting", location: null, start: START, end: "2027-02-01T11:00:00.000Z", ...answer }
        : { title: "Cake tasting", minutes: 60, gap, until, tzid, sitekey: "x", slots };
      const refused = options && typeof answer === "function" ? answer(posted.at(-1), posted.length) : null;
      if (refused) return { ok: refused.status === 200, status: refused.status, json: async () => refused.body };
      return { ok: true, status: 200, json: async () => body };
    } });
  await settle();
  const page = { at, posted, focused: () => made.focused, times: () => at("times").children, chosen: () => at("chosen").children.map(c => c.children[0].textContent),
    async send() { at("form").listeners.submit({ preventDefault() {} }); await settle(); } };
  if (drive) { await drive(page); return { ...page, done: at("done-when").textContent, file: await made.file?.text() }; }
  at("times").children[0].listeners.click();
  await page.send();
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

const HOURS = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2027, 1, 1, i)).toISOString());

test("times join the list in order, a second press or Remove takes one off, and all go in one request", async () => {
  const { posted } = await bookOnPage({ uid: "one@fabrik" }, undefined, { slots: HOURS.slice(0, 4), drive: async page => {
    for (const i of [3, 0, 2, 1]) page.times()[i].listeners.click();
    page.times()[1].listeners.click();
    assert.equal(page.chosen().length, 3);
    page.at("chosen").children[1].children[1].listeners.click();
    assert.equal(page.chosen().length, 2);
    assert.equal(page.at("book").textContent, "Book 2 times");
    await page.send();
  } });
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].starts, [HOURS[0], HOURS[3]]);
});

test("a time too close to one in the list, or an eleventh time, can't be chosen", async () => {
  await bookOnPage({}, undefined, { slots: HOURS.slice(0, 4), gap: 30, drive: async page => {
    page.times()[1].listeners.click();
    assert.deepEqual(page.times().map(b => Boolean(b.disabled)), [true, false, true, false]);
  } });
  await bookOnPage({}, undefined, { slots: HOURS, drive: async page => {
    for (let i = 0; i < 10; i++) page.times()[i].listeners.click();
    assert.deepEqual(page.times().slice(8).map(b => Boolean(b.disabled)), [false, false, true, true]);
    assert.match(page.at("said").textContent, /10 times in one go/);
  } });
});

test("when a time has gone, the page names it, keeps the other times and the details, and books the rest with a new key", async () => {
  const gone = (body, n) => n === 1 ? { status: 409, body: { problem: "x", taken: [body.starts[0]] } } : null;
  const { posted } = await bookOnPage(gone, undefined, { slots: HOURS.slice(0, 4), drive: async page => {
    for (const i of [0, 1, 2]) page.times()[i].listeners.click();
    await page.send();
    assert.match(page.at("said").textContent, / has just been taken, so nothing is booked\. Your other times and your details are still here\./);
    assert.equal(page.chosen().length, 2);
    assert.equal(page.times().length, 3);
    assert.equal(page.at("form").hidden, false);
    assert.equal(page.at("form").elements.name.value, "Ada");
    assert.equal(page.focused(), page.at("yours"));
    await page.send();
  } });
  assert.deepEqual(posted.map(b => b.starts), [HOURS.slice(0, 3), HOURS.slice(1, 3)]);
  assert.equal(posted[1].name, "Ada");
});

test("when a time has gone and the open times can't be read again, the page still takes it off the list and says nothing is booked", async () => {
  const gone = (body, n) => n === 1 ? { status: 409, body: { problem: "x", taken: [body.starts[0]] } } : null;
  const { posted } = await bookOnPage(gone, undefined, { slots: HOURS.slice(0, 4), reloads: false, drive: async page => {
    for (const i of [0, 1]) page.times()[i].listeners.click();
    await page.send();
    assert.match(page.at("said").textContent, / has just been taken, so nothing is booked\./);
    assert.equal(page.chosen().length, 1);
    assert.equal(page.at("book").textContent, "Book");
    assert.equal(page.times().length, 3);
    await page.send();
  } });
  assert.deepEqual(posted.map(b => b.starts), [HOURS.slice(0, 2), HOURS.slice(1, 2)]);
});

test("the page lists every time it booked, and its calendar file holds each with its own uid", async () => {
  const times = [0, 3].map(i => ({ start: HOURS[i], end: HOURS[i + 1], uid: `${i}@fabrik` }));
  const { file, done, at } = await bookOnPage({ times, emailed: true }, undefined, { slots: HOURS.slice(0, 4), drive: async page => {
    for (const i of [0, 3]) page.times()[i].listeners.click();
    await page.send();
  } });
  assert.equal(at("done-title").textContent, "Your times are booked");
  assert.equal(at("done-times").children.length, 2);
  assert.match(done, /^These are in Asia\/Tokyo time\. A confirmation is on its way to ada@customer\.example\.$/);
  assert.deepEqual([...file.matchAll(/\r\nUID:(.*)\r\n/g)].map(m => m[1]), ["0@fabrik", "3@fabrik"]);
  assert.equal(file.match(/BEGIN:VEVENT/g).length, 2);
});

const weekly = (time, weeks) => weeks.map(date => new Date(`${date}T${time}:00Z`).toISOString());
const repeatFrom = (page, press, every, count) => {
  page.times()[press].listeners.click();
  assert.equal(page.at("repeat").hidden, false);
  assert.ok(!page.at("repeats").checked);
  assert.equal(page.at("repeat-how").hidden, true);
  page.at("repeats").checked = true;
  page.at("repeats").listeners.change();
  assert.equal(page.at("repeat-how").hidden, false);
  page.at("every").value = every;
  page.at("count").value = count;
  page.at("repeat-add").listeners.click();
};

test("Repeat adds the same time each week, kept on the page's clock when the clocks change, and sends them in one request", async () => {
  const slots = [...weekly("10:00", ["2027-03-16", "2027-03-23"]), ...weekly("09:00", ["2027-03-30", "2027-04-06"]), ...weekly("10:00", ["2027-03-30", "2027-04-06"])].sort();
  const { posted } = await bookOnPage({}, "America/New_York", { slots, until: "2027-04-20T12:00:00.000Z", drive: async page => {
    repeatFrom(page, 0, "1", "4");
    assert.equal(page.at("repeated").textContent, "Added 3 times.");
    assert.equal(page.at("repeats").checked, false);
    await page.send();
  } });
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].starts, [...weekly("10:00", ["2027-03-16", "2027-03-23"]), ...weekly("09:00", ["2027-03-30", "2027-04-06"])]);
});

test("Repeat every two weeks leaves out a week that isn't open, names it, and stops at the last day the page books", async () => {
  const slots = weekly("10:00", ["2027-01-05", "2027-01-12", "2027-01-19", "2027-02-16", "2027-02-23"]);
  const { posted } = await bookOnPage({}, undefined, { slots, until: "2027-02-20T12:00:00.000Z", drive: async page => {
    repeatFrom(page, 0, "2", "10");
    assert.match(page.at("repeated").textContent, /^Added 2 times\. Not open: [^.]*\b2\b[^.]*\. You can book up to [^.]*\b20\b[^.]*\.$/);
    await page.send();
  } });
  assert.deepEqual(posted[0].starts, weekly("10:00", ["2027-01-05", "2027-01-19", "2027-02-16"]));
});

test("Repeat names a closed day and the last time people can book as the visitor's own clock shows them", async () => {
  const had = process.env.TZ;
  process.env.TZ = "Asia/Tokyo";
  try {
    const slots = [...weekly("15:00", ["2027-03-16", "2027-03-23"]), ...weekly("14:00", ["2027-04-06"])];
    await bookOnPage({}, "Asia/Tokyo", { slots, until: "2027-04-13T13:30:00.000Z", drive: async page => {
      repeatFrom(page, 0, "1", "10");
      const day = iso => new Date(iso).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" }), time = iso => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      assert.match(day("2027-03-30T14:00:00Z"), /30/);
      assert.equal(page.at("repeated").textContent, `Added 2 times. Not open: ${day("2027-03-30T14:00:00Z")}. You can book up to ${day("2027-04-13T13:30:00Z")} at ${time("2027-04-13T13:30:00Z")}.`);
    } });
  } finally {
    if (had === undefined) delete process.env.TZ; else process.env.TZ = had;
  }
});

test("Repeat stops at 10 times in all, and leaves out a week too close to another time", async () => {
  const dates = Array.from({ length: 11 }, (_, i) => new Date(Date.UTC(2027, 0, 5 + 7 * i)).toISOString().slice(0, 10));
  await bookOnPage({}, undefined, { slots: [...weekly("10:00", dates), ...weekly("11:00", dates.slice(0, 1))].sort(), until: "2027-04-20T12:00:00.000Z", drive: async page => {
    page.times()[1].listeners.click();
    page.at("chosen").children[0].children[1].listeners.click();
    assert.equal(page.at("repeat").hidden, true);
    repeatFrom(page, 0, "1", "10");
    assert.equal(page.chosen().length, 10);
    assert.equal(page.at("repeated").textContent, "Added 9 times.");
    page.at("chosen").children[0].children[1].listeners.click();
    page.times()[1].listeners.click();
    page.at("chosen").children[1].children[1].listeners.click();
    page.at("chosen").children[1].children[1].listeners.click();
    assert.equal(page.chosen().length, 8);
  } });
  const near = [...weekly("10:00", dates.slice(0, 3)), ...weekly("10:30", dates.slice(1, 2))].sort();
  await bookOnPage({}, undefined, { slots: near, until: "2027-04-20T12:00:00.000Z", drive: async page => {
    page.at("grid").children.find(b => b.textContent === "12").listeners.click();
    page.times()[1].listeners.click();
    page.at("grid").children.find(b => b.textContent === "5").listeners.click();
    repeatFrom(page, 0, "1", "3");
    assert.match(page.at("repeated").textContent, /^Added 1 time\. Too close to another of your times: [^.]*\b12\b[^.]*\.$/);
  } });
  await bookOnPage({}, undefined, { slots: [...weekly("10:00", dates), ...weekly("12:00", dates.slice(0, 1))].sort(), until: "2027-04-20T12:00:00.000Z", drive: async page => {
    page.times()[1].listeners.click();
    repeatFrom(page, 0, "1", "10");
    assert.equal(page.chosen().length, 10);
    assert.equal(page.at("repeated").textContent, "Added 8 times. You can book 10 times in one go.");
  } });
});

test("every dropdown draws its own chevron, since the browser's ignores the padding", () => {
  const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const rules = text => [...text.matchAll(/([^{}]*\bselect\b[^{}]*)\{([^{}]*)\}/g)].map(m => m[2]);
  for (const path of ["booking/page.html", "cards/kit.html"]) {
    assert.ok(rules(read(path)).some(r => r.includes("appearance: none") && r.includes("currentColor")), `${path} leaves the chevron to the browser`);
  }
  for (const card of ["board", "login", "poker", "records", "sources-setup"]) {
    const css = read(`cards/${card}.html`).split("</style>")[0];
    const padded = rules(css).filter(r => /\bpadding:/.test(r));
    assert.ok(padded.length && padded.every(r => r.includes("var(--room")), `${card}.html leaves no room for the chevron`);
    assert.ok(rules(css).every(r => !/\bbackground:/.test(r)), `${card}.html's background takes the chevron away`);
  }
  assert.equal(read("pages/graph/page-shell.html").match(/select\s*\{[^}]*appearance:none[^}]*currentColor/g)?.length, 2);
});
