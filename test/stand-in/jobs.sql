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

-- An administrator dismisses failed jobs, from upgrade 0058-dismiss-failed-jobs: a dismissed job keeps its row and its
-- error, leaves the failed list, and is job_dismissed in the audit log. A person who is not an administrator, and a call
-- naming any job that is not failed, already dismissed, or in a scope the administrator does not read, dismiss nothing.
do $t$
declare one uuid; two uuid; w uuid; priv uuid; got jsonb; refusals int; j fabrik_private.job; audit jsonb;
begin
 perform pg_temp.clear();
 insert into fabrik_private.job(lane, kind, scope_id, payload, state, attempts, error, finished_at)
  values ('device', 'embed', (select scope_id from fabrik.scope where code='jobs_a'), '{"file":"a/one.pdf"}', 'failed', 5, 'The model would not load', clock_timestamp())
  returning job_id into one;
 insert into fabrik_private.job(lane, kind, scope_id, payload, state, attempts, error, finished_at)
  values ('device', 'embed', (select scope_id from fabrik.scope where code='jobs_a'), '{"file":"a/two.pdf"}', 'failed', 5, 'The file was empty', clock_timestamp())
  returning job_id into two;
 w:=fabrik_private.enqueue_job('device', 'embed', 'jobs_a', '{"file":"a/three.pdf"}');
 select count(*) into refusals from fabrik.refusal_event where function_name='fabrik_dismiss_jobs';
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_dismiss_jobs(array[%L]::uuid[])$q$, one));
 raise notice 'observed - Pat dismisses a failed job: %', got;
 if got->>'refused' is distinct from 'true' or (select dismissed_at from fabrik_private.job where job_id=one) is not null
    or (select count(*) from fabrik.refusal_event where function_name='fabrik_dismiss_jobs')<>refusals+1 then
  perform pg_temp.fail('Pat, not an administrator, dismissed a failed job, or the refusal was not logged', got); end if;
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_dismiss_jobs(array[%L, %L, %L]::uuid[])$q$, one, w, two));
 raise notice 'observed - the administrator dismisses two failed jobs and one that waits: %', got;
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%'||w::text||'%'
    or exists (select 1 from fabrik_private.job where job_id in (one, two) and dismissed_at is not null) then
  perform pg_temp.fail('a call naming a job that waits dismissed something, or did not name the job', got); end if;
 raise notice 'ok - Pat, not an administrator, dismisses nothing, and a waiting job in the call refuses it whole: %', got->>'problem';
 got:=null;
 begin perform pg_temp.as_person('admin', $q$select fabrik.fabrik_dismiss_jobs(array[]::uuid[])$q$);
 exception when invalid_parameter_value then got:=to_jsonb(sqlerrm); end;
 if got is null then perform pg_temp.fail('an empty list was taken', 'no refusal'::text); end if;
 got:=null;
 begin perform pg_temp.as_person('admin', format($q$select fabrik.fabrik_dismiss_jobs(array_fill(%L::uuid, array[51]))$q$, one));
 exception when invalid_parameter_value then got:=to_jsonb(sqlerrm); end;
 if got is null then perform pg_temp.fail('a list of 51 jobs was taken', 'no refusal'::text); end if;
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_dismiss_jobs(array[%L, %L]::uuid[])$q$, one, two));
 raise notice 'observed - the administrator dismisses the two failed jobs: %', got;
 select * into j from fabrik_private.job where job_id=one;
 if got->>'dismissed' is distinct from '2' or jsonb_array_length(got->'failed')<>0
    or j.state<>'failed' or j.error<>'The model would not load' or j.dismissed_at is null
    or j.dismissed_by<>(select actor from jobs_check.who where k='admin') then
  perform pg_temp.fail('dismissing did not mark the jobs and take them off the failed list', jsonb_build_object('got', got, 'job', to_jsonb(j))); end if;
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_waiting_jobs()$q$);
 if jsonb_array_length(got->'failed')<>0 then perform pg_temp.fail('a dismissed job is still on the failed list', got); end if;
 raise notice 'ok - the administrator dismisses two failed jobs: each keeps its row and error, and the failed list is empty';
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_dismiss_jobs(array[%L]::uuid[])$q$, one));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%'||one::text||'%already dismissed%' then
  perform pg_temp.fail('a dismissed job was dismissed again', got); end if;
 -- A failed job in Pat's private scope, which the administrator may not read, is refused as one they cannot see.
 insert into fabrik_private.job(lane, kind, scope_id, payload, state, attempts, error, finished_at)
  values ('device', 'embed', (select scope_id from fabrik.scope where code='jobs_pat'), '{"file":"pat/diary.md"}', 'failed', 5, 'Private', clock_timestamp())
  returning job_id into priv;
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_dismiss_jobs(array[%L]::uuid[])$q$, priv));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%no failed job you may read%'
    or (select dismissed_at from fabrik_private.job where job_id=priv) is not null then
  perform pg_temp.fail('the administrator dismissed a job in a scope they may not read', got); end if;
 got:=null;
 begin update fabrik_private.job set dismissed_at=clock_timestamp(), dismissed_by=(select actor from jobs_check.who where k='admin') where job_id=w;
 exception when check_violation then got:=to_jsonb(sqlerrm); end;
 if got is null then perform pg_temp.fail('a waiting job was marked dismissed', 'no check'::text); end if;
 raise notice 'ok - a job dismissed already, one in a scope the administrator does not read, and a waiting one are never dismissed';
 audit:=pg_temp.as_person('admin', $q$select fabrik.fabrik_get_audit(now()-interval '1 hour', now()+interval '1 hour', null, 100)$q$);
 select jsonb_agg(x) into got from jsonb_array_elements(audit->'items') x where x->>'event'='job_dismissed';
 raise notice 'observed - the audit log''s job_dismissed items: %', got;
 if jsonb_array_length(got)<>2 or exists (select 1 from jsonb_array_elements(got) x
     where x->>'actor_name'<>'Jobs check administrator' or x->>'job_id' not in (one::text, two::text)) then
  perform pg_temp.fail('the audit log does not give each dismissal, by the administrator', got); end if;
 if exists (select 1 from jsonb_array_elements(pg_temp.as_person('pat', $q$select fabrik.fabrik_get_audit(now()-interval '1 hour', now()+interval '1 hour', null, 100)$q$)->'items') x
     where x->>'event'='job_dismissed') then
  perform pg_temp.fail('Pat sees the administrator''s dismissals', 'job_dismissed'::text); end if;
 raise notice 'ok - the audit log gives each dismissal as job_dismissed, with the administrator as its actor, and Pat sees none';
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

