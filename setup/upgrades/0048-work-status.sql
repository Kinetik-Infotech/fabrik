-- 0048-work-status
-- base: 293d045
-- redeploy: fabrik-apps
-- fabrik_work_status gives one count of what waits in every lane of the business's own work, in the scopes the person
-- reads, with what each kind did in the last hour and who does it now: files waiting for their text, parts and
-- sentences waiting for their vectors and parts waiting to be read for connections, from file search's work_counts,
-- then triage and each other kind of job in the queue. fabrik_waiting_jobs counts jobs alone, and a connections job
-- closes the moment connections are on, while every file still waits. The home card's Work tile and the work pane read
-- it. Needs file search's upgrade 0020-work-tally for the file counts; without it, only the queue's jobs are counted.
-- The same text is in setup.sql. Safe to run twice. Run as postgres.

-- Jobs done in the last hour, by kind, for fabrik_work_status. Upgrade 0048-work-status.
create index if not exists job_finished on fabrik_private.job(finished_at) include (kind, scope_id) where state='done';

-- Who does a kind of work now, as fabrik_work_status names them: you, a computer signed in as the person; other,
-- another person's computer; database, a hosted function of the business's own project; session, a person's Claude
-- Code session.
create or replace function fabrik_private.work_now(p_you boolean, p_other boolean, p_database boolean, p_session boolean) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 select to_jsonb(array_remove(array[case when p_you then 'you' end, case when p_other then 'other' end,
  case when p_database then 'database' end, case when p_session then 'session' end], null))
$$;
revoke all on function fabrik_private.work_now(boolean,boolean,boolean,boolean) from public, anon, authenticated;

-- Where each kind of the business's own work stands, in the scopes the person reads: what waits, what was done in the
-- last hour, and who does it now, as fabrik_private.work_now names them. The kinds are reading files' text, parts'
-- vectors, sentences' vectors and connections, counted from file search's running counts, then triage and each other
-- kind of job in the job queue. Each count stops at 100,000, with at_least true when it stopped there. A count is a
-- number alone, never a file's name. The job queue's extract, embed and connections jobs are counted in their kinds'
-- parts, not again: a connections job closes the moment connections are on, while its file's parts still wait. jobs
-- gives the queue's own counts by kind and lane. Needs file search's upgrade 0020-work-tally for the file counts;
-- without it, only the queue's jobs are counted. Upgrade 0048-work-status.
create or replace function fabrik.fabrik_work_status() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cap constant integer:=100000; readable text[]; fs jsonb; reader boolean:=fabrik_private.graph_reader_on();
 since timestamptz:=clock_timestamp()-interval '1 hour'; jobs jsonb; work jsonb:='[]'::jsonb; k text; c jsonb; j jsonb;
begin
 a:=fabrik_private.read_actor();
 readable:=array(select fabrik_storage.usable_buckets('read'));
 if to_regprocedure('file_search.work_counts(text[],text[],uuid)') is not null then
  fs:=file_search.work_counts(readable,
   array(select x from unnest(fabrik_private.graph_reader_buckets()) x where x=any(readable)), a.actor_id);
 end if;
 -- The job queue's open jobs in the scopes the person reads, to 100,000 in all, and those done in the last hour.
 with open as materialized (
  select o.kind, o.lane, o.state='claimed' and fabrik_private.job_claim_holds(o.claimed_at) as held, o.claimed_by
  from fabrik_private.job o join fabrik.scope s on s.scope_id=o.scope_id
  where o.state in ('waiting','claimed') and o.attempts<5 and s.code=any(readable) limit cap+1),
 done as (
  select d.kind, count(*) as n from (select f.kind from fabrik_private.job f join fabrik.scope s on s.scope_id=f.scope_id
   where f.state='done' and f.finished_at>=since and s.code=any(readable) limit cap+1) d group by d.kind),
 kinds as (select o.kind from open o union select d.kind from done d union select 'triage')
 select coalesce(jsonb_agg(jsonb_build_object('kind',kk.kind,
   'waiting',(select count(*) from open o where o.kind=kk.kind),
   'lanes',(select coalesce(jsonb_object_agg(l.lane,l.n),'{}'::jsonb) from (select o.lane, count(*) n from open o where o.kind=kk.kind group by o.lane) l),
   'done_last_hour',coalesce((select d.n from done d where d.kind=kk.kind),0),
   'now',fabrik_private.work_now(
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='device' and o.claimed_by=a.actor_id),
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='device' and o.claimed_by<>a.actor_id),
    exists(select 1 from open o where o.kind=kk.kind and o.lane='hosted')
     and coalesce((select st.hosted_on from fabrik_private.job_settings st where st.kind=kk.kind),false),
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='session')),
   'at_least',(select count(*) from open)>cap) order by kk.kind),'[]'::jsonb) into jobs
 from kinds kk;

 if fs is not null then
  -- Files' text and vectors: a computer that claimed some, and file search's hosted worker, which takes what waited.
  foreach k in array array['text','parts','sentences'] loop
   c:=fs->k;
   work:=work||jsonb_build_array(jsonb_build_object('kind',k,
    'label',case k when 'text' then 'Reading files'' text' when 'parts' then 'Parts'' vectors' else 'Sentences'' vectors' end,
    'unit',case k when 'text' then 'files' when 'parts' then 'parts' else 'sentences' end,
    'waiting',c->'waiting','files',c->'files','done_last_hour',c->'done_last_hour','at_least',c->'at_least',
    'now',fabrik_private.work_now((c->>'claimed_by_you')::boolean,(c->>'claimed_by_others')::boolean,
     (fs->'hosted'->>case k when 'text' then 'extract' else 'embed' end)::boolean and (c->>'waiting')::bigint>0,false)));
  end loop;
  -- Connections: the graph reader in the business's project while connections are on, else a session that claimed a
  -- connections job.
  c:=fs->'connections';
  j:=(select x from jsonb_array_elements(jobs) x where x->>'kind'='connections');
  work:=work||jsonb_build_array(jsonb_build_object('kind','connections','label','Connections','unit','parts',
   'waiting',c->'waiting','files',c->'files','done_last_hour',c->'done_last_hour','at_least',c->'at_least',
   'now',fabrik_private.work_now(false,false,reader and (c->>'waiting')::bigint>0,coalesce(j->'now' ? 'session',false))));
 end if;
 -- Triage and each other kind of job, counted by jobs.
 work:=work||coalesce((select jsonb_agg(jsonb_build_object('kind',x->>'kind',
   'label',case x->>'kind' when 'triage' then 'Triage' else initcap(replace(x->>'kind','_',' ')) end,'unit','jobs',
   'waiting',x->'waiting','done_last_hour',x->'done_last_hour','at_least',x->'at_least','now',x->'now') order by x->>'kind')
  from jsonb_array_elements(jobs) x
  where fs is null or x->>'kind' not in ('extract','embed','connections')),'[]'::jsonb);
 return jsonb_build_object('work',work,'jobs',jobs,'reader',jsonb_build_object('on',reader),
  'hosted',coalesce(fs->'hosted','{}'::jsonb),'checked_at',clock_timestamp());
end $$;
revoke all on function fabrik.fabrik_work_status() from public, anon;
grant execute on function fabrik.fabrik_work_status() to authenticated;

insert into fabrik_private.schema_upgrade(id) values ('0048-work-status') on conflict (id) do nothing;
