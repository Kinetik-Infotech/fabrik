import { decodeBase64 } from "jsr:@std/encoding@1.0.10/base64";
import { answer, type Ctx, refused, type Result, scopeOf } from "./tool.ts";

export const GENERAL = "general";

export const reasonOf = (given: string | undefined, toolName: string) => given?.trim() ? given : `Saved with ${toolName}`;

type Kind = "activity" | "decision" | "evidence" | "model";

export function newFields(kind: Kind, type: string, text: string, properties: Record<string, unknown> = {}, fields: Record<string, unknown> = {}) {
  const filled: Record<string, unknown> =
    kind === "evidence" ? { summary: text, source_reference: null, source_date: null, standing: "stated", limitations: "" }
    : kind === "model" ? { model_kind: "observed_current", source_version: "fabrik connector", source_status: "saved", description: text,
      graph: { format_version: 1, nodes: [], edges: [] } }
    : kind === "activity" ? { description: text }
    : { question: text };
  return { ...filled, ...fields, type, properties };
}

// deno-lint-ignore no-explicit-any
export async function data(ctx: Ctx, fn: string, args: Record<string, unknown> = {}): Promise<{ ok: true; data: any } | { ok: false; result: Result }> {
  const { data, error } = await ctx.fabrik.rpc(fn, args);
  if (error) return { ok: false, result: refused(error.message) };
  if (data && typeof data === "object" && data.refused === true) return { ok: false, result: refused(String(data.problem ?? "fabrik refused the change.")) };
  return { ok: true, data };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function named(ctx: Ctx, record: string, type?: string, deletedFirst = false): Promise<{ ok: true; id: string } | { ok: false; result: Result }> {
  const given = record.trim();
  if (UUID.test(given)) return { ok: true, id: given };
  const found = await data(ctx, "fabrik_find_by_name", { p_name: given, p_type: type ?? null, p_trashed: true });
  if (!found.ok) return found;
  // deno-lint-ignore no-explicit-any
  const hits: any[] = found.data ?? [];
  if (hits.length === 0) return { ok: false, result: refused(`Record unavailable: no ${type ?? "record"} you can read has the title "${given}"`) };
  const live = hits.filter((x) => x.deleted !== true), gone = hits.filter((x) => x.deleted === true);
  const [first, second] = deletedFirst ? [gone, live] : [live, gone];
  const one = first.length === 1 ? first[0] : first.length === 0 && second.length === 1 ? second[0] : null;
  if (one) return { ok: true, id: one.record_id };
  return { ok: false, result: refused(`More than one ${type ?? "record"} has the title "${given}": ` +
    hits.map((x) => `${x.title} (scope ${x.scope_id}, saved ${x.saved_at}${x.deleted ? ", deleted" : ""}, id ${x.record_id})`).join("; ")) };
}

// deno-lint-ignore no-explicit-any
export async function linkable(ctx: Ctx, record: string): Promise<{ ok: true; id: string; record: any } | { ok: false; result: Result }> {
  const shown = await data(ctx, "fabrik_show_record", { p_record: record });
  if (!shown.ok) return shown;
  if (isTrashed(shown.data.payload)) {
    return { ok: false, result: refused(`"${shown.data.title}" is deleted, so it cannot be linked. restore_record brings it back first.`) };
  }
  return { ok: true, id: shown.data.record_id, record: shown.data };
}

// deno-lint-ignore no-explicit-any
export const isTrashed = (payload: any) => payload?.properties?.trashed_at != null;

export async function setTrashed(ctx: Ctx, record: string, trash: boolean, reason: string): Promise<Result> {
  const id = await named(ctx, record, undefined, !trash);
  if (!id.ok) return id.result;
  const shown = await data(ctx, "fabrik_show_record", { p_record: id.id });
  if (!shown.ok) return shown.result;
  const title = shown.data.title;
  if (trash && isTrashed(shown.data.payload)) return refused(`"${title}" is already deleted. restore_record brings it back.`);
  if (!trash && !isTrashed(shown.data.payload)) return refused(`"${title}" is not deleted, so there is nothing to restore.`);
  const properties = trash ? { trashed_at: new Date().toISOString(), trashed_reason: reason } : { trashed_at: null, trashed_reason: null };
  const saved = await data(ctx, "fabrik_change_properties", { p_record: shown.data.record_id, p_reason: reason, p_properties: properties });
  if (!saved.ok) return saved.result;
  if (trash) return answer(saved.data);
  const same = await data(ctx, "fabrik_find_by_name", { p_name: title, p_type: null, p_trashed: false });
  if (!same.ok) return same.result;
  // deno-lint-ignore no-explicit-any
  const others = (same.data as any[]).filter((x) => x.record_id !== shown.data.record_id);
  if (!others.length) return answer(saved.data);
  return answer({ ...saved.data, same_title: others.map(({ record_id, type, scope_id, saved_at }) => ({ record_id, type, scope_id, saved_at })),
    note: `"${title}" is back, and ${others.length === 1 ? "another record" : `${others.length} other records`} not deleted ` +
      `${others.length === 1 ? "has" : "have"} the same title, so the title alone now names neither: name each by its record_id, ` +
      "or give one a new title with update_record." });
}

export async function ownRecord(ctx: Ctx, type: string): Promise<{ scope: { scope_id: string; code: string; name: string };
  // deno-lint-ignore no-explicit-any
  record: any } | Result> {
  const scope = await scopeOf(ctx, GENERAL);
  if (typeof scope === "string") return refused(scope);
  const found = await data(ctx, "fabrik_find_typed", { p_type: type, p_match: {}, p_words: null, p_trashed: false, p_limit: 50, p_own: true });
  if (!found.ok) return found.result;
  // deno-lint-ignore no-explicit-any
  return { scope, record: (found.data.items as any[]).find((x) => x.scope_id === scope.scope_id) ?? null };
}

// deno-lint-ignore no-explicit-any
export const changedByOther = (record: any) => record != null && record.latest_own !== true;

// deno-lint-ignore no-explicit-any
export function ownProperties(record: any, props: Record<string, unknown>): Record<string, unknown> {
  if (!changedByOther(record)) return props;
  return { ...Object.fromEntries(Object.keys(record.payload?.properties ?? {}).map((k) => [k, null])), ...props };
}


export const UPLOAD_LIMIT = 6 * 1024 * 1024;
const CONTENT_TYPES: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".csv": "text/csv", ".json": "application/json", ".txt": "text/plain", ".md": "text/markdown", ".zip": "application/zip",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
export function objectPath(path: string): string | null {
  if (path.length > 1024 || path.startsWith("/")) return null;
  const parts = path.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  return parts.map(encodeURIComponent).join("/");
}

export type Upload = { scope: string; path: string; content: string; encoding?: "text" | "base64"; content_type?: string; overwrite?: boolean };

export const notAPath = (path: string) =>
  `Not a path inside a scope: ${path}. Give a path such as notes.md or reports/q3.pdf, with no leading /, and no . or .. parts.`;

export async function uploadFile(ctx: Ctx, a: Upload): Promise<Result> {
  if (!objectPath(a.path)) return refused(notAPath(a.path));
  let bytes: Uint8Array<ArrayBuffer>;
  if (a.encoding === "base64") {
    try { bytes = decodeBase64(a.content.replace(/\s+/g, "")) as Uint8Array<ArrayBuffer>; }
    catch { return refused("The content is not valid base64."); }
  } else bytes = new TextEncoder().encode(a.content);
  if (bytes.length > UPLOAD_LIMIT) return refused(`The file is ${bytes.length} bytes, over the ${UPLOAD_LIMIT}-byte limit.`);
  const found = await scopeOf(ctx, a.scope);
  if (typeof found === "string") return refused(found);
  const ext = /\.[^./]+$/.exec(a.path)?.[0].toLowerCase() ?? "";
  return await putFile(ctx, found, a.path, bytes, a.content_type ?? CONTENT_TYPES[ext] ?? "application/octet-stream", a.overwrite);
}

export async function putFile(ctx: Ctx, scope: { code: string; name: string }, path: string, bytes: Uint8Array<ArrayBuffer>, type: string,
  overwrite = false): Promise<Result> {
  const encoded = objectPath(path);
  if (!encoded) return refused(notAPath(path));
  const res = await ctx.project(`/storage/v1/object/${scope.code}/${encoded}`, {
    method: "POST", headers: { "Content-Type": type, "x-upsert": overwrite ? "true" : "false" }, body: bytes,
  });
  // deno-lint-ignore no-explicit-any
  const body: any = await res.json().catch(() => null);
  if (!res.ok) {
    const said = String(body?.message ?? body?.error ?? `Storage answered ${res.status}`);
    if (/already exists/i.test(said)) return refused(`${said}: ${path} is already in ${scope.name}. Pass overwrite true to replace it.`);
    return refused(`Storage refused the upload to ${scope.name}: ${said}`);
  }
  return answer({ scope: scope.code, scope_name: scope.name, path, size: bytes.length, content_type: type });
}