-- A file whose text file search takes gets an embed job and a connections job for a computer, each falling back after
-- file search's worker_wait. Once nothing of the file waits for a vector, the schedule closes the embed job.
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
 if c.lane<>'device' or c.payload->>'file'<>obj::text or c.fallback_after<>file_search.worker_wait() then
  perform pg_temp.fail('the file''s connections job is wrong', to_jsonb(c)); end if;
 raise notice 'ok - a file whose text is taken gets a device embed job and a device connections job, each falling back after %', e.fallback_after;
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
 -- Once connections are on, a connections job past its wait stays for the computers while a part of its file waits,
 -- and the graph reader reads beside them; it closes once no part waits.
 delete from file_search.chunk_extraction where object_id=obj;
 update fabrik_private.job set state='waiting', finished_at=null, result=null,
  created_at=created_at-file_search.worker_wait()-interval '1 minute' where job_id=c.job_id;
 perform vault.create_secret('sk-ant-jobs-check', 'anthropic_api_key');
 perform fabrik_private.jobs_dispatch();
 if (select state||'/'||lane from fabrik_private.job where job_id=c.job_id)<>'waiting/device' then
  perform pg_temp.fail('a connections job past its wait left the computers while its parts wait and connections are on', (select to_jsonb(j) from fabrik_private.job j where j.job_id=c.job_id)); end if;
 insert into file_search.chunk_extraction(chunk_id, object_id, entities, relations, saved_by)
  select p.chunk_id, p.object_id, 0, 0, (select actor from jobs_check.who where k='pat') from file_search.chunk p where p.object_id=obj;
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where job_id=c.job_id)<>'done' then
  perform pg_temp.fail('a device connections job still waits once every part is read, with connections on', (select to_jsonb(j) from fabrik_private.job j where j.job_id=c.job_id)); end if;
 delete from vault.secrets where name='anthropic_api_key';
 raise notice 'ok - once connections are on, a connections job past its wait stays for the computers while its parts wait, and closes once none waits';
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

-- Upgrade 0048-work-status and file search's 0020-work-tally. fabrik_work_status gives what waits in every lane of the
-- business's work, in the scopes the person reads: Pat reads work_a and not work_b, and the administrator both. Five files
-- uploaded to work_a and two to work_b, with file search's hosted worker on and no computer signed in, wait for their
-- text, then their parts wait for their vectors and their connections, and each count falls as the worker runs.
do $f$
declare adm uuid:=(select actor from jobs_check.who where k='admin'); wa uuid;
begin
 insert into fabrik.scope(code, display_name, description, created_by) values ('work_a', 'Work A', 'Work check', adm) returning scope_id into wa;
 insert into fabrik.scope(code, display_name, description, created_by) values ('work_b', 'Work B', 'Work check', adm);
 perform fabrik_private.provision_grant(adm, gen_random_uuid(), (select actor from jobs_check.who where k='pat'), wa,
  array['evidence'], null::uuid, array['read','create','edit'], null::timestamptz, 'Work check', false);
end $f$;
-- One kind's line of a person's fabrik_work_status.
create function pg_temp.work(p_who text, p_kind text) returns jsonb language sql as $$
 select x from jsonb_array_elements(pg_temp.as_person(p_who, 'select fabrik.fabrik_work_status()')->'work') x where x->>'kind'=p_kind
$$;
create function pg_temp.waiting(p_who text, p_kind text) returns bigint language sql as $$
 select (pg_temp.work(p_who, p_kind)->>'waiting')::bigint $$;
