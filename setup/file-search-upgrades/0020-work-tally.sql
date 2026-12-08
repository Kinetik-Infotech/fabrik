-- 0020-work-tally
-- base: ba1dbc8
-- redeploy: none
-- file_search.work_counts counts, for fabrik_work_status, how far along file search's work is: files waiting for their
-- text, parts and sentences waiting for their vectors, and parts waiting to be read for connections, with what each did
-- in the last hour. Files are counted from their versions. Parts, sentences and connections are counted from running
-- counts the database keeps, never from the parts and sentences themselves: they change every minute while a computer
-- or the worker makes their vectors, so a count that read them fetched each one from its table, from disk when the
-- cache was cold. Each change to a part, a sentence, a version or a part's failed read adds its difference to
-- file_search.work_change, in the statement that makes it. settle_work, which the file-search-tally schedule runs each
-- minute, folds each change a minute old into file_search.work_tally, one row a file and kind, at most 10,000 a run,
-- and keeps what was done and who claimed it as one row a file, kind and minute for the hour. A part keeps graph_read,
-- true once its connections are saved, and a sentence keeps held, true while its part is superseded, withheld or
-- failed, so a change reads whether a part or sentence waits from its own row. Only files are counted: a record's parts
-- have no file. The same text is in file-search.sql. Safe to run twice: it counts every tally again from the rows,
-- with each table locked against writes until it ends. Run as postgres.

-- How far along file search's work is, for fabrik_work_status: files waiting for their text, parts and sentences
-- waiting for their vectors, and parts waiting to be read for connections, with what each did in the last hour. Upgrade
-- 0020-work-tally. Only files are counted: a record's parts have no file, and wait for no one.

-- A part keeps graph_read, true once chunk_extraction holds it, so a count of the parts still waiting to be read for
-- connections reads those parts alone, never every version.
alter table file_search.chunk add column if not exists graph_read boolean not null default false;
-- Each part already read is marked.
update file_search.chunk c set graph_read=true
where not c.graph_read and exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id);
-- A part's graph_read follows chunk_extraction: true once its entities and relations are saved, false again while a
-- replacement takes them away.
create or replace function file_search.chunk_graph_read() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  update file_search.chunk set graph_read=true where chunk_id=new.chunk_id and not graph_read;
 else
  update file_search.chunk set graph_read=false where chunk_id=old.chunk_id and graph_read;
 end if;
 return null;
end $$;
revoke all on function file_search.chunk_graph_read() from public, anon, authenticated;
drop trigger if exists chunk_graph_read on file_search.chunk_extraction;
create trigger chunk_graph_read after insert or delete on file_search.chunk_extraction
 for each row execute function file_search.chunk_graph_read();
create index if not exists chunk_graph_waiting on file_search.chunk(version_id) include (chunk_id)
 where not graph_read and not superseded and not withheld;

-- A sentence is held while its part is superseded, withheld or failed: no claim takes it, and it waits for nothing.
-- held keeps that on the sentence itself, so the running counts below read whether a sentence waits from the sentence
-- alone, never from its part. A waiting sentence's part is never retired, since a part and its waiting sentences are
-- retired together.
alter table file_search.chunk_sentence add column if not exists held boolean not null default false;
-- The claim views select a part's and a sentence's every column, which Postgres fixes when a view is made, so they are
-- made again to carry graph_read and held. Upgrade 0020-work-tally.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and not w.superseded and not w.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;

create or replace view file_search.claimable_sentence with (security_invoker=true) as
 select w.* from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
 join file_search.file_version v on v.version_id=c.version_id
 where w.state='waiting' and c.state='embedded' and not c.superseded and not c.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait();
revoke all on file_search.claimable_sentence from public, anon, authenticated;
-- A part's sentences follow it: held while it is superseded, withheld or failed, and not held again when it is not.
-- It runs as its owner, since the functions that supersede, withhold or fail a part run as other roles.
create or replace function file_search.sentence_held() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 update file_search.chunk_sentence set held=(new.superseded or new.withheld or new.state='failed')
 where chunk_id=new.chunk_id and held is distinct from (new.superseded or new.withheld or new.state='failed');
 return null;
