-- 0025-vault-keys
-- base: 17fc156
-- redeploy: fabrik-apps
-- A shared login's password is locked in the person's browser, on the Login card, before fabrik keeps it, so fabrik
-- holds it only locked. Each person who opens logins has a key pair: fabrik keeps its public key, and its private key
-- locked under the person's vault passphrase and Secret Key, which fabrik never sees. Each login's password, previous
-- password and notes are locked under the login's own item key, and the item key is locked once for each person who
-- opens the login, to their public key. The business has one recovery key pair: every person's private key is also
-- locked to its public key, and its private key to each administrator's public key, so an administrator restores a
-- person who forgot their passphrase. A person newly able to open a login waits until someone who opens it shares it
-- with them. A person no longer able to open a login loses their copy, and the login is marked to have its password
-- changed. A person also keeps logins of their own in their private scope, which they alone add, change and remove,
-- and which no administrator opens by office. The functions take and give only locked data. The Data API refuses them to every token: the fabrik-apps
-- function calls them as the person, over its own database connection, for the Login card alone.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
-- Each person's key pair. public_key is SPKI, in base64url. locked_private_key is the private key, locked under the
-- person's unlock key, and recovery_copy the same private key locked to the recovery key, both as the card writes them.
create table if not exists fabrik_private.vault_key (
 actor_id uuid primary key references fabrik.actor(actor_id),
 public_key text not null check (length(public_key) between 40 and 400 and public_key ~ '^[A-Za-z0-9_-]+$'),
 locked_private_key text not null check (length(locked_private_key) between 40 and 2000),
 salt text not null check (length(salt) between 16 and 64),
 recovery_copy text not null check (length(recovery_copy) between 40 and 2000),
 made_at timestamptz not null default clock_timestamp(),
 changed_at timestamptz not null default clock_timestamp()
);
alter table fabrik_private.vault_key enable row level security;
revoke all on fabrik_private.vault_key from public, anon, authenticated;

-- The business's one recovery key pair, and its private key locked to each administrator who holds it.
create table if not exists fabrik_private.vault_recovery (
 only_one boolean primary key default true check (only_one),
 public_key text not null check (length(public_key) between 40 and 400 and public_key ~ '^[A-Za-z0-9_-]+$'),
 made_by uuid not null references fabrik.actor(actor_id),
 made_at timestamptz not null default clock_timestamp()
);
alter table fabrik_private.vault_recovery enable row level security;
revoke all on fabrik_private.vault_recovery from public, anon, authenticated;
create table if not exists fabrik_private.vault_recovery_share (
 actor_id uuid primary key references fabrik.actor(actor_id),
 shared_key text not null check (length(shared_key) between 40 and 2000),
 shared_by uuid not null references fabrik.actor(actor_id),
 shared_at timestamptz not null default clock_timestamp()
);
create index if not exists vault_recovery_share_by_idx on fabrik_private.vault_recovery_share(shared_by);
alter table fabrik_private.vault_recovery_share enable row level security;
revoke all on fabrik_private.vault_recovery_share from public, anon, authenticated;

-- A person who forgot their passphrase asks to be restored. Their card makes a stand-in key pair, locked under the new
-- passphrase and Secret Key. An administrator's card unlocks the person's private key with the recovery key and locks
-- it to the stand-in's public key, as shared_key. The person's card then locks their private key again, and the row goes.
create table if not exists fabrik_private.vault_restore (
 actor_id uuid primary key references fabrik.actor(actor_id),
 public_key text not null check (length(public_key) between 40 and 400 and public_key ~ '^[A-Za-z0-9_-]+$'),
 locked_private_key text not null check (length(locked_private_key) between 40 and 2000),
 salt text not null check (length(salt) between 16 and 64),
 asked_at timestamptz not null default clock_timestamp(),
 shared_key text check (length(shared_key) between 40 and 2000),
 given_by uuid references fabrik.actor(actor_id),
 given_at timestamptz
);
create index if not exists vault_restore_given_by_idx on fabrik_private.vault_restore(given_by);
alter table fabrik_private.vault_restore enable row level security;
revoke all on fabrik_private.vault_restore from public, anon, authenticated;

-- A login's locked fields, and whether its password should be changed since someone lost access to it. A login moved
-- to the card's locking has locked_fields and no secret_id.
alter table fabrik_private.shared_login alter column secret_id drop not null;
alter table fabrik_private.shared_login add column if not exists locked_fields text check (length(locked_fields)<=20000);
alter table fabrik_private.shared_login add column if not exists change_asked_at timestamptz;