-- File search's upgrade 0020-work-tally. What waits in one bucket, counted from the parts and sentences themselves, as work_counts
-- counted before the running counts: parts and sentences waiting for their vectors, and parts of each file's latest
-- extracted version waiting for their connections, with the files each touches.
create function pg_temp.recount(p_bucket text) returns jsonb language sql as $$
 select jsonb_build_object(
  'parts', (select jsonb_build_object('waiting', count(*), 'files', count(distinct c.object_id)) from file_search.chunk c
   join storage.objects o on o.id=c.object_id and o.bucket_id=p_bucket
   where c.state='waiting' and c.attempts<5 and not c.superseded and not c.withheld),
  'sentences', (select jsonb_build_object('waiting', count(*), 'files', count(distinct w.object_id)) from file_search.chunk_sentence w
   join storage.objects o on o.id=w.object_id and o.bucket_id=p_bucket
   where w.state='waiting' and w.attempts<5 and not w.held),
  'connections', (select jsonb_build_object('waiting', count(*), 'files', count(distinct l.object_id)) from storage.objects o
   cross join lateral (select v.version_id, v.object_id, v.state from file_search.file_version v
    where v.object_id=o.id and v.state not in ('retired','purged') order by v.queued_at desc limit 1) l
   join file_search.chunk c on c.version_id=l.version_id and not c.graph_read and not c.superseded and not c.withheld
   where o.bucket_id=p_bucket and l.state='extracted'
    and not exists (select 1 from file_search.chunk_extraction_attempt a where a.chunk_id=c.chunk_id and a.state='failed')))
$$;
-- The running counts give what a recount gives, in each bucket of the checks, for each kind.
create function pg_temp.tally_holds(p_when text) returns void language plpgsql as $$
declare bk text; k text; got jsonb; want jsonb;
begin
 foreach bk in array array['work_a','work_b','jobs_a'] loop
  got:=file_search.work_counts(array[bk], array[bk], null);
  want:=pg_temp.recount(bk);
  foreach k in array array['parts','sentences','connections'] loop
   if (got->k->>'waiting')::bigint<>least((want->k->>'waiting')::bigint, 100000) or (got->k->>'files')::bigint<>(want->k->>'files')::bigint then
    perform pg_temp.fail('the running count of '||k||' in '||bk||' is not what its rows give, '||p_when,
     jsonb_build_object('running', got->k, 'rows', want->k)); end if;
  end loop;
 end loop;
 raise notice 'ok - the running counts of parts, sentences and connections are what their rows give, %', p_when;
end $$;
do $t$
declare v record; c record; vec text:='['||array_to_string(array_fill(0.01::float8, array[384]),',')||']';
 pt bigint:=pg_temp.waiting('pat', 'text'); at bigint:=pg_temp.waiting('admin', 'text');
 pp bigint:=pg_temp.waiting('pat', 'parts'); ap bigint:=pg_temp.waiting('admin', 'parts');
 pc bigint:=pg_temp.waiting('pat', 'connections'); pdone bigint:=(pg_temp.work('pat', 'parts')->>'done_last_hour')::bigint;
 got jsonb; n int:=0;
begin
 perform pg_temp.clear();
 insert into storage.objects(bucket_id, name, metadata) select 'work_a', 'notes/w'||i||'.md', jsonb_build_object('eTag','w'||i) from generate_series(1,5) i;
 insert into storage.objects(bucket_id, name, metadata) select 'work_b', 'notes/x'||i||'.md', jsonb_build_object('eTag','x'||i) from generate_series(1,2) i;
 got:=pg_temp.work('pat', 'text');
 if (got->>'waiting')::bigint<>pt+5 or pg_temp.waiting('admin', 'text')<>at+7 or got->'now'<>'["database"]'::jsonb then
  perform pg_temp.fail('the files waiting for their text are not counted by the scopes each person reads', got); end if;
 raise notice 'ok - five files waiting for their text count for Pat, who reads work_a, and seven for the administrator: %', got;
 -- The hosted worker reads each file's text, as file-search-worker records it: two parts a file.
 for v in select version_id from file_search.file_version where bucket_id in ('work_a','work_b') and state='waiting' loop
  perform file_search.record_file_text(v.version_id, 'extracted',
   '[{"ordinal":0,"place":"A","body":"Rent is due. The keys are here.","section":0},{"ordinal":1,"place":"B","body":"The boiler was serviced. Gas is safe.","section":0}]',
   null, '[{"ordinal":0,"place":"A","body":"Rent is due. The keys are here. The boiler was serviced. Gas is safe."}]', file_search.current_chunker());
 end loop;
 got:=pg_temp.work('pat', 'parts');
 if pg_temp.waiting('pat', 'text')<>pt or (got->>'waiting')::bigint<>pp+10 or pg_temp.waiting('admin', 'parts')<>ap+14
  or pg_temp.waiting('pat', 'connections')<>pc+10 then
  perform pg_temp.fail('once their text is read, the files'' parts are not counted waiting for their vectors and connections',
   jsonb_build_object('text', pg_temp.work('pat', 'text'), 'parts', got, 'connections', pg_temp.work('pat', 'connections'))); end if;
 raise notice 'ok - once the worker reads the text, Pat''s ten parts wait for their vectors and their connections: %', got;
 -- The worker's embed job takes every part waiting past worker_wait, here at once.
 update file_search.worker_settings set worker_wait=interval '0';
 loop
  select count(*) into n from (select file_search.record_chunk_vector(k.chunk_id, vec, null) from file_search.claim_chunks(50) k) x;
  exit when n=0;
 end loop;
 update file_search.worker_settings set worker_wait=interval '1 hour';
 got:=pg_temp.work('pat', 'parts');
 if (got->>'waiting')::bigint<>0 or (got->>'done_last_hour')::bigint<pdone+10 or got->'now'<>'[]'::jsonb then
  perform pg_temp.fail('the parts the worker made vectors for still count as waiting, or not as done in the last hour', got); end if;
 raise notice 'ok - once the worker makes their vectors, no part waits and the last hour counts them: %', got;
