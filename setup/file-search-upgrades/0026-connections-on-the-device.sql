-- 0026-connections-on-the-device
-- base: 23fe9c7
-- redeploy: none

alter table file_search.chunk add column if not exists graph_claimed_by uuid;
alter table file_search.chunk add column if not exists graph_claimed_at timestamptz;
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and not w.superseded and not w.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;
create index if not exists chunk_graph_claim on file_search.chunk(object_id, ordinal) include (graph_claimed_at, graph_claimed_by)
 where not graph_read and not superseded and not withheld;

create or replace function file_search.graph_waiting(p_buckets text[]) returns table(chunk_id uuid, bucket_id text, name text, ordinal integer)
language sql stable set search_path=pg_catalog as $$
 with held as (select unnest(b.chunks) as chunk_id from file_search.graph_batch b where b.closed_at is null),
 latest as (
  select distinct on (f.object_id) f.version_id, f.object_id, f.state, f.finished_at
  from file_search.file_version f where f.state not in ('retired','purged')
  order by f.object_id, f.queued_at desc)
 select c.chunk_id, o.bucket_id, o.name, c.ordinal
 from latest l join storage.objects o on o.id=l.object_id and o.bucket_id=any(p_buckets)
 join file_search.chunk c on c.version_id=l.version_id and not c.graph_read and not c.superseded and not c.withheld
 where l.state='extracted' and coalesce(l.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait()
  and (c.graph_claimed_at is null or c.graph_claimed_at<clock_timestamp()-interval '10 minutes')
  and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
  and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
  and not exists (select 1 from held h where h.chunk_id=c.chunk_id)
$$;

create or replace function file_search.claim_graph_for_device(p_claimant uuid, p_buckets text[], p_object uuid default null, p_limit integer default 10)
returns table(chunk_id uuid, object_id uuid, name text, place text, ordinal integer, body text)
language plpgsql volatile set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare n integer:=greatest(0, least(coalesce(p_limit, 10), 10)); look constant integer:=1000;
 since timestamptz:=clock_timestamp()-interval '10 minutes'; files uuid[]; held uuid[];
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 files:=array(select o.id from storage.objects o where o.bucket_id=any(p_buckets) and (p_object is null or o.id=p_object));
 if cardinality(files)=0 then return; end if;
 held:=array(select file_search.graph_held_chunks());
 return query
 with looked as (
  select w.chunk_id from file_search.chunk w
  where w.object_id=any(files) and not w.graph_read and not w.superseded and not w.withheld
   and (w.graph_claimed_at is null or w.graph_claimed_at<since)
  order by w.object_id, w.ordinal limit look),
 picked as materialized (
  select w.chunk_id from file_search.chunk w join looked l on l.chunk_id=w.chunk_id
  where not w.graph_read and not w.superseded and not w.withheld and (w.graph_claimed_at is null or w.graph_claimed_at<since)
   and not w.chunk_id=any(held) and file_search.work_version_ok(w.version_id)
   and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=w.chunk_id and t.state='failed')
  order by w.object_id, w.ordinal limit n for update of w skip locked),
 claimed as (
  update file_search.chunk c set graph_claimed_by=p_claimant, graph_claimed_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.object_id, c.place, c.ordinal, c.body)
 select c.chunk_id, c.object_id, o.name, c.place, c.ordinal, c.body
 from claimed c join storage.objects o on o.id=c.object_id order by c.object_id, c.ordinal;
end $$;

create or replace function file_search.graph_waiting_for_device(p_claimant uuid, p_buckets text[]) returns jsonb
language plpgsql stable set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare cap constant integer:=10000; since timestamptz:=clock_timestamp()-interval '10 minutes'; files uuid[]; n bigint;
begin
 files:=array(select o.id from storage.objects o where o.bucket_id=any(coalesce(p_buckets, '{}')));
 select count(*) into n from (select 1 from file_search.chunk w
  where w.object_id=any(files) and not w.graph_read and not w.superseded and not w.withheld
   and (w.graph_claimed_at is null or w.graph_claimed_at<since or w.graph_claimed_by=p_claimant) limit cap+1) x;
 return jsonb_build_object('parts', least(n, cap), 'at_least', n>cap);
