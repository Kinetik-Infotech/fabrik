-- 0029-served-content
-- base: 323363b
-- redeploy: fabrik-upgrade, fabrik-apps

set role fabrik_owner;
create table if not exists fabrik_private.served_content (
 serial int primary key check (serial > 0),
 body text not null,
 signature text not null,
 saved_at timestamptz not null default now()
);
reset role;
revoke all on fabrik_private.served_content from public, anon, authenticated, service_role;

insert into fabrik_private.schema_upgrade(id) values ('0029-served-content') on conflict (id) do nothing;