end $t$;
select pg_temp.tally_holds('once files are read and their parts embedded');

-- With files waiting for their connections past file search's worker_wait, the graph reader comes on. Their connections
-- jobs stay for the computers while their parts wait. The connections count holds, with the business's database doing
-- the work, and falls as the reader saves each part.
do $t$
declare before jsonb; got jsonb; ch uuid; n bigint;
begin
 before:=pg_temp.work('pat', 'connections');
 if (select count(*) from fabrik_private.job where kind='connections' and state='waiting')=0 then
  perform pg_temp.fail('no connections job waits for the files', before); end if;
 update fabrik_private.job set created_at=created_at-file_search.worker_wait()-interval '1 minute' where kind='connections' and state='waiting';
 perform vault.create_secret('sk-ant-jobs-check', 'anthropic_api_key');
 perform fabrik_private.jobs_dispatch();
 got:=pg_temp.work('pat', 'connections');
 if exists (select 1 from fabrik_private.job where kind='connections' and state='waiting' and lane<>'device')
  or got->'waiting'<>before->'waiting' or got->'now'<>'["database"]'::jsonb then
  perform pg_temp.fail('the connections jobs left the computers, the count fell, or it does not name the business''s database', jsonb_build_object('before', before, 'after', got)); end if;
 raise notice 'ok - with the reader on, the jobs stay for the computers, and % parts still wait for their connections, read by the business''s database', got->'waiting';
 for ch in select k.chunk_id from file_search.chunk k join storage.objects o on o.id=k.object_id where o.bucket_id='work_a' order by k.chunk_id limit 3 loop
  perform file_search.save_extraction(ch, '[]', '[]', (select actor from jobs_check.who where k='admin'), 'Graph reader');
 end loop;
 perform file_search.save_extraction(ch, '[]', '[]', (select actor from jobs_check.who where k='admin'), 'Graph reader', true);
 got:=pg_temp.work('pat', 'connections');
 n:=(before->>'waiting')::bigint-(got->>'waiting')::bigint;
 if n<>3 or (got->>'done_last_hour')::bigint<(before->>'done_last_hour')::bigint+3 then
  perform pg_temp.fail('the connections count did not fall by the three parts the reader saved', jsonb_build_object('before', before, 'after', got)); end if;
 raise notice 'ok - as the reader saves three parts, one of them twice, the count falls by three: %', got;
 delete from vault.secrets where name='anthropic_api_key';
end $t$;
select pg_temp.tally_holds('once the graph reader saves three parts');

-- A part whose read failed waits for its connections no more, and waits again once the failure is cleared. A newer
-- version of a file takes its older version's parts out of the count, and retiring it brings them back.
do $t$
declare ch uuid; obj uuid; ver uuid; before bigint;
begin
 select c.chunk_id, c.object_id into ch, obj from file_search.chunk c join storage.objects o on o.id=c.object_id
 where o.bucket_id='work_a' and not c.graph_read order by c.chunk_id limit 1;
 before:=pg_temp.waiting('admin', 'connections');
 insert into file_search.chunk_extraction_attempt(chunk_id, object_id, attempts, state, error) values (ch, obj, 5, 'failed', 'Check');
 perform pg_temp.tally_holds('once a part''s read fails');
 update file_search.chunk_extraction_attempt set state='waiting' where chunk_id=ch;
 perform pg_temp.tally_holds('once a failed read waits again');
 update file_search.chunk_extraction_attempt set state='failed' where chunk_id=ch;
 delete from file_search.chunk_extraction_attempt where chunk_id=ch;
 if pg_temp.waiting('admin', 'connections')<>before then
  perform pg_temp.fail('a failed read cleared did not bring its part back to the connections count', before); end if;
 perform pg_temp.tally_holds('once a failed read is cleared');
 insert into file_search.file_version(object_id, content_tag, bucket_id, name)
  select o.id, 'newer', o.bucket_id, o.name from storage.objects o where o.id=obj returning version_id into ver;
 perform pg_temp.tally_holds('once a newer version of a file waits for its text');
 update file_search.file_version set state='retired', finished_at=clock_timestamp() where version_id=ver;
 perform pg_temp.tally_holds('once that newer version is retired');
 if pg_temp.waiting('admin', 'connections')<>before then
  perform pg_temp.fail('retiring a newer version did not bring its file''s parts back to the connections count', before); end if;
