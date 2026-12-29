-- 0082-agent-quick-questions
-- base: 7c29882
-- redeploy: fabrik-apps, public-agent

set role fabrik_owner;
alter table fabrik_private.public_agent add column if not exists questions text not null default '' check (length(questions) <= 403);
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0082-agent-quick-questions') on conflict (id) do nothing;
