-- 0027-graph-tally
-- base: 9a85432
-- redeploy: none
-- A running count of each file's parts, and of the graph's entity and relation mentions in them, so fabrik's
-- fabrik_database_summary gives a scope's parts and mentions without reading the parts or the mentions themselves.
-- Counting them straight from their rows read every part and every mention, and the graph's counts could not be read
-- at all on a large project. work_tally takes three more kinds, kept by the same running counts as 0020-work-tally's:
-- chunks, a file's parts; entity_mentions, the entity_source rows of those parts; and relation_mentions, their
-- relation_source rows. Each counts the file's latest version alone, the newest by queued_at that is not retired or
-- purged, as work_connections picks it. A record's parts, which have no file, are left out. A part or a mention added
-- adds its count in the statement that adds it. One taken away, and a new version, one retired or brought back, counts
-- the file again from its latest version's parts, through chunk's (version_id, ordinal) key and the parts'
-- entity_source_chunk and relation_source_chunk indexes. settle_work counts a file again a minute after a version's
-- change, as it counts its connections. scope_counts gives, for each bucket named, its files' text read, parts and
-- mentions from work_tally, stopping at 100,000 files a bucket. The same text is in file-search.sql. Safe to run twice:
-- it counts every file's parts and mentions again, with each table locked against writes until it ends. Run as the
-- postgres login.

lock table file_search.file_version, file_search.chunk, file_search.entity_source, file_search.relation_source
 in share row exclusive mode;

alter table file_search.work_tally drop constraint if exists work_tally_kind_check;
alter table file_search.work_tally add constraint work_tally_kind_check
 check (kind in ('parts','sentences','connections','chunks','entity_mentions','relation_mentions'));
alter table file_search.work_change drop constraint if exists work_change_kind_check;
alter table file_search.work_change add constraint work_change_kind_check
 check (kind in ('parts','sentences','connections','chunks','entity_mentions','relation_mentions'));

-- A file's latest version: the newest by queued_at that is not retired or purged, found through file_version_latest.
-- Its parts, and the mentions in them, are the ones work_tally counts. Upgrade 0027-graph-tally.
create or replace function file_search.latest_version(p_object uuid) returns uuid
language sql stable set search_path=pg_catalog as $$
 select v.version_id from file_search.file_version v
 where v.object_id=p_object and v.state not in ('retired','purged') order by v.queued_at desc limit 1
$$;
revoke all on function file_search.latest_version(uuid) from public, anon, authenticated;

-- How many parts, entity mentions and relation mentions each file's latest version holds now, counted from its
-- parts, one file at a time. Upgrade 0027-graph-tally.
create or replace function file_search.graph_mentions(p_objects uuid[])
returns table(object_id uuid, chunks bigint, entity_mentions bigint, relation_mentions bigint)
language sql stable set search_path=pg_catalog set enable_seqscan=off as $$
 select g.id, coalesce(n.chunks,0), coalesce(n.entities,0), coalesce(n.relations,0)
 from unnest(p_objects) g(id)
 cross join lateral (select file_search.latest_version(g.id) as version_id offset 0) l
 left join lateral (select count(*) as chunks,
   sum((select count(*) from file_search.entity_source e where e.chunk_id=c.chunk_id)) as entities,
   sum((select count(*) from file_search.relation_source r where r.chunk_id=c.chunk_id)) as relations
  from file_search.chunk c where c.version_id=l.version_id) n on true
 where g.id is not null
$$;
revoke all on function file_search.graph_mentions(uuid[]) from public, anon, authenticated;

-- Sets each file's parts and mentions tally to what its latest version holds now, with one change of each difference.
-- Upgrade 0027-graph-tally.
create or replace function file_search.work_recount_graph(p_objects uuid[]) returns void
language sql volatile set search_path=pg_catalog as $$
 insert into file_search.work_change(object_id, kind, waiting)
 select m.object_id, k.kind, (k.n-coalesce(t.n,0))::integer
 from file_search.graph_mentions(p_objects) m
 cross join lateral (values ('chunks', m.chunks), ('entity_mentions', m.entity_mentions),
  ('relation_mentions', m.relation_mentions)) k(kind, n)
 left join lateral (select sum(x.n) as n from (
   select w.waiting as n from file_search.work_tally w where w.object_id=m.object_id and w.kind=k.kind
   union all
   select c.waiting from file_search.work_change c where c.object_id=m.object_id and c.kind=k.kind and c.waiting<>0) x) t on true
 where k.n<>coalesce(t.n,0)
$$;
revoke all on function file_search.work_recount_graph(uuid[]) from public, anon, authenticated;