end $t$;

-- Parts deleted while their version is still the file's latest, as purge and requeue_stale delete them before they
-- change the version: a deleted part's failed read goes first, by its cascade, so the part was never counted as
-- waiting for its connections and is not taken off the count again.
reset role;
set session_replication_role=replica;
insert into storage.objects(bucket_id, name, metadata) values ('work_a', 'tally/deleted.md', '{"eTag":"d1"}');
set session_replication_role=origin;
set role postgres;
do $t$
declare obj uuid; ver uuid;
begin
 select o.id into obj from storage.objects o where o.bucket_id='work_a' and o.name='tally/deleted.md';
 insert into file_search.file_version(object_id, content_tag, bucket_id, name) values (obj, 'd1', 'work_a', 'tally/deleted.md')
  returning version_id into ver;
 insert into file_search.chunk(version_id, object_id, ordinal, body) select ver, obj, g, 'A part to delete.' from generate_series(0,9) g;
 update file_search.file_version set state='extracted', finished_at=clock_timestamp() where version_id=ver;
 insert into file_search.chunk_extraction_attempt(chunk_id, object_id, attempts, state, error)
  select c.chunk_id, obj, 3, 'failed', 'Check' from file_search.chunk c where c.version_id=ver and c.ordinal<2;
 perform pg_temp.tally_holds('once two of a file''s ten parts fail their read');
 delete from file_search.chunk where version_id=ver and ordinal<4;
 perform pg_temp.tally_holds('once four of a file''s parts are deleted, two with a failed read, while its version is the latest');
end $t$;

-- A backlog of 200,000 parts waiting for their vectors and their connections. One fabrik_work_status call reads a handful
-- of the parts' pages, through indexes that hold only what waits, and stops each count at 100,000.
do $t$
declare obj uuid; ver uuid;
begin
 perform pg_temp.clear();
 insert into storage.objects(bucket_id, name, metadata) values ('work_a', 'notes/large.md', '{"eTag":"l1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted', '[{"ordinal":0,"place":"Large","body":"A large file.","section":0}]',
  null, '[{"ordinal":0,"place":"Large","body":"A large file."}]', file_search.current_chunker());
 insert into file_search.chunk(version_id, object_id, ordinal, place, body)
  select ver, obj, i, 'Large', 'Part '||i||' of a large file, waiting for its vector and its connections.' from generate_series(1, 199999) i;
end $t$;
reset role;
-- The visibility map is set, as autovacuum keeps it for parts that no longer change, so each count reads its index
-- alone. A part that changed since the last vacuum is read from the table, at most the 100,000 of each count. One
-- vacuum that freezes the new parts leaves most of their pages unmarked on the stand-in, from 0 to 2,782 of 7,135 in
-- three runs, and the second marks them all.
vacuum (freeze, analyze) file_search.chunk;
vacuum file_search.chunk;
set role postgres;
select pg_stat_force_next_flush();
create table jobs_check.work_io as select heap_blks_read+heap_blks_hit as heap, (select relpages from pg_class where oid='file_search.chunk'::regclass) as pages,
 clock_timestamp() as began from pg_statio_all_tables where relid='file_search.chunk'::regclass;
create table jobs_check.work_got as select pg_temp.as_person('admin', 'select fabrik.fabrik_work_status()') as got, clock_timestamp() as ended;
select pg_stat_force_next_flush();
do $t$
declare touched bigint; pages int; took interval; got jsonb; parts jsonb; conn jsonb;
begin
 select s.heap_blks_read+s.heap_blks_hit-b.heap, b.pages, g.ended-b.began, g.got into touched, pages, took, got
  from pg_statio_all_tables s, jobs_check.work_io b, jobs_check.work_got g where s.relid='file_search.chunk'::regclass;
 select x into parts from jsonb_array_elements(got->'work') x where x->>'kind'='parts';
 select x into conn from jsonb_array_elements(got->'work') x where x->>'kind'='connections';
 if (parts->>'waiting')::bigint<>100000 or not (parts->>'at_least')::boolean
  or (conn->>'waiting')::bigint<>100000 or not (conn->>'at_least')::boolean then
  perform pg_temp.fail('a count of 200,000 waiting parts did not stop at 100,000 with at_least', jsonb_build_object('parts', parts, 'connections', conn)); end if;
 raise notice 'ok - 200,000 waiting parts count as at least 100,000 for their vectors and their connections';
 if pages<2000 or touched>pages/10 then
  perform pg_temp.fail('one fabrik_work_status call read the parts'' backlog', jsonb_build_object('pages', pages, 'touched', touched)); end if;
 raise notice 'ok - one fabrik_work_status call touches % of the % pages of 200,000 waiting parts, in %', touched, pages, took;
end $t$;
select pg_temp.tally_holds('with 200,000 parts waiting');

