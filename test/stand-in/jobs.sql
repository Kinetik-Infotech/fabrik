-- The job queue of upgrade 0031-job-queue, against the real functions, as the people signed in: who may claim a job,
-- two claims at once, a claim that ran out, who may finish one, the fallback to the hosted lane, the dedupe key, five
-- attempts, the audit log, and the jobs a file gets once file search takes its text. run.sh runs it as supabase_admin,
-- on its own copy of a new build, outside one transaction, since the race's two connections see only what is
-- committed. It ends in a PASS notice, and a failure is an error.
\set ON_ERROR_STOP on
create schema jobs_check authorization postgres;
create extension dblink schema jobs_check;
grant usage on schema jobs_check to postgres;
grant execute on all functions in schema jobs_check to postgres;
set role postgres;
create table jobs_check.who (k text primary key, auth uuid, actor uuid);

-- An administrator; Pat, who may read and add files in jobs_a; Quinn, the same; and Rory, who may only read there.
-- Nobody but the administrator has a grant in jobs_b.
do $f$
declare h uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); q uuid:=gen_random_uuid(); r uuid:=gen_random_uuid();
 admin_id uuid; a_id uuid;
begin
 insert into auth.users(id) values (h), (p), (q), (r);
 admin_id:=fabrik_private.provision_first_administrator(h, 'Jobs check administrator');
 insert into fabrik.scope(code, display_name, description, created_by) values ('jobs_a', 'Jobs A', 'Jobs check', admin_id) returning scope_id into a_id;
 insert into fabrik.scope(code, display_name, description, created_by) values ('jobs_b', 'Jobs B', 'Jobs check', admin_id);
 insert into jobs_check.who values ('admin', h, admin_id),
  ('pat', p, fabrik_private.provision_actor(admin_id, p, 'Pat Jobs', 'human', null, 'restricted', false)),
  ('quinn', q, fabrik_private.provision_actor(admin_id, q, 'Quinn Jobs', 'human', null, 'restricted', false)),
  ('rory', r, fabrik_private.provision_actor(admin_id, r, 'Rory Jobs', 'human', null, 'restricted', false));
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), (select actor from jobs_check.who where k=w), a_id,
  array['evidence'], null::uuid, array['read','create','edit'], null::timestamptz, 'Jobs check', false) from unnest(array['pat','quinn']) w;
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), (select actor from jobs_check.who where k='rory'), a_id,
  array['evidence'], null::uuid, array['read'], null::timestamptz, 'Jobs check', false);
end $f$;

-- Runs one fabrik function as one person, as the fabrik plugin's rpc does, and gives its answer.
create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from jobs_check.who where k=p_who), 'role', 'authenticated')::text, true);
 execute 'set local role authenticated';
 execute p_sql into got;
 execute 'reset role';
 perform set_config('request.jwt.claims', '', true);
 return got;
end $$;
create function pg_temp.fail(p_what text, p_got anyelement) returns void language plpgsql as $$
begin raise exception 'FAIL: %: %', p_what, p_got; end $$;
-- Takes every job out of the way, so each check starts with only its own.
create function pg_temp.clear() returns void language sql as $$ delete from fabrik_private.job $$;

-- A person without create or edit in a scope claims none of its jobs, and a non-administrator no admin_only job.
do $t$
declare got jsonb; b uuid; adm uuid;
begin
 perform pg_temp.clear();
 b:=fabrik_private.enqueue_job('device', 'embed', 'jobs_b', '{"file":"b"}');
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device')$q$);
 if got->'job'<>'null'::jsonb then perform pg_temp.fail('Pat claimed a job in jobs_b, where Pat has no grant', got); end if;
 perform fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"file":"a"}');
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_claim_job('device')$q$);
 if got->'job'<>'null'::jsonb then perform pg_temp.fail('Rory, who may only read jobs_a, claimed its job', got); end if;
 if got->'waiting'<>'[]'::jsonb or got->'waiting_for_others'<>'[{"lane": "device", "kind": "embed", "jobs": 1}]'::jsonb then
  perform pg_temp.fail('Rory''s claim counts the jobs that wait wrongly', got); end if;
 raise notice 'ok - a person with no grant in a scope, and one who may only read it, claim none of its jobs: %', got;
 perform pg_temp.clear();
 adm:=fabrik_private.enqueue_job('device', 'tidy', 'jobs_a', '{}', 0, null, true);
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device')$q$);
 if got->'job'<>'null'::jsonb then perform pg_temp.fail('Pat, not an administrator, claimed an admin_only job', got); end if;
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_claim_job('device')$q$);
 if got->'job'->>'job_id' is distinct from adm::text then perform pg_temp.fail('the administrator did not claim the admin_only job', got); end if;
 raise notice 'ok - an admin_only job goes to the administrator alone, not to Pat';
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_claim_job('device')$q$);
 if got->'job'<>'null'::jsonb then perform pg_temp.fail('the administrator claimed a job in jobs_b... or one held', got); end if;
 got:=null;
 begin perform pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('hosted')$q$);
 exception when invalid_parameter_value then got:=to_jsonb(sqlerrm); end;
 if got is null then perform pg_temp.fail('a person claimed from the hosted lane', 'no refusal'::text); end if;
 raise notice 'ok - a person may not claim a hosted job: %', got;
