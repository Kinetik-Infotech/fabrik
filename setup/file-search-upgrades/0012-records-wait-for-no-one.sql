-- 0012-records-wait-for-no-one
-- base: 3780cb9
-- 0011-embed-on-the-device made the worker's embed job wait an hour before it takes a chunk, so a person's computer
-- has the hour first. No computer makes a record's vectors, so a record's chunk waited that hour for no one. The worker
-- now takes a record's chunk as soon as its text is taken, and a file's chunk after the hour, as before. The same text
-- is in file-search.sql. Safe to run twice. Run as postgres.

create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;

create or replace function file_search.claim_chunks(p_limit integer, p_call bigint default null)
returns table(chunk_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with picked as materialized (
  select w.chunk_id from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
  where w.state='waiting' and w.attempts<5 and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and v.state not in ('retired','purged')
   and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait())
  order by w.chunk_id limit greatest(1, least(p_limit, 50)) for update of w skip locked for share of v skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.version_id, c.object_id, c.record_id, c.body),
 noted as (
  insert into file_search.worker_claim(call_id, version_id, chunk_id, object_id, record_id)
  select p_call, c.version_id, c.chunk_id, c.object_id, c.record_id from claimed c where p_call is not null)
 select c.chunk_id, c.body from claimed c
$$;
revoke all on function file_search.claim_chunks(integer,bigint) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0012-records-wait-for-no-one') on conflict (id) do nothing;