-- File search's upgrade 0020-work-tally. A business's parts change every minute while computers and the worker make
-- their vectors, so most pages of what waits and of what was done in the last hour changed since the last vacuum, and a count that read
-- them fetched each one from its table, from disk when the cache was cold, past Supabase's 8-second limit on a
-- call. 30,000 of the waiting parts are claimed and 30,000 embedded after the last
-- vacuum. One call reads no page of the parts, sentences or saved reads.
update file_search.chunk set claimed_by=gen_random_uuid(), claimed_at=clock_timestamp()
 where chunk_id in (select chunk_id from file_search.chunk where state='waiting' and place='Large' order by ordinal limit 30000);
update file_search.chunk set state='embedded', embedded_at=clock_timestamp()
 where chunk_id in (select chunk_id from file_search.chunk where state='waiting' and place='Large' order by ordinal desc limit 30000);
select pg_stat_force_next_flush();
create table jobs_check.churn_io as select sum(heap_blks_read+heap_blks_hit) as heap, clock_timestamp() as began
 from pg_statio_all_tables where relid in ('file_search.chunk'::regclass, 'file_search.chunk_sentence'::regclass, 'file_search.chunk_extraction'::regclass);
create table jobs_check.churn_got as select pg_temp.as_person('admin', 'select fabrik.fabrik_work_status()') as got, clock_timestamp() as ended;
select pg_stat_force_next_flush();
do $t$
declare touched bigint; took interval; parts jsonb;
begin
 select (select sum(s.heap_blks_read+s.heap_blks_hit) from pg_statio_all_tables s
   where s.relid in ('file_search.chunk'::regclass, 'file_search.chunk_sentence'::regclass, 'file_search.chunk_extraction'::regclass))-b.heap,
  g.ended-b.began, (select x from jsonb_array_elements(g.got->'work') x where x->>'kind'='parts')
  into touched, took, parts from jobs_check.churn_io b, jobs_check.churn_got g;
 if (parts->>'done_last_hour')::bigint<30000 or not (parts->'now' ? 'other') then
  perform pg_temp.fail('30,000 parts embedded and 30,000 claimed are not counted', parts); end if;
 if touched>0 then
  perform pg_temp.fail('one fabrik_work_status call read the parts, sentences or saved reads from their tables', touched); end if;
 raise notice 'ok - with 60,000 parts changed since the last vacuum, one fabrik_work_status call reads no page of the parts, sentences or saved reads, in %: %', took, parts;
end $t$;
select pg_temp.tally_holds('once 30,000 parts are claimed and 30,000 embedded');

-- 20,000 files, each with five parts whose vectors were made in the last hour. Each call stays quick however many
-- times it runs: a count of what was done finds each part's file by its id, never in an array of every file, which a
-- generic plan, from a session's sixth call on, searches row by row and took 5 seconds a call here.
reset role;
set session_replication_role=replica;
insert into storage.objects(bucket_id, name, metadata) select 'work_a', 'many/f'||i||'.md', jsonb_build_object('eTag','m'||i) from generate_series(1,20000) i;
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
 select o.id, 'm', o.bucket_id, o.name, 'extracted', clock_timestamp() from storage.objects o where o.name like 'many/%';
set session_replication_role=origin;
-- The parts go in with their triggers on, as file search makes them, so the running counts hold them.
insert into file_search.chunk(version_id, object_id, ordinal, place, body, state, embedded_at, graph_read)
 select v.version_id, v.object_id, g, 'Many', 'A part of one of many files.', 'embedded', clock_timestamp(), true
 from file_search.file_version v cross join generate_series(0,4) g where v.name like 'many/%';
vacuum analyze file_search.chunk;
vacuum analyze file_search.file_version;
vacuum analyze storage.objects;
set role postgres;
do $t$
declare t0 timestamptz; took interval; slowest interval:=interval '0'; got jsonb;
begin
 for i in 1..8 loop
  t0:=clock_timestamp();
  got:=pg_temp.as_person('admin', 'select fabrik.fabrik_work_status()');
  took:=clock_timestamp()-t0;
  slowest:=greatest(slowest, took);
 end loop;
 got:=(select x from jsonb_array_elements(got->'work') x where x->>'kind'='parts');
 if (got->>'done_last_hour')::bigint<100000 or not (got->>'at_least')::boolean then
  perform pg_temp.fail('the parts of 20,000 files made in the last hour are not counted', got); end if;
 if slowest>interval '2 seconds' then
  perform pg_temp.fail('an fabrik_work_status call over 20,000 files took more than 2 seconds', slowest); end if;
 raise notice 'ok - over 20,000 files, eight fabrik_work_status calls each take at most %', slowest;
end $t$;

