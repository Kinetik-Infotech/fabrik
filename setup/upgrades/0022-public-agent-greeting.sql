-- 0022-public-agent-greeting
-- base: b8c7257
-- redeploy: fabrik-apps, public-agent

set role fabrik_owner;
alter table fabrik_private.public_agent add column if not exists greeting text not null default '' check (length(greeting) <= 600);
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0022-public-agent-greeting') on conflict (id) do nothing;
