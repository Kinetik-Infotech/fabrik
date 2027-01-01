import postgres from "npm:postgres@3.4.9";

const DB = Deno.env.get("STAND_IN_DB")!, ADMIN_DB = Deno.env.get("STAND_IN_ADMIN_DB")!;
let failed = 0;
function check(what: string, ok: boolean, seen?: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen)?.slice(0, 3000)}`}`);
  if (!ok) failed++;
}
const open = (url = DB, max = 1) => postgres(url, { max, prepare: false, onnotice() {} });
const sql = open(DB, 4), root = open(ADMIN_DB);
// deno-lint-ignore no-explicit-any
type Json = any;

await root.unsafe(`create extension if not exists pg_stat_statements with schema extensions; create schema health_check authorization postgres;`);
await sql.unsafe(`create table health_check.fixture(k text primary key, v jsonb not null);
do $s$
declare h uuid:=gen_random_uuid(); ag uuid:=gen_random_uuid(); admin_id uuid; agent_id uuid; s1 uuid; gid uuid; req jsonb; v jsonb;
begin
 insert into auth.users(id) values(h),(ag);
 admin_id:=fabrik_private.provision_first_administrator(h,'Health check administrator');
 insert into fabrik.scope(code,display_name,description,created_by) values('health_check','Health check','Refused saves',admin_id) returning scope_id into s1;
 agent_id:=fabrik_private.provision_actor(admin_id,ag,'Health check agent','agent',admin_id,'restricted',false);
 gid:=(fabrik_private.provision_grant(admin_id,gen_random_uuid(),agent_id,s1,array['decision'],null::uuid,
  array['read','create','edit','decide'],null::timestamptz,'Health check grant')->>'authorisation_id')::uuid;
 req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',gen_random_uuid(),'scope_id',s1,'kind','decision',
  'expected_previous_version_id',null,'title','Pick a carrier','reason','Health check','links','[]'::jsonb,
  'payload',jsonb_build_object('question','Which carrier?','alternatives',jsonb_build_array('A','B'),'decision','A','rationale','Cheaper','decided_on','2026-10-12'));
 perform set_config('request.jwt.claims',jsonb_build_object('sub',ag,'role','authenticated')::text,true);
 execute 'set local role authenticated';
 v:=fabrik.fabrik_save_version(req,gid);
 execute 'reset role';
 insert into health_check.fixture values('admin',to_jsonb(h)),('agent',to_jsonb(ag)),('grant',to_jsonb(gid)),('request',req);
end $s$;`);
const fixture = Object.fromEntries((await sql`select k, v from health_check.fixture`).map((r) => [r.k, r.v]));