end $t$;

-- The highest priority first, then the oldest.
do $t$
declare got jsonb; late uuid; urgent uuid;
begin
 perform pg_temp.clear();
 perform fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"n":1}', 5);
 urgent:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"n":2}', 1);
 late:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"n":3}', 1);
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device', array['embed'])$q$);
 if got->'job'->>'job_id' is distinct from urgent::text then perform pg_temp.fail('the claim did not take the oldest job of the highest priority', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device', array['other'])$q$);
 if got->'job'<>'null'::jsonb then perform pg_temp.fail('a claim of another kind took an embed job', got); end if;
 raise notice 'ok - a claim takes the highest priority first, then the oldest, and only the kinds it names';
end $t$;

-- Two claims at once never take the same job. A claims the one job in an open transaction; B's claim, beside it, skips
-- it and takes nothing; once A commits, B still takes nothing, as A's claim holds. The job is committed first, and the
-- race runs as supabase_admin, since dblink connects for a superuser alone without a password.
do $$ begin perform pg_temp.clear(); perform fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"race":true}'); end $$;
reset role;
do $t$
declare conn text; a_got jsonb; b_got jsonb; one uuid; claims int;
begin
 one:=(select job_id from fabrik_private.job where payload->>'race'='true');
 conn:=format('dbname=%s host=%s port=%s user=postgres', current_database(),
  split_part(current_setting('unix_socket_directories'), ',', 1), current_setting('port'));
 perform jobs_check.dblink_connect('a', conn);
 perform jobs_check.dblink_connect('b', conn);
 perform jobs_check.dblink_exec(c, 'begin') from unnest(array['a','b']) c;
 perform jobs_check.dblink_exec(c, format('set local request.jwt.claims = %L',
  jsonb_build_object('sub', (select auth from jobs_check.who where k=w), 'role', 'authenticated')::text))
 from (values ('a','pat'), ('b','quinn')) v(c, w);
 perform jobs_check.dblink_exec(c, 'set local role authenticated') from unnest(array['a','b']) c;
 select g into a_got from jobs_check.dblink('a', 'select fabrik.fabrik_claim_job(''device'')') as t(g jsonb);
 select g into b_got from jobs_check.dblink('b', 'select fabrik.fabrik_claim_job(''device'')') as t(g jsonb);
 perform jobs_check.dblink_exec('a', 'commit');
 perform jobs_check.dblink_exec('b', 'commit');
 if a_got->'job'->>'job_id' is distinct from one::text or b_got->'job'<>'null'::jsonb then
  perform pg_temp.fail('two claims at once', jsonb_build_object('a', a_got, 'b', b_got)); end if;
 perform jobs_check.dblink_exec('b', 'begin');
 perform jobs_check.dblink_exec('b', format('set local request.jwt.claims = %L',
  jsonb_build_object('sub', (select auth from jobs_check.who where k='quinn'), 'role', 'authenticated')::text));
 perform jobs_check.dblink_exec('b', 'set local role authenticated');
 select g into b_got from jobs_check.dblink('b', 'select fabrik.fabrik_claim_job(''device'')') as t(g jsonb);
 perform jobs_check.dblink_exec('b', 'commit');
 perform jobs_check.dblink_disconnect(c) from unnest(array['a','b']) c;
 select count(*) into claims from fabrik_private.job_claim where job_id=one;
 if b_got->'job'<>'null'::jsonb or claims<>1 then
  perform pg_temp.fail('a job claimed and committed was claimed again', jsonb_build_object('b', b_got, 'claims', claims)); end if;
 raise notice 'ok - of two claims at once, Pat''s takes the one job and Quinn''s, beside it, takes nothing, then or after Pat''s commit';
end $t$;
set role postgres;

