-- 0029-current-content-first
-- base: 2cfc2ec
-- redeploy: none
-- A file's current content is its newest version. A file's content may go back to an earlier one. queue_object then
-- restored that content's version, but moved it to the top only when it was retired or failed. A restored version that
-- was still extracted kept its old place, below the content that had replaced it. Search then read the stale version as
-- the file's latest, and drop_replaced deleted nothing for the file.
--
-- In queue_object and index_bucket, a version whose content comes back is now queued again in two cases: it is retired
-- or failed, or a newer version of the same file exists. A retired or failed one is extracted if its chunks remain,
-- else waiting, with its attempts reset. Any other state stays. One that is extracted, with no text or unsupported goes
-- on replaced_backlog, so dispatch deletes the other versions' text within a minute. A waiting one is read again, and
-- its read deletes them.
--
-- This upgrade finds each file whose current content in storage.objects sits below a newer version of the same file.
-- It moves that content's version to the top, and lists it on replaced_backlog the same way. A copy of a connected
-- system, a Parquet file under sources/, is left out. The same text is in file-search.sql. Safe to run twice. Run as the
-- postgres login.

create or replace function file_search.queue_object() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare restored uuid; restored_state text;
begin
 if tg_op='UPDATE' then
  update file_search.file_version set bucket_id=new.bucket_id, name=new.name
  where object_id=new.id and (bucket_id is distinct from new.bucket_id or name is distinct from new.name);
 end if;
 if tg_op='DELETE' then
  update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='The file was deleted'
  where object_id=old.id and state not in ('retired','purged');
  if starts_with(old.name, 'sources/') and lower(old.name) like '%.parquet' then
   perform file_search.settle_rows(old.bucket_id, old.id);
  end if;
  return old;
 end if;
 if not exists(select 1 from file_search.indexed_bucket where bucket_id=new.bucket_id) then
  if tg_op='UPDATE' then
   update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='The file left the indexed buckets'
   where object_id=new.id and state not in ('retired','purged');
  end if;
  return new;
 end if;
 if starts_with(new.name, 'sources/') and lower(new.name) like '%.parquet' then
  if tg_op='UPDATE' then
   update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='A copy of a connected system is read by its rows'
   where object_id=new.id and state not in ('retired','purged')
    and (content_tag<>coalesce(new.metadata->>'eTag', new.updated_at::text)
     or not exists (select 1 from file_search.chunk c where c.version_id=file_version.version_id and c.row_key is not null));
   if found then perform file_search.settle_rows(new.bucket_id, new.id); end if;
  end if;
  return new;
 end if;
 if new.metadata is null then return new; end if;
 insert into file_search.file_version(object_id, content_tag, bucket_id, name)
 values (new.id, coalesce(new.metadata->>'eTag', new.updated_at::text), new.bucket_id, new.name)
 on conflict (object_id, content_tag) do update set
  state=case when file_version.state not in ('retired','failed') then file_version.state
   when exists(select 1 from file_search.chunk c where c.version_id=file_version.version_id) then 'extracted' else 'waiting' end,
  attempts=case when file_version.state in ('retired','failed') then 0 else file_version.attempts end,
  error=case when file_version.state in ('retired','failed') then null else file_version.error end,
  finished_at=case when file_version.state in ('retired','failed') then null else file_version.finished_at end,
  queued_at=clock_timestamp()
 where file_version.state in ('retired','failed') or exists(select 1 from file_search.file_version later
  where later.object_id=file_version.object_id and later.queued_at>file_version.queued_at)
 returning version_id, state into restored, restored_state;
 if restored_state in ('extracted','no_text','unsupported') then
  insert into file_search.replaced_backlog(version_id) values (restored) on conflict (version_id) do nothing;
 end if;
 perform file_search.chunks_follow_content(new.id, coalesce(new.metadata->>'eTag', new.updated_at::text));
 return new;
end $$;

create or replace function file_search.index_bucket(p_bucket text) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 insert into file_search.indexed_bucket(bucket_id) values (p_bucket) on conflict (bucket_id) do nothing;
 with queued as (
  insert into file_search.file_version(object_id, content_tag, bucket_id, name)
  select o.id, coalesce(o.metadata->>'eTag', o.updated_at::text), o.bucket_id, o.name from storage.objects o
  where o.bucket_id=p_bucket and o.metadata is not null
  on conflict (object_id, content_tag) do update set
   state=case when file_version.state not in ('retired','failed') then file_version.state
    when exists(select 1 from file_search.chunk c where c.version_id=file_version.version_id) then 'extracted' else 'waiting' end,
   attempts=case when file_version.state in ('retired','failed') then 0 else file_version.attempts end,
   error=case when file_version.state in ('retired','failed') then null else file_version.error end,
   finished_at=case when file_version.state in ('retired','failed') then null else file_version.finished_at end,
   queued_at=clock_timestamp()
  where file_version.state in ('retired','failed') or exists(select 1 from file_search.file_version later
   where later.object_id=file_version.object_id and later.queued_at>file_version.queued_at)
  returning version_id, state, name),
 listed as (
  insert into file_search.replaced_backlog(version_id)
  select q.version_id from queued q
  where q.state in ('extracted','no_text','unsupported') and not (starts_with(q.name, 'sources/') and lower(q.name) like '%.parquet')
  on conflict (version_id) do nothing)
 select count(*) into n from queued;
 return n;
end $$;

revoke all on function file_search.queue_object(), file_search.index_bucket(text) from public, anon, authenticated;

-- Each file's current content whose version sits below a newer one is queued now, and listed when it was read.
with moved as (
 update file_search.file_version v set queued_at=clock_timestamp()
 from storage.objects o
 where o.id=v.object_id and coalesce(o.metadata->>'eTag', o.updated_at::text)=v.content_tag and v.state not in ('retired','purged')
  and not (starts_with(v.name, 'sources/') and lower(v.name) like '%.parquet')
  and exists(select 1 from file_search.file_version later where later.object_id=v.object_id and later.queued_at>v.queued_at)
 returning v.version_id, v.state)
insert into file_search.replaced_backlog(version_id)
select m.version_id from moved m where m.state in ('extracted','no_text','unsupported')
on conflict (version_id) do nothing;

insert into file_search.schema_upgrade(id) values ('0029-current-content-first') on conflict (id) do nothing;
