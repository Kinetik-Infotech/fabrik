-- 0028-drop-replaced
-- base: f9a5d70
-- redeploy: none
-- Deletes a replaced version's text once the newer version is read. Each new content of a file gets a version of its
-- own, and so does each saved version of a record. Search reads only the latest. The older versions kept their chunks,
-- sections, sentences and graph sources for good. A session file, copied after every turn, holds hundreds of them.
--
-- record_file_text now calls drop_replaced once a version is read as extracted, no_text or unsupported. It deletes the
-- chunks and sections of every earlier version of the same file or record. Their sentences, graph sources and
-- extraction rows go with them, and so do the entities and relations that lost their last source. Each earlier version
-- stays, retired with its reason.
--
-- A failed version leaves the older ones as they are. So does a version read after its file's content changed again,
-- as when an earlier content came back while it waited. A deleted file's text stays until purged. A copy of a connected
-- system, a Parquet file under sources/, keeps every version's text. settle_rows reads a row's earlier copies when a
-- later copy is deleted.
--
-- In queue_object and index_bucket, a retired or failed version whose content comes back is queued again now. It is
-- then the file's latest version, and with no chunks it waits to be read again.
--
-- This upgrade fills replaced_backlog with the latest read version of each file and record whose earlier versions
-- still hold chunks or sections. dispatch deletes the text behind 50 of them each minute until the list is empty.
-- Neither runs vacuum full: the project reuses the freed space for its own writes. The same text is in
-- file-search.sql. Safe to run twice. Run as the postgres login.

