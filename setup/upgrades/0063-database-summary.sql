-- 0063-database-summary
-- base: 363de1e
-- redeploy: fabrik-apps

create or replace function fabrik.fabrik_database_summary() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cap constant integer:=100000; readable text[]; fs jsonb; admin boolean; scopes jsonb; whole jsonb;
begin
 a:=fabrik_private.read_actor();
 admin:=a.authority_class='administrator';
 readable:=array(select fabrik_storage.usable_buckets('read'));
 if to_regprocedure('file_search.scope_counts(text[])') is not null then fs:=file_search.scope_counts(readable); end if;

 with g as materialized (select x.scope_id, x.record_kinds, x.record_id, x.own_records from fabrik_private.read_grants() x),
 recs as (
  select s.scope_id, s.code, s.display_name, s.is_private, k.kind,
   case when exists (select 1 from g where g.scope_id=s.scope_id and g.record_id is null and not g.own_records
     and (g.record_kinds is null or k.kind=any(g.record_kinds)))
   then (select count(*) from (select 1 from fabrik.record r where r.scope_id=s.scope_id and r.kind=k.kind
     and r.deleted_at is null limit cap+1) c)
   when exists (select 1 from g where g.scope_id=s.scope_id and (g.record_kinds is null or k.kind=any(g.record_kinds)))
   then (select count(*) from (select 1 from fabrik_private.readable_records(s.scope_id, k.kind, null, null, null) x
     join fabrik.record r on r.record_id=x and r.deleted_at is null limit cap+1) c) else 0 end as n
  from fabrik.scope s cross join (values ('activity'), ('decision'), ('model'), ('evidence')) k(kind)
  where s.enabled),
 per as (
  select r.scope_id, r.code, r.display_name, r.is_private,
   jsonb_object_agg(r.kind, least(r.n, cap)) as records, bool_or(r.n>cap) as records_at_least, sum(r.n) as total
  from recs r group by r.scope_id, r.code, r.display_name, r.is_private)
 select coalesce(jsonb_agg(jsonb_build_object(
   'code', p.code, 'name', p.display_name, 'private', p.is_private,
   'records', p.records||jsonb_build_object('at_least', p.records_at_least),
   'files', case when p.code=any(readable) then (
     select jsonb_build_object('count', least(count(*), cap), 'bytes', coalesce(sum((f.metadata->>'size')::bigint), 0),
      'at_least', count(*)>cap)
     from (select o.metadata from storage.objects o where o.bucket_id=p.code and o.archived_at is null limit cap+1) f) end,
   'text', case when p.code=any(readable) then fs->p.code->'text' end,
   'parts', case when p.code=any(readable) then fs->p.code->'parts' end,
   'graph', case when p.code=any(readable) and fs ? p.code then jsonb_build_object(
     'entity_mentions', fs->p.code->'entity_mentions', 'relation_mentions', fs->p.code->'relation_mentions',
     'at_least', fs->p.code->'at_least') end)
  order by p.display_name), '[]'::jsonb) into scopes
 from per p where p.code=any(readable) or p.total>0;

 if admin and to_regclass('file_search.entity') is not null and to_regclass('file_search.relation') is not null then
  select jsonb_build_object('entities', least(e.n, cap), 'relations', least(r.n, cap), 'at_least', e.n>cap or r.n>cap) into whole
  from (select count(*) as n from (select 1 from file_search.entity limit cap+1) x) e,
   (select count(*) as n from (select 1 from file_search.relation limit cap+1) x) r;
 end if;

 return jsonb_build_object('drawn_at', clock_timestamp(), 'scopes', scopes, 'whole_graph', whole,
  'work', fabrik.fabrik_work_status(), 'jobs', fabrik_private.jobs_waiting(a));
end $$;
revoke all on function fabrik.fabrik_database_summary() from public, anon;
grant execute on function fabrik.fabrik_database_summary() to authenticated;

notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0063-database-summary') on conflict (id) do nothing;
