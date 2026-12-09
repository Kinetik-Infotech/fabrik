// File search's upgrade 0025-writes-in-batches and fabrik's 0055-record-embeddings: recording a file's text and its
// vectors costs a statement for each batch, never one for each sentence or vector. Each sentence's insert looked its
// part up again in a trigger of its own, and the computer kept each vector in a call and a statement of its own, each
// counted for the running tally. A business that uploaded its files 4 at a time, read and embedded on the computer, ran
// fabrik_record_text, fabrik_claim_text and fabrik_claim_embedding past the 8-second limit, and the project stopped
// answering. Here one person records a file of 40 parts, 200 sentences, through fabrik_record_text, and makes its
// vectors through the fabrik command's own embed run, embed.mjs's embedWaiting, as that person. No file search function
// runs once for each sentence, the vectors are kept in one call for each claim, and the tally is told of each claim's
// vectors once for each kind. The outcomes of a batch are then checked: a row another person claimed, or whose claim is
// stale, is refused and logged as a refusal, as fabrik_record_embedding refuses and logs it, a row that no longer waits
// is passed over, a vector that is not of unit length is kept as its reason, and rows not as described are refused
// whole. run.sh runs it as postgres on its own copy of the build.
import postgres from "npm:postgres@3.4.9";
import { embedWaiting } from "../../plugins/fabrik/cli/embed.mjs";

const sql = postgres(Deno.env.get("STAND_IN_DB")!, { max: 4, onnotice: () => {} });
let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen)}`}`);
  if (!ok) failed++;
}

/** Each argument's type, as the Data API casts it. */
const TYPES: Record<string, string> = { p_limit: "integer", p_file: "uuid", p_kind: "text", p_id: "uuid", p_embedding: "text", p_error: "text",
  p_version_id: "uuid", p_outcome: "text", p_chunks: "jsonb", p_sections: "jsonb", p_chunker: "smallint", p_rows: "jsonb" };

/** One fabrik function as the person: its jsonb answer, or the database's refusal thrown. */
function callAs(user: string) {
  return (fn: string, args: Record<string, unknown>) => sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: "authenticated" })}, true)`;
    await tx`set local role authenticated`;
    const keys = Object.keys(args);
    const parts = keys.map((k, i) => `${k} => $${i + 1}::${TYPES[k]}`);
    // A list or object goes as itself, since postgres.js sends a jsonb parameter as the JSON of the value it is given.
    const [{ r }] = await tx.unsafe(`select fabrik.${fn}(${parts.join(", ")}) as r`,
      keys.map((k) => args[k] === null || typeof args[k] === "object" ? args[k] : String(args[k])) as string[]);
    return r;
  });
}

// An administrator, whose computer may make vectors in every scope that is not private.
const [{ h }] = await sql`select gen_random_uuid() as h`;
await sql`insert into auth.users(id) values (${h})`;
const [{ a }] = await sql`select fabrik_private.provision_first_administrator(${h}, 'Batch check administrator') as a`;
await sql`insert into fabrik.scope(code, display_name, description, created_by) values ('batch_a', 'Batch A', 'Batch check', ${a}),
  ('batch_b', 'Batch B', 'Batch check', ${a})`;
const call = callAs(h);

/** A unit vector pointing a way of its own for each text. */
function vectorFor(text: string): number[] {
  const v = Array.from({ length: 384 }, (_, i) => Math.sin((i + 1) * (text.length + 1)));
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

const PARTS = 40;
/** A stored file of PARTS parts, each of 5 sentences, read on the computer and recorded, giving its storage object. */
async function recordFile(name: string, bucket = "batch_a") {
  const [{ id }] = await sql`insert into storage.objects(bucket_id, name, owner_id, metadata)
    values (${bucket}, ${`files/${name}.pdf`}, ${h}, ${sql.json({ eTag: `"etag-${name}"`, size: 40000, mimetype: "application/pdf" })}) returning id`;
  const claim = await call("fabrik_claim_text", { p_limit: 1, p_file: id });
  const version = claim?.claimed?.[0]?.version_id;
  const chunks = Array.from({ length: PARTS }, (_, k) => ({ ordinal: k, place: `Page ${k}`, section: 0,
    body: `Part ${k} of ${name} opens here. The buyer reads the guide. The seller signs the form. The courier books the delivery. Each part ends here.` }));
  const sections = [{ ordinal: 0, place: "Page 0", body: "Section 0." }];
  // The record runs in one transaction, with the database counting each function it calls: run.sh switches
  // track_functions on for this database.
  const counts = await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: h, role: "authenticated" })}, true)`;
    await tx`set local role authenticated`;
    await tx`select fabrik.fabrik_record_text(p_version_id => ${version}::uuid, p_outcome => 'extracted', p_chunks => ${sql.json(chunks)}::jsonb,
      p_sections => ${sql.json(sections)}::jsonb, p_chunker => 4::smallint)`;
    await tx`reset role`;
    return await tx`select funcname, calls::int from pg_stat_xact_user_functions where schemaname = 'file_search' order by calls desc`;
  });
  return { id, version, counts };
}