end $$;
drop trigger if exists sentence_held on file_search.chunk;
create trigger sentence_held after update of superseded, withheld, state on file_search.chunk
 for each row when ((old.superseded or old.withheld or old.state='failed') is distinct from (new.superseded or new.withheld or new.state='failed'))
 execute function file_search.sentence_held();
-- A sentence made for a part already held is held from the start.
create or replace function file_search.sentence_held_at_insert() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 new.held:=coalesce((select c.superseded or c.withheld or c.state='failed' from file_search.chunk c where c.chunk_id=new.chunk_id), false);
 return new;
end $$;
drop trigger if exists sentence_held_at_insert on file_search.chunk_sentence;
create trigger sentence_held_at_insert before insert on file_search.chunk_sentence
 for each row execute function file_search.sentence_held_at_insert();
revoke all on function file_search.sentence_held(), file_search.sentence_held_at_insert() from public, anon, authenticated;
-- The sentences of parts already held are held. This runs once both triggers are made: making the trigger on
-- file_search.chunk waits for each change to a part under way and holds off the next until the upgrade ends, so no
-- part is superseded, withheld or failed between this and the trigger without its sentences following it.
update file_search.chunk_sentence w set held=true from file_search.chunk c
where c.chunk_id=w.chunk_id and not w.held and (c.superseded or c.withheld or c.state='failed');

-- The files waiting for their text, and those read in the last hour, by bucket.
create index if not exists file_version_work_waiting on file_search.file_version(bucket_id) include (claimed_at, claimed_by)
 where state='waiting' and attempts<5 and object_id is not null;
create index if not exists file_version_work_done on file_search.file_version(finished_at) include (bucket_id)
 where state in ('extracted','no_text','unsupported') and object_id is not null;

-- Each file's parts, sentences and parts waiting to be read for connections, as of the changes settle_work has folded
-- in.
create table if not exists file_search.work_tally (
 object_id uuid not null,
 kind text not null check (kind in ('parts','sentences','connections')),
 waiting bigint not null default 0,
 primary key (object_id, kind)
);
create index if not exists work_tally_waiting on file_search.work_tally(kind, object_id) include (waiting) where waiting<>0;

-- Each statement's difference to a file's tally: waiting is the change in what waits, done what it finished, and
-- claimed_by the computer's actor that claimed what still waits. A computer records each vector in a call of its own,
-- so a file's changes come one row a vector. settle_work folds each into work_tally within a minute or two, and keeps
-- what was done and who claimed it as one settled row a file, kind and minute, for the last hour's counts. recheck
-- marks a count of a file's connections that a version's change made, which settle_work makes again once the
-- statements that ran beside it have ended.
create table if not exists file_search.work_change (
 at timestamptz not null default clock_timestamp(),
 object_id uuid not null,
 kind text not null check (kind in ('parts','sentences','connections')),
 waiting integer not null default 0,
 done integer not null default 0,
 claimed_by uuid,
 settled boolean not null default false,
 recheck boolean not null default false
);
create index if not exists work_change_at on file_search.work_change(at) where not settled;
create index if not exists work_change_settled on file_search.work_change(at) where settled;
create index if not exists work_change_waiting on file_search.work_change(kind, object_id) include (waiting) where waiting<>0;
create index if not exists work_change_done on file_search.work_change(kind, at) include (object_id, done) where done<>0;
create index if not exists work_change_claim on file_search.work_change(kind, at) include (object_id, claimed_by)
 where claimed_by is not null;
alter table file_search.work_tally enable row level security;
alter table file_search.work_change enable row level security;
revoke all on file_search.work_tally, file_search.work_change from public, anon, authenticated;