end $$;

create or replace function file_search.release_graph_claims(p_claimant uuid, p_chunks uuid[]) returns integer
language sql volatile set search_path=pg_catalog as $$
 with r as (update file_search.chunk c set graph_claimed_by=null, graph_claimed_at=null
  where c.chunk_id=any(coalesce(p_chunks, '{}')) and c.graph_claimed_by=p_claimant and not c.graph_read returning 1)
 select count(*)::integer from r
$$;
revoke all on function file_search.claim_graph_for_device(uuid,text[],uuid,integer), file_search.graph_waiting_for_device(uuid,text[]),
 file_search.release_graph_claims(uuid,uuid[]) from public, anon, authenticated;

create or replace function file_search.chunk_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  insert into file_search.work_change(object_id, kind, waiting, done)
  select d.object_id, d.kind, d.waiting, d.done from (
   select n.object_id, 'parts' as kind,
    (count(*) filter (where n.state='waiting' and n.attempts<5 and not n.superseded and not n.withheld))::integer as waiting,
    (count(*) filter (where n.state='embedded' and n.embedded_at is not null))::integer as done
   from new_rows n where n.object_id is not null group by n.object_id
   union all
   select n.object_id, 'connections', count(*)::integer, 0
   from new_rows n join (select distinct r.version_id from new_rows r where r.object_id is not null) v on v.version_id=n.version_id
   where n.object_id is not null and not n.graph_read and not n.superseded and not n.withheld and file_search.work_version_ok(v.version_id)
   group by n.object_id) d
  where d.waiting<>0 or d.done<>0;
 elsif tg_op='DELETE' then
  insert into file_search.work_change(object_id, kind, waiting)
  select o.object_id, 'parts', -n::integer from (
   select o.object_id, count(*) filter (where o.state='waiting' and o.attempts<5 and not o.superseded and not o.withheld) as n
   from old_rows o where o.object_id is not null group by o.object_id) o
  where o.n<>0;
  perform file_search.work_recount_connections(array(select distinct o.object_id from old_rows o where o.object_id is not null), true);
 else
  with ch as (
   select n.object_id, n.version_id, n.chunk_id, n.claimed_by, n.claimed_at, o.claimed_at as was_claimed_at,
    n.graph_claimed_by, n.graph_claimed_at, o.graph_claimed_at as was_graph_claimed_at,
    (o.state='waiting' and o.attempts<5 and not o.superseded and not o.withheld) as was_waiting,
    (n.state='waiting' and n.attempts<5 and not n.superseded and not n.withheld) as waiting,
    (not o.graph_read and not o.superseded and not o.withheld) as was_graph,
    (not n.graph_read and not n.superseded and not n.withheld) as graph,
    (n.state='embedded' and n.embedded_at is not null
     and (o.state<>'embedded' or o.embedded_at is distinct from n.embedded_at)) as done
   from old_rows o join new_rows n on n.chunk_id=o.chunk_id where n.object_id is not null)
  insert into file_search.work_change(object_id, kind, waiting, done, claimed_by)
  select d.object_id, d.kind, d.waiting, d.done, d.claimed_by from (
   select c.object_id, 'parts' as kind,
    (count(*) filter (where c.waiting and not c.was_waiting)-count(*) filter (where c.was_waiting and not c.waiting))::integer as waiting,
    (count(*) filter (where c.done))::integer as done, null::uuid as claimed_by
   from ch c where c.waiting<>c.was_waiting or c.done group by c.object_id
   union all
   select c.object_id, 'parts', 0, 0, c.claimed_by from ch c
   where c.waiting and c.claimed_by is not null and c.claimed_at is distinct from c.was_claimed_at
   group by c.object_id, c.claimed_by
   union all
   select c.object_id, 'connections',
    (count(*) filter (where c.graph)-count(*) filter (where c.was_graph))::integer, 0, null::uuid
   from ch c join (select distinct x.version_id from ch x where x.graph<>x.was_graph) v on v.version_id=c.version_id
   where c.graph<>c.was_graph and file_search.work_version_ok(v.version_id)
    and not exists (select 1 from file_search.chunk_extraction_attempt a where a.chunk_id=c.chunk_id and a.state='failed')
   group by c.object_id
   union all
   select c.object_id, 'connections', 0, 0, c.graph_claimed_by from ch c
   where c.graph and c.graph_claimed_by is not null and c.graph_claimed_at is distinct from c.was_graph_claimed_at
   group by c.object_id, c.graph_claimed_by) d
  where d.waiting<>0 or d.done<>0 or d.claimed_by is not null;
 end if;
 return null;
