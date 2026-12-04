-- 0013-chunks-by-structure
-- base: 2c8df6a
-- file-search-worker now cuts text at line ends, then sentence ends, then spaces, and never between the two halves of
-- a character such as an emoji, which Postgres refused, failing the whole file. It chunks a WhatsApp chat's day by runs
-- of whole messages, without their message ids. Each file version now records the chunker that read it: 1 before this
-- upgrade, 2 after. Once, when this upgrade is first applied, each file's current content that failed, or whose chunks
-- hold a WhatsApp message id, loses its chunks and sections and waits to be read again. The same column is in
-- file-search.sql. Safe to run twice. Run as postgres.

alter table file_search.file_version add column if not exists chunker smallint not null default 1;
alter table file_search.file_version alter column chunker set default 2;

-- The view takes the new column, as a new build's does.
create or replace view file_search.claimable_file with (security_invoker=true) as
 select w.* from file_search.file_version w
 where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at);
revoke all on file_search.claimable_file from public, anon, authenticated;

do $$
declare v uuid[];
begin
 if exists(select 1 from file_search.schema_upgrade where id='0013-chunks-by-structure') then return; end if;
 select coalesce(array_agg(f.version_id), '{}') into v from file_search.file_version f
 join storage.objects o on o.id=f.object_id and f.content_tag=coalesce(o.metadata->>'eTag', o.updated_at::text)
 where f.chunker=1 and (f.state='failed'
  or (f.state='extracted' and exists(select 1 from file_search.chunk c where c.version_id=f.version_id and c.body like '%<!-- wa:%')));
 delete from file_search.chunk where version_id=any(v);
 delete from file_search.section where version_id=any(v);
 perform file_search.delete_unsupported();
 update file_search.file_version set state='waiting', chunker=2, attempts=0, last_attempt_at=null, error=null, finished_at=null
 where version_id=any(v);
end $$;

insert into file_search.schema_upgrade(id) values ('0013-chunks-by-structure') on conflict (id) do nothing;
