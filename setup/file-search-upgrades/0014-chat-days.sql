-- 0014-chat-days
-- base: 9045e63

alter table file_search.file_version alter column chunker set default 3;

do $$
declare v uuid[];
begin
 if exists(select 1 from file_search.schema_upgrade where id='0014-chat-days') then return; end if;
 select coalesce(array_agg(f.version_id), '{}') into v from file_search.file_version f
 join storage.objects o on o.id=f.object_id and f.content_tag=coalesce(o.metadata->>'eTag', o.updated_at::text)
 where f.chunker=2 and f.state='extracted'
  and exists(select 1 from file_search.section s where s.version_id=f.version_id
   and s.body ~ '(^|\n)## \d{4}-\d{2}-\d{2}[ \t]*\n.*\n## \d{4}-\d{2}-\d{2}[ \t]*(\n|$)');
 delete from file_search.chunk where version_id=any(v);
 delete from file_search.section where version_id=any(v);
 perform file_search.delete_unsupported();
 update file_search.file_version set state='waiting', chunker=3, attempts=0, last_attempt_at=null, error=null, finished_at=null
 where version_id=any(v);
end $$;

insert into file_search.schema_upgrade(id) values ('0014-chat-days') on conflict (id) do nothing;
