import { AsyncLocalStorage } from "node:async_hooks";
import postgres from "npm:postgres@3.4.9";
import { CHUNKER, cutForSearch, type Extraction, extractSections } from "./text.ts";

declare const Supabase: { ai: { Session: new (model: string) => { run(input: string, options: object): Promise<unknown> } } };

const PROJECT = Deno.env.get("SUPABASE_URL")!;
const STORAGE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const runs = new AsyncLocalStorage<postgres.Sql>();
const sql = ((strings: TemplateStringsArray, ...values: unknown[]) =>
  runs.getStore()!(strings, ...(values as postgres.ParameterOrFragment<never>[]))) as unknown as postgres.Sql;
const model = new Supabase.ai.Session("gte-small");

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function refused(req: Request): Promise<boolean> {
  const given = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const [row] = await sql`select decrypted_secret as secret from vault.decrypted_secrets where name = 'file_search_worker_secret'`;
  return !row?.secret || given !== row.secret;
}

function objectUrl(bucket: string, name: string): string {
  return `${PROJECT}/storage/v1/object/${encodeURIComponent(bucket)}/${name.split("/").map(encodeURIComponent).join("/")}`;
}

const BUDGET_MS = 900;

let instanceMs = 0;
let instanceRows = 0;

async function counted<T>(work: () => Promise<T> | T): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    instanceMs += performance.now() - started;
  }
}

let turn: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const mine = turn.then(work);
  turn = mine.catch(() => {});
  return mine;
}

async function withinBudget<T>(job: string, claim: () => Promise<readonly Record<string, unknown>[]>, one: (row: Record<string, any>) => Promise<T>) {
  const done: T[] = [];
  for (;;) {
    const step = await oneAtATime(async () => {
      if (instanceRows > 0 && instanceMs >= BUDGET_MS) return { took: false, over: true };
      const [row] = await claim();
      if (!row) return { took: false, over: false };
      const before = instanceMs;
      const result = await one(row);
      instanceRows++;
      console.log(`file-search-worker: ${job} ${done.length + 1}, ${describe(row)} in ${Math.round(instanceMs - before)} ms, instance ${Math.round(instanceMs)} ms over ${instanceRows} rows`);
      return { took: true, over: false, result };
    });
    if (step.took) done.push(step.result as T);
    else if (step.over) {
      if (done.length === 0) console.log(`file-search-worker: ${job} took no row: the instance's rows have used ${Math.round(instanceMs)} ms over ${instanceRows} rows`);
      break;
    }
    else return { done, continued: false };
  }
  if (done.length === 0) return { done, continued: false };
  const [{ more }] = await sql`select file_search.has_work(${job}) as more`;
  if (more) await sql`select file_search.call_worker(${job})`;
  return { done, continued: more as boolean };
}

const describe = (row: Record<string, any>) => row.sentences
  ? `${row.sentences.length} sentences of ${row.sentences.reduce((n: number, s: Record<string, any>) => n + s.body.length, 0)} characters`
  : row.body !== undefined ? `${row.body.length} characters` : "a file";

