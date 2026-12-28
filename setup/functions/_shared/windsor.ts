import type postgres from "npm:postgres@3.4.9";

export const WINDSOR = "https://connectors.windsor.ai";
export const WINDSOR_ACCOUNTS = "https://onboard.windsor.ai/api/common/ds-accounts";
export const WINDSOR_KEY = "windsor_api_key";
export const API_KEY = /^[\x21-\x7e]{8,500}$/;
const READ_TIMEOUT_MS = 20_000;
const PUBLISH_TIMEOUT_MS = 120_000;
const LINK_TIMEOUT_MS = 10_000;
const LINK_SECONDS = 3600;
const URL_MAX = 2083;
const ANSWER_MAX = 4 * 1024 * 1024;

export const seam = { fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init) };

type Kind = "image" | "video" | "document";
const KINDS: Record<Kind, string[]> = {
  image: ["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff"],
  video: ["mp4", "mov", "webm"],
  document: ["pdf", "ppt", "pptx", "doc", "docx"],
};
type Takes = Partial<Record<Kind, string>>;
export type Shape = { label: string; caption?: string; alt?: true; one?: Takes; cover?: string; instead?: string; many?: Takes; field?: string; min?: number; max?: number; needs?: string };
const IMAGE: Takes = { image: "image_url" }, VIDEO: Takes = { video: "video_url" };

export const NETWORKS: Record<string, { name: string; caption: number; posts: Record<string, Shape> }> = {
  instagram: { name: "Instagram", caption: 2200, posts: {
    create_image_post: { label: "Image", caption: "caption", alt: true, one: IMAGE },
    create_video_post: { label: "Reel", caption: "caption", one: VIDEO, cover: "cover_url" },
    create_carousel_post: { label: "Carousel", caption: "caption", alt: true, many: { ...IMAGE, ...VIDEO }, field: "items", min: 2, max: 10 },
    create_story: { label: "Story", one: { ...IMAGE, ...VIDEO } },
  } },
  facebook_organic: { name: "Facebook", caption: 63_206, posts: {
    create_post: { label: "Text", caption: "message" },
    create_photo_post: { label: "Photo", caption: "caption", one: IMAGE },
    create_multi_photo_post: { label: "Photos", caption: "message", many: IMAGE, field: "photos", min: 2, max: 20 },
    create_video_post: { label: "Video", caption: "description", one: VIDEO },
    create_reel: { label: "Reel", caption: "description", one: VIDEO },
    create_photo_story: { label: "Photo story", one: IMAGE },
    create_video_story: { label: "Video story", one: VIDEO },
  } },
  linkedin_organic: { name: "LinkedIn", caption: 3000, posts: {
    create_post: { label: "Text", caption: "commentary" },
    create_image_post: { label: "Image", caption: "commentary", alt: true, one: IMAGE },
    create_multi_image_post: { label: "Images", caption: "commentary", alt: true, many: IMAGE, field: "images", min: 2, max: 20 },
    create_document_post: { label: "Document", caption: "commentary", one: { document: "document_url" }, instead: "document_urn", needs: "title" },
    create_video_post: { label: "Video", caption: "commentary", one: VIDEO, instead: "video_urn" },
  } },
  tiktok_organic: { name: "TikTok", caption: 2200, posts: { create_video_post: { label: "Video", caption: "caption", one: VIDEO } } },
  threads: { name: "Threads", caption: 500, posts: {
    create_text_post: { label: "Text", caption: "text" },
    create_image_post: { label: "Image", caption: "text", one: IMAGE },
    create_video_post: { label: "Video", caption: "text", one: VIDEO },
    create_carousel_post: { label: "Carousel", caption: "text", many: { ...IMAGE, ...VIDEO }, field: "items", min: 2, max: 20 },
  } },
};

export type PostFile = { scope: string; path: string; version?: string; alt_text?: string };
export type Post = { network: string; account: string; action: string; caption: string; params: Record<string, unknown>; files: PostFile[]; cover?: PostFile | null };
export class PostRefusal extends Error {}
export class KeyRefused extends Error {
  constructor() { super("Windsor.ai refused the API key. An administrator types it again on the card show_social_setup shows."); }
}

const shapeOf = (p: Pick<Post, "network" | "action">): Shape | undefined =>
  Object.hasOwn(NETWORKS, p.network) && Object.hasOwn(NETWORKS[p.network].posts, p.action) ? NETWORKS[p.network].posts[p.action] : undefined;
export const labelOf = (p: Pick<Post, "network" | "action">) => shapeOf(p)?.label ?? p.action;
export const networkName = (network: string) => Object.hasOwn(NETWORKS, network) ? NETWORKS[network].name : network;
export const nameOf = (f: PostFile) => `${f.scope}/${f.path}`;

