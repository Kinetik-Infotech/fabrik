-- 0062-agent-look
-- base: 9a85432
-- redeploy: fabrik-apps, public-agent
-- Each public agent has a look: business, the Brand record's, or fabrik's or Beagle's own whatever the Brand record
-- holds. Its chat page is drawn in that look. An agent made before this upgrade keeps business.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
alter table fabrik_private.public_agent add column if not exists look text not null default 'business' check (look in ('business','fabrik','beagle'));
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0062-agent-look') on conflict (id) do nothing;