-- A login's item key, locked to one person's public key.
create table if not exists fabrik_private.login_share (
 login_id uuid not null references fabrik_private.shared_login(login_id) on delete cascade,
 actor_id uuid not null references fabrik.actor(actor_id),
 shared_key text not null check (length(shared_key) between 40 and 2000),
 shared_by uuid not null references fabrik.actor(actor_id),
 shared_at timestamptz not null default clock_timestamp(),
 primary key (login_id, actor_id)
);
create index if not exists login_share_actor_idx on fabrik_private.login_share(actor_id);
create index if not exists login_share_by_idx on fabrik_private.login_share(shared_by);
alter table fabrik_private.login_share enable row level security;
revoke all on fabrik_private.login_share from public, anon, authenticated;

-- A vault event has no login: service is 'Vault' and username names the person.
alter table fabrik_private.shared_login_event alter column login_id drop not null;
alter table fabrik_private.shared_login_event alter column scope_id drop not null;
alter table fabrik_private.shared_login_event drop constraint if exists shared_login_event_event_check;
alter table fabrik_private.shared_login_event add constraint shared_login_event_event_check check (event in
 ('login_added','login_changed','login_removed','login_opened','login_shared','login_unshared',
  'vault_made','vault_changed','vault_restore_asked','vault_restore_given','vault_restored','vault_recovery_shared'));

grant select, insert, update, delete on fabrik_private.vault_key, fabrik_private.vault_recovery, fabrik_private.vault_recovery_share,
 fabrik_private.vault_restore, fabrik_private.login_share to fabrik_writer;
reset role;

drop policy if exists vault_key_writer_all on fabrik_private.vault_key;
create policy vault_key_writer_all on fabrik_private.vault_key for all to fabrik_writer using (true) with check (true);
drop policy if exists vault_recovery_writer_all on fabrik_private.vault_recovery;
create policy vault_recovery_writer_all on fabrik_private.vault_recovery for all to fabrik_writer using (true) with check (true);
drop policy if exists vault_recovery_share_writer_all on fabrik_private.vault_recovery_share;
create policy vault_recovery_share_writer_all on fabrik_private.vault_recovery_share for all to fabrik_writer using (true) with check (true);
drop policy if exists vault_restore_writer_all on fabrik_private.vault_restore;
create policy vault_restore_writer_all on fabrik_private.vault_restore for all to fabrik_writer using (true) with check (true);
drop policy if exists login_share_writer_all on fabrik_private.login_share;
create policy login_share_writer_all on fabrik_private.login_share for all to fabrik_writer using (true) with check (true);

-- A shared login as fabrik gives it, without its password, now saying whether it is locked on the card and whether
-- its password should be changed.
grant create on schema fabrik_private to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik_private.login_json(l fabrik_private.shared_login) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('login_id',l.login_id,'scope_id',l.scope_id,'scope_name',fabrik_private.scope_name(l.scope_id),
  'service',l.service,'web_address',l.web_address,'username',l.username,
  'notes',case when l.locked_fields is null then l.notes end,
  'password_changed_at',l.password_changed_at,'has_previous',l.previous_secret_id is not null,
  'locked',l.locked_fields is not null,'change_asked_at',l.change_asked_at,
  'private',coalesce((select x.is_private from fabrik.scope x where x.scope_id=l.scope_id),false),
  'changed_at',l.changed_at,'changed_by_name',fabrik_private.actor_name(l.changed_by))
$$;

reset role;
revoke create on schema fabrik_private from fabrik_reader;

-- Whether an actor, not only the signed-in one, opens the logins of a scope: an enabled person whose grant there holds
-- read, for every record of its kinds. Owned by fabrik_identity, which reads every actor, as read_grants is.
grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
create or replace function fabrik_private.opens_logins_for(p_actor uuid, p_scope uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.actor a where a.actor_id=p_actor and a.actor_kind='human' and a.enabled)
  and exists(select 1 from fabrik_private.read_grants(p_actor) g
  where g.scope_id=p_scope and not g.own_records and g.record_id is null)
$$;
reset role;
revoke create on schema fabrik_private from fabrik_identity;
revoke all on function fabrik_private.opens_logins_for(uuid,uuid) from public, anon, authenticated;
grant execute on function fabrik_private.opens_logins_for(uuid,uuid) to fabrik_owner, fabrik_writer, fabrik_reader;

-- The bodies. A refusal names no value given.
grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;