function fieldFor(f: PostFile, takes: Takes): string {
  const type = f.path.split("/").at(-1)!.split(".").at(-1)!.toLowerCase();
  const kinds = Object.keys(takes) as Kind[];
  const kind = kinds.find((k) => KINDS[k].includes(type));
  if (!kind) throw new PostRefusal(`${nameOf(f)} doesn't fit this post, which takes ${kinds.map((k) => (k === "image" ? "an " : "a ") + k).join(" or ")}: ${kinds.flatMap((k) => KINDS[k]).join(", ")}.`);
  return takes[kind]!;
}

function checkParams(v: unknown): void {
  if (Array.isArray(v)) { v.forEach(checkParams); return; }
  if (!v || typeof v !== "object") return;
  for (const [k, x] of Object.entries(v)) {
    const name = k.toLowerCase();
    if (/_urls?$/.test(name)) throw new PostRefusal(`params holds ${k}. Give a file by its scope and path, in files, and fabrik makes the link.`);
    if (name === "scheduled_publish_time") throw new PostRefusal("params takes no scheduled_publish_time. Give the time as at.");
    if (name === "api_key") throw new PostRefusal("params takes no key.");
    checkParams(x);
  }
}

export function layOut(p: Post, links?: Map<PostFile, string>): Record<string, unknown> {
  const shape = shapeOf(p);
  if (!Object.hasOwn(NETWORKS, p.network)) throw new PostRefusal(`fabrik posts to ${Object.keys(NETWORKS).join(", ")}, and not to ${p.network}.`);
  if (!shape) throw new PostRefusal(`For ${p.network}, the action is one of ${Object.keys(NETWORKS[p.network].posts).join(", ")}.`);
  checkParams(p.params);
  const params = structuredClone(p.params), link = (f: PostFile) => links?.get(f) ?? "";
  if (shape.caption && params[shape.caption] !== undefined) throw new PostRefusal(`params holds ${shape.caption}. Give the post's text as caption.`);
  if (p.caption && !shape.caption) throw new PostRefusal("A story takes no caption.");
  const length = [...p.caption].length, most = NETWORKS[p.network].caption;
  if (length > most) throw new PostRefusal(`${networkName(p.network)} takes a caption of up to ${most} characters, and this one has ${length}.`);
  if (shape.needs && !(typeof params[shape.needs] === "string" && (params[shape.needs] as string).trim())) throw new PostRefusal(`This post needs a ${shape.needs}. Give it as ${shape.needs}, in params.`);
  if (p.caption) params[shape.caption!] = p.caption;
  if (!shape.alt && p.files.some((f) => f.alt_text)) throw new PostRefusal("This post takes no alt_text.");
  if (p.cover && !shape.cover) throw new PostRefusal("Only an Instagram reel takes a cover.");
  if (shape.many) {
    if (params[shape.field!] !== undefined) throw new PostRefusal(`params holds ${shape.field}. Give the files as files, in the order they are shown.`);
    if (p.files.length < shape.min! || p.files.length > shape.max!) throw new PostRefusal(`This post takes ${shape.min} to ${shape.max} files.`);
    params[shape.field!] = p.files.map((f) => ({ ...(f.alt_text ? { alt_text: f.alt_text } : {}), [fieldFor(f, shape.many!)]: link(f) }));
  } else if (shape.one) {
    const uploaded = shape.instead && typeof params[shape.instead] === "string" && params[shape.instead];
    if (uploaded && !p.files.length) return params;
    if (p.files.length !== 1) throw new PostRefusal("This post takes one file.");
    const [f] = p.files;
    params[fieldFor(f, shape.one)] = link(f);
    if (f.alt_text) params.alt_text = f.alt_text;
    if (p.cover) {
      if (!/\.jpe?g$/i.test(p.cover.path)) throw new PostRefusal("A reel's cover is a JPEG: jpg or jpeg.");
      params[shape.cover!] = link(p.cover);
    }
  } else {
    if (p.files.length) throw new PostRefusal("This post takes no file.");
    if (!p.caption && !(p.action === "create_post" && params.link)) throw new PostRefusal("Give the post's text, as caption.");
  }
  return params;
}

