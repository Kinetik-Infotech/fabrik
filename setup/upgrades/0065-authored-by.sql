-- 0065-authored-by
-- base: 77682aa
-- redeploy: fabrik-apps
-- Adds the link authored_by, from a work to the person who wrote it. A person's posts, articles and documents each
-- link to the person with it, so the person's own record keeps no link for each work. A record holds at most 200
-- links, and each save of it writes all of them again. A fabrik that already has authored_by keeps its own
-- description. contact_export lists a contact's works by both links. The same text is in setup.sql. Safe to run
-- twice. Run as the postgres login.

set role fabrik_owner;
insert into fabrik.relation_type(code,description,single_parent) values
 ('authored_by','The source was written by the target person.',false)
on conflict (code) do nothing;
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0065-authored-by') on conflict (id) do nothing;
