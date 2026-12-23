import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.ts";
import { answerSeat } from "../../../setup/functions/poker-seat/index.ts";

const REF = "abcdefghijklmnopqrst";
const TOKEN = "0123456789abcdef".repeat(4);
const OTHER = "fedcba9876543210".repeat(4);
const PHONE = "b".repeat(64);
const sha = (v) => createHash("sha256").update(v).digest("hex");

function seats() {
  const claims = new Map();
  return async (hash, phoneHash) => {
    if (hash !== sha(TOKEN)) return null;
    if (!claims.has(hash)) claims.set(hash, phoneHash);
    return claims.get(hash) === phoneHash ? { seat: "Sam", hand: 12, cards: ["As", "Kd"], game: "kept back" } : null;
  };
}

async function serve(handle) {
  const server = http.createServer(async (req, res) => {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const r = await handle(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers }));
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

const heard = [];
let upstreamAnswer = null;
let read = seats();
const UPSTREAM = await serve(async (req) => {
  heard.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers) });
  if (upstreamAnswer) return upstreamAnswer();
  const res = await answerSeat(req, read);
  res.headers.set("Set-Cookie", "kept=no");
  return res;
});
const env = { UPSTREAM };
const at = (host, path, init) => worker.fetch(new Request(`https://${host}${path}`, init), env);

