import postgres from "npm:postgres@3.4.9";
import { CARDS } from "./card.ts";
import { GUIDES } from "./guides.ts";
import { BUILT_SERIAL } from "./content-serial.ts";
import { UPGRADE_PUBLIC_KEY } from "./upgrade-key.ts";

export const CONTENT_API = 7;

export type Guide = { topic: string; title: string; text: string };
export type Content = { serial: number; from: "bundle" | "built"; cards: Record<string, string>; guides: Guide[] };

export const CONTENT_TTL = 60_000;
const BUILT: Content = { serial: BUILT_SERIAL, from: "built", cards: CARDS, guides: GUIDES };

let sql: ReturnType<typeof postgres> | null = null;
const db = () => sql ??= postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "fabrik-apps content" } });

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export async function signedContent(text: string, signature: string, publicKey = UPGRADE_PUBLIC_KEY): Promise<boolean> {
  let sig: Uint8Array, raw: Uint8Array;
  try { sig = fromBase64(signature); raw = fromBase64(publicKey); } catch { return false; }
  if (sig.length !== 64 || raw.length !== 32) return false;
  const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  return await crypto.subtle.verify({ name: "Ed25519" }, key, sig, new TextEncoder().encode(text));
}

export async function bundleOf(body: string, signature: string, publicKey = UPGRADE_PUBLIC_KEY, serial?: number): Promise<{ content: Content | null; why?: string }> {
  if (!await signedContent(body, signature, publicKey)) return { content: null, why: "its signature does not match the upgrade key" };
  // deno-lint-ignore no-explicit-any
  let b: any;
  try { b = JSON.parse(body); } catch { return { content: null, why: "it is not JSON" }; }
  if (!Number.isInteger(b?.serial) || !Number.isInteger(b?.needs)) return { content: null, why: "it has no serial or needs" };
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

export function forgetContent() { kept = null; }
