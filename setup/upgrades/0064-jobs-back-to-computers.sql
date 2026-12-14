-- 0064-jobs-back-to-computers
-- base: e32b4a3
-- redeploy: none
-- A job that fell back from the computers no longer leaves them with nothing to do. While connections are on, a
-- connections job in the hosted or session lane goes back to the device lane, so the computers read its file beside
-- the graph reader until no part of it waits. Before, such a job was closed when connections were turned on, and a
-- file whose job had fallen back to a session while connections were off was left to the graph reader alone. A
-- computer also claims an embed job that fell back to the hosted lane: no hosted function runs it, and file search's
-- worker makes a file's parts' vectors before any sentence's, so sentences could wait behind every part. Once, it gives
-- each file in a scope the graph reader reads, with parts that still wait for connections and no open connections job,
-- a device connections job again. Needs file search's upgrade 0026-connections-on-the-device for the connections
-- jobs; without it, they close as before. The same text is in setup.sql. Safe to run twice. Run as the postgres login.

-- How many jobs wait, by lane and kind: those the person may claim as waiting, an embed job in the hosted lane among
-- them, and those in the scopes they read that wait for someone else, or for a hosted function, as waiting_for_others.
-- An administrator also gets the 50 newest failed jobs in the scopes they read that no one dismissed.
create or replace function fabrik_private.jobs_waiting(p_actor fabrik.actor) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 with b as (select fabrik_private.embedding_buckets() as mine, array(select fabrik_storage.usable_buckets('read')) as readable),
 open as (
  select j.lane, j.kind, (j.lane in ('device','session') or (j.kind='embed' and j.lane='hosted')) and s.code=any(b.mine)
    and (not j.admin_only or p_actor.authority_class='administrator') as claimable
  from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id cross join b
  where j.state in ('waiting','claimed') and j.attempts<5 and s.code=any(b.readable)),
 counted as (select o.claimable, o.lane, o.kind, count(*) as n from open o group by 1, 2, 3)
 select jsonb_build_object(
  'waiting', coalesce((select jsonb_agg(jsonb_build_object('lane', c.lane, 'kind', c.kind, 'jobs', c.n) order by c.lane, c.kind)
   from counted c where c.claimable), '[]'::jsonb),
  'waiting_for_others', coalesce((select jsonb_agg(jsonb_build_object('lane', c.lane, 'kind', c.kind, 'jobs', c.n) order by c.lane, c.kind)
   from counted c where not c.claimable), '[]'::jsonb))
  ||case when p_actor.authority_class='administrator' then jsonb_build_object('failed', coalesce((select jsonb_agg(
   fabrik_private.job_json(j) order by j.finished_at desc) from (select f.* from fabrik_private.job f
   join fabrik.scope s on s.scope_id=f.scope_id cross join b where f.state='failed' and f.dismissed_at is null and s.code=any(b.readable)
   order by f.finished_at desc limit 50) j), '[]'::jsonb)) else '{}'::jsonb end
$$;
revoke all on function fabrik_private.jobs_waiting(fabrik.actor) from public, anon, authenticated;

