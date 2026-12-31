const digest = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const gone = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
const decoded = new Map<string, ArrayBuffer>();

export async function answerEngine(req: Request, files: Record<string, string>, key: string): Promise<Response> {
  const given = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const [a, b] = await Promise.all([digest(given), digest(key)]);
  if (req.method !== "GET" || !key || !a.every((byte, i) => byte === b[i])) return gone();
  const name = new URL(req.url).pathname.split("/").pop() ?? "";
  if (!Object.hasOwn(files, name)) return gone();
  let bytes = decoded.get(name);
  if (!bytes) {
    const text = atob(files[name]), made = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) made[i] = text.charCodeAt(i);
    bytes = made.buffer as ArrayBuffer;
    decoded.set(name, bytes);
  }
  return new Response(bytes, { status: 200, headers: { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.byteLength), "Cache-Control": "no-store" } });
}

export const serviceKey = () => Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