-- A claim older than 10 minutes can be claimed again, and then only the new claimant can finish the job.
do $t$
declare got jsonb; one uuid; j fabrik_private.job;
begin
 one:=(select job_id from fabrik_private.job where payload->>'race'='true');
 update fabrik_private.job set claimed_at=clock_timestamp()-interval '11 minutes' where job_id=one;
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_claim_job('device')$q$);
 if got->'job'->>'job_id' is distinct from one::text or (got->'job'->>'attempt')::int<>2 then
  perform pg_temp.fail('a claim over 10 minutes old was not claimed again', got); end if;
 raise notice 'ok - a claim over 10 minutes old is claimed again, as attempt %', got->'job'->>'attempt';
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_finish_job(%L, '{"made":1}')$q$, one));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Pat finished the job Quinn holds', got); end if;
 if not exists (select 1 from fabrik.refusal_event where function_name='fabrik_finish_job' and actor_id=(select actor from jobs_check.who where k='pat')) then
  perform pg_temp.fail('Pat''s refused finish was not logged', got); end if;
 raise notice 'ok - only the claimant finishes a job: Pat is refused, and the refusal logged: %', got->>'problem';
 got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_finish_job(%L, '{"made":1}')$q$, one));
 select * into j from fabrik_private.job where job_id=one;
 if j.state<>'done' or j.result<>'{"made":1}'::jsonb or j.claimed_by<>(select actor from jobs_check.who where k='quinn') or j.finished_at is null then
  perform pg_temp.fail('Quinn''s finish did not keep the result and who ran it', to_jsonb(j)); end if;
 got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_finish_job(%L, '{"made":2}')$q$, one));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('a job finished twice', got); end if;
 raise notice 'ok - Quinn finishes it: the job keeps its result, who ran it and when, and a second finish is refused';
 -- Pat's claim, which ran out before Quinn's, has its end in the audit log too: no claim is left without one.
 if exists (select 1 from fabrik_private.job_claim where job_id=one and ended_at is null) then
  perform pg_temp.fail('a claim that ran out has no end', (select jsonb_agg(to_jsonb(c)) from fabrik_private.job_claim c where c.job_id=one)); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_audit(now()-interval '1 hour', now()+interval '1 hour', null, 100)$q$);
 if not exists (select 1 from jsonb_array_elements(got->'items') x where x->>'job_id'=one::text and x->>'event'='job_failed'
   and x->>'error' like 'The claim ran out%') then
  perform pg_temp.fail('Pat''s claim that ran out has no job_failed in the audit log', got); end if;
 raise notice 'ok - Pat''s claim, which ran out, ends in the audit log as job_failed: the claim ran out';
end $t$;

-- A claim that runs out on a job nobody claims again ends at the next schedule, as does the claim of a job the
-- schedule fails on its fifth attempt.
do $t$
declare one uuid; got jsonb;
begin
 perform pg_temp.clear();
 one:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"lapse":true}');
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device')$q$);
 update fabrik_private.job set claimed_at=clock_timestamp()-interval '11 minutes' where job_id=one;
 update fabrik_private.job_claim set claimed_at=clock_timestamp()-interval '11 minutes' where job_id=one;
 perform fabrik_private.jobs_dispatch();
 if exists (select 1 from fabrik_private.job_claim where job_id=one and ended_at is null) then
  perform pg_temp.fail('the schedule left a claim that ran out without an end', (select jsonb_agg(to_jsonb(c)) from fabrik_private.job_claim c where c.job_id=one)); end if;
 update fabrik_private.job set attempts=5, claimed_at=clock_timestamp()-interval '11 minutes', state='claimed' where job_id=one;
 insert into fabrik_private.job_claim(job_id, claimed_by, claimed_at) values (one, (select actor from jobs_check.who where k='pat'), clock_timestamp()-interval '11 minutes');
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where job_id=one)<>'failed' or exists (select 1 from fabrik_private.job_claim where job_id=one and ended_at is null) then
  perform pg_temp.fail('a job failed by the schedule kept a claim without an end', (select jsonb_agg(to_jsonb(c)) from fabrik_private.job_claim c where c.job_id=one)); end if;
 raise notice 'ok - the schedule ends each claim that ran out, also of a job it fails';
end $t$;