// deno-lint-ignore no-explicit-any
const as = (db: any, user: string, work: (tx: any) => Promise<unknown>) => db.begin(async (tx: any) => {
  await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: "authenticated" })}, true)`;
  await tx`set local role authenticated`;
  return await work(tx);
});
const staleSave = async (db: Json) => {
  const request = { ...fixture.request, request_id: crypto.randomUUID(), expected_previous_version_id: crypto.randomUUID() };
  try {
    await as(db, fixture.agent, (tx) => tx.unsafe(`with pgrst_source as (select * from "fabrik"."fabrik_save_version"($1::text::jsonb, $2::uuid)) select * from pgrst_source`,
      [JSON.stringify(request), fixture.grant]));
    return "kept";
  } catch (err) { return (err as { code?: string }).code; }
};
const refuse = async (times: number) => {
  const one = open();
  const codes = new Set<string | undefined>();
  for (let i = 0; i < times; i++) codes.add(await staleSave(one));
  await one.end();
  return [...codes];
};
const record = async (at?: string): Promise<Json> => (at ? await sql`select fabrik_private.health_record(${at}::timestamptz) as r` : await sql`select fabrik_private.health_record() as r`)[0].r;
const health = async (user = fixture.admin): Promise<Json> => ((await as(sql, user, (tx) => tx`select fabrik.fabrik_project_health() as r`)) as Json)[0].r;
const back = (minutes: number) => sql.unsafe(`update fabrik_private.health_sample set at = at - interval '${minutes} minutes'`);
const kinds = (r: Json) => r.problems.map((p: Json) => p.kind);
const clear = () => sql`delete from fabrik_private.health_sample`;

const none = await health();
check("before the first recording, the health says none has been made", !none.ok && kinds(none).join() === "not_recorded" && /No recording has been made/.test(none.problems[0].what), none);
const refusedRead = await health(fixture.agent).catch((err) => err.code);
check("only an administrator reads the health", refusedRead === "42501", refusedRead);

await record();
await back(5);
const quiet = await refuse(20);
await record();
await back(5);
await refuse(20);
const normal = await record(), calm = await health();
check("20 refused saves in each 5 minutes, two recordings running, are no problem", quiet.join() === "PT409" && normal.numbers.refused_per_second > 0 && normal.numbers.refused_per_second < 0.5 && calm.ok, { quiet, normal, calm });

await back(5);
await refuse(300);
const firstLoop = await record();
check("one recording of a save refused once a second is not yet a problem", firstLoop.numbers.refused_per_second >= 0.9 && !firstLoop.problems.length, firstLoop);
await back(5);
await refuse(300);
const loop = await record(), loud = await health();
console.log(`   a save refused 300 times in each 5 minutes: ${JSON.stringify(loop.problems)}`);
check("a save refused once a second for two recordings is refused_over_and_over, and the health gives it with when it began",
  kinds(loop).join() === "refused_over_and_over" && !loud.ok && kinds(loud).join() === "refused_over_and_over" && loud.problems[0].now === true && loud.problems[0].recordings === 1, { loop, loud });
await back(5);
await record();
const after = await health();
check("once the loop stops, the next recording finds nothing, and the health still gives the loop for the hour, as past", after.problems.length === 1 && after.problems[0].now === false, after);
await back(66);
await record();
await back(5);
await record();
const gap = await health();
check("a gap of over 15 minutes between recordings is not_recorded", kinds(gap).join() === "not_recorded" && gap.problems[0].now === false && /No recording was made for 6[0-9] minutes/.test(gap.problems[0].what), gap);
await back(20);
const stale = await health();
check("a newest recording 20 minutes old is not_recorded now", kinds(stale)[0] === "not_recorded" && stale.problems[0].now === true && /was 20 minutes ago/.test(stale.problems[0].what), stale);

await clear();
await record();
await back(5);
await root`insert into cron.job(jobid, jobname, schedule, command) values (901, 'made-up-job', '* * * * *', 'select 1'), (902, 'mended-job', '* * * * *', 'select 1') on conflict do nothing`;
await root`insert into cron.job_run_details(jobid, status, return_message, start_time, end_time) values
  (901, 'succeeded', '1 row', now() - interval '4 minutes', now() - interval '4 minutes'),
  (901, 'failed', ${"ERROR:  relation \"made_up\" does not exist\nLINE 1: a second line"}, now() - interval '3 minutes', now() - interval '3 minutes'),
  (901, 'running', null, now(), null),
  (902, 'failed', 'ERROR:  deadlock detected', now() - interval '3 minutes', now() - interval '3 minutes'),
  (902, 'succeeded', '1 row', now() - interval '2 minutes', now() - interval '2 minutes')`;
const jobs = await record();
check("a scheduled job whose newest finished run failed is job_failing by its name alone, with none of its error, and one that has since succeeded is not",
  jobs.problems.length === 1 && jobs.problems[0].kind === "job_failing" && jobs.problems[0].what === "The scheduled job made-up-job failed" && !/made_up|second line/.test(JSON.stringify(jobs)), jobs);
const again = await record();
check("a failure from before the last recording is not given again", !again.problems.length, again);
await root`delete from cron.job_run_details`;

await clear();
const [{ cap }] = await sql`select current_setting('max_connections')::int as cap`;
const roomy = await record(), full = (await sql`select fabrik_private.health_record(null, 1) as r`)[0].r, spare = (await sql`select fabrik_private.health_record(null, 100000) as r`)[0].r;
console.log(`   connections: ${JSON.stringify(full.problems)}`);
check("a recording counts the connections against max_connections", roomy.numbers.max_connections === cap && roomy.numbers.connections >= 2, roomy);
check("connections at 80% or more of the limit are connections_full, and below it are no problem",
  kinds(full).join() === "connections_full" && full.problems[0].what === `${full.numbers.connections} of the 1 connections are in use` && !spare.problems.length, { full, spare });

await root`revoke pg_monitor from postgres`;
const blind = await record();
await root`grant pg_monitor to postgres`;
const seeing = await record();
check("a recording that may not see other roles' queries says so as queries_hidden, and one that may does not",
  kinds(blind).join() === "queries_hidden" && !kinds(seeing).includes("queries_hidden"), { blind, seeing });

await clear();
const holder = open(), waiter = open();
let release = () => {};
const held = new Promise<void>((done) => { release = done; });
let holding = () => {};
const began = new Promise<void>((done) => { holding = done; });
// deno-lint-ignore no-explicit-any
const hold = holder.begin(async (tx: any) => {
  await tx`select 1 from fabrik.record where record_id = ${fixture.request.record_id} for update`;
  holding();
  await held;
});
await began;
const waited = staleSave(waiter);
for (let i = 0; i < 400 && !(await sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`).length; i++) await new Promise((r) => setTimeout(r, 25));
const early = await record();
check("a save that has only just begun to wait is no problem, and the recording names it", !early.problems.length && early.numbers.waiting === 1 && early.numbers.running.includes("fabrik_save_version"), early);
await clear();
const late = await record(new Date(Date.now() + 6 * 60_000).toISOString());
console.log(`   six minutes on: ${JSON.stringify(late.problems.map((p: Json) => p.what))}`);
check("six minutes on, the save is waiting_on_a_lock and long_running by name, and the transaction that holds the record is left_open",
  kinds(late).join() === "waiting_on_a_lock,long_running,left_open" && late.problems[0].what.startsWith("fabrik_save_version is waiting"), late);
release();
await hold;
await waited;
await holder.end();
await waiter.end();

