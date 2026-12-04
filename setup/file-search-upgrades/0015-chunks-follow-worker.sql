-- 0015-chunks-follow-worker
-- base: 09cbd9b
-- An update applies its upgrades before it deploys the new file-search-worker, so the files 0013 and 0014 queued could
-- be read again by the old worker and recorded as read by the new chunker. Now the database re-queues nothing itself.
-- current_chunker() names the chunker the worker must have, 4. The worker calls requeue_stale with its own chunker
-- before it takes files, and only a worker at least that new re-queues: each file's current content that a chat chunker
-- read wrongly (a chunk holding a WhatsApp message id, or a section holding more than one day line) waits to be read
-- again, and every other file read by an older chunker is marked as read by the current one. record_file_text records
-- the chunker the worker names, and has_work calls the worker while any file waits for that check. The same text is
-- in file-search.sql. Safe to run twice. Run as postgres.

alter table file_search.file_version alter column chunker set default 4;
drop function if exists file_search.record_file_text(uuid,text,jsonb,text,jsonb);

-- The chunker the deployed file-search-worker must have before it re-reads files an older one chunked. Each upgrade that
-- changes how text is chunked raises it, and the worker's own CHUNKER in text.ts with it.
create or replace function file_search.current_chunker() returns smallint
language sql immutable set search_path=pg_catalog as $$ select 4::smallint $$;
revoke all on function file_search.current_chunker() from public, anon, authenticated;

create index if not exists file_version_chunker on file_search.file_version(chunker) where state='extracted';

-- Called by file-search-worker with its own chunker before it takes files. A worker older than current_chunker() does
-- nothing, so an upgrade applied before the new worker is deployed queues nothing for the old one to read. Each file
-- version read by an older chunker either waits to be read again, when it is a file's current content and a chat its
-- chunker read wrongly (a chunk holding a WhatsApp message id, or a section holding more than one day line), or is
-- marked as read by the current chunker. Returns how many wait again.
create or replace function file_search.requeue_stale(p_chunker smallint) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare cur smallint:=file_search.current_chunker(); v uuid[];
begin
 if p_chunker is null or p_chunker<cur or not pg_try_advisory_xact_lock(hashtext('file_search.requeue_stale')) then return 0; end if;
 select coalesce(array_agg(f.version_id), '{}') into v from file_search.file_version f
 join storage.objects o on o.id=f.object_id and f.content_tag=coalesce(o.metadata->>'eTag', o.updated_at::text)
 where f.state='extracted' and f.chunker<cur
  and (exists(select 1 from file_search.chunk c where c.version_id=f.version_id and c.body like '%<!-- wa:%')
   or exists(select 1 from file_search.section s where s.version_id=f.version_id
    and s.body ~ '(^|\n)## \d{4}-\d{2}-\d{2}[ \t]*\n.*\n## \d{4}-\d{2}-\d{2}[ \t]*(\n|$)'));
 delete from file_search.chunk where version_id=any(v);
 delete from file_search.section where version_id=any(v);
 if cardinality(v)>0 then perform file_search.delete_unsupported(); end if;
 update file_search.file_version set state='waiting', chunker=cur, attempts=0, last_attempt_at=null, error=null, finished_at=null
 where version_id=any(v);
 update file_search.file_version set chunker=cur where state='extracted' and chunker<cur;
 return cardinality(v);
end $$;
revoke all on function file_search.requeue_stale(smallint) from public, anon, authenticated;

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
 return n;
end $$;
revoke all on function file_search.record_file_text(uuid,text,jsonb,text,jsonb,smallint) from public, anon, authenticated;

create or replace function file_search.has_work(p_job text) returns boolean
language sql stable set search_path=pg_catalog as $$
 select case p_job
  when 'extract' then exists(select 1 from file_search.claimable_file)
   or exists(select 1 from file_search.file_version where state='extracted' and chunker<file_search.current_chunker())
  when 'embed' then exists(select 1 from file_search.claimable_chunk) or exists(select 1 from file_search.claimable_sentence)
  when 'graph' then exists(select 1 from file_search.claimable_entity)
  else false end
$$;
revoke all on function file_search.has_work(text) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0015-chunks-follow-worker') on conflict (id) do nothing;