-- A device job past its fallback_after moves to the hosted lane, and the schedule calls a hosted function only for a
-- kind switched on.
do $t$
declare old uuid; young uuid; held uuid; n int;
begin
 perform pg_temp.clear();
 old:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{}', 5, null, false, interval '1 hour');
 young:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{}', 5, null, false, interval '1 hour');
 held:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{}', 5, null, false, interval '1 hour');
 update fabrik_private.job set created_at=clock_timestamp()-interval '2 hours' where job_id in (old, held);
 update fabrik_private.job set state='claimed', claimed_at=clock_timestamp(), attempts=1,
  claimed_by=(select actor from jobs_check.who where k='pat') where job_id=held;
 perform vault.create_secret('https://stand-in.example', 'file_search_project_url');
 perform vault.create_secret('jobs-check-secret', 'fabrik_jobs_secret');
 insert into fabrik_private.job_settings(kind, hosted_function) values ('tidy', 'tidy-worker');
 perform fabrik_private.enqueue_job('hosted', 'tidy', 'jobs_a', '{}');
 delete from net.calls;
 n:=fabrik_private.jobs_dispatch();
 if (select lane from fabrik_private.job where job_id=old)<>'hosted' or (select lane from fabrik_private.job where job_id=young)<>'device'
    or (select lane from fabrik_private.job where job_id=held)<>'device' then
  perform pg_temp.fail('the fallback moved the wrong jobs', (select jsonb_agg(jsonb_build_object('lane', lane, 'state', state)) from fabrik_private.job)); end if;
 if n<>0 or exists (select 1 from net.calls) then perform pg_temp.fail('the schedule called a hosted function for a kind switched off', n); end if;
 raise notice 'ok - a device job past its fallback_after moves to hosted; one inside it, and one a computer holds, stay; nothing is called while every kind is off';
 update fabrik_private.job_settings set hosted_on=true where kind='tidy';
 n:=fabrik_private.jobs_dispatch();
 if n<>1 or (select string_agg(url, ',') from net.calls)<>'https://stand-in.example/functions/v1/tidy-worker' then
  perform pg_temp.fail('the schedule did not call the switched-on kind''s function once', (select jsonb_agg(url) from net.calls)); end if;
 if (select hosted_on from fabrik_private.job_settings where kind='embed') or (select hosted_on from fabrik_private.job_settings where kind='connections') then
  perform pg_temp.fail('a kind of hosted job is on by default', 'embed or connections'::text); end if;
 raise notice 'ok - once tidy is switched on, the schedule calls tidy-worker once; embed and connections stay off';
 update fabrik_private.job_settings set hosted_on=false where kind='tidy';
end $t$;

-- A duplicate dedupe_key returns the open job; once that job is done, the key adds a new one.
do $t$
declare one uuid; two uuid; three uuid;
begin
 perform pg_temp.clear();
 one:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"n":1}', 5, 'embed:file-1');
 two:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"n":2}', 5, 'embed:file-1');
 if one<>two or (select count(*) from fabrik_private.job)<>1 then perform pg_temp.fail('a duplicate dedupe_key added a second job', two); end if;
 update fabrik_private.job set state='done', finished_at=clock_timestamp() where job_id=one;
 three:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"n":3}', 5, 'embed:file-1');
 if three=one then perform pg_temp.fail('a done job''s dedupe_key held back a new job', three); end if;
 raise notice 'ok - a duplicate dedupe_key returns the open job, and a done one''s key adds a new job';
end $t$;