-- Claims one job of the lane p_lane, device or session, of the kinds p_kinds names, or of any kind when it is null, for
-- 10 minutes: the highest priority first, then the oldest. A job is claimed only in a scope where the person may open
-- files and add or change them, an admin_only job only by an administrator, and a job whose claim is over 10 minutes old
-- may be claimed again. Each claim counts an attempt. job is null when none waits for the person. A computer also claims
-- an embed job that fell back to the hosted lane: no hosted function runs one, since file search's worker claims the
-- file's parts and sentences itself, so a computer and the worker share them through those claims. Upgrade
-- 0064-jobs-back-to-computers.
create or replace function fabrik.fabrik_claim_job(p_lane text, p_kinds text[] default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; j fabrik_private.job;
begin
 a:=fabrik_private.current_actor();
 if p_lane is null or p_lane not in ('device','session') then
  raise exception 'A person claims a device or a session job: p_lane is device or session' using errcode='22023'; end if;
 b:=fabrik_private.embedding_buckets();
 with picked as materialized (
  select w.job_id from fabrik_private.job w join fabrik.scope s on s.scope_id=w.scope_id
  where (w.lane=p_lane or (p_lane='device' and w.kind='embed' and w.lane='hosted'))
   and (p_kinds is null or w.kind=any(p_kinds)) and s.code=any(b)
   and (not w.admin_only or a.authority_class='administrator') and w.attempts<5
   and (w.state='waiting' or (w.state='claimed' and not fabrik_private.job_claim_holds(w.claimed_at)))
  order by w.priority, w.created_at limit 1 for update of w skip locked)
 update fabrik_private.job u set state='claimed', attempts=u.attempts+1, claimed_by=a.actor_id, claimed_at=clock_timestamp()
 from picked p where u.job_id=p.job_id
 returning u.* into j;
 if j.job_id is null then
  return jsonb_build_object('job', null)||fabrik_private.jobs_waiting(a);
 end if;
 perform fabrik_private.end_lapsed_claims(j.job_id);
 insert into fabrik_private.job_claim(job_id, claimed_by, claimed_at) values (j.job_id, a.actor_id, j.claimed_at);
 return jsonb_build_object('job', fabrik_private.job_json(j), 'claim_minutes', 10);
end $$;

-- Closes each connections job no one holds once no part of its file waits to be read, in any lane. While connections
-- are on, each connections job no one holds in the hosted or session lane goes back to the device lane, so the
-- computers keep reading its file beside the graph reader until no part of it waits: a job that left the device lane
-- while connections were off would otherwise leave the computers nothing to read once they are on. It keeps
-- worker_wait() as its fallback, so it goes to a session again if connections are turned off. While connections are
-- off, a connections job in the hosted lane moves to the session lane. Checks at most 500 jobs a call for files with
-- nothing left. Returns how many it closed. Upgrades 0059-connections-on-the-device and 0064-jobs-back-to-computers.
create or replace function fabrik_private.close_connections_jobs() returns integer
language plpgsql volatile security definer set search_path=pg_catalog set enable_seqscan to off as $$
declare n integer:=0; m integer;
begin
 if to_regclass('file_search.chunk_extraction') is null or to_regclass('file_search.chunk_extraction_attempt') is null then return 0; end if;
 if fabrik_private.graph_reader_on() then
  if to_regprocedure('file_search.claim_graph_for_device(uuid,text[],uuid,integer)') is not null then
   update fabrik_private.job j set lane='device', fallback_after=file_search.worker_wait(), state='waiting',
    claimed_by=null, claimed_at=null
   where j.kind='connections' and j.lane in ('hosted','session')
    and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)));
  else
   -- Before file search's 0026-connections-on-the-device no computer reads connections, so the graph reader reads all.
   update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
    result=jsonb_build_object('closed_by', 'fabrik', 'reason', 'Connections are on, so the graph reader reads the file''s parts that wait')
   where j.kind='connections' and j.lane in ('hosted','session')
    and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)));
   get diagnostics n=row_count;
  end if;
 else
  update fabrik_private.job j set lane='session', fallback_after=null, state='waiting'
  where j.kind='connections' and j.lane='hosted'
   and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)));
 end if;
 with batch as materialized (
  select j.job_id, (j.payload->>'file')::uuid as file from fabrik_private.job j
  where j.kind='connections' and j.state in ('waiting','claimed')
   and (j.state='waiting' or not fabrik_private.job_claim_holds(j.claimed_at))
  order by j.swept_at nulls first, j.created_at limit 500 for update skip locked),
 judged as materialized (
  select b.job_id, (select 1 from file_search.file_version v join file_search.chunk c on c.version_id=v.version_id
    where v.object_id=b.file and v.state='extracted'
     and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
     and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
    limit 1) is null as finished
  from batch b),
 swept as (
  update fabrik_private.job j set swept_at=clock_timestamp(),
   state=case when g.finished then 'done' else j.state end,
   finished_at=case when g.finished then clock_timestamp() else j.finished_at end,
   result=case when g.finished then jsonb_build_object('closed_by', 'fabrik', 'reason', 'No part of the file waits to be read') else j.result end
  from judged g where j.job_id=g.job_id
  returning g.finished)
 select count(*) filter (where finished) into m from swept;
 return n+m;
end $$;
revoke all on function fabrik_private.close_connections_jobs() from public, anon, authenticated;

-- Once: a device connections job for each file in a scope the graph reader reads whose latest text still has a part
-- waiting to be read, and which has no open connections job, as fabrik_private.file_text_jobs gives one when file search
-- takes a file's text. A part waits as file_search.graph_waiting counts it: not read, not superseded, not withheld and
-- not failed. It starts from those parts alone, through chunk_graph_waiting, never from every part of every file.
do $u$
begin
 if to_regprocedure('file_search.claim_graph_for_device(uuid,text[],uuid,integer)') is null
    or to_regclass('file_search.chunk_extraction') is null or to_regclass('file_search.chunk_extraction_attempt') is null then
  return;
 end if;
 perform fabrik_private.enqueue_job('device', 'connections', f.bucket_id,
  jsonb_build_object('file', f.object_id, 'name', f.name, 'version', f.version_id), 6, 'connections:'||f.object_id, false,
  file_search.worker_wait())
 from (select distinct on (v.object_id) v.object_id, v.bucket_id, v.name, v.version_id
   from (select distinct c.version_id from file_search.chunk c
     where not c.graph_read and not c.superseded and not c.withheld
      and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')) w
   join file_search.file_version v on v.version_id=w.version_id
   where v.state='extracted' and v.object_id is not null and v.bucket_id=any(fabrik_private.graph_reader_buckets())
    and exists (select 1 from fabrik.scope s where s.code=v.bucket_id)
   order by v.object_id, v.queued_at desc) f
 where not exists (select 1 from fabrik_private.job j where j.dedupe_key='connections:'||f.object_id and j.state in ('waiting','claimed'));
end $u$;

notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0064-jobs-back-to-computers') on conflict (id) do nothing;