-- Whether a version's parts wait to be read for connections: it is extracted, and no newer version of its file waits
-- or was read.
create or replace function file_search.work_version_ok(p_version_id uuid) returns boolean
language sql stable set search_path=pg_catalog as $$
 select exists (select 1 from file_search.file_version f where f.version_id=p_version_id and f.state='extracted'
  and not exists (select 1 from file_search.file_version n
   where n.object_id=f.object_id and n.queued_at>f.queued_at and n.state not in ('retired','purged')))
$$;
revoke all on function file_search.work_version_ok(uuid) from public, anon, authenticated;

-- How many of each file's parts wait to be read for connections now, counted from its parts: those of its latest
-- version, once extracted, not yet read, not superseded or withheld, and whose read has not failed.
create or replace function file_search.work_connections(p_objects uuid[]) returns table(object_id uuid, waiting bigint)
language sql stable set search_path=pg_catalog as $$
 select g.id, count(c.chunk_id) from unnest(p_objects) g(id)
 left join lateral (select v.version_id, v.state from file_search.file_version v
  where v.object_id=g.id and v.state not in ('retired','purged') order by v.queued_at desc limit 1) l on l.state='extracted'
 left join file_search.chunk c on c.version_id=l.version_id and not c.graph_read and not c.superseded and not c.withheld
  and not exists (select 1 from file_search.chunk_extraction_attempt a where a.chunk_id=c.chunk_id and a.state='failed')
 where g.id is not null
 group by g.id
$$;
revoke all on function file_search.work_connections(uuid[]) from public, anon, authenticated;

-- Sets each file's connections tally to what its parts give now, with one change of the difference. A version's
-- state or a new version changes which parts wait, all of a file's at once. A statement beside it, not yet committed,
-- such as the graph reader saving one of the file's parts, can leave the tally off by what that statement changed, so
-- with p_recheck each file gets a change marked recheck, even of nothing, and settle_work counts the file again once
-- that change is a minute old.
create or replace function file_search.work_recount_connections(p_objects uuid[], p_recheck boolean default false) returns void
language sql volatile set search_path=pg_catalog as $$
 insert into file_search.work_change(object_id, kind, waiting, recheck)
 select w.object_id, 'connections', (w.waiting-coalesce(t.n,0))::integer, p_recheck
 from file_search.work_connections(p_objects) w
 left join lateral (select sum(x.n) as n from (
   select k.waiting as n from file_search.work_tally k where k.object_id=w.object_id and k.kind='connections'
   union all
   select c.waiting from file_search.work_change c where c.object_id=w.object_id and c.kind='connections' and c.waiting<>0) x) t on true
 where w.waiting<>coalesce(t.n,0) or p_recheck
$$;
revoke all on function file_search.work_recount_connections(uuid[], boolean) from public, anon, authenticated;

-- Parts: what waits for a vector, what was embedded, who claimed what waits, and what waits to be read for
-- connections. A record's parts, which have no file, are left out.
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
   group by c.object_id) d
  where d.waiting<>0 or d.done<>0 or d.claimed_by is not null;
 end if;
 return null;
end $$;
revoke all on function file_search.chunk_work() from public, anon, authenticated;
drop trigger if exists chunk_work_insert on file_search.chunk;
drop trigger if exists chunk_work_update on file_search.chunk;
drop trigger if exists chunk_work_delete on file_search.chunk;
create trigger chunk_work_insert after insert on file_search.chunk
 referencing new table as new_rows for each statement execute function file_search.chunk_work();
create trigger chunk_work_update after update on file_search.chunk
 referencing old table as old_rows new table as new_rows for each statement execute function file_search.chunk_work();
create trigger chunk_work_delete after delete on file_search.chunk
 referencing old table as old_rows for each statement execute function file_search.chunk_work();