-- A job tried 5 times fails, and is kept for an administrator; each claim and its end is in the audit log.
do $t$
declare one uuid; got jsonb; i int; audit jsonb; mine jsonb;
begin
 perform pg_temp.clear();
 one:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"tries":5}');
 for i in 1..5 loop
  update fabrik_private.job set claimed_at=clock_timestamp()-interval '11 minutes' where job_id=one and state='claimed';
  got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device')$q$);
  if got->'job'->>'job_id' is distinct from one::text then perform pg_temp.fail(format('try %s did not claim the job', i), got); end if;
  got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_finish_job(%L, null, 'The model would not load')$q$, one));
 end loop;
 if (select state from fabrik_private.job where job_id=one)<>'failed' or got->'job'->>'state'<>'failed' then
  perform pg_temp.fail('a job tried 5 times did not fail', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device')$q$);
 if got->'job'<>'null'::jsonb then perform pg_temp.fail('a failed job was claimed', got); end if;
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_waiting_jobs()$q$);
 if got->'failed'->0->>'job_id' is distinct from one::text or got->'failed'->0->>'error'<>'The model would not load' then
  perform pg_temp.fail('the failed job is not kept for the administrator', got); end if;
 if pg_temp.as_person('pat', $q$select fabrik.fabrik_waiting_jobs()$q$) ? 'failed' then
  perform pg_temp.fail('Pat, not an administrator, sees the failed jobs', 'failed'::text); end if;
 -- A failed job in Pat's private scope, which the administrator may not read, is left out of their list.
 insert into fabrik.scope(code, display_name, description, created_by, is_private, owner_actor_id)
  values ('jobs_pat', 'Pat''s own', 'Jobs check', (select actor from jobs_check.who where k='admin'), true, (select actor from jobs_check.who where k='pat'));
 insert into fabrik_private.job(lane, kind, scope_id, payload, state, attempts, error, finished_at)
  values ('device', 'embed', (select scope_id from fabrik.scope where code='jobs_pat'), '{"file":"pat/diary.md"}', 'failed', 5, 'Private', clock_timestamp());
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_waiting_jobs()$q$);
 if jsonb_array_length(got->'failed')<>1 or got->'failed'->0->>'job_id' is distinct from one::text then
  perform pg_temp.fail('the administrator sees a failed job in a scope they may not read', got->'failed'); end if;
 raise notice 'ok - a job tried 5 times fails, and fabrik_waiting_jobs lists it for the administrator alone';
 audit:=pg_temp.as_person('admin', $q$select fabrik.fabrik_get_audit(now()-interval '1 hour', now()+interval '1 hour', null, 100)$q$);
 select jsonb_agg(x->'event') into got from jsonb_array_elements(audit->'items') x where x->>'job_id'=one::text;
 if (select count(*) from jsonb_array_elements(got) e where e='"job_claimed"')<>5 or (select count(*) from jsonb_array_elements(got) e where e='"job_failed"')<>5
    or exists (select 1 from jsonb_array_elements(audit->'items') x where x->>'job_id'=one::text and x->>'actor_name'<>'Pat Jobs') then
  perform pg_temp.fail('the audit log does not give each claim and end, by Pat', got); end if;
 mine:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_audit(now()-interval '1 hour', now()+interval '1 hour', null, 100)$q$);
 if (select count(*) from jsonb_array_elements(mine->'items') x where x->>'job_id'=one::text)<>10
    or exists (select 1 from jsonb_array_elements(pg_temp.as_person('rory', $q$select fabrik.fabrik_get_audit(now()-interval '1 hour', now()+interval '1 hour', null, 100)$q$)->'items') x
     where x->>'event' like 'job\_%') then
  perform pg_temp.fail('a job''s events reach the wrong people', mine); end if;
 raise notice 'ok - the audit log gives each of the 5 claims and its end, with Pat as the actor, to the administrator and to Pat, and none to Rory';
end $t$;

-- A job handed back unfinished waits again at once, without using an attempt, keeps its progress, and ends its claim
-- in the audit log as job_released; only its claimant may hand it back, once, while the claim holds.
do $t$
declare one uuid; got jsonb; i int; j fabrik_private.job;
begin
 perform pg_temp.clear();
 one:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"long":true}');
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device')$q$);
 got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_release_job(%L)$q$, one));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Quinn handed back the job Pat holds', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_release_job(%L, '{"embedded":40}')$q$, one));
 select * into j from fabrik_private.job where job_id=one;
 if j.state<>'waiting' or j.attempts<>0 or j.claimed_by is not null or j.claimed_at is not null or j.result<>'{"embedded":40}'::jsonb then
  perform pg_temp.fail('a job handed back is not waiting with its attempt taken back', to_jsonb(j)); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_release_job(%L)$q$, one));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('a job was handed back twice', got); end if;
 raise notice 'ok - Pat hands the job back: it waits again, with no attempt used and its progress kept; Quinn, and a second hand-back, are refused';
 -- Handed back ten times, the job is still claimed at once and never fails for running out of time.
 for i in 1..10 loop
  got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_claim_job('device')$q$);
  if got->'job'->>'job_id' is distinct from one::text then perform pg_temp.fail(format('hand-back %s left the job unclaimable', i), got); end if;
  got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_release_job(%L)$q$, one));
 end loop;
 if (select state from fabrik_private.job where job_id=one)<>'waiting' or (select attempts from fabrik_private.job where job_id=one)<>0 then
  perform pg_temp.fail('a job handed back ten times did not keep waiting', (select to_jsonb(x) from fabrik_private.job x where x.job_id=one)); end if;
 -- A claim ended with an error can't be handed back to take its attempt back.
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_claim_job('device')$q$);
 got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_finish_job(%L, null, 'The model would not load')$q$, one));
 got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_release_job(%L)$q$, one));
 if got->>'refused' is distinct from 'true' or (select attempts from fabrik_private.job where job_id=one)<>1 then
  perform pg_temp.fail('a failed claim was handed back', got); end if;
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_get_audit(now()-interval '1 hour', now()+interval '1 hour', null, 100)$q$);
 if (select count(*) from jsonb_array_elements(got->'items') x where x->>'job_id'=one::text and x->>'event'='job_released')<>11 then
  perform pg_temp.fail('the audit log does not give each hand-back as job_released', got); end if;
 raise notice 'ok - handed back ten times, the job waits with no attempt used; a claim ended in error is not handed back; each hand-back is job_released in the audit log';
 -- Progress over 64 KB is refused, and a claimant who may no longer change files in the scope hands nothing back.
 update fabrik_private.job set state='waiting', claimed_by=null, claimed_at=null where job_id=one;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device')$q$);
 got:=null;
 begin perform pg_temp.as_person('pat', format($q$select fabrik.fabrik_release_job(%L, jsonb_build_object('pad', repeat('x', 70000)))$q$, one));
 exception when invalid_parameter_value then got:=to_jsonb(sqlerrm); end;
 if got is null then perform pg_temp.fail('a hand-back with progress over 64 KB was taken', 'no refusal'::text); end if;
 -- The job's scope becomes jobs_b, where Pat has no grant, as when Pat's grant is revoked while Pat holds the job.
 update fabrik_private.job set scope_id=(select scope_id from fabrik.scope where code='jobs_b') where job_id=one;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_release_job(%L, '{"embedded":1}')$q$, one));
 if got->>'refused' is distinct from 'true' or (select state from fabrik_private.job where job_id=one)<>'claimed' then
  perform pg_temp.fail('Pat, who may not change files in the job''s scope, handed it back', got); end if;
 raise notice 'ok - progress over 64 KB is refused, and a claimant who may not change files in the job''s scope hands nothing back: %', got->>'problem';
