-- 0001-baseline
-- base: new
insert into fabrik_private.schema_upgrade(id) values ('0001-baseline') on conflict (id) do nothing;
