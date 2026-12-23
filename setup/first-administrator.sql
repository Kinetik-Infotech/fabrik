do $$
declare
 o record;
 admin_id uuid;
begin
 select * into o from fabrik_setup.person where role = 'owner';
 if o.auth_user_id is null then
  raise exception 'The owner has not signed in yet: fabrik_setup.person names no owner' using errcode = '22023';
 end if;
 if exists(select 1 from fabrik.actor) then
  raise exception 'fabrik already has actors: the first administrator is made' using errcode = '23505';
 end if;

 admin_id := fabrik_private.provision_first_administrator(o.auth_user_id, o.name);

 insert into fabrik.scope(code, display_name, description, created_by)
 select x.code, x.display_name, x.description, admin_id
 from (values
   ('general', 'General', 'Day-to-day records and files.'),
   ('reference', 'Reference', 'The glossary of words, and the data dictionary of where each fact is kept.'),
   ('administration', 'Administration', 'The setup record and each access record: who set the project up, each actor made, each grant given and why. Read only by administrators.')
 ) as x(code, display_name, description)
 where not exists(select 1 from fabrik.scope s where s.code = x.code);

 insert into fabrik_private.slack_channel_scope(scope_id)
 select scope_id from fabrik.scope where code = 'general' and not is_private on conflict (scope_id) do nothing;

 insert into fabrik.scope(code, display_name, description, created_by)
 values ('sessions_' || replace(o.auth_user_id::text, '-', ''), o.name || '''s sessions',
  'The text of each session ' || o.name || ' has had with their agent.', admin_id);
 perform fabrik_private.provision_grant(
  admin_id,
  gen_random_uuid(),
  admin_id,
  (select s.scope_id from fabrik.scope s where s.code = 'sessions_' || replace(o.auth_user_id::text, '-', '')),
  array['evidence'],
  null::uuid,
  array['read','create','edit','delete'],
  null::timestamptz,
  'Their agent keeps the text of each session with them here.');

 perform fabrik_private.data_mapper_grant();
end $$;