end $t$;

-- A file that waits for its text gets an extract job for a computer, from upgrade 0043-extract-jobs, falling back after
-- file search's worker_wait. The schedule closes it once the file's text is read, and closes one that fell back to the
-- hosted lane, where file search's own worker reads the file.
do $t$
declare obj uuid; obj2 uuid; ver uuid; x fabrik_private.job; y fabrik_private.job;
begin
 perform pg_temp.clear();
 insert into storage.objects(bucket_id, name, metadata) values ('jobs_a', 'notes/terms.md', '{"eTag":"t1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 select * into x from fabrik_private.job where kind='extract' and payload->>'file'=obj::text;
 if x.job_id is null or x.lane<>'device' or x.priority<>4 or x.fallback_after<>file_search.worker_wait() or x.dedupe_key<>'extract:'||obj
  or x.payload->>'version'<>ver::text then perform pg_temp.fail('the waiting file''s extract job is wrong', to_jsonb(x)); end if;
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where job_id=x.job_id)<>'waiting' then perform pg_temp.fail('an extract job closed while its file waits', null::jsonb); end if;
 perform file_search.record_file_text(ver, 'extracted',
  '[{"ordinal":0,"place":"Terms","body":"Rent is due on the first of the month.","section":0}]',
  null, '[{"ordinal":0,"place":"Terms","body":"Rent is due on the first of the month."}]');
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where job_id=x.job_id)<>'done' then
  perform pg_temp.fail('the schedule did not close the extract job of a file whose text is read', (select to_jsonb(j) from fabrik_private.job j where j.job_id=x.job_id)); end if;
 insert into storage.objects(bucket_id, name, metadata) values ('jobs_a', 'notes/late.md', '{"eTag":"l1"}') returning id into obj2;
 select * into y from fabrik_private.job where kind='extract' and payload->>'file'=obj2::text;
 update fabrik_private.job set created_at=created_at-file_search.worker_wait()-interval '1 minute' where job_id=y.job_id;
 perform fabrik_private.jobs_dispatch();
 select * into y from fabrik_private.job where job_id=y.job_id;
 if y.lane<>'hosted' or y.state<>'done' or y.result->>'reason'<>'File search''s hosted worker reads the file' then
  perform pg_temp.fail('an extract job past its wait was not moved to the hosted lane and closed', to_jsonb(y)); end if;
 raise notice 'ok - a waiting file gets a device extract job, closed once its text is read, or once it falls back to file search''s hosted worker';
end $t$;