async function sectionsOf(file: Record<string, any>, where: string): Promise<Extraction> {
  if (typeof file.record_text === "string")
    return file.record_text.trim() ? { outcome: "extracted", sections: [{ place: null, text: file.record_text }] } : { outcome: "no_text", sections: [] };
  const res = await fetch(objectUrl(file.bucket_id, file.name), { headers: { Authorization: `Bearer ${STORAGE_KEY}`, apikey: STORAGE_KEY } });
  if (!res.ok) throw new Error(`Storage answered ${res.status} for ${where}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return await counted(() => extractSections(bytes, res.headers.get("content-type"), file.name));
}

async function takeText(file: Record<string, any>) {
  const where = `${file.bucket_id}/${file.name}`;
  try {
    const got = await sectionsOf(file, where);
    const { chunks, count, sections } = await counted(() => {
      const cut = cutForSearch(got);
      return { chunks: JSON.stringify(cut.chunks), count: cut.chunks.length, sections: JSON.stringify(cut.sections) };
    });
    await sql`select file_search.record_file_text(${file.version_id}, ${got.outcome}, ${chunks}::text::jsonb, null, ${sections}::text::jsonb, ${CHUNKER}::smallint)`;
    return { file: where, outcome: got.outcome, chunks: count };
  } catch (err) {
    await sql`select file_search.record_file_text(${file.version_id}, 'failed', null, ${message(err)})`;
    return { file: where, outcome: "failed", problem: message(err) };
  }
}

async function makeVector(chunk: Record<string, any>) {
  try {
    const vector = Array.from(await counted(() => model.run(chunk.body, { mean_pool: true, normalize: true })) as number[]);
    await sql`select file_search.record_chunk_vector(${chunk.chunk_id}, ${`[${vector.join(",")}]`}, null)`;
    return true;
  } catch (err) {
    await sql`select file_search.record_chunk_vector(${chunk.chunk_id}, null, ${message(err)})`;
    return false;
  }
}

const SENTENCE_BATCH = 2;
const SENTENCE_CHARS = 900;

async function makeSentenceVector(sentence: Record<string, any>) {
  try {
    const vector = Array.from(await counted(() => model.run(sentence.body, { mean_pool: true, normalize: true })) as number[]);
    await sql`select file_search.record_sentence_vector(${sentence.sentence_id}, ${`[${vector.join(",")}]`}, null)`;
    return true;
  } catch (err) {
    await sql`select file_search.record_sentence_vector(${sentence.sentence_id}, null, ${message(err)})`;
    return false;
  }
}

async function makeSentenceVectors(sentences: Record<string, any>[]) {
  const done: { sentence: boolean; ok: boolean }[] = [];
  for (const sentence of sentences) done.push({ sentence: true, ok: await makeSentenceVector(sentence) });
  return done;
}

async function makeEntityVector(entity: Record<string, any>) {
  try {
    const vector = Array.from(await counted(() => model.run(entity.body, { mean_pool: true, normalize: true })) as number[]);
    await sql`select file_search.record_entity_vector(${entity.entity_id}, ${`[${vector.join(",")}]`}, null)`;
    return true;
  } catch (err) {
    await sql`select file_search.record_entity_vector(${entity.entity_id}, null, ${message(err)})`;
    return false;
  }
}

Deno.serve(async (req) => {
  const db = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, connection: { application_name: "file-search-worker" } });
  try {
    return await runs.run(db, () => run(req));
  } finally {
    await db.end();
  }
});

async function run(req: Request): Promise<Response> {
  if (await refused(req)) return json(401, { ok: false, problem: "Refused: this is not the file search worker's secret." });
  const body = await req.json().catch(() => undefined);
  const job = body?.job;
  const call = Number.isSafeInteger(body?.call) ? body.call : null;
  if (job === "extract") {
    const [{ requeued }] = await sql`select file_search.requeue_stale(${CHUNKER}::smallint) as requeued`.catch((err) => {
      if (err?.code !== "42883") throw err;
      return [{ requeued: 0 }];
    });
    if (requeued > 0) console.log(`file-search-worker: ${requeued} files an older chunker read wait to be read again`);
    const { done, continued } = await withinBudget(job, () => sql`select * from file_search.claim_files(1, ${call})`, takeText);
    return json(200, { ok: true, files: done, continued });
  }
  if (job === "embed") {
    const { done, continued } = await withinBudget(job, async () => {
      const chunks = await sql`select * from file_search.claim_chunks(1, ${call})`;
      if (chunks.length) return chunks;
      const sentences = await sql`select * from file_search.claim_sentences(${SENTENCE_BATCH}, ${SENTENCE_CHARS})`
        .catch((err) => {
          if (err?.code !== "42883") throw err;
          console.log("file-search-worker: claim_sentences(integer, integer) is missing, so sentences are claimed with no character budget. Apply file search upgrade 0005-worker-budget.");
          return sql`select * from file_search.claim_sentences(${SENTENCE_BATCH})`;
        });
      return sentences.length ? [{ sentences }] : [];
    }, async (row) => row.sentences ? await makeSentenceVectors(row.sentences) : [{ sentence: false, ok: await makeVector(row) }]);
    const all = done.flat();
    const count = (sentence: boolean, ok: boolean) => all.filter((d) => d.sentence === sentence && d.ok === ok).length;
    return json(200, { ok: true, chunks: { embedded: count(false, true), failed: count(false, false) },
      sentences: { embedded: count(true, true), failed: count(true, false) }, continued });
  }
  if (job === "graph") {
    const { done, continued } = await withinBudget(job, () => sql`select * from file_search.claim_entities(1)`, makeEntityVector);
    return json(200, { ok: true, entities: { embedded: done.filter(Boolean).length, failed: done.filter((ok) => !ok).length }, continued });
  }
  return json(400, { ok: false, problem: 'Name the job: {"job": "extract"}, {"job": "embed"} or {"job": "graph"}.' });
}