const forms = (key: string) => {
  const encoded = encodeURIComponent(key), all = [key, encoded, encodeURIComponent(encoded), new URLSearchParams({ key }).toString().slice(4)];
  return [...new Set([...all, ...all.map((f) => JSON.stringify(f).slice(1, -1))])].sort((a, b) => b.length - a.length);
};
export function withoutSecrets(text: string, key: string): string {
  let out = text;
  for (const form of forms(key)) out = out.replaceAll(form, "[key]");
  return out.replace(/api_key(?:=|%(?:25)*3D)[^&\s"']*/gi, "api_key=[key]").replace(/https?:\/\/[^\s"'<>]*\/storage\/v1\/[^\s"'<>]*/gi, "[file link]")
    .replace(/https?%(?:25)*3A[^\s"'<>&]*%(?:25)*2Fstorage%(?:25)*2Fv1%(?:25)*2F[^\s"'<>&]*/gi, "[file link]").replace(/token(?:=|%(?:25)*3D)[^&\s"']*/gi, "token=[token]");
}

const asked = (url: string, key: string, query: Record<string, string> = {}) => `${url}?${new URLSearchParams({ ...query, api_key: key })}`;
const text = (v: unknown) => typeof v === "string" ? v : "";

type Reply = { status: number; body: unknown };
async function ask(url: string, init: RequestInit, timeoutMs: number): Promise<Reply> {
  const res = await seam.fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of res.body ?? []) {
    size += part.length;
    if (size > ANSWER_MAX) throw new Error("the answer is too long");
    parts.push(part);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  const raw = new TextDecoder().decode(bytes);
  try { return { status: res.status, body: JSON.parse(raw) }; } catch { return { status: res.status, body: raw }; }
}

function errorOf(body: unknown, key: string): { code: string; said: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const inner = (b.error && typeof b.error === "object" ? b.error : {}) as Record<string, unknown>;
  const said = text(b.error) || text(inner.message) || text(b.message) || text(body);
  return { code: text(b.code) || text(inner.code), said: withoutSecrets(said, key).replace(/\s+/g, " ").trim().slice(0, 500) };
}
const keyRefused = (a: Reply, e: { code: string; said: string }) =>
  a.status === 401 || ["unauthorized", "authentication_error"].includes(e.code) || (e.code === "user_error" && /check the api key/i.test(e.said));

async function read(url: string, key: string): Promise<Record<string, unknown>[]> {
  let a: Reply;
  try { a = await ask(url, { method: "GET" }, READ_TIMEOUT_MS); }
  catch { throw new PostRefusal("Windsor.ai did not answer. Try again later."); }
  const e = errorOf(a.body, key);
  if (keyRefused(a, e)) throw new KeyRefused();
  if (a.status !== 200) throw new PostRefusal(`Windsor.ai answered ${a.status}: ${e.said || "no reason given"}`);
  if (!Array.isArray(a.body)) throw new PostRefusal("Windsor.ai's answer is not a list.");
  return a.body as Record<string, unknown>[];
}

export async function listActions(key: string, network: string): Promise<{ action: string; fields: string[] }[]> {
  return (await read(asked(`${WINDSOR}/${network}/actions`, key), key)).map((a) => {
    const schema = (a.schema && typeof a.schema === "object" ? a.schema : {}) as { properties?: unknown };
    return { action: text(a.id), fields: schema.properties && typeof schema.properties === "object" ? Object.keys(schema.properties) : [] };
  });
}

export type Account = { network: string; account: string; name: string; status: string | null };
export async function listAccounts(key: string): Promise<Account[]> {
  const got = await read(asked(WINDSOR_ACCOUNTS, key, { datasource: "all" }), key);
  if (!got.length) await listActions(key, "instagram");
  return got.map((a) => {
    const network = text(a.datasource), id = text(a.account_id) || String(a.account_id ?? "");
    const account = id.startsWith(`${network}__`) ? id.slice(network.length + 2) : id;
    return { network, account, name: text(a.account_name) || account, status: text(a.status) || null };
  }).filter((a) => Object.hasOwn(NETWORKS, a.network));
}

export async function keyOf(sql: postgres.Sql | postgres.TransactionSql): Promise<string | null> {
  const [row] = await sql`select decrypted_secret as s from vault.decrypted_secrets where name = ${WINDSOR_KEY}`;
  return row?.s || null;
}