-- A file whose text file search takes gets an embed job for a computer, falling back after file search's worker_wait,
-- and, with connections off, a connections job for a session. Once nothing of the file waits for a vector, the
-- schedule closes the embed job.
do $t$
declare obj uuid; ver uuid; e fabrik_private.job; c fabrik_private.job; n int;
begin
 perform pg_temp.clear();
 insert into storage.objects(bucket_id, name, metadata) values ('jobs_a', 'notes/visit.md', '{"eTag":"v1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 if ver is null then perform pg_temp.fail('file search queued no version for the file', obj); end if;
 perform file_search.record_file_text(ver, 'extracted',
  '[{"ordinal":0,"place":"Visit","body":"The visit is on Tuesday. The keys are at the office.","section":0}]',
  null, '[{"ordinal":0,"place":"Visit","body":"The visit is on Tuesday. The keys are at the office."}]');
 select * into e from fabrik_private.job where kind='embed';
 select * into c from fabrik_private.job where kind='connections';
 if e.lane<>'device' or e.payload->>'file'<>obj::text or e.fallback_after<>file_search.worker_wait() or e.dedupe_key<>'embed:'||obj then
  perform pg_temp.fail('the file''s embed job is wrong', to_jsonb(e)); end if;
 if c.lane<>'session' or c.payload->>'file'<>obj::text then perform pg_temp.fail('the file''s connections job is wrong', to_jsonb(c)); end if;
 raise notice 'ok - a file whose text is taken gets a device embed job, falling back after %, and a session connections job', e.fallback_after;
 n:=fabrik_private.close_embed_jobs();
 if n<>0 then perform pg_temp.fail('an embed job closed while its parts wait', n); end if;
 update file_search.chunk set state='embedded', embedded_at=clock_timestamp() where object_id=obj;
 update file_search.chunk_sentence set state='embedded', embedded_at=clock_timestamp() where object_id=obj;
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where job_id=e.job_id)<>'done' or (select state from fabrik_private.job where job_id=c.job_id)<>'waiting' then
  perform pg_temp.fail('the schedule did not close the embed job alone', (select jsonb_agg(jsonb_build_object('kind', kind, 'state', state)) from fabrik_private.job)); end if;
 raise notice 'ok - once every part has its vector, the schedule closes the embed job, and the connections job still waits';
 -- Once every part of the file is read for connections, its connections job is closed: no agent offers to read it again.
 insert into file_search.chunk_extraction(chunk_id, object_id, entities, relations, saved_by)
  select p.chunk_id, p.object_id, 0, 0, (select actor from jobs_check.who where k='pat') from file_search.chunk p where p.object_id=obj;
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where job_id=c.job_id)<>'done' then
  perform pg_temp.fail('a connections job still waits once every part of its file is read', (select to_jsonb(j) from fabrik_private.job j where j.job_id=c.job_id)); end if;
 raise notice 'ok - once every part of the file is read, the schedule closes its connections job';
 -- Once connections are on, fabrik reads the file itself, so a session's connections job is closed.
 delete from file_search.chunk_extraction where object_id=obj;
 update fabrik_private.job set state='waiting', finished_at=null, result=null where job_id=c.job_id;
 perform vault.create_secret('sk-ant-jobs-check', 'anthropic_api_key');
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where job_id=c.job_id)<>'done' then
  perform pg_temp.fail('a connections job still waits for a session once connections are on', (select to_jsonb(j) from fabrik_private.job j where j.job_id=c.job_id)); end if;
 delete from vault.secrets where name='anthropic_api_key';
 raise notice 'ok - once connections are on, the schedule closes the session''s connections job';
end $t$;

-- Upgrade 0044-bounded-job-sweep and file search's 0019-sweep-indexes. The schedule's sweep reads no more of a large
-- backlog than its own jobs need: with 60,000 sentences of one file waiting, and 601 open jobs of each kind, one minute's
-- jobs_dispatch and expire_exhausted touch a handful of the sentences' pages, not all of them. Each closer checks 500 jobs
-- a minute, those checked longest ago first, closes each whose file has nothing left to do, and keeps the one whose file
-- still waits.
create table jobs_check.backlog (k text primary key, v uuid);
do $t$
declare obj uuid; unread uuid; ver uuid; ch uuid; a uuid:=(select scope_id from fabrik.scope where code='jobs_a');
begin
 perform pg_temp.clear();
 insert into storage.objects(bucket_id, name, metadata) values ('jobs_a', 'notes/backlog.md', '{"eTag":"b1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal":0,"place":"Backlog","body":"A long backlog.","section":0}]',
  null, '[{"ordinal":0,"place":"Backlog","body":"A long backlog."}]');
 select chunk_id into ch from file_search.chunk where object_id=obj;
 update file_search.chunk set state='embedded', embedded_at=clock_timestamp() where chunk_id=ch;
 insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body)
  select ch, obj, 1000+i, 'Sentence '||i||' of a long backlog, waiting for its vector.' from generate_series(1, 60000) i;
 -- A second file waits for its text.
 insert into storage.objects(bucket_id, name, metadata) values ('jobs_a', 'notes/unread.md', '{"eTag":"u1"}') returning id into unread;
 delete from fabrik_private.job;
 -- The backlog file's jobs are the oldest, so the first minute's batch holds them.
 insert into fabrik_private.job(lane, kind, scope_id, payload, created_at)
  select l, k, a, jsonb_build_object('file', f), clock_timestamp()-interval '1 day'
  from (values ('device','embed',obj), ('session','connections',obj), ('device','extract',unread)) x(l, k, f);
 insert into fabrik_private.job(lane, kind, scope_id, payload)
  select l, k, a, jsonb_build_object('file', gen_random_uuid()) from (values ('device','embed'), ('session','connections'), ('device','extract')) x(l, k),
   generate_series(1, 600);
 insert into jobs_check.backlog values ('obj', obj), ('unread', unread);
