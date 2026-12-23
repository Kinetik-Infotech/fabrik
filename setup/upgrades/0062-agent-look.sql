-- 0062-agent-look
-- base: 9a85432
-- redeploy: fabrik-apps, public-agent

set role fabrik_owner;
alter table fabrik_private.public_agent add column if not exists look text not null default 'business' check (look in ('business','fabrik','beagle'));
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0062-agent-look') on conflict (id) do nothing;