-- Sentences: what waits for a vector, what was embedded, and who claimed what waits.
create or replace function file_search.sentence_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  insert into file_search.work_change(object_id, kind, waiting, done)
  select d.object_id, 'sentences', d.waiting, d.done from (
   select n.object_id, (count(*) filter (where n.state='waiting' and n.attempts<5 and not n.held))::integer as waiting,
    (count(*) filter (where n.state='embedded' and n.embedded_at is not null))::integer as done
   from new_rows n group by n.object_id) d
  where d.waiting<>0 or d.done<>0;
 elsif tg_op='DELETE' then
  insert into file_search.work_change(object_id, kind, waiting)
  select d.object_id, 'sentences', -d.n from (
   select o.object_id, (count(*) filter (where o.state='waiting' and o.attempts<5 and not o.held))::integer as n
   from old_rows o group by o.object_id) d
  where d.n<>0;
 else
  with ch as (
   select n.object_id, n.claimed_by, n.claimed_at, o.claimed_at as was_claimed_at,
    (o.state='waiting' and o.attempts<5 and not o.held) as was_waiting,
    (n.state='waiting' and n.attempts<5 and not n.held) as waiting,
    (n.state='embedded' and n.embedded_at is not null
     and (o.state<>'embedded' or o.embedded_at is distinct from n.embedded_at)) as done
   from old_rows o join new_rows n on n.sentence_id=o.sentence_id)
  insert into file_search.work_change(object_id, kind, waiting, done, claimed_by)
  select d.object_id, 'sentences', d.waiting, d.done, d.claimed_by from (
   select c.object_id,
    (count(*) filter (where c.waiting and not c.was_waiting)-count(*) filter (where c.was_waiting and not c.waiting))::integer as waiting,
    (count(*) filter (where c.done))::integer as done, null::uuid as claimed_by
   from ch c where c.waiting<>c.was_waiting or c.done group by c.object_id
   union all
   select c.object_id, 0, 0, c.claimed_by from ch c
   where c.waiting and c.claimed_by is not null and c.claimed_at is distinct from c.was_claimed_at
   group by c.object_id, c.claimed_by) d
  where d.waiting<>0 or d.done<>0 or d.claimed_by is not null;
 end if;
 return null;
end $$;
revoke all on function file_search.sentence_work() from public, anon, authenticated;
drop trigger if exists sentence_work_insert on file_search.chunk_sentence;
drop trigger if exists sentence_work_update on file_search.chunk_sentence;
drop trigger if exists sentence_work_delete on file_search.chunk_sentence;
create trigger sentence_work_insert after insert on file_search.chunk_sentence
 referencing new table as new_rows for each statement execute function file_search.sentence_work();
create trigger sentence_work_update after update on file_search.chunk_sentence
 referencing old table as old_rows new table as new_rows for each statement execute function file_search.sentence_work();
create trigger sentence_work_delete after delete on file_search.chunk_sentence
 referencing old table as old_rows for each statement execute function file_search.sentence_work();

-- Versions: a new version, a version read, retired or brought back changes which of a file's parts wait to be read
-- for connections, so its connections tally is counted again from its parts.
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
 if cardinality(objs)>0 then perform file_search.work_recount_connections(objs, true); end if;
 return null;
end $$;
revoke all on function file_search.version_work() from public, anon, authenticated;
drop trigger if exists version_work_insert on file_search.file_version;
drop trigger if exists version_work_update on file_search.file_version;
drop trigger if exists version_work_delete on file_search.file_version;
create trigger version_work_insert after insert on file_search.file_version
 referencing new table as new_rows for each statement execute function file_search.version_work();
create trigger version_work_update after update on file_search.file_version
 referencing old table as old_rows new table as new_rows for each statement execute function file_search.version_work();
create trigger version_work_delete after delete on file_search.file_version
 referencing old table as old_rows for each statement execute function file_search.version_work();

-- A part whose read failed waits to be read for connections no more, and waits again once that failure is gone. A
-- trigger reads only the transition tables its own event gives, so each event has its own function.
create or replace function file_search.attempt_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 with ch as (
  select coalesce(n.chunk_id, o.chunk_id) as chunk_id,
   (coalesce(n.state='failed',false)::integer-coalesce(o.state='failed',false)::integer) as failed
  from (select * from new_rows) n full join (select * from old_rows) o on o.chunk_id=n.chunk_id)
 insert into file_search.work_change(object_id, kind, waiting)
 select k.object_id, 'connections', -sum(c.failed)::integer
 from ch c join file_search.chunk k on k.chunk_id=c.chunk_id
 where c.failed<>0 and k.object_id is not null and not k.graph_read and not k.superseded and not k.withheld
  and file_search.work_version_ok(k.version_id)
 group by k.object_id having sum(c.failed)<>0;
 return null;