-- Parts added to a file's latest version add to its count. Parts taken away count the file again. A record's parts,
-- which have no file, are left out. Upgrade 0027-graph-tally.
create or replace function file_search.chunk_count_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  with v as materialized (select d.object_id, d.version_id from (select distinct r.object_id, r.version_id from new_rows r
    where r.object_id is not null offset 0) d
   where d.version_id=file_search.latest_version(d.object_id))
  insert into file_search.work_change(object_id, kind, waiting)
  select n.object_id, 'chunks', count(*)::integer from new_rows n
  join v on v.object_id=n.object_id and v.version_id=n.version_id
  group by n.object_id;
 else
  perform file_search.work_recount_graph(array(select distinct o.object_id from old_rows o where o.object_id is not null));
 end if;
 return null;
end $$;
revoke all on function file_search.chunk_count_work() from public, anon, authenticated;
drop trigger if exists chunk_count_insert on file_search.chunk;
drop trigger if exists chunk_count_delete on file_search.chunk;
create trigger chunk_count_insert after insert on file_search.chunk
 referencing new table as new_rows for each statement execute function file_search.chunk_count_work();
create trigger chunk_count_delete after delete on file_search.chunk
 referencing old table as old_rows for each statement execute function file_search.chunk_count_work();

-- Mentions saved in a part of a file's latest version add to its count. Mentions taken away, as a replaced reading
-- or a purged file takes them, count the file again. Upgrade 0027-graph-tally.
create or replace function file_search.mention_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare k text:=case tg_table_name when 'entity_source' then 'entity_mentions' else 'relation_mentions' end;
begin
 if tg_op='INSERT' then
  with p as materialized (select n.object_id, c.version_id from new_rows n join file_search.chunk c on c.chunk_id=n.chunk_id),
  v as materialized (select d.object_id, d.version_id from (select distinct p.object_id, p.version_id from p offset 0) d
   where d.version_id=file_search.latest_version(d.object_id))
  insert into file_search.work_change(object_id, kind, waiting)
  select p.object_id, k, count(*)::integer from p join v on v.object_id=p.object_id and v.version_id=p.version_id
  group by p.object_id;
 else
  perform file_search.work_recount_graph(array(select distinct o.object_id from old_rows o));
 end if;
 return null;
end $$;
revoke all on function file_search.mention_work() from public, anon, authenticated;
drop trigger if exists entity_mention_insert on file_search.entity_source;
drop trigger if exists entity_mention_delete on file_search.entity_source;
drop trigger if exists relation_mention_insert on file_search.relation_source;
drop trigger if exists relation_mention_delete on file_search.relation_source;
create trigger entity_mention_insert after insert on file_search.entity_source
 referencing new table as new_rows for each statement execute function file_search.mention_work();
create trigger entity_mention_delete after delete on file_search.entity_source
 referencing old table as old_rows for each statement execute function file_search.mention_work();
create trigger relation_mention_insert after insert on file_search.relation_source
 referencing new table as new_rows for each statement execute function file_search.mention_work();
create trigger relation_mention_delete after delete on file_search.relation_source
 referencing old table as old_rows for each statement execute function file_search.mention_work();

-- Versions: a new version, a version read, retired or brought back changes which of a file's parts wait to be read
-- for connections, and which version's parts and mentions its tally counts, so both are counted again from its parts.
create or replace function file_search.version_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare objs uuid[];
begin
 if tg_op='INSERT' then
  objs:=array(select distinct n.object_id from new_rows n where n.object_id is not null);
 elsif tg_op='DELETE' then
  objs:=array(select distinct o.object_id from old_rows o where o.object_id is not null);
 else
  objs:=array(select distinct n.object_id from old_rows o join new_rows n on n.version_id=o.version_id
   where n.object_id is not null and (o.state, o.queued_at) is distinct from (n.state, n.queued_at));
 end if;
 if cardinality(objs)>0 then
  perform file_search.work_recount_connections(objs, true);
  perform file_search.work_recount_graph(objs);
 end if;
 return null;
end $$;
revoke all on function file_search.version_work() from public, anon, authenticated;

