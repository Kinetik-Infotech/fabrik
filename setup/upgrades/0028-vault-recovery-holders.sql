-- 0028-vault-recovery-holders
-- base: bb82866
-- redeploy: fabrik-apps
-- fabrik counts the administrators who hold the business's recovery key, and gives the count to the Login card, which
-- warns a holder while they hold it alone. While one holds it alone, fabrik keeps one open task in Administration,
-- assigned to them: "Give the recovery key to a second administrator". It is cancelled once a second administrator
-- holds the key, or none does. When no administrator holds it, an administrator with a vault key makes a new one with
-- the 'recovery_new' action. Every other person's copy for the old key then goes, and their card locks a copy to the
-- new key at their next unlock. Until then they can't ask for a restore, and an administrator's card names them.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
-- recovery_copy is null once the business made a new recovery key, until the person's card locks a copy to it.
alter table fabrik_private.vault_key alter column recovery_copy drop not null;
-- holder_task_id is the open task "Give the recovery key to a second administrator", while there is one, and
-- holder_task_for the administrator it is assigned to.
alter table fabrik_private.vault_recovery add column if not exists holder_task_id uuid;
alter table fabrik_private.vault_recovery add column if not exists holder_task_for uuid references fabrik.actor(actor_id);
create index if not exists vault_recovery_task_for_idx on fabrik_private.vault_recovery(holder_task_for);
alter table fabrik_private.shared_login_event drop constraint if exists shared_login_event_event_check;
alter table fabrik_private.shared_login_event add constraint shared_login_event_event_check check (event in
 ('login_added','login_changed','login_removed','login_opened','login_shared','login_unshared',
  'vault_made','vault_changed','vault_restore_asked','vault_restore_given','vault_restored','vault_recovery_shared',
  'vault_restore_cancelled','vault_recovery_removed','vault_recovery_made'));
reset role;

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;

-- The number of enabled administrators who hold a copy of the recovery key.
create or replace function fabrik_private.vault_recovery_holders() returns integer
language sql stable security definer set search_path=pg_catalog as $$
 select count(*)::int from fabrik_private.vault_recovery_share s join fabrik.actor x on x.actor_id=s.actor_id
 where x.enabled and x.actor_kind='human' and x.authority_class='administrator'
$$;

-- What the person's card needs to unlock the vault and keep it in order. recovery_holders is how many enabled
-- administrators hold the recovery key. An administrator also gets the restore requests of people whose key has a copy
-- for the recovery key, the administrators waiting for the recovery key, the people whose key has no such copy, and the
-- logins still in Vault, which their card moves.
create or replace function fabrik_private.vault_get() returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; admin boolean; k fabrik_private.vault_key; rc fabrik_private.vault_recovery; rs fabrik_private.vault_restore;
 out jsonb;
