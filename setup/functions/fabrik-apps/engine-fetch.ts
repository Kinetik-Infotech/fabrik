export type PinnedFile = { name: string; bytes: number; sha256: string };
type Source = { at: string; headers?: Record<string, string>; ms: number };

const OWN_MS = 10_000, OUTSIDE_MS = 20_000;

async function fromSource(file: PinnedFile, source: Source): Promise<Uint8Array> {
  const res = await fetch(`${source.at}${file.name}`, { headers: source.headers, redirect: source.headers ? "error" : "follow", signal: AbortSignal.timeout(source.ms) });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`${file.name} gave HTTP ${res.status}`); }
  const tooLong = () => new Error(`${file.name} is longer than the pinned file's ${file.bytes} bytes`);
  const length = res.headers.get("content-length");
  if (length !== null && Number(length) > file.bytes) { await res.body?.cancel(); throw tooLong(); }
  const bytes = new Uint8Array(file.bytes);
  let got = 0;
  const reader = res.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > file.bytes) { await reader.cancel(); throw tooLong(); }
    bytes.set(value, got);
    got += value.length;
  }
  if (got !== file.bytes) throw new Error(`${file.name} is not the pinned file: ${got} bytes, not ${file.bytes}`);
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (sha !== file.sha256) throw new Error(`${file.name} is not the pinned file: SHA-256 ${sha}`);
  return bytes;
}

export function ownEngine(ownFunction: string): Source[] {
  const project = Deno.env.get("SUPABASE_URL"), key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  return project && key ? [{ at: `${project}/functions/v1/${ownFunction}/`, headers: { Authorization: `Bearer ${key}` }, ms: OWN_MS }] : [];
}
export const engineSources = (ownFunction: string, outside: string): Source[] => [...ownEngine(ownFunction), { at: outside, ms: OUTSIDE_MS }];

export async function pinnedFile(file: PinnedFile, sources: Source[]): Promise<Uint8Array> {
  let problem: unknown = new Error(`${file.name} has no source`);
  for (const source of sources) {
    try { return await fromSource(file, source); }
    catch (err) {
      problem = err;
      console.error(`fabrik-apps: ${source.at} did not give the engine:`, (err as Error)?.message ?? err);
    }
  }
  throw problem;
}
