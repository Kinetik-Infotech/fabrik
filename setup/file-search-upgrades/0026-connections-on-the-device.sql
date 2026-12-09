-- 0026-connections-on-the-device
-- base: 23fe9c7
-- redeploy: none
-- A part's connections, the entities and relations read out of it, are read first on the computer of a person signed
-- in, with Claude Code under their own Claude sign-in, as each vector is made there first. A computer claims up to 10
-- of a file's waiting parts for 10 minutes, with graph_claimed_by and graph_claimed_at on the part. The graph reader's
-- claim passes over a part a computer holds, and a part whose file's text was taken less than worker_wait() ago, so it
-- reads only what no computer has read within the wait. A computer's claim walks chunk_graph_claim, an index of the
-- parts waiting to be read for connections by file, and looks at 1,000 of them at most. A claim of the parts to read
-- them for connections is counted for fabrik_work_status as a claim of their vectors is: work_counts gives
-- claimed_by_you and claimed_by_others for connections too. The same text is in file-search.sql.

alter table file_search.chunk add column if not exists graph_claimed_by uuid;
alter table file_search.chunk add column if not exists graph_claimed_at timestamptz;
-- The worker's view of the parts waiting for a vector gives every column of a part, the claim's too.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and not w.superseded and not w.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;
-- The parts waiting to be read for connections, by file and place, with who holds each.
create index if not exists chunk_graph_claim on file_search.chunk(object_id, ordinal) include (graph_claimed_at, graph_claimed_by)
 where not graph_read and not superseded and not withheld;

-- The chunks of the named buckets waiting to be read for connections, of each file's latest extracted content: none
-- saved, none failed, none held by an open batch, none a computer claimed in the last 10 minutes, and none of a file
-- whose text was taken less than worker_wait() ago, which waits for a computer first. Their keys alone: a claim reads
-- the text of the chunks it takes. Upgrade 0026-connections-on-the-device.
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

-- Claims up to p_limit, at most 10, of the parts waiting to be read for connections in the buckets p_buckets names, and
-- with p_object of that file alone, in file and place order, for 10 minutes, and gives each with its file, place and
-- text. A part is claimed while its version is its file's latest, extracted, and it is not superseded, withheld, read,
-- failed, held by the graph reader's open batch or claimed by anyone in the last 10 minutes, the claimant too, so a
-- part whose read failed waits 10 minutes before it is tried again. It looks at the first 1,000 such parts through
-- chunk_graph_claim, and reads a bounded number of pages however much waits. Upgrade 0026-connections-on-the-device.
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

-- How many parts of the buckets wait to be read for connections that the claimant may claim now or holds: none claimed
-- by anyone else in the last 10 minutes. Counted from chunk_graph_claim alone, stopping at 10,000, with at_least then
-- true, so an older version's parts not yet read are counted too. Upgrade 0026-connections-on-the-device.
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

-- Hands back the claimant's claim of each part p_chunks names that is not yet read, with no attempt counted, as a
-- computer that stops before it reads them does. Gives how many it handed back. Upgrade 0026-connections-on-the-device.
create or replace function file_search.release_graph_claims(p_claimant uuid, p_chunks uuid[]) returns integer
language sql volatile set search_path=pg_catalog as $$
 with r as (update file_search.chunk c set graph_claimed_by=null, graph_claimed_at=null
  where c.chunk_id=any(coalesce(p_chunks, '{}')) and c.graph_claimed_by=p_claimant and not c.graph_read returning 1)
 select count(*)::integer from r
$$;
revoke all on function file_search.claim_graph_for_device(uuid,text[],uuid,integer), file_search.graph_waiting_for_device(uuid,text[]),
 file_search.release_graph_claims(uuid,uuid[]) from public, anon, authenticated;

-- Parts: what waits for a vector, what was embedded, who claimed what waits, what waits to be read for connections,
-- and who claimed what waits to be read for connections, from 0026-connections-on-the-device. A record's parts, which
-- have no file, are left out.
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
  -- A deleted part's failed read is deleted before this runs, so which parts waited to be read for connections is no
  -- longer known from the rows: the files' connections are counted again from the parts left.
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

-- How much of file search's work waits, and how much was done in the last hour, in the buckets named, for
-- fabrik_work_status. Files waiting for their text are counted from their versions, through file_version_work_waiting
-- and file_version_work_done. Parts, sentences and parts waiting to be read for connections, in p_graph_buckets, are
-- counted from work_tally and the last hour's work_change, file by file, never from the parts and sentences
-- themselves, which change every minute while vectors are made and were read from disk when the cache was cold. Each
-- count stops at 100,000, with at_least true when it stopped there. A computer holds a claim when it claimed some of a
-- file's parts or sentences in the last ten minutes, for their vectors or, from 0026-connections-on-the-device, to read
-- them for connections, and some of them still wait: claimed_by_you for p_actor, and claimed_by_others for anyone else. A count is a number alone, never a file's name. hosted says which of the work the
-- hosted worker takes once it has waited: in fabrik it reads files' text and makes vectors always.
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