const secrets = ["select $a1$made-up$a1$", "select * from people where note = $é$made-up$é$", "select * from people where pin = 4921", "select $$made-up$$", "select $q$made-up$q$", "select E'it\\'s made-up'", "select 1 -- made-up", "select /* made-up */ x", "update people set name = 'made-up"];
const kept = (await sql`select fabrik_private.health_query_name(q, n) as n from unnest(${secrets}::text[]) q, unnest(array[true, false]) n`).map((r) => r.n);
check("a query whose text may hold a value is named by its first word alone", kept.every((n) => n === "select" || n === "update"), kept);
const worded = (await sql`select fabrik_private.health_query_name('select * from  people where email = $1', n) as n from unnest(array[true, false]) with ordinality u(n, i) order by i`).map((r) => r.n);
check("a query's wording is kept only from pg_stat_statements, once its values are placeholders", worded.join("|") === "select * from people where email = $1|select", worded);
const names = (await sql`select fabrik_private.health_query_name(q) as n from unnest(array[
  'with pgrst_source as (select * from "fabrik"."fabrik_get_record"($1)) select 1', 'select fabrik_private.jobs_dispatch()',
  'insert into fabrik.record(title) values (''fabrik.made_up(1)'')',
  'select * from people where email = ''someone@example.com''', 'alter role someone password ''made-up''', 'ROLLBACK', '']) with ordinality u(q, i) order by i`).map((r) => r.n);
check("a query is named by a fabrik function that exists, and any other by its first word", JSON.stringify(names) === JSON.stringify(
  ["fabrik_get_record", "jobs_dispatch", "insert", "select", "alter", "rollback", null]), names);

await clear();
await sql`delete from fabrik_private.health_hourly`;
await record();
const busy = open();
for (let i = 0; i < 3; i++) await busy`select pg_sleep(0.4), 'busy' as made_up_name`;
await busy.end();
await record();
check("the slowest queries are read once an hour, not at each recording", (await health()).slowest_last_hour === null, null);
await sql`update fabrik_private.health_hourly set at = at - interval '1 hour'`;
await record();
const hour = await health();
console.log(`   the hour's slowest: ${JSON.stringify(hour.slowest_last_hour)}`);
check("an hour later, the health gives at most 5 of the hour's slowest queries with their seconds and calls, and the database's size",
  hour.slowest_last_hour.length <= 5 && hour.slowest_last_hour.some((q: Json) => /pg_sleep/.test(q.query) && Number(q.calls) === 3 && Number(q.seconds) >= 1.1) && Number(hour.database_bytes) > 1e6, hour);
await root`drop extension pg_stat_statements`;
await sql`update fabrik_private.health_hourly set at = at - interval '1 hour'`;
await record();
const without = await health();
check("without pg_stat_statements the recording still runs, and gives no slowest queries", without.ok && without.slowest_last_hour === null, without);

await clear();
await root`insert into cron.job_run_details(jobid, status, return_message, start_time, end_time)
  select 902, 'succeeded', '1 row', now() - interval '1 day' - g * interval '1 second', now() - interval '1 day' - g * interval '1 second' from generate_series(200000, 1, -1) g`;
await sql`insert into fabrik_private.health_sample(at, counters, numbers) select now() - interval '5 minutes' - g * interval '5 minutes', '{"refused":0,"commits":0,"deadlocks":0,"active_ms":0}', '{}' from generate_series(0, 2300) g`;
await root`vacuum analyze cron.job_run_details`;
await root`vacuum analyze fabrik_private.health_sample`;
const pages = async () => {
  const [p] = await one`select pg_stat_force_next_flush(), sum(heap_blks_read + heap_blks_hit + idx_blks_read + idx_blks_hit)::int as read, max(pg_relation_size(relid) / 8192)::int as size
    from pg_statio_all_tables where relid in ('cron.job_run_details'::regclass, 'fabrik_private.health_sample'::regclass)`;
  return p;
};
const one = open();
await pages();
const before = await pages();
await one`select fabrik_private.health_record()`;
await pages();
const recorded = await pages();
await as(one, fixture.admin, (tx) => tx`select fabrik.fabrik_project_health()`);
await pages();
const readOnce = await pages();
const spent = { record: recorded.read - before.read, health: readOnce.read - recorded.read, pages: before.size };
console.log(`   200,000 job runs on ${spent.pages} pages and 2,301 recordings: one recording reads ${spent.record} pages, one read of the health ${spent.health}`);
check("over 200,000 job runs and a week's recordings, one recording reads at most 500 pages and one read of the health at most 100", spent.pages > 1000 && spent.record <= 500 && spent.health <= 100, spent);
const [{ left, oldest }] = await sql`select count(*)::int as left, min(at) > now() - interval '7 days 2 hours' as oldest from fabrik_private.health_sample`;
check("a recording deletes at most 100 recordings over 7 days old", left === 2202, { left, oldest });
await one.end();

await sql.end();
await root.end();
if (failed) { console.log(`FAIL ${failed} project health checks`); Deno.exit(1); }
console.log("PASS: project health");
