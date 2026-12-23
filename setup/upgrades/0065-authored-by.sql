-- 0065-authored-by
-- base: 77682aa
-- redeploy: fabrik-apps

set role fabrik_owner;
insert into fabrik.relation_type(code,description,single_parent) values
 ('authored_by','The source was written by the target person.',false)
on conflict (code) do nothing;
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0065-authored-by') on conflict (id) do nothing;
