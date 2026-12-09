-- 0024-waiting-entities-by-entity: file search upgrade
-- base: new
-- A search gives how many entities waiting for a vector the files searched name, which waiting_entities counts up to
-- 100. It is planned without knowing it stops at 100, and on a firm whose graph reader is off every entity waits: its
-- check of each entity's parts was planned as one read of every part of the files searched, read mostly
-- from disk, and one search of the firm's bucket of 3,000 files took over a minute. Each entity's parts are now
-- read through entity_source's key, one entity at a time, up to the first the person may open. The same text is in
-- file-search.sql.
-- How many entities waiting for a vector a part of the versions named names, up to p_cap, and whether the count
-- stopped short: at p_cap, or after 10,000 waiting entities, by entity_waiting.
create or replace function file_search.waiting_entities(p_versions uuid[], p_cap integer)
returns table(found integer, stopped boolean)
rows 1 language sql stable security definer set search_path=pg_catalog as $$
 with allowed as materialized (select v.version_id, v.object_id from file_search.file_version v
  where v.version_id in (select file_search.readable_versions(p_versions))),
 looked as (select e.entity_id from file_search.entity e where e.state='waiting' and exists (select 1 from allowed)
  order by e.last_attempt_at limit 10000),
 -- Each entity's parts are read through entity_source's key, one entity at a time in the order looked, up to the first
 -- the person may open. The function is planned without knowing p_cap, and an exists was planned as one read of every
 -- part of the versions named, which on a firm's bucket of 3,000 files ran past a minute. Upgrade
 -- 0024-waiting-entities-by-entity.
 hit as (select 1 from looked e cross join lateral (select 1 from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
   where s.entity_id=e.entity_id and (s.object_id in (select a.object_id from allowed a)) is true and not c.superseded and not c.withheld
    and (c.version_id in (select a.version_id from allowed a)) is true limit 1) x
  limit p_cap)
 select (select count(*) from hit)::integer, (select count(*) from hit)>=p_cap or (select count(*) from looked)>=10000
$$;
revoke all on function file_search.waiting_entities(uuid[],integer) from public, anon;
grant execute on function file_search.waiting_entities(uuid[],integer) to authenticated;

insert into file_search.schema_upgrade(id) values ('0024-waiting-entities-by-entity') on conflict (id) do nothing;