-- Folds the changes into each file's tally, at most 10,000 a run, oldest first, once each is a minute old, through
-- work_change_at alone: with sequential scans on, the planner reads the whole table once most changes are old. What
-- each change did and who claimed it stay for the last hour's counts as one settled row a file, kind and minute, and
-- each claim's latest time a file, kind and computer for ten minutes. Each file whose connections a version's change
-- counted again has its connections, parts and mentions counted again now, once the statements beside that count have
-- ended. Settled rows older than an hour are deleted, at most 10,000 a run, through work_change_settled. The schedule
-- runs it each minute. A computer records each vector in a call of its own, so a run folds far more than the hundreds
-- of changes a busy minute makes. Upgrades 0020-work-tally and 0027-graph-tally.
create or replace function file_search.settle_work() returns integer
language plpgsql volatile security definer set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare n integer; m integer; objs uuid[]; hour timestamptz:=clock_timestamp()-interval '1 hour';
begin
 with gone as (
  delete from file_search.work_change w where w.ctid=any(array(
   select x.ctid from file_search.work_change x where not x.settled and x.at<clock_timestamp()-interval '1 minute'
   order by x.at limit 10000))
  returning w.at, w.object_id, w.kind, w.waiting, w.done, w.claimed_by, w.recheck),
 folded as (
  insert into file_search.work_tally as t(object_id, kind, waiting)
  select g.object_id, g.kind, sum(g.waiting) from gone g where g.waiting<>0 group by g.object_id, g.kind
  on conflict (object_id, kind) do update set waiting=t.waiting+excluded.waiting returning 1),
 kept as (
  insert into file_search.work_change(at, object_id, kind, done, settled)
  select date_trunc('minute', g.at), g.object_id, g.kind, sum(g.done), true from gone g
  where g.done<>0 and g.at>=date_trunc('minute', hour) group by 1, 2, 3
  returning 1),
 claims as (
  insert into file_search.work_change(at, object_id, kind, claimed_by, settled)
  select max(g.at), g.object_id, g.kind, g.claimed_by, true from gone g
  where g.claimed_by is not null and g.at>=clock_timestamp()-interval '10 minutes' group by g.object_id, g.kind, g.claimed_by
  returning 1),
 again as (select coalesce(array_agg(distinct g.object_id), '{}') as objs from gone g where g.recheck)
 select (select count(*) from gone), (select a.objs from again a) into n, objs;
 if cardinality(objs)>0 then
  perform file_search.work_recount_connections(objs);
  perform file_search.work_recount_graph(objs);
 end if;
 with old as (
  delete from file_search.work_change w where w.ctid=any(array(
   select x.ctid from file_search.work_change x where x.settled and x.at<hour order by x.at limit 10000))
  returning 1)
 select count(*) into m from old;
 return n+m;
end $$;
revoke all on function file_search.settle_work() from public, anon, authenticated;

-- For each bucket named, its files' text read, their parts, and the graph's entity and relation mentions in those
-- parts, for fabrik's fabrik_database_summary. A file is a stored object not archived, and its text is its latest
-- version's state: read, no text, a kind file search does not read, failed, waiting, or never queued, as a copy of a
-- connected system is not. Parts and mentions are counted from work_tally and the changes not yet folded in, file by
-- file, never from the parts and mentions themselves. Each bucket's count stops at 100,000 files, with at_least true
-- when it stopped there. A count is a number alone, never a file's name. Upgrade 0027-graph-tally.
create or replace function file_search.scope_counts(p_buckets text[]) returns jsonb
language plpgsql stable set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare cap constant integer:=100000; b text; r record; out jsonb:='{}'::jsonb;
begin
 foreach b in array coalesce(p_buckets,'{}') loop
  with o as materialized (select x.id from storage.objects x where x.bucket_id=b and x.archived_at is null limit cap+1),
  v as (select o.id, l.state from o left join lateral (select f.state from file_search.file_version f
   where f.object_id=o.id and f.state not in ('retired','purged') order by f.queued_at desc limit 1) l on true),
  t as (select x.kind, sum(x.n) as n from (
    select w.kind, w.waiting as n from o join file_search.work_tally w on w.object_id=o.id
    where w.kind in ('chunks','entity_mentions','relation_mentions')
    union all
    select c.kind, c.waiting from o join file_search.work_change c on c.object_id=o.id
    where c.kind in ('chunks','entity_mentions','relation_mentions') and c.waiting<>0) x
   group by x.kind)
  select (select count(*) from o) as files,
   count(*) filter (where v.state='extracted') as read, count(*) filter (where v.state='no_text') as no_text,
   count(*) filter (where v.state='unsupported') as unsupported, count(*) filter (where v.state='failed') as failed,
   count(*) filter (where v.state='waiting') as waiting, count(*) filter (where v.state is null) as not_queued,
   coalesce((select t.n from t where t.kind='chunks'),0) as parts,
   coalesce((select t.n from t where t.kind='entity_mentions'),0) as entity_mentions,
   coalesce((select t.n from t where t.kind='relation_mentions'),0) as relation_mentions
  into r from v;
  out:=out||jsonb_build_object(b,jsonb_build_object(
   'text',jsonb_build_object('read',r.read,'no_text',r.no_text,'unsupported',r.unsupported,'failed',r.failed,
    'waiting',r.waiting,'not_queued',r.not_queued),
   'parts',greatest(r.parts,0),'entity_mentions',greatest(r.entity_mentions,0),'relation_mentions',greatest(r.relation_mentions,0),
   'at_least',r.files>cap));
 end loop;
 return out;
end $$;
revoke all on function file_search.scope_counts(text[]) from public, anon, authenticated;

-- Every file's parts and mentions counted again from its latest version, one file at a time. The locks above keep
-- every write out until this upgrade ends, so no change falls between the count and the triggers.
delete from file_search.work_change where kind in ('chunks','entity_mentions','relation_mentions');
delete from file_search.work_tally where kind in ('chunks','entity_mentions','relation_mentions');
select file_search.work_recount_graph(array(select distinct v.object_id from file_search.file_version v
 where v.object_id is not null and v.state not in ('retired','purged')));

insert into file_search.schema_upgrade(id) values ('0027-graph-tally') on conflict (id) do nothing;