end $t$;
analyze file_search.chunk_sentence;
analyze fabrik_private.job;
select pg_stat_force_next_flush();
create table jobs_check.io_before as select heap_blks_read+heap_blks_hit as heap, (select relpages from pg_class where oid='file_search.chunk_sentence'::regclass) as pages
 from pg_statio_all_tables where relid='file_search.chunk_sentence'::regclass;
select fabrik_private.jobs_dispatch();
select file_search.expire_exhausted();
select pg_stat_force_next_flush();
do $t$
declare touched bigint; pages int; open_jobs jsonb;
begin
 select s.heap_blks_read+s.heap_blks_hit-b.heap, b.pages into touched, pages
  from pg_statio_all_tables s, jobs_check.io_before b where s.relid='file_search.chunk_sentence'::regclass;
 if pages<500 or touched>50 then
  perform pg_temp.fail('a minute''s sweep read the sentences'' backlog', jsonb_build_object('pages', pages, 'touched', touched)); end if;
 raise notice 'ok - a minute''s sweep touches % of the % pages of 60,000 waiting sentences', touched, pages;
 select jsonb_object_agg(kind, n) into open_jobs from (select kind, count(*) n from fabrik_private.job where state='waiting' group by kind) c;
 if open_jobs<>'{"embed":102,"connections":102,"extract":102}'::jsonb
  or (select count(*) from fabrik_private.job where swept_at is not null)<>1500 then
  perform pg_temp.fail('each closer did not check 500 jobs and close each whose file has nothing left to do', open_jobs); end if;
 raise notice 'ok - each closer checks 500 jobs a minute and closes 499 of them, keeping the one whose file still waits';
 perform fabrik_private.jobs_dispatch();
 select jsonb_object_agg(kind, n) into open_jobs from (select kind, count(*) n from fabrik_private.job where state='waiting' group by kind) c;
 if open_jobs<>'{"embed":1,"connections":1,"extract":1}'::jsonb
  or exists (select 1 from fabrik_private.job where state='waiting' and (payload->>'file')::uuid not in (select v from jobs_check.backlog)) then
  perform pg_temp.fail('the next minute did not close the rest, or closed the backlog file''s jobs', open_jobs); end if;
 raise notice 'ok - the next minute closes the jobs it had not checked, and the backlog file''s jobs still wait';
 -- A lookup planned once for any file could scan the whole table where one file holds most of the backlog.
 if exists (select 1 from unnest(array['fabrik_private.close_extract_jobs()', 'fabrik_private.close_embed_jobs()',
   'fabrik_private.close_connections_jobs()']::regprocedure[]) f(oid) join pg_proc p on p.oid=f.oid
   where not 'enable_seqscan=off'=any(coalesce(p.proconfig, '{}'))) then
  perform pg_temp.fail('a closer may scan a whole table for one job''s lookup',
   (select jsonb_agg(p.proname) from unnest(array['fabrik_private.close_extract_jobs()', 'fabrik_private.close_embed_jobs()',
     'fabrik_private.close_connections_jobs()']::regprocedure[]) f(oid) join pg_proc p on p.oid=f.oid
    where not 'enable_seqscan=off'=any(coalesce(p.proconfig, '{}')))); end if;
 raise notice 'ok - each closer runs with enable_seqscan off, so each lookup goes through the indexes';
end $t$;

do $$ begin raise notice 'PASS: jobs'; end $$;