end $$;
create or replace function file_search.attempt_work_insert() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 insert into file_search.work_change(object_id, kind, waiting)
 select k.object_id, 'connections', -count(*)::integer
 from new_rows n join file_search.chunk k on k.chunk_id=n.chunk_id
 where n.state='failed' and k.object_id is not null and not k.graph_read and not k.superseded and not k.withheld
  and file_search.work_version_ok(k.version_id)
 group by k.object_id;
 return null;
end $$;
create or replace function file_search.attempt_work_delete() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 insert into file_search.work_change(object_id, kind, waiting)
 select k.object_id, 'connections', count(*)::integer
 from old_rows o join file_search.chunk k on k.chunk_id=o.chunk_id
 where o.state='failed' and k.object_id is not null and not k.graph_read and not k.superseded and not k.withheld
  and file_search.work_version_ok(k.version_id)
 group by k.object_id;
 return null;
end $$;
revoke all on function file_search.attempt_work(), file_search.attempt_work_insert(), file_search.attempt_work_delete()
 from public, anon, authenticated;
drop trigger if exists attempt_work_insert on file_search.chunk_extraction_attempt;
drop trigger if exists attempt_work_update on file_search.chunk_extraction_attempt;
drop trigger if exists attempt_work_delete on file_search.chunk_extraction_attempt;
create trigger attempt_work_insert after insert on file_search.chunk_extraction_attempt
 referencing new table as new_rows for each statement execute function file_search.attempt_work_insert();
create trigger attempt_work_update after update on file_search.chunk_extraction_attempt
 referencing old table as old_rows new table as new_rows for each statement execute function file_search.attempt_work();
create trigger attempt_work_delete after delete on file_search.chunk_extraction_attempt
 referencing old table as old_rows for each statement execute function file_search.attempt_work_delete();

-- Each part read for connections counts as done in the hour it was saved.
create or replace function file_search.extraction_work() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 insert into file_search.work_change(object_id, kind, done)
 select n.object_id, 'connections', count(*)::integer from new_rows n group by n.object_id;
 return null;
end $$;
revoke all on function file_search.extraction_work() from public, anon, authenticated;
drop trigger if exists extraction_work_insert on file_search.chunk_extraction;
create trigger extraction_work_insert after insert on file_search.chunk_extraction
 referencing new table as new_rows for each statement execute function file_search.extraction_work();

-- Folds the changes into each file's tally, at most 10,000 a run, oldest first, once each is a minute old, through
-- work_change_at alone: with sequential scans on, the planner reads the whole table once most changes are old. What
-- each change did and who claimed it stay for the last hour's counts as one settled row a file, kind and minute, and
-- each claim's latest time a file, kind and computer for ten minutes. Each file whose connections a version's change
-- counted again is counted again now, once the statements beside that count have ended. Settled rows older than an
-- hour are deleted, at most 10,000 a run, through work_change_settled. The schedule runs it each minute. A computer
-- records each vector in a call of its own, so a run folds far more than the hundreds of changes a busy minute makes.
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
 if cardinality(objs)>0 then perform file_search.work_recount_connections(objs); end if;
 with old as (
  delete from file_search.work_change w where w.ctid=any(array(
   select x.ctid from file_search.work_change x where x.settled and x.at<hour order by x.at limit 10000))
  returning 1)
 select count(*) into m from old;
 return n+m;
end $$;
revoke all on function file_search.settle_work() from public, anon, authenticated;

