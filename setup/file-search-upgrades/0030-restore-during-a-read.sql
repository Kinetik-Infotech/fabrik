-- 0030-restore-during-a-read
-- base: b55a37c
-- redeploy: none

create or replace function file_search.drop_replaced(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; older uuid[]; ents uuid[]; rels uuid[]; n integer;
begin
 select * into f from file_search.file_version where version_id=p_version_id;
 if f.version_id is null or f.state not in ('extracted','no_text','unsupported') then return 0; end if;
 if f.object_id is not null and starts_with(f.name, 'sources/') and lower(f.name) like '%.parquet' then return 0; end if;
 if f.object_id is not null and not exists(select 1 from storage.objects o
  where o.id=f.object_id and coalesce(o.metadata->>'eTag', o.updated_at::text)=f.content_tag) then return 0; end if;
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
