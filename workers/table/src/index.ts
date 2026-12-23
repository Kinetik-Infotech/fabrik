import { BEAGLE_ICON_PNG, ICON_PNG, ICON_SVG } from "../../connector-front/src/icons.ts";

export const ORIGIN = "https://table.fabrik.tech";
export const BEAGLE_ORIGIN = "https://table.beagle.bot";

export const originOf = (url: URL) => url.hostname === new URL(BEAGLE_ORIGIN).hostname ? BEAGLE_ORIGIN : ORIGIN;

export interface Env { UPSTREAM?: string }

const REF = /^[a-z]{20}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PATH = /^\/([^/]+)\/([^/]+)(\/cards)?$/;

const notFound = () => new Response("Not found", { status: 404,
  headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
const refused = () => new Response("The project gave an answer this address does not pass on.", { status: 502,
  headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });

const projectOf = (ref: string, env: Env) => env.UPSTREAM ?? `https://${ref}.supabase.co`;

const SAFE_TYPE = /^application\/json(\s*;|$)/i;

const ANSWER_BYTES = 4096;
const SEAT_CHARS = 40;
const CARD = /^[2-9TJQKA][cdhs]$/;

function seatOf(text: string): { seat: string; hand: number; cards: string[] } | null {
  let x: unknown;
  try { x = JSON.parse(text); } catch { return null; }
  if (!x || typeof x !== "object" || Array.isArray(x) || Object.keys(x).sort().join() !== "cards,hand,seat") return null;
  const { seat, hand, cards } = x as Record<string, unknown>;
  if (typeof seat !== "string" || seat.length > SEAT_CHARS || !Number.isInteger(hand) || (hand as number) < 0) return null;
  if (!Array.isArray(cards) || cards.length > 2 || !cards.every((c) => typeof c === "string" && CARD.test(c))) return null;
  return { seat, hand: hand as number, cards: cards as string[] };
}

async function bodyText(res: Response, most: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > most) { await reader.cancel(); return null; }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.byteLength; }
  return new TextDecoder().decode(all);
}

