-- 0078-objective-task-origin
-- base: e7d559b
-- redeploy: fabrik-apps

set role fabrik_owner;
create or replace function fabrik_private.objective_others(p_record uuid, p_project uuid) returns uuid[]
language sql stable security definer set search_path=pg_catalog as $$
 with trusted as materialized (select fabrik_private.objective_person(p_record) person, fabrik_private.current_owner() owner),
 own as (select v.version_id,v.previous_version_id,v.accountable_human_id from fabrik.record_version v where v.record_id=p_project),
 brought as (select b.record_id from own cross join trusted cross join lateral (
   select t.record_id from fabrik.version_link l join fabrik.record_version t on t.version_id=l.target_version_id
    where l.source_version_id=own.version_id and l.relation='has_task'
   except
   select t.record_id from fabrik.version_link l join fabrik.record_version t on t.version_id=l.target_version_id
    where l.source_version_id=own.previous_version_id and l.relation='has_task') b
  where own.accountable_human_id is distinct from trusted.person and own.accountable_human_id is distinct from trusted.owner),
 task as (select s.record_id from own join fabrik.version_link l on l.target_version_id=own.version_id and l.relation='parent'
    join fabrik.record_version s on s.version_id=l.source_version_id
   union select t.record_id from own join fabrik.version_link l on l.source_version_id=own.version_id and l.relation='has_task'
    join fabrik.record_version t on t.version_id=l.target_version_id)
 select coalesce(array_agg(task.record_id order by task.record_id),'{}') from task cross join trusted
 where task.record_id in (select record_id from brought) or exists(select 1 from fabrik.record_version v where v.record_id=task.record_id
  and v.accountable_human_id is distinct from trusted.person and v.accountable_human_id is distinct from trusted.owner)
$$;
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0078-objective-task-origin') on conflict (id) do nothing;