test("the page is served for a project ref and a token, in fabrik's look on table.fabrik.tech and Beagle's on table.beagle.bot", async () => {
  const res = await at("table.fabrik.tech", `/${REF}/${TOKEN}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const html = await res.text();
  assert.match(html, /<html lang="en" data-brand="fabrik">/);
  assert.match(html, /<span class="product">fabrik<\/span>/);
  const beagle = await (await at("table.beagle.bot", `/${REF}/${TOKEN}`)).text();
  assert.match(beagle, /<html lang="en" data-brand="beagle">/);
  assert.match(beagle, /<span class="product">Beagle<\/span>/);
});

test("the page loads nothing from outside, and runs its script and style only with the nonce its policy names", async () => {
  const res = await at("table.fabrik.tech", `/${REF}/${TOKEN}`);
  const csp = res.headers.get("content-security-policy");
  const html = await res.text();
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
  assert.ok(nonce, csp);
  assert.match(csp, /^default-src 'none'; /);
  assert.match(csp, new RegExp(`style-src 'nonce-${nonce.replace(/[+/=]/g, "\\$&")}'`));
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/);
  assert.deepEqual([...html.matchAll(/<(script|style)\b([^>]*)>/g)].map((m) => m[2]), [` nonce="${nonce}"`, ` nonce="${nonce}"`]);
  assert.doesNotMatch(html, /\b(src|href)="(?!data:)/, "every src and href is a data: address");
  assert.doesNotMatch(html, /\bstyle="/, "no style attribute, which the policy refuses");
  const again = (await at("table.fabrik.tech", `/${REF}/${TOKEN}`)).headers.get("content-security-policy");
  assert.notEqual(again, csp, "each page gets a fresh nonce");
});

test("any other address or method answers 404", async () => {
  for (const [path, method] of [
    [`/${REF}`, "GET"], [`/${REF.toUpperCase()}/${TOKEN}`, "GET"], [`/abc/${TOKEN}`, "GET"], [`/${REF}/${TOKEN.slice(1)}`, "GET"],
    [`/${REF}/${TOKEN.toUpperCase()}`, "GET"], [`/${REF}/${TOKEN}/`, "GET"], [`/${REF}/${TOKEN}/other`, "GET"], [`/`, "GET"],
    [`/${REF}/${TOKEN}`, "POST"], [`/${REF}/${TOKEN}/cards`, "POST"], [`/${REF}/${TOKEN}`, "HEAD"],
  ]) {
    const res = await at("table.fabrik.tech", path, { method, headers: { "X-Seat-Phone": PHONE } });
    assert.equal(res.status, 404, `${method} ${path}`);
  }
});

test("/cards passes on only X-Seat-Phone, and passes back only the seat's JSON with the Worker's own headers", async () => {
  heard.length = 0;
  const res = await at("table.fabrik.tech", `/${REF}/${TOKEN}/cards`, { headers: { "X-Seat-Phone": PHONE, Cookie: "c=1", Authorization: "Bearer t", "X-Other": "1" } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { seat: "Sam", hand: 12, cards: ["As", "Kd"] });
  assert.deepEqual(Object.fromEntries(res.headers), {
    "cache-control": "no-store", "content-security-policy": "default-src 'none'; sandbox", "content-type": "application/json; charset=utf-8",
    "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" });
  assert.equal(heard.length, 1);
  assert.equal(heard[0].path, `/functions/v1/poker-seat/${TOKEN}`);
  assert.equal(heard[0].headers["x-seat-phone"], PHONE);
  const transport = new Set(["host", "connection", "accept", "accept-language", "sec-fetch-mode", "user-agent", "accept-encoding"]);
  assert.deepEqual(Object.keys(heard[0].headers).filter((h) => !transport.has(h)), ["x-seat-phone"]);
});

test("/cards answers 404 for another phone, an unknown token, and a missing or malformed phone value, which never reaches the project", async () => {
  const cards = (token, headers) => at("table.fabrik.tech", `/${REF}/${token}/cards`, { headers });
  assert.equal((await cards(TOKEN, { "X-Seat-Phone": PHONE })).status, 200);
  assert.equal((await cards(TOKEN, { "X-Seat-Phone": "c".repeat(64) })).status, 404, "another phone");
  assert.equal((await cards(OTHER, { "X-Seat-Phone": PHONE })).status, 404, "a token no seat has");
  heard.length = 0;
  for (const headers of [{}, { "X-Seat-Phone": "B".repeat(64) }, { "X-Seat-Phone": "b".repeat(63) }, { "X-Seat-Phone": `${PHONE}0` }]) {
    assert.equal((await cards(TOKEN, headers)).status, 404, JSON.stringify(headers));
  }
  assert.equal(heard.length, 0);
});

test("an answer from the project that is not a seat's JSON, is over 4 KB or is a redirect becomes 502, and a 404 of any type stays 404", async () => {
  const answers = {
    html: () => new Response("<script>alert(1)</script>", { headers: { "Content-Type": "text/html" } }),
    text: () => new Response("{}", { headers: { "Content-Type": "text/plain" } }),
    none: () => new Response("{}", { headers: { "Content-Type": "" } }),
    redirect: () => new Response(null, { status: 302, headers: { Location: "https://example.invalid/" } }),
    jsonRedirect: () => new Response("{}", { status: 301, headers: { Location: "https://example.invalid/", "Content-Type": "application/json" } }),
    gone: () => new Response("<p>gone</p>", { status: 404, headers: { "Content-Type": "text/html" } }),
    otherShape: () => Response.json({ seat: "Sam", hand: 12, cards: ["As", "Kd"], page: "<p>more</p>" }),
    longName: () => Response.json({ seat: "S".repeat(41), hand: 12, cards: ["As", "Kd"] }),
    notACard: () => Response.json({ seat: "Sam", hand: 12, cards: ["<b>", "Kd"] }),
    threeCards: () => Response.json({ seat: "Sam", hand: 12, cards: ["As", "Kd", "Qh"] }),
    tooBig: () => Response.json({ seat: "Sam", hand: 12, cards: [], pad: "x".repeat(5000) }),
    otherStatus: () => Response.json({ seat: "Sam", hand: 12, cards: ["As", "Kd"] }, { status: 201 }),
  };
  try {
    for (const [name, answer] of Object.entries(answers)) {
      upstreamAnswer = answer;
      const res = await at("table.fabrik.tech", `/${REF}/${TOKEN}/cards`, { headers: { "X-Seat-Phone": PHONE } });
      assert.equal(res.status, name === "gone" ? 404 : 502, name);
      assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8", name);
      assert.equal(res.headers.get("location"), null, name);
      assert.doesNotMatch(await res.text(), /<script|<p>/, name);
    }
  } finally { upstreamAnswer = null; }
});

test("answerSeat gives the seat for its token and phone, and 404 with no body for an unknown token, a malformed phone or a method but GET", async () => {
  const read = seats();
  const ask = (path, init) => answerSeat(new Request(`https://p.supabase.co${path}`, init), read);
  const ok = await ask(`/functions/v1/poker-seat/${TOKEN}`, { headers: { "X-Seat-Phone": PHONE } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await ok.json(), { seat: "Sam", hand: 12, cards: ["As", "Kd"] }, "only the three fields leave");
  assert.equal((await ask(`/poker-seat/${TOKEN}`, { headers: { "X-Seat-Phone": PHONE } })).status, 200, "the path without /functions/v1");

  const refused = [
    ["unknown token", `/poker-seat/${OTHER}`, { headers: { "X-Seat-Phone": PHONE } }],
    ["another phone", `/poker-seat/${TOKEN}`, { headers: { "X-Seat-Phone": "d".repeat(64) } }],
    ["no phone", `/poker-seat/${TOKEN}`, {}],
    ["upper-case phone", `/poker-seat/${TOKEN}`, { headers: { "X-Seat-Phone": PHONE.toUpperCase() } }],
    ["short phone", `/poker-seat/${TOKEN}`, { headers: { "X-Seat-Phone": PHONE.slice(1) } }],
    ["short token", `/poker-seat/${TOKEN.slice(1)}`, { headers: { "X-Seat-Phone": PHONE } }],
    ["other function", `/calendar-feed/${TOKEN}`, { headers: { "X-Seat-Phone": PHONE } }],
    ["POST", `/poker-seat/${TOKEN}`, { method: "POST", headers: { "X-Seat-Phone": PHONE } }],
    ["HEAD", `/poker-seat/${TOKEN}`, { method: "HEAD", headers: { "X-Seat-Phone": PHONE } }],
    ["DELETE", `/poker-seat/${TOKEN}`, { method: "DELETE", headers: { "X-Seat-Phone": PHONE } }],
  ];
  for (const [name, path, init] of refused) {
    const res = await ask(path, init);
    assert.equal(res.status, 404, name);
    assert.equal(await res.text(), "", name);
    assert.equal(res.headers.get("cache-control"), "no-store", name);
  }
});

test("answerSeat reads by the SHA-256 of the token and of the phone value, never the values themselves", async () => {
  const asked = [];
  const res = await answerSeat(new Request(`https://p.supabase.co/poker-seat/${TOKEN}`, { headers: { "X-Seat-Phone": PHONE } }),
    async (hash, phoneHash) => { asked.push([hash, phoneHash]); return { seat: "Ana", hand: 3, cards: [] }; });
  assert.deepEqual(asked, [[sha(TOKEN), sha(PHONE)]]);
  assert.deepEqual(await res.json(), { seat: "Ana", hand: 3, cards: [] }, "between hands, no cards");
});

function chromium() {
  const check = fileURLToPath(new URL("../../../plugins/fabrik/pages/board/", import.meta.url));
  const ran = spawnSync("python3", ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(check)}); import page_check; print(page_check.browser() or "")`], { encoding: "utf-8" });
  return ran.status === 0 && ran.stdout.trim() ? ran.stdout.trim() : null;
}
const BROWSER = chromium();

async function onPhone(origin, token, profile, ms) {
  const dom = await new Promise((ok, fail) => execFile(BROWSER, ["--headless=new", "--disable-gpu", "--use-mock-keychain", "--password-store=basic",
    `--user-data-dir=${profile}`, "--disable-features=MacAppCodeSignClone", `--virtual-time-budget=${ms}`, "--dump-dom", `${origin}/${REF}/${token}`],
  { encoding: "utf-8", timeout: 60_000, killSignal: "SIGTERM" }, (err, stdout, stderr) => (stdout ? ok(stdout) : fail(err ?? new Error(stderr)))));
  const text = (id) => (new RegExp(`id="${id}"[^>]*>([^<]*)<`).exec(dom)?.[1] ?? "").replace(/&amp;/g, "&").replace(/&#39;|&apos;/g, "'");
  return { seat: text("seat"), hand: text("hand"), cards: [...dom.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]), note: text("note") };
}

test("on a phone, the page shows the seat's name, hand and cards, reads every 2 seconds, and a second phone is told the link is in use", { skip: !BROWSER }, async () => {
  const front = await serve((req) => worker.fetch(new Request(`https://table.fabrik.tech${new URL(req.url).pathname}`, req), env));
  const work = mkdtempSync(join(tmpdir(), "fabrik-table-"));
  read = seats();
  try {
    heard.length = 0;
    const first = await onPhone(front, TOKEN, join(work, "first"), 7000);
    assert.deepEqual(first, { seat: "Sam", hand: "Hand 12", cards: ["ace of spades", "king of diamonds"], note: "" });
    const reads = heard.filter((h) => h.path.endsWith(TOKEN));
    assert.ok(reads.length >= 3 && reads.length <= 5, `${reads.length} reads in 7 seconds`);
    assert.equal(new Set(reads.map((h) => h.headers["x-seat-phone"])).size, 1, "one phone value for every read");
    assert.match(reads[0].headers["x-seat-phone"], /^[0-9a-f]{64}$/);

    const again = await onPhone(front, TOKEN, join(work, "first"), 1000);
    assert.deepEqual(again.cards, ["ace of spades", "king of diamonds"], "the same phone keeps its value and its seat");

    heard.length = 0;
    const second = await onPhone(front, TOKEN, join(work, "second"), 7000);
    assert.deepEqual(second, { seat: "Your seat", hand: "", cards: [],
      note: "This link is in use on another phone, or its game has ended. The table can make a new one with Link again." });
    assert.equal(heard.length, 1, "it stops reading after the 404");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