begin
 a:=fabrik_private.vault_person();
 admin:=a.authority_class='administrator';
 perform fabrik_private.vault_tidy();
 select * into k from fabrik_private.vault_key where actor_id=a.actor_id;
 select * into rc from fabrik_private.vault_recovery;
 select * into rs from fabrik_private.vault_restore where actor_id=a.actor_id;
 out:=jsonb_build_object(
  'administrator',admin,'actor_id',a.actor_id,
  'recovery_holders',fabrik_private.vault_recovery_holders(),
  'key',case when k.actor_id is not null then jsonb_build_object('public_key',k.public_key,'locked_private_key',k.locked_private_key,'salt',k.salt,
   'recovery_copy_missing',k.recovery_copy is null) end,
  'recovery',case when rc.public_key is not null then jsonb_build_object('public_key',rc.public_key,
   'shared_key',case when admin then (select x.shared_key from fabrik_private.vault_recovery_share x where x.actor_id=a.actor_id) end) end,
  'restore',case when rs.actor_id is not null then jsonb_build_object('public_key',rs.public_key,'locked_private_key',rs.locked_private_key,
   'salt',rs.salt,'shared_key',rs.shared_key,'asked_at',rs.asked_at) end,
  'waiting',coalesce((select jsonb_agg(jsonb_build_object('login_id',l.login_id,'service',l.service,'username',l.username,
    'actor_id',vk.actor_id,'name',fabrik_private.actor_name(vk.actor_id),'public_key',vk.public_key,'my_shared_key',mine.shared_key)
    order by lower(l.service),vk.actor_id)
   from fabrik_private.shared_login l
   join fabrik_private.login_share mine on mine.login_id=l.login_id and mine.actor_id=a.actor_id
   cross join fabrik_private.vault_key vk
   where vk.actor_id<>a.actor_id and fabrik_private.opens_logins_for(vk.actor_id,l.scope_id)
    and not exists(select 1 from fabrik_private.login_share s where s.login_id=l.login_id and s.actor_id=vk.actor_id)),'[]'::jsonb));
 if admin then
  out:=out||jsonb_build_object(
   'restore_requests',coalesce((select jsonb_agg(jsonb_build_object('actor_id',r.actor_id,'name',fabrik_private.actor_name(r.actor_id),
     'public_key',r.public_key,'recovery_copy',vk.recovery_copy,'asked_at',r.asked_at) order by r.asked_at)
    from fabrik_private.vault_restore r join fabrik_private.vault_key vk on vk.actor_id=r.actor_id
    where r.shared_key is null and r.actor_id<>a.actor_id and vk.recovery_copy is not null),'[]'::jsonb),
   'recovery_waiting',coalesce((select jsonb_agg(jsonb_build_object('actor_id',vk.actor_id,'name',fabrik_private.actor_name(vk.actor_id),
     'public_key',vk.public_key) order by vk.actor_id)
    from fabrik_private.vault_key vk join fabrik.actor x on x.actor_id=vk.actor_id
    where x.enabled and x.actor_kind='human' and x.authority_class='administrator'
     and not exists(select 1 from fabrik_private.vault_recovery_share s where s.actor_id=vk.actor_id)),'[]'::jsonb),
   'unrecoverable',coalesce((select jsonb_agg(jsonb_build_object('actor_id',vk.actor_id,'name',fabrik_private.actor_name(vk.actor_id))
     order by fabrik_private.actor_name(vk.actor_id))
    from fabrik_private.vault_key vk where vk.recovery_copy is null),'[]'::jsonb),
   'to_move',coalesce((select jsonb_agg(jsonb_build_object('login_id',l.login_id,'scope_id',l.scope_id,'service',l.service,'username',l.username)
     order by lower(l.service),lower(l.username))
    from fabrik_private.shared_login l where l.locked_fields is null),'[]'::jsonb));
 end if;
 return out;
end $$;

