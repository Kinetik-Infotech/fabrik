-- 0030-restore-during-a-read
-- base: b55a37c
-- redeploy: none
-- A file's content may go back to an older version while the newer version's read is being saved. drop_replaced
-- deleted the older version's chunks first and retired it after. queue_object then restored the older version as read,
-- from a snapshot that still held its chunks. drop_replaced had deleted them, and the backlog later deleted the newer
-- version's text too. The file held no text to search until its content changed again.
--
-- drop_replaced now locks the older versions before it deletes, so a restore waits for it. A version restored as read
-- with no chunks is set waiting, and read again.
--
-- This upgrade replaces drop_replaced alone, and repairs nothing. Each version the race left without text went on
-- replaced_backlog when it was restored, and the backlog's next run sets it waiting. The same text is in
-- file-search.sql. Safe to run twice. Run as the postgres login.

-- Deletes the text of each version a newer one replaced, once the newer one is read. p_version_id is the version just
-- read: extracted, no_text or unsupported. Every earlier version of its file or record, by queued_at, that is not
-- purged loses its chunks and sections. Its sentences, graph sources and extraction rows go with the chunks, through
-- their on delete cascade. The entities and relations that lost their last source are deleted, found from the sources
-- the delete took.
--
-- Each earlier version stays as the record that it was indexed, retired with the reason. A version read in any other
-- state, or after its file's content changed again, deletes nothing: only the file's current content replaces the
-- others. A deleted file's text stays until purged, since no newer version of it is read. A copy of a connected system, a Parquet file under sources/,
-- keeps every version's text. settle_rows reads a row's earlier copies when a later copy is deleted.
--
-- It locks the earlier versions before it deletes, so a content that comes back meanwhile waits for it, and is restored
-- after it. Restored as read, its text gone, that version is on replaced_backlog, and drop_replaced sets it waiting to be
-- read again.
--
-- record_file_text calls it, and so does drop_replaced_backlog for the versions replaced before upgrade
-- 0028-drop-replaced. Returns how many chunks it deleted.
create or replace function file_search.drop_replaced(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; older uuid[]; ents uuid[]; rels uuid[]; n integer;
begin
 select * into f from file_search.file_version where version_id=p_version_id;
 if f.version_id is null or f.state not in ('extracted','no_text','unsupported') then return 0; end if;
 if f.object_id is not null and starts_with(f.name, 'sources/') and lower(f.name) like '%.parquet' then return 0; end if;
 if f.object_id is not null and not exists(select 1 from storage.objects o
  where o.id=f.object_id and coalesce(o.metadata->>'eTag', o.updated_at::text)=f.content_tag) then return 0; end if;
 -- A version restored as read while another run deleted its text holds none: it waits to be read again.
 if f.state='extracted' and not exists(select 1 from file_search.chunk c where c.version_id=f.version_id) then
  delete from file_search.section where version_id=f.version_id;
  update file_search.file_version set state='waiting', attempts=0, last_attempt_at=null, error=null, finished_at=null
  where version_id=f.version_id and state='extracted';
  return 0;
 end if;
 if f.object_id is not null then
  older:=array(select v.version_id from file_search.file_version v
   where v.object_id=f.object_id and v.queued_at<f.queued_at and v.state<>'purged' order by v.version_id for update);
 else
  older:=array(select v.version_id from file_search.file_version v
   where v.record_id=f.record_id and v.queued_at<f.queued_at and v.state<>'purged' order by v.version_id for update);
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

revoke all on function file_search.drop_replaced(uuid) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0030-restore-during-a-read') on conflict (id) do nothing;