export async function asPerson<T>(sql: postgres.Sql, person: string, work: (tx: postgres.TransactionSql) => Promise<T>, aal = "aal2"): Promise<T> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: person, role: "authenticated", aal })}, true)`;
    await tx`set local role authenticated`;
    return await work(tx);
  }) as T;
}

export async function versionsOf(sql: postgres.Sql, person: string, files: PostFile[], aal?: string): Promise<(string | null)[]> {
  if (!files.length) return [];
  return await asPerson(sql, person, async (tx) => {
    const found: (string | null)[] = [];
    for (const f of files) {
      const [row] = await tx`select concat_ws('/', coalesce(nullif(version, ''), updated_at::text), metadata ->> 'eTag') as v
        from storage.objects where bucket_id = ${f.scope} and name = ${f.path} and archived_at is null`;
      found.push(row?.v ?? null);
    }
    return found;
  }, aal);
}

async function linkTo(f: PostFile): Promise<string> {
  const base = Deno.env.get("SUPABASE_URL")!, key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const path = [f.scope, ...f.path.split("/")].map(encodeURIComponent).join("/");
  let made: string;
  try {
    const res = await seam.fetch(`${base}/storage/v1/object/sign/${path}`, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${key}`, apikey: key, "Content-Type": "application/json" }, body: JSON.stringify({ expiresIn: LINK_SECONDS }) });
    if (!res.ok) { await res.body?.cancel(); throw new Error("refused"); }
    made = text((await res.json())?.signedURL);
  } catch { throw new PostRefusal(`fabrik could not make the link to ${nameOf(f)}.`); }
  if (!made.startsWith("/object/sign/")) throw new PostRefusal(`fabrik could not make the link to ${nameOf(f)}.`);
  const link = `${base}/storage/v1${made}`;
  if (link.length > URL_MAX) throw new PostRefusal(`The link to ${nameOf(f)} is longer than Windsor.ai takes. Give the file a shorter name or folder.`);
  return link;
}

export type Ending = { outcome: "sent" | "failed" | "uncertain"; problem?: string };
const failed = (problem: string): Ending => ({ outcome: "failed", problem });
const uncertain = (problem: string): Ending => ({ outcome: "uncertain", problem });

async function publish(key: string, p: Post, params: Record<string, unknown>): Promise<Ending> {
  let a: Reply;
  try {
    a = await ask(asked(`${WINDSOR}/${p.network}/actions`, key), { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: p.account, action: p.action, params }) }, PUBLISH_TIMEOUT_MS);
  } catch { return uncertain("Windsor.ai did not answer, or its answer broke off."); }
  const e = errorOf(a.body, key);
  if (a.status >= 400 && a.status < 500 && a.status !== 408) {
    if (keyRefused(a, e)) return failed(new KeyRefused().message);
    if (e.code === "write_actions_disabled") return failed("Write actions are off for this Windsor.ai API key's user. They turn them on in Windsor.ai, or a team owner does.");
    return failed(`Windsor.ai refused the post: ${e.said || `it answered ${a.status}`}`);
  }
  const result = text((a.body as { result?: unknown } | null)?.result);
  if (a.status < 200 || a.status >= 300 || !result) return uncertain(`Windsor.ai answered ${a.status}${e.said ? `: ${e.said}` : ", with no result"}.`);
  const waiting = /\b(video_urn|document_urn)\b/.exec(result);
  if (p.network === "linkedin_organic" && waiting && p.files.length) {
    return failed(`LinkedIn is still processing the file, so nothing was posted. Post again later with the ${waiting[1]} in params and no file: ${withoutSecrets(result, key).slice(0, 500)}`);
  }
  return { outcome: "sent" };
}

export async function sendPost(sql: postgres.Sql, person: string, p: Post): Promise<Ending> {
  let counted: string | null = null, ending: Ending;
  try {
    const key = await keyOf(sql);
    if (!key) return failed("Windsor.ai is not connected. An administrator types its API key on the card show_social_setup shows.");
    const files = [...p.files, ...(p.cover ? [p.cover] : [])], now = await versionsOf(sql, person, files);
    for (const [i, f] of files.entries()) {
      if (!now[i]) return failed(`${nameOf(f)} is gone, or the person who approved the post may no longer read it.`);
      if (now[i] !== f.version) return failed(`${nameOf(f)} was replaced after the post was approved.`);
    }
    const links = new Map(await Promise.all(files.map(async (f) => [f, await linkTo(f)] as const)));
    const params = layOut(p, links);
    const [{ id }] = await sql`select fabrik_private.social_post_count(${p.network}, ${p.account}) as id`;
    if (!id) return failed(`fabrik has sent this ${networkName(p.network)} account the most posts it sends in 24 hours.`);
    counted = id;
    ending = await publish(key, p, params);
    if (ending.outcome === "sent" && files.length) {
      const after = await versionsOf(sql, person, files).catch(() => []), swapped = files.find((f, i) => after[i] && after[i] !== f.version);
      if (swapped) ending = uncertain(`${nameOf(swapped)} was replaced while Windsor.ai was taking the post, so the new file may be out.`);
    }
  } catch (error) {
    ending = failed(error instanceof PostRefusal ? error.message : "fabrik could not prepare the post.");
    if (!(error instanceof PostRefusal)) console.error("send-later could not prepare a post:", (error as { code?: string })?.code ?? "no code");
  }
  if (counted && ending.outcome === "failed") await sql`select fabrik_private.social_post_uncount(${counted}::uuid)`.catch(() => {});
  return ending;
}