-- Whether the signed-in person adds, changes and removes the logins of a scope: an administrator, in a scope that is
-- not private; the owner, in their own private scope that isn't a sessions scope.
create or replace function fabrik_private.keeps_logins_in(p_scope uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.scope s, lateral (select fabrik_private.current_actor() a) x
  where s.scope_id=p_scope and s.enabled and (x.a).actor_kind='human'
   and case when s.is_private then s.owner_actor_id=(x.a).actor_id and not starts_with(s.code,'sessions_')
    else (x.a).authority_class='administrator' end)
$$;

-- Removes a login, for an administrator in a scope that is not private, or the owner of its private scope.
create or replace function fabrik_private.remove_login(p_login uuid) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; l fabrik_private.shared_login;
begin
 a:=fabrik_private.current_actor();
 select * into l from fabrik_private.shared_login where login_id=p_login;
 if l.login_id is null or not fabrik_private.keeps_logins_in(l.scope_id) then
  raise exception 'Only an administrator, or the owner of the private scope it is in, removes a shared login' using errcode='42501'; end if;
 delete from fabrik_private.shared_login where login_id=p_login;
 if l.secret_id is not null then perform fabrik_private.login_secret_drop(l.secret_id); end if;
 if l.previous_secret_id is not null then perform fabrik_private.login_secret_drop(l.previous_secret_id); end if;
 insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username)
 values(a.actor_id,l.login_id,l.scope_id,'login_removed',l.service,l.username);
 return jsonb_build_object('removed',true,'login_id',l.login_id,'service',l.service,'username',l.username);
end $$;

-- The signed-in person, refused unless a person.
create or replace function fabrik_private.vault_person() returns fabrik.actor
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 if a.actor_id is null or a.actor_kind<>'human' then
  raise exception 'Only a person opens the password vault, on the Login card' using errcode='42501'; end if;
 return a;
end $$;

create or replace function fabrik_private.vault_event(p_actor uuid, p_event text, p_person uuid) returns void
language sql volatile security definer set search_path=pg_catalog as $$
 insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username)
 values(p_actor,null,null,p_event,'Vault',coalesce(fabrik_private.actor_name(p_person),'someone'))
$$;

-- Takes away each copy held by someone who no longer opens its login's scope, and marks those logins to have their
-- passwords changed.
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
end $$;

-- What the person's card needs to unlock the vault and keep it in order.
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
  'key',case when k.actor_id is not null then jsonb_build_object('public_key',k.public_key,'locked_private_key',k.locked_private_key,'salt',k.salt) end,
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
    where r.shared_key is null and r.actor_id<>a.actor_id),'[]'::jsonb),
   'recovery_waiting',coalesce((select jsonb_agg(jsonb_build_object('actor_id',vk.actor_id,'name',fabrik_private.actor_name(vk.actor_id),
     'public_key',vk.public_key) order by vk.actor_id)
    from fabrik_private.vault_key vk join fabrik.actor x on x.actor_id=vk.actor_id
    where x.enabled and x.actor_kind='human' and x.authority_class='administrator'
     and not exists(select 1 from fabrik_private.vault_recovery_share s where s.actor_id=vk.actor_id)),'[]'::jsonb),
   'to_move',coalesce((select jsonb_agg(jsonb_build_object('login_id',l.login_id,'scope_id',l.scope_id,'service',l.service,'username',l.username)
     order by lower(l.service),lower(l.username))
    from fabrik_private.shared_login l where l.locked_fields is null),'[]'::jsonb));
 end if;
 return out;
end $$;

-- Saves the person's key pair the first time, or locks their private key again under a new passphrase or Secret Key.
-- The first administrator to save one also makes the business's recovery key: p_recovery_public_key, and
-- p_recovery_share, its private key locked to their own public key.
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
  update fabrik_private.vault_key set locked_private_key=p_locked_private_key,salt=p_salt,changed_at=clock_timestamp()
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
 return jsonb_build_object('given',true);
end $$;

