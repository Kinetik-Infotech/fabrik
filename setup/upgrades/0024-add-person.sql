-- 0024-add-person
-- base: bde928a
-- redeploy: fabrik-apps

create or replace function fabrik_private.person_adder(p_auth_user uuid, p_aal text) returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
declare id uuid;
begin
 if fabrik_private.request_auth_uid() is not null or not pg_has_role(session_user,'fabrik_owner','MEMBER') then
  raise exception 'Adding a person requires the administrator login without an Auth identity' using errcode='42501'; end if;
 select actor_id into id from fabrik.actor
  where auth_user_id=p_auth_user and enabled and actor_kind='human' and authority_class='administrator';
 if id is null then raise exception 'Only an administrator adds a person to fabrik' using errcode='42501'; end if;
 if fabrik_private.second_factor_missing(p_auth_user,p_aal) then
  raise exception 'Sign in with a code from your authenticator app, then add the person' using errcode='42501'; end if;
 return id;
end $$;

create or replace function fabrik_private.add_person(p_adder uuid, p_aal text, p_auth_user uuid, p_name text,
 p_access text, p_template text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare admin uuid; a fabrik.actor; added boolean:=false; n text:=btrim(coalesce(p_name,''));
 access text:=lower(btrim(coalesce(p_access,''))); t text:=nullif(lower(btrim(coalesce(p_template,''))),''); applied jsonb;
begin
 admin:=fabrik_private.person_adder(p_adder,p_aal);
 if p_auth_user is null then raise exception 'The person''s sign-in is missing' using errcode='22023'; end if;
 if n='' or length(n)>200 then raise exception 'Give the person''s name, as fabrik should show it, in 200 characters at most' using errcode='22023'; end if;
 if access not in ('restricted','administrator') then raise exception 'A person is added as staff or as an administrator' using errcode='22023'; end if;
 if access='administrator' then
  if t is not null and t<>'administrator' then
   raise exception 'An administrator reads and changes every scope, so they are given no access template' using errcode='22023'; end if;
  t:=null;
 else
  if t='administrator' then raise exception 'The administrator template is for an administrator. Add the person as an administrator instead' using errcode='22023'; end if;
  if t is not null and not exists(select 1 from fabrik.access_template where code=t) then raise exception 'There is no access template %',t using errcode='22023'; end if;
 end if;
 select * into a from fabrik.actor where auth_user_id=p_auth_user;
 if not found then
  begin
   perform fabrik_private.provision_actor(admin,p_auth_user,n,'human',null,access,false);
   added:=true;
  exception when unique_violation then null;
  end;
  select * into a from fabrik.actor where auth_user_id=p_auth_user;
 end if;
 if a.actor_kind<>'human' then raise exception 'That email is the sign-in of an agent in fabrik, not of a person' using errcode='22023'; end if;
 if not a.enabled then raise exception '% is in fabrik, but their access is turned off. Nothing was changed',a.display_name using errcode='22023'; end if;
 if t is not null and a.authority_class='restricted' then applied:=fabrik_private.apply_access_template(admin,a.actor_id,t); end if;
 return jsonb_build_object('added',added,'person_id',a.actor_id,'name',a.display_name,'access',a.authority_class,
  'template',case when applied is not null then t end,
  'issued',coalesce(jsonb_array_length(applied->'issued'),0),'already_held',coalesce((applied->>'already_held')::int,0));
end $$;

revoke all on function fabrik_private.person_adder(uuid,text), fabrik_private.add_person(uuid,text,uuid,text,text,text)
 from public, anon, authenticated;

insert into fabrik_private.schema_upgrade(id) values ('0024-add-person') on conflict (id) do nothing;
