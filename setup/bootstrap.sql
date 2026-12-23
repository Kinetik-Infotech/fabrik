-- Step 1. The first administrator.
select fabrik_private.provision_first_administrator(
  '<administrator auth user id>'::uuid,
  '<administrator display name>');

-- Step 2. The three scopes every fabrik project starts with.
insert into fabrik.scope(code, display_name, description, created_by)
select x.code, x.display_name, x.description, '<administrator actor id>'::uuid
from (values
  ('general', 'General', 'Day-to-day records and files.'),
  ('reference', 'Reference', 'The glossary of words, and the data dictionary of where each fact is kept.'),
  ('administration', 'Administration', 'The setup record and each access record: who set the project up, each actor made, each grant given and why. Read only by administrators.')
) as x(code, display_name, description)
where not exists(select 1 from fabrik.scope s where s.code = x.code)
returning code, scope_id;

-- 2a'. General is open to Slack channels at first.
insert into fabrik_private.slack_channel_scope(scope_id)
select scope_id from fabrik.scope where code = 'general' and not is_private on conflict (scope_id) do nothing;

-- 2b. Any later scope.
insert into fabrik.scope(code, display_name, description, created_by)
values ('<scope_code>', '<scope display name>', '<what this scope covers>', '<administrator actor id>'::uuid)
returning scope_id;

-- Step 3. Each later actor.

-- 3a. An agent.
select fabrik_private.provision_actor(
  '<approving administrator actor id>'::uuid,
  '<agent auth user id>'::uuid,
  '<agent display name>',
  'agent',
  '<accountable person actor id>'::uuid,
  'restricted',
  false);

-- 3b. A person.
select fabrik_private.provision_actor(
  '<approving administrator actor id>'::uuid,
  '<person auth user id>'::uuid,
  '<person display name>',
  'human',
  null,
  'restricted',
  false);

-- 3c. An application.
select fabrik_private.provision_actor(
  '<approving administrator actor id>'::uuid,
  '<application auth user id>'::uuid,
  '<application display name>',
  'application',
  '<accountable person actor id>'::uuid,
  'restricted',
  false);

-- 3d. The grant.
select fabrik_private.provision_grant(
  '<approving administrator actor id>'::uuid,
  gen_random_uuid(),
  '<actor id>'::uuid,
  (select scope_id from fabrik.scope where code = '<scope_code>'),
  array['activity','decision','model','evidence'],
  null::uuid,
  array['read','create','edit','start','hold','complete','reopen','cancel','decide'],
  null::timestamptz,
  '<reason for this grant>');

-- 3e. Each person's sessions scope.
insert into fabrik.scope(code, display_name, description, created_by)
select 'sessions_' || replace(auth_user_id::text, '-', ''), '<person display name>''s sessions',
  'The text of each session <person display name> has had with their agent.', '<approving administrator actor id>'::uuid
from fabrik.actor where actor_id = '<person actor id>'::uuid
returning scope_id;
select fabrik_private.provision_grant(
  '<approving administrator actor id>'::uuid,
  gen_random_uuid(),
  '<person actor id>'::uuid,
  (select s.scope_id from fabrik.scope s join fabrik.actor a on s.code = 'sessions_' || replace(a.auth_user_id::text, '-', '')
    where a.actor_id = '<person actor id>'::uuid
    and not exists(select 1 from fabrik.authorisation z where z.scope_id = s.scope_id)),
  array['evidence'],
  null::uuid,
  array['read','create','edit','delete'],
  null::timestamptz,
  'Their agent keeps the text of each session with them here.');

-- 3f. The grants of an access template.
select fabrik_private.apply_access_template('<approving administrator actor id>'::uuid, '<person actor id>'::uuid, '<template code>');

-- Step 4. Revoking a grant.
select fabrik_private.provision_revocation(
  '<approving administrator actor id>'::uuid,
  '<grant id>'::uuid,
  '<reason for the revocation>');

-- Step 5. Disabling an actor.
select fabrik_private.provision_actor_enabled(
  '<approving administrator actor id>'::uuid,
  '<actor id>'::uuid,
  false);

-- Step 6. Checking the result.
select actor_id, display_name, actor_kind, authority_class, enabled, auth_user_id from fabrik.actor;
select code, display_name, enabled from fabrik.scope;
select authorisation_id, executor_actor_id, issued_by_actor_id, scope_id, allowed_actions, expires_at, revoked_at
from fabrik.authorisation order by issued_at;
select actor_id, field, old_value, new_value, changed_at, changed_by_actor_id from fabrik.actor_change order by change_id;

-- Step 7. A new first password for a person who has lost theirs.
with u as (
  update auth.users
  set encrypted_password = extensions.crypt('<new password>', extensions.gen_salt('bf')),
      updated_at = now()
  where email = '<email address>'
  returning id
), s as (
  delete from auth.sessions where user_id in (select id from u) returning 1
)
select (select count(*) from u) as users_reset, (select count(*) from s) as sessions_ended;
