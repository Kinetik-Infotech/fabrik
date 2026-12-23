-- 0001-baseline
-- base: new
insert into file_search.schema_upgrade(id) values ('0001-baseline') on conflict (id) do nothing;
