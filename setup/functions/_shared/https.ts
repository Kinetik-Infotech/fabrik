import { closeQuietly, connectTls, Refusal } from "./imap.ts";

const CRLF = "\r\n";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function headEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}

export function unchunk(body: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  let at = 0, size = 0;
  for (;;) {
    let eol = -1;
    for (let i = at; i + 1 < body.length; i++) if (body[i] === 13 && body[i + 1] === 10) { eol = i; break; }
    if (eol < 0) throw new Refusal("The calendar's answer was cut short.");
    const n = parseInt(decoder.decode(body.subarray(at, eol)).split(";")[0].trim(), 16);
    if (!Number.isFinite(n) || n < 0) throw new Refusal("The calendar's answer was malformed.");
    at = eol + 2;
    if (n === 0) break;
    if (at + n > body.length) throw new Refusal("The calendar's answer was cut short.");
    parts.push(body.subarray(at, at + n));
    size += n;
    at += n + 2;
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export function parseAnswer(raw: Uint8Array): Response {
  const end = headEnd(raw);
  if (end < 0) throw new Refusal("The calendar's answer was cut short.");
  const [statusLine, ...lines] = decoder.decode(raw.subarray(0, end)).split(CRLF);
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(statusLine)?.[1]);
  if (!(status >= 200 && status <= 599)) throw new Refusal("The calendar's answer was malformed.");
  const headers = new Headers();
  for (const l of lines) {
    const i = l.indexOf(":");
    if (i > 0) { try { headers.append(l.slice(0, i).trim(), l.slice(i + 1).trim()); } catch { } }
  }
  let body = raw.subarray(end + 4);
  if (/chunked/i.test(headers.get("transfer-encoding") ?? "")) body = unchunk(body);
  else if (headers.has("content-length")) {
    const length = Number(headers.get("content-length"));
    if (!Number.isSafeInteger(length) || length < 0) throw new Refusal("The calendar's answer was malformed.");
    if (body.length < length && status >= 200 && status < 300 && status !== 204) throw new Refusal("The calendar's answer was cut short.");
    body = body.subarray(0, length);
  }
  headers.delete("transfer-encoding");
  const empty = status === 204 || status === 304 || (status >= 100 && status < 200);
  return new Response(empty ? null : new Uint8Array(body), { status, headers });
}

const LATE = "The calendar did not answer in time.";

function untilAborted(connecting: Promise<Deno.TlsConn>, signal?: AbortSignal): Promise<Deno.TlsConn> {
  if (!signal) return connecting;
  return new Promise((resolve, reject) => {
    const stop = () => { reject(new Refusal(LATE)); connecting.then(closeQuietly, () => {}); };
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    connecting.then((conn) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) closeQuietly(conn); else resolve(conn);
    }, (error) => { signal.removeEventListener("abort", stop); reject(error); });
  });
}

export async function httpsGet(url: string, headers: Record<string, string>, { maxBytes, timeoutMs, signal }: { maxBytes: number; timeoutMs: number; signal?: AbortSignal }): Promise<Response> {
  const u = new URL(url);
  if (u.protocol !== "https:" || (u.port && u.port !== "443") || u.username || u.password) throw new Refusal("fabrik reaches a calendar only at an https:// address on port 443.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (signal?.aborted) throw new Refusal(LATE);
  const conn = await untilAborted(connectTls(host, 443), signal);
  const timer = setTimeout(() => closeQuietly(conn), timeoutMs);
  const abort = () => closeQuietly(conn);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const lines = [`GET ${u.pathname || "/"}${u.search} HTTP/1.1`, `Host: ${u.host}`, "User-Agent: fabrik", "Accept-Encoding: identity", "Connection: close"];
    for (const [k, v] of Object.entries(headers)) if (!/[\r\n]/.test(k + v)) lines.push(`${k}: ${v}`);
    await conn.write(encoder.encode(lines.join(CRLF) + CRLF + CRLF));
    const chunks: Uint8Array[] = [];
    let size = 0;
    const buf = new Uint8Array(64 * 1024);
    for (;;) {
      let n: number | null;
      try { n = await conn.read(buf); } catch { throw new Refusal(LATE); }
      if (signal?.aborted) throw new Refusal(LATE);
      if (n === null) break;
      size += n;
      if (size > maxBytes + 64 * 1024) throw new Refusal("The calendar is larger than fabrik copies.");
      chunks.push(buf.slice(0, n));
    }
    const raw = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { raw.set(c, at); at += c.length; }
    return parseAnswer(raw);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    closeQuietly(conn);
  }
}