create or replace function file_search.drop_replaced(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; older uuid[]; ents uuid[]; rels uuid[]; n integer;
begin
 select * into f from file_search.file_version where version_id=p_version_id;
 if f.version_id is null or f.state not in ('extracted','no_text','unsupported') then return 0; end if;
 if f.object_id is not null and starts_with(f.name, 'sources/') and lower(f.name) like '%.parquet' then return 0; end if;
 if f.object_id is not null and not exists(select 1 from storage.objects o
  where o.id=f.object_id and coalesce(o.metadata->>'eTag', o.updated_at::text)=f.content_tag) then return 0; end if;
 if f.object_id is not null then
  older:=array(select v.version_id from file_search.file_version v
   where v.object_id=f.object_id and v.queued_at<f.queued_at and v.state<>'purged');
 else
  older:=array(select v.version_id from file_search.file_version v
   where v.record_id=f.record_id and v.queued_at<f.queued_at and v.state<>'purged');
 end if;
 if cardinality(older)=0 then return 0; end if;
 ents:=array(select distinct s.entity_id from file_search.chunk c join file_search.entity_source s on s.chunk_id=c.chunk_id
  where c.version_id=any(older));
 rels:=array(select distinct s.relation_id from file_search.chunk c join file_search.relation_source s on s.chunk_id=c.chunk_id
  where c.version_id=any(older));
 delete from file_search.chunk where version_id=any(older);
 get diagnostics n=row_count;
 delete from file_search.relation r where r.relation_id=any(rels)
  and not exists(select 1 from file_search.relation_source s where s.relation_id=r.relation_id);
 delete from file_search.entity e where e.entity_id=any(ents)
  and not exists(select 1 from file_search.entity_source s where s.entity_id=e.entity_id);
 delete from file_search.section where version_id=any(older);
 update file_search.file_version set state='retired', finished_at=clock_timestamp(), body=null,
  error=case when f.object_id is not null then 'A newer content replaced it' else 'A newer version of the record replaced it' end
 where version_id=any(older) and state<>'retired' and queued_at<f.queued_at;
 return n;
end $$;

create table if not exists file_search.replaced_backlog (
 version_id uuid primary key references file_search.file_version(version_id) on delete cascade
);
revoke all on file_search.replaced_backlog from public, anon, authenticated;

create or replace function file_search.drop_replaced_backlog(p_limit integer) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare b uuid; n integer:=0;
begin
 for b in select r.version_id from file_search.replaced_backlog r order by r.version_id limit greatest(p_limit, 0)
  for update skip locked loop
  n:=n+file_search.drop_replaced(b);
  delete from file_search.replaced_backlog where version_id=b;
 end loop;
 return n;
end $$;
revoke all on function file_search.drop_replaced(uuid), file_search.drop_replaced_backlog(integer) from public, anon, authenticated;

create or replace function file_search.record_file_text(p_version_id uuid, p_state text, p_chunks jsonb, p_error text, p_sections jsonb default null,
 p_chunker smallint default null)
returns integer language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; n integer:=0;
begin
 if p_state='extracted' and p_sections is null then
  raise exception 'Extracted text needs its sections: redeploy file-search-worker' using errcode='22023';
 end if;
 select * into f from file_search.file_version where version_id=p_version_id for update;
 update file_search.worker_claim set recorded_at=clock_timestamp()
 where claim_id=(select k.claim_id from file_search.worker_claim k
  where k.version_id=p_version_id and k.chunk_id is null and k.recorded_at is null order by k.claimed_at desc limit 1);
 if f.version_id is null or f.state<>'waiting' then return 0; end if;
 if p_state not in ('extracted','no_text','unsupported','failed') then raise exception 'Unknown file state %', p_state using errcode='22023'; end if;
 if p_state='failed' then
  update file_search.file_version set error=left(p_error, 2000),
   state=case when attempts>=5 then 'failed' else 'waiting' end,
   finished_at=case when attempts>=5 then clock_timestamp() end
  where version_id=p_version_id;
  return 0;
 end if;
 if p_state='extracted' then
  insert into file_search.section(version_id, object_id, record_id, ordinal, place, body)
  select p_version_id, f.object_id, f.record_id, (x->>'ordinal')::integer, x->>'place', x->>'body'
  from jsonb_array_elements(coalesce(p_sections, '[]'::jsonb)) x;
  insert into file_search.chunk(version_id, object_id, record_id, ordinal, place, body, section_ordinal)
  select p_version_id, f.object_id, f.record_id, (x->>'ordinal')::integer, x->>'place', x->>'body', (x->>'section')::integer
  from jsonb_array_elements(coalesce(p_chunks, '[]'::jsonb)) x;
  get diagnostics n=row_count;
  perform file_search.split_sentences(p_version_id);
 end if;
 -- A file that is not read says why, in words its owner can act on.
 update file_search.file_version set state=case when p_state='extracted' and n=0 then 'no_text' else p_state end,
  error=case when p_state='unsupported' then 'fabrik reads PDF, .xlsx, .xls, .ods, .docx, Markdown and plain text files. Save this file as one of those.'
   when p_state='no_text' or n=0 then 'This file has no text to read, such as a scanned document.' end,
  finished_at=clock_timestamp(), body=null,
  chunker=case when p_state='extracted' then coalesce(p_chunker, file_search.current_chunker()) else chunker end
 where version_id=p_version_id;
 perform file_search.drop_replaced(p_version_id);
 return n;
end $$;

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
  state=case when exists(select 1 from file_search.chunk c where c.version_id=file_version.version_id) then 'extracted' else 'waiting' end,
  attempts=0, error=null, finished_at=null, queued_at=clock_timestamp()
 where file_version.state in ('retired','failed');
 perform file_search.chunks_follow_content(new.id, coalesce(new.metadata->>'eTag', new.updated_at::text));
 return new;
end $$;

create or replace function file_search.index_bucket(p_bucket text) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 insert into file_search.indexed_bucket(bucket_id) values (p_bucket) on conflict (bucket_id) do nothing;
 insert into file_search.file_version(object_id, content_tag, bucket_id, name)
 select o.id, coalesce(o.metadata->>'eTag', o.updated_at::text), o.bucket_id, o.name from storage.objects o
 where o.bucket_id=p_bucket and o.metadata is not null
 on conflict (object_id, content_tag) do update set
  state=case when exists(select 1 from file_search.chunk c where c.version_id=file_version.version_id) then 'extracted' else 'waiting' end,
  attempts=0, error=null, finished_at=null, queued_at=clock_timestamp()
 where file_version.state in ('retired','failed');
 get diagnostics n=row_count;
 return n;
end $$;

create or replace function file_search.dispatch() returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare address text; secret text; calls integer:=0;
begin
 perform file_search.record_worker_answers();
 perform file_search.expire_exhausted();
 perform file_search.drop_replaced_backlog(50);
 select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
 select decrypted_secret into secret from vault.decrypted_secrets where name='file_search_worker_secret';
 if address is null or secret is null then raise exception 'Run schedule.sql first: the project address or worker secret is missing from Vault' using errcode='55000'; end if;
 if file_search.has_work('extract') and not file_search.job_running('extract') then
  perform file_search.call_worker('extract');
  calls:=calls+1;
 end if;
 if file_search.has_work('embed') and not file_search.job_running('embed') then
  perform file_search.call_worker('embed');
  calls:=calls+1;
 end if;
 if file_search.has_work('graph') and not file_search.job_running('graph') then
  perform file_search.call_worker('graph');
  calls:=calls+1;
 end if;
 return calls;
end $$;
revoke all on function file_search.record_file_text(uuid,text,jsonb,text,jsonb,smallint), file_search.queue_object(), file_search.index_bucket(text), file_search.dispatch() from public, anon, authenticated;

-- The latest read version of each file and record whose earlier versions still hold chunks or sections, listed once.
-- A copy of a connected system keeps its versions' text, so none is listed.
insert into file_search.replaced_backlog(version_id)
select l.version_id from (select distinct on (v.object_id) v.version_id, v.object_id, v.queued_at from file_search.file_version v
  where v.object_id is not null and v.state in ('extracted','no_text','unsupported')
   and not (starts_with(v.name, 'sources/') and lower(v.name) like '%.parquet') order by v.object_id, v.queued_at desc) l
where exists(select 1 from file_search.file_version o where o.object_id=l.object_id and o.queued_at<l.queued_at and o.state<>'purged'
 and (exists(select 1 from file_search.chunk c where c.version_id=o.version_id)
  or exists(select 1 from file_search.section s where s.version_id=o.version_id)))
union all
select l.version_id from (select distinct on (v.record_id) v.version_id, v.record_id, v.queued_at from file_search.file_version v
  where v.record_id is not null and v.state in ('extracted','no_text','unsupported') order by v.record_id, v.queued_at desc) l
where exists(select 1 from file_search.file_version o where o.record_id=l.record_id and o.queued_at<l.queued_at and o.state<>'purged'
 and (exists(select 1 from file_search.chunk c where c.version_id=o.version_id)
  or exists(select 1 from file_search.section s where s.version_id=o.version_id)))
on conflict (version_id) do nothing;

insert into file_search.schema_upgrade(id) values ('0028-drop-replaced') on conflict (id) do nothing;
