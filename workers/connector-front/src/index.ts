// fabrik's connector at https://mcp.fabrik.tech/<project ref>. Each request under /<ref> goes on to that project's own
// connector, https://<ref>.supabase.co/functions/v1/fabrik-apps, with the same method, headers and body, and its answer
// comes back as it came. The person's token passes through and is checked there, as before; this Worker reads no token
// and keeps nothing. Two answers differ, so that Claude signs in for this address: the protected-resource metadata names
// https://mcp.fabrik.tech/<ref> as the resource, and a 401's WWW-Authenticate points to that metadata here. The sign-in
// itself stays the project's own Auth. The function's own address keeps working.
//
// It also serves fabrik's mark at the icon paths, from icons.ts, which make-icons.mjs draws from brand/favicon.svg.
import { FAVICON_ICO, ICON_PNG, ICON_SVG } from "./icons.ts";

export const ORIGIN = "https://mcp.fabrik.tech";

/** UPSTREAM, set only by the stand-in test, is the origin the project's functions are reached at in place of supabase.co. */
export interface Env { UPSTREAM?: string }

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const png = (size: number) => ({ type: "image/png", body: () => bytes(ICON_PNG[size]) });

/** The icon files, by path. */
export const FILES: Record<string, { type: string; body: () => BodyInit }> = {
  "/favicon.ico": { type: "image/x-icon", body: () => bytes(FAVICON_ICO) },
  "/favicon.svg": { type: "image/svg+xml", body: () => ICON_SVG },
  "/favicon.png": png(32),
  "/icon-96.png": png(96),
  "/icon-512.png": png(512),
  "/apple-touch-icon.png": png(180),
  "/apple-touch-icon-precomposed.png": png(180),
};

/** A Supabase project ref: 20 lowercase letters. */
const REF = /^[a-z]{20}$/;

const notFound = () => new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** The project's origin, where its functions and Auth are. */
const projectOf = (ref: string, env: Env) => env.UPSTREAM ?? `https://${ref}.supabase.co`;

const metadataUrl = (ref: string) => `${ORIGIN}/.well-known/oauth-protected-resource/${ref}`;

function metadata(req: Request, ref: string, env: Env): Response {
  if (req.method !== "GET" && req.method !== "HEAD") return notFound();
  return Response.json({ resource: `${ORIGIN}/${ref}`, authorization_servers: [`${projectOf(ref, env)}/auth/v1`], bearer_methods_supported: ["header"] },
    { headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" } });
}

async function forward(req: Request, ref: string, rest: string, search: string, env: Env): Promise<Response> {
  const target = `${projectOf(ref, env)}/functions/v1/fabrik-apps${rest}${search}`;
  const headers = new Headers(req.headers);
  for (const name of [...headers.keys()]) if (name.startsWith("cf-") || name === "host" || name === "x-forwarded-host") headers.delete(name);
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const res = await fetch(target, { method: req.method, headers, body: hasBody ? req.body : undefined, redirect: "manual" });
  return passOn(res, ref);
}

/** The answer types a connector gives: MCP's JSON and event stream, and plain text for a bare error. */
const SAFE_TYPE = /^(application\/json|text\/event-stream|text\/plain)(\s*;|$)/i;
/** The answer headers passed on. Every other one, such as Set-Cookie, Location or CORS, is dropped. */
const KEPT = ["content-type", "cache-control", "mcp-session-id", "mcp-protocol-version"];

/**
 * The function's answer as this address gives it. Any Supabase project can hold a function named fabrik-apps, so the
 * answer is never a page, a redirect or a cookie on mcp.fabrik.tech: a redirect, or a body of any other type, is
 * refused, 502. What passes on keeps only the KEPT headers, cannot be sniffed and runs nothing in a browser.
 */
export function passOn(res: Response, ref: string): Response {
  const type = res.headers.get("content-type") ?? "";
  // A 202 or 204 carries no body here, whatever the project sent with it.
  const bodiless = res.status === 202 || res.status === 204;
  if ((res.status >= 300 && res.status < 400) || (!bodiless && res.body !== null && !SAFE_TYPE.test(type))) {
    return new Response("The project's connector gave an answer this address does not pass on.", { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" } });
  }
  const headers = new Headers({ "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Referrer-Policy": "no-referrer" });
  for (const name of KEPT) { const value = res.headers.get(name); if (value !== null) headers.set(name, value); }
  if (res.status === 401) headers.set("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl(ref)}"`);
  if (bodiless) { headers.delete("content-type"); return new Response(null, { status: res.status, statusText: res.statusText, headers }); }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(req: Request, env: Env = {}): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    const file = Object.hasOwn(FILES, path) ? FILES[path] : null;
    if (file) {
      if (req.method !== "GET" && req.method !== "HEAD") return notFound();
      const headers = { "Content-Type": file.type, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" };
      return new Response(req.method === "HEAD" ? null : file.body(), { headers });
    }

    const meta = /^\/\.well-known\/oauth-protected-resource\/([^/]+)$/.exec(path);
    if (meta) return REF.test(meta[1]) ? metadata(req, meta[1], env) : notFound();

    const under = /^\/([^/]+)(\/.*)?$/.exec(path);
    if (!under || !REF.test(under[1])) return notFound();
    const [, ref, rest = ""] = under;
    if (rest === "/oauth-protected-resource" || rest === "/.well-known/oauth-protected-resource") return metadata(req, ref, env);
    return await forward(req, ref, rest, url.search, env);
  },
};
