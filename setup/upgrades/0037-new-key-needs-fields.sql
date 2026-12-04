-- 0037-new-key-needs-fields
-- base: 433b46f
-- redeploy: none
-- fabrik_private.login_locked_save refuses a new item key that comes without the login's fields locked under it. Upgrade
-- 0025 was first signed without that check and signed again with it, so a project that applied the first signing lacks
-- it. This gives every project the function as setup.sql and 0025 now have it.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.login_locked_save(p_login uuid, p_new_id uuid, p_scope text, p_service text, p_web_address text,
 p_username text, p_locked_fields text, p_shares jsonb, p_fields text[], p_retire_vault boolean) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; l fabrik_private.shared_login; was fabrik_private.shared_login; sid uuid; s text:=lower(btrim(coalesce(p_scope,'')));
 fields text[]:='{}'; e record; new_key boolean:=p_shares is not null and jsonb_typeof(p_shares)='object';
begin
 a:=fabrik_private.vault_person();
 if p_shares is not null and (jsonb_typeof(p_shares)<>'object' or not p_shares ? a.actor_id::text) then
  raise exception 'A new item key comes with your own copy' using errcode='22023'; end if;
 if s<>'' then
  if s ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
   select scope_id into sid from fabrik.scope where scope_id=s::uuid and enabled;
  else
   select min(scope_id::text)::uuid into sid from fabrik.scope where (code=s or lower(btrim(display_name))=s) and enabled having count(*)=1;
  end if;
  if sid is null or not fabrik_private.keeps_logins_in(sid) then
   raise exception 'That scope is not one you keep shared logins in: an administrator keeps them in a scope that is not private, and each person in their own private scope' using errcode='42501'; end if;
 end if;
 if p_login is null then
  if sid is null or btrim(coalesce(p_service,''))='' or btrim(coalesce(p_username,''))='' or p_locked_fields is null or not new_key then
   raise exception 'A new shared login needs its scope, service, username, locked fields and your copy of its key' using errcode='22023'; end if;
  if p_new_id is null then raise exception 'A new shared login comes with the id the card chose for it' using errcode='22023'; end if;
  insert into fabrik_private.shared_login(login_id,scope_id,service,web_address,username,notes,secret_id,locked_fields,added_by,changed_by)
  values(p_new_id,sid,btrim(p_service),nullif(btrim(p_web_address),''),btrim(p_username),null,null,p_locked_fields,a.actor_id,a.actor_id)
  returning * into l;
  fields:=array['password'];
  insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username)
  values(a.actor_id,l.login_id,l.scope_id,'login_added',l.service,l.username);
 else
  select * into was from fabrik_private.shared_login where login_id=p_login for update;
  if not found then raise exception 'No shared login has that login_id' using errcode='22023'; end if;
  if not fabrik_private.keeps_logins_in(was.scope_id) then
   raise exception 'Only an administrator, or the owner of the private scope it is in, changes a shared login' using errcode='42501'; end if;
  if was.locked_fields is not null and not exists(select 1 from fabrik_private.login_share where login_id=p_login and actor_id=a.actor_id) and not new_key then
   raise exception 'That login hasn''t been shared with your vault yet' using errcode='55000'; end if;
  if was.locked_fields is null and (p_locked_fields is null or not new_key) then
   raise exception 'A login moves to the vault with its locked fields and a new key' using errcode='22023'; end if;
  if new_key and p_locked_fields is null then
   raise exception 'A new key comes with the login''s fields locked under it' using errcode='22023'; end if;
  if p_locked_fields is not null and was.locked_fields is not null and not new_key
   and not exists(select 1 from fabrik_private.login_share where login_id=p_login and actor_id=a.actor_id) then
   raise exception 'That login hasn''t been shared with your vault yet' using errcode='55000'; end if;
  l:=was;
  if sid is not null then l.scope_id:=sid; end if;
  if p_service is not null then
   if btrim(p_service)='' then raise exception 'A shared login keeps a service' using errcode='22023'; end if;
   l.service:=btrim(p_service); end if;
  if p_username is not null then
   if btrim(p_username)='' then raise exception 'A shared login keeps a username' using errcode='22023'; end if;
   l.username:=btrim(p_username); end if;
  if p_web_address is not null then l.web_address:=nullif(btrim(p_web_address),''); end if;
  if p_locked_fields is not null then l.locked_fields:=p_locked_fields; l.notes:=null; end if;
  fields:=array_remove(array[
   case when l.scope_id is distinct from was.scope_id then 'scope' end,
   case when l.service is distinct from was.service then 'service' end,
   case when l.web_address is distinct from was.web_address then 'web_address' end,
   case when l.username is distinct from was.username then 'username' end],null)
   ||coalesce((select array_agg(f) from unnest(p_fields) f where f in ('password','notes')),'{}');
  if 'password'=any(fields) then
   l.previous_changed_at:=was.password_changed_at; l.password_changed_at:=clock_timestamp(); l.change_asked_at:=null; end if;
  l.changed_at:=clock_timestamp(); l.changed_by:=a.actor_id;
  update fabrik_private.shared_login x set scope_id=l.scope_id,service=l.service,web_address=l.web_address,username=l.username,
   notes=l.notes,locked_fields=l.locked_fields,password_changed_at=l.password_changed_at,previous_changed_at=l.previous_changed_at,
   change_asked_at=l.change_asked_at,changed_at=l.changed_at,changed_by=l.changed_by
  where x.login_id=l.login_id returning * into l;
  if cardinality(fields)>0 then
   insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username,fields)
   values(a.actor_id,l.login_id,l.scope_id,'login_changed',l.service,l.username,fields);
  end if;
 end if;
 if new_key then
  delete from fabrik_private.login_share where login_id=l.login_id;
  for e in select key, value from jsonb_each_text(p_shares) loop
   if not exists(select 1 from fabrik_private.vault_key where actor_id=e.key::uuid) or not fabrik_private.opens_logins_for(e.key::uuid,l.scope_id) then
    raise exception 'A copy of the key goes only to someone who opens the login and has a vault key' using errcode='22023'; end if;
   insert into fabrik_private.login_share(login_id,actor_id,shared_key,shared_by) values(l.login_id,e.key::uuid,e.value,a.actor_id);
  end loop;
 end if;
 if coalesce(p_retire_vault,false) and (l.secret_id is not null or l.previous_secret_id is not null) then
  update fabrik_private.shared_login set secret_id=null,previous_secret_id=null where login_id=l.login_id;
  if l.secret_id is not null then perform fabrik_private.login_secret_drop(l.secret_id); end if;
  if l.previous_secret_id is not null then perform fabrik_private.login_secret_drop(l.previous_secret_id); end if;
  select * into l from fabrik_private.shared_login where login_id=l.login_id;
 end if;
 return jsonb_build_object('saved',case when p_login is null then 'added' when cardinality(fields)=0 and not new_key then 'unchanged' else 'changed' end,
  'fields',to_jsonb(fields),'login',fabrik_private.login_json(l));
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.login_locked_save(uuid,uuid,text,text,text,text,text,jsonb,text[],boolean)
 from public, anon, authenticated;

insert into fabrik_private.schema_upgrade(id) values ('0037-new-key-needs-fields') on conflict (id) do nothing;
