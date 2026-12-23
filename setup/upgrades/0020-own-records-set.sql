-- 0020-own-records-set
-- base: b936cc4

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
create or replace function fabrik_private.own_records_of(p_actor uuid) returns setof uuid
language sql stable security definer set search_path=pg_catalog rows 200 as $$
 select r.record_id from fabrik.actor x join fabrik.actor c on c.accountable_human_id=x.accountable_human_id
  join fabrik.record r on r.created_by=c.actor_id
 where x.actor_id=p_actor
$$;

create or replace function fabrik_private.readable_records(p_scope uuid, p_kind text, p_title text, p_from timestamptz, p_to timestamptz)
returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 with g as materialized (select * from fabrik_private.read_grants()),
 o as materialized (select fabrik_private.own_records_of(a.actor_id) record_id from (select distinct g.actor_id from g where g.own_records) a),
 w as materialized (select replace(replace(replace(x,'\','\\'),'%','\%'),'_','\_') w from regexp_split_to_table(btrim(coalesce(p_title,'')),'\s+') x where x<>'')
 select r.record_id from fabrik.record r
 where (p_scope is null or r.scope_id=p_scope) and (p_kind is null or r.kind=p_kind)
  and (not exists(select 1 from w) or exists(select 1 from fabrik.record_version v where v.record_id=r.record_id
   and not exists(select 1 from w where v.title not ilike '%'||w.w||'%')))
  and (p_from is null or exists(select 1 from fabrik.record_version v where v.record_id=r.record_id and v.recorded_at>=p_from and v.recorded_at<p_to))
  and exists(select 1 from g where g.scope_id=r.scope_id and (g.record_kinds is null or r.kind=any(g.record_kinds))
   and (g.record_id is null or g.record_id=r.record_id)
   and case when g.own_records then r.record_id in (select o.record_id from o) else true end)
$$;
revoke all on function fabrik_private.own_records_of(uuid) from public, anon, authenticated;
grant execute on function fabrik_private.own_records_of(uuid) to fabrik_owner, fabrik_writer, fabrik_reader;
reset role;
revoke create on schema fabrik_private from fabrik_identity;

insert into fabrik_private.schema_upgrade(id) values ('0020-own-records-set') on conflict (id) do nothing;