try {
// 1. Recording a file's text calls no file search function once for each of its sentences.
const one = await recordFile("first");
const [{ parts, sentences }] = await sql`select (select count(*)::int from file_search.chunk where object_id = ${one.id}) as parts,
  (select count(*)::int from file_search.chunk_sentence where object_id = ${one.id}) as sentences`;
const most = one.counts[0] ?? { funcname: "none", calls: 0 };
check(`fabrik_record_text keeps ${PARTS} parts and their sentences, and calls no file search function more often than there are parts`,
  parts === PARTS && sentences >= PARTS * 4 && most.calls <= PARTS, { parts, sentences, counts: one.counts });

// 2. A new sentence of a part that is withheld is held from the start, as the trigger it replaces held it.
await sql`update file_search.chunk set withheld = true where object_id = ${one.id} and ordinal = 0`;
await sql`delete from file_search.chunk_sentence where chunk_id = (select chunk_id from file_search.chunk where object_id = ${one.id} and ordinal = 0)`;
await sql`select file_search.split_sentences(${one.version})`;
const heldRows = await sql`select c.ordinal, bool_and(s.held) as all_held, bool_or(s.held) as any_held
  from file_search.chunk_sentence s join file_search.chunk c using (chunk_id) where c.object_id = ${one.id} and c.ordinal in (0, 1) group by c.ordinal order by c.ordinal`;
check("a withheld part's sentences are held as they are inserted, and another part's are not",
  heldRows.length === 2 && heldRows[0].all_held === true && heldRows[1].any_held === false, heldRows);
// Any other writer's sentences take their part's held once the statement ends, whatever the insert gave: held for the
// withheld part, and not held for a part that is not, as the row trigger it replaces set it.
await sql`insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body, held)
  select c.chunk_id, c.object_id, 100 + g, 'Another writer''s sentence.', c.ordinal = 1
  from file_search.chunk c cross join generate_series(0, 1) g where c.object_id = ${one.id} and c.ordinal in (0, 1)`;
const other = await sql`select c.ordinal, bool_and(s.held) as all_held, bool_or(s.held) as any_held
  from file_search.chunk_sentence s join file_search.chunk c using (chunk_id) where c.object_id = ${one.id} and c.ordinal in (0, 1)
  and s.ordinal >= 100 group by c.ordinal order by c.ordinal`;
check("another writer's sentences take their part's held, whatever the insert gave",
  other.length === 2 && other[0].all_held === true && other[1].any_held === false, { other });
await sql`delete from file_search.chunk_sentence where object_id = ${one.id} and ordinal >= 100`;
await sql`update file_search.chunk set withheld = false where object_id = ${one.id} and ordinal = 0`;

// 3. The fabrik command's embed run keeps each claim's vectors in one call, and the tally hears of each claim once for
// each kind.
const [{ before }] = await sql`select count(*)::int as before from file_search.work_change where object_id = ${one.id}`;
const calls: Record<string, number> = {};
let claims = 0;
const counted = async (fn: string, args: Record<string, unknown>) => {
  calls[fn] = (calls[fn] ?? 0) + 1;
  const answer = await call(fn, args);
  if (fn === "fabrik_claim_embedding" && answer?.claimed?.length) claims++;
  return answer;
};
const run = await embedWaiting({ call: counted, model: { embed: async (text: string) => vectorFor(text) }, file: one.id });
const [{ after, left, rows }] = await sql`select (select count(*)::int from file_search.work_change where object_id = ${one.id}) as after,
  (select count(*)::int from file_search.chunk where object_id = ${one.id} and state <> 'embedded')
   + (select count(*)::int from file_search.chunk_sentence where object_id = ${one.id} and state <> 'embedded' and not held) as left,
  (select count(*)::int from file_search.chunk where object_id = ${one.id}) + (select count(*)::int from file_search.chunk_sentence where object_id = ${one.id}) as rows`;
const recordCalls = (calls.fabrik_record_embeddings ?? 0) + (calls.fabrik_record_embedding ?? 0);
const made = Object.values(run.embedded as Record<string, number>).reduce((x, y) => x + y, 0);
check(`the embed run makes every vector of ${rows} rows and keeps them in one call for each claim`,
  left === 0 && made === rows && claims > 0 && recordCalls === claims && !calls.fabrik_record_embedding, { left, made, claims, calls });
check("the running tally is told of each claim's vectors once for each kind, never once for each vector",
  after - before <= 2 * claims, { before, after, claims });
const [stored] = await sql`select count(*)::int as n from file_search.chunk_sentence where object_id = ${one.id}
  and abs(extensions.vector_norm(embedding) - 1) <= 0.001 and embedded_at is not null and error is null`;
check("each sentence's vector is stored with its time and no error", stored.n === sentences, { stored, sentences });

// 4. A batch's outcomes, row by row.
const two = await recordFile("second");
const claimed = await call("fabrik_claim_embedding", { p_limit: 5, p_file: two.id });
const picked: { kind: string; id: string }[] = (claimed?.claimed ?? []).map((r: { kind: string; id: string }) => ({ kind: r.kind, id: r.id }));
const ids = picked.map((r) => r.id);
/** One claimed row's table and key, as file search keeps it. */
const where = (r: { kind: string }) => r.kind === "chunk" ? { table: "file_search.chunk", key: "chunk_id" } : { table: "file_search.chunk_sentence", key: "sentence_id" };
const setRow = (r: { kind: string; id: string }, set: string) => sql.unsafe(`update ${where(r).table} set ${set} where ${where(r).key} = $1`, [r.id]);
await setRow(picked[2], "claimed_by = gen_random_uuid()");
await setRow(picked[3], "claimed_at = clock_timestamp() - interval '11 minutes'");
await setRow(picked[4], "state = 'embedded'");
const [{ refusalsBefore }] = await sql`select count(*)::int as "refusalsBefore" from fabrik.refusal_event where actor_id = ${a}`;
const unit = `[${vectorFor("kept").join(",")}]`;
const long = `[${vectorFor("long").map((x) => x * 2).join(",")}]`;
const got = await call("fabrik_record_embeddings", { p_rows: [
  { ...picked[0], embedding: unit },
  { ...picked[1], embedding: long },
  { ...picked[2], embedding: unit },
  { ...picked[3], embedding: unit },
  { ...picked[4], embedding: unit },
] });
const outcome = Object.fromEntries((got?.recorded ?? []).map((r: { id: string; outcome: string }) => [r.id, r.outcome]));
const now: Record<string, { state: string; error: string | null; has: boolean }> = {};
for (const r of picked) [now[r.id]] = await sql.unsafe(`select state, error, embedding is not null as has from ${where(r).table} where ${where(r).key} = $1`, [r.id]);
check("a batch keeps a unit vector, fails one that is not of unit length with its reason, refuses another person's claim and a stale one, and passes over a row that no longer waits",
  ids.length === 5 && outcome[ids[0]] === "kept" && now[ids[0]].state === "embedded" && now[ids[0]].has
    && outcome[ids[1]] === "failed" && now[ids[1]].state === "waiting" && /not of unit length/.test(now[ids[1]].error ?? "") && !now[ids[1]].has
    && outcome[ids[2]] === "refused" && now[ids[2]].state === "waiting" && !now[ids[2]].has
    && outcome[ids[3]] === "refused" && now[ids[3]].state === "waiting" && !now[ids[3]].has
    && outcome[ids[4]] === "passed over" && now[ids[4]].state === "embedded" && !now[ids[4]].has, { picked, got, now });
const refusals = await sql`select function_name, problem, (select code from fabrik.scope where scope_id = e.scope_id) as scope
  from fabrik.refusal_event e where actor_id = ${a} order by problem`;
check("each refused row is logged as a refusal, with the problem and scope fabrik_record_embedding logs, and nothing else is",
  refusals.length - refusalsBefore === 2 && refusals.every((r) => r.function_name === "fabrik_record_embeddings" && r.scope === "batch_a"
    && /^Refused: this (chunk|sentence) is not claimed by you, or its claim is over 10 minutes old\. Claim it again$/.test(r.problem)),
  { refusalsBefore, refusals });

const refusal = async (rows: unknown) => { try { await call("fabrik_record_embeddings", { p_rows: rows }); return "taken"; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const shapes = {
  short: await refusal([{ ...picked[1], embedding: "[1,0]" }]),
  twice: await refusal([{ ...picked[1], error: "x" }, { ...picked[1], error: "y" }]),
  kind: await refusal([{ kind: "entity", id: ids[1], error: "x" }]),
  both: await refusal([{ ...picked[1], error: "x", embedding: unit }]),
  good_and_bad: await refusal([{ ...picked[2], error: "x" }, { ...picked[1], embedding: "[1,0]" }]),
  neither: await refusal([{ ...picked[1] }]),
  number: await refusal([{ ...picked[1], embedding: 5 }]),
  unread: await refusal([{ ...picked[1], embedding: `[1.2.3${",0".repeat(383)}]` }]),
  none: await refusal([]),
  many: await refusal(Array.from({ length: 51 }, () => ({ kind: "chunk", id: crypto.randomUUID(), error: "x" }))),
};
check("rows not as described are refused whole, with 22023", Object.values(shapes).every((c) => c === "22023"), shapes);
const [{ untouched }] = await sql.unsafe(`select (state = 'waiting' and embedding is null and error is null) as untouched from ${where(picked[2]).table} where ${where(picked[2]).key} = $1`, [ids[2]]);
check("a refused batch changes nothing", untouched === true, { untouched });

// 5. A claimed row in a scope where the person may no longer add or change files is refused, logged with that scope,
// and left as it was, as fabrik_record_embedding refuses it.
const three = await recordFile("third", "batch_b");
const claimedB = await call("fabrik_claim_embedding", { p_limit: 2, p_file: three.id });
const pickedB: { kind: string; id: string }[] = (claimedB?.claimed ?? []).map((r: { kind: string; id: string }) => ({ kind: r.kind, id: r.id }));
await sql`update fabrik.scope set enabled = false where code = 'batch_b'`;
const [{ scopeBefore }] = await sql`select count(*)::int as "scopeBefore" from fabrik.refusal_event where actor_id = ${a}`;
const gotB = await call("fabrik_record_embeddings", { p_rows: pickedB.map((r) => ({ ...r, embedding: unit })) });
await sql`update fabrik.scope set enabled = true where code = 'batch_b'`;
const keptB = await sql`select count(*)::int as n from file_search.chunk where object_id = ${three.id} and embedding is not null`;
const scopeLog = await sql`select problem from fabrik.refusal_event where actor_id = ${a} order by at desc limit 2`;
const [{ scopeAfter }] = await sql`select count(*)::int as "scopeAfter" from fabrik.refusal_event where actor_id = ${a}`;
check("a batch refuses rows in a scope where the person may no longer add or change files, logs each, and keeps no vector",
  pickedB.length === 2 && (gotB?.recorded ?? []).length === 2
    && (gotB?.recorded ?? []).every((r: { outcome: string; problem?: string }) => r.outcome === "refused" && /no longer make vectors for the scope/.test(r.problem ?? ""))
    && keptB[0].n === 0 && scopeAfter - scopeBefore === 2 && scopeLog.every((r) => /no longer make vectors for the scope/.test(r.problem)),
  { pickedB, gotB, keptB, scopeBefore, scopeAfter, scopeLog });

// 6. A project without fabrik_record_embeddings, as one before fabrik's upgrade 0055-record-embeddings, still gets every
// vector from the fabrik command's embed run, one call each, and is asked for the batch function once.
const four = await recordFile("fourth");
await sql`alter function fabrik.fabrik_record_embeddings(jsonb) rename to fabrik_record_embeddings_away`;
const oldCalls: Record<string, number> = {};
const oldRun = await embedWaiting({ call: async (fn: string, args: Record<string, unknown>) => { oldCalls[fn] = (oldCalls[fn] ?? 0) + 1; return await call(fn, args); },
  model: { embed: async (text: string) => vectorFor(text) }, file: four.id }).catch((e) => ({ error: String(e) }));
await sql`alter function fabrik.fabrik_record_embeddings_away(jsonb) rename to fabrik_record_embeddings`;
const [{ oldLeft, oldRows }] = await sql`select (select count(*)::int from file_search.chunk where object_id = ${four.id} and state <> 'embedded')
   + (select count(*)::int from file_search.chunk_sentence where object_id = ${four.id} and state <> 'embedded' and not held) as "oldLeft",
  (select count(*)::int from file_search.chunk where object_id = ${four.id}) + (select count(*)::int from file_search.chunk_sentence where object_id = ${four.id}) as "oldRows"`;
check("without fabrik_record_embeddings the embed run keeps every vector one call at a time, after asking for the batch once",
  oldLeft === 0 && oldCalls.fabrik_record_embeddings === 1 && oldCalls.fabrik_record_embedding === oldRows, { oldLeft, oldRows, oldCalls, oldRun });

// 7. Only the person's own sign-in records a batch: file search's own function is no one's to call.
const direct = await sql.begin(async (tx) => {
  await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: h, role: "authenticated" })}, true)`;
  await tx`set local role authenticated`;
  await tx`select * from file_search.record_batch_for_device(${a}::uuid, array['batch_a'], '[]'::jsonb)`;
  return "ran";
}).catch((e) => (e as { code?: string }).code);
check("a signed-in person cannot call file search's batch function itself", direct === "42501", { direct });
} catch (e) {
  check("the check ran to its end", false, String(e));
}

await sql.end();
if (failed) { console.log(`FAIL - ${failed} write-batches checks failed`); Deno.exit(1); }
console.log("PASS: write-batches");