-- File search's upgrade 0020-work-tally. A sentence is held while its part is superseded, withheld or failed, and the count of
-- waiting sentences leaves it out, as the claims do. It comes back when its part does.
do $t$
declare obj uuid; ver uuid; p1 uuid; p2 uuid; p3 uuid; n0 bigint; n bigint; steps jsonb:='[]';
begin
 insert into storage.objects(bucket_id, name, metadata) values ('work_a', 'held/h1.md', '{"eTag":"h1"}') returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 update file_search.file_version set state='extracted', finished_at=clock_timestamp() where version_id=ver;
 insert into file_search.chunk(version_id, object_id, ordinal, place, body) values (ver, obj, 0, 'H', 'Part one.') returning chunk_id into p1;
 insert into file_search.chunk(version_id, object_id, ordinal, place, body) values (ver, obj, 1, 'H', 'Part two.') returning chunk_id into p2;
 insert into file_search.chunk(version_id, object_id, ordinal, place, body) values (ver, obj, 2, 'H', 'Part three.') returning chunk_id into p3;
 insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body)
  select c, obj, o, 'A sentence.' from unnest(array[p1,p2,p3]) c cross join generate_series(0,1) o;
 n0:=pg_temp.waiting('admin', 'sentences');
 update file_search.chunk set superseded=true where chunk_id=p1;
 n:=pg_temp.waiting('admin', 'sentences'); steps:=steps||jsonb_build_object('superseded', n0-n);
 if n<>n0-2 then perform pg_temp.fail('a superseded part''s sentences still count as waiting', steps); end if;
 update file_search.chunk set superseded=false where chunk_id=p1;
 n:=pg_temp.waiting('admin', 'sentences'); steps:=steps||jsonb_build_object('current again', n0-n);
 if n<>n0 then perform pg_temp.fail('a part current again did not bring its sentences back', steps); end if;
 update file_search.chunk set withheld=true where chunk_id=p2;
 update file_search.chunk set state='failed' where chunk_id=p3;
 n:=pg_temp.waiting('admin', 'sentences'); steps:=steps||jsonb_build_object('withheld and failed', n0-n);
 if n<>n0-4 then perform pg_temp.fail('a withheld or failed part''s sentences still count as waiting', steps); end if;
 insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body) values (p2, obj, 2, 'A later sentence.');
 n:=pg_temp.waiting('admin', 'sentences'); steps:=steps||jsonb_build_object('made for a withheld part', n0-n);
 if n<>n0-4 or not (select held from file_search.chunk_sentence where chunk_id=p2 and ordinal=2) then
  perform pg_temp.fail('a sentence made for a withheld part is not held', steps); end if;
 raise notice 'ok - a superseded, withheld or failed part''s sentences leave the waiting count, and come back with their part: %', steps;
end $t$;

-- 120,000 sentences of 4,000 files waiting for their vectors. One fabrik_work_status call counts them from the running
-- counts, never reading each sentence and its part from their tables, which took seconds a call with over 100,000
-- sentences waiting.
reset role;
insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body)
 select c.chunk_id, c.object_id, 10+g, 'A waiting sentence of one of many files.'
 from file_search.chunk c join storage.objects o on o.id=c.object_id cross join generate_series(0,5) g
 where o.name like 'many/%' and substring(o.name from 'many/f([0-9]+)')::int<=4000;
-- Both tables are vacuumed twice, as the parts' backlog above is, so the visibility map is set.
vacuum (freeze, analyze) file_search.chunk_sentence, file_search.chunk;
vacuum file_search.chunk_sentence, file_search.chunk;
set role postgres;
select pg_stat_force_next_flush();
create table jobs_check.sentence_io as select sum(heap_blks_read+heap_blks_hit) as heap,
 (select sum(relpages) from pg_class where oid in ('file_search.chunk'::regclass, 'file_search.chunk_sentence'::regclass)) as pages,
 clock_timestamp() as began from pg_statio_all_tables where relid in ('file_search.chunk'::regclass, 'file_search.chunk_sentence'::regclass);
create table jobs_check.sentence_got as select pg_temp.as_person('admin', 'select fabrik.fabrik_work_status()') as got, clock_timestamp() as ended;
select pg_stat_force_next_flush();
do $t$
declare touched bigint; pages bigint; took interval; se jsonb;
begin
 select (select sum(s.heap_blks_read+s.heap_blks_hit) from pg_statio_all_tables s
   where s.relid in ('file_search.chunk'::regclass, 'file_search.chunk_sentence'::regclass))-b.heap, b.pages, g.ended-b.began,
  (select x from jsonb_array_elements(g.got->'work') x where x->>'kind'='sentences')
  into touched, pages, took, se from jobs_check.sentence_io b, jobs_check.sentence_got g;
 if (se->>'waiting')::bigint<>100000 or not (se->>'at_least')::boolean then
  perform pg_temp.fail('120,000 waiting sentences did not count as at least 100,000', se); end if;
 if touched>pages/10 then
  perform pg_temp.fail('one fabrik_work_status call read the waiting sentences and their parts from their tables',
   jsonb_build_object('pages', pages, 'touched', touched)); end if;
 raise notice 'ok - one fabrik_work_status call over 120,000 waiting sentences of 4,000 files touches % of the % pages of parts and sentences, in %', touched, pages, took;
end $t$;

select pg_temp.tally_holds('with 120,000 sentences waiting');