end $$;
revoke all on function file_search.chunk_work() from public, anon, authenticated;

create or replace function file_search.work_counts(p_buckets text[], p_graph_buckets text[] default null, p_actor uuid default null)
returns jsonb language plpgsql stable set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare cap constant integer:=100000; since timestamptz:=clock_timestamp()-interval '1 hour';
 held timestamptz:=clock_timestamp()-interval '10 minutes'; b text[]:=coalesce(p_buckets,'{}');
 gb text[]:=array(select x from unnest(coalesce(p_graph_buckets,p_buckets,'{}')) x where x=any(coalesce(p_buckets,'{}')));
 n bigint; f bigint; d bigint; you boolean; other boolean; k text; bk text[]; t jsonb; out jsonb:='{}'::jsonb;
begin
 select count(*), coalesce(bool_or(x.claimed_at>=held and x.claimed_by=p_actor),false),
  coalesce(bool_or(x.claimed_at>=held and x.claimed_by is distinct from p_actor),false) into n, you, other
 from (select v.claimed_at, v.claimed_by from file_search.file_version v
  where v.bucket_id=any(b) and v.state='waiting' and v.attempts<5 and v.object_id is not null limit cap+1) x;
 select count(*) into d from (select 1 from file_search.file_version v
  where v.finished_at>=since and v.state in ('extracted','no_text','unsupported') and v.object_id is not null
   and v.bucket_id=any(b) limit cap+1) x;
 out:=jsonb_build_object('text',jsonb_build_object('waiting',least(n,cap),'files',least(n,cap),'done_last_hour',least(d,cap),
  'claimed_by_you',you,'claimed_by_others',other,'at_least',n>cap or d>cap));

 foreach k in array array['parts','sentences','connections'] loop
  bk:=case k when 'connections' then gb else b end;
  select count(*), coalesce(sum(s.n),0) into f, n from (
   select x.object_id, sum(x.n) as n from (
    select w.object_id, w.waiting as n from file_search.work_tally w where w.kind=k and w.waiting<>0
    union all
    select c.object_id, c.waiting from file_search.work_change c where c.kind=k and c.waiting<>0) x
   group by x.object_id having sum(x.n)>0) s
  join storage.objects o on o.id=s.object_id and o.bucket_id=any(bk);
  select coalesce(sum(c.done),0) into d from file_search.work_change c
   join storage.objects o on o.id=c.object_id and o.bucket_id=any(bk)
  where c.kind=k and c.done<>0 and c.at>=since;
  you:=false; other:=false;
  if n>0 then
   you:=exists (select 1 from file_search.work_change c join storage.objects o on o.id=c.object_id and o.bucket_id=any(bk)
    where c.kind=k and c.claimed_by is not null and c.at>=held and c.claimed_by=p_actor);
   other:=exists (select 1 from file_search.work_change c join storage.objects o on o.id=c.object_id and o.bucket_id=any(bk)
    where c.kind=k and c.claimed_by is not null and c.at>=held and c.claimed_by is distinct from p_actor);
  end if;
  t:=jsonb_build_object('waiting',least(n,cap),'files',f,'done_last_hour',least(d,cap),'at_least',n>cap or d>cap,
   'claimed_by_you',you,'claimed_by_others',other);
  out:=out||jsonb_build_object(k,t);
 end loop;

 return out||jsonb_build_object('hosted',jsonb_build_object('extract',true,'embed',true));
end $$;
revoke all on function file_search.work_counts(text[],text[],uuid) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0026-connections-on-the-device') on conflict (id) do nothing;