export async function passOn(res: Response): Promise<Response> {
  const type = res.headers.get("content-type") ?? "";
  if (res.status === 404) { await res.body?.cancel(); return notFound(); }
  if (res.status !== 200 || !SAFE_TYPE.test(type)) { await res.body?.cancel(); return refused(); }
  const text = await bodyText(res, ANSWER_BYTES);
  const seat = text === null ? null : seatOf(text);
  if (!seat) return refused();
  return new Response(JSON.stringify(seat), { status: 200, headers: {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox", "Referrer-Policy": "no-referrer" } });
}

async function cards(req: Request, ref: string, token: string, env: Env): Promise<Response> {
  const phone = req.headers.get("x-seat-phone") ?? "";
  if (!HEX64.test(phone)) return notFound();
  let res: Response;
  try {
    res = await fetch(`${projectOf(ref, env)}/functions/v1/poker-seat/${token}`, { method: "GET", headers: { "X-Seat-Phone": phone }, redirect: "manual" });
  } catch {
    return new Response("The project could not be reached.", { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
  return passOn(res);
}

function nonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

export const policy = (n: string) => [
  "default-src 'none'", `script-src 'nonce-${n}'`, `style-src 'nonce-${n}'`, "img-src data:", "connect-src 'self'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join("; ");

export function page(beagle: boolean, n: string): string {
  const product = beagle ? "Beagle" : "fabrik";
  const mark = beagle
    ? `<img class="mark" alt="" width="32" height="32" src="data:image/png;base64,${BEAGLE_ICON_PNG[96]}">`
    : `<span class="mark" aria-hidden="true">${ICON_SVG}</span>`;
  const favicon = beagle ? BEAGLE_ICON_PNG[32] : ICON_PNG[32];
  return `<!DOCTYPE html>
<html lang="en" data-brand="${beagle ? "beagle" : "fabrik"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>Your seat | ${product}</title>
<link rel="icon" type="image/png" href="data:image/png;base64,${favicon}">
<style nonce="${n}">
:root { color-scheme: light dark; --red: #C0392B; --black: #141414; }
:root[data-brand="fabrik"] {
  --bg: light-dark(#F7F8FA, #0E0F11); --fg: light-dark(#141414, #F2F3F5); --muted: light-dark(#5B6470, #9AA1AB);
  --key: light-dark(#141414, #F2F3F5); --line: light-dark(#D9DCE1, #2A2D31);
  --heading: 'Inter', system-ui, 'Helvetica Neue', Arial, sans-serif;
}
:root[data-brand="beagle"] {
  --bg: light-dark(#F6F1E7, #14213A); --fg: light-dark(#1B2433, #F6F1E7); --muted: light-dark(#3F6FA8, #8DB4E2);
  --key: light-dark(#E3A82B, #F0BE4C); --line: light-dark(#E0D6C2, #2B3A57);
  --heading: 'Fraunces', Georgia, serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--fg); }
body { font: 17px/1.45 system-ui, sans-serif; padding: 20px 18px 32px; }
main { display: grid; gap: 14px; }
.head { display: flex; align-items: center; gap: 10px; padding-bottom: 12px; border-bottom: 2px solid var(--key); }
.mark, .mark svg { display: block; width: 32px; height: 32px; }
.product { font: 600 19px/1.2 var(--heading); letter-spacing: -.01em; }
h1 { margin: 6px 0 0; font: 600 32px/1.15 var(--heading); letter-spacing: -.02em; overflow-wrap: anywhere; }
.hand { margin: 0; color: var(--muted); font-size: 18px; }
.hand:empty { display: none; }
.cards { display: flex; gap: 4vw; justify-content: center; padding: 10px 0; }
.cards:empty { display: none; }
.card { width: min(42vw, 200px); aspect-ratio: 5 / 7; border-radius: 14px; background: #FFFFFF; color: var(--black);
  border: 1px solid #C9CDD3; box-shadow: 0 2px 10px rgba(0, 0, 0, .18); display: grid; place-content: center; justify-items: center;
  font-family: system-ui, sans-serif; line-height: 1; }
.card.red { color: var(--red); }
.rank { font-size: min(22vw, 104px); font-weight: 700; letter-spacing: -.04em; }
.suit { font-size: min(18vw, 88px); margin-top: 4px; }
.note { margin: 0; font-size: 18px; }
.note:empty { display: none; }
</style>
</head>
<body>
<main>
<header class="head">${mark}<span class="product">${product}</span></header>
<h1 id="seat">Your seat</h1>
<p id="hand" class="hand"></p>
<div id="cards" class="cards"></div>
<p id="note" class="note" role="status">Opening your seat.</p>
</main>
<script nonce="${n}">
(() => {
  const path = location.pathname.replace(/\\/$/, "");
  const token = path.split("/")[2] || "";
  const key = "seat-phone:" + token;
  const HEX64 = /^[0-9a-f]{64}$/;
  const make = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
  let phone = "";
  try {
    phone = localStorage.getItem(key) || "";
    if (!HEX64.test(phone)) { phone = make(); localStorage.setItem(key, phone); }
  } catch { phone = make(); }

  const RANKS = { "2": ["2", "two"], "3": ["3", "three"], "4": ["4", "four"], "5": ["5", "five"], "6": ["6", "six"],
    "7": ["7", "seven"], "8": ["8", "eight"], "9": ["9", "nine"], T: ["10", "ten"], J: ["J", "jack"], Q: ["Q", "queen"],
    K: ["K", "king"], A: ["A", "ace"] };
  const SUITS = { c: ["\\u2663\\uFE0E", "clubs"], d: ["\\u2666\\uFE0E", "diamonds"], h: ["\\u2665\\uFE0E", "hearts"], s: ["\\u2660\\uFE0E", "spades"] };
  const $ = (id) => document.getElementById(id);
  const note = (text) => { $("note").textContent = text; };

  function card(code) {
    const rank = RANKS[code[0]], suit = SUITS[code[1]];
    const el = document.createElement("div");
    el.className = "card" + (code[1] === "h" || code[1] === "d" ? " red" : "");
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", rank[1] + " of " + suit[1]);
    for (const [cls, text] of [["rank", rank[0]], ["suit", suit[0]]]) {
      const span = document.createElement("span");
      span.className = cls; span.textContent = text; span.setAttribute("aria-hidden", "true");
      el.append(span);
    }
    return el;
  }

  let shown = "";
  function show(seat) {
    const cards = Array.isArray(seat.cards) ? seat.cards.filter((c) => typeof c === "string" && RANKS[c[0]] && SUITS[c[1]] && c.length === 2) : [];
    $("seat").textContent = seat.seat || "Your seat";
    $("hand").textContent = Number.isInteger(seat.hand) && seat.hand > 0 ? "Hand " + seat.hand : "";
    const now = cards.join(" ");
    if (now !== shown) { $("cards").replaceChildren(...cards.map(card)); shown = now; }
    note(cards.length ? "" : "Waiting for the next hand.");
  }

  let timer = null, busy = false, ended = false;
  function next() {
    if (!ended && !busy && !timer && !document.hidden) timer = setTimeout(read, 2000);
  }
  async function read() {
    timer = null;
    if (ended || busy || document.hidden) return;
    busy = true;
    try {
      const res = await fetch(path + "/cards", { headers: { "X-Seat-Phone": phone }, cache: "no-store", credentials: "omit", redirect: "error" });
      if (res.status === 404) {
        ended = true;
        $("seat").textContent = "Your seat"; $("hand").textContent = ""; $("cards").replaceChildren(); shown = "";
        note("This link is in use on another phone, or its game has ended. The table can make a new one with Link again.");
        return;
      }
      if (!res.ok) throw new Error("status " + res.status);
      show(await res.json());
    } catch {
      note("The table can't be reached just now. Trying again.");
    } finally {
      busy = false;
      next();
    }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { clearTimeout(timer); timer = null; } else if (!timer) read();
  });
  read();
})();
</script>
</body>
</html>
`;
}

export default {
  async fetch(req: Request, env: Env = {}): Promise<Response> {
    const url = new URL(req.url);
    const m = PATH.exec(url.pathname);
    if (req.method !== "GET" || !m || !REF.test(m[1]) || !HEX64.test(m[2])) return notFound();
    const [, ref, token, wantsCards] = m;
    if (wantsCards) return cards(req, ref, token, env);
    const n = nonce();
    return new Response(page(originOf(url) === BEAGLE_ORIGIN, n), { headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": policy(n),
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" } });
  },
};
