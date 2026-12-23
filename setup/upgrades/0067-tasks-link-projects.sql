-- 0067-tasks-link-projects
-- base: b26e6a4
-- redeploy: fabrik-apps

set role fabrik_owner;
update fabrik.relation_type set description='The source project holds the target task. A new task links to its project with parent instead.'
where code='has_task' and record_id is null and description='The source project holds the target task.';
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0067-tasks-link-projects') on conflict (id) do nothing;