-- Saves the person's key pair the first time, or locks their private key again under a new passphrase or Secret Key,
-- or, once the business made a new recovery key, adds the copy of their private key for it. The first administrator to
-- save one also makes the business's recovery key: p_recovery_public_key, and p_recovery_share, its private key locked
-- to their own public key.
create or replace function fabrik_private.vault_save(p_public_key text, p_locked_private_key text, p_salt text,
 p_recovery_copy text, p_recovery_public_key text, p_recovery_share text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; k fabrik_private.vault_key; rc fabrik_private.vault_recovery;
begin
 a:=fabrik_private.vault_person();
 perform pg_advisory_xact_lock(hashtext('fabrik vault recovery'));
 select * into k from fabrik_private.vault_key where actor_id=a.actor_id for update;
 if k.actor_id is not null then
  if p_public_key is distinct from k.public_key then
   raise exception 'Your vault already has a key. Unlock it, or ask an administrator to restore it' using errcode='22023'; end if;
  if p_locked_private_key is null and p_salt is null then
   if p_recovery_copy is null or k.recovery_copy is not null then
    raise exception 'Your vault''s copy for the recovery key is kept already' using errcode='22023'; end if;
   update fabrik_private.vault_key set recovery_copy=p_recovery_copy,changed_at=clock_timestamp() where actor_id=a.actor_id;
   perform fabrik_private.vault_event(a.actor_id,'vault_changed',a.actor_id);
   return jsonb_build_object('saved','recovery_copy');
  end if;
  if p_locked_private_key is null or p_salt is null then
   raise exception 'A vault key is locked again with its salt' using errcode='22023'; end if;
  update fabrik_private.vault_key set locked_private_key=p_locked_private_key,salt=p_salt,
   recovery_copy=coalesce(recovery_copy,p_recovery_copy),changed_at=clock_timestamp()
   where actor_id=a.actor_id;
  perform fabrik_private.vault_event(a.actor_id,'vault_changed',a.actor_id);
  return jsonb_build_object('saved','changed');
 end if;
 select * into rc from fabrik_private.vault_recovery;
 if rc.public_key is null then
  if a.authority_class<>'administrator' then
   raise exception 'An administrator opens the Login card first, to set up the vault''s recovery key' using errcode='55000'; end if;
  if p_recovery_public_key is null or p_recovery_share is null then
   raise exception 'The first vault key comes with the business''s recovery key' using errcode='22023'; end if;
  insert into fabrik_private.vault_recovery(public_key,made_by) values(p_recovery_public_key,a.actor_id);
  insert into fabrik_private.vault_recovery_share(actor_id,shared_key,shared_by) values(a.actor_id,p_recovery_share,a.actor_id);
 elsif p_recovery_public_key is not null and p_recovery_public_key<>rc.public_key then
  raise exception 'The business already has a recovery key. Open the Login card again' using errcode='22023';
 end if;
 if p_recovery_copy is null then raise exception 'A vault key comes with its copy for the recovery key' using errcode='22023'; end if;
 insert into fabrik_private.vault_key(actor_id,public_key,locked_private_key,salt,recovery_copy)
 values(a.actor_id,p_public_key,p_locked_private_key,p_salt,p_recovery_copy);
 perform fabrik_private.vault_event(a.actor_id,'vault_made',a.actor_id);
 return jsonb_build_object('saved','made');
end $$;

-- An administrator who holds the recovery key gives it to another administrator.
create or replace function fabrik_private.vault_recovery_give(p_actor uuid, p_shared_key text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.vault_person();
 if a.authority_class<>'administrator' or not exists(select 1 from fabrik_private.vault_recovery_share where actor_id=a.actor_id) then
  raise exception 'Only an administrator who holds the recovery key gives it' using errcode='42501'; end if;
 if not exists(select 1 from fabrik.actor x join fabrik_private.vault_key k on k.actor_id=x.actor_id
  where x.actor_id=p_actor and x.enabled and x.actor_kind='human' and x.authority_class='administrator') then
  raise exception 'The recovery key goes only to an administrator with a vault key' using errcode='22023'; end if;
 insert into fabrik_private.vault_recovery_share(actor_id,shared_key,shared_by) values(p_actor,p_shared_key,a.actor_id)
 on conflict (actor_id) do nothing;
 perform fabrik_private.vault_event(a.actor_id,'vault_recovery_shared',p_actor);
 return jsonb_build_object('given',true,'recovery_holders',fabrik_private.vault_recovery_holders());
end $$;

-- An administrator makes a new recovery key, once no administrator holds the old one. Every other person's copy for
-- the old key goes: each person's card locks a copy for the new one at their next unlock. Every other person's restore
-- request goes too.
create or replace function fabrik_private.vault_recovery_new(p_public_key text, p_recovery_share text, p_recovery_copy text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; r record;
begin
 a:=fabrik_private.vault_person();
 perform pg_advisory_xact_lock(hashtext('fabrik vault recovery'));
 perform fabrik_private.vault_tidy();
 if a.authority_class<>'administrator' then
  raise exception 'Only an administrator makes a new recovery key' using errcode='42501'; end if;
 if not exists(select 1 from fabrik_private.vault_key where actor_id=a.actor_id) then
  raise exception 'Set up your own vault before you make a new recovery key' using errcode='55000'; end if;
 if not exists(select 1 from fabrik_private.vault_recovery) then
  raise exception 'The business has no recovery key yet: setting up your vault makes it' using errcode='55000'; end if;
 if fabrik_private.vault_recovery_holders()>0 then
  raise exception 'An administrator still holds the recovery key, so no new one is made. Ask them to give it to you' using errcode='55000'; end if;
 if p_public_key is null or p_recovery_share is null or p_recovery_copy is null then
  raise exception 'A new recovery key comes with your copy of it and your key''s copy for it' using errcode='22023'; end if;
 delete from fabrik_private.vault_recovery_share;
 -- Another person's restore request can't be answered once their copy goes, and their card can't lock a new copy
 -- without their passphrase: it goes too, logged as cancelled.
 for r in delete from fabrik_private.vault_restore x where x.actor_id<>a.actor_id returning x.actor_id loop
  perform fabrik_private.vault_event(a.actor_id,'vault_restore_cancelled',r.actor_id);
 end loop;
 update fabrik_private.vault_recovery set public_key=p_public_key,made_by=a.actor_id,made_at=clock_timestamp();
 update fabrik_private.vault_key set recovery_copy=case when actor_id=a.actor_id then p_recovery_copy end,
  changed_at=case when actor_id=a.actor_id then clock_timestamp() else changed_at end;
 insert into fabrik_private.vault_recovery_share(actor_id,shared_key,shared_by) values(a.actor_id,p_recovery_share,a.actor_id);
 perform fabrik_private.vault_event(a.actor_id,'vault_recovery_made',a.actor_id);
 return jsonb_build_object('made',true,'recovery_holders',fabrik_private.vault_recovery_holders());
end $$;

-- A person who forgot their passphrase asks to be restored, with a stand-in key pair locked under the new one.
create or replace function fabrik_private.vault_restore_ask(p_public_key text, p_locked_private_key text, p_salt text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.vault_person();
 if not exists(select 1 from fabrik_private.vault_key where actor_id=a.actor_id) then
  raise exception 'Your vault has no key yet, so there is nothing to restore' using errcode='22023'; end if;
 if exists(select 1 from fabrik_private.vault_key where actor_id=a.actor_id and recovery_copy is null) then
  raise exception 'Your vault has no copy for the business''s new recovery key, so no administrator can restore it' using errcode='55000'; end if;
 insert into fabrik_private.vault_restore(actor_id,public_key,locked_private_key,salt) values(a.actor_id,p_public_key,p_locked_private_key,p_salt)
 on conflict (actor_id) do update set public_key=excluded.public_key,locked_private_key=excluded.locked_private_key,salt=excluded.salt,
  asked_at=clock_timestamp(),shared_key=null,given_by=null,given_at=null;
 perform fabrik_private.vault_event(a.actor_id,'vault_restore_asked',a.actor_id);
 return jsonb_build_object('asked',true);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.vault_recovery_holders(), fabrik_private.vault_get(), fabrik_private.vault_save(text,text,text,text,text,text),
 fabrik_private.vault_recovery_give(uuid,text), fabrik_private.vault_recovery_new(text,text,text), fabrik_private.vault_restore_ask(text,text,text)
 from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_vault(p_action text, p_args jsonb default '{}'::jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare m text; c text; g jsonb:=coalesce(p_args,'{}'::jsonb);
begin
 return case p_action
  when 'get' then fabrik_private.vault_get()
  when 'save' then fabrik_private.vault_save(g->>'public_key',g->>'locked_private_key',g->>'salt',g->>'recovery_copy',
   g->>'recovery_public_key',g->>'recovery_share')
  when 'recovery_give' then fabrik_private.vault_recovery_give((g->>'actor_id')::uuid,g->>'shared_key')
  when 'recovery_new' then fabrik_private.vault_recovery_new(g->>'public_key',g->>'recovery_share',g->>'recovery_copy')
  when 'restore_ask' then fabrik_private.vault_restore_ask(g->>'public_key',g->>'locked_private_key',g->>'salt')
  when 'restore_give' then fabrik_private.vault_restore_give((g->>'actor_id')::uuid,g->>'shared_key')
  when 'restore_finish' then fabrik_private.vault_restore_finish(g->>'locked_private_key',g->>'salt')
  when 'restore_cancel' then fabrik_private.vault_restore_cancel()
  when 'openers' then fabrik_private.vault_openers((g->>'scope_id')::uuid)
  when 'open' then fabrik_private.login_locked_get(g->>'login')
  when 'save_login' then fabrik_private.login_locked_save((g->>'login_id')::uuid,(g->>'new_login_id')::uuid,g->>'scope',g->>'service',g->>'web_address',
   g->>'username',g->>'locked_fields',g->'shares',
   (select array_agg(x) from jsonb_array_elements_text(coalesce(g->'fields','[]'::jsonb)) x),(g->>'retire_vault')::boolean)
  when 'share' then fabrik_private.login_share_save(g->'shares')
  when 'drop_mine' then fabrik_private.login_share_drop((g->>'login_id')::uuid)
 end;
exception
 when insufficient_privilege then
  get stacked diagnostics m=message_text, c=pg_exception_context;
  if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
  return fabrik_private.log_refusal('fabrik_vault',m,null,null,null);
 when unique_violation then
  raise exception 'A shared login already has that service and username' using errcode='23505';
 when check_violation then
  raise exception 'A shared login''s service holds up to 200 characters, its username up to 320, and its web address starts http:// or https://' using errcode='23514';
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_vault(text,jsonb) from public, anon, authenticated;
grant execute on function fabrik.fabrik_vault(text,jsonb) to postgres;

-- The open task while one administrator alone holds the recovery key: "Give the recovery key to a second
-- administrator", in Administration, assigned to that administrator and saved as them. It is cancelled once a second
-- holds it, or none does; and when another administrator becomes the only holder, the old one is cancelled and a new
-- one raised for them. A task is cancelled as its assignee while they are an administrator, otherwise as another
-- enabled administrator, who becomes its owner, since only administrators work in Administration. The fabrik-apps
-- function runs it as the postgres login after each vault call. It saves at the aal2 level, so the second-factor setting can't stop a task fabrik keeps
-- itself, and gives the caller's claims back. Gives what it did: raised, closed or nothing.
create or replace function fabrik_private.vault_holder_task_as(p_actor uuid, p_task uuid, p_reason text) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare who fabrik.actor; saved jsonb; claims text:=current_setting('request.jwt.claims',true);
begin
 select * into who from fabrik.actor where actor_id=p_actor;
 perform set_config('request.jwt.claims',jsonb_build_object('sub',who.auth_user_id,'role','authenticated','aal','aal2')::text,true);
 execute 'set local role authenticated';
 begin
  if p_task is null then
   saved:=fabrik.fabrik_add_record('administration','activity','Give the recovery key to a second administrator',
    'You are the only administrator who holds the password vault''s recovery key.',
    jsonb_build_object('type','Task','assignee_actor_id',p_actor,
     'description','You alone hold the recovery key of the business''s password vault. If you lose your vault passphrase or Secret Key, '
      ||'nobody can restore a vault any more. Ask another administrator to set up their vault on the Login card, then press Give by their name on yours.',
     'completion_requirements','A second administrator holds the recovery key, as the Login card shows.'));
  else
   -- Its owner is made the administrator who closes it, since an owner who is no longer one can't own it.
   saved:=fabrik.fabrik_change_record(p_task::text,p_reason,jsonb_build_object('state','cancelled','owner_actor_id',p_actor));
  end if;
 exception when others then saved:=jsonb_build_object('refused',true,'problem',sqlerrm);
 end;
 execute 'reset role';
 perform set_config('request.jwt.claims',coalesce(claims,''),true);
 return saved;
end $$;

create or replace function fabrik_private.vault_holder_task() returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare rc fabrik_private.vault_recovery; holders int; holder uuid; closer uuid; open boolean; saved jsonb; did text:='nothing';
begin
 select * into rc from fabrik_private.vault_recovery for update;
 if rc.public_key is null then return jsonb_build_object('task',did); end if;
 holders:=fabrik_private.vault_recovery_holders();
 select s.actor_id into holder from fabrik_private.vault_recovery_share s join fabrik.actor x on x.actor_id=s.actor_id
  where holders=1 and x.enabled and x.actor_kind='human' and x.authority_class='administrator' limit 1;
 open:=rc.holder_task_id is not null and exists(select 1 from (select v.payload from fabrik.record_version v where v.record_id=rc.holder_task_id
   order by v.change_no desc limit 1) v where coalesce(v.payload->>'state','pending') not in ('completed','cancelled'));
 if open and holder is not null and rc.holder_task_for=holder then return jsonb_build_object('task',did,'recovery_holders',holders); end if;
 if open then
  select x.actor_id into closer from fabrik.actor x where x.enabled and x.actor_kind='human' and x.authority_class='administrator'
   order by x.actor_id=rc.holder_task_for desc, x.actor_id=holder desc, x.actor_id limit 1;
  saved:=fabrik_private.vault_holder_task_as(closer,rc.holder_task_id,
   case when holders>1 then 'A second administrator now holds the recovery key, so this task is closed.'
    when holders=1 then 'Another administrator now holds the recovery key alone, so this task is closed.'
    else 'No administrator holds the recovery key now, so this task is closed: an administrator makes a new one on the Login card.' end);
  if closer is null or saved->>'refused'='true' then
   raise warning 'fabrik could not close the recovery key''s task: %',coalesce(saved->>'problem','no administrator');
   return jsonb_build_object('task',did,'recovery_holders',holders);
  end if;
  update fabrik_private.vault_recovery set holder_task_id=null,holder_task_for=null;
  did:='closed';
 elsif rc.holder_task_id is not null then
  -- Someone completed or cancelled it themselves.
  update fabrik_private.vault_recovery set holder_task_id=null,holder_task_for=null;
 end if;
 if holder is not null then
  saved:=fabrik_private.vault_holder_task_as(holder,null,null);
  if saved->>'record_id' is null then
   raise warning 'fabrik could not raise the recovery key''s task: %',coalesce(saved->>'problem','no record');
  else
   update fabrik_private.vault_recovery set holder_task_id=(saved->>'record_id')::uuid,holder_task_for=holder;
   did:='raised';
  end if;
 end if;
 return jsonb_build_object('task',did,'recovery_holders',holders);
end $$;
revoke all on function fabrik_private.vault_holder_task(), fabrik_private.vault_holder_task_as(uuid,uuid,text) from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0028-vault-recovery-holders') on conflict (id) do nothing;
