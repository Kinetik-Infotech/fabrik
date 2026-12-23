import { createHash } from "node:crypto";

const TOKEN = /^\/(?:functions\/v1\/)?poker-seat\/([0-9a-f]{64})\/?$/;
const PHONE = /^[0-9a-f]{64}$/;
const CARD = /^[2-9TJQKA][cdhs]$/;

export type Seat = { seat: string; hand: number; cards: string[] };
export type SeatRead = (hash: string, phoneHash: string) => Promise<Seat | null>;

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");
const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const gone = () => new Response(null, { status: 404, headers: HEADERS });

export async function answerSeat(req: Request, read: SeatRead): Promise<Response> {
  if (req.method !== "GET") return gone();
  const m = new URL(req.url).pathname.match(TOKEN);
  const phone = req.headers.get("X-Seat-Phone") ?? "";
  if (!m || !PHONE.test(phone)) return gone();
  const found = await read(sha256(m[1]), sha256(phone));
  if (!found) return gone();
  const cards = Array.isArray(found.cards) ? found.cards.filter((c) => typeof c === "string" && CARD.test(c)).slice(0, 2) : [];
  const body = { seat: String(found.seat ?? ""), hand: Number.isInteger(found.hand) ? found.hand : 0, cards };
  return new Response(JSON.stringify(body), { status: 200, headers: { ...HEADERS, "Content-Type": "application/json; charset=utf-8" } });
}

if (import.meta.main) {
  const { default: postgres } = await import("npm:postgres@3.4.9");
  const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 2, prepare: false, idle_timeout: 10, connection: { application_name: "poker-seat" } });
  const read: SeatRead = async (hash, phoneHash) => {
    const [row] = await sql`select fabrik_private.poker_seat_read(${hash}, ${phoneHash}) as seat`;
    return row?.seat ?? null;
  };
  Deno.serve(async (req) => {
    try { return await answerSeat(req, read); }
    catch (err) {
      console.error(`poker-seat: ${(err as Error).name}`);
      return new Response(JSON.stringify({ error: "The seat could not be read just now" }), { status: 503,
        headers: { ...HEADERS, "Content-Type": "application/json; charset=utf-8", "Retry-After": "5" } });
    }
  });
}
