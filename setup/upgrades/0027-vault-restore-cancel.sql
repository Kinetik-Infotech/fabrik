-- 0027-vault-restore-cancel
-- base: ebd01c1
-- redeploy: fabrik-apps
-- A person who asked to have their vault restored, and then remembers their passphrase, unlocks as usual and cancels
-- the request: the 'restore_cancel' action removes their restore request with its stand-in key, and logs it. An
-- administrator who is no longer one, or no longer enabled, loses their copy of the business's recovery key the next
-- time anyone's card reads the vault, and that is logged too, as a copy of a login is taken away from someone who no
-- longer opens it.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
alter table fabrik_private.shared_login_event drop constraint if exists shared_login_event_event_check;
alter table fabrik_private.shared_login_event add constraint shared_login_event_event_check check (event in
 ('login_added','login_changed','login_removed','login_opened','login_shared','login_unshared',
  'vault_made','vault_changed','vault_restore_asked','vault_restore_given','vault_restored','vault_recovery_shared',
  'vault_restore_cancelled','vault_recovery_removed'));
reset role;

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;

-- Takes away each copy held by someone who no longer opens its login's scope, and marks those logins to have their
-- passwords changed. Takes away the recovery key's copy of each actor who is no longer an enabled administrator.
create or replace function fabrik_private.vault_tidy() returns void
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare r record;
begin
 for r in delete from fabrik_private.login_share s using fabrik_private.shared_login l
  where l.login_id=s.login_id and not fabrik_private.opens_logins_for(s.actor_id,l.scope_id)
  returning l.login_id,l.scope_id,l.service,l.username,s.actor_id loop
  update fabrik_private.shared_login set change_asked_at=coalesce(change_asked_at,clock_timestamp()) where login_id=r.login_id;
  insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username,fields)
  values(r.actor_id,r.login_id,r.scope_id,'login_unshared',r.service,r.username,'{}');
 end loop;
 for r in delete from fabrik_private.vault_recovery_share s
  where not exists(select 1 from fabrik.actor x where x.actor_id=s.actor_id and x.enabled and x.actor_kind='human' and x.authority_class='administrator')
  returning s.actor_id loop
  perform fabrik_private.vault_event(r.actor_id,'vault_recovery_removed',r.actor_id);
 end loop;
end $$;

-- A person who asked to be restored cancels the request, which removes it with its stand-in key.
create or replace function fabrik_private.vault_restore_cancel() returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.vault_person();
 delete from fabrik_private.vault_restore where actor_id=a.actor_id;
 if not found then return jsonb_build_object('cancelled',false); end if;
 perform fabrik_private.vault_event(a.actor_id,'vault_restore_cancelled',a.actor_id);
 return jsonb_build_object('cancelled',true);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.vault_tidy(), fabrik_private.vault_restore_cancel() from public, anon, authenticated;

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

notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0027-vault-restore-cancel') on conflict (id) do nothing;
