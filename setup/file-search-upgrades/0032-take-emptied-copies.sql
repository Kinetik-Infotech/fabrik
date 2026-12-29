-- 0032-take-emptied-copies
-- base: 616c20c
-- redeploy: none

create or replace function file_search.take_rows(p_bucket text, p_name text, p_source text, p_object text, p_sections jsonb, p_chunks jsonb)
returns jsonb language plpgsql volatile set search_path=pg_catalog as $$
declare obj uuid; tag text; v file_search.file_version; n integer; reused integer;
begin
 if coalesce(btrim(p_source), '')='' or coalesce(btrim(p_object), '')='' then
  raise exception 'A copy''s rows name their source and object' using errcode='22023'; end if;
 if not (starts_with(coalesce(p_name, ''), 'sources/') and lower(p_name) like '%.parquet') then
  raise exception 'take_rows records a copy of a connected system, a Parquet file under sources/' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_sections, 'null'))<>'array' or jsonb_typeof(coalesce(p_chunks, 'null'))<>'array' then
  raise exception 'A copy''s sections and chunks are lists' using errcode='22023'; end if;
 if not exists (select 1 from file_search.indexed_bucket b where b.bucket_id=p_bucket) then
  raise exception 'The bucket % is not indexed', p_bucket using errcode='22023'; end if;
 select o.id, coalesce(o.metadata->>'eTag', o.updated_at::text) into obj, tag from storage.objects o
 where o.bucket_id=p_bucket and o.name=p_name order by o.created_at desc limit 1;
 if obj is null then raise exception 'No file "%" in the bucket %', p_name, p_bucket using errcode='22023'; end if;
 select * into v from file_search.file_version f where f.object_id=obj and f.content_tag=tag for update;
 if v.version_id is not null then
  if v.state='purged' then
   raise exception 'This copy''s text was recorded before and is gone: store the copy again' using errcode='55000'; end if;
  if exists (select 1 from file_search.chunk c where c.version_id=v.version_id) then
   if v.state<>'extracted' then
    update file_search.file_version set state='extracted', error=null, finished_at=clock_timestamp() where version_id=v.version_id;
    perform file_search.settle_rows(p_bucket, obj);
   end if;
   return jsonb_build_object('version_id', v.version_id, 'chunks', (select count(*) from file_search.chunk c where c.version_id=v.version_id),
    'reused', 0, 'taken_before', true);
  end if;
  delete from file_search.section where version_id=v.version_id;
  update file_search.file_version set state='extracted', error=null, finished_at=clock_timestamp(), chunker=file_search.current_chunker()
  where version_id=v.version_id returning * into v;
 else
  insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at, chunker)
  values (obj, tag, p_bucket, p_name, 'extracted', clock_timestamp(), file_search.current_chunker()) returning * into v;
 end if;
 insert into file_search.section(version_id, object_id, ordinal, place, body)
 select v.version_id, obj, (x->>'ordinal')::integer, x->>'place', x->>'body' from jsonb_array_elements(p_sections) x;
 insert into file_search.chunk(version_id, object_id, ordinal, place, body, section_ordinal, row_source, row_object, row_key, body_hash)
 select v.version_id, obj, (x->>'ordinal')::integer, x->>'place', x->>'body', (x->>'section')::integer, p_source, p_object,
  nullif(x->>'row_key', ''), coalesce(nullif(x->>'body_hash', ''), encode(sha256(convert_to(x->>'body', 'UTF8')), 'hex'))
 from jsonb_array_elements(p_chunks) x;
 get diagnostics n=row_count;
 update file_search.chunk c set embedding=o.embedding, state='embedded', embedded_at=clock_timestamp(), error=null
 from file_search.chunk o join file_search.file_version f on f.version_id=o.version_id and f.bucket_id=p_bucket
 where c.version_id=v.version_id and c.row_key is not null and o.row_source=c.row_source and o.row_object=c.row_object
  and o.row_key=c.row_key and o.body_hash=c.body_hash and o.version_id<>v.version_id and o.state='embedded' and o.embedding is not null;
 get diagnostics reused=row_count;
 perform file_search.split_sentences(v.version_id);
 update file_search.chunk_sentence s set embedding=e.embedding, state='embedded', embedded_at=clock_timestamp(), error=null
 from file_search.chunk c, file_search.chunk o, file_search.file_version f, file_search.chunk_sentence e
 where c.version_id=v.version_id and s.chunk_id=c.chunk_id and s.state='waiting' and c.state='embedded'
  and o.row_source=c.row_source and o.row_object=c.row_object and o.row_key=c.row_key and o.body_hash=c.body_hash
  and o.version_id<>v.version_id and f.version_id=o.version_id and f.bucket_id=p_bucket
  and e.chunk_id=o.chunk_id and e.body=s.body and e.state='embedded' and e.embedding is not null;
 perform file_search.settle_rows(p_bucket, obj);
 return jsonb_build_object('version_id', v.version_id, 'chunks', n, 'reused', reused);
end $$;
revoke all on function file_search.take_rows(text,text,text,text,jsonb,jsonb) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0032-take-emptied-copies') on conflict (id) do nothing;
