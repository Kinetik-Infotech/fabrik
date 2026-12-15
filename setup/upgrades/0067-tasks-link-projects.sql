-- 0067-tasks-link-projects
-- base: b26e6a4
-- redeploy: fabrik-apps
-- task_create no longer adds a has_task link from the project to each new task. The task's parent link to its project
-- is enough, and project_get, task_list, project_complete and task_ready already read it. A project's latest version
-- keeps at most 200 links, so a project of 200 tasks refused the next one's link. Each new task also saved the project
-- again with every link. Links saved before stay, and the tools still read them.
-- The same text is in setup.sql. has_task's description says a new task links to its project with parent. A fabrik
-- that saved has_task's record keeps its own description. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
update fabrik.relation_type set description='The source project holds the target task. A new task links to its project with parent instead.'
where code='has_task' and record_id is null and description='The source project holds the target task.';
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0067-tasks-link-projects') on conflict (id) do nothing;