-- How much of file search's work waits, and how much was done in the last hour, in the buckets named, for
-- fabrik_work_status. Files waiting for their text are counted from their versions, through file_version_work_waiting
-- and file_version_work_done. Parts, sentences and parts waiting to be read for connections, in p_graph_buckets, are
-- counted from work_tally and the last hour's work_change, file by file, never from the parts and sentences
-- themselves, which change every minute while vectors are made and were read from disk when the cache was cold. Each
-- count stops at 100,000, with at_least true when it stopped there. A computer holds a claim when it claimed some of a
-- file's parts or sentences in the last ten minutes, and some of them still wait: claimed_by_you for p_actor, and
-- claimed_by_others for anyone else. A count is a number alone, never a file's name. hosted says which of the work the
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
  if k<>'connections' and n>0 then
   you:=exists (select 1 from file_search.work_change c join storage.objects o on o.id=c.object_id and o.bucket_id=any(bk)
    where c.kind=k and c.claimed_by is not null and c.at>=held and c.claimed_by=p_actor);
   other:=exists (select 1 from file_search.work_change c join storage.objects o on o.id=c.object_id and o.bucket_id=any(bk)
    where c.kind=k and c.claimed_by is not null and c.at>=held and c.claimed_by is distinct from p_actor);
  end if;
  t:=jsonb_build_object('waiting',least(n,cap),'files',f,'done_last_hour',least(d,cap),'at_least',n>cap or d>cap);
  if k<>'connections' then t:=t||jsonb_build_object('claimed_by_you',you,'claimed_by_others',other); end if;
  out:=out||jsonb_build_object(k,t);
 end loop;

 return out||jsonb_build_object('hosted',jsonb_build_object('extract',true,'embed',true));
end $$;
revoke all on function file_search.work_counts(text[],text[],uuid) from public, anon, authenticated;

-- Every tally counted again from the rows, with the last hour's done parts, sentences and connections, settled one
-- row a file, kind and minute. Creating the triggers above locked each table against writes until this upgrade ends,
-- so no change falls between the count and the triggers.
delete from file_search.work_change;
delete from file_search.work_tally;
insert into file_search.work_tally(object_id, kind, waiting)
select c.object_id, 'parts', count(*) from file_search.chunk c
where c.object_id is not null and c.state='waiting' and c.attempts<5 and not c.superseded and not c.withheld group by c.object_id;
insert into file_search.work_tally(object_id, kind, waiting)
select s.object_id, 'sentences', count(*) from file_search.chunk_sentence s
where s.state='waiting' and s.attempts<5 and not s.held group by s.object_id;
insert into file_search.work_tally(object_id, kind, waiting)
select w.object_id, 'connections', w.waiting
from file_search.work_connections(array(select distinct c.object_id from file_search.chunk c
 where c.object_id is not null and not c.graph_read and not c.superseded and not c.withheld)) w where w.waiting>0;
insert into file_search.work_change(at, object_id, kind, done, settled)
select date_trunc('minute', c.embedded_at), c.object_id, 'parts', count(*), true from file_search.chunk c
where c.object_id is not null and c.state='embedded' and c.embedded_at>=clock_timestamp()-interval '1 hour' group by 1, 2;
insert into file_search.work_change(at, object_id, kind, done, settled)
select date_trunc('minute', s.embedded_at), s.object_id, 'sentences', count(*), true from file_search.chunk_sentence s
where s.state='embedded' and s.embedded_at>=clock_timestamp()-interval '1 hour' group by 1, 2;
insert into file_search.work_change(at, object_id, kind, done, settled)
select date_trunc('minute', e.saved_at), e.object_id, 'connections', count(*), true from file_search.chunk_extraction e
where e.saved_at>=clock_timestamp()-interval '1 hour' group by 1, 2;

-- The schedule, as schedule.sql sets it: each minute, the changes folded into their tallies.
do $s$ begin
 if to_regnamespace('cron') is not null then
  perform cron.schedule('file-search-tally', '* * * * *', 'select file_search.settle_work()');
 end if;
end $s$;

insert into file_search.schema_upgrade(id) values ('0020-work-tally') on conflict (id) do nothing;