-- A person who forgot their passphrase asks to be restored, with a stand-in key pair locked under the new one.
create or replace function fabrik_private.vault_restore_ask(p_public_key text, p_locked_private_key text, p_salt text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.vault_person();
 if not exists(select 1 from fabrik_private.vault_key where actor_id=a.actor_id) then
  raise exception 'Your vault has no key yet, so there is nothing to restore' using errcode='22023'; end if;
 insert into fabrik_private.vault_restore(actor_id,public_key,locked_private_key,salt) values(a.actor_id,p_public_key,p_locked_private_key,p_salt)
 on conflict (actor_id) do update set public_key=excluded.public_key,locked_private_key=excluded.locked_private_key,salt=excluded.salt,
  asked_at=clock_timestamp(),shared_key=null,given_by=null,given_at=null;
 perform fabrik_private.vault_event(a.actor_id,'vault_restore_asked',a.actor_id);
 return jsonb_build_object('asked',true);
end $$;

-- An administrator gives a person who asked their private key, locked to the stand-in's public key.
create or replace function fabrik_private.vault_restore_give(p_actor uuid, p_shared_key text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.vault_person();
 if a.authority_class<>'administrator' or not exists(select 1 from fabrik_private.vault_recovery_share where actor_id=a.actor_id) then
  raise exception 'Only an administrator who holds the recovery key restores a vault' using errcode='42501'; end if;
 if p_actor=a.actor_id then raise exception 'Another administrator restores your vault' using errcode='42501'; end if;
 update fabrik_private.vault_restore set shared_key=p_shared_key,given_by=a.actor_id,given_at=clock_timestamp()
  where actor_id=p_actor and shared_key is null;
 if not found then raise exception 'That person hasn''t asked for their vault to be restored' using errcode='22023'; end if;
 perform fabrik_private.vault_event(a.actor_id,'vault_restore_given',p_actor);
 return jsonb_build_object('given',true);
end $$;

-- The person's card locks their restored private key under the new passphrase and Secret Key.
create or replace function fabrik_private.vault_restore_finish(p_locked_private_key text, p_salt text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.vault_person();
 delete from fabrik_private.vault_restore where actor_id=a.actor_id and shared_key is not null;
 if not found then raise exception 'No administrator has restored your vault yet' using errcode='55000'; end if;
 update fabrik_private.vault_key set locked_private_key=p_locked_private_key,salt=p_salt,changed_at=clock_timestamp() where actor_id=a.actor_id;
 perform fabrik_private.vault_event(a.actor_id,'vault_restored',a.actor_id);
 return jsonb_build_object('restored',true);
end $$;

-- Everyone who opens a scope's logins, as people, with their public key, or null for one who hasn't made a key yet.
create or replace function fabrik_private.vault_openers(p_scope uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.vault_person();
 if not fabrik_private.opens_logins(p_scope) then raise exception 'That scope''s logins aren''t ones you open' using errcode='42501'; end if;
 return jsonb_build_object('people',coalesce((select jsonb_agg(jsonb_build_object('actor_id',x.actor_id,'name',x.display_name,'public_key',k.public_key) order by x.display_name)
  from fabrik.actor x left join fabrik_private.vault_key k on k.actor_id=x.actor_id
  where x.actor_kind='human' and x.enabled and fabrik_private.opens_logins_for(x.actor_id,p_scope)),'[]'::jsonb));
end $$;

-- A login's locked fields and the person's own locked copy of its item key, logged as an opening.
create or replace function fabrik_private.login_locked_get(p_login text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; l fabrik_private.shared_login; s text;
begin
 a:=fabrik_private.vault_person();
 perform fabrik_private.vault_tidy();
 l:=fabrik_private.login_named(p_login);
 if l.login_id is null then raise exception 'No shared login by that name or id is one you may open' using errcode='42501'; end if;
 if l.locked_fields is null then raise exception 'That login hasn''t moved to the vault yet. An administrator moves it by unlocking their vault' using errcode='55000'; end if;
 select shared_key into s from fabrik_private.login_share where login_id=l.login_id and actor_id=a.actor_id;
 if s is null then raise exception 'That login hasn''t been shared with your vault yet. It is shared when someone who opens it next opens the Login card' using errcode='55000'; end if;
 insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username)
 values(a.actor_id,l.login_id,l.scope_id,'login_opened',l.service,l.username);
 return fabrik_private.login_json(l)||jsonb_build_object('locked_fields',l.locked_fields,'shared_key',s);
end $$;

-- Adds or changes a login with its fields locked. p_shares maps each actor id to their locked copy of the item key: on a
-- new login, whose id p_new_id the card chose, so the locked fields are bound to it, it holds the administrator's own copy, and on a change it replaces every copy, for a new item key. p_fields
-- names the locked fields changed, for the audit log. p_retire_vault deletes the login's passwords from Vault, once the
-- card has moved them.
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

-- Shares logins the person opens with others waiting for them: each item a login id, an actor id and their copy.
create or replace function fabrik_private.login_share_save(p_shares jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; e jsonb; l fabrik_private.shared_login; n int:=0; who uuid;
begin
 a:=fabrik_private.vault_person();
 if jsonb_typeof(p_shares)<>'array' then raise exception 'Shares are a list' using errcode='22023'; end if;
 for e in select value from jsonb_array_elements(p_shares) loop
  who:=(e->>'actor_id')::uuid;
  select * into l from fabrik_private.shared_login where login_id=(e->>'login_id')::uuid;
  if l.login_id is null or not exists(select 1 from fabrik_private.login_share where login_id=l.login_id and actor_id=a.actor_id) then
   raise exception 'You share only a login shared with your own vault' using errcode='42501'; end if;
  if not exists(select 1 from fabrik_private.vault_key where actor_id=who) or not fabrik_private.opens_logins_for(who,l.scope_id) then
   raise exception 'A login is shared only with someone who opens it and has a vault key' using errcode='22023'; end if;
  insert into fabrik_private.login_share(login_id,actor_id,shared_key,shared_by) values(l.login_id,who,e->>'shared_key',a.actor_id)
  on conflict (login_id,actor_id) do nothing;
  if found then
   n:=n+1;
   insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username,fields)
   values(a.actor_id,l.login_id,l.scope_id,'login_shared',l.service,fabrik_private.actor_name(who),'{}');
  end if;
 end loop;
 return jsonb_build_object('shared',n);
end $$;
-- Takes away the person's own copy of a login's key when their card can't open it, so they wait for it again and the
-- next person who opens the login shares it afresh.
create or replace function fabrik_private.login_share_drop(p_login uuid) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; l fabrik_private.shared_login;
begin
 a:=fabrik_private.vault_person();
 delete from fabrik_private.login_share s where s.login_id=p_login and s.actor_id=a.actor_id;
 if not found then return jsonb_build_object('dropped',false); end if;
 select * into l from fabrik_private.shared_login where login_id=p_login;
 insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username,fields)
 values(a.actor_id,l.login_id,l.scope_id,'login_unshared',l.service,l.username,array['copy_unopened']);
 return jsonb_build_object('dropped',true);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.vault_person(), fabrik_private.vault_event(uuid,text,uuid), fabrik_private.vault_tidy(),
 fabrik_private.vault_get(), fabrik_private.vault_save(text,text,text,text,text,text), fabrik_private.vault_recovery_give(uuid,text),
 fabrik_private.vault_restore_ask(text,text,text), fabrik_private.vault_restore_give(uuid,text), fabrik_private.vault_restore_finish(text,text),
 fabrik_private.vault_openers(uuid), fabrik_private.login_locked_get(text), fabrik_private.login_share_drop(uuid),
 fabrik_private.keeps_logins_in(uuid),
 fabrik_private.login_locked_save(uuid,uuid,text,text,text,text,text,jsonb,text[],boolean), fabrik_private.login_share_save(jsonb)
 from public, anon, authenticated;

-- The functions the Login card calls, through fabrik-apps alone. A permission refusal is logged, and given as
-- {"refused": true, "problem": ...}.
grant execute on function fabrik_private.keeps_logins_in(uuid) to fabrik_writer, fabrik_reader;

-- The logins the person opens, without passwords, as fabrik_find_logins gave them, each saying whether the person keeps
-- it, and the scopes the person keeps logins in, their own private scope first.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_find_logins(p_search text default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 return jsonb_build_object('administrator',a.actor_kind='human' and a.authority_class='administrator','logins',coalesce((
  select jsonb_agg(fabrik_private.login_json(l)||jsonb_build_object('keeps',fabrik_private.keeps_logins_in(l.scope_id)) order by lower(l.service),lower(l.username))
  from fabrik_private.shared_login l
  where fabrik_private.opens_logins(l.scope_id)
   and (nullif(btrim(p_search),'') is null or strpos(lower(concat_ws(' ',l.service,l.username,l.web_address)),lower(btrim(p_search)))>0)),'[]'::jsonb),
  'scopes',coalesce((select jsonb_agg(jsonb_build_object('scope_id',x.scope_id,'name',x.display_name,'private',x.is_private)
    order by x.is_private desc,lower(x.display_name))
   from fabrik.scope x where fabrik_private.keeps_logins_in(x.scope_id)),'[]'::jsonb));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;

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

insert into fabrik_private.schema_upgrade(id) values ('0025-vault-keys') on conflict (id) do nothing;
