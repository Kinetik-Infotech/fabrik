import { z } from "npm:zod@4.3.6";

export const VERSION = "0.1.0";

// deno-lint-ignore no-explicit-any
export type Fabrik = { rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: any; error: { message: string } | null }> };
export type Project = (path: string, init?: RequestInit) => Promise<Response>;
export type Ctx = { fabrik: Fabrik; project: Project; person?: string; aal?: string };
export type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; _meta?: Record<string, unknown>; isError?: boolean };
// deno-lint-ignore no-explicit-any
export type Tool<S extends z.ZodObject<any> = z.ZodObject<any>> = {
  name: string;
  description: string;
  input: S;
  meta?: Record<string, unknown>;
  run: (ctx: Ctx, args: z.infer<S>) => Promise<Result>;
};
// deno-lint-ignore no-explicit-any
export const tool = <S extends z.ZodObject<any>>(t: Tool<S>): Tool => t as unknown as Tool;

export const refused = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });
export const answer = (data: unknown): Result => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
  structuredContent: data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : { result: data },
});
export async function call(ctx: Ctx, fn: string, args: Record<string, unknown> = {}): Promise<Result> {
  const { data, error } = await ctx.fabrik.rpc(fn, args);
  if (error) return refused(error.message);
  if (data && typeof data === "object" && data.refused === true) return refused(String(data.problem ?? "fabrik refused the change."));
  return answer(data);
}

export async function scopeOf(ctx: Ctx, scope: string): Promise<{ scope_id: string; code: string; name: string } | string> {
  const all = await allScopes(ctx);
  return typeof all === "string" ? all : scopeIn(all, scope);
}

export type ScopeItem = { scope_id: string; code: string; display_name: string; [k: string]: unknown };

export async function allScopes(ctx: Ctx): Promise<ScopeItem[] | string> {
  const all: ScopeItem[] = [];
  let cursor: string | null = null;
  do {
    const { data, error } = await ctx.fabrik.rpc("fabrik_get_scopes", { p_cursor: cursor, p_limit: 100 });
    if (error) return error.message;
    all.push(...(data?.items ?? []));
    cursor = data?.next_cursor ?? null;
  } while (cursor);
  return all;
}

export function scopeIn(all: ScopeItem[], scope: string): { scope_id: string; code: string; name: string } | string {
  const named = scope.trim().toLowerCase();
  for (const key of ["scope_id", "code", "display_name"]) {
    const hits = all.filter((x) => String(x[key] ?? "").toLowerCase() === named);
    if (hits.length === 1) return { scope_id: hits[0].scope_id, code: hits[0].code, name: hits[0].display_name };
    if (hits.length > 1) {
      const each = [...hits].sort((a, b) => String(a.code).localeCompare(String(b.code)))
        .map((x) => `${x.display_name} (code ${x.code}, id ${x.scope_id})`).join("; ");
      return `More than one scope has the name "${scope}": ${each}. Name the scope by its scope_id.`;
    }
  }
  return `Scope unavailable: no scope you can see has the id, code or name "${scope}". list_scopes gives them.`;
}
