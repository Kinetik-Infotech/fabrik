// The card pages and guides fabrik-apps serves. fabrik update sends a signed content bundle, setup/content/content.json,
// through fabrik-upgrade, which keeps it in fabrik_private.served_content, so a release that changes only a card page or
// a guide needs no deploy. content() reads the row with the highest serial over this function's own connection,
// SUPABASE_DB_URL, and keeps what it read for 60 seconds. It checks the row's signature against the upgrade public key,
// upgrade-key.ts, a copy of fabrik-upgrade's, on each read. It uses the bundle only when the signature holds, its serial
// is above BUILT_SERIAL, the bundle card.ts and guides.ts were made from, its needs is at most CONTENT_API, and it holds
// every card and at least one guide, and the serial it is stored under is its own. Otherwise, and on any failure, it uses card.ts's CARDS and guides.ts's GUIDES. So a
// person who can write to the database can't change a page: a bundle whose signature fails is never used.
import postgres from "npm:postgres@3.4.9";
import { CARDS } from "./card.ts";
import { GUIDES } from "./guides.ts";
import { BUILT_SERIAL } from "./content-serial.ts";
import { UPGRADE_PUBLIC_KEY } from "./upgrade-key.ts";

/** The card tools' version the pages in this function need. A card page that calls a new or changed card tool raises it,
 * and that release needs a deploy of fabrik-apps. The content bundle's needs must be at most this. */
export const CONTENT_API = 4;

export type Guide = { topic: string; title: string; text: string };
export type Content = { serial: number; from: "bundle" | "built"; cards: Record<string, string>; guides: Guide[] };

/** How long content() keeps what it read, in milliseconds. */
export const CONTENT_TTL = 60_000;
const BUILT: Content = { serial: BUILT_SERIAL, from: "built", cards: CARDS, guides: GUIDES };

let sql: ReturnType<typeof postgres> | null = null;
const db = () => sql ??= postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "fabrik-apps content" } });

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** True when signature is the upgrade key's Ed25519 signature over text's UTF-8 bytes. */
export async function signedContent(text: string, signature: string, publicKey = UPGRADE_PUBLIC_KEY): Promise<boolean> {
  let sig: Uint8Array, raw: Uint8Array;
  try { sig = fromBase64(signature); raw = fromBase64(publicKey); } catch { return false; }
  if (sig.length !== 64 || raw.length !== 32) return false;
  const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "Ed25519" }, key, sig, new TextEncoder().encode(text));
}

/** The bundle a stored row holds, or null with why, when it is not to be used. */
export async function bundleOf(body: string, signature: string, publicKey = UPGRADE_PUBLIC_KEY, serial?: number): Promise<{ content: Content | null; why?: string }> {
  if (!await signedContent(body, signature, publicKey)) return { content: null, why: "its signature does not match the upgrade key" };
  // deno-lint-ignore no-explicit-any
  let b: any;
  try { b = JSON.parse(body); } catch { return { content: null, why: "it is not JSON" }; }
  if (!Number.isInteger(b?.serial) || !Number.isInteger(b?.needs)) return { content: null, why: "it has no serial or needs" };
  // A signed bundle stored under another serial is refused, so an older bundle can't be stored above a newer one.
  if (serial !== undefined && b.serial !== serial) return { content: null, why: `it says serial ${b.serial}, and is stored as ${serial}` };
  if (b.serial <= BUILT_SERIAL) return { content: null, why: `its serial, ${b.serial}, is not above this function's own, ${BUILT_SERIAL}` };
  if (b.needs > CONTENT_API) return { content: null, why: `it needs card tools ${b.needs}, and this function has ${CONTENT_API}` };
  const cards = b.cards;
  if (!cards || typeof cards !== "object" || !Object.keys(CARDS).every((n) => typeof cards[n] === "string")) return { content: null, why: "it lacks a card" };
  const guides = b.guides;
  if (!Array.isArray(guides) || !guides.length || !guides.every((g) => typeof g?.topic === "string" && typeof g?.title === "string" && typeof g?.text === "string")) {
    return { content: null, why: "its guides are missing or malformed" };
  }
  return { content: { serial: b.serial, from: "bundle", cards, guides } };
}

let kept: { at: number; content: Content } | null = null;

/** The card pages and guides to serve now: the stored bundle when it may be used, else the ones built in. */
export async function content(now = Date.now()): Promise<Content> {
  if (kept && now - kept.at < CONTENT_TTL) return kept.content;
  let got = BUILT;
  try {
    const [row] = await db()`select serial, body, signature from fabrik_private.served_content order by serial desc limit 1`;
    if (row) {
      const { content: bundle, why } = await bundleOf(row.body, row.signature, UPGRADE_PUBLIC_KEY, row.serial);
      if (bundle) got = bundle;
      else if (row.serial > BUILT_SERIAL) console.error(`fabrik-apps: the stored content bundle ${row.serial} is not used: ${why}.`);
    }
  } catch (err) {
    console.error("fabrik-apps: the stored content bundle could not be read:", (err as Error)?.message ?? err);
  }
  kept = { at: now, content: got };
  return got;
}

/** Forgets what content() kept, so the next call reads the database again. */
export function forgetContent() { kept = null; }
