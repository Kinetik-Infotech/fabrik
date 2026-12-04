-- 0016-skip-copies
-- base: 19faf44
-- File search no longer queues a copy of a connected system, a Parquet file under sources/ in a scope's files.
-- query_copies reads those by their fields. Before, each copy was queued, could not be read, and was listed as
-- unreadable. Once, when this upgrade is first applied, every version of a Parquet file under sources/ is retired, so it
-- leaves the unreadable list. Any other file under sources/ is searched as before. A Parquet file moved into sources/
-- has its versions retired. The same check is in
-- file-search.sql. Safe to run twice. Run as postgres.

-- A file in an indexed bucket is queued once its content has landed, once per content.
-- A move keeps the file's id and content, so it is not queued again; search reads its name live.
-- A copy of a connected system, a Parquet file under sources/, is not queued: query_copies reads it.
-- A deleted file, or one moved out of the indexed buckets or into sources/ as Parquet, has its versions retired. A retired
-- or failed version whose content comes back is restored: extracted if its chunks remain, else
-- waiting, with its attempts reset. Only the file's current content's chunks wait for their vectors.
create or replace function file_search.queue_object() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='UPDATE' then
  update file_search.file_version set bucket_id=new.bucket_id, name=new.name
  where object_id=new.id and (bucket_id is distinct from new.bucket_id or name is distinct from new.name);
 end if;
 if tg_op='DELETE' then
  update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='The file was deleted'
  where object_id=old.id and state not in ('retired','purged');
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
   update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='A copy of a connected system is read with query_copies'
   where object_id=new.id and state not in ('retired','purged');
  end if;
  return new;
 end if;
 if new.metadata is null then return new; end if;
 insert into file_search.file_version(object_id, content_tag, bucket_id, name)
 values (new.id, coalesce(new.metadata->>'eTag', new.updated_at::text), new.bucket_id, new.name)
 on conflict (object_id, content_tag) do update set
  state=case when exists(select 1 from file_search.chunk c where c.version_id=file_version.version_id) then 'extracted' else 'waiting' end,
  attempts=0, error=null, finished_at=null
 where file_version.state in ('retired','failed');
 perform file_search.chunks_follow_content(new.id, coalesce(new.metadata->>'eTag', new.updated_at::text));
 return new;
end $$;
revoke all on function file_search.queue_object() from public, anon, authenticated;

do $$
begin
 if exists(select 1 from file_search.schema_upgrade where id='0016-skip-copies') then return; end if;
 update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='A copy of a connected system is read with query_copies'
 where starts_with(name, 'sources/') and lower(name) like '%.parquet' and state not in ('retired','purged');
end $$;

insert into file_search.schema_upgrade(id) values ('0016-skip-copies') on conflict (id) do nothing;