-- File search's upgrade 0020-work-tally. A computer records each vector in a call of its own, so each makes a change of its own:
-- 3,000 parts embedded one by one make 3,000 changes. settle_work folds them into the file's tally once a minute old,
-- and keeps what was done as one row a minute, so the changes a count reads stay few however fast the vectors come.
reset role;
set session_replication_role=replica;
insert into storage.objects(bucket_id, name, metadata) values ('work_a', 'tally/one-by-one.md', '{"eTag":"o1"}');
set session_replication_role=origin;
set role postgres;
do $t$
declare obj uuid; ver uuid; r record; made bigint; folded int; left_rows bigint;
begin
 select o.id into obj from storage.objects o where o.bucket_id='work_a' and o.name='tally/one-by-one.md';
 insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
  values (obj, 'o1', 'work_a', 'tally/one-by-one.md', 'extracted', clock_timestamp()) returning version_id into ver;
 insert into file_search.chunk(version_id, object_id, ordinal, body, graph_read)
  select ver, obj, g, 'A part embedded on its own.', true from generate_series(0,3999) g;
 for r in select c.chunk_id from file_search.chunk c where c.version_id=ver and c.ordinal<3000 loop
  update file_search.chunk set state='embedded', embedded_at=clock_timestamp() where chunk_id=r.chunk_id;
 end loop;
 select count(*) into made from file_search.work_change where object_id=obj and not settled;
 if made<3000 then perform pg_temp.fail('3,000 parts embedded one by one did not make a change each', made); end if;
 -- Older than every other change waiting, so this run folds them first.
 update file_search.work_change set at=at-interval '50 minutes' where object_id=obj and not settled;
 folded:=file_search.settle_work();
 select count(*) into left_rows from file_search.work_change where object_id=obj;
 if exists (select 1 from file_search.work_change where object_id=obj and not settled) or left_rows>4 then
  perform pg_temp.fail('a settle run left the changes of 3,000 parts embedded one by one', jsonb_build_object('folded', folded, 'rows', left_rows)); end if;
 -- The bucket's count of what was done stops at 100,000 here, so the file's own settled rows are summed.
 if (select sum(done) from file_search.work_change where object_id=obj and kind='parts' and at>=clock_timestamp()-interval '1 hour')<>3000 then
  perform pg_temp.fail('the 3,000 parts done in the last hour are not kept once settled', left_rows); end if;
 perform pg_temp.tally_holds('once 3,000 parts embedded one by one are settled');
 raise notice 'ok - % changes of 3,000 parts embedded one by one settle into % rows, and the counts hold', made, left_rows;
end $t$;

-- settle_work folds at most 10,000 changes a run, oldest first, reading only those. 200,000 changes, ten to each of
-- 20,000 files that cancel out, all three hours old: one run reads its changes through work_change_at and deletes
-- them by their place in the table, at most four page reads a change, however many wait. The settled rows of what was
-- done, all older than an hour, are deleted too. Once every change is folded, the counts are what the rows give.
reset role;
update file_search.work_change set at=at-interval '2 hours';
insert into file_search.work_change(at, object_id, kind, waiting)
 select clock_timestamp()-interval '3 hours', o.id, 'parts', x.d from storage.objects o cross join (values (1), (-1), (1), (-1), (1), (-1), (1), (-1), (1), (-1)) x(d)
 where o.name like 'many/%';
vacuum analyze file_search.work_change;
set role postgres;
create table jobs_check.settle_before as select count(*) filter (where not settled) as raw from file_search.work_change;
select pg_stat_force_next_flush();
create table jobs_check.settle_io as select heap_blks_read+heap_blks_hit as heap,
 (select relpages from pg_class where oid='file_search.work_change'::regclass) as pages
 from pg_statio_all_tables where relid='file_search.work_change'::regclass;
create table jobs_check.settle_got as select file_search.settle_work() as folded;
-- Counted in a statement of its own, which sees what the run changed.
create table jobs_check.settle_after as select count(*) filter (where not settled) as raw from file_search.work_change;
select pg_stat_force_next_flush();
do $t$
declare touched bigint; pages int; folded int; raw bigint; n int; runs int:=1;
begin
 select s.heap_blks_read+s.heap_blks_hit-b.heap, b.pages, g.folded, r.raw-f.raw into touched, pages, folded, raw
  from pg_statio_all_tables s, jobs_check.settle_io b, jobs_check.settle_got g, jobs_check.settle_before r, jobs_check.settle_after f
  where s.relid='file_search.work_change'::regclass;
 if raw<>10000 then perform pg_temp.fail('a settle run did not fold 10,000 changes', raw); end if;
 if pages<2000 or touched>folded*4 then
  perform pg_temp.fail('a settle run read the changes'' backlog', jsonb_build_object('pages', pages, 'touched', touched)); end if;
 raise notice 'ok - a settle run folds 10,000 of over 200,000 old changes, and deletes % in all with % page reads', folded, touched;
 loop
  n:=file_search.settle_work(); runs:=runs+1;
  exit when n=0;
 end loop;
 if exists (select 1 from file_search.work_change where at<clock_timestamp()-interval '1 hour') then
  perform pg_temp.fail('changes older than an hour are left once settle_work has nothing more to fold', runs); end if;
 raise notice 'ok - % settle runs fold every change older than an hour', runs;
end $t$;
select pg_temp.tally_holds('once every change older than an hour is folded');

do $$ begin raise notice 'PASS: jobs'; end $$;
