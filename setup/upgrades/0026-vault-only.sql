-- 0026-vault-only
-- base: 31a196d
-- redeploy: fabrik-apps
-- No new password goes into Supabase's Vault: fabrik_save_login refuses every call, since the Login card locks each
-- password before fabrik keeps it. fabrik_open_login refuses a login that is locked, so it opens only a login kept in
-- Vault before upgrade 0025, which an administrator's card moves into the locked form when they next unlock. Once
-- moved, nothing is left in Vault for it to open.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.save_login(p_login uuid, p_scope text, p_service text, p_web_address text,
 p_username text, p_notes text, p_password text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
begin
 raise exception 'A shared login''s password is saved on the Login card, which locks it before fabrik keeps it' using errcode='42501';
end $$;

create or replace function fabrik_private.open_login(p_login text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; l fabrik_private.shared_login;
begin
 a:=fabrik_private.current_actor();
 l:=fabrik_private.login_named(p_login);
 if l.login_id is null then raise exception 'No shared login by that name or id is one you may open' using errcode='42501'; end if;
 if l.locked_fields is not null or l.secret_id is null then
  raise exception 'That login is locked: open it on the Login card' using errcode='42501'; end if;
 insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username)
 values(a.actor_id,l.login_id,l.scope_id,'login_opened',l.service,l.username);
 return fabrik_private.login_json(l)||jsonb_build_object('password',fabrik_private.login_secret_read(l.secret_id),
  'previous_password',case when l.previous_secret_id is not null then fabrik_private.login_secret_read(l.previous_secret_id) end,
  'previous_changed_at',l.previous_changed_at,'notes',l.notes);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.save_login(uuid,text,text,text,text,text,text), fabrik_private.open_login(text) from public, anon, authenticated;

notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0026-vault-only') on conflict (id) do nothing;
