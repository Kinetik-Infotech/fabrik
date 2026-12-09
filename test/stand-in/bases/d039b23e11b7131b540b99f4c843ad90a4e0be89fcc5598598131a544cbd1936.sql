-- fabrik: new-project setup.
-- Builds the fabrik schema on a NEW, EMPTY Supabase project, in its final state.
-- Run once, top to bottom, in the SQL Editor as the project's postgres login
-- (or through apply_migration). It has no BEGIN/COMMIT: sent as one request, it runs as
-- one implicit transaction, so a failure leaves nothing behind. Uses SET ROLE, not SET LOCAL.
-- It carries no data. Create the first administrator and scope afterwards with bootstrap.sql.

-- ===================================================================
-- 1. Internal roles (NOLOGIN). The postgres login is a member of all four.
-- ===================================================================
create role fabrik_owner nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role fabrik_identity nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role fabrik_writer nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
create role fabrik_reader nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
-- Membership lets postgres assign ownership, administer, and pass the administrator-login checks.
grant fabrik_owner, fabrik_identity, fabrik_writer, fabrik_reader to postgres with inherit true, set true;

-- ===================================================================
-- 2. Schemas
-- ===================================================================
create schema fabrik authorization fabrik_owner;
create schema fabrik_private authorization fabrik_owner;
revoke all on schema fabrik, fabrik_private from public;
grant usage on schema fabrik to fabrik_identity, fabrik_writer, fabrik_reader;
grant usage on schema fabrik_private to fabrik_identity, fabrik_writer, fabrik_reader;
-- Global, not IN SCHEMA: a per-schema revoke cannot remove PostgreSQL's global default grant to
-- PUBLIC. postgres keeps its defaults; its one function here is revoked explicitly.
alter default privileges for role fabrik_owner, fabrik_identity, fabrik_writer, fabrik_reader
 revoke execute on functions from public;

-- ===================================================================
-- 3. Tables, constraints and indexes (owned by fabrik_owner)
-- ===================================================================
set role fabrik_owner;

create table fabrik.actor (
 actor_id uuid primary key default gen_random_uuid(),
 display_name text not null check (length(btrim(display_name)) between 1 and 200),
 actor_kind text not null check (actor_kind in ('human','agent','application')),
 accountable_human_id uuid not null references fabrik.actor(actor_id) deferrable initially deferred,
 authority_class text not null check (authority_class in ('administrator','restricted')),
 requires_human_approval boolean not null default false,
 enabled boolean not null default false,
 check (actor_kind <> 'human' or accountable_human_id = actor_id),
 check (authority_class <> 'administrator' or not requires_human_approval),
 -- An application never administers, approves or waits for approval.
 check (actor_kind <> 'application' or (authority_class = 'restricted' and not requires_human_approval))
);
create index actor_accountable_idx on fabrik.actor(accountable_human_id);

reset role;
-- Added as postgres: fabrik_owner has no REFERENCES privilege on auth.users,
-- and postgres cannot grant it one (Supabase protects the auth schema).
alter table fabrik.actor add column auth_user_id uuid unique references auth.users(id);
set role fabrik_owner;

create table fabrik.scope (
 scope_id uuid primary key default gen_random_uuid(),
 code text not null unique check(code ~ '^[a-z][a-z0-9_]{0,62}$'),
 display_name text not null check(length(btrim(display_name)) between 1 and 200),
 description text not null check(length(btrim(description)) between 1 and 4000),
 enabled boolean not null default true,
 created_by uuid not null references fabrik.actor(actor_id),
 created_at timestamptz not null default clock_timestamp(),
 -- Why the scope was added, for a scope added with fabrik_add_scope; null for the scopes setup makes.
 created_reason text check (created_reason is null or length(btrim(created_reason)) between 1 and 4000)
);
create index scope_creator_idx on fabrik.scope(created_by);

create table fabrik.record (
 record_id uuid primary key,
 kind text not null check (kind in ('activity','decision','model','evidence')),
 created_by uuid not null references fabrik.actor(actor_id),
 created_at timestamptz not null default clock_timestamp(),
 scope_id uuid not null references fabrik.scope(scope_id),
 deleted_at timestamptz
);
create index record_creator_idx on fabrik.record(created_by);
create index record_scope_kind_idx on fabrik.record(scope_id,kind,record_id);

create table fabrik.authorisation (
 authorisation_id uuid primary key default gen_random_uuid(),
 executor_actor_id uuid not null references fabrik.actor(actor_id),
 accountable_human_id uuid not null references fabrik.actor(actor_id),
 issued_by_actor_id uuid not null references fabrik.actor(actor_id),
 revoked_by_actor_id uuid references fabrik.actor(actor_id),
 mode text not null check (mode in ('standing_permission','explicit_approval')),
 issuance_request_id uuid not null,
 issuance_hash text not null check (issuance_hash ~ '^[0-9a-f]{64}$'),
 record_kinds text[] not null check (cardinality(record_kinds)>0 and record_kinds <@ array['activity','decision','model','evidence']::text[] and array_position(record_kinds,null) is null),
 record_id uuid references fabrik.record(record_id),
 allowed_actions text[] not null check (cardinality(allowed_actions)>0 and allowed_actions <@ array['read','create','edit','start','hold','complete','reopen','cancel','decide','delete']::text[] and array_position(allowed_actions,null) is null),
 request_id uuid,
 own_records boolean not null default false,
 request_payload jsonb,
 request_hash text check (request_hash ~ '^[0-9a-f]{64}$'),
 issued_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz,
 revoked_at timestamptz,
 consumed_version_id uuid unique,
 consumed_deletion_id uuid unique,
 reason text not null check (length(btrim(reason)) between 1 and 4000),
 revocation_reason text,
 scope_id uuid not null references fabrik.scope(scope_id),
 unique (issued_by_actor_id, issuance_request_id),
 unique (authorisation_id, executor_actor_id, accountable_human_id, mode),
 check (expires_at is null or expires_at > issued_at),
 check ((revoked_at is null and revoked_by_actor_id is null and revocation_reason is null) or
        (revoked_at is not null and revoked_by_actor_id is not null and revocation_reason is not null and length(btrim(revocation_reason)) between 1 and 4000)),
 check ((mode = 'standing_permission' and request_id is null and request_payload is null and request_hash is null and consumed_version_id is null and consumed_deletion_id is null) or
        (mode = 'explicit_approval' and request_id is not null and request_payload is not null and jsonb_typeof(request_payload)='object' and request_hash is not null and expires_at is not null)),
 check (consumed_version_id is null or consumed_deletion_id is null),
 check (request_payload is null or octet_length(request_payload::text) <= 262144),
 constraint authorisation_own_records_check check (not own_records or (record_id is null and mode='standing_permission' and 'read'=any(allowed_actions) and not 'delete'=any(allowed_actions)))
);
create index authorisation_executor_idx on fabrik.authorisation(executor_actor_id, accountable_human_id);
create index authorisation_human_idx on fabrik.authorisation(accountable_human_id);
create index authorisation_issuer_idx on fabrik.authorisation(issued_by_actor_id);
create index authorisation_revoker_idx on fabrik.authorisation(revoked_by_actor_id);
create index authorisation_record_idx on fabrik.authorisation(record_id);
create index authorisation_live_idx on fabrik.authorisation(executor_actor_id, expires_at) where revoked_at is null;
create index authorisation_consumed_pair_idx on fabrik.authorisation(consumed_version_id,authorisation_id);
create index authorisation_scope_idx on fabrik.authorisation(scope_id);
create index authorisation_executor_scope_idx on fabrik.authorisation(executor_actor_id,scope_id,mode) where revoked_at is null;

create sequence fabrik.change_no_seq as bigint;
create table fabrik.record_version (
 version_id uuid primary key default gen_random_uuid(),
 record_id uuid not null references fabrik.record(record_id),
 version_number integer not null check (version_number > 0),
 previous_version_id uuid,
 change_no bigint not null unique check (change_no > 0),
 request_id uuid not null unique,
 request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
 recorded_at timestamptz not null default clock_timestamp(),
 executor_actor_id uuid not null references fabrik.actor(actor_id),
 accountable_human_id uuid not null references fabrik.actor(actor_id),
 authority_mode text not null check (authority_mode in ('standing_permission','explicit_approval')),
 authorisation_id uuid not null,
 title text not null check (length(btrim(title)) between 1 and 500),
 change_reason text not null check (length(btrim(change_reason)) between 1 and 4000),
 payload_version integer not null default 1 check (payload_version = 1),
 payload jsonb not null check (jsonb_typeof(payload)='object' and octet_length(payload::text)<=262144),
 unique (record_id,version_number),
 unique (version_id,record_id),
 unique (version_id,authorisation_id),
 foreign key (previous_version_id,record_id) references fabrik.record_version(version_id,record_id),
 -- A version keeps the id of the grant it was saved under, without a link to it, so a scope's
 -- grants can go with the scope once its records have moved out.
 check ((version_number=1 and previous_version_id is null) or (version_number>1 and previous_version_id is not null))
);
alter table fabrik.authorisation add constraint authorisation_consumed_fk
 foreign key (consumed_version_id,authorisation_id) references fabrik.record_version(version_id,authorisation_id)
 deferrable initially deferred;
create unique index version_approval_once_idx on fabrik.record_version(authorisation_id) where authority_mode='explicit_approval';
create index version_authorisation_idx on fabrik.record_version(authorisation_id,executor_actor_id,accountable_human_id,authority_mode);
create index version_record_cutoff_idx on fabrik.record_version(record_id,change_no desc);
create index version_previous_idx on fabrik.record_version(previous_version_id,record_id);
create index version_executor_idx on fabrik.record_version(executor_actor_id);
create index version_human_idx on fabrik.record_version(accountable_human_id);
-- A record that came from another system carries payload.source {system, id}. A lookup by that id reads only the
-- versions that have a source, so the index is partial; it covers every version of those records, and the lookup
-- keeps the current one. An expression index on the payload needs no new column to keep in step with a save.
create index version_source_idx on fabrik.record_version((payload->'source'->>'id'),(payload->'source'->>'system'))
 where payload->'source' is not null;
-- The connector's lookups by a record's type, payload.type, read only the versions of that type.
create index version_type_idx on fabrik.record_version((payload->>'type')) where payload->>'type' is not null;

-- The relations a link may carry, a governed list. A link names one of these codes. A relation with
-- single_parent allows one link of it from a version. fabrik_save_relation_type adds one or changes
-- its description; the four below are seeded.
create table fabrik.relation_type (
 code text primary key check (code ~ '^[a-z]+(_[a-z]+)*$' and length(code)<=100),
 description text not null check (length(btrim(description)) between 1 and 1000),
 single_parent boolean not null default false,
 record_id uuid unique references fabrik.record(record_id),
 version_id uuid unique references fabrik.record_version(version_id)
);
insert into fabrik.relation_type(code,description,single_parent) values
 ('supports','The source gives evidence for the target.',false),
 ('describes','The source describes the target.',false),
 ('parent','The target is the plan this activity belongs to; an activity has one.',true),
 ('depends_on','The source waits on the target.',false),
 ('has_task','The source project holds the target task.',false),
 ('blocks','The source task must finish before the target task can start.',false),
 ('has_step','The source workflow has the target as one of its steps.',false),
 ('member_of','The source person or organisation belongs to the target group.',false),
 ('authored','The source person wrote the target.',false),
 ('mentions','The source names the target.',false);

create table fabrik.version_link (
 link_id uuid primary key default gen_random_uuid(),
 source_version_id uuid not null references fabrik.record_version(version_id),
 target_version_id uuid not null references fabrik.record_version(version_id),
 relation text not null references fabrik.relation_type(code),
 locator text check (length(locator)<=2000),
 note text check (length(note)<=4000),
 check (source_version_id <> target_version_id),
 unique nulls not distinct (source_version_id,target_version_id,relation,locator)
);
create index link_target_idx on fabrik.version_link(target_version_id);
create index link_relation_idx on fabrik.version_link(relation);

-- One row per deleted record, written only by the deletion. It keeps who, when, why and under
-- which approval, and a SHA-256 of the content removed, never the content.
create table fabrik.record_deletion (
 deletion_id uuid primary key default gen_random_uuid(),
 request_id uuid not null unique,
 record_id uuid not null unique references fabrik.record(record_id),
 kind text not null,
 scope_id uuid not null references fabrik.scope(scope_id),
 executor_actor_id uuid not null references fabrik.actor(actor_id),
 accountable_human_id uuid not null references fabrik.actor(actor_id),
 authorisation_id uuid not null references fabrik.authorisation(authorisation_id),
 reason text not null check (length(btrim(reason)) between 1 and 4000),
 deleted_at timestamptz not null default clock_timestamp(),
 versions_emptied integer not null check (versions_emptied > 0),
 links_emptied integer not null check (links_emptied >= 0),
 approvals_emptied integer not null check (approvals_emptied >= 0),
 content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$')
);
create index record_deletion_scope_idx on fabrik.record_deletion(scope_id);
create index record_deletion_executor_idx on fabrik.record_deletion(executor_actor_id);
create index record_deletion_human_idx on fabrik.record_deletion(accountable_human_id);
create index record_deletion_authorisation_idx on fabrik.record_deletion(authorisation_id);
alter table fabrik.authorisation add constraint authorisation_consumed_deletion_fk
 foreign key (consumed_deletion_id) references fabrik.record_deletion(deletion_id) deferrable initially deferred;

-- The upgrades this build already contains, and each upgrade applied later. See the setup
-- skill's Upgrades section.
create table fabrik_private.schema_upgrade (
 id text primary key check (id ~ '^[0-9]{4}-[a-z0-9-]+$'),
 applied_at timestamptz not null default clock_timestamp(),
 applied_by_login name not null default session_user
);
revoke all on fabrik_private.schema_upgrade from public;

-- Append-only actor history, written only by the actor trigger. changed_by_actor_id is the
-- administrator who approved the change; for the very first administrator, themselves.
create table fabrik.actor_change (
 change_id bigint generated always as identity primary key,
 actor_id uuid not null references fabrik.actor(actor_id),
 field text not null,
 old_value jsonb,
 new_value jsonb,
 changed_at timestamptz not null default clock_timestamp(),
 changed_by_login name not null default session_user,
 changed_by_actor_id uuid not null references fabrik.actor(actor_id)
);
create index actor_change_actor_time_idx on fabrik.actor_change(actor_id,changed_at);
create index actor_change_changed_by_idx on fabrik.actor_change(changed_by_actor_id);

alter table fabrik.actor enable row level security;
alter table fabrik.scope enable row level security;
alter table fabrik.record enable row level security;
alter table fabrik.authorisation enable row level security;
alter table fabrik.record_version enable row level security;
alter table fabrik.version_link enable row level security;
alter table fabrik.relation_type enable row level security;
alter table fabrik.actor_change enable row level security;
alter table fabrik.record_deletion enable row level security;

-- Table privileges for the internal roles only. No client role receives any.
revoke all on all tables in schema fabrik from public;
revoke all on all sequences in schema fabrik from public;
grant select on fabrik.actor, fabrik.authorisation, fabrik.record, fabrik.record_version, fabrik.version_link, fabrik.scope, fabrik.record_deletion to fabrik_identity;
grant select on fabrik.actor, fabrik.record, fabrik.authorisation, fabrik.record_version, fabrik.version_link, fabrik.scope, fabrik.record_deletion to fabrik_writer, fabrik_reader;
grant insert on fabrik.record, fabrik.record_version, fabrik.version_link, fabrik.authorisation to fabrik_writer;
grant select on fabrik.relation_type to fabrik_identity, fabrik_writer, fabrik_reader;
grant insert, update on fabrik.relation_type to fabrik_writer;
grant update (revoked_at,revoked_by_actor_id,revocation_reason,consumed_version_id,consumed_deletion_id) on fabrik.authorisation to fabrik_writer;
grant usage on sequence fabrik.change_no_seq to fabrik_writer;

-- Function-creating roles need CREATE only while this script runs; revoked in section 5.
grant create on schema fabrik_private to fabrik_identity, fabrik_writer, fabrik_reader;
grant create on schema fabrik to fabrik_writer, fabrik_reader;
reset role;

-- ===================================================================
-- 4. Functions, each created by its owning role
-- ===================================================================

-- 4a. Owned by the postgres (management) login.
-- Supabase does not let postgres grant the auth schema to other roles.
-- This private wrapper returns only auth.uid(), with no access to Auth rows.
create function fabrik_private.request_auth_uid()
returns uuid language sql stable security definer set search_path=pg_catalog
as $$ select auth.uid() $$;

revoke all on function fabrik_private.request_auth_uid() from public, anon, authenticated;
grant execute on function fabrik_private.request_auth_uid() to fabrik_owner, fabrik_identity, fabrik_writer, fabrik_reader;

-- 4b. Owned by fabrik_identity: identity, authority and scope checks.
set role fabrik_identity;

CREATE OR REPLACE FUNCTION fabrik_private.authority_live(p_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
 select exists(select 1 from fabrik.authorisation z
 join fabrik.actor e on e.actor_id=z.executor_actor_id
 join fabrik.actor h on h.actor_id=z.accountable_human_id
 join fabrik.actor i on i.actor_id=z.issued_by_actor_id
 join fabrik.actor ih on ih.actor_id=i.accountable_human_id
 where exists(select 1 from fabrik.scope s where s.scope_id=z.scope_id and s.enabled) and z.authorisation_id=p_id and z.revoked_at is null and (z.expires_at is null or z.expires_at>clock_timestamp())
 and e.enabled and h.enabled and i.enabled and ih.enabled and h.actor_kind='human' and ih.actor_kind='human'
 and e.accountable_human_id=h.actor_id and i.authority_class='administrator')
$function$
;

-- Whether a record is the actor's own: its creator is the actor, or an actor answerable to the same
-- person.
create function fabrik_private.is_own_record(p_actor uuid, p_record uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.record r join fabrik.actor c on c.actor_id=r.created_by
  join fabrik.actor x on x.actor_id=p_actor where r.record_id=p_record and c.accountable_human_id=x.accountable_human_id)
$$;

CREATE OR REPLACE FUNCTION fabrik_private.scope_read_for(p_actor uuid, p_scope uuid, p_kind text, p_record uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
 select exists(select 1 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
 join fabrik.scope s on s.scope_id=p_scope
 where a.actor_id=p_actor and a.enabled and h.enabled and h.actor_kind='human' and (
 (a.authority_class='administrator')
 or (s.enabled and exists(select 1 from fabrik.authorisation z where z.executor_actor_id=a.actor_id
  and z.scope_id=s.scope_id and z.mode='standing_permission' and 'read'=any(z.allowed_actions)
  and (p_kind is null or p_kind=any(z.record_kinds))
  and (z.record_id is null or (p_record is not null and z.record_id=p_record))
  and (not z.own_records or (p_record is not null and fabrik_private.is_own_record(a.actor_id,p_record)))
  and fabrik_private.authority_live(z.authorisation_id)))))
$function$
;

CREATE OR REPLACE FUNCTION fabrik_private.current_actor()
 RETURNS fabrik.actor
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare a fabrik.actor;
begin
 select x.* into a from fabrik.actor x join fabrik.actor h on h.actor_id=x.accountable_human_id
 where x.auth_user_id=fabrik_private.request_auth_uid() and x.enabled and h.enabled and h.actor_kind='human';
 if not found then raise exception 'No enabled fabrik actor for this Auth user' using errcode='42501'; end if;
 return a;
end $function$
;

create or replace function fabrik_private.can_read_record(p_id uuid) returns boolean
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; r fabrik.record;
begin
 a:=fabrik_private.current_actor();
 select * into r from fabrik.record where record_id=p_id;
 if not found then return false; end if;
 return fabrik_private.scope_read_for(a.actor_id,r.scope_id,r.kind,r.record_id);
end $$;

-- Whether the current actor can read the scope as a whole. A grant limited to the actor's own
-- records does not make the scope readable as a whole.
create function fabrik_private.can_read_scope(p_scope uuid) returns boolean
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 if a.authority_class='administrator' then return exists(select 1 from fabrik.scope where scope_id=p_scope); end if;
 return exists(select 1 from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=p_scope
 and z.mode='standing_permission' and 'read'=any(z.allowed_actions) and not z.own_records and fabrik_private.authority_live(z.authorisation_id));
end $$;

-- Whether the current actor can see that the scope exists: any live read grant, limited or not.
create function fabrik_private.can_see_scope(p_scope uuid) returns boolean
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 if a.authority_class='administrator' then return exists(select 1 from fabrik.scope where scope_id=p_scope); end if;
 return exists(select 1 from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=p_scope
 and z.mode='standing_permission' and 'read'=any(z.allowed_actions) and fabrik_private.authority_live(z.authorisation_id));
end $$;

-- Whether the actor may create a record of the kind in the scope: whoever can read it, or a holder
-- of a live grant with create limited to the actor's own records.
create function fabrik_private.scope_insert_for(p_actor uuid, p_scope uuid, p_kind text) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik_private.scope_read_for(p_actor,p_scope,p_kind,null)
 or exists(select 1 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
  join fabrik.scope s on s.scope_id=p_scope and s.enabled
  join fabrik.authorisation z on z.executor_actor_id=a.actor_id and z.scope_id=s.scope_id
  where a.actor_id=p_actor and a.enabled and h.enabled and h.actor_kind='human'
   and z.mode='standing_permission' and z.own_records and 'create'=any(z.allowed_actions) and p_kind=any(z.record_kinds)
   and fabrik_private.authority_live(z.authorisation_id))
$$;

create or replace function fabrik_private.assert_request_scope(p jsonb,p_actor uuid) returns void
language plpgsql stable security definer set search_path=pg_catalog as $$
declare r fabrik.record; t record; l jsonb; sid uuid:=(p->>'scope_id')::uuid;
begin
 if not exists(select 1 from fabrik.scope where scope_id=sid and enabled) then
  raise exception 'Scope or record unavailable' using errcode='42501';
 end if;
 select * into r from fabrik.record where record_id=(p->>'record_id')::uuid;
 if found then
  if r.scope_id<>sid or r.kind<>p->>'kind' or not fabrik_private.scope_read_for(p_actor,sid,r.kind,r.record_id) then
   raise exception 'Scope or record unavailable' using errcode='42501';
  end if;
  if r.deleted_at is not null then raise exception 'The record was deleted' using errcode='23514'; end if;
 elsif not fabrik_private.scope_insert_for(p_actor,sid,p->>'kind') then
  raise exception 'Scope or record unavailable' using errcode='42501';
 end if;
 for l in select value from jsonb_array_elements(p->'links') loop
  select v.record_id,target_record.scope_id,target_record.kind,target_record.deleted_at into t from fabrik.record_version v join fabrik.record target_record using(record_id)
  where v.version_id=(l->>'target_version_id')::uuid;
  if not found or t.deleted_at is not null then raise exception 'Link target unavailable' using errcode='42501'; end if;
  if t.scope_id<>sid or not fabrik_private.scope_read_for(p_actor,sid,t.kind,t.record_id) then
   raise exception 'Link target unavailable' using errcode='42501';
  end if;
 end loop;
end $$;

create function fabrik_private.can_insert_record(p_scope uuid,p_kind text) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.scope where scope_id=p_scope and enabled)
 and fabrik_private.scope_insert_for((fabrik_private.current_actor()).actor_id,p_scope,p_kind)
$$;

create function fabrik_private.can_insert_version(p_record uuid,p_authorisation uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.record r join fabrik.authorisation z on z.scope_id=r.scope_id
 where r.record_id=p_record and z.authorisation_id=p_authorisation
 and z.executor_actor_id=(fabrik_private.current_actor()).actor_id
 and fabrik_private.authority_live(z.authorisation_id) and fabrik_private.can_read_record(r.record_id))
$$;

create function fabrik_private.can_link(p_source uuid,p_target uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.record_version sv join fabrik.record sr on sr.record_id=sv.record_id
 join fabrik.record_version tv on tv.version_id=p_target join fabrik.record tr on tr.record_id=tv.record_id
 where sv.version_id=p_source and sr.scope_id=tr.scope_id
 and fabrik_private.can_read_record(sr.record_id) and fabrik_private.can_read_record(tr.record_id))
$$;

create function fabrik_private.guard_actor_reference() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if not exists(select 1 from fabrik.actor where actor_id=new.accountable_human_id and actor_kind='human') then
  raise exception 'Accountable actor must be human' using errcode='23514';
 end if;
 return new;
end $$;

create function fabrik_private.acting_actor()
returns fabrik.actor language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; named text;
begin
 named:=nullif(current_setting('fabrik.provisioning_actor',true),'');
 if named is not null and fabrik_private.request_auth_uid() is null
    and pg_has_role(session_user,'fabrik_owner','MEMBER') then
  select x.* into a from fabrik.actor x join fabrik.actor h on h.actor_id=x.accountable_human_id
  where x.actor_id=named::uuid and x.enabled and x.authority_class='administrator' and h.enabled and h.actor_kind='human';
  if not found then raise exception 'Enabled administrator approver required' using errcode='42501'; end if;
  return a;
 end if;
 return fabrik_private.current_actor();
end $$;

-- An actor's name, by id: the reads name an actor's accountable person with it.
create function fabrik_private.actor_name(p_actor uuid) returns text
language sql stable security definer set search_path=pg_catalog as $$
 select display_name from fabrik.actor where actor_id=p_actor
$$;

-- The record a deletion in this transaction is emptying; set only by fabrik_private.erase_record.
create function fabrik_private.deleting_record() returns uuid
language sql stable set search_path=pg_catalog as $$
 select nullif(current_setting('fabrik.deleting_record',true),'')::uuid
$$;

-- Whether an approval request carries a record's content: a save of the record itself, or a save
-- whose links point at one of its versions. A deletion request carries none.
create function fabrik_private.carries_record(p jsonb, p_record uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select p->>'operation' is null and (p->>'record_id'=p_record::text
  or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(p->'links')='array' then p->'links' else '[]'::jsonb end) l
   join fabrik.record_version v on v.version_id::text=l->>'target_version_id' where v.record_id=p_record))
$$;

-- An approval request with a record's content removed: all of it, for a save of the record
-- itself; otherwise the note and locator of each link to one of its versions.
create function fabrik_private.erased_request(p jsonb, p_record uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select case when p->>'record_id'=p_record::text then '{}'::jsonb
  else jsonb_set(p,'{links}',coalesce((select jsonb_agg(
    case when exists(select 1 from fabrik.record_version v where v.version_id::text=x.l->>'target_version_id' and v.record_id=p_record)
     then x.l||(case when x.l->>'note' is not null then '{"note":"Deleted"}'::jsonb else '{}'::jsonb end)
         ||(case when x.l->>'locator' is not null then '{"locator":"Deleted"}'::jsonb else '{}'::jsonb end)
     else x.l end order by x.n)
   from jsonb_array_elements(p->'links') with ordinality as x(l,n)),'[]'::jsonb)) end
$$;

-- What deleting a record would empty, and the records whose latest version links to it. Seen
-- whole, whatever the caller may read, so an approval and its deletion compare the same list.
create function fabrik_private.deletion_facts(p_record uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 with mine as (select version_id from fabrik.record_version where record_id=p_record),
 latest as (select distinct on (record_id) record_id,version_id from fabrik.record_version where record_id<>p_record order by record_id,change_no desc)
 select jsonb_build_object(
  'versions',(select count(*) from mine),
  'links',(select count(*) from fabrik.version_link l where l.source_version_id in (select version_id from mine) or l.target_version_id in (select version_id from mine)),
  'approvals',(select count(*) from fabrik.authorisation z where z.mode='explicit_approval' and fabrik_private.carries_record(z.request_payload,p_record)),
  'dependents',coalesce((select jsonb_agg(d.record_id order by d.record_id) from (select distinct q.record_id from latest q
    join fabrik.version_link l on l.source_version_id=q.version_id where l.target_version_id in (select version_id from mine)) d),'[]'::jsonb))
$$;

-- An activity state by its current name: versions saved by an older build carry planned,
-- active and on_hold, which are pending, in_progress and paused.
create function fabrik_private.activity_state(p_state text) returns text
language sql immutable set search_path=pg_catalog as $$
 select case p_state when 'planned' then 'pending' when 'active' then 'in_progress' when 'on_hold' then 'paused' else p_state end
$$;

-- The records the current actor may read, each checked once, as can_read_record checks it.
create or replace function fabrik_private.readable_records() returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 select r.record_id from fabrik.record r, lateral (select (fabrik_private.current_actor()).actor_id) a
 where fabrik_private.scope_read_for(a.actor_id,r.scope_id,r.kind,r.record_id)
$$;

-- Whether p_record is reached from p_targets along each record's latest links of p_relation.
create or replace function fabrik_private.activity_loop(p_record uuid, p_relation text, p_targets uuid[]) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 with recursive walk(record_id) as (
  select unnest(p_targets)
  union
  select t.record_id from walk w
   cross join lateral (select v.version_id from fabrik.record_version v where v.record_id=w.record_id order by v.change_no desc limit 1) lv
   join fabrik.version_link l on l.source_version_id=lv.version_id and l.relation=p_relation
   join fabrik.record_version t on t.version_id=l.target_version_id
   where w.record_id<>p_record)
 select exists(select 1 from walk where record_id=p_record)
$$;

-- The finish order breaks an activity save p would leave, both ways: the activity finishing before a
-- child, or a deliverable it waits on, and its parent, or an activity waiting on it as a deliverable,
-- finishing before it. A finish is the forecast finish, or the baseline finish where the forecast is
-- null. A cancelled activity, and one with no finish, is left out. The save's own links name its
-- parent and deliverables; each other record is read at its latest version.
create or replace function fabrik_private.finish_order_problems(p jsonb) returns text[]
language sql stable security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
 with me as (
  select (p->>'record_id')::uuid rid, p->>'title' title, p->'payload' payload,
   coalesce(p->'payload'->>'forecast_finish_at',p->'payload'->>'baseline_finish_at')::timestamptz fin
  where p->>'kind'='activity' and fabrik_private.activity_state(p->'payload'->>'state')<>'cancelled'
   and coalesce(p->'payload'->>'forecast_finish_at',p->'payload'->>'baseline_finish_at') is not null
 ), other as (
  -- Each other activity's latest version, with the relation that joins it to this one: child, parent,
  -- deliverable (this one waits on it) or waiter (it waits on this one, a deliverable).
  select 'child' way, cv.* from me join fabrik.record_version tv on tv.record_id=me.rid
   join fabrik.version_link l on l.target_version_id=tv.version_id and l.relation='parent'
   join fabrik.record_version cv on cv.version_id=l.source_version_id
  union all
  select 'waiter', cv.* from me join fabrik.record_version tv on tv.record_id=me.rid
   join fabrik.version_link l on l.target_version_id=tv.version_id and l.relation='depends_on'
   join fabrik.record_version cv on cv.version_id=l.source_version_id
   where me.payload->>'task_type'='deliverable'
  union all
  select case z->>'relation' when 'parent' then 'parent' else 'deliverable' end, lv.*
   from me cross join jsonb_array_elements(p->'links') z
   join fabrik.record_version t on t.version_id=(z->>'target_version_id')::uuid
   cross join lateral (select v.* from fabrik.record_version v where v.record_id=t.record_id order by v.change_no desc limit 1) lv
   where z->>'relation' in ('parent','depends_on')
 ), live as (
  select distinct o.way, o.record_id, o.title, o.payload,
   coalesce(o.payload->>'forecast_finish_at',o.payload->>'baseline_finish_at')::timestamptz fin,
   exists(select 1 from fabrik.version_link ol where ol.source_version_id=o.version_id and ol.relation='parent') has_parent
  from other o join fabrik.record r on r.record_id=o.record_id
  where r.kind='activity' and r.deleted_at is null and o.record_id<>(p->>'record_id')::uuid
   and not exists(select 1 from fabrik.record_version n where n.record_id=o.record_id and n.change_no>o.change_no)
   and fabrik_private.activity_state(o.payload->>'state')<>'cancelled'
   and coalesce(o.payload->>'forecast_finish_at',o.payload->>'baseline_finish_at') is not null
   and (o.way<>'deliverable' or o.payload->>'task_type'='deliverable')
 ), pair as (
  -- The earlier activity, and the later one it contains or waits on.
  select case when l.way in ('child','deliverable') then m.title else l.title end early_title,
   case when l.way in ('child','deliverable') then m.fin else l.fin end early_fin,
   case when l.way in ('child','deliverable') then l.payload else m.payload end late_payload,
   case when l.way in ('child','deliverable') then l.title else m.title end late_title,
   case when l.way in ('child','deliverable') then l.fin else m.fin end late_fin,
   l.way in ('deliverable','waiter') waits,
   case when l.way='child' then exists(select 1 from jsonb_array_elements(p->'links') z where z->>'relation'='parent') else l.has_parent end early_has_parent
  from me m cross join live l
 )
 -- A plan under a plan with no parent is a sprint; one deeper is a plan. A time carries its year
 -- when the other falls in another year.
 select coalesce(array_agg(format('%s finishes %s, before its %s %s, which finishes %s',early_title,
   to_char(early_fin at time zone 'Europe/London',f),
   case when waits then 'deliverable' when late_payload->>'task_type' in ('deliverable','blocker') then late_payload->>'task_type'
    when late_payload->>'activity_kind'='plan' then case when early_has_parent then 'plan' else 'sprint' end else 'task' end,
   coalesce(nullif(btrim(late_payload->>'index'),''),late_title),
   to_char(late_fin at time zone 'Europe/London',f)) order by early_title,late_fin,late_title),'{}')
 from pair cross join lateral (select case when extract(year from early_fin at time zone 'Europe/London')<>extract(year from late_fin at time zone 'Europe/London')
   then 'FMDD Mon YYYY HH24:MI' else 'FMDD Mon HH24:MI' end f) fmt
 where early_fin<late_fin
$$;


-- The versions saved from p_from until p_to whose record the current actor may read, with each
-- record's kind and scope.
create or replace function fabrik_private.audit_versions(p_from timestamptz, p_to timestamptz)
returns table(recorded_at timestamptz, version_id uuid, record_id uuid, title text, change_reason text, executor_actor_id uuid,
 version_number integer, authorisation_id uuid, accountable_human_id uuid, kind text, scope_id uuid)
language sql stable security definer set search_path=pg_catalog as $$
 select v.recorded_at,v.version_id,v.record_id,v.title,v.change_reason,v.executor_actor_id,v.version_number,v.authorisation_id,v.accountable_human_id,r.kind,r.scope_id
 from fabrik.record_version v join fabrik.record r on r.record_id=v.record_id
 where v.recorded_at>=p_from and v.recorded_at<p_to and r.record_id in (select fabrik_private.readable_records())
$$;
revoke all on function fabrik_private.readable_records(), fabrik_private.activity_loop(uuid,text,uuid[]),
 fabrik_private.finish_order_problems(jsonb), fabrik_private.audit_versions(timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function fabrik_private.readable_records(), fabrik_private.audit_versions(timestamptz,timestamptz) to fabrik_owner, fabrik_reader;
grant execute on function fabrik_private.activity_loop(uuid,text,uuid[]), fabrik_private.finish_order_problems(jsonb) to fabrik_owner, fabrik_writer;

grant execute on function fabrik_private.current_actor(), fabrik_private.authority_live(uuid),
 fabrik_private.can_read_record(uuid), fabrik_private.guard_actor_reference(),
 fabrik_private.scope_read_for(uuid,uuid,text,uuid), fabrik_private.assert_request_scope(jsonb,uuid),
 fabrik_private.can_read_scope(uuid), fabrik_private.can_insert_record(uuid,text),
 fabrik_private.can_see_scope(uuid), fabrik_private.is_own_record(uuid,uuid), fabrik_private.scope_insert_for(uuid,uuid,text),
 fabrik_private.can_insert_version(uuid,uuid), fabrik_private.can_link(uuid,uuid),
 fabrik_private.deleting_record(), fabrik_private.deletion_facts(uuid), fabrik_private.actor_name(uuid),
 fabrik_private.carries_record(jsonb,uuid), fabrik_private.erased_request(jsonb,uuid),
 fabrik_private.activity_state(text)
 to fabrik_owner, fabrik_writer, fabrik_reader;
revoke all on function fabrik_private.acting_actor() from public, anon, authenticated;
grant execute on function fabrik_private.acting_actor() to fabrik_owner, fabrik_writer, fabrik_reader;
reset role;

-- 4c. Owned by fabrik_owner: the write check, row holds and trigger guards.
set role fabrik_owner;

-- Every write runs at READ COMMITTED. Writes run side by side.
create function fabrik_private.lock_writes() returns void
language plpgsql volatile set search_path=pg_catalog as $$
begin
 if current_setting('transaction_isolation')<>'read committed' then
  raise exception 'fabrik writes require READ COMMITTED' using errcode='25001';
 end if;
end $$;

grant execute on function fabrik_private.lock_writes() to fabrik_writer;

-- Holds the records p_records, in record id order, until the transaction ends: shared for a save,
-- which several saves hold at once, or exclusive for a deletion or a move.
create function fabrik_private.hold_records(p_records uuid[], p_exclusive boolean) returns void
language plpgsql volatile security definer set search_path=pg_catalog as $$
begin
 if p_exclusive then
  perform 1 from fabrik.record where record_id=any(p_records) order by record_id for update;
 else
  perform 1 from fabrik.record where record_id=any(p_records) order by record_id for share;
 end if;
end $$;

-- Holds an exact approval until the transaction ends, so it is used once. A standing grant is not held.
create function fabrik_private.hold_approval(p_authorisation_id uuid) returns void
language plpgsql volatile security definer set search_path=pg_catalog as $$
begin
 perform 1 from fabrik.authorisation where authorisation_id=p_authorisation_id and mode='explicit_approval' for update;
end $$;

revoke all on function fabrik_private.hold_records(uuid[],boolean), fabrik_private.hold_approval(uuid) from public, anon, authenticated;
grant execute on function fabrik_private.hold_records(uuid[],boolean), fabrik_private.hold_approval(uuid) to fabrik_writer;

create or replace function fabrik_private.guard_actor_change()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 perform fabrik_private.lock_writes();
 if not pg_has_role(session_user,'fabrik_owner','MEMBER') or fabrik_private.request_auth_uid() is not null then
  raise exception 'Actor changes require the administrator login without an Auth identity' using errcode='42501';
 end if;
 if tg_op='DELETE' then raise exception 'Retire actors; do not delete them' using errcode='23514'; end if;
 -- Every change names its approving administrator, except the very first administrator.
 if nullif(current_setting('fabrik.provisioning_actor',true),'') is null then
  if tg_op<>'INSERT' or exists(select 1 from fabrik.actor) then
   raise exception 'Actor changes must name the approving administrator' using errcode='42501';
  end if;
  if new.actor_kind<>'human' or new.authority_class<>'administrator' or new.accountable_human_id<>new.actor_id or not new.enabled then
   raise exception 'The first actor must be an enabled human administrator, accountable to themselves' using errcode='23514';
  end if;
 else
  perform fabrik_private.acting_actor();
 end if;
 if tg_op='UPDATE' then
  if new.actor_id<>old.actor_id or new.actor_kind<>old.actor_kind or new.accountable_human_id<>old.accountable_human_id then
   raise exception 'Actor identity and accountability are fixed' using errcode='23514';
  end if;
  if old.auth_user_id is not null and new.auth_user_id is distinct from old.auth_user_id then
   raise exception 'Auth user link is immutable once set' using errcode='23514';
  end if;
 end if;
 return new;
end $$;

create function fabrik_private.guard_version() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 -- A deletion empties its record's versions and marks the record deleted; nothing else changes.
 if tg_op='UPDATE' and current_user='fabrik_owner' and new.record_id=fabrik_private.deleting_record() then
  if tg_table_name='record' and to_jsonb(old)->>'deleted_at' is null and to_jsonb(new)->>'deleted_at' is not null
   and (to_jsonb(new)-'deleted_at')=(to_jsonb(old)-'deleted_at') then return new; end if;
  if tg_table_name='record_version' and (to_jsonb(new)-array['title','change_reason','payload'])=(to_jsonb(old)-array['title','change_reason','payload'])
   and to_jsonb(new)->>'title'='Deleted' and to_jsonb(new)->>'change_reason'='Deleted' and to_jsonb(new)->'payload'='{}'::jsonb then return new; end if;
 end if;
 -- A move changes only its records' scope.
 if tg_op='UPDATE' and current_user='fabrik_owner' and tg_table_name='record' and new.record_id=any(fabrik_private.moving_records())
  and (to_jsonb(new)-'scope_id')=(to_jsonb(old)-'scope_id') then return new; end if;
 if tg_op<>'INSERT' then raise exception 'Saved versions and record identities are immutable' using errcode='23514'; end if;
 if current_user<>'fabrik_writer' then raise exception 'Use fabrik_save_version' using errcode='42501'; end if;
 if tg_table_name='record_version' and exists(select 1 from fabrik.record where record_id=new.record_id and deleted_at is not null) then
  raise exception 'The record was deleted' using errcode='23514';
 end if;
 return new;
end $$;

create function fabrik_private.guard_version_link() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 -- A deletion empties the text of every link from or to its record's versions.
 if tg_op='UPDATE' and current_user='fabrik_owner' and fabrik_private.deleting_record() is not null
  and exists(select 1 from fabrik.record_version v where v.record_id=fabrik_private.deleting_record() and v.version_id in (old.source_version_id,old.target_version_id))
  and (to_jsonb(new)-array['locator','note'])=(to_jsonb(old)-array['locator','note'])
  and new.locator is not distinct from (case when old.locator is null then null else 'Deleted '||old.link_id end)
  and new.note is not distinct from (case when old.note is null then null else 'Deleted' end) then
  return new;
 end if;
 if tg_op<>'INSERT' then raise exception 'Saved links are immutable' using errcode='23514'; end if;
 if current_user<>'fabrik_writer' or new.source_version_id::text is distinct from current_setting('fabrik.saving_version',true) then
  raise exception 'Links must be inserted by the save creating their source version' using errcode='42501';
 end if;
 -- A relation with single_parent allows one link of it from a version. Only the save creating the
 -- version inserts its links, so two cannot arrive at once.
 if exists(select 1 from fabrik.relation_type t where t.code=new.relation and t.single_parent)
  and exists(select 1 from fabrik.version_link l where l.source_version_id=new.source_version_id and l.relation=new.relation) then
  raise exception 'Only one % is allowed',new.relation using errcode='23514';
 end if;
 return new;
end $$;

CREATE OR REPLACE FUNCTION fabrik_private.guard_authorisation()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
declare a fabrik.actor;
begin
 -- Deleting an empty scope deletes its grants and approvals, only from fabrik_private.delete_scope.
 if tg_op='DELETE' and current_user='fabrik_owner' and old.scope_id=fabrik_private.deleting_scope() then return old; end if;
 -- A deletion empties the approval requests that carried its record's content.
 if tg_op='UPDATE' and current_user='fabrik_owner' and fabrik_private.deleting_record() is not null then
  if old.mode='explicit_approval' and fabrik_private.carries_record(old.request_payload,fabrik_private.deleting_record())
   and (to_jsonb(new)-array['request_payload','reason'])=(to_jsonb(old)-array['request_payload','reason'])
   and new.request_payload=fabrik_private.erased_request(old.request_payload,fabrik_private.deleting_record())
   and new.reason=(case when old.request_payload->>'record_id'=fabrik_private.deleting_record()::text then 'Deleted' else old.reason end) then
   return new;
  end if;
  raise exception 'A deletion empties only the approvals that carry its record' using errcode='42501';
 end if;
 if current_user<>'fabrik_writer' then raise exception 'Use authority functions' using errcode='42501'; end if;
 a:=fabrik_private.acting_actor();
 if tg_op='DELETE' then raise exception 'Authorisations are retained' using errcode='23514'; end if;
 if tg_op='INSERT' then
  if a.authority_class<>'administrator' or new.issued_by_actor_id<>a.actor_id then raise exception 'Administrator issuer required' using errcode='42501'; end if;
  if not exists(select 1 from fabrik.actor e join fabrik.actor h on h.actor_id=e.accountable_human_id
   where e.actor_id=new.executor_actor_id and h.actor_id=new.accountable_human_id and h.actor_kind='human' and e.enabled and h.enabled) then
   raise exception 'Invalid executor or accountable human' using errcode='23514';
  end if;
  if new.expires_at is null and new.mode='explicit_approval' then
   raise exception 'Exact approval requires expiry' using errcode='23514';
  end if;
  return new;
 end if;
 if (to_jsonb(new)-array['revoked_at','revoked_by_actor_id','revocation_reason','consumed_version_id','consumed_deletion_id'])
   is distinct from (to_jsonb(old)-array['revoked_at','revoked_by_actor_id','revocation_reason','consumed_version_id','consumed_deletion_id']) then
  raise exception 'Authority scope is immutable; revoke and issue another grant' using errcode='23514';
 end if;
 if row(new.revoked_at,new.revoked_by_actor_id,new.revocation_reason) is distinct from row(old.revoked_at,old.revoked_by_actor_id,old.revocation_reason) then
  if a.authority_class<>'administrator' or old.revoked_at is not null or new.revoked_at is null or new.revoked_by_actor_id<>a.actor_id then
   raise exception 'Invalid revocation' using errcode='42501';
  end if;
 end if;
 if new.consumed_version_id is distinct from old.consumed_version_id then
  if old.consumed_version_id is not null or new.consumed_version_id is null or old.mode<>'explicit_approval'
    or new.executor_actor_id<>a.actor_id or not fabrik_private.authority_live(new.authorisation_id)
    or not exists(select 1 from fabrik.record_version where version_id=new.consumed_version_id and authorisation_id=new.authorisation_id and executor_actor_id=a.actor_id) then
   raise exception 'Invalid approval consumption' using errcode='42501';
  end if;
 end if;
 if new.consumed_deletion_id is distinct from old.consumed_deletion_id then
  if old.consumed_deletion_id is not null or old.consumed_version_id is not null or new.consumed_deletion_id is null or old.mode<>'explicit_approval'
    or new.executor_actor_id<>a.actor_id or not fabrik_private.authority_live(new.authorisation_id)
    or not exists(select 1 from fabrik.record_deletion where deletion_id=new.consumed_deletion_id and authorisation_id=new.authorisation_id and executor_actor_id=a.actor_id) then
   raise exception 'Invalid approval consumption' using errcode='42501';
  end if;
 end if;
 return new;
end $function$
;

create function fabrik_private.guard_scope() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 perform fabrik_private.lock_writes();
 if tg_op='DELETE' then
  if current_user='fabrik_owner' and old.scope_id=fabrik_private.deleting_scope() then return old; end if;
  raise exception 'Disable scopes; delete only an empty one, with fabrik_delete_scope' using errcode='23514';
 end if;
 if tg_op='UPDATE' and row(new.scope_id,new.code,new.created_by,new.created_at,new.created_reason) is distinct from row(old.scope_id,old.code,old.created_by,old.created_at,old.created_reason) then
  raise exception 'Scope identity is fixed' using errcode='23514';
 end if;
 return new;
end $$;

create function fabrik_private.log_actor_change()
returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare prior jsonb; approver uuid;
begin
 -- The guard has already refused a change with no approver, other than the first administrator.
 approver := coalesce(nullif(current_setting('fabrik.provisioning_actor',true),'')::uuid, new.actor_id);
 prior := case when tg_op='INSERT' then '{}'::jsonb else to_jsonb(old) end;
 insert into fabrik.actor_change(actor_id,field,old_value,new_value,changed_by_actor_id)
 select new.actor_id,v.key,prior->v.key,v.value,approver from jsonb_each(to_jsonb(new)) v
 where tg_op='INSERT' or (prior->v.key) is distinct from v.value;
 return new;
end $$;

create function fabrik_private.guard_actor_change_log()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op<>'INSERT' then raise exception 'Actor change history is append-only' using errcode='23514'; end if;
 if current_user<>'fabrik_owner' or pg_trigger_depth()<2 then
  raise exception 'Actor change history is written only by the actor trigger' using errcode='42501';
 end if;
 return new;
end $$;

revoke all on function fabrik_private.log_actor_change(), fabrik_private.guard_actor_change_log() from public, anon, authenticated;

-- After any actor update, at least one approver must remain: an enabled administrator whose
-- accountable person is an enabled human. Otherwise no change could ever be approved again.
create function fabrik_private.guard_approver_remains()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 if not exists(select 1 from fabrik.actor x join fabrik.actor h on h.actor_id=x.accountable_human_id
   where x.enabled and x.authority_class='administrator' and h.enabled and h.actor_kind='human') then
  raise exception 'At least one enabled administrator must remain' using errcode='23514';
 end if;
 return null;
end $$;
revoke all on function fabrik_private.guard_approver_remains() from public, anon, authenticated;

-- Actor provisioning, for the administrator login only. Each change is attributed to its approver.
create function fabrik_private.provision_first_administrator(p_auth_user_id uuid, p_display_name text)
returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare id uuid:=gen_random_uuid();
begin
 if fabrik_private.request_auth_uid() is not null or not pg_has_role(session_user,'fabrik_owner','MEMBER') then
  raise exception 'Provisioning requires the administrator login without an Auth identity' using errcode='42501';
 end if;
 if p_auth_user_id is null then raise exception 'Auth user id required' using errcode='22023'; end if;
 perform set_config('fabrik.provisioning_actor','',true);
 insert into fabrik.actor(actor_id,auth_user_id,display_name,actor_kind,accountable_human_id,authority_class,requires_human_approval,enabled)
 values(id,p_auth_user_id,p_display_name,'human',id,'administrator',false,true);
 return id;
end $$;

create function fabrik_private.provision_actor(p_approver_actor_id uuid, p_auth_user_id uuid, p_display_name text,
 p_actor_kind text, p_accountable_human_id uuid, p_authority_class text, p_requires_human_approval boolean)
returns uuid language plpgsql security definer set search_path=pg_catalog as $$
declare id uuid:=gen_random_uuid(); previous_actor text;
begin
 if fabrik_private.request_auth_uid() is not null or not pg_has_role(session_user,'fabrik_owner','MEMBER') then
  raise exception 'Provisioning requires the administrator login without an Auth identity' using errcode='42501';
 end if;
 if p_approver_actor_id is null then raise exception 'Administrator approver required' using errcode='22023'; end if;
 if p_auth_user_id is null then raise exception 'Auth user id required' using errcode='22023'; end if;
 previous_actor:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',p_approver_actor_id::text,true);
 -- A person is accountable to themselves.
 insert into fabrik.actor(actor_id,auth_user_id,display_name,actor_kind,accountable_human_id,authority_class,requires_human_approval,enabled)
 values(id,p_auth_user_id,p_display_name,p_actor_kind,case when p_actor_kind='human' then id else p_accountable_human_id end,
  p_authority_class,coalesce(p_requires_human_approval,false),true);
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true);
 return id;
exception when others then
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true);
 raise;
end $$;

create function fabrik_private.provision_actor_enabled(p_approver_actor_id uuid, p_actor_id uuid, p_enabled boolean)
returns void language plpgsql security definer set search_path=pg_catalog as $$
declare previous_actor text;
begin
 if fabrik_private.request_auth_uid() is not null or not pg_has_role(session_user,'fabrik_owner','MEMBER') then
  raise exception 'Provisioning requires the administrator login without an Auth identity' using errcode='42501';
 end if;
 if p_approver_actor_id is null then raise exception 'Administrator approver required' using errcode='22023'; end if;
 previous_actor:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',p_approver_actor_id::text,true);
 update fabrik.actor set enabled=p_enabled where actor_id=p_actor_id;
 if not found then raise exception 'Actor unavailable' using errcode='22023'; end if;
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true);
exception when others then
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true);
 raise;
end $$;

revoke all on function fabrik_private.provision_first_administrator(uuid,text),
 fabrik_private.provision_actor(uuid,uuid,text,text,uuid,text,boolean),
 fabrik_private.provision_actor_enabled(uuid,uuid,boolean) from public, anon, authenticated;
grant execute on function fabrik_private.provision_first_administrator(uuid,text),
 fabrik_private.provision_actor(uuid,uuid,text,text,uuid,text,boolean),
 fabrik_private.provision_actor_enabled(uuid,uuid,boolean) to fabrik_owner;
-- The deletion log takes a row only from erase_record, for the record it is emptying.
create function fabrik_private.guard_record_deletion() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' and current_user='fabrik_owner' then
  if new.record_id=fabrik_private.deleting_record() then return new; end if;
 end if;
 raise exception 'Record deletions are append-only; use fabrik_delete_record' using errcode='23514';
end $$;

-- Empties a record's content: each version's title, reason and payload, the text of each link
-- from or to it, and what each approval request carried of it, then logs the deletion with a
-- SHA-256 of what was removed. fabrik_delete_record calls it after every check.
create function fabrik_private.erase_record(p_request jsonb, p_authorisation uuid, p_executor uuid, p_human uuid)
returns fabrik.record_deletion
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare rid uuid:=(p_request->>'record_id')::uuid; r fabrik.record; d fabrik.record_deletion; fp text; nv integer; nl integer; na integer;
begin
 select * into r from fabrik.record where record_id=rid for update;
 if not found or r.deleted_at is not null then raise exception 'The record was deleted' using errcode='23514'; end if;
 perform set_config('fabrik.deleting_record',rid::text,true);
 select encode(sha256(convert_to(jsonb_build_object('format',1,'record',rid,
  'versions',coalesce((select jsonb_agg(jsonb_build_object('version_id',v.version_id,'title',v.title,'change_reason',v.change_reason,'payload',v.payload) order by v.version_number)
    from fabrik.record_version v where v.record_id=rid),'[]'::jsonb),
  'links',coalesce((select jsonb_agg(jsonb_build_object('link_id',l.link_id,'locator',l.locator,'note',l.note) order by l.link_id)
    from fabrik.version_link l where exists(select 1 from fabrik.record_version v where v.record_id=rid and v.version_id in (l.source_version_id,l.target_version_id))),'[]'::jsonb),
  'approvals',coalesce((select jsonb_agg(jsonb_build_object('authorisation_id',z.authorisation_id,'request_payload',z.request_payload,'reason',z.reason) order by z.authorisation_id)
    from fabrik.authorisation z where z.mode='explicit_approval' and fabrik_private.carries_record(z.request_payload,rid)),'[]'::jsonb))::text,'UTF8')),'hex')
 into fp;
 update fabrik.record_version set title='Deleted',change_reason='Deleted',payload='{}'::jsonb where record_id=rid;
 get diagnostics nv=row_count;
 update fabrik.version_link l set locator=case when l.locator is null then null else 'Deleted '||l.link_id end,
  note=case when l.note is null then null else 'Deleted' end
 where exists(select 1 from fabrik.record_version v where v.record_id=rid and v.version_id in (l.source_version_id,l.target_version_id));
 get diagnostics nl=row_count;
 update fabrik.authorisation set request_payload=fabrik_private.erased_request(request_payload,rid),
  reason=(case when request_payload->>'record_id'=rid::text then 'Deleted' else reason end)
 where mode='explicit_approval' and fabrik_private.carries_record(request_payload,rid);
 get diagnostics na=row_count;
 update fabrik.record set deleted_at=clock_timestamp() where record_id=rid;
 insert into fabrik.record_deletion(request_id,record_id,kind,scope_id,executor_actor_id,accountable_human_id,authorisation_id,reason,
  versions_emptied,links_emptied,approvals_emptied,content_sha256)
 values((p_request->>'request_id')::uuid,rid,r.kind,r.scope_id,p_executor,p_human,p_authorisation,p_request->>'reason',nv,nl,na,fp) returning * into d;
 perform set_config('fabrik.deleting_record','',true);
 return d;
end $$;
revoke all on function fabrik_private.erase_record(jsonb,uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function fabrik_private.erase_record(jsonb,uuid,uuid,uuid) to fabrik_writer;

reset role;

-- 4d. Owned by fabrik_writer: request validation, public write functions, provisioning.
set role fabrik_writer;

create function fabrik_private.require_object(p jsonb,required text[],optional text[] default array[]::text[]) returns void
language plpgsql immutable set search_path=pg_catalog as $$
begin
 if jsonb_typeof(p) is distinct from 'object' then raise exception 'Expected JSON object' using errcode='22023'; end if;
 if not p ?& required or exists(select 1 from jsonb_object_keys(p) k where not k=any(required||optional)) then
  raise exception 'Missing or unknown JSON fields' using errcode='22023';
 end if;
end $$;
create function fabrik_private.require_text(p jsonb,k text,nullable boolean default false,max_length integer default 4000,nonblank boolean default false) returns void
language plpgsql immutable set search_path=pg_catalog as $$
begin
 if nullable and p->k='null'::jsonb then return; end if;
 if jsonb_typeof(p->k) is distinct from 'string' or length(p->>k)>max_length or (nonblank and length(btrim(p->>k))=0) then
  raise exception 'Invalid text field: %',k using errcode='22023';
 end if;
end $$;
create function fabrik_private.require_array(p jsonb,k text,max_items integer) returns void
language plpgsql immutable set search_path=pg_catalog as $$
begin
 if jsonb_typeof(p->k) is distinct from 'array' then raise exception 'Expected array: %',k using errcode='22023'; end if;
 if jsonb_array_length(p->k)>max_items then raise exception 'Too many items: %',k using errcode='22023'; end if;
end $$;
create function fabrik_private.iso_time(p jsonb,k text) returns timestamptz
language plpgsql stable set search_path=pg_catalog set timezone='UTC' set datestyle='ISO,YMD' as $$
declare t timestamptz;
begin
 if p->k='null'::jsonb then return null; end if;
 perform fabrik_private.require_text(p,k,false,40,true);
 if (p->>k) !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$' then
  raise exception 'Timestamp must be ISO 8601 with timezone: %',k using errcode='22023';
 end if;
 t:=(p->>k)::timestamptz;
 if not isfinite(t) then raise exception 'Finite timestamp required' using errcode='22023'; end if;
 return t;
end $$;
-- A link or plain words, in the field p_field. A link starts https://, in any case, and has no ? part and
-- no name or password before its host. A value starting with another scheme and :// is refused. Plain
-- words, such as a name with a time or a file's name, start with neither / nor \ and hold no .. path
-- segment.
create function fabrik_private.validate_reference(p_field text, p text) returns void
language plpgsql immutable set search_path=pg_catalog as $$
declare host text;
begin
 if p is null then return; end if;
 if length(p) not between 1 and 2000 or p ~ '[[:cntrl:]]' then
  raise exception '%: a reference is one line of 1 to 2000 characters',p_field using errcode='22023';
 end if;
 if p ~* '^https://' then
  if position('?' in p)>0 then raise exception '%: a link has no ? part',p_field using errcode='22023'; end if;
  host:=substring(p from '^[Hh][Tt][Tt][Pp][Ss]://([^/#]*)');
  if position('@' in host)>0 then raise exception '%: a link has no name or password before its host',p_field using errcode='22023'; end if;
  if host !~ '^[A-Za-z0-9.-]+(:443)?$' then
   raise exception '%: a link''s host is letters, digits, dots and hyphens, with port 443 at most',p_field using errcode='22023';
  end if;
 elsif p ~ '^[A-Za-z][A-Za-z0-9+.-]*://' then
  raise exception '%: a link starts https://',p_field using errcode='22023';
 elsif p ~ '^[/\\]' then
  raise exception '%: plain words start with neither / nor \',p_field using errcode='22023';
 elsif p ~ '(^|[/\\])\.\.([/\\]|$)' then
  raise exception '%: plain words hold no .. path segment',p_field using errcode='22023';
 end if;
end $$;
-- The check with no field's name, for a caller that names none.
create or replace function fabrik_private.validate_reference(p text) returns void
language sql immutable set search_path=pg_catalog as $$
 select fabrik_private.validate_reference('reference',p)
$$;
create function fabrik_private.canonical_request_hash(p jsonb,executor_id uuid,human_id uuid) returns text
language sql immutable set search_path=pg_catalog as $$
 select encode(sha256(convert_to(jsonb_build_object('format',1,'request',p,'executor',executor_id,'human',human_id)::text,'UTF8')),'hex')
$$;

CREATE OR REPLACE FUNCTION fabrik_private.validate_shape(p jsonb)
 RETURNS void
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
 SET "DateStyle" TO 'ISO,YMD'
AS $function$
declare b jsonb; x jsonb; k text; g jsonb; dt date;
begin
 perform fabrik_private.require_object(p,array['request_id','record_id','scope_id','kind','expected_previous_version_id','title','payload','links','reason']);
 if octet_length(p::text)>262144 then raise exception 'Save request exceeds 256 KiB' using errcode='22023'; end if;
 foreach k in array array['request_id','record_id','scope_id'] loop
  perform fabrik_private.require_text(p,k,false,36,true); perform (p->>k)::uuid;
 end loop;
 perform fabrik_private.require_text(p,'expected_previous_version_id',true,36,true);
 if p->>'expected_previous_version_id' is not null then perform (p->>'expected_previous_version_id')::uuid; end if;
 perform fabrik_private.require_text(p,'title',false,500,true);
 perform fabrik_private.require_text(p,'reason',false,4000,true);
 perform fabrik_private.require_text(p,'kind',false,20,true);
 perform fabrik_private.require_array(p,'links',200);
 for x in select value from jsonb_array_elements(p->'links') loop
  perform fabrik_private.require_object(x,array['target_version_id','relation'],array['locator','note']);
  perform fabrik_private.require_text(x,'target_version_id',false,36,true); perform (x->>'target_version_id')::uuid;
  if not exists(select 1 from fabrik.relation_type t where t.code=coalesce(x->>'relation','')) then
   raise exception 'Unknown link relation "%": save it with fabrik_save_relation_type, or use one fabrik_list_relation_types lists',coalesce(x->>'relation','') using errcode='22023';
  end if;
  if x ? 'locator' then perform fabrik_private.require_text(x,'locator',true,2000); end if;
  if x ? 'note' then perform fabrik_private.require_text(x,'note',true,4000); end if;
 end loop;
 b:=p->'payload';
 case p->>'kind'
 when 'activity' then
  perform fabrik_private.require_object(b,array['activity_kind','description','completion_requirements','state','baseline_start_at','baseline_finish_at','forecast_start_at','forecast_finish_at','blockers','external_references','completion_note'],array['owner_actor_id','owner_label','index','task_type','assignee_actor_id','source','type','labels','properties']);
  if coalesce(b->>'activity_kind','') not in ('plan','task') then raise exception 'Invalid activity kind or state' using errcode='22023'; end if;
  if b ? 'assignee_actor_id' and b->'assignee_actor_id'<>'null'::jsonb then
   if b->>'activity_kind'<>'task' then raise exception 'Only a task has an assignee' using errcode='22023'; end if;
   perform fabrik_private.require_text(b,'assignee_actor_id',false,36,true); perform (b->>'assignee_actor_id')::uuid;
  end if;
  if b ? 'owner_actor_id' and b->'owner_actor_id'<>'null'::jsonb then
   perform fabrik_private.require_text(b,'owner_actor_id',false,36,true); perform (b->>'owner_actor_id')::uuid;
  end if;
  if b ? 'index' then
   perform fabrik_private.require_text(b,'index',false,20,true);
   if (b->>'index') ~ '[[:cntrl:]]' then raise exception 'An activity index is one line' using errcode='22023'; end if;
  end if;
  if b ? 'task_type' then
   if b->>'activity_kind'<>'task' then raise exception 'Only a task has a task type' using errcode='22023'; end if;
   if coalesce(b->>'task_type','') not in ('work','deliverable','blocker') then raise exception 'Task types are work, deliverable and blocker' using errcode='22023'; end if;
  end if;
  if coalesce(b->>'state','') not in ('pending','in_progress','paused','completed','cancelled') then
   raise exception 'Activity states are pending, in_progress, paused, completed and cancelled' using errcode='22023';
  end if;
  foreach k in array array['description','completion_requirements','completion_note'] loop perform fabrik_private.require_text(b,k); end loop;
  if b ? 'owner_label' then perform fabrik_private.require_text(b,'owner_label',true,200); end if;
  foreach k in array array['baseline_start_at','baseline_finish_at','forecast_start_at','forecast_finish_at'] loop perform fabrik_private.iso_time(b,k); end loop;
  if fabrik_private.iso_time(b,'baseline_start_at')>fabrik_private.iso_time(b,'baseline_finish_at') or
     fabrik_private.iso_time(b,'forecast_start_at')>fabrik_private.iso_time(b,'forecast_finish_at') then
   raise exception 'Start must not follow finish' using errcode='22023';
  end if;
  perform fabrik_private.require_array(b,'blockers',20);
  for x in select value from jsonb_array_elements(b->'blockers') loop
   perform fabrik_private.require_object(x,array['blocker_id','description']);
   perform fabrik_private.require_text(x,'blocker_id',false,36,true); perform (x->>'blocker_id')::uuid;
   perform fabrik_private.require_text(x,'description',false,4000,true);
  end loop;
  if exists(select 1 from jsonb_array_elements(b->'blockers') v group by v->>'blocker_id' having count(*)>1) then raise exception 'Duplicate blocker ID' using errcode='22023'; end if;
  perform fabrik_private.require_array(b,'external_references',10);
  for x in select value from jsonb_array_elements(b->'external_references') loop
   perform fabrik_private.require_object(x,array['label','reference']);
   perform fabrik_private.require_text(x,'label',false,200,true);
   perform fabrik_private.require_text(x,'reference',false,2000,true);
   perform fabrik_private.validate_reference('external_references.reference',x->>'reference');
  end loop;
 when 'decision' then
  perform fabrik_private.require_object(b,array['question','alternatives','decision','rationale','decided_on'],array['source','type','labels','properties']);
  foreach k in array array['question','decision','rationale'] loop perform fabrik_private.require_text(b,k); end loop;
  perform fabrik_private.require_array(b,'alternatives',10);
  for x in select value from jsonb_array_elements(b->'alternatives') loop
   if jsonb_typeof(x)<>'string' or length(x#>>'{}')>1000 then raise exception 'Invalid alternative' using errcode='22023'; end if;
  end loop;
  if b->'decided_on'<>'null'::jsonb then
   perform fabrik_private.require_text(b,'decided_on',false,10,true);
   if (b->>'decided_on') !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'Invalid decision date' using errcode='22023'; end if;
   dt:=(b->>'decided_on')::date;
  end if;
  if b->>'decision'='' and b->'decided_on'<>'null'::jsonb then raise exception 'Undecided question cannot have decision date' using errcode='22023'; end if;
 when 'evidence' then
  perform fabrik_private.require_object(b,array['summary','source_reference','source_date','standing','limitations'],array['file_sha256','source','type','labels','properties']);
  foreach k in array array['summary','limitations'] loop perform fabrik_private.require_text(b,k); end loop;
  perform fabrik_private.require_text(b,'source_reference',true,2000);
  perform fabrik_private.validate_reference('source_reference',b->>'source_reference');
  if b->'source_date'<>'null'::jsonb then
   perform fabrik_private.require_text(b,'source_date',false,10,true);
   if (b->>'source_date') !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'Invalid source date' using errcode='22023'; end if;
   dt:=(b->>'source_date')::date;
  end if;
  if coalesce(b->>'standing','') not in ('stated','observed','unverified') then raise exception 'Invalid evidence standing' using errcode='22023'; end if;
  if b ? 'file_sha256' and (jsonb_typeof(b->'file_sha256') is distinct from 'string' or (b->>'file_sha256') !~ '^[0-9a-f]{64}$') then raise exception 'Invalid file checksum' using errcode='22023'; end if;
 when 'model' then
  perform fabrik_private.require_object(b,array['model_kind','source_version','source_status','description','graph'],array['source','type','labels','properties']);
  if coalesce(b->>'model_kind','') not in ('observed_current','proposed_target') then raise exception 'Invalid model kind' using errcode='22023'; end if;
  foreach k in array array['source_version','source_status','description'] loop perform fabrik_private.require_text(b,k); end loop;
  g:=b->'graph';
  perform fabrik_private.require_object(g,array['format_version','nodes','edges']);
  if g->'format_version' is distinct from '1'::jsonb then raise exception 'Unsupported graph format' using errcode='22023'; end if;
  perform fabrik_private.require_array(g,'nodes',1000); perform fabrik_private.require_array(g,'edges',5000);
  for x in select value from jsonb_array_elements(g->'nodes') loop
   perform fabrik_private.require_object(x,array['id','type','label','attributes']);
   perform fabrik_private.require_text(x,'id',false,100,true); perform fabrik_private.require_text(x,'type',false,100,true);
   perform fabrik_private.require_text(x,'label',false,500);
   if jsonb_typeof(x->'attributes') is distinct from 'object' then raise exception 'Node attributes must be an object' using errcode='22023'; end if;
  end loop;
  if exists(select 1 from jsonb_array_elements(g->'nodes') n group by n->>'id' having count(*)>1) then raise exception 'Duplicate graph node ID' using errcode='22023'; end if;
  for x in select value from jsonb_array_elements(g->'edges') loop
   perform fabrik_private.require_object(x,array['id','source','target','type','attributes']);
   foreach k in array array['id','source','target','type'] loop perform fabrik_private.require_text(x,k,false,100,true); end loop;
   if jsonb_typeof(x->'attributes') is distinct from 'object' then raise exception 'Edge attributes must be an object' using errcode='22023'; end if;
   if not exists(select 1 from jsonb_array_elements(g->'nodes') n where n->>'id'=x->>'source') or
      not exists(select 1 from jsonb_array_elements(g->'nodes') n where n->>'id'=x->>'target') then raise exception 'Missing graph endpoint' using errcode='22023'; end if;
  end loop;
  if exists(select 1 from jsonb_array_elements(g->'edges') e group by e->>'id' having count(*)>1) then raise exception 'Duplicate graph edge ID' using errcode='22023'; end if;
 else raise exception 'Unknown record kind' using errcode='22023';
 end case;
 -- A record that came from another system names it: source {system, id}, both text.
 if b ? 'source' then
  if jsonb_typeof(b->'source') is distinct from 'object' then raise exception 'Invalid source' using errcode='22023'; end if;
  perform fabrik_private.require_object(b->'source',array['system','id']);
  perform fabrik_private.require_text(b->'source','system',false,100,true);
  perform fabrik_private.require_text(b->'source','id',false,200,true);
 end if;
 -- Any kind may also carry the type and labels it had there, and its properties, an object of any keys.
 if b ? 'type' then perform fabrik_private.require_text(b,'type',false,100,true); end if;
 if b ? 'labels' then
  perform fabrik_private.require_array(b,'labels',200);
  if exists(select 1 from jsonb_array_elements(b->'labels') l where jsonb_typeof(l) is distinct from 'string' or length(l#>>'{}')>200) then
   raise exception 'Invalid labels' using errcode='22023'; end if;
 end if;
 if b ? 'properties' and jsonb_typeof(b->'properties') is distinct from 'object' then raise exception 'Invalid properties' using errcode='22023'; end if;
end $function$
;

CREATE OR REPLACE FUNCTION fabrik_private.validate_version(p jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
declare oldv fabrik.record_version; b jsonb:=p->'payload'; link_item jsonb; target_row record; rid uuid:=(p->>'record_id')::uuid;
 actions text[]; oldstate text; newstate text; k text; added uuid[]; problems text[];
begin
 perform fabrik_private.validate_shape(p);
 perform fabrik_private.assert_request_scope(p,(fabrik_private.current_actor()).actor_id);
 select * into oldv from fabrik.record_version where record_id=rid order by change_no desc limit 1;
 if oldv.version_id is distinct from (p->>'expected_previous_version_id')::uuid then raise exception 'Previous version is stale' using errcode='40001'; end if;
 if oldv.version_id is null then
  if exists(select 1 from fabrik.record where record_id=rid) then raise exception 'Record has no saved version' using errcode='23514'; end if;
  actions:=array['create'];
 else
  if (select kind from fabrik.record where record_id=rid)<>p->>'kind' then raise exception 'Record kind is fixed' using errcode='23514'; end if;
  actions:=array['edit'];
 end if;
 if p->>'kind'='activity' then
  newstate:=b->>'state'; oldstate:=fabrik_private.activity_state(oldv.payload->>'state');
  if oldv.version_id is null and newstate<>'pending' then raise exception 'New activity starts pending' using errcode='23514'; end if;
  if oldv.version_id is not null then
   -- The baseline may change, in any state, and the version's reason says why.
   if b->>'activity_kind'<>oldv.payload->>'activity_kind' then raise exception 'Activity kind is fixed' using errcode='23514'; end if;
   if oldstate<>newstate then
    if not ((oldstate='pending' and newstate in ('in_progress','cancelled')) or (oldstate='in_progress' and newstate in ('paused','completed','cancelled')) or
      (oldstate='paused' and newstate in ('in_progress','cancelled')) or (oldstate='completed' and newstate='in_progress')) then
     raise exception 'Invalid activity state transition' using errcode='23514';
    end if;
    actions:=actions||case when newstate='in_progress' and oldstate='completed' then 'reopen' when newstate='in_progress' then 'start'
      when newstate='paused' then 'hold' when newstate='completed' then 'complete' else 'cancel' end;
   end if;
   if oldstate='completed' and b->'completion_requirements' is distinct from oldv.payload->'completion_requirements' and newstate<>'in_progress' then
    raise exception 'Changed completion requirements must reopen the activity' using errcode='23514';
   end if;
  end if;
  -- A new assignee is an enabled person who can read activities in the scope.
  if b->>'assignee_actor_id' is not null and b->'assignee_actor_id' is distinct from oldv.payload->'assignee_actor_id' and (
    not exists(select 1 from fabrik.actor x where x.actor_id=(b->>'assignee_actor_id')::uuid and x.actor_kind='human' and x.enabled)
    or not fabrik_private.scope_read_for((b->>'assignee_actor_id')::uuid,(p->>'scope_id')::uuid,'activity',rid)) then
   raise exception 'Assignee is not a person who can read this scope' using errcode='23514';
  end if;
  -- Every activity's owner is an enabled person who can read activities in the scope.
  if not fabrik_private.owner_ok((b->>'owner_actor_id')::uuid,(p->>'scope_id')::uuid,rid) then
   raise exception 'Owner is not a person who can read this scope' using errcode='23514';
  end if;
  if exists(select 1 from jsonb_array_elements(b->'blockers') n join fabrik.record_version v on v.record_id=rid
    cross join lateral jsonb_array_elements(v.payload->'blockers') prev
    where n->>'blocker_id'=prev->>'blocker_id' and n->>'description'<>prev->>'description') then
   raise exception 'Blocker IDs cannot be reused for different descriptions' using errcode='23514';
  end if;
  -- Supporting evidence: a supports link from this version to evidence, or from evidence to a version
  -- of this record that differs from this one only in its state.
  if newstate='completed' and (length(btrim(b->>'completion_requirements'))=0 or length(btrim(b->>'completion_note'))=0 or jsonb_array_length(b->'blockers')<>0 or
    (not exists(select 1 from jsonb_array_elements(p->'links') z join fabrik.record_version v on v.version_id=(z->>'target_version_id')::uuid
      join fabrik.record r on r.record_id=v.record_id where z->>'relation'='supports' and r.kind='evidence')
     and not exists(select 1 from fabrik_private.evidence_through_state(rid,p->>'title',fabrik_private.with_owner_label(p)->'payload',null)))) then
   raise exception 'Completion requires requirements, note, no blockers and supporting evidence' using errcode='23514';
  end if;
 elsif p->>'kind'='decision' then
  if (oldv.version_id is null and b->>'decision'<>'') or (oldv.version_id is not null and b->'decision' is distinct from oldv.payload->'decision') then actions:=actions||'decide'::text; end if;
 end if;
 for link_item in select value from jsonb_array_elements(p->'links') loop
  select v.*,r.kind,r.scope_id into target_row from fabrik.record_version v join fabrik.record r using(record_id) where v.version_id=(link_item->>'target_version_id')::uuid;
  if not found or target_row.scope_id<>(p->>'scope_id')::uuid or not fabrik_private.can_read_record(target_row.record_id) then raise exception 'Link target unavailable' using errcode='42501'; end if;
  if link_item->>'relation' in ('parent','depends_on') then
   if p->>'kind'<>'activity' or target_row.kind<>'activity' or target_row.record_id=rid then raise exception 'Invalid activity link' using errcode='23514'; end if;
   if link_item->>'relation'='parent' and target_row.payload->>'activity_kind'<>'plan' then raise exception 'Parent must be a plan' using errcode='23514'; end if;
  end if;
 end loop;
 select z->>'relation' into k from jsonb_array_elements(p->'links') z join fabrik.relation_type rt on rt.code=z->>'relation'
  where rt.single_parent group by 1 having count(*)>1 limit 1;
 if k is not null then raise exception 'Only one % is allowed',k using errcode='23514'; end if;
 -- A link that adds a target record can close a loop: walk from each added target.
 foreach k in array array['depends_on','parent'] loop
  added:=array(select distinct t.record_id from jsonb_array_elements(p->'links') z join fabrik.record_version t on t.version_id=(z->>'target_version_id')::uuid
   where z->>'relation'=k and t.record_id not in (select pt.record_id from fabrik.version_link pl join fabrik.record_version pt on pt.version_id=pl.target_version_id
    where pl.source_version_id=oldv.version_id and pl.relation=k));
  if cardinality(added)>0 then
   -- Saves that add a parent or a dependency wait for each other, so two of them never close a loop together.
   perform pg_advisory_xact_lock(19483,31002);
   if fabrik_private.activity_loop(rid,k,added) then raise exception 'Circular activity relationship' using errcode='23514'; end if;
  end if;
 end loop;
 -- No activity finishes before what it contains or waits on.
 if p->>'kind'='activity' then
  -- Only a save that changes a finish, a task type, a parent or a dependency can break the order.
  -- Those saves wait for each other, so two of them never break it together.
  if oldv.version_id is null or coalesce(b->>'forecast_finish_at',b->>'baseline_finish_at')::timestamptz
    is distinct from coalesce(oldv.payload->>'forecast_finish_at',oldv.payload->>'baseline_finish_at')::timestamptz
   or b->>'task_type' is distinct from oldv.payload->>'task_type'
   or array(select z->>'relation'||' '||t.record_id from jsonb_array_elements(p->'links') z join fabrik.record_version t on t.version_id=(z->>'target_version_id')::uuid
     where z->>'relation' in ('parent','depends_on') order by 1)
    is distinct from array(select pl.relation||' '||pt.record_id from fabrik.version_link pl join fabrik.record_version pt on pt.version_id=pl.target_version_id
     where pl.source_version_id=oldv.version_id and pl.relation in ('parent','depends_on') order by 1) then
   perform pg_advisory_xact_lock(19483,31003);
   problems:=fabrik_private.finish_order_problems(p);
   if cardinality(problems)>0 then
    raise exception 'This finish cannot be saved: %.',array_to_string(problems,'; ') using errcode='23514';
   end if;
  end if;
 end if;
 return actions;
end $function$
;

-- A deletion request: the record, its scope and kind, the reason, and the records whose latest
-- version links to it, exactly as deletion_facts lists them now. Returns the action it needs.
create function fabrik_private.validate_deletion(p jsonb) returns text[]
language plpgsql stable set search_path=pg_catalog as $$
declare k text; r fabrik.record;
begin
 perform fabrik_private.require_object(p,array['operation','request_id','record_id','scope_id','kind','reason','dependents']);
 if p->>'operation' is distinct from 'delete' then raise exception 'A deletion request has operation delete' using errcode='22023'; end if;
 foreach k in array array['request_id','record_id','scope_id'] loop
  perform fabrik_private.require_text(p,k,false,36,true); perform (p->>k)::uuid;
 end loop;
 perform fabrik_private.require_text(p,'kind',false,20,true);
 perform fabrik_private.require_text(p,'reason',false,4000,true);
 perform fabrik_private.require_array(p,'dependents',10000);
 select * into r from fabrik.record where record_id=(p->>'record_id')::uuid;
 if not found or r.scope_id<>(p->>'scope_id')::uuid or r.kind<>p->>'kind' then raise exception 'Scope or record unavailable' using errcode='42501'; end if;
 if r.deleted_at is not null then raise exception 'The record was deleted' using errcode='23514'; end if;
 if p->'dependents' is distinct from fabrik_private.deletion_facts(r.record_id)->'dependents' then
  raise exception 'The records that link to this record have changed; preview the deletion again' using errcode='23514';
 end if;
 return array['delete'];
end $$;

CREATE OR REPLACE FUNCTION fabrik_private.assert_authority(p jsonb, p_authorisation uuid, p_actions text[])
 RETURNS fabrik.authorisation
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog'
AS $function$
declare a fabrik.actor; z fabrik.authorisation;
begin
 a:=fabrik_private.current_actor();
 perform fabrik_private.assert_request_scope(p,a.actor_id);
 select * into z from fabrik.authorisation where authorisation_id=p_authorisation;
 if not found or z.executor_actor_id<>a.actor_id or z.accountable_human_id<>a.accountable_human_id
 or not fabrik_private.authority_live(z.authorisation_id) then raise exception 'Authority unavailable' using errcode='42501'; end if;
 if z.scope_id is distinct from (p->>'scope_id')::uuid or not (p->>'kind'=any(z.record_kinds)) or (z.record_id is not null and z.record_id<>(p->>'record_id')::uuid)
 or not p_actions <@ z.allowed_actions then raise exception 'Action outside authority scope' using errcode='42501'; end if;
 if z.own_records and exists(select 1 from fabrik.record where record_id=(p->>'record_id')::uuid)
 and not fabrik_private.is_own_record(a.actor_id,(p->>'record_id')::uuid) then raise exception 'Action outside authority scope' using errcode='42501'; end if;
 if a.requires_human_approval and (z.mode<>'explicit_approval' or not exists(select 1 from fabrik.actor where actor_id=z.issued_by_actor_id and actor_kind='human')) then
  raise exception 'Exact human-issued approval required' using errcode='42501';
 end if;
 if z.mode='explicit_approval' and (z.consumed_version_id is not null or z.consumed_deletion_id is not null or z.request_id<>(p->>'request_id')::uuid or z.request_payload<>p
  or z.request_hash<>fabrik_private.canonical_request_hash(p,a.actor_id,a.accountable_human_id)) then
  raise exception 'Approval already used or does not match exact request' using errcode='42501';
 end if;
 return z;
end $function$
;

-- Retained 7-argument form: refuses unscoped grants with a clear message (22023).
create or replace function fabrik.fabrik_grant_permission(p_issuance_request_id uuid,p_executor_id uuid,p_record_kinds text[],p_record_id uuid,p_actions text[],p_expires_at timestamptz,p_reason text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin raise exception 'scope_id is required; use the scoped grant function' using errcode='22023'; end $$;

CREATE OR REPLACE FUNCTION fabrik.fabrik_grant_permission(p_issuance_request_id uuid, p_executor_id uuid, p_scope_id uuid, p_record_kinds text[], p_record_id uuid, p_actions text[], p_expires_at timestamp with time zone, p_reason text, p_own_records boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare a fabrik.actor; e fabrik.actor; z fabrik.authorisation; h text; req jsonb;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 select * into e from fabrik.actor where actor_id=p_executor_id and enabled;
 if not found then raise exception 'Executor unavailable' using errcode='22023'; end if;
 if p_scope_id is null or not exists(select 1 from fabrik.scope where scope_id=p_scope_id and enabled) then raise exception 'Scope unavailable' using errcode='22023'; end if;
 req:=jsonb_build_object('scope_id',p_scope_id,'operation','grant','executor',p_executor_id,'kinds',p_record_kinds,'record',p_record_id,'actions',p_actions,'expiry',p_expires_at,'reason',p_reason)
  ||case when coalesce(p_own_records,false) then jsonb_build_object('own_records',true) else '{}'::jsonb end;
 h:=fabrik_private.canonical_request_hash(req,a.actor_id,e.accountable_human_id);
 select * into z from fabrik.authorisation where issued_by_actor_id=a.actor_id and issuance_request_id=p_issuance_request_id;
 if found then
  if z.issuance_hash<>h then raise exception 'Issuance retry differs' using errcode='22023'; end if;
  return to_jsonb(z);
 end if;
 if p_expires_at is not null and (not isfinite(p_expires_at) or p_expires_at<=clock_timestamp()) then raise exception 'Expiry must be in the future' using errcode='22023'; end if;
 if p_record_id is not null and not exists(select 1 from fabrik.record where record_id=p_record_id and scope_id=p_scope_id and kind=any(p_record_kinds)) then
  raise exception 'Record scope does not match kinds' using errcode='22023';
 end if;
 if coalesce(p_own_records,false) then
  if p_record_id is not null then raise exception 'A grant limited to own records covers no single record' using errcode='22023'; end if;
  if p_actions is null or 'delete'=any(p_actions) then raise exception 'A grant limited to own records does not carry delete' using errcode='22023'; end if;
  if not 'read'=any(p_actions) then raise exception 'A grant limited to own records carries read' using errcode='22023'; end if;
 end if;
 insert into fabrik.authorisation(scope_id,executor_actor_id,accountable_human_id,issued_by_actor_id,mode,issuance_request_id,issuance_hash,record_kinds,record_id,allowed_actions,own_records,expires_at,reason)
 values(p_scope_id,e.actor_id,e.accountable_human_id,a.actor_id,'standing_permission',p_issuance_request_id,h,p_record_kinds,p_record_id,p_actions,coalesce(p_own_records,false),p_expires_at,p_reason) returning * into z;
 return to_jsonb(z);
end $function$
;

CREATE OR REPLACE FUNCTION fabrik.fabrik_approve_change(p_issuance_request_id uuid, p_executor_id uuid, p_request jsonb, p_expires_at timestamp with time zone, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare a fabrik.actor; e fabrik.actor; z fabrik.authorisation; ih text; rh text; actions text[]; existing_id uuid;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 if p_request ? 'operation' then
  if a.actor_kind<>'human' then raise exception 'Record deletion needs a human administrator''s approval' using errcode='42501'; end if;
 else
  perform fabrik_private.validate_shape(p_request);
 end if;
 select * into e from fabrik.actor where actor_id=p_executor_id and enabled;
 if not found then raise exception 'Executor unavailable' using errcode='22023'; end if;
 if e.requires_human_approval and a.actor_kind<>'human' then raise exception 'Executor requires human-issued approval' using errcode='42501'; end if;
 perform fabrik_private.assert_request_scope(p_request,e.actor_id);
 rh:=fabrik_private.canonical_request_hash(p_request,e.actor_id,e.accountable_human_id);
 ih:=fabrik_private.canonical_request_hash(jsonb_build_object('operation','approve','request',p_request,'executor',p_executor_id,'expiry',p_expires_at,'reason',p_reason),a.actor_id,e.accountable_human_id);
 select * into z from fabrik.authorisation where issued_by_actor_id=a.actor_id and issuance_request_id=p_issuance_request_id;
 if found then
  if z.issuance_hash<>ih then raise exception 'Issuance retry differs' using errcode='22023'; end if;
  return to_jsonb(z);
 end if;
 if p_expires_at is null or not isfinite(p_expires_at) or p_expires_at<=clock_timestamp() then raise exception 'Exact approval needs future expiry' using errcode='22023'; end if;
 actions:=case when p_request ? 'operation' then fabrik_private.validate_deletion(p_request) else fabrik_private.validate_version(p_request) end;
 select record_id into existing_id from fabrik.record where record_id=(p_request->>'record_id')::uuid;
 insert into fabrik.authorisation(scope_id,executor_actor_id,accountable_human_id,issued_by_actor_id,mode,issuance_request_id,issuance_hash,record_kinds,record_id,allowed_actions,request_id,request_payload,request_hash,expires_at,reason)
 values((p_request->>'scope_id')::uuid,e.actor_id,e.accountable_human_id,a.actor_id,'explicit_approval',p_issuance_request_id,ih,array[p_request->>'kind'],existing_id,actions,
  (p_request->>'request_id')::uuid,p_request,rh,p_expires_at,p_reason) returning * into z;
 return to_jsonb(z);
end $function$
;

create function fabrik.fabrik_revoke_authorisation(p_authorisation_id uuid,p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; z fabrik.authorisation;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 if p_reason is null or length(btrim(p_reason)) not between 1 and 4000 then raise exception 'Revocation reason required' using errcode='22023'; end if;
 select * into z from fabrik.authorisation where authorisation_id=p_authorisation_id;
 if not found then raise exception 'Authorisation unavailable' using errcode='22023'; end if;
 if z.revoked_at is not null then return to_jsonb(z); end if;
 update fabrik.authorisation set revoked_at=clock_timestamp(),revoked_by_actor_id=a.actor_id,revocation_reason=p_reason
 where authorisation_id=p_authorisation_id returning * into z;
 return to_jsonb(z);
end $$;

CREATE OR REPLACE FUNCTION fabrik.fabrik_save_version(p_request jsonb, p_authorisation_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare a fabrik.actor; z fabrik.authorisation; v fabrik.record_version; oldv fabrik.record_version;
 h text; actions text[]; aid uuid:=p_authorisation_id; l jsonb; rid uuid; vnum integer; vid uuid; t timestamptz; w jsonb:='[]'::jsonb; k text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 perform fabrik_private.validate_shape(p_request);
 rid:=(p_request->>'record_id')::uuid;
 -- The record and each record it links to stay as they are until the save ends: a deletion or a
 -- move waits. Other saves go on.
 perform fabrik_private.hold_records(rid||array(select tv.record_id from fabrik.record_version tv
  where tv.version_id in (select (lnk->>'target_version_id')::uuid from jsonb_array_elements(p_request->'links') lnk)),false);
 perform fabrik_private.assert_request_scope(p_request,a.actor_id);
 h:=fabrik_private.canonical_request_hash(p_request,a.actor_id,a.accountable_human_id);
 select * into v from fabrik.record_version where request_id=(p_request->>'request_id')::uuid;
 if found then
  if v.executor_actor_id<>a.actor_id or v.request_hash<>h or not fabrik_private.can_read_record(v.record_id) then
   raise exception 'Save retry unavailable or different' using errcode='42501';
  end if;
  return to_jsonb(v)||jsonb_build_object('scope_id',(p_request->>'scope_id')::uuid,'warnings',w);
 end if;
 actions:=fabrik_private.validate_version(p_request);
 if aid is null then
  if a.actor_kind<>'human' or a.authority_class<>'administrator' then raise exception 'Supply the id of a grant or approval that covers this change' using errcode='42501'; end if;
  aid:=(fabrik.fabrik_approve_change((p_request->>'request_id')::uuid,a.actor_id,p_request,clock_timestamp()+interval '5 minutes',p_request->>'reason')->>'authorisation_id')::uuid;
 end if;
 perform fabrik_private.hold_approval(aid);
 z:=fabrik_private.assert_authority(p_request,aid,actions);
 select * into oldv from fabrik.record_version where record_id=rid order by change_no desc limit 1;
 t:=clock_timestamp(); vid:=gen_random_uuid(); vnum:=coalesce(oldv.version_number,0)+1;
 begin
  if oldv.version_id is null then
   insert into fabrik.record(record_id,kind,scope_id,created_by,created_at) values(rid,p_request->>'kind',(p_request->>'scope_id')::uuid,a.actor_id,t);
  end if;
  insert into fabrik.record_version(version_id,record_id,version_number,previous_version_id,change_no,request_id,request_hash,recorded_at,
   executor_actor_id,accountable_human_id,authority_mode,authorisation_id,title,change_reason,payload)
  values(vid,rid,vnum,oldv.version_id,nextval('fabrik.change_no_seq'::regclass),(p_request->>'request_id')::uuid,h,t,
   a.actor_id,a.accountable_human_id,z.mode,z.authorisation_id,p_request->>'title',p_request->>'reason',fabrik_private.with_owner_label(p_request)->'payload') returning * into v;
 exception when unique_violation then
  -- Another save of the same record, or of the same request, finished first.
  get stacked diagnostics k=constraint_name;
  if k in ('record_pkey','record_version_record_id_version_number_key','record_version_request_id_key') then
   raise exception 'This record was changed by another save. Read it again, then save again.' using errcode='40001';
  end if;
  raise;
 end;
 perform set_config('fabrik.saving_version',vid::text,true);
 for l in select value from jsonb_array_elements(p_request->'links') loop
  insert into fabrik.version_link(source_version_id,target_version_id,relation,locator,note)
   values(vid,(l->>'target_version_id')::uuid,l->>'relation',l->>'locator',l->>'note');
 end loop;
 perform set_config('fabrik.saving_version','',true);
 if z.mode='explicit_approval' then
  update fabrik.authorisation set consumed_version_id=vid where authorisation_id=z.authorisation_id;
 end if;
 return to_jsonb(v)||jsonb_build_object('scope_id',(p_request->>'scope_id')::uuid,'warnings',w);
end $function$
;

-- Deletes a record's content under an exact approval from a human administrator, used once.
-- The actor needs a live grant with delete for the record's kind, unless an administrator.
create function fabrik.fabrik_delete_record(p_request jsonb, p_authorisation_id uuid default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; z fabrik.authorisation; d fabrik.record_deletion; actions text[];
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if jsonb_typeof(p_request) is distinct from 'object' or p_request->>'operation' is distinct from 'delete' then
  raise exception 'A deletion request has operation delete' using errcode='22023';
 end if;
 select * into d from fabrik.record_deletion where request_id=(p_request->>'request_id')::uuid;
 if found then
  if d.executor_actor_id<>a.actor_id or d.record_id::text is distinct from p_request->>'record_id' then
   raise exception 'Deletion retry unavailable or different' using errcode='42501';
  end if;
  return to_jsonb(d);
 end if;
 -- The record waits for the saves under way on it and on records linking to it, and holds off new ones.
 perform fabrik_private.hold_records(array[(p_request->>'record_id')::uuid],true);
 perform fabrik_private.assert_request_scope(p_request,a.actor_id);
 actions:=fabrik_private.validate_deletion(p_request);
 if p_authorisation_id is null then raise exception 'Record deletion needs an approval' using errcode='42501'; end if;
 perform fabrik_private.hold_approval(p_authorisation_id);
 z:=fabrik_private.assert_authority(p_request,p_authorisation_id,actions);
 if z.mode<>'explicit_approval' or not exists(select 1 from fabrik.actor where actor_id=z.issued_by_actor_id and actor_kind='human' and authority_class='administrator') then
  raise exception 'Record deletion needs a human administrator''s approval' using errcode='42501';
 end if;
 if a.authority_class<>'administrator' and not exists(select 1 from fabrik.authorisation g where g.executor_actor_id=a.actor_id
   and g.scope_id=(p_request->>'scope_id')::uuid and g.mode='standing_permission' and 'delete'=any(g.allowed_actions)
   and p_request->>'kind'=any(g.record_kinds) and (g.record_id is null or g.record_id=(p_request->>'record_id')::uuid)
   and fabrik_private.authority_live(g.authorisation_id)) then
  raise exception 'Action outside authority scope' using errcode='42501';
 end if;
 d:=fabrik_private.erase_record(p_request,z.authorisation_id,a.actor_id,a.accountable_human_id);
 update fabrik.authorisation set consumed_deletion_id=d.deletion_id where authorisation_id=z.authorisation_id;
 return to_jsonb(d);
end $$;

-- Administrator provisioning, run in the SQL Editor by the postgres login only.
CREATE OR REPLACE FUNCTION fabrik_private.provision_grant(p_approver_actor_id uuid, p_issuance_request_id uuid, p_executor_id uuid, p_scope_id uuid, p_record_kinds text[], p_record_id uuid, p_actions text[], p_expires_at timestamp with time zone, p_reason text, p_own_records boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare previous_actor text; a fabrik.actor; e fabrik.actor; z fabrik.authorisation; h text; req jsonb;
begin
 if fabrik_private.request_auth_uid() is not null or not pg_has_role(session_user,'fabrik_owner','MEMBER') then
  raise exception 'Provisioning requires the administrator login without an Auth identity' using errcode='42501';
 end if;
 if p_approver_actor_id is null then raise exception 'Administrator approver required' using errcode='22023'; end if;
 previous_actor:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',p_approver_actor_id::text,true);
 perform fabrik_private.lock_writes(); a:=fabrik_private.acting_actor();
 if a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 select * into e from fabrik.actor where actor_id=p_executor_id and enabled;
 if not found then raise exception 'Executor unavailable' using errcode='22023'; end if;
 if p_scope_id is null or not exists(select 1 from fabrik.scope where scope_id=p_scope_id and enabled) then raise exception 'Scope unavailable' using errcode='22023'; end if;
 req:=jsonb_build_object('scope_id',p_scope_id,'operation','grant','executor',p_executor_id,'kinds',p_record_kinds,'record',p_record_id,'actions',p_actions,'expiry',p_expires_at,'reason',p_reason)
  ||case when coalesce(p_own_records,false) then jsonb_build_object('own_records',true) else '{}'::jsonb end;
 h:=fabrik_private.canonical_request_hash(req,a.actor_id,e.accountable_human_id);
 select * into z from fabrik.authorisation where issued_by_actor_id=a.actor_id and issuance_request_id=p_issuance_request_id;
 if found then
  if z.issuance_hash<>h then raise exception 'Issuance retry differs' using errcode='22023'; end if;
  perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true); return to_jsonb(z);
 end if;
 if p_expires_at is not null and (not isfinite(p_expires_at) or p_expires_at<=clock_timestamp()) then raise exception 'Expiry must be in the future' using errcode='22023'; end if;
 if p_record_id is not null and not exists(select 1 from fabrik.record where record_id=p_record_id and scope_id=p_scope_id and kind=any(p_record_kinds)) then
  raise exception 'Record scope does not match kinds' using errcode='22023';
 end if;
 if coalesce(p_own_records,false) then
  if p_record_id is not null then raise exception 'A grant limited to own records covers no single record' using errcode='22023'; end if;
  if p_actions is null or 'delete'=any(p_actions) then raise exception 'A grant limited to own records does not carry delete' using errcode='22023'; end if;
  if not 'read'=any(p_actions) then raise exception 'A grant limited to own records carries read' using errcode='22023'; end if;
 end if;
 insert into fabrik.authorisation(scope_id,executor_actor_id,accountable_human_id,issued_by_actor_id,mode,issuance_request_id,issuance_hash,record_kinds,record_id,allowed_actions,own_records,expires_at,reason)
 values(p_scope_id,e.actor_id,e.accountable_human_id,a.actor_id,'standing_permission',p_issuance_request_id,h,p_record_kinds,p_record_id,p_actions,coalesce(p_own_records,false),p_expires_at,p_reason) returning * into z;
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true); return to_jsonb(z);
exception when others then
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true);
 raise;
end $function$
;

CREATE OR REPLACE FUNCTION fabrik_private.provision_revocation(p_approver_actor_id uuid, p_authorisation_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare previous_actor text; a fabrik.actor; z fabrik.authorisation;
begin
 if fabrik_private.request_auth_uid() is not null or not pg_has_role(session_user,'fabrik_owner','MEMBER') then
  raise exception 'Provisioning requires the administrator login without an Auth identity' using errcode='42501';
 end if;
 if p_approver_actor_id is null then raise exception 'Administrator approver required' using errcode='22023'; end if;
 previous_actor:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',p_approver_actor_id::text,true);
 perform fabrik_private.lock_writes(); a:=fabrik_private.acting_actor();
 if a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 if p_reason is null or length(btrim(p_reason)) not between 1 and 4000 then raise exception 'Revocation reason required' using errcode='22023'; end if;
 select * into z from fabrik.authorisation where authorisation_id=p_authorisation_id;
 if not found then raise exception 'Authorisation unavailable' using errcode='22023'; end if;
 if z.revoked_at is not null then perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true); return to_jsonb(z); end if;
 update fabrik.authorisation set revoked_at=clock_timestamp(),revoked_by_actor_id=a.actor_id,revocation_reason=p_reason
 where authorisation_id=p_authorisation_id returning * into z;
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true); return to_jsonb(z);
exception when others then
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true);
 raise;
end $function$
;

revoke all on function fabrik_private.provision_grant(uuid,uuid,uuid,uuid,text[],uuid,text[],timestamptz,text,boolean),
 fabrik_private.provision_revocation(uuid,uuid,text) from public, anon, authenticated;
grant execute on function fabrik_private.provision_grant(uuid,uuid,uuid,uuid,text[],uuid,text[],timestamptz,text,boolean),
 fabrik_private.provision_revocation(uuid,uuid,text) to fabrik_owner;
reset role;

-- 4e. Owned by fabrik_reader: permission-filtered reads.
set role fabrik_reader;

create function fabrik_private.read_actor() returns fabrik.actor
language plpgsql stable set search_path=pg_catalog as $$
begin
 if current_setting('transaction_isolation')<>'read committed' then raise exception 'fabrik reads require READ COMMITTED for current permissions' using errcode='25001'; end if;
 return fabrik_private.current_actor();
end $$;
grant execute on function fabrik_private.read_actor() to fabrik_identity;
create function fabrik_private.read_cutoff(p_cutoff bigint) returns bigint
language plpgsql stable set search_path=pg_catalog as $$
declare m bigint;
begin
 perform fabrik_private.read_actor();
 select coalesce(max(change_no),0) into m from fabrik.record_version;
 if p_cutoff is not null and (p_cutoff<0 or p_cutoff>m) then raise exception 'Cutoff outside accessible history' using errcode='22023'; end if;
 return coalesce(p_cutoff,m);
end $$;

CREATE OR REPLACE FUNCTION fabrik.fabrik_get_record(p_record_id uuid, p_cutoff bigint DEFAULT NULL::bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare c bigint; v fabrik.record_version;
begin
 c:=fabrik_private.read_cutoff(p_cutoff);
 if exists(select 1 from fabrik.record where record_id=p_record_id and deleted_at is not null) then
  return jsonb_build_object('cutoff',c,'deleted',(select to_jsonb(x) from fabrik.record_deletion x where x.record_id=p_record_id));
 end if;
 select * into v from fabrik.record_version where record_id=p_record_id and change_no<=c order by change_no desc limit 1;
 if not found then return null; end if;
 return jsonb_build_object('cutoff',c,'version',to_jsonb(v)||jsonb_build_object('scope_id',(select scope_id from fabrik.record where record_id=v.record_id)),'links',coalesce((select jsonb_agg(to_jsonb(l) order by l.link_id) from fabrik.version_link l where source_version_id=v.version_id),'[]'::jsonb));
end $function$
;

create function fabrik.fabrik_get_authorisations(p_executor_id uuid default null,p_cursor uuid default null,p_limit integer default 100) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if a.authority_class<>'administrator' and p_executor_id is not null and p_executor_id<>a.actor_id then return jsonb_build_object('items','[]'::jsonb,'next_cursor',null); end if;
 with page as (select * from fabrik.authorisation where (p_executor_id is null or executor_actor_id=p_executor_id)
  and (p_cursor is null or authorisation_id>p_cursor) order by authorisation_id limit p_limit)
 select jsonb_build_object('items',coalesce(jsonb_agg(to_jsonb(page) order by authorisation_id),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(authorisation_id order by authorisation_id desc))[1] end) into result from page;
 return result;
end $$;

CREATE OR REPLACE FUNCTION fabrik.fabrik_get_history(p_record_id uuid, p_cutoff bigint DEFAULT NULL::bigint, p_cursor bigint DEFAULT 0, p_limit integer DEFAULT 100)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare c bigint; result jsonb;
begin
 c:=fabrik_private.read_cutoff(p_cutoff);
 -- The first page may give null for its cursor and its size, as a call that leaves them out does.
 p_cursor:=coalesce(p_cursor,0); p_limit:=coalesce(p_limit,100);
 if p_limit not between 1 and 100 or p_cursor<0 or p_cursor>c then raise exception 'Invalid history page' using errcode='22023'; end if;
 with page as (select v.* from fabrik.record_version v where v.record_id=p_record_id and v.change_no<=c and v.change_no>p_cursor order by v.change_no limit p_limit),
 changes as (select v.change_no,to_jsonb(v)||jsonb_build_object('scope_id',(select scope_id from fabrik.record where record_id=v.record_id),'changed_fields',
  coalesce((select jsonb_agg(k order by k) from (select jsonb_object_keys(v.payload) k union select jsonb_object_keys(prev.payload) k) keys where v.payload->k is distinct from prev.payload->k),'[]'::jsonb)
   ||case when v.title is distinct from prev.title then '["title"]'::jsonb else '[]'::jsonb end
   ||case when
    coalesce((select jsonb_agg(to_jsonb(l)-array['link_id','source_version_id'] order by l.target_version_id,l.relation,l.locator,l.note) from fabrik.version_link l where l.source_version_id=v.version_id),'[]'::jsonb)
    is distinct from
    coalesce((select jsonb_agg(to_jsonb(l)-array['link_id','source_version_id'] order by l.target_version_id,l.relation,l.locator,l.note) from fabrik.version_link l where l.source_version_id=prev.version_id),'[]'::jsonb)
    then '["links"]'::jsonb else '[]'::jsonb end,
  'links',coalesce((select jsonb_agg(to_jsonb(l) order by l.link_id) from fabrik.version_link l where l.source_version_id=v.version_id),'[]'::jsonb)) item
 from page v left join fabrik.record_version prev on prev.version_id=v.previous_version_id)
 select jsonb_build_object('cutoff',c,'items',coalesce(jsonb_agg(item order by change_no),'[]'::jsonb),'next_cursor',case when count(*)=p_limit then max(change_no) end,
  'deleted',(select to_jsonb(x) from fabrik.record_deletion x join fabrik.record r using(record_id) where x.record_id=p_record_id)) into result from changes;
 return result;
end $function$
;

reset role;
set role fabrik_identity;
CREATE OR REPLACE FUNCTION fabrik_private.read_progress(p_cutoff bigint, p_observed_at timestamp with time zone, p_cursor uuid, p_limit integer, p_scope_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare rr uuid[]; m bigint; c bigint; obs timestamptz:=coalesce(p_observed_at,clock_timestamp()); latest_time timestamptz; result jsonb;
begin
 perform fabrik_private.read_actor();
 rr:=array(select fabrik_private.readable_records());
 select coalesce(max(v.change_no),0) into m from fabrik.record_version v where v.record_id in (select unnest(rr));
 if p_cutoff is not null and (p_cutoff<0 or p_cutoff>m) then raise exception 'Cutoff outside accessible history' using errcode='22023'; end if;
 c:=coalesce(p_cutoff,m);
 if p_limit is null or p_limit not between 1 and 100 or not isfinite(obs) or obs>clock_timestamp() then raise exception 'Invalid progress page or observation time' using errcode='22023'; end if;
 select max(v.recorded_at) into latest_time from fabrik.record_version v join fabrik.record r using(record_id) where v.change_no<=c and (p_scope_id is null or r.scope_id=p_scope_id) and r.record_id in (select unnest(rr));
 if obs<latest_time then raise exception 'Observation time precedes selected content' using errcode='22023'; end if;
 with hist as (
  select v.*,r.scope_id,fabrik_private.activity_state(v.payload->>'state') state,
   lag(fabrik_private.activity_state(v.payload->>'state')) over(partition by v.record_id order by v.change_no) prior_state
  from fabrik.record_version v join fabrik.record r using(record_id) where r.kind='activity' and r.deleted_at is null and r.record_id in (select unnest(rr)) and v.change_no<=c and (p_scope_id is null or r.scope_id=p_scope_id)
 ), latest as (select distinct on(record_id) * from hist order by record_id,change_no desc),
 times as (select record_id,min(recorded_at) first_saved_at,min(recorded_at) filter(where state='in_progress' and prior_state is distinct from 'in_progress') started_at,
  max(recorded_at) filter(where state='completed' and prior_state is distinct from 'completed') finished_at from hist group by record_id),
 page as (select l.*,t.first_saved_at,t.started_at,case when l.state='completed' then t.finished_at else null end actual_finish
  from latest l join times t using(record_id) where p_cursor is null or l.record_id>p_cursor order by l.record_id limit p_limit),
 items as (select q.record_id,to_jsonb(q)||jsonb_build_object(
  'assignee_name',fabrik_private.actor_name((q.payload->>'assignee_actor_id')::uuid),
  'creator_actor_id',case when q.payload->>'activity_kind'='plan' then (select fabrik_private.actor_person(o.created_by) from fabrik.record o where o.record_id=q.record_id) end,
  'creator_name',case when q.payload->>'activity_kind'='plan' then (select fabrik_private.actor_name(fabrik_private.actor_person(o.created_by)) from fabrik.record o where o.record_id=q.record_id) end,
  'baseline_finish_variance_seconds',extract(epoch from (q.actual_finish-(q.payload->>'baseline_finish_at')::timestamptz)),
  'forecast_finish_variance_seconds',extract(epoch from (q.actual_finish-(q.payload->>'forecast_finish_at')::timestamptz)),
  'baseline_overdue_seconds',case when q.payload->>'state' not in ('completed','cancelled') and q.payload->>'baseline_finish_at' is not null then greatest(0,extract(epoch from(obs-(q.payload->>'baseline_finish_at')::timestamptz))) else null end,
  'forecast_overdue_seconds',case when q.payload->>'state' not in ('completed','cancelled') and q.payload->>'forecast_finish_at' is not null then greatest(0,extract(epoch from(obs-(q.payload->>'forecast_finish_at')::timestamptz))) else null end,
  'overdue_seconds',case when q.payload->>'state' not in ('completed','cancelled') and coalesce(q.payload->>'forecast_finish_at',q.payload->>'baseline_finish_at') is not null then greatest(0,extract(epoch from(obs-coalesce(q.payload->>'forecast_finish_at',q.payload->>'baseline_finish_at')::timestamptz))) else null end,
  'dependencies',coalesce((select jsonb_agg(jsonb_build_object('record_id',d.record_id,'referenced_version_id',vl.target_version_id,'current_version_id',d.version_id,'state',d.state,'unfinished',d.state<>'completed') order by d.record_id)
   from fabrik.version_link vl join fabrik.record_version referenced on referenced.version_id=vl.target_version_id
   join latest d on d.record_id=referenced.record_id where vl.source_version_id=q.version_id and vl.relation='depends_on'),'[]'::jsonb),
  'parent',(select jsonb_build_object('record_id',referenced.record_id,'referenced_version_id',vl.target_version_id)
   from fabrik.version_link vl join fabrik.record_version referenced on referenced.version_id=vl.target_version_id
   join latest pl on pl.record_id=referenced.record_id where vl.source_version_id=q.version_id and vl.relation='parent'),
  -- The activity's links to evidence, and the evidence linked to a version of the activity that
  -- differs from this one only in its state.
  'evidence',coalesce((select jsonb_agg(e.item order by e.record_id,e.referenced_version_id) from (
   select referenced.record_id,vl.target_version_id referenced_version_id,jsonb_build_object('record_id',referenced.record_id,'referenced_version_id',vl.target_version_id,
    'current_version_id',(select cv.version_id from fabrik.record_version cv where cv.record_id=referenced.record_id and cv.change_no<=c order by cv.change_no desc limit 1),
    'title',referenced.title,'standing',referenced.payload->>'standing','deleted',er.deleted_at is not null) item
   from fabrik.version_link vl join fabrik.record_version referenced on referenced.version_id=vl.target_version_id
   join fabrik.record er on er.record_id=referenced.record_id where vl.source_version_id=q.version_id and vl.relation='supports' and er.kind='evidence' and er.record_id in (select unnest(rr))
   union all
   select ev.record_id,ev.version_id,jsonb_build_object('record_id',ev.record_id,'referenced_version_id',ev.version_id,'current_version_id',ev.version_id,
    'title',ev.title,'standing',ev.payload->>'standing','deleted',false)
   from fabrik_private.evidence_through_state(q.record_id,q.title,q.payload,c) t join fabrik.record_version ev on ev.version_id=t.version_id
   where t.record_id in (select unnest(rr)) and not exists(select 1 from fabrik.version_link ol join fabrik.record_version ot on ot.version_id=ol.target_version_id
    where ol.source_version_id=q.version_id and ol.relation='supports' and ot.record_id=t.record_id)) e),'[]'::jsonb)) item from page q),
 counts as (select state,count(*) n from latest group by state)
 select jsonb_build_object('cutoff',c,'observed_at',obs,'counts',
  '{"pending":0,"in_progress":0,"paused":0,"completed":0,"cancelled":0}'::jsonb||coalesce((select jsonb_object_agg(state,n) from counts),'{}'::jsonb),
  'items',coalesce((select jsonb_agg(item order by record_id) from items),'[]'::jsonb),
  'next_cursor',case when (select count(*) from page)=p_limit then (select record_id from page order by record_id desc limit 1) end) into result;
 return result;
end $function$
;
revoke all on function fabrik_private.read_progress(bigint,timestamptz,uuid,integer,uuid) from public, anon, authenticated;
grant execute on function fabrik_private.read_progress(bigint,timestamptz,uuid,integer,uuid) to fabrik_owner, fabrik_reader;
reset role;
set role fabrik_reader;
CREATE OR REPLACE FUNCTION fabrik.fabrik_get_progress(p_cutoff bigint, p_observed_at timestamp with time zone, p_cursor uuid, p_limit integer, p_scope_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
 select fabrik_private.read_progress(p_cutoff,p_observed_at,p_cursor,p_limit,p_scope_id)
$function$
;

create or replace function fabrik.fabrik_get_progress(p_cutoff bigint default null,p_observed_at timestamptz default null,p_cursor uuid default null,p_limit integer default 100) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik.fabrik_get_progress(p_cutoff,p_observed_at,p_cursor,p_limit,null::uuid)
$$;

-- What deleting a record would empty, the records that link to it, and the request to approve,
-- with its reason left for the actor to give. Changes nothing.
create function fabrik.fabrik_preview_deletion(p_record_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare r fabrik.record; f jsonb;
begin
 perform fabrik_private.read_actor();
 select * into r from fabrik.record where record_id=p_record_id;
 if not found then return null; end if;
 if r.deleted_at is not null then
  return jsonb_build_object('deleted',(select to_jsonb(x) from fabrik.record_deletion x where x.record_id=r.record_id));
 end if;
 f:=fabrik_private.deletion_facts(r.record_id);
 return jsonb_build_object('record_id',r.record_id,'scope_id',r.scope_id,'kind',r.kind,
  'title',(select v.title from fabrik.record_version v where v.record_id=r.record_id order by v.change_no desc limit 1),
  'versions',f->'versions','links',f->'links','approvals',f->'approvals','dependents',f->'dependents',
  'request',jsonb_build_object('operation','delete','request_id',gen_random_uuid(),'record_id',r.record_id,'scope_id',r.scope_id,
   'kind',r.kind,'reason',null,'dependents',f->'dependents'));
end $$;

-- The signed-in actor's own record: name, kind, authority, and the person accountable for them.
create function fabrik.fabrik_get_actor() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 return jsonb_build_object('actor_id',a.actor_id,'display_name',a.display_name,'actor_kind',a.actor_kind,
  'authority_class',a.authority_class,'requires_human_approval',a.requires_human_approval,
  'accountable_human_id',a.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(a.accountable_human_id));
end $$;

create function fabrik.fabrik_get_scopes(p_cursor uuid default null,p_limit integer default 100) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
 perform fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 with page as (select scope_id,code,display_name,description,enabled from fabrik.scope where p_cursor is null or scope_id>p_cursor order by scope_id limit p_limit)
 select jsonb_build_object('items',coalesce(jsonb_agg(to_jsonb(page) order by scope_id),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(scope_id order by scope_id desc))[1] end) into result from page;
 return result;
end $$;

-- The records the actor may read, newest save first: each record's latest version at the cutoff,
-- with its kind, scope, title, and when and by whom it was saved. Filters by kind, by scope, and by
-- words that must all appear in the title, in any case. Deleted records are left out.
reset role;
set role fabrik_identity;
create or replace function fabrik_private.read_records(p_kind text,p_scope_id uuid,p_title text,
 p_cutoff bigint,p_cursor bigint,p_limit integer) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare rr uuid[]; m bigint; c bigint; words text[]; result jsonb;
begin
 perform fabrik_private.read_actor();
 rr:=array(select fabrik_private.readable_records());
 select coalesce(max(v.change_no),0) into m from fabrik.record_version v where v.record_id in (select unnest(rr));
 if p_cutoff is not null and (p_cutoff<0 or p_cutoff>m) then raise exception 'Cutoff outside accessible history' using errcode='22023'; end if;
 c:=coalesce(p_cutoff,m);
 if p_limit is null or p_limit not between 1 and 100 or (p_cursor is not null and p_cursor<1) then raise exception 'Invalid records page' using errcode='22023'; end if;
 if p_kind is not null and p_kind not in ('activity','decision','model','evidence') then raise exception 'Kind must be activity, decision, model or evidence' using errcode='22023'; end if;
 words:=array(select replace(replace(replace(w,'\','\\'),'%','\%'),'_','\_') from regexp_split_to_table(btrim(coalesce(p_title,'')),'\s+') w where w<>'');
 with latest as (select distinct on(v.record_id) v.record_id,v.version_id,v.version_number,v.change_no,v.title,v.recorded_at,v.executor_actor_id,r.kind,r.scope_id
  from fabrik.record_version v join fabrik.record r using(record_id)
  where r.deleted_at is null and r.record_id in (select unnest(rr)) and v.change_no<=c and (p_kind is null or r.kind=p_kind) and (p_scope_id is null or r.scope_id=p_scope_id)
  order by v.record_id,v.change_no desc),
 page as (select * from latest l where (p_cursor is null or l.change_no<p_cursor)
  and not exists(select 1 from unnest(words) w where l.title not ilike '%'||w||'%')
  order by l.change_no desc limit p_limit)
 select jsonb_build_object('cutoff',c,
  'items',coalesce(jsonb_agg(jsonb_build_object('record_id',record_id,'kind',kind,'scope_id',scope_id,'title',title,'version_id',version_id,
   'version_number',version_number,'change_no',change_no,'saved_at',recorded_at,'saved_by',fabrik_private.actor_name(executor_actor_id)) order by change_no desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then min(change_no) end) into result from page;
 return result;
end $$;
revoke all on function fabrik_private.read_records(text,uuid,text,bigint,bigint,integer) from public, anon, authenticated;
grant execute on function fabrik_private.read_records(text,uuid,text,bigint,bigint,integer) to fabrik_owner, fabrik_reader;
reset role;
set role fabrik_reader;
create or replace function fabrik.fabrik_find_records(p_kind text default null,p_scope_id uuid default null,p_title text default null,
 p_cutoff bigint default null,p_cursor bigint default null,p_limit integer default 100) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik_private.read_records(p_kind,p_scope_id,p_title,p_cutoff,p_cursor,p_limit)
$$;

reset role;

-- ===================================================================
-- 5. Triggers and row-level security policies
-- ===================================================================
set role fabrik_owner;
revoke create on schema fabrik_private from fabrik_identity, fabrik_writer, fabrik_reader;
revoke create on schema fabrik from fabrik_writer, fabrik_reader;

create constraint trigger actor_human_reference after insert or update on fabrik.actor
 deferrable initially deferred for each row execute function fabrik_private.guard_actor_reference();
create trigger actor_change before insert or update or delete on fabrik.actor
 for each row execute function fabrik_private.guard_actor_change();
create trigger actor_change_audit after insert or update on fabrik.actor
 for each row execute function fabrik_private.log_actor_change();
create trigger actor_approver_remains after update on fabrik.actor
 for each statement execute function fabrik_private.guard_approver_remains();
create trigger actor_change_insert_guard before insert on fabrik.actor_change
 for each row execute function fabrik_private.guard_actor_change_log();
create trigger actor_change_immutable before update or delete or truncate on fabrik.actor_change
 for each statement execute function fabrik_private.guard_actor_change_log();
create trigger scope_guard before insert or update or delete on fabrik.scope
 for each row execute function fabrik_private.guard_scope();
create trigger record_immutable before insert or update or delete on fabrik.record
 for each row execute function fabrik_private.guard_version();
create trigger version_immutable before insert or update or delete on fabrik.record_version
 for each row execute function fabrik_private.guard_version();
create trigger link_immutable before insert or update or delete on fabrik.version_link
 for each row execute function fabrik_private.guard_version_link();
create trigger authorisation_guard before insert or update or delete on fabrik.authorisation
 for each row execute function fabrik_private.guard_authorisation();
create trigger record_deletion_guard before insert or update or delete on fabrik.record_deletion
 for each row execute function fabrik_private.guard_record_deletion();
create trigger record_deletion_immutable before truncate on fabrik.record_deletion
 for each statement execute function fabrik_private.guard_record_deletion();

create policy actor_identity_read on fabrik.actor for select to fabrik_identity using (true);
create policy actor_writer_read on fabrik.actor for select to fabrik_writer using (true);
create policy actor_reader_read on fabrik.actor for select to fabrik_reader
 using (actor_id=(select (fabrik_private.current_actor()).actor_id));

create policy scope_identity_read on fabrik.scope for select to fabrik_identity using (true);
create policy scope_writer_read on fabrik.scope for select to fabrik_writer using (true);
create policy scope_reader_read on fabrik.scope for select to fabrik_reader using (fabrik_private.can_see_scope(scope_id));

create policy record_identity_read on fabrik.record for select to fabrik_identity using (true);
create policy record_writer_read on fabrik.record for select to fabrik_writer using (fabrik_private.can_read_record(record_id));
create policy record_writer_insert on fabrik.record for insert to fabrik_writer
 with check (created_by=(select (fabrik_private.current_actor()).actor_id) and fabrik_private.can_insert_record(scope_id,kind));
create policy record_reader_read on fabrik.record for select to fabrik_reader using (fabrik_private.can_read_record(record_id));

create policy authorisation_identity_read on fabrik.authorisation for select to fabrik_identity using (true);
create policy authorisation_writer_read on fabrik.authorisation for select to fabrik_writer using (true);
create policy authorisation_writer_insert on fabrik.authorisation for insert to fabrik_writer
 with check (issued_by_actor_id=(select (fabrik_private.acting_actor()).actor_id));
create policy authorisation_writer_update on fabrik.authorisation for update to fabrik_writer using (true) with check (true);
create policy authorisation_reader_read on fabrik.authorisation for select to fabrik_reader
 using ((select (fabrik_private.acting_actor()).authority_class)='administrator'
 or executor_actor_id=(select (fabrik_private.acting_actor()).actor_id));

create policy version_identity_read on fabrik.record_version for select to fabrik_identity using (true);
create policy version_writer_read on fabrik.record_version for select to fabrik_writer using (fabrik_private.can_read_record(record_id));
create policy version_writer_insert on fabrik.record_version for insert to fabrik_writer
 with check (executor_actor_id=(select (fabrik_private.current_actor()).actor_id) and fabrik_private.can_insert_version(record_id,authorisation_id));
create policy version_reader_read on fabrik.record_version for select to fabrik_reader using (fabrik_private.can_read_record(record_id));

create policy link_identity_read on fabrik.version_link for select to fabrik_identity using (true);
create policy link_writer_read on fabrik.version_link for select to fabrik_writer using (fabrik_private.can_link(source_version_id,target_version_id));
create policy link_writer_insert on fabrik.version_link for insert to fabrik_writer with check (fabrik_private.can_link(source_version_id,target_version_id));
create policy link_reader_read on fabrik.version_link for select to fabrik_reader using (fabrik_private.can_link(source_version_id,target_version_id));

create policy deletion_identity_read on fabrik.record_deletion for select to fabrik_identity using (true);
create policy deletion_writer_read on fabrik.record_deletion for select to fabrik_writer using (true);
create policy deletion_reader_read on fabrik.record_deletion for select to fabrik_reader using (fabrik_private.can_read_record(record_id));

-- Explicit client denial; the table owner keeps administrative inspection. The reader's own policy
-- is actor_change_reader_read, in section 6.
create policy actor_change_client_denied on fabrik.actor_change for all to anon, authenticated using (false) with check (false);
reset role;

-- ===================================================================
-- 6. Client access: authenticated may use schema fabrik and execute fabrik_* only.
--    anon and PUBLIC get nothing. fabrik_private is never granted to clients.
-- ===================================================================
revoke execute on all functions in schema fabrik, fabrik_private from public, anon, authenticated;
revoke all on all tables in schema fabrik from public, anon, authenticated;
revoke all on all sequences in schema fabrik from public, anon, authenticated;
revoke all on schema fabrik_private from public, anon, authenticated;
grant usage on schema fabrik to authenticated;
do $$
declare f record;
begin
 for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname='fabrik' and p.proname like 'fabrik\_%' escape '\' loop
  execute format('revoke all on function %s from public,anon',f.signature);
  execute format('grant execute on function %s to authenticated',f.signature);
 end loop;
end $$;

-- Refresh the Data API schema cache. Expose schema fabrik (never fabrik_private)
-- under Data API settings in the dashboard; this script does not change that setting.
notify pgrst, 'reload schema';

-- ===================================================================
-- 7. Files: one private Storage bucket per scope, named after the scope's code.
--    In the scope, read permission lets an actor list and download its files, create lets
--    them upload, and read, create and edit together let them replace a file, because a
--    replace is an upload over the file it reads. Read with delete lets them delete any file
--    in the scope, because a delete finds the file it removes. A record's delete also needs a human administrator's approval, through fabrik_delete_record.
-- ===================================================================
-- The storage rules run as the signed-in actor, so their one check lives in a schema
-- of its own, which authenticated may use and the Data API never exposes. The check names
-- every bucket the actor may take an action in, and each rule asks it once per statement,
-- not once per file.
create schema fabrik_storage authorization fabrik_owner;
revoke all on schema fabrik_storage from public;
set role fabrik_owner;
grant create on schema fabrik_storage to fabrik_identity;
reset role;

set role fabrik_identity;
create function fabrik_storage.usable_buckets(p_action text) returns setof text
language sql stable security definer set search_path=pg_catalog as $$
 select s.code from fabrik.actor x
  join fabrik.actor h on h.actor_id=x.accountable_human_id
  join fabrik.scope s on s.enabled
  where x.auth_user_id=fabrik_private.request_auth_uid()
   and x.enabled and h.enabled and h.actor_kind='human'
   and (x.authority_class='administrator'
    or exists(select 1 from fabrik.authorisation z
     where z.executor_actor_id=x.actor_id and z.scope_id=s.scope_id and z.mode='standing_permission'
      and z.record_id is null and not z.own_records and p_action=any(z.allowed_actions)
      and fabrik_private.authority_live(z.authorisation_id)))
$$;
reset role;

set role fabrik_owner;
revoke create on schema fabrik_storage from fabrik_identity;
reset role;
revoke all on function fabrik_storage.usable_buckets(text) from public, anon;
grant usage on schema fabrik_storage to authenticated;
grant execute on function fabrik_storage.usable_buckets(text) to authenticated;

create policy "fabrik: list and download with read permission" on storage.objects
 for select to authenticated using (bucket_id in (select fabrik_storage.usable_buckets('read')));
create policy "fabrik: upload with create permission" on storage.objects
 for insert to authenticated with check (bucket_id in (select fabrik_storage.usable_buckets('create')));
create policy "fabrik: replace with edit permission" on storage.objects
 for update to authenticated using (bucket_id in (select fabrik_storage.usable_buckets('edit')))
 with check (bucket_id in (select fabrik_storage.usable_buckets('edit')));
create policy "fabrik: delete with delete permission" on storage.objects
 for delete to authenticated using (bucket_id in (select fabrik_storage.usable_buckets('delete')));

-- A scope's private bucket is created with the scope, so no scope is ever without one.
-- The bucket must be the scope's own: an existing bucket of that name, private or not,
-- refuses the scope rather than becoming its bucket.
-- Owned by postgres, which may write storage.buckets; fabrik_owner may not.
create function fabrik_storage.create_scope_bucket() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select 1 from storage.buckets where id=new.code or name=new.code) then
  raise exception 'A bucket named % already exists; a scope needs a private bucket of its own', new.code using errcode='23505';
 end if;
 insert into storage.buckets(id, name, public) values (new.code, new.code, false);
 return new;
end $$;
revoke all on function fabrik_storage.create_scope_bucket() from public, anon, authenticated;
create trigger scope_bucket after insert on fabrik.scope
 for each row execute function fabrik_storage.create_scope_bucket();

-- ===================================================================
-- 8. Audit log.
-- ===================================================================
-- Each upload, replacement, move and deletion of a file in a scope's bucket, and who made it.
-- Append-only, written only by the Storage trigger and by the listing of files already present.
set role fabrik_owner;
create table if not exists fabrik.file_event (
 event_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 event text not null check (event in ('uploaded','replaced','moved','deleted')),
 scope_id uuid not null,
 object_id uuid not null,
 name text not null,
 previous_name text,
 actor_id uuid references fabrik.actor(actor_id),
 auth_user_id uuid,
 login name not null default session_user,
 attributed_by text not null default 'none' check (attributed_by in ('sign_in','storage_owner','none'))
);
create index if not exists file_event_time_idx on fabrik.file_event(at desc);
create index if not exists file_event_scope_time_idx on fabrik.file_event(scope_id,at desc);
create index if not exists file_event_actor_idx on fabrik.file_event(actor_id);
alter table fabrik.file_event enable row level security;
revoke all on fabrik.file_event from public;
grant select on fabrik.file_event, fabrik.actor_change to fabrik_reader;

create or replace function fabrik_private.guard_file_event()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 -- The one change allowed: an upgrade naming who made an event, while it sets fabrik.correcting_file_log.
 if tg_op='UPDATE' and current_setting('fabrik.correcting_file_log',true)='on'
   and (to_jsonb(new)-array['actor_id','auth_user_id','attributed_by'])=(to_jsonb(old)-array['actor_id','auth_user_id','attributed_by']) then
  return new;
 end if;
 raise exception 'The file log is append-only' using errcode='23514';
end $$;
revoke all on function fabrik_private.guard_file_event() from public, anon, authenticated;

-- Runs for every change to storage.objects, and logs those in a scope's bucket. The actor is the
-- fabrik actor signed in to the request. Storage writes a file under its own login, with no sign-in,
-- so an upload, replacement or move is then attributed to the file's Storage owner, which Storage
-- sets from the person's sign-in. A deletion without a sign-in names nobody.
create or replace function fabrik_private.log_file_event()
returns trigger language plpgsql security definer set search_path=pg_catalog as $$
declare uid uuid:=fabrik_private.request_auth_uid(); how text:='sign_in'; who uuid; sc uuid; old_sc uuid;
begin
 if uid is null and tg_op<>'DELETE' then
  uid:=coalesce(new.owner,case when new.owner_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then new.owner_id::uuid end);
  how:='storage_owner';
 end if;
 if uid is null then how:='none'; end if;
 select actor_id into who from fabrik.actor where auth_user_id=uid;
 if tg_op in ('INSERT','UPDATE') then select scope_id into sc from fabrik.scope where code=new.bucket_id; end if;
 if tg_op in ('UPDATE','DELETE') then select scope_id into old_sc from fabrik.scope where code=old.bucket_id; end if;
 if tg_op='INSERT' and sc is not null then
  insert into fabrik.file_event(event,scope_id,object_id,name,actor_id,auth_user_id,attributed_by) values('uploaded',sc,new.id,new.name,who,uid,how);
 elsif tg_op='DELETE' and old_sc is not null then
  insert into fabrik.file_event(event,scope_id,object_id,name,actor_id,auth_user_id,attributed_by) values('deleted',old_sc,old.id,old.name,who,uid,how);
 elsif tg_op='UPDATE' and coalesce(sc,old_sc) is not null then
  if new.bucket_id is distinct from old.bucket_id or new.name is distinct from old.name then
   insert into fabrik.file_event(event,scope_id,object_id,name,previous_name,actor_id,auth_user_id,attributed_by)
   values('moved',coalesce(sc,old_sc),new.id,new.name,old.name,who,uid,how);
  end if;
  if sc is not null and old.metadata is not null and new.metadata->>'eTag' is distinct from old.metadata->>'eTag' then
   insert into fabrik.file_event(event,scope_id,object_id,name,actor_id,auth_user_id,attributed_by) values('replaced',sc,new.id,new.name,who,uid,how);
  end if;
 end if;
 return null;
end $$;
revoke all on function fabrik_private.log_file_event() from public, anon, authenticated;
reset role;

drop trigger if exists file_event_immutable on fabrik.file_event;
create trigger file_event_immutable before update or delete on fabrik.file_event
 for each row execute function fabrik_private.guard_file_event();
drop trigger if exists file_event_no_truncate on fabrik.file_event;
create trigger file_event_no_truncate before truncate on fabrik.file_event
 for each statement execute function fabrik_private.guard_file_event();
drop trigger if exists fabrik_file_event on storage.objects;
create trigger fabrik_file_event after insert or update or delete on storage.objects
 for each row execute function fabrik_private.log_file_event();

-- The files already in a scope's bucket, logged as uploaded by their Storage owner.
insert into fabrik.file_event(at,event,scope_id,object_id,name,actor_id,auth_user_id,attributed_by)
select o.created_at,'uploaded',s.scope_id,o.id,o.name,a.actor_id,u.uid,case when u.uid is null then 'none' else 'storage_owner' end
from storage.objects o join fabrik.scope s on s.code=o.bucket_id
cross join lateral (select coalesce(o.owner,case when o.owner_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then o.owner_id::uuid end) uid) u
left join fabrik.actor a on a.auth_user_id=u.uid
where o.archived_at is null and not exists(select 1 from fabrik.file_event f where f.object_id=o.id);

-- Who may read which events: an administrator every one, others their own actor's changes and
-- the file events in scopes where they hold read.
drop policy if exists actor_change_reader_read on fabrik.actor_change;
create policy actor_change_reader_read on fabrik.actor_change for select to fabrik_reader
 using ((select (fabrik_private.current_actor()).authority_class)='administrator'
 or actor_id=(select (fabrik_private.current_actor()).actor_id));
drop policy if exists file_event_reader_read on fabrik.file_event;
create policy file_event_reader_read on fabrik.file_event for select to fabrik_reader
 using (fabrik_private.scope_read_for((select (fabrik_private.current_actor()).actor_id),scope_id,null,null));

grant create on schema fabrik_private to fabrik_identity;
grant create on schema fabrik to fabrik_reader;

set role fabrik_identity;
-- A scope's name, by id: the audit log names the scope of a grant its reader may not open.
create or replace function fabrik_private.scope_name(p_scope uuid) returns text
language sql stable security definer set search_path=pg_catalog as $$
 select display_name from fabrik.scope where scope_id=p_scope
$$;
revoke all on function fabrik_private.scope_name(uuid) from public, anon, authenticated;
grant execute on function fabrik_private.scope_name(uuid) to fabrik_owner, fabrik_writer, fabrik_reader;
reset role;

set role fabrik_reader;
-- What happened from p_from until p_to, newest first, as far as the caller may read. Each item
-- names its time, event, scope, actor and subject, with the ids that lead to the full entry.
create or replace function fabrik.fabrik_get_audit(p_from timestamptz, p_to timestamptz, p_cursor text default null, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; c_at bigint; c_key text; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if p_from is null or p_to is null or p_from>=p_to then raise exception 'A period needs a start before its end' using errcode='22023'; end if;
 if p_cursor is not null then
  if p_cursor !~ '^[0-9]+/[a-z]:[0-9a-f-]+$' then raise exception 'Invalid audit cursor' using errcode='22023'; end if;
  c_at:=split_part(p_cursor,'/',1)::bigint; c_key:=split_part(p_cursor,'/',2);
 end if;
 with events as (
  select v.recorded_at at,'v:'||v.version_id::text k,'record_saved' event,r.scope_id,v.executor_actor_id actor_id,v.title subject,v.change_reason reason,
   jsonb_build_object('record_id',v.record_id,'kind',r.kind,'version_id',v.version_id,'version_number',v.version_number,
    'authorisation_id',v.authorisation_id,'accountable_human_id',v.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(v.accountable_human_id)) details
  from fabrik_private.audit_versions(p_from,p_to) v cross join lateral (select v.kind,v.scope_id) r
  union all
  select d.deleted_at,'d:'||d.deletion_id::text,'record_deleted',d.scope_id,d.executor_actor_id,d.kind,d.reason,
   jsonb_build_object('record_id',d.record_id,'kind',d.kind,'deletion_id',d.deletion_id,'authorisation_id',d.authorisation_id,
    'accountable_human_id',d.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(d.accountable_human_id),
    'approved_by_actor_id',z.issued_by_actor_id,'approved_by_name',fabrik_private.actor_name(z.issued_by_actor_id),'content_sha256',d.content_sha256)
  from fabrik.record_deletion d left join fabrik.authorisation z on z.authorisation_id=d.authorisation_id
  where d.deleted_at>=p_from and d.deleted_at<p_to
  union all
  select m.moved_at,'m:'||m.move_id::text,'record_moved',m.to_scope_id,m.executor_actor_id,
   coalesce(case when fabrik_private.can_read_record(m.record_id) then
    (select v.title from fabrik.record_version v where v.record_id=m.record_id order by v.change_no desc limit 1) end,m.kind),m.reason,
   jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id,'request_id',m.request_id,
    'from_scope_id',m.from_scope_id,'from_scope_name',fabrik_private.scope_name(m.from_scope_id),
    'to_scope_id',m.to_scope_id,'to_scope_name',fabrik_private.scope_name(m.to_scope_id))
   ||case when a.authority_class='administrator' then jsonb_build_object('losing_access',m.losing_access,'gaining_access',m.gaining_access) else '{}'::jsonb end
  from fabrik.record_move m where m.moved_at>=p_from and m.moved_at<p_to
  union all
  select c.at,'c:'||lpad(c.event_id::text,19,'0'),'scope_renamed',c.scope_id,c.changed_by_actor_id,c.new_value,c.reason,
   jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value)
  from fabrik.scope_change c where c.at>=p_from and c.at<p_to
  union all
  select s.created_at,'n:'||s.scope_id::text,'scope_created',s.scope_id,s.created_by,s.display_name,coalesce(s.created_reason,'Made at setup'),
   jsonb_build_object('code',s.code,'description',s.description)
  from fabrik.scope s where s.created_at>=p_from and s.created_at<p_to
  union all
  select x.at,'x:'||lpad(x.event_id::text,19,'0'),'scope_deleted',null::uuid,x.deleted_by_actor_id,x.display_name,x.reason,
   jsonb_build_object('deleted_scope_id',x.scope_id,'code',x.code,'description',x.description,'grants_removed',x.grants_removed)
  from fabrik.scope_deletion x where a.authority_class='administrator' and x.at>=p_from and x.at<p_to
  union all
  select z.issued_at,'g:'||z.authorisation_id::text,case when z.mode='explicit_approval' then 'approval_given' else 'grant_issued' end,z.scope_id,z.issued_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,
    'record_kinds',z.record_kinds,'record_id',z.record_id,'own_records',z.own_records,'expires_at',z.expires_at)
  from fabrik.authorisation z where z.issued_at>=p_from and z.issued_at<p_to
  union all
  select z.revoked_at,'r:'||z.authorisation_id::text,'grant_revoked',z.scope_id,z.revoked_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.revocation_reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds)
  from fabrik.authorisation z where z.revoked_at>=p_from and z.revoked_at<p_to
  union all
  select c.changed_at,'a:'||c.change_id::text,case when c.old_value is null then 'actor_created' else 'actor_changed' end,null::uuid,c.changed_by_actor_id,
   fabrik_private.actor_name(c.actor_id),null::text,
   jsonb_build_object('changed_actor_id',c.actor_id)||case when c.old_value is null then '{}'::jsonb
    else jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value) end
  from fabrik.actor_change c where c.changed_at>=p_from and c.changed_at<p_to and (c.old_value is not null or c.field='actor_id')
  union all
  select f.at,'f:'||lpad(f.event_id::text,19,'0'),'file_'||f.event,f.scope_id,f.actor_id,f.name,null::text,
   jsonb_build_object('object_id',f.object_id,'previous_name',f.previous_name,'attributed_by',f.attributed_by,'login',f.login)
  from fabrik.file_event f where f.at>=p_from and f.at<p_to
  union all
  select s.at,'s:'||lpad(s.event_id::text,19,'0'),s.event,null::uuid,s.actor_id,fabrik_private.actor_name(s.actor_id),null::text,
   jsonb_build_object('session_id',s.session_id,'auth_user_id',s.auth_user_id,'user_agent',s.user_agent,'ip',s.ip)
  from fabrik.sign_in_event s where s.at>=p_from and s.at<p_to),
 keyed as (select e.*,(extract(epoch from e.at)*1000000)::bigint micros from events e),
 page as (select * from keyed where p_cursor is null or (micros,k)<(c_at,c_key) order by micros desc,k desc limit p_limit)
 select jsonb_build_object(
  'items',coalesce(jsonb_agg(jsonb_build_object('at',p.at,'event',p.event,'scope_id',p.scope_id,'scope_name',fabrik_private.scope_name(p.scope_id),
    'actor_id',p.actor_id,'actor_name',fabrik_private.actor_name(p.actor_id),'subject',p.subject,'reason',p.reason)||p.details order by p.micros desc,p.k desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(p.micros::text||'/'||p.k order by p.micros,p.k))[1] end) into result
 from page p;
 return result;
end $$;
reset role;

revoke create on schema fabrik_private from fabrik_identity;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_get_audit(timestamptz,timestamptz,text,integer) from public, anon;
grant execute on function fabrik.fabrik_get_audit(timestamptz,timestamptz,text,integer) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8b. A plan's owner and a task's assignee.
-- ===================================================================
grant create on schema fabrik_private to fabrik_identity;
grant create on schema fabrik to fabrik_reader;

set role fabrik_identity;
-- The person who answers for an actor: the actor itself for a person, and its accountable
-- person for an agent or an application. A plan's owner is the person who answers for its creator.
create or replace function fabrik_private.actor_person(p_actor uuid) returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select accountable_human_id from fabrik.actor where actor_id=p_actor
$$;
-- The enabled people who can read activities in a scope, whose names hold every word given,
-- in any case. Used to find a task's assignee.
create or replace function fabrik_private.scope_people(p_scope uuid, p_name text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(jsonb_build_object('actor_id',a.actor_id,'display_name',a.display_name) order by a.display_name,a.actor_id),'[]'::jsonb)
 from fabrik.actor a where a.actor_kind='human' and a.enabled
  and fabrik_private.scope_read_for(a.actor_id,p_scope,'activity',null)
  and not exists(select 1 from regexp_split_to_table(btrim(coalesce(p_name,'')),'\s+') w where w<>'' and strpos(lower(a.display_name),lower(w))=0)
$$;
revoke all on function fabrik_private.actor_person(uuid), fabrik_private.scope_people(uuid,text) from public, anon, authenticated;
grant execute on function fabrik_private.actor_person(uuid), fabrik_private.scope_people(uuid,text) to fabrik_owner, fabrik_writer, fabrik_reader;
reset role;

set role fabrik_reader;
-- The people a task in a scope can be assigned to, for an actor who can read the scope. An actor
-- who cannot read it gets none.
create or replace function fabrik.fabrik_find_people(p_scope_id uuid, p_name text default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 if p_scope_id is null or not fabrik_private.can_read_scope(p_scope_id) then return jsonb_build_object('items','[]'::jsonb); end if;
 return jsonb_build_object('items',fabrik_private.scope_people(p_scope_id,p_name));
end $$;

-- The tasks assigned to the caller that they may read, at their latest version at the cutoff,
-- soonest finish first. Completed and cancelled tasks only when p_include_closed is true.
reset role;
set role fabrik_identity;
create or replace function fabrik_private.read_assigned(p_include_closed boolean, p_cutoff bigint,
 p_cursor integer, p_limit integer) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare rr uuid[]; m bigint; c bigint; me uuid; obs timestamptz:=clock_timestamp(); result jsonb;
begin
 perform fabrik_private.read_actor();
 rr:=array(select fabrik_private.readable_records());
 select coalesce(max(v.change_no),0) into m from fabrik.record_version v where v.record_id in (select unnest(rr));
 if p_cutoff is not null and (p_cutoff<0 or p_cutoff>m) then raise exception 'Cutoff outside accessible history' using errcode='22023'; end if;
 c:=coalesce(p_cutoff,m);
 me:=(fabrik_private.read_actor()).actor_id;
 if p_limit is null or p_limit not between 1 and 100 or (p_cursor is not null and p_cursor<0) then raise exception 'Invalid assigned tasks page' using errcode='22023'; end if;
 with latest as (select distinct on(v.record_id) v.*,r.scope_id from fabrik.record_version v join fabrik.record r using(record_id)
  where r.kind='activity' and r.deleted_at is null and r.record_id in (select unnest(rr)) and v.change_no<=c order by v.record_id,v.change_no desc),
 mine as (select l.*,fabrik_private.activity_state(l.payload->>'state') state,
  coalesce(l.payload->>'forecast_finish_at',l.payload->>'baseline_finish_at')::timestamptz finish_at
  from latest l where l.payload->>'assignee_actor_id'=me::text
  and (coalesce(p_include_closed,false) or fabrik_private.activity_state(l.payload->>'state') not in ('completed','cancelled'))),
 page as (select * from mine order by finish_at nulls last,record_id offset coalesce(p_cursor,0) limit p_limit)
 select jsonb_build_object('cutoff',c,'observed_at',obs,
  'items',coalesce(jsonb_agg(jsonb_build_object('record_id',q.record_id,'scope_id',q.scope_id,'scope_name',fabrik_private.scope_name(q.scope_id),
   'title',q.title,'version_id',q.version_id,'version_number',q.version_number,'index',q.payload->>'index','state',q.state,
   'description',q.payload->>'description','completion_requirements',q.payload->>'completion_requirements',
   'baseline_finish_at',q.payload->>'baseline_finish_at','forecast_finish_at',q.payload->>'forecast_finish_at',
   'overdue_seconds',case when q.state not in ('completed','cancelled') and q.finish_at is not null then greatest(0,extract(epoch from(obs-q.finish_at))) end,
   'blockers',q.payload->'blockers',
   'parent',(select jsonb_build_object('record_id',pv.record_id,'title',pl.title) from fabrik.version_link vl
     join fabrik.record_version pv on pv.version_id=vl.target_version_id join latest pl on pl.record_id=pv.record_id
     where vl.source_version_id=q.version_id and vl.relation='parent'),
   'unfinished_dependencies',(select count(*) from fabrik.version_link vl join fabrik.record_version dv on dv.version_id=vl.target_version_id
     join latest d on d.record_id=dv.record_id where vl.source_version_id=q.version_id and vl.relation='depends_on'
     and fabrik_private.activity_state(d.payload->>'state')<>'completed'))
   order by q.finish_at nulls last,q.record_id),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then coalesce(p_cursor,0)+p_limit end) into result from page q;
 return result;
end $$;
revoke all on function fabrik_private.read_assigned(boolean,bigint,integer,integer) from public, anon, authenticated;
grant execute on function fabrik_private.read_assigned(boolean,bigint,integer,integer) to fabrik_owner, fabrik_reader;
reset role;
set role fabrik_reader;
create or replace function fabrik.fabrik_get_assigned(p_include_closed boolean default false, p_cutoff bigint default null,
 p_cursor integer default null, p_limit integer default 100) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik_private.read_assigned(p_include_closed,p_cutoff,p_cursor,p_limit)
$$;
reset role;

revoke create on schema fabrik_private from fabrik_identity;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_find_people(uuid,text), fabrik.fabrik_get_assigned(boolean,bigint,integer,integer) from public, anon;
grant execute on function fabrik.fabrik_find_people(uuid,text), fabrik.fabrik_get_assigned(boolean,bigint,integer,integer) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8c. Sign-ins.
-- ===================================================================
-- Each sign-in and sign-out, as Supabase Auth opens and ends a session. Append-only, written only
-- by the trigger on auth.sessions and by the listing of the sessions open when this section runs.
set role fabrik_owner;
create table if not exists fabrik.sign_in_event (
 event_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 event text not null check (event in ('signed_in','signed_out','session_expired')),
 session_id uuid not null,
 auth_user_id uuid not null,
 actor_id uuid references fabrik.actor(actor_id),
 user_agent text,
 ip text
);
create index if not exists sign_in_event_time_idx on fabrik.sign_in_event(at desc);
create index if not exists sign_in_event_actor_idx on fabrik.sign_in_event(actor_id);
alter table fabrik.sign_in_event enable row level security;
revoke all on fabrik.sign_in_event from public;
grant select on fabrik.sign_in_event to fabrik_reader;

create or replace function fabrik_private.guard_sign_in_event()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 raise exception 'The sign-in log is append-only' using errcode='23514';
end $$;
revoke all on function fabrik_private.guard_sign_in_event() from public, anon, authenticated;

-- Runs for each session Supabase Auth opens or ends. A sign-in never fails on the log: an error
-- here is raised as a warning, and the session goes ahead unlogged.
create or replace function fabrik_private.log_sign_in_event()
returns trigger language plpgsql security definer set search_path=pg_catalog as $$
begin
 begin
  if tg_op='INSERT' then
   insert into fabrik.sign_in_event(at,event,session_id,auth_user_id,actor_id,user_agent,ip)
   values(coalesce(new.created_at,clock_timestamp()),'signed_in',new.id,new.user_id,
    (select actor_id from fabrik.actor where auth_user_id=new.user_id),new.user_agent,host(new.ip));
  else
   -- A session Supabase Auth removes after its expiry ended by itself, with no one signing out.
   insert into fabrik.sign_in_event(event,session_id,auth_user_id,actor_id,user_agent,ip)
   values(case when old.not_after is not null and old.not_after<=clock_timestamp() then 'session_expired' else 'signed_out' end,
    old.id,old.user_id,(select actor_id from fabrik.actor where auth_user_id=old.user_id),old.user_agent,host(old.ip));
  end if;
 exception when others then
  raise warning 'fabrik could not log a sign-in: %',sqlerrm;
 end;
 return null;
end $$;
revoke all on function fabrik_private.log_sign_in_event() from public, anon, authenticated;
reset role;

drop trigger if exists sign_in_event_immutable on fabrik.sign_in_event;
create trigger sign_in_event_immutable before update or delete on fabrik.sign_in_event
 for each row execute function fabrik_private.guard_sign_in_event();
drop trigger if exists sign_in_event_no_truncate on fabrik.sign_in_event;
create trigger sign_in_event_no_truncate before truncate on fabrik.sign_in_event
 for each statement execute function fabrik_private.guard_sign_in_event();
-- postgres may create a trigger on auth.sessions, but only its owner may drop one.
do $$
begin
 if not exists(select 1 from pg_trigger where tgname='fabrik_sign_in_event' and tgrelid='auth.sessions'::regclass) then
  create trigger fabrik_sign_in_event after insert or delete on auth.sessions
   for each row execute function fabrik_private.log_sign_in_event();
 end if;
end $$;

-- Only an administrator reads the sign-in log.
drop policy if exists sign_in_event_reader_read on fabrik.sign_in_event;
create policy sign_in_event_reader_read on fabrik.sign_in_event for select to fabrik_reader
 using ((select (fabrik_private.current_actor()).authority_class)='administrator');

-- The sessions already open, logged as signed in when they opened.
insert into fabrik.sign_in_event(at,event,session_id,auth_user_id,actor_id,user_agent,ip)
select coalesce(s.created_at,clock_timestamp()),'signed_in',s.id,s.user_id,a.actor_id,s.user_agent,host(s.ip)
from auth.sessions s left join fabrik.actor a on a.auth_user_id=s.user_id
where not exists(select 1 from fabrik.sign_in_event e where e.session_id=s.id and e.event='signed_in');

-- Each actor with a login, with their sign-in, last activity and open sessions, latest activity
-- first. Owned by postgres, the one role that reads auth's tables; fabrik_get_sign_ins checks the caller.
create or replace function fabrik_private.sign_ins() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(i order by (i->>'last_active_at')::timestamptz desc nulls last, i->>'actor_name'),'[]'::jsonb)
 from (
  select jsonb_build_object('actor_id',x.actor_id,'actor_name',x.display_name,'actor_kind',x.actor_kind,
   'authority_class',x.authority_class,'enabled',x.enabled,'email',u.email,'login_created_at',u.created_at,
   'last_sign_in_at',u.last_sign_in_at,
   'last_active_at',greatest((select max(greatest(s.refreshed_at at time zone 'UTC',s.updated_at)) from auth.sessions s where s.user_id=u.id),u.last_sign_in_at),
   'open_sessions',(select count(*) from auth.sessions s where s.user_id=u.id and (s.not_after is null or s.not_after>now())),
   'latest_session',(select jsonb_build_object('signed_in_at',s.created_at,'user_agent',s.user_agent,'ip',host(s.ip))
     from auth.sessions s where s.user_id=u.id
     order by greatest(s.refreshed_at at time zone 'UTC',s.updated_at,s.created_at) desc nulls last limit 1)) i
  from fabrik.actor x join auth.users u on u.id=x.auth_user_id) z
$$;
revoke all on function fabrik_private.sign_ins() from public, anon, authenticated;
grant execute on function fabrik_private.sign_ins() to fabrik_reader;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- Who has signed in to fabrik and when, for an administrator.
create or replace function fabrik.fabrik_get_sign_ins() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 if a.authority_class is distinct from 'administrator' then raise exception 'Administrator required' using errcode='42501'; end if;
 return jsonb_build_object('items',fabrik_private.sign_ins());
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_get_sign_ins() from public, anon;
grant execute on function fabrik.fabrik_get_sign_ins() to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8d. Task functions.
-- ===================================================================
-- A person names a scope by its id, code or name, and a record by its id or exact title. Each task
-- function fills in the rest of a save request and saves it with fabrik_save_version, or with
-- p_preview returns the request and grant it would save with. Each runs as the signed-in actor and
-- calls only fabrik's own functions, so it reaches nothing a direct call to them does not. Its helpers
-- live in a schema of their own, which authenticated may use and the Data API never exposes.
create schema if not exists fabrik_task authorization fabrik_owner;
revoke all on schema fabrik_task from public;
grant usage on schema fabrik_task to authenticated, fabrik_reader;
set role fabrik_owner;
grant create on schema fabrik_task to fabrik_reader;
reset role;
grant create on schema fabrik to fabrik_reader;

set role fabrik_reader;
-- The caller's live standing grant in the scope that covers the kind, the record and every action: one not limited to
-- the caller's own records first, then the soonest expiry. One read through authorisation_standing_idx, however many
-- grants and approvals the caller has ever held.
create or replace function fabrik_task.standing_grant(p_scope uuid, p_kind text, p_record uuid, p_actions text[]) returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select z.authorisation_id from fabrik.authorisation z
 where z.executor_actor_id=(fabrik_private.read_actor()).actor_id and z.scope_id=p_scope
  and z.mode='standing_permission' and z.revoked_at is null
  and (z.expires_at is null or z.expires_at>clock_timestamp())
  and p_kind=any(z.record_kinds)
  and (z.record_id is null or z.record_id=p_record)
  and z.allowed_actions@>coalesce(p_actions,'{}'::text[])
 order by z.own_records,z.expires_at nulls last,z.authorisation_id limit 1
$$;

-- A version's links, each with its target's record and kind, and the title, index and id of the
-- target's latest version, as the caller may read them.
create or replace function fabrik_task.version_links(p_version_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(jsonb_build_object('link_id',l.link_id,'relation',l.relation,'target_version_id',l.target_version_id,
   'target_record_id',tv.record_id,'target_kind',r.kind,'target_title',lv.title,'target_index',lv.payload->>'index',
   'target_latest_version_id',lv.version_id,
   'target_deleted',r.deleted_at is not null,'locator',l.locator,'note',l.note) order by l.link_id),'[]'::jsonb)
 from fabrik.version_link l left join fabrik.record_version tv on tv.version_id=l.target_version_id
  left join fabrik.record r on r.record_id=tv.record_id
  left join lateral (select cv.version_id,cv.title,cv.payload from fabrik.record_version cv where cv.record_id=tv.record_id order by cv.change_no desc limit 1) lv on true
 where l.source_version_id=p_version_id
$$;
reset role;

-- A save request's shape checks, which a preview runs before it returns.
set role fabrik_owner;
grant create on schema fabrik_task to fabrik_writer;
reset role;
set role fabrik_writer;
create or replace function fabrik_task.check_shape(p_request jsonb) returns void
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik_private.validate_shape(p_request)
$$;
reset role;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_writer;
reset role;

set role fabrik_owner;
-- The items of each page, in the pages' order, joined once: each page is copied once, however many there are.
create or replace function fabrik_task.joined(p_pages jsonb[]) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(x order by p.n,e.m),'[]'::jsonb)
 from unnest(p_pages) with ordinality p(items,n) cross join lateral jsonb_array_elements(p.items) with ordinality e(x,m)
$$;
-- Every scope, from fabrik_get_scopes.
create or replace function fabrik_task.scopes() returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare page jsonb; cur uuid; pages jsonb[]:='{}';
begin
 loop
  page:=fabrik.fabrik_get_scopes(cur,100);
  pages:=array_append(pages,page->'items');
  cur:=(page->>'next_cursor')::uuid;
  exit when cur is null;
 end loop;
 return fabrik_task.joined(pages);
end $$;

-- The scope named by its id, then its code, then its name, in any case.
create or replace function fabrik_task.scope(p_scope text) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare all_scopes jsonb:=fabrik_task.scopes(); s text:=lower(btrim(coalesce(p_scope,''))); hits jsonb; k text;
begin
 foreach k in array array['scope_id','code','display_name'] loop
  select coalesce(jsonb_agg(x),'[]'::jsonb) into hits from jsonb_array_elements(all_scopes) x where lower(x->>k)=s;
  if jsonb_array_length(hits)=1 then return hits->0; end if;
  if jsonb_array_length(hits)>1 then
   raise exception 'More than one scope has the name "%": %',p_scope,(select string_agg(format('%s (code %s, id %s)',x->>'display_name',x->>'code',x->>'scope_id'),'; ') from jsonb_array_elements(hits) x)
    using errcode='22023';
  end if;
 end loop;
 raise exception 'Scope unavailable: no scope has the id, code or name "%"',p_scope using errcode='42501';
end $$;

create or replace function fabrik_task.scope_name(p_scope_id uuid) returns text
language sql stable set search_path=pg_catalog as $$
 select x->>'display_name' from jsonb_array_elements(fabrik_task.scopes()) x where x->>'scope_id'=p_scope_id::text
$$;

-- The record named by its id, or by its exact title in any case among the records the caller may read.
create or replace function fabrik_task.record_id(p_record text) returns uuid
language plpgsql stable set search_path=pg_catalog as $$
declare t text:=btrim(coalesce(p_record,'')); page jsonb; cut bigint; cur bigint; hits jsonb:='[]'::jsonb;
begin
 if t='' then raise exception 'Name a record by its id or its title' using errcode='22023'; end if;
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return t::uuid; end if;
 loop
  page:=fabrik.fabrik_find_records(null,null,t,cut,cur,100);
  cut:=(page->>'cutoff')::bigint;
  hits:=hits||coalesce((select jsonb_agg(x) from jsonb_array_elements(page->'items') x where lower(btrim(x->>'title'))=lower(t)),'[]'::jsonb);
  cur:=(page->>'next_cursor')::bigint;
  exit when cur is null;
 end loop;
 if jsonb_array_length(hits)=1 then return (hits->0->>'record_id')::uuid; end if;
 if jsonb_array_length(hits)=0 then raise exception 'Record unavailable: no record you can read has the title "%"',t using errcode='42501'; end if;
 raise exception 'More than one record has the title "%": %',t,
  (select string_agg(format('%s (%s, saved %s, id %s)',x->>'title',fabrik_task.scope_name((x->>'scope_id')::uuid),x->>'saved_at',x->>'record_id'),'; ')
   from jsonb_array_elements(hits) x) using errcode='22023';
end $$;

-- A record's latest version and links, from fabrik_get_record.
create or replace function fabrik_task.latest(p_record_id uuid) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare r jsonb:=fabrik.fabrik_get_record(p_record_id);
begin
 if r is null then raise exception 'Record unavailable' using errcode='42501'; end if;
 if r ? 'deleted' then raise exception 'The record was deleted' using errcode='23514'; end if;
 return r;
end $$;

-- A record's kind, from the fields its payload holds.
create or replace function fabrik_task.kind(p_payload jsonb) returns text
language sql immutable set search_path=pg_catalog as $$
 select case when p_payload ? 'activity_kind' then 'activity' when p_payload ? 'question' then 'decision'
  when p_payload ? 'standing' then 'evidence' when p_payload ? 'model_kind' then 'model' end
$$;

-- A new record's fields, each at its empty value.
create or replace function fabrik_task.empty_payload(p_kind text) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 select case p_kind
  when 'activity' then jsonb_build_object('activity_kind','task','state','pending','description','','owner_actor_id',null,'completion_requirements','',
   'completion_note','','baseline_start_at',null,'baseline_finish_at',null,'forecast_start_at',null,'forecast_finish_at',null,
   'blockers','[]'::jsonb,'external_references','[]'::jsonb)
  when 'decision' then jsonb_build_object('question','','alternatives','[]'::jsonb,'decision','','rationale','','decided_on',null)
  when 'evidence' then jsonb_build_object('summary','','source_reference',null,'source_date',null,'standing','','limitations','')
  when 'model' then jsonb_build_object('model_kind','','source_version','','source_status','','description','',
   'graph',jsonb_build_object('format_version',1,'nodes','[]'::jsonb,'edges','[]'::jsonb))
 end
$$;

-- A record's links as a save request carries them.
create or replace function fabrik_task.request_links(p_record jsonb) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('target_version_id',l->'target_version_id','relation',l->'relation',
  'locator',l->'locator','note',l->'note')) order by (l->>'link_id')::uuid),'[]'::jsonb)
 from jsonb_array_elements(coalesce(p_record->'links','[]'::jsonb)) l
$$;

-- The actions a change needs, as fabrik_save_version reckons them.
create or replace function fabrik_task.actions(p_kind text, p_old jsonb, p_new jsonb) returns text[]
language plpgsql immutable set search_path=pg_catalog as $$
declare a text[]; o text; n text;
begin
 if p_old is null then
  a:=array['create'];
  if p_kind='decision' and coalesce(p_new->>'decision','')<>'' then a:=a||'decide'::text; end if;
  return a;
 end if;
 a:=array['edit'];
 if p_kind='activity' then
  o:=case p_old->>'state' when 'planned' then 'pending' when 'active' then 'in_progress' when 'on_hold' then 'paused' else p_old->>'state' end;
  n:=p_new->>'state';
  if o<>n then
   a:=a||case when n='in_progress' and o='completed' then 'reopen' when n='in_progress' then 'start' when n='paused' then 'hold'
    when n='completed' then 'complete' else 'cancel' end;
  end if;
 elsif p_kind='decision' and p_new->'decision' is distinct from p_old->'decision' then
  a:=a||'decide'::text;
 end if;
 return a;
end $$;

-- The grant to save a request with: none for a person who is an administrator, or for an actor whose
-- every save needs an approval; otherwise the caller's live standing grant in the request's scope that
-- covers its kind, its record and every action, soonest expiry first.
create or replace function fabrik_task.grant_for(p_request jsonb, p_actions text[]) returns uuid
language plpgsql stable set search_path=pg_catalog as $$
declare me jsonb:=fabrik.fabrik_get_actor(); page jsonb; cur uuid; acc jsonb:='[]'::jsonb; g uuid;
begin
 if (me->>'actor_kind'='human' and me->>'authority_class'='administrator') or (me->>'requires_human_approval')::boolean then return null; end if;
 loop
  page:=fabrik.fabrik_get_authorisations((me->>'actor_id')::uuid,cur,100);
  acc:=acc||(page->'items');
  cur:=(page->>'next_cursor')::uuid;
  exit when cur is null;
 end loop;
 select (z->>'authorisation_id')::uuid into g from jsonb_array_elements(acc) z
 where z->>'mode'='standing_permission' and z->>'revoked_at' is null
  and (z->>'expires_at' is null or (z->>'expires_at')::timestamptz>clock_timestamp())
  and z->>'scope_id'=p_request->>'scope_id'
  and (z->'record_kinds') ? (p_request->>'kind')
  and (z->>'record_id' is null or z->>'record_id'=p_request->>'record_id')
  and (select coalesce(bool_and((z->'allowed_actions') ? x),true) from unnest(p_actions) x)
 order by (z->>'own_records')::boolean,(z->>'expires_at')::timestamptz nulls last,z->>'authorisation_id' limit 1;
 if g is null then
  raise exception 'No grant of yours covers % on % records in %. An administrator can grant it, or approve this exact change',
   array_to_string(p_actions,', '),p_request->>'kind',fabrik_task.scope_name((p_request->>'scope_id')::uuid) using errcode='42501';
 end if;
 return g;
end $$;

-- Saves a request with its grant, or returns both for p_preview.
create or replace function fabrik_task.save(p_request jsonb, p_actions text[], p_preview boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare g uuid:=fabrik_task.grant_for(p_request,p_actions);
begin
 if coalesce(p_preview,false) then
  perform fabrik_task.check_shape(p_request);
  return jsonb_build_object('preview',true,'request',p_request,'authorisation_id',g,'actions',to_jsonb(p_actions));
 end if;
 if (fabrik.fabrik_get_actor()->>'requires_human_approval')::boolean then
  raise exception 'Every save by this actor needs a person''s approval. Save the preview''s request with an approval, as the fabrik:records skill''s section 5 describes'
   using errcode='42501';
 end if;
 return fabrik.fabrik_save_version(p_request,g);
end $$;

-- A new version of a record: its latest payload with p_fields merged in, its title or p_title, and its
-- links or p_links.
create or replace function fabrik_task.change(p_record_id uuid, p_reason text, p_fields jsonb, p_title text, p_links jsonb, p_preview boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare r jsonb:=fabrik_task.latest(p_record_id); v jsonb:=r->'version'; k text:=fabrik_task.kind(v->'payload'); payload jsonb; req jsonb;
begin
 if jsonb_typeof(coalesce(p_fields,'{}'::jsonb))<>'object' then raise exception 'The fields are a JSON object' using errcode='22023'; end if;
 payload:=(v->'payload')||coalesce(p_fields,'{}'::jsonb);
 req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',v->'record_id','scope_id',v->'scope_id','kind',k,
  'expected_previous_version_id',v->'version_id','title',coalesce(p_title,v->>'title'),'reason',p_reason,'payload',payload,
  'links',coalesce(p_links,fabrik_task.request_links(r)));
 return fabrik_task.save(req,fabrik_task.actions(k,v->'payload',payload),p_preview);
end $$;

-- A new record in a scope, with an optional parent plan. A new activity's owner is the person who
-- answers for the caller, unless p_fields names one.
create or replace function fabrik_task.add(p_scope_id uuid, p_kind text, p_title text, p_reason text, p_fields jsonb, p_parent_id uuid, p_preview boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare payload jsonb; links jsonb:='[]'::jsonb; req jsonb;
begin
 if p_kind is null or p_kind not in ('activity','decision','evidence','model') then
  raise exception 'Kind must be activity, decision, model or evidence' using errcode='22023';
 end if;
 if jsonb_typeof(coalesce(p_fields,'{}'::jsonb))<>'object' then raise exception 'The fields are a JSON object' using errcode='22023'; end if;
 payload:=fabrik_task.empty_payload(p_kind)||coalesce(p_fields,'{}'::jsonb);
 if p_kind='activity' and coalesce(payload->'owner_actor_id','null'::jsonb)='null'::jsonb then
  payload:=payload||jsonb_build_object('owner_actor_id',fabrik.fabrik_get_actor()->'accountable_human_id');
 end if;
 if p_kind='activity' and payload->>'activity_kind'='task' and not payload ? 'task_type' then payload:=payload||'{"task_type":"work"}'; end if;
 if p_parent_id is not null then
  links:=jsonb_build_array(jsonb_build_object('target_version_id',fabrik_task.latest(p_parent_id)->'version'->'version_id','relation','parent'));
 end if;
 req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',gen_random_uuid(),'scope_id',p_scope_id,'kind',p_kind,
  'expected_previous_version_id',null,'title',p_title,'reason',p_reason,'payload',payload,'links',links);
 return fabrik_task.save(req,fabrik_task.actions(p_kind,null,payload),p_preview);
end $$;

-- The activities in a scope, from fabrik_get_progress.
create or replace function fabrik_task.activities(p_scope_id uuid) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare page jsonb; cut bigint; obs timestamptz; cur uuid; pages jsonb[]:='{}';
begin
 loop
  page:=fabrik.fabrik_get_progress(cut,obs,cur,100,p_scope_id);
  cut:=(page->>'cutoff')::bigint; obs:=(page->>'observed_at')::timestamptz;
  pages:=array_append(pages,page->'items');
  cur:=(page->>'next_cursor')::uuid;
  exit when cur is null;
 end loop;
 return fabrik_task.joined(pages);
end $$;

-- A task's parent plan, and the indexes of the plan's activities.
create or replace function fabrik_task.task(p_record_id uuid) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare r jsonb:=fabrik_task.latest(p_record_id); v jsonb:=r->'version'; plan uuid; indexes jsonb;
begin
 if v->'payload'->>'activity_kind' is distinct from 'task' then raise exception 'Name a task' using errcode='22023'; end if;
 select (l->>'target_record_id')::uuid into plan from jsonb_array_elements(fabrik_task.version_links((v->>'version_id')::uuid)) l where l->>'relation'='parent';
 select coalesce(jsonb_agg(a->'payload'->'index'),'[]'::jsonb) into indexes from jsonb_array_elements(fabrik_task.activities((v->>'scope_id')::uuid)) a
  where a->'payload' ? 'index' and a->'parent'->>'record_id' is not distinct from plan::text;
 return jsonb_build_object('record',r,'plan_id',plan,'indexes',indexes);
end $$;

-- A record's links as a save request carries them, with a link of a relation to the target record's
-- latest version. It replaces the record's link of that relation to the same record, and a parent
-- replaces any other parent.
create or replace function fabrik_task.links_with(p_record jsonb, p_target_id uuid, p_relation text, p_note text, p_locator text) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare links jsonb;
begin
 select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('target_version_id',l->'target_version_id','relation',l->'relation','locator',l->'locator','note',l->'note'))
  order by (l->>'link_id')::uuid),'[]'::jsonb) into links
 from jsonb_array_elements(p_record->'links') l
 where not exists(select 1 from jsonb_array_elements(fabrik_task.version_links((p_record->'version'->>'version_id')::uuid)) m
  where m->>'link_id'=l->>'link_id' and m->>'relation'=p_relation and (m->>'target_record_id'=p_target_id::text or p_relation='parent'));
 return links||jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('target_version_id',fabrik_task.latest(p_target_id)->'version'->'version_id',
  'relation',p_relation,'locator',p_locator,'note',p_note)));
end $$;
reset role;

set role fabrik_reader;
-- A record's latest version, its scope's name, and each link with its target's title and index.
create or replace function fabrik.fabrik_show_record(p_record text) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare r jsonb:=fabrik_task.latest(fabrik_task.record_id(p_record)); v jsonb:=r->'version';
begin
 return jsonb_build_object('record_id',v->'record_id','scope_id',v->'scope_id','scope_name',fabrik_task.scope_name((v->>'scope_id')::uuid),
  'kind',fabrik_task.kind(v->'payload'),'title',v->'title','version_id',v->'version_id','version_number',v->'version_number',
  'saved_at',v->'recorded_at','reason',v->'change_reason','payload',v->'payload',
  'links',(select coalesce(jsonb_agg(l-'link_id' order by (l->>'link_id')::uuid),'[]'::jsonb) from jsonb_array_elements(fabrik_task.version_links((v->>'version_id')::uuid)) l));
end $$;

-- A new record. Fields not given take their empty value; a new task's type is work.
create or replace function fabrik.fabrik_add_record(p_scope text, p_kind text, p_title text, p_reason text, p_fields jsonb default '{}',
 p_parent text default null, p_preview boolean default false) returns jsonb
language sql set search_path=pg_catalog as $$
 select fabrik_task.add((fabrik_task.scope(p_scope)->>'scope_id')::uuid,p_kind,p_title,p_reason,p_fields,
  case when p_parent is not null then fabrik_task.record_id(p_parent) end,p_preview)
$$;

-- A new version with the given fields changed, and the title when one is given.
create or replace function fabrik.fabrik_change_record(p_record text, p_reason text, p_fields jsonb default '{}', p_title text default null,
 p_preview boolean default false) returns jsonb
language sql set search_path=pg_catalog as $$
 select fabrik_task.change(fabrik_task.record_id(p_record),p_reason,p_fields,p_title,null,p_preview)
$$;

-- An activity's new state, with its completion note when one is given.
create or replace function fabrik.fabrik_set_state(p_record text, p_state text, p_reason text, p_note text default null,
 p_preview boolean default false) returns jsonb
language sql set search_path=pg_catalog as $$
 select fabrik_task.change(fabrik_task.record_id(p_record),p_reason,
  jsonb_build_object('state',p_state)||case when p_note is not null then jsonb_build_object('completion_note',p_note) else '{}'::jsonb end,null,null,p_preview)
$$;

-- A link to the target's latest version. It replaces a link of the same relation to the same record,
-- and a parent replaces any other parent.
create or replace function fabrik.fabrik_link(p_record text, p_target text, p_relation text, p_reason text, p_note text default null,
 p_locator text default null, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record);
begin
 return fabrik_task.change(rid,p_reason,'{}'::jsonb,null,
  fabrik_task.links_with(fabrik_task.latest(rid),fabrik_task.record_id(p_target),p_relation,p_note,p_locator),p_preview);
end $$;

-- A new version without the record's link of a relation to the target record.
create or replace function fabrik.fabrik_unlink(p_record text, p_target text, p_relation text, p_reason text,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record); tid uuid:=fabrik_task.record_id(p_target); r jsonb:=fabrik_task.latest(rid);
 gone jsonb; links jsonb;
begin
 select coalesce(jsonb_agg(m->'link_id'),'[]'::jsonb) into gone from jsonb_array_elements(fabrik_task.version_links((r->'version'->>'version_id')::uuid)) m
 where m->>'relation'=p_relation and m->>'target_record_id'=tid::text;
 if jsonb_array_length(gone)=0 then raise exception 'The record has no % link to that record',p_relation using errcode='22023'; end if;
 select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('target_version_id',l->'target_version_id','relation',l->'relation','locator',l->'locator','note',l->'note'))
  order by (l->>'link_id')::uuid),'[]'::jsonb) into links
 from jsonb_array_elements(r->'links') l where not gone @> jsonb_build_array(l->'link_id');
 return fabrik_task.change(rid,p_reason,'{}'::jsonb,null,links,p_preview);
end $$;

-- A task's assignee, found by words of their name among the people who can read its scope; null removes it.
create or replace function fabrik.fabrik_assign(p_record text, p_person text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record); s uuid:=(fabrik_task.latest(rid)->'version'->>'scope_id')::uuid; people jsonb; who jsonb;
begin
 if p_person is null then return fabrik_task.change(rid,p_reason,'{"assignee_actor_id":null}',null,null,p_preview); end if;
 people:=fabrik.fabrik_find_people(s,p_person)->'items';
 if jsonb_array_length(people)>1 then
  select coalesce(jsonb_agg(x),'[]'::jsonb) into who from jsonb_array_elements(people) x where lower(x->>'display_name')=lower(btrim(p_person));
  if jsonb_array_length(who)=1 then people:=who; end if;
 end if;
 if jsonb_array_length(people)=0 then
  raise exception 'No person who can read % has a name with "%". An administrator can give them read in the scope',fabrik_task.scope_name(s),p_person using errcode='22023';
 end if;
 if jsonb_array_length(people)>1 then
  raise exception 'More than one person fits "%": %',p_person,(select string_agg(x->>'display_name',', ') from jsonb_array_elements(people) x) using errcode='22023';
 end if;
 return fabrik_task.change(rid,p_reason,jsonb_build_object('assignee_actor_id',people->0->'actor_id'),null,null,p_preview);
end $$;

-- A blocker: its own task under the same plan, at the task's index with -B and the next number, with
-- its requirements: what clears it. The task depends on it and lists it in its blockers. Both saves
-- are made together.
create or replace function fabrik.fabrik_add_blocker(p_task text, p_title text, p_requirements text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare t jsonb:=fabrik_task.task(fabrik_task.record_id(p_task)); tv jsonb:=t->'record'->'version'; idx text; n int; fields jsonb; b jsonb; tl jsonb;
begin
 if tv->'payload' ? 'index' then
  select coalesce(max(substr(x#>>'{}',length(tv->'payload'->>'index')+3)::int),0)+1 into n from jsonb_array_elements(t->'indexes') x
  where starts_with(x#>>'{}',(tv->'payload'->>'index')||'-B') and substr(x#>>'{}',length(tv->'payload'->>'index')+3) ~ '^[0-9]{1,6}$';
  idx:=(tv->'payload'->>'index')||'-B'||n;
 end if;
 if btrim(coalesce(p_requirements,''))='' then raise exception 'Give the blocker''s requirements: what clears it' using errcode='22023'; end if;
 fields:=jsonb_build_object('task_type','blocker','completion_requirements',p_requirements)||case when idx is not null then jsonb_build_object('index',idx) else '{}'::jsonb end
  ||case when tv->'payload' ? 'owner_actor_id' then jsonb_build_object('owner_actor_id',tv->'payload'->'owner_actor_id') else '{}'::jsonb end;
 if coalesce(p_preview,false) then
  return jsonb_build_object('preview',true,'saves',jsonb_build_array(
   jsonb_build_object('new_record',p_title,'kind','activity','fields',fields,'parent',t->'plan_id'),
   jsonb_build_object('record',tv->'title','depends_on',p_title,'blockers_add',p_title)));
 end if;
 b:=fabrik_task.add((tv->>'scope_id')::uuid,'activity',p_title,p_reason,fields,(t->>'plan_id')::uuid,false);
 tl:=fabrik_task.request_links(t->'record')||jsonb_build_array(jsonb_build_object('target_version_id',b->'version_id','relation','depends_on'));
 return jsonb_build_object('blocker',b,'task',fabrik_task.change((tv->>'record_id')::uuid,p_reason,
  jsonb_build_object('blockers',(tv->'payload'->'blockers')||jsonb_build_array(jsonb_build_object('blocker_id',b->'record_id','description',p_title))),null,tl,false));
end $$;

-- A deliverable: its own task under the same plan, at the task's index and the next letter, with its
-- requirements. The task depends on it. Both saves are made together.
create or replace function fabrik.fabrik_add_deliverable(p_task text, p_title text, p_requirements text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare t jsonb:=fabrik_task.task(fabrik_task.record_id(p_task)); tv jsonb:=t->'record'->'version'; idx text; last text; fields jsonb; d jsonb; tl jsonb;
begin
 if tv->'payload' ? 'index' then
  select max(right(x#>>'{}',1)) into last from jsonb_array_elements(t->'indexes') x
  where length(x#>>'{}')=length(tv->'payload'->>'index')+1 and starts_with(x#>>'{}',tv->'payload'->>'index') and right(x#>>'{}',1) between 'a' and 'z';
  if last='z' then raise exception 'The task has deliverables a to z' using errcode='22023'; end if;
  idx:=(tv->'payload'->>'index')||coalesce(chr(ascii(last)+1),'a');
 end if;
 fields:=jsonb_build_object('task_type','deliverable','completion_requirements',coalesce(p_requirements,''))
  ||case when idx is not null then jsonb_build_object('index',idx) else '{}'::jsonb end
  ||case when tv->'payload' ? 'owner_actor_id' then jsonb_build_object('owner_actor_id',tv->'payload'->'owner_actor_id') else '{}'::jsonb end;
 if coalesce(p_preview,false) then
  return jsonb_build_object('preview',true,'saves',jsonb_build_array(
   jsonb_build_object('new_record',p_title,'kind','activity','fields',fields,'parent',t->'plan_id'),
   jsonb_build_object('record',tv->'title','depends_on',p_title)));
 end if;
 d:=fabrik_task.add((tv->>'scope_id')::uuid,'activity',p_title,p_reason,fields,(t->>'plan_id')::uuid,false);
 tl:=fabrik_task.request_links(t->'record')||jsonb_build_array(jsonb_build_object('target_version_id',d->'version_id','relation','depends_on'));
 return jsonb_build_object('deliverable',d,'task',fabrik_task.change((tv->>'record_id')::uuid,p_reason,'{}'::jsonb,null,tl,false));
end $$;

-- A blocker cleared: it is started if it has not been, then completed with the note and a supports
-- link to the evidence that it is cleared, and each task that lists it leaves it out of its blockers.
-- The saves are made together.
create or replace function fabrik.fabrik_clear_blocker(p_blocker text, p_note text, p_evidence text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare bid uuid:=fabrik_task.record_id(p_blocker); bv jsonb:=fabrik_task.latest(bid)->'version'; st text; tasks jsonb; x jsonb; saves jsonb:='[]'::jsonb;
 eid uuid; ev jsonb;
begin
 if bv->'payload'->>'task_type' is distinct from 'blocker' then raise exception 'Name a blocker' using errcode='22023'; end if;
 st:=case bv->'payload'->>'state' when 'planned' then 'pending' when 'active' then 'in_progress' when 'on_hold' then 'paused' else bv->'payload'->>'state' end;
 if st not in ('completed','cancelled') then
  if btrim(coalesce(p_note,''))='' then raise exception 'Give the completion note: how the blocker was cleared' using errcode='22023'; end if;
  eid:=fabrik_task.record_id(p_evidence);
  ev:=fabrik_task.latest(eid)->'version';
  if fabrik_task.kind(ev->'payload') is distinct from 'evidence' then raise exception 'Name the evidence that the blocker is cleared' using errcode='22023'; end if;
 end if;
 select coalesce(jsonb_agg(a order by a->>'record_id'),'[]'::jsonb) into tasks from jsonb_array_elements(fabrik_task.activities((bv->>'scope_id')::uuid)) a
  where a->'payload'->'blockers' @> jsonb_build_array(jsonb_build_object('blocker_id',bid::text));
 if coalesce(p_preview,false) then
  return jsonb_build_object('preview',true,'saves',
   case when st in ('pending','paused') then jsonb_build_array(jsonb_build_object('record',bv->'title','state','in_progress')) else '[]'::jsonb end
   ||case when st not in ('completed','cancelled') then jsonb_build_array(jsonb_build_object('record',bv->'title','state','completed','completion_note',p_note,'supports',ev->'title')) else '[]'::jsonb end
   ||coalesce((select jsonb_agg(jsonb_build_object('record',a->'title','blockers_remove',bv->'title')) from jsonb_array_elements(tasks) a),'[]'::jsonb));
 end if;
 if st in ('pending','paused') then saves:=saves||jsonb_build_array(fabrik_task.change(bid,p_reason,'{"state":"in_progress"}',null,null,false)); end if;
 if st not in ('completed','cancelled') then
  saves:=saves||jsonb_build_array(fabrik_task.change(bid,p_reason,jsonb_build_object('state','completed','completion_note',p_note),null,
   fabrik_task.links_with(fabrik_task.latest(bid),eid,'supports',null,null),false));
 end if;
 for x in select value from jsonb_array_elements(tasks) loop
  saves:=saves||jsonb_build_array(fabrik_task.change((x->>'record_id')::uuid,p_reason,
   jsonb_build_object('blockers',(select coalesce(jsonb_agg(k),'[]'::jsonb) from jsonb_array_elements(fabrik_task.latest((x->>'record_id')::uuid)->'version'->'payload'->'blockers') k
    where k->>'blocker_id'<>bid::text)),null,null,false));
 end loop;
 return jsonb_build_object('saves',saves);
end $$;
reset role;

revoke create on schema fabrik from fabrik_reader;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_reader;
reset role;
revoke all on all functions in schema fabrik_task from public, anon;
grant execute on all functions in schema fabrik_task to authenticated;
revoke all on function fabrik.fabrik_show_record(text), fabrik.fabrik_add_record(text,text,text,text,jsonb,text,boolean),
 fabrik.fabrik_change_record(text,text,jsonb,text,boolean), fabrik.fabrik_set_state(text,text,text,text,boolean),
 fabrik.fabrik_link(text,text,text,text,text,text,boolean), fabrik.fabrik_unlink(text,text,text,text,boolean),
 fabrik.fabrik_assign(text,text,text,boolean), fabrik.fabrik_add_blocker(text,text,text,text,boolean),
 fabrik.fabrik_add_deliverable(text,text,text,text,boolean), fabrik.fabrik_clear_blocker(text,text,text,text,boolean) from public, anon;
grant execute on function fabrik.fabrik_show_record(text), fabrik.fabrik_add_record(text,text,text,text,jsonb,text,boolean),
 fabrik.fabrik_change_record(text,text,jsonb,text,boolean), fabrik.fabrik_set_state(text,text,text,text,boolean),
 fabrik.fabrik_link(text,text,text,text,text,text,boolean), fabrik.fabrik_unlink(text,text,text,text,boolean),
 fabrik.fabrik_assign(text,text,text,boolean), fabrik.fabrik_add_blocker(text,text,text,text,boolean),
 fabrik.fabrik_add_deliverable(text,text,text,text,boolean), fabrik.fabrik_clear_blocker(text,text,text,text,boolean) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 10. Reference data: the glossary and the data dictionary, in the reference scope.
-- ===================================================================
-- The glossary says what the business's words mean, for people and agents alike. Each term is a plain
-- term; a class, a kind of thing records and the file search graph are about, such as vendor or
-- property; or a relationship, which names the classes at its two ends, such as owns, from vendor
-- to property. The classes and relationships are the business's ontology. The data dictionary says
-- where each fact is stored: dictionary_table, one row per record kind, linked to its glossary
-- class; dictionary_column, one row per field, with its type, whether it is required and the
-- glossary term it holds; and dictionary_source, the system each field comes from, such as Loop.
-- Setup creates the tables with no rows. Each term and each record kind is a model record in the
-- reference scope, saved with fabrik_save_term or fabrik_save_dictionary under the actor's grant there,
-- as a new version that keeps the old one, and so in the audit log. The rows here are each such
-- record's latest version, kept by a trigger on record_version, so a save of an approved request
-- with fabrik_save_version keeps them too.
set role fabrik_owner;
create table if not exists fabrik.glossary_term (
 term text primary key check (length(term) between 1 and 100 and term=btrim(term)),
 kind text not null check (kind in ('term','class','relationship')),
 definition text not null check (length(btrim(definition)) between 1 and 1000),
 other_names text[] not null default '{}' check (cardinality(other_names)<=20),
 from_class text,
 to_class text,
 -- 'class' for a relationship, so each of its ends must be a glossary term of kind class.
 end_kind text generated always as (case when from_class is not null or to_class is not null then 'class' end) stored,
 record_id uuid not null unique references fabrik.record(record_id),
 version_id uuid not null references fabrik.record_version(version_id),
 unique (term, kind),
 constraint glossary_term_ends_check check (case when kind='relationship' then from_class is not null and to_class is not null
  else from_class is null and to_class is null end),
 constraint glossary_term_from_class_fkey foreign key (from_class, end_kind) references fabrik.glossary_term(term, kind),
 constraint glossary_term_to_class_fkey foreign key (to_class, end_kind) references fabrik.glossary_term(term, kind),
 -- A term that names one thing of a class, such as the topic Masks, names that class as instance_of, and the broader
 -- term it comes under, of the same class, as broader.
 instance_of text,
 instance_kind text generated always as (case when instance_of is not null then 'class' end) stored,
 broader text,
 constraint glossary_term_instance_of_fkey foreign key (instance_of, instance_kind) references fabrik.glossary_term(term, kind),
 constraint glossary_term_broader_fkey foreign key (broader) references fabrik.glossary_term(term),
 constraint glossary_term_instance_check check (instance_of is null or kind='term'),
 constraint glossary_term_broader_check check (broader is null or (instance_of is not null and broader<>term))
);
create index if not exists glossary_term_instance_idx on fabrik.glossary_term(instance_of, instance_kind);
create index if not exists glossary_term_broader_idx on fabrik.glossary_term(broader);
create unique index if not exists glossary_term_name_idx on fabrik.glossary_term(lower(term));
create index if not exists glossary_term_from_idx on fabrik.glossary_term(from_class, end_kind);
create index if not exists glossary_term_to_idx on fabrik.glossary_term(to_class, end_kind);
create index if not exists glossary_term_version_idx on fabrik.glossary_term(version_id);
create table if not exists fabrik.dictionary_table (
 table_name text primary key check (table_name ~ '^[a-z][a-z0-9_]{0,62}$'),
 class_term text not null,
 class_kind text not null default 'class' check (class_kind='class'),
 meaning text not null check (length(btrim(meaning)) between 1 and 1000),
 record_id uuid not null unique references fabrik.record(record_id),
 version_id uuid not null references fabrik.record_version(version_id),
 constraint dictionary_table_class_fkey foreign key (class_term, class_kind) references fabrik.glossary_term(term, kind)
);
create index if not exists dictionary_table_class_idx on fabrik.dictionary_table(class_term, class_kind);
create index if not exists dictionary_table_version_idx on fabrik.dictionary_table(version_id);
create table if not exists fabrik.dictionary_column (
 table_name text not null references fabrik.dictionary_table(table_name),
 column_name text not null check (column_name ~ '^[a-z][a-z0-9_]{0,62}$'),
 type text not null check (length(type) between 1 and 40),
 required boolean not null,
 term text references fabrik.glossary_term(term),
 meaning text not null check (length(btrim(meaning)) between 1 and 1000),
 version_id uuid not null references fabrik.record_version(version_id),
 primary key (table_name, column_name)
);
create index if not exists dictionary_column_term_idx on fabrik.dictionary_column(term);
create index if not exists dictionary_column_version_idx on fabrik.dictionary_column(version_id);
create table if not exists fabrik.dictionary_source (
 table_name text not null,
 column_name text not null,
 system text not null references fabrik.glossary_term(term),
 field text not null check (length(btrim(field)) between 1 and 200),
 version_id uuid not null references fabrik.record_version(version_id),
 primary key (table_name, column_name, system),
 foreign key (table_name, column_name) references fabrik.dictionary_column(table_name, column_name)
);
create index if not exists dictionary_source_system_idx on fabrik.dictionary_source(system);
create index if not exists dictionary_source_version_idx on fabrik.dictionary_source(version_id);
alter table fabrik.glossary_term enable row level security;
alter table fabrik.dictionary_table enable row level security;
alter table fabrik.dictionary_column enable row level security;
alter table fabrik.dictionary_source enable row level security;
revoke all on fabrik.glossary_term, fabrik.dictionary_table, fabrik.dictionary_column, fabrik.dictionary_source from public, anon, authenticated;
grant select on fabrik.glossary_term, fabrik.dictionary_table, fabrik.dictionary_column, fabrik.dictionary_source to fabrik_writer, fabrik_reader;
grant insert, update, delete on fabrik.glossary_term, fabrik.dictionary_table, fabrik.dictionary_column, fabrik.dictionary_source to fabrik_writer;
-- The functions below read and write these rows for their caller, after their own checks.
drop policy if exists glossary_term_internal on fabrik.glossary_term;
create policy glossary_term_internal on fabrik.glossary_term for all to fabrik_writer, fabrik_reader using (true) with check (true);
drop policy if exists relation_type_internal on fabrik.relation_type;
create policy relation_type_internal on fabrik.relation_type for all to fabrik_identity, fabrik_writer, fabrik_reader using (true) with check (true);
drop policy if exists dictionary_table_internal on fabrik.dictionary_table;
create policy dictionary_table_internal on fabrik.dictionary_table for all to fabrik_writer, fabrik_reader using (true) with check (true);
drop policy if exists dictionary_column_internal on fabrik.dictionary_column;
create policy dictionary_column_internal on fabrik.dictionary_column for all to fabrik_writer, fabrik_reader using (true) with check (true);
drop policy if exists dictionary_source_internal on fabrik.dictionary_source;
create policy dictionary_source_internal on fabrik.dictionary_source for all to fabrik_writer, fabrik_reader using (true) with check (true);
reset role;

grant create on schema fabrik_private to fabrik_identity, fabrik_reader, fabrik_writer;
grant create on schema fabrik to fabrik_reader;
set role fabrik_owner;
grant create on schema fabrik_task to fabrik_reader;
reset role;

set role fabrik_identity;
-- Whether a record is a model record in the reference scope, where terms and record kinds are kept.
create or replace function fabrik_private.in_reference_scope(p_record uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.record r join fabrik.scope s on s.scope_id=r.scope_id
  where r.record_id=p_record and r.kind='model' and s.code='reference')
$$;
revoke all on function fabrik_private.in_reference_scope(uuid) from public, anon, authenticated;
grant execute on function fabrik_private.in_reference_scope(uuid) to fabrik_writer;
-- The reference scope's id, or an error when the setup has not created it.
create or replace function fabrik_private.reference_scope() returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
declare sid uuid;
begin
 select scope_id into sid from fabrik.scope where code='reference' and enabled;
 if sid is null then raise exception 'The reference scope is not set up' using errcode='42501'; end if;
 return sid;
end $$;
revoke all on function fabrik_private.reference_scope() from public, anon, authenticated;
grant execute on function fabrik_private.reference_scope() to fabrik_reader;
reset role;

set role fabrik_reader;

-- A glossary term, named in any case, as {term, kind, record_id, from_class, to_class, instance_of, broader,
-- in_use_as_class}, or null. in_use_as_class is true for a class at the end of a relationship or of a record kind, or
-- that a term is one of. Needs read in the reference scope.
create or replace function fabrik_task.glossary_entry(p_term text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 if not fabrik_private.can_read_scope(fabrik_private.reference_scope()) then raise exception 'Scope or record unavailable' using errcode='42501'; end if;
 return (select jsonb_build_object('term',g.term,'kind',g.kind,'record_id',g.record_id,'from_class',g.from_class,'to_class',g.to_class,
   'instance_of',g.instance_of,'broader',g.broader,
  'in_use_as_class',exists(select 1 from fabrik.glossary_term x where g.term in (x.from_class,x.to_class,x.instance_of))
    or exists(select 1 from fabrik.dictionary_table t where t.class_term=g.term))
  from fabrik.glossary_term g where lower(g.term)=lower(btrim(coalesce(p_term,''))));
end $$;

-- A record kind of the data dictionary, as {table_name, class_term, record_id}, or null. Needs read
-- in the reference scope.
create or replace function fabrik_task.dictionary_entry(p_table text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 if not fabrik_private.can_read_scope(fabrik_private.reference_scope()) then raise exception 'Scope or record unavailable' using errcode='42501'; end if;
 return (select jsonb_build_object('table_name',t.table_name,'class_term',t.class_term,'record_id',t.record_id)
  from fabrik.dictionary_table t where t.table_name=btrim(coalesce(p_table,'')));
end $$;

-- The glossary or the data dictionary as it stands, for an actor with read in the reference scope.
-- The glossary lists each term with its kind, definition and other names, each relationship's two classes,
-- and, for a term that names one thing of a class, that class as instance_of and the term it comes under as broader. The data dictionary lists each record kind with its class, each field and each source.
create or replace function fabrik.fabrik_get_reference(p_part text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 if p_part is null or p_part not in ('glossary','dictionary') then
  raise exception 'Name the glossary or the dictionary' using errcode='22023';
 end if;
 if not fabrik_private.can_read_scope(fabrik_private.reference_scope()) then raise exception 'Scope or record unavailable' using errcode='42501'; end if;
 if p_part='glossary' then
  return jsonb_build_object('part','glossary','rows',(select coalesce(jsonb_agg(jsonb_build_object('term',term,'kind',kind,'definition',definition,
    'other_names',to_jsonb(other_names),'from_class',from_class,'to_class',to_class,'instance_of',instance_of,'broader',broader,
    'record_id',record_id,'version_id',version_id)
    order by lower(term)),'[]'::jsonb) from fabrik.glossary_term));
 end if;
 return jsonb_build_object('part','dictionary',
  'tables',(select coalesce(jsonb_agg(jsonb_build_object('table',table_name,'class',class_term,'meaning',meaning,'record_id',record_id,'version_id',version_id)
    order by table_name),'[]'::jsonb) from fabrik.dictionary_table),
  'columns',(select coalesce(jsonb_agg(jsonb_build_object('table',table_name,'column',column_name,'type',type,'required',required,'term',term,'meaning',meaning)
    order by table_name,column_name),'[]'::jsonb) from fabrik.dictionary_column),
  'sources',(select coalesce(jsonb_agg(jsonb_build_object('table',table_name,'column',column_name,'system',system,'field',field)
    order by table_name,column_name,system),'[]'::jsonb) from fabrik.dictionary_source));
end $$;

-- Saves a glossary term, class or relationship, named in any case, as a new version of its model
-- record in the reference scope, under the caller's grant there, or with p_preview returns the
-- request and grant it would save with. A relationship names a class at each end, from p_from_class
-- to p_to_class; a term or a class has no ends. A term that names one thing of a class, such as the topic
-- Masks, names that class as p_instance_of, and may name the broader term of the same class it comes under as
-- p_broader. A class at the end of a relationship or a record kind, or that a term is one of, stays a class. A term's
-- name is fixed: a new name is a new term.
create or replace function fabrik_task.save_term(p_term text, p_kind text, p_definition text, p_reason text,
 p_other_names text[] default '{}', p_from_class text default null, p_to_class text default null, p_preview boolean default false,
 p_instance_of text default null, p_broader text default null) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare sid uuid:=(fabrik_task.scope('reference')->>'scope_id')::uuid; t text:=btrim(coalesce(p_term,'')); e jsonb; f jsonb; g jsonb;
 c jsonb; b jsonb; names jsonb; payload jsonb; req jsonb; latest jsonb;
begin
 if length(t) not between 1 and 100 then raise exception 'A term is 1 to 100 characters' using errcode='22023'; end if;
 if p_kind is null or p_kind not in ('term','class','relationship') then raise exception 'A term''s kind is term, class or relationship' using errcode='22023'; end if;
 if length(btrim(coalesce(p_definition,''))) not between 1 and 1000 then raise exception 'A definition is 1 to 1000 characters' using errcode='22023'; end if;
 select coalesce(jsonb_agg(distinct btrim(n)),'[]'::jsonb) into names from unnest(coalesce(p_other_names,'{}')) n where btrim(n)<>'' and lower(btrim(n))<>lower(t);
 if jsonb_array_length(names)>20 then raise exception 'A term has at most 20 other names' using errcode='22023'; end if;
 if p_kind='relationship' then
  if p_from_class is null or p_to_class is null then
   raise exception 'A relationship names the class at each of its ends, as p_from_class and p_to_class' using errcode='22023';
  end if;
  f:=fabrik_task.glossary_entry(p_from_class); g:=fabrik_task.glossary_entry(p_to_class);
  if f is null or f->>'kind'<>'class' then
   raise exception 'A relationship''s ends are classes, and "%" is not a class in the glossary',btrim(p_from_class) using errcode='23514';
  end if;
  if g is null or g->>'kind'<>'class' then
   raise exception 'A relationship''s ends are classes, and "%" is not a class in the glossary',btrim(p_to_class) using errcode='23514';
  end if;
 elsif p_from_class is not null or p_to_class is not null then
  raise exception 'Only a relationship names classes at its ends' using errcode='22023';
 end if;
 if nullif(btrim(p_instance_of),'') is not null then
  if p_kind<>'term' then raise exception 'Only a term names the class it is one of, as p_instance_of' using errcode='22023'; end if;
  c:=fabrik_task.glossary_entry(p_instance_of);
  if c is null or c->>'kind'<>'class' then
   raise exception 'A term is one of a class, and "%" is not a class in the glossary',btrim(p_instance_of) using errcode='23514';
  end if;
 end if;
 if nullif(btrim(p_broader),'') is not null then
  if c is null then raise exception 'A term names a broader term only with the class it is one of, as p_instance_of' using errcode='22023'; end if;
  b:=fabrik_task.glossary_entry(p_broader);
  if b is null or b->>'instance_of' is distinct from c->>'term' then
   raise exception 'A broader term is one of the same class, and "%" is not a % in the glossary',btrim(p_broader),c->>'term' using errcode='23514';
  end if;
 end if;
 e:=fabrik_task.glossary_entry(t);
 if e is not null and e->>'kind'='class' and p_kind<>'class' and (e->>'in_use_as_class')::boolean then
  raise exception '"%" is the class at the end of a relationship or of a record kind, so it stays a class',e->>'term' using errcode='23514';
 end if;
 if e is not null then t:=e->>'term'; end if;
 payload:=jsonb_build_object('model_kind','observed_current','source_version','fabrik_save_term','source_status','saved',
  'description',btrim(p_definition),'graph',jsonb_build_object('format_version',1,'nodes',jsonb_build_array(jsonb_build_object(
   'id','term','type',p_kind,'label',t,'attributes',jsonb_build_object('term',t,'kind',p_kind,'definition',btrim(p_definition),'other_names',names,
    'from_class',f->>'term','to_class',g->>'term','instance_of',c->>'term','broader',b->>'term'))),'edges','[]'::jsonb));
 if e is null then
  req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',gen_random_uuid(),'scope_id',sid,'kind','model',
   'expected_previous_version_id',null,'title','Glossary: '||t,'reason',p_reason,'payload',payload,'links','[]'::jsonb);
  return fabrik_task.save(req,array['create'],p_preview);
 end if;
 latest:=fabrik_task.latest((e->>'record_id')::uuid);
 req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',e->'record_id','scope_id',sid,'kind','model',
  'expected_previous_version_id',latest->'version'->'version_id','title','Glossary: '||t,'reason',p_reason,'payload',payload,
  'links',fabrik_task.request_links(latest));
 return fabrik_task.save(req,array['edit'],p_preview);
end $$;

-- Saves one record kind of the data dictionary, with its glossary class, its meaning and its fields,
-- as a new version of its model record in the reference scope, under the caller's grant there, or
-- with p_preview returns the request and grant it would save with. p_columns is
-- [{column, type, required, term, meaning, sources: [{system, field}]}]: term, when given, is a
-- glossary term, and each source's system is a glossary term, such as Loop. The fields given replace
-- the record kind's fields.
create or replace function fabrik_task.save_dictionary(p_table text, p_class text, p_meaning text, p_columns jsonb, p_reason text,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare sid uuid:=(fabrik_task.scope('reference')->>'scope_id')::uuid; t text:=btrim(coalesce(p_table,'')); e jsonb; c jsonb; x jsonb; s jsonb;
 nodes jsonb; payload jsonb; req jsonb; latest jsonb; col text; n int:=0; raw text; given jsonb:='{}';
begin
 if t !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'A record kind''s name is lower case letters, digits and underscores, starting with a letter' using errcode='22023'; end if;
 if length(btrim(coalesce(p_meaning,''))) not between 1 and 1000 then raise exception 'A record kind''s meaning is 1 to 1000 characters' using errcode='22023'; end if;
 c:=fabrik_task.glossary_entry(p_class);
 if c is null or c->>'kind'<>'class' then
  raise exception 'A record kind needs its glossary class, and "%" is not a class in the glossary',coalesce(btrim(p_class),'') using errcode='23514';
 end if;
 if jsonb_typeof(coalesce(p_columns,'[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_columns,'[]'::jsonb))>200 then
  raise exception 'The fields are a list of at most 200' using errcode='22023';
 end if;
 nodes:=jsonb_build_array(jsonb_build_object('id','table','type','table','label',t,
  'attributes',jsonb_build_object('table',t,'class',c->>'term','meaning',btrim(p_meaning))));
 for x in select value from jsonb_array_elements(coalesce(p_columns,'[]'::jsonb)) loop
  -- A field's name is kept in snake case, such as html_link for htmlLink, with the name it was given as given_as.
  raw:=btrim(coalesce(x->>'column',''));
  col:=lower(btrim(regexp_replace(regexp_replace(regexp_replace(raw,'([A-Z]+)([A-Z][a-z])','\1_\2','g'),'([a-z0-9])([A-Z])','\1_\2','g'),'[^A-Za-z0-9]+','_','g'),'_'));
  if col !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'A field''s name is letters, digits and underscores, starting with a letter: "%"',raw using errcode='22023'; end if;
  if given ? col then
   if given->>col<>raw then raise exception 'The fields "%" and "%" are both % in the dictionary: give one of them another name',given->>col,raw,col using errcode='22023'; end if;
   raise exception 'The field % is given twice',col using errcode='22023';
  end if;
  given:=given||jsonb_build_object(col,raw);
  if length(btrim(coalesce(x->>'type',''))) not between 1 and 40 then raise exception 'The field % has a type of 1 to 40 characters',col using errcode='22023'; end if;
  if jsonb_typeof(x->'required') is distinct from 'boolean' then raise exception 'The field % says whether it is required, true or false',col using errcode='22023'; end if;
  if length(btrim(coalesce(x->>'meaning',''))) not between 1 and 1000 then raise exception 'The field % has a meaning of 1 to 1000 characters',col using errcode='22023'; end if;
  e:=case when coalesce(btrim(x->>'term'),'')<>'' then fabrik_task.glossary_entry(x->>'term') end;
  if coalesce(btrim(x->>'term'),'')<>'' and e is null then
   raise exception 'The field % holds "%", which is not in the glossary',col,btrim(x->>'term') using errcode='23514';
  end if;
  nodes:=nodes||jsonb_build_array(jsonb_build_object('id','column:'||col,'type','column','label',col,'attributes',jsonb_build_object(
   'column',col,'type',btrim(x->>'type'),'required',x->'required','term',e->>'term','meaning',btrim(x->>'meaning'))
   ||case when raw<>col then jsonb_build_object('given_as',raw) else '{}'::jsonb end));
  for s in select value from jsonb_array_elements(case when jsonb_typeof(x->'sources')='array' then x->'sources' else '[]'::jsonb end) loop
   e:=fabrik_task.glossary_entry(s->>'system');
   if e is null then raise exception 'The field % comes from "%", which is not in the glossary',col,coalesce(btrim(s->>'system'),'') using errcode='23514'; end if;
   if length(btrim(coalesce(s->>'field',''))) not between 1 and 200 then raise exception 'The field % names its field in % in 1 to 200 characters',col,e->>'term' using errcode='22023'; end if;
   n:=n+1;
   nodes:=nodes||jsonb_build_array(jsonb_build_object('id','source:'||n,'type','source','label',btrim(s->>'field'),'attributes',jsonb_build_object(
    'column',col,'system',e->>'term','field',btrim(s->>'field'))));
  end loop;
 end loop;
 payload:=jsonb_build_object('model_kind','observed_current','source_version','fabrik_save_dictionary','source_status','saved',
  'description',btrim(p_meaning),'graph',jsonb_build_object('format_version',1,'nodes',nodes,'edges','[]'::jsonb));
 e:=fabrik_task.dictionary_entry(t);
 if e is null then
  req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',gen_random_uuid(),'scope_id',sid,'kind','model',
   'expected_previous_version_id',null,'title','Data dictionary: '||t,'reason',p_reason,'payload',payload,'links','[]'::jsonb);
  return fabrik_task.save(req,array['create'],p_preview);
 end if;
 latest:=fabrik_task.latest((e->>'record_id')::uuid);
 req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',e->'record_id','scope_id',sid,'kind','model',
  'expected_previous_version_id',latest->'version'->'version_id','title','Data dictionary: '||t,'reason',p_reason,'payload',payload,
  'links',fabrik_task.request_links(latest));
 return fabrik_task.save(req,array['edit'],p_preview);
end $$;

-- Saves a link relation, a lower-case word with underscores, as a new version of its model record in
-- the reference scope, or with p_preview returns the request and grant it would save with. A new
-- code is a relation links may use from then on; an existing code changes its description. Whether a
-- relation allows one link from a version (single_parent) is fixed when it is seeded and cannot be
-- set here. Administrator only.
create or replace function fabrik_task.require_administrator() returns void
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 if (fabrik_private.read_actor()).authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
end $$;

-- The record of a link relation, or null when the relation is seeded without one or is not on the list.
-- Administrator only.
create or replace function fabrik_task.relation_record(p_code text) returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_task.require_administrator();
 return (select t.record_id from fabrik.relation_type t where t.code=p_code);
end $$;

create or replace function fabrik_task.save_relation_type(p_code text, p_description text, p_reason text default null,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare sid uuid:=(fabrik_task.scope('reference')->>'scope_id')::uuid; c text:=btrim(coalesce(p_code,''));
 rid uuid; payload jsonb; req jsonb; latest jsonb; r text:=coalesce(nullif(btrim(p_reason),''),'Relation type '||btrim(coalesce(p_code,'')));
begin
 perform fabrik_task.require_administrator();
 if c !~ '^[a-z]+(_[a-z]+)*$' or length(c)>100 then
  raise exception 'A relation is lower-case words joined by underscores, such as depends_on' using errcode='22023';
 end if;
 if length(btrim(coalesce(p_description,''))) not between 1 and 1000 then raise exception 'A description is 1 to 1000 characters' using errcode='22023'; end if;
 payload:=jsonb_build_object('model_kind','observed_current','source_version','fabrik_save_relation_type','source_status','saved',
  'description',btrim(p_description),'graph',jsonb_build_object('format_version',1,'nodes',jsonb_build_array(jsonb_build_object(
   'id','relation','type','relation_type','label',c,'attributes',jsonb_build_object('code',c,'description',btrim(p_description)))),'edges','[]'::jsonb));
 rid:=fabrik_task.relation_record(c);
 if rid is null then
  -- A seeded relation has no record yet; saving it gives it one, and a new code makes its record.
  req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',gen_random_uuid(),'scope_id',sid,'kind','model',
   'expected_previous_version_id',null,'title','Relation: '||c,'reason',r,'payload',payload,'links','[]'::jsonb);
  return fabrik_task.save(req,array['create'],p_preview);
 end if;
 latest:=fabrik_task.latest(rid);
 req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',rid,'scope_id',sid,'kind','model',
  'expected_previous_version_id',latest->'version'->'version_id','title','Relation: '||c,'reason',r,'payload',payload,
  'links',fabrik_task.request_links(latest));
 return fabrik_task.save(req,array['edit'],p_preview);
end $$;

-- The link relations, each as {code, description, single_parent}. Any signed-in actor reads them.
create or replace function fabrik.fabrik_list_relation_types() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 return (select coalesce(jsonb_agg(jsonb_build_object('code',t.code,'description',t.description,'single_parent',t.single_parent) order by t.code),'[]'::jsonb)
  from fabrik.relation_type t);
end $$;

-- The functions actors call. Each runs its body; a change refused for want of permission is undone,
-- logged and answered {"refused": true, "problem": <fabrik's message>}, as every function that changes
-- data does (section 8t).
create or replace function fabrik.fabrik_save_term(p_term text, p_kind text, p_definition text, p_reason text,
 p_other_names text[] default '{}', p_from_class text default null, p_to_class text default null, p_preview boolean default false,
 p_instance_of text default null, p_broader text default null) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_task.save_term(p_term,p_kind,p_definition,p_reason,p_other_names,p_from_class,p_to_class,p_preview,p_instance_of,p_broader);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_task.refused('fabrik_save_term',m,'reference','model',null);
end $$;

create or replace function fabrik.fabrik_save_dictionary(p_table text, p_class text, p_meaning text, p_columns jsonb, p_reason text,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_task.save_dictionary(p_table,p_class,p_meaning,p_columns,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_task.refused('fabrik_save_dictionary',m,'reference','model',null);
end $$;

create or replace function fabrik.fabrik_save_relation_type(p_code text, p_description text, p_reason text default null,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_task.save_relation_type(p_code,p_description,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_task.refused('fabrik_save_relation_type',m,'reference','model',null);
end $$;
reset role;

set role fabrik_writer;
-- Keeps the glossary's and the data dictionary's rows at each term's and record kind's latest
-- version: runs after each saved version whose payload fabrik_save_term, fabrik_save_dictionary or fabrik_save_relation_type made,
-- and refuses one that breaks the rules above.
create or replace function fabrik_private.keep_reference() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare src text:=new.payload->>'source_version'; n jsonb; a jsonb; old_term text; x jsonb; t text;
begin
 if src is null or src not in ('fabrik_save_term','fabrik_save_dictionary','fabrik_save_relation_type') then return null; end if;
 if not fabrik_private.in_reference_scope(new.record_id) then
  raise exception 'A glossary term or a record kind is a model record in the reference scope' using errcode='23514';
 end if;
 n:=new.payload->'graph'->'nodes'->0; a:=n->'attributes';
 if src='fabrik_save_relation_type' then
  if jsonb_array_length(new.payload->'graph'->'nodes')<>1 or n->>'type' is distinct from 'relation_type' or n->>'label' is distinct from a->>'code' then
   raise exception 'A relation type''s record holds one node, the relation' using errcode='23514';
  end if;
  if exists(select 1 from fabrik.relation_type r where r.record_id=new.record_id and r.code<>a->>'code') then
   raise exception 'A relation''s code is fixed: save "%" as a new relation',a->>'code' using errcode='23514';
  end if;
  -- Every route that saves a relation's version, fabrik_save_version included, comes through here.
  if not exists(select 1 from fabrik.actor x where x.actor_id=new.executor_actor_id and x.authority_class='administrator') then
   raise exception 'Administrator authority required to save a relation' using errcode='42501';
  end if;
  if coalesce(a->>'code','') !~ '^[a-z]+(_[a-z]+)*$' or length(a->>'code')>100 or length(btrim(coalesce(a->>'description','')))=0 then
   raise exception 'A relation is lower-case words joined by underscores, such as depends_on, with a description' using errcode='22023';
  end if;
  -- A code belongs to one record. A seeded relation with no record yet takes the first record that names it.
  if exists(select 1 from fabrik.relation_type r where r.code=a->>'code' and r.record_id is not null and r.record_id<>new.record_id) then
   raise exception 'The relation "%" belongs to another record',a->>'code' using errcode='23514';
  end if;
  insert into fabrik.relation_type(code,description,record_id,version_id)
  values(a->>'code',a->>'description',new.record_id,new.version_id)
  on conflict (code) do update set description=excluded.description,record_id=excluded.record_id,version_id=excluded.version_id;
  return null;
 end if;
 if src='fabrik_save_term' then
  if jsonb_array_length(new.payload->'graph'->'nodes')<>1 or n->>'type' is distinct from a->>'kind' or n->>'label' is distinct from a->>'term' then
   raise exception 'A glossary term''s record holds one node, the term' using errcode='23514';
  end if;
  select term into old_term from fabrik.glossary_term where record_id=new.record_id;
  if old_term is not null and old_term<>a->>'term' then
   raise exception 'A term''s name is fixed: save "%" as a new term',a->>'term' using errcode='23514';
  end if;
  if a->>'kind'='relationship' then
   foreach t in array array[a->>'from_class',a->>'to_class'] loop
    if not exists(select 1 from fabrik.glossary_term g where g.term=t and g.kind='class') then
     raise exception 'A relationship''s ends are classes, and "%" is not a class in the glossary',t using errcode='23514';
    end if;
   end loop;
  end if;
  if a->>'instance_of' is not null and not exists(select 1 from fabrik.glossary_term g where g.term=a->>'instance_of' and g.kind='class') then
   raise exception 'A term is one of a class, and "%" is not a class in the glossary',a->>'instance_of' using errcode='23514';
  end if;
  if a->>'broader' is not null then
   if not exists(select 1 from fabrik.glossary_term g where g.term=a->>'broader' and g.instance_of is not distinct from a->>'instance_of') then
    raise exception 'A broader term is one of the same class, and "%" is not a % in the glossary',a->>'broader',coalesce(a->>'instance_of','') using errcode='23514';
   end if;
   if exists(with recursive up(term,n) as (select a->>'broader',1 union all
     select g.broader,u.n+1 from up u join fabrik.glossary_term g on g.term=u.term where g.broader is not null and u.n<1000)
    select 1 from up where term=a->>'term') then
    raise exception '"%" cannot come under "%", which comes under it',a->>'term',a->>'broader' using errcode='23514';
   end if;
  end if;
  if exists(select 1 from fabrik.glossary_term g where g.broader=a->>'term' and g.instance_of is distinct from a->>'instance_of') then
   raise exception '"%" has narrower terms, so it stays one of the class they are',a->>'term' using errcode='23514';
  end if;
  insert into fabrik.glossary_term(term,kind,definition,other_names,from_class,to_class,instance_of,broader,record_id,version_id)
  values(a->>'term',a->>'kind',a->>'definition',coalesce((select array_agg(v order by v) from jsonb_array_elements_text(a->'other_names') v),'{}'),
   a->>'from_class',a->>'to_class',a->>'instance_of',a->>'broader',new.record_id,new.version_id)
  on conflict (record_id) do update set kind=excluded.kind,definition=excluded.definition,other_names=excluded.other_names,
   from_class=excluded.from_class,to_class=excluded.to_class,instance_of=excluded.instance_of,broader=excluded.broader,version_id=excluded.version_id;
  return null;
 end if;
 if n->>'type' is distinct from 'table' then raise exception 'A record kind''s record starts with its table node' using errcode='23514'; end if;
 if exists(select 1 from fabrik.dictionary_table d where d.record_id=new.record_id and d.table_name<>a->>'table')
  or exists(select 1 from fabrik.dictionary_table d where d.table_name=a->>'table' and d.record_id<>new.record_id) then
  raise exception 'A record kind''s name is fixed: save "%" as a new record kind',a->>'table' using errcode='23514';
 end if;
 if not exists(select 1 from fabrik.glossary_term g where g.term=a->>'class' and g.kind='class') then
  raise exception 'A record kind needs its glossary class, and "%" is not a class in the glossary',coalesce(a->>'class','') using errcode='23514';
 end if;
 delete from fabrik.dictionary_source where table_name=a->>'table';
 delete from fabrik.dictionary_column where table_name=a->>'table';
 insert into fabrik.dictionary_table(table_name,class_term,meaning,record_id,version_id) values(a->>'table',a->>'class',a->>'meaning',new.record_id,new.version_id)
 on conflict (record_id) do update set class_term=excluded.class_term,meaning=excluded.meaning,version_id=excluded.version_id;
 for x in select value->'attributes' from jsonb_array_elements(new.payload->'graph'->'nodes') where value->>'type'='column' loop
  insert into fabrik.dictionary_column(table_name,column_name,type,required,term,meaning,version_id)
  values(a->>'table',x->>'column',x->>'type',(x->>'required')::boolean,x->>'term',x->>'meaning',new.version_id);
 end loop;
 for x in select value->'attributes' from jsonb_array_elements(new.payload->'graph'->'nodes') where value->>'type'='source' loop
  insert into fabrik.dictionary_source(table_name,column_name,system,field,version_id)
  values(a->>'table',x->>'column',x->>'system',x->>'field',new.version_id);
 end loop;
 return null;
end $$;

-- A deleted term or record kind leaves the glossary or the data dictionary. A term still in use,
-- as a relationship's end, a record kind's class, a field's term or a field's source, the class a term is one of or a
-- term's broader term, cannot be deleted until what uses it changes.
create or replace function fabrik_private.forget_reference() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare t text;
begin
 if old.deleted_at is not null or new.deleted_at is null then return null; end if;
 select table_name into t from fabrik.dictionary_table where record_id=new.record_id;
 if t is not null then
  delete from fabrik.dictionary_source where table_name=t;
  delete from fabrik.dictionary_column where table_name=t;
  delete from fabrik.dictionary_table where table_name=t;
 end if;
 delete from fabrik.glossary_term where record_id=new.record_id;
 return null;
exception when foreign_key_violation then
 raise exception 'This term is still used by a relationship, another term or the data dictionary: change those first, then delete it' using errcode='23503';
end $$;
revoke all on function fabrik_private.keep_reference(), fabrik_private.forget_reference() from public, anon, authenticated;
grant execute on function fabrik_private.keep_reference(), fabrik_private.forget_reference() to fabrik_owner;
reset role;
set role fabrik_owner;
create trigger reference_rows after insert on fabrik.record_version
 for each row execute function fabrik_private.keep_reference();
create trigger reference_rows_deleted after update of deleted_at on fabrik.record
 for each row execute function fabrik_private.forget_reference();
reset role;

revoke create on schema fabrik_private from fabrik_identity, fabrik_reader, fabrik_writer;
revoke create on schema fabrik from fabrik_reader;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_reader;
reset role;
revoke all on function fabrik_task.glossary_entry(text), fabrik_task.dictionary_entry(text) from public, anon;
grant execute on function fabrik_task.glossary_entry(text), fabrik_task.dictionary_entry(text) to authenticated;
revoke all on function fabrik_task.save_term(text,text,text,text,text[],text,text,boolean,text,text),
 fabrik_task.save_dictionary(text,text,text,jsonb,text,boolean) from public, anon;
grant execute on function fabrik_task.save_term(text,text,text,text,text[],text,text,boolean,text,text),
 fabrik_task.save_dictionary(text,text,text,jsonb,text,boolean) to authenticated;
revoke all on function fabrik_task.save_relation_type(text,text,text,boolean), fabrik_task.require_administrator(), fabrik_task.relation_record(text) from public, anon;
grant execute on function fabrik_task.save_relation_type(text,text,text,boolean), fabrik_task.require_administrator(), fabrik_task.relation_record(text) to authenticated;
revoke all on function fabrik.fabrik_get_reference(text),
 fabrik.fabrik_save_term(text,text,text,text,text[],text,text,boolean,text,text),
 fabrik.fabrik_save_dictionary(text,text,text,jsonb,text,boolean),
 fabrik.fabrik_save_relation_type(text,text,text,boolean), fabrik.fabrik_list_relation_types() from public, anon;
grant execute on function fabrik.fabrik_get_reference(text),
 fabrik.fabrik_save_term(text,text,text,text,text[],text,text,boolean,text,text),
 fabrik.fabrik_save_dictionary(text,text,text,jsonb,text,boolean),
 fabrik.fabrik_save_relation_type(text,text,text,boolean), fabrik.fabrik_list_relation_types() to authenticated;
notify pgrst, 'reload schema';
-- ===================================================================
-- 8e. Moving records.
-- ===================================================================
-- A person who is an administrator moves a set of records to another scope. Versions and links
-- take their scope from the record, so the move changes each record's scope and nothing else.
-- Each record moved from one scope to another: who moved it, when, why, and who lost and who
-- gained read access to it. Append-only, written only by fabrik_private.move_records.
set role fabrik_owner;
create table if not exists fabrik.record_move (
 move_id uuid primary key default gen_random_uuid(),
 request_id uuid not null,
 record_id uuid not null references fabrik.record(record_id),
 kind text not null,
 from_scope_id uuid not null,
 to_scope_id uuid not null,
 executor_actor_id uuid not null references fabrik.actor(actor_id),
 reason text not null check (length(btrim(reason)) between 1 and 4000),
 moved_at timestamptz not null default clock_timestamp(),
 losing_access jsonb not null check (jsonb_typeof(losing_access)='array'),
 gaining_access jsonb not null check (jsonb_typeof(gaining_access)='array'),
 unique (request_id,record_id),
 check (from_scope_id<>to_scope_id)
);
create index if not exists record_move_record_idx on fabrik.record_move(record_id);
create index if not exists record_move_from_idx on fabrik.record_move(from_scope_id);
create index if not exists record_move_to_idx on fabrik.record_move(to_scope_id);
create index if not exists record_move_executor_idx on fabrik.record_move(executor_actor_id);
create index if not exists record_move_time_idx on fabrik.record_move(moved_at desc);
alter table fabrik.record_move enable row level security;
revoke all on fabrik.record_move from public;
grant select on fabrik.record_move to fabrik_identity, fabrik_writer, fabrik_reader;
-- The move refuses a record that holds a glossary term or a record kind of the data dictionary.
grant select on fabrik.glossary_term, fabrik.dictionary_table to fabrik_identity;
drop policy if exists glossary_term_identity_read on fabrik.glossary_term;
create policy glossary_term_identity_read on fabrik.glossary_term for select to fabrik_identity using (true);
drop policy if exists dictionary_table_identity_read on fabrik.dictionary_table;
create policy dictionary_table_identity_read on fabrik.dictionary_table for select to fabrik_identity using (true);
reset role;

grant create on schema fabrik_private to fabrik_identity;
grant create on schema fabrik to fabrik_writer, fabrik_reader;

set role fabrik_identity;
-- The records a move in this transaction is moving; set only by fabrik_private.move_records.
create or replace function fabrik_private.moving_records() returns uuid[]
language sql stable set search_path=pg_catalog as $$
 select coalesce(nullif(current_setting('fabrik.moving_records',true),'')::uuid[],array[]::uuid[])
$$;

-- The scope named by its id, then its code, then its name, in any case, among every scope.
create or replace function fabrik_private.named_scope(p_scope text) returns fabrik.scope
language plpgsql stable security definer set search_path=pg_catalog as $$
declare s text:=lower(btrim(coalesce(p_scope,''))); k text; n integer; sc fabrik.scope;
begin
 foreach k in array array['scope_id','code','display_name'] loop
  select count(*) into n from fabrik.scope x where lower(to_jsonb(x)->>k)=s;
  if n=1 then select * into sc from fabrik.scope x where lower(to_jsonb(x)->>k)=s; return sc; end if;
  if n>1 then
   raise exception 'More than one scope has the name "%": %',p_scope,(select string_agg(format('%s (code %s, id %s)',x.display_name,x.code,x.scope_id),'; ' order by x.code)
    from fabrik.scope x where lower(to_jsonb(x)->>k)=s) using errcode='22023';
  end if;
 end loop;
 raise exception 'Scope unavailable: no scope has the id, code or name "%"',p_scope using errcode='42501';
end $$;

-- The record named by its id, or by the exact title of its latest version in any case, among every
-- record that is not deleted.
create or replace function fabrik_private.named_record(p_record text) returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
declare t text:=btrim(coalesce(p_record,'')); hits uuid[];
begin
 if t='' then raise exception 'Name a record by its id or its title' using errcode='22023'; end if;
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
  if not exists(select 1 from fabrik.record where record_id=t::uuid) then raise exception 'Record unavailable: no record has the id %',t using errcode='42501'; end if;
  return t::uuid;
 end if;
 select array_agg(r.record_id order by r.record_id) into hits from fabrik.record r
  cross join lateral (select v.title from fabrik.record_version v where v.record_id=r.record_id order by v.change_no desc limit 1) lv
  where r.deleted_at is null and lower(btrim(lv.title))=lower(t);
 if cardinality(hits)=1 then return hits[1]; end if;
 if hits is null then raise exception 'Record unavailable: no record has the title "%"',t using errcode='42501'; end if;
 raise exception 'More than one record has the title "%": %',t,
  (select string_agg(format('%s (%s, id %s)',t,s.display_name,r.record_id),'; ' order by r.record_id)
   from fabrik.record r join fabrik.scope s using(scope_id) where r.record_id=any(hits)) using errcode='22023';
end $$;

-- What a move of p_records to p_to would do: the records, their scope, each link between one of
-- them and a record outside them, each record the move refuses and why, and each enabled actor
-- who would lose or gain read access to them. Every list is sorted, so two answers compare equal.
create or replace function fabrik_private.move_facts(p_records uuid[], p_to uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 with recs as (
  select r.record_id,r.kind,r.scope_id,r.deleted_at,
   (select v.title from fabrik.record_version v where v.record_id=r.record_id order by v.change_no desc limit 1) title
  from fabrik.record r where r.record_id=any(p_records)),
 mine as (select v.version_id,v.record_id from fabrik.record_version v where v.record_id in (select record_id from recs)),
 outside as (
  select distinct m.record_id,ov.record_id linked_record_id,l.relation,
   case when l.source_version_id=m.version_id then 'links_to' else 'linked_from' end direction
  from mine m join fabrik.version_link l on m.version_id in (l.source_version_id,l.target_version_id)
  join fabrik.record_version ov on ov.version_id=case when l.source_version_id=m.version_id then l.target_version_id else l.source_version_id end
  where ov.record_id not in (select record_id from recs)),
 refused as (
  select record_id,'The record was deleted' reason from recs where deleted_at is not null
  union all
  select record_id,'The record holds a glossary term or a record kind of the data dictionary' from recs
   where exists(select 1 from fabrik.glossary_term g where g.record_id=recs.record_id) or exists(select 1 from fabrik.dictionary_table d where d.record_id=recs.record_id)
  union all
  select record_id,'A live grant or an unused approval names the record: '||string_agg(z.authorisation_id::text,', ' order by z.authorisation_id)
  from recs join fabrik.authorisation z using(record_id)
  where z.revoked_at is null and (z.expires_at is null or z.expires_at>clock_timestamp())
   and z.consumed_version_id is null and z.consumed_deletion_id is null
  group by record_id),
 access as (
  select a.actor_id,a.display_name,r.record_id,
   fabrik_private.scope_read_for(a.actor_id,r.scope_id,r.kind,r.record_id) before,
   fabrik_private.scope_read_for(a.actor_id,p_to,r.kind,r.record_id) after
  from fabrik.actor a cross join recs r where a.enabled)
 select jsonb_build_object(
  'from_scope_id',case when (select count(distinct scope_id) from recs)=1 then (select min(scope_id::text) from recs)::uuid end,
  'from_scope_name',case when (select count(distinct scope_id) from recs)=1 then fabrik_private.scope_name((select min(scope_id::text) from recs)::uuid) end,
  'to_scope_name',fabrik_private.scope_name(p_to),
  'records',coalesce((select jsonb_agg(jsonb_build_object('record_id',record_id,'kind',kind,'title',title) order by record_id) from recs),'[]'::jsonb),
  'outside_links',coalesce((select jsonb_agg(jsonb_build_object('record_id',o.record_id,'linked_record_id',o.linked_record_id,
     'linked_title',(select v.title from fabrik.record_version v where v.record_id=o.linked_record_id order by v.change_no desc limit 1),
     'linked_scope_name',(select fabrik_private.scope_name(x.scope_id) from fabrik.record x where x.record_id=o.linked_record_id),
     'relation',o.relation,'direction',o.direction) order by o.record_id,o.linked_record_id,o.relation,o.direction) from outside o),'[]'::jsonb),
  'refused',coalesce((select jsonb_agg(jsonb_build_object('record_id',record_id,'reason',reason) order by record_id,reason) from refused),'[]'::jsonb),
  'losing_access',coalesce((select jsonb_agg(x order by x->>'actor_id') from (select jsonb_build_object('actor_id',actor_id,'name',display_name,
     'record_ids',jsonb_agg(record_id order by record_id)) x from access where before and not after group by actor_id,display_name) q),'[]'::jsonb),
  'gaining_access',coalesce((select jsonb_agg(x order by x->>'actor_id') from (select jsonb_build_object('actor_id',actor_id,'name',display_name,
     'record_ids',jsonb_agg(record_id order by record_id)) x from access where after and not before group by actor_id,display_name) q),'[]'::jsonb))
$$;

-- A move's result, from its log rows.
create or replace function fabrik_private.move_result(p_request_id uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('request_id',p_request_id,'from_scope_id',min(m.from_scope_id::text)::uuid,'to_scope_id',min(m.to_scope_id::text)::uuid,
  'from_scope_name',fabrik_private.scope_name(min(m.from_scope_id::text)::uuid),'to_scope_name',fabrik_private.scope_name(min(m.to_scope_id::text)::uuid),
  'moved_at',min(m.moved_at),'moved_by',fabrik_private.actor_name(min(m.executor_actor_id::text)::uuid),'reason',min(m.reason),
  'records',jsonb_agg(jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id) order by m.record_id))
 from fabrik.record_move m where m.request_id=p_request_id
$$;
reset role;
revoke all on function fabrik_private.moving_records(), fabrik_private.named_scope(text), fabrik_private.named_record(text),
 fabrik_private.move_facts(uuid[],uuid), fabrik_private.move_result(uuid) from public, anon, authenticated;
grant execute on function fabrik_private.moving_records(), fabrik_private.named_scope(text), fabrik_private.named_record(text),
 fabrik_private.move_facts(uuid[],uuid), fabrik_private.move_result(uuid) to fabrik_owner, fabrik_writer, fabrik_reader;

set role fabrik_owner;
-- The move log takes a row only from move_records, for a record it is moving.
create or replace function fabrik_private.guard_record_move() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' and current_user='fabrik_owner' and new.record_id=any(fabrik_private.moving_records()) then return new; end if;
 raise exception 'Record moves are append-only; use fabrik_move_records' using errcode='23514';
end $$;
drop trigger if exists record_move_guard on fabrik.record_move;
create trigger record_move_guard before insert or update or delete on fabrik.record_move
 for each row execute function fabrik_private.guard_record_move();
drop trigger if exists record_move_immutable on fabrik.record_move;
create trigger record_move_immutable before truncate on fabrik.record_move
 for each statement execute function fabrik_private.guard_record_move();

drop policy if exists record_move_identity_read on fabrik.record_move;
create policy record_move_identity_read on fabrik.record_move for select to fabrik_identity using (true);
drop policy if exists record_move_writer_read on fabrik.record_move;
create policy record_move_writer_read on fabrik.record_move for select to fabrik_writer using (true);
drop policy if exists record_move_reader_read on fabrik.record_move;
create policy record_move_reader_read on fabrik.record_move for select to fabrik_reader
 using (fabrik_private.scope_read_for((select (fabrik_private.current_actor()).actor_id),from_scope_id,kind,record_id)
  or fabrik_private.scope_read_for((select (fabrik_private.current_actor()).actor_id),to_scope_id,kind,record_id));

-- Moves each record in p_request to its new scope and logs each move. fabrik_move_records calls it
-- after every check.
create or replace function fabrik_private.move_records(p_request jsonb, p_executor uuid, p_facts jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare ids uuid[]:=array(select (x->>'record_id')::uuid from jsonb_array_elements(p_request->'records') x order by 1);
 to_scope uuid:=(p_request->>'to_scope_id')::uuid; rid uuid;
begin
 perform 1 from fabrik.record where record_id=any(ids) for update;
 perform set_config('fabrik.moving_records',ids::text,true);
 insert into fabrik.record_move(request_id,record_id,kind,from_scope_id,to_scope_id,executor_actor_id,reason,losing_access,gaining_access)
 select (p_request->>'request_id')::uuid,r.record_id,r.kind,r.scope_id,to_scope,p_executor,p_request->>'reason',
  coalesce((select jsonb_agg(jsonb_build_object('actor_id',x->'actor_id','name',x->'name') order by x->>'actor_id')
   from jsonb_array_elements(p_facts->'losing_access') x where x->'record_ids' ? r.record_id::text),'[]'::jsonb),
  coalesce((select jsonb_agg(jsonb_build_object('actor_id',x->'actor_id','name',x->'name') order by x->>'actor_id')
   from jsonb_array_elements(p_facts->'gaining_access') x where x->'record_ids' ? r.record_id::text),'[]'::jsonb)
 from fabrik.record r where r.record_id=any(ids);
 update fabrik.record set scope_id=to_scope where record_id=any(ids);
 perform set_config('fabrik.moving_records','',true);
 return fabrik_private.move_result((p_request->>'request_id')::uuid);
end $$;
reset role;
revoke all on function fabrik_private.guard_record_move(), fabrik_private.move_records(jsonb,uuid,jsonb) from public, anon, authenticated;
grant execute on function fabrik_private.move_records(jsonb,uuid,jsonb) to fabrik_writer;

set role fabrik_reader;
-- What moving the named records to the named scope would do, as the request fabrik_move_records takes.
-- Only a person who is an administrator previews a move.
create or replace function fabrik.fabrik_preview_move(p_records text[], p_to_scope text, p_reason text default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor:=fabrik_private.read_actor(); ids uuid[]; t text; sc fabrik.scope; f jsonb;
begin
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator moves records' using errcode='42501';
 end if;
 if p_records is null or cardinality(p_records)=0 then raise exception 'Name the records to move' using errcode='22023'; end if;
 foreach t in array p_records loop ids:=ids||fabrik_private.named_record(t); end loop;
 ids:=array(select distinct x from unnest(ids) x order by 1);
 sc:=fabrik_private.named_scope(p_to_scope);
 if not sc.enabled then raise exception 'Scope unavailable: % is disabled',sc.display_name using errcode='42501'; end if;
 f:=fabrik_private.move_facts(ids,sc.scope_id);
 if f->'from_scope_id'='null'::jsonb then
  raise exception 'Every record in a move is in the same scope. These are in %',(select string_agg(distinct fabrik_private.scope_name(r.scope_id),', ')
   from fabrik.record r where r.record_id=any(ids)) using errcode='22023';
 end if;
 if (f->>'from_scope_id')::uuid=sc.scope_id then raise exception 'The records are already in %',sc.display_name using errcode='22023'; end if;
 return jsonb_build_object('operation','move','request_id',gen_random_uuid(),'from_scope_id',f->'from_scope_id','from_scope_name',f->'from_scope_name',
  'to_scope_id',sc.scope_id,'to_scope_name',f->'to_scope_name','records',f->'records','reason',p_reason,
  'outside_links',f->'outside_links','refused',f->'refused','losing_access',f->'losing_access','gaining_access',f->'gaining_access');
end $$;
reset role;

set role fabrik_writer;
-- Moves the records in a request from fabrik_preview_move, unchanged but for its reason. Refused when
-- anything the preview showed has changed.
create or replace function fabrik.fabrik_move_records(p_request jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; f jsonb; ids uuid[]; to_scope fabrik.scope; k text; m fabrik.record_move;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator moves records' using errcode='42501';
 end if;
 perform fabrik_private.require_object(p_request,array['operation','request_id','from_scope_id','from_scope_name','to_scope_id','to_scope_name',
  'records','reason','outside_links','refused','losing_access','gaining_access']);
 if p_request->>'operation' is distinct from 'move' then raise exception 'A move request has operation move' using errcode='22023'; end if;
 foreach k in array array['request_id','from_scope_id','to_scope_id'] loop
  perform fabrik_private.require_text(p_request,k,false,36,true); perform (p_request->>k)::uuid;
 end loop;
 perform fabrik_private.require_array(p_request,'records',10000);
 ids:=array(select (x->>'record_id')::uuid from jsonb_array_elements(p_request->'records') x order by 1);
 select * into m from fabrik.record_move where request_id=(p_request->>'request_id')::uuid limit 1;
 if found then
  if m.executor_actor_id<>a.actor_id or ids is distinct from array(select record_id from fabrik.record_move where request_id=m.request_id order by 1) then
   raise exception 'Move retry unavailable or different' using errcode='42501';
  end if;
  return fabrik_private.move_result(m.request_id);
 end if;
 if jsonb_typeof(p_request->'reason') is distinct from 'string' or btrim(p_request->>'reason')='' then
  raise exception 'Give the reason for the move, as p_reason when previewing it' using errcode='22023';
 end if;
 perform fabrik_private.require_text(p_request,'reason',false,4000,true);
 if cardinality(ids)=0 then raise exception 'Name the records to move' using errcode='22023'; end if;
 select * into to_scope from fabrik.scope where scope_id=(p_request->>'to_scope_id')::uuid and enabled;
 if not found then raise exception 'Scope unavailable' using errcode='42501'; end if;
 -- The records wait for the saves under way on them and on records linking to them, and hold off new ones.
 perform fabrik_private.hold_records(ids,true);
 f:=fabrik_private.move_facts(ids,to_scope.scope_id);
 if f->'from_scope_id' is distinct from p_request->'from_scope_id' or f->'records' is distinct from p_request->'records'
  or f->'outside_links' is distinct from p_request->'outside_links' or f->'refused' is distinct from p_request->'refused'
  or f->'losing_access' is distinct from p_request->'losing_access' or f->'gaining_access' is distinct from p_request->'gaining_access' then
  raise exception 'The move has changed; preview it again' using errcode='23514';
 end if;
 if (f->>'from_scope_id')::uuid=to_scope.scope_id then raise exception 'The records are already in %',to_scope.display_name using errcode='22023'; end if;
 if jsonb_array_length(f->'outside_links')>0 then
  raise exception 'A record outside the move links to or from one in it. Add it to the move, or save a version without the link' using errcode='23514';
 end if;
 if jsonb_array_length(f->'refused')>0 then raise exception 'The preview refuses the move: %',f->'refused' using errcode='23514'; end if;
 return fabrik_private.move_records(p_request,a.actor_id,f);
end $$;
reset role;

revoke create on schema fabrik_private from fabrik_identity;
revoke create on schema fabrik from fabrik_writer, fabrik_reader;
revoke all on function fabrik.fabrik_preview_move(text[],text,text), fabrik.fabrik_move_records(jsonb) from public, anon;
grant execute on function fabrik.fabrik_preview_move(text[],text,text), fabrik.fabrik_move_records(jsonb) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8f. Renaming a scope.
-- ===================================================================
-- A person who is an administrator changes a scope's name or description. Its id, code and
-- bucket stay the same, and its records, grants and files stay with it.
-- Each change to a scope's name or description: the old and new value, who changed it, when and
-- why. One row for each field changed. Append-only, written only by fabrik_private.rename_scope.
set role fabrik_owner;
create table if not exists fabrik.scope_change (
 event_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 scope_id uuid not null,
 field text not null check (field in ('display_name','description')),
 old_value text not null,
 new_value text not null,
 changed_by_actor_id uuid not null references fabrik.actor(actor_id),
 reason text not null check (length(btrim(reason)) between 1 and 4000),
 check (old_value<>new_value)
);
create index if not exists scope_change_scope_idx on fabrik.scope_change(scope_id);
create index if not exists scope_change_actor_idx on fabrik.scope_change(changed_by_actor_id);
create index if not exists scope_change_time_idx on fabrik.scope_change(at desc);
alter table fabrik.scope_change enable row level security;
revoke all on fabrik.scope_change from public;
grant select on fabrik.scope_change to fabrik_identity, fabrik_writer, fabrik_reader;

-- The scope a rename in this transaction is changing; set only by fabrik_private.rename_scope.
create or replace function fabrik_private.renaming_scope() returns uuid
language sql stable set search_path=pg_catalog as $$
 select nullif(current_setting('fabrik.renaming_scope',true),'')::uuid
$$;

-- The scope change log takes a row only from rename_scope, for the scope it is renaming.
create or replace function fabrik_private.guard_scope_change() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' and current_user='fabrik_owner' and new.scope_id=fabrik_private.renaming_scope() then return new; end if;
 raise exception 'Scope changes are append-only; use fabrik_rename_scope' using errcode='23514';
end $$;
drop trigger if exists scope_change_guard on fabrik.scope_change;
create trigger scope_change_guard before insert or update or delete on fabrik.scope_change
 for each row execute function fabrik_private.guard_scope_change();
drop trigger if exists scope_change_immutable on fabrik.scope_change;
create trigger scope_change_immutable before truncate on fabrik.scope_change
 for each statement execute function fabrik_private.guard_scope_change();

drop policy if exists scope_change_identity_read on fabrik.scope_change;
create policy scope_change_identity_read on fabrik.scope_change for select to fabrik_identity using (true);
drop policy if exists scope_change_writer_read on fabrik.scope_change;
create policy scope_change_writer_read on fabrik.scope_change for select to fabrik_writer using (true);
drop policy if exists scope_change_reader_read on fabrik.scope_change;
create policy scope_change_reader_read on fabrik.scope_change for select to fabrik_reader
 using (fabrik_private.scope_read_for((select (fabrik_private.current_actor()).actor_id),scope_id,null,null));

-- Changes the scope's name, its description, or both, and logs each field changed.
-- fabrik_rename_scope calls it after every check. A null leaves that field as it is.
create or replace function fabrik_private.rename_scope(p_scope uuid, p_display_name text, p_description text, p_executor uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare o fabrik.scope; n fabrik.scope;
begin
 select * into o from fabrik.scope where scope_id=p_scope for update;
 perform set_config('fabrik.renaming_scope',p_scope::text,true);
 update fabrik.scope set display_name=coalesce(p_display_name,display_name),description=coalesce(p_description,description)
  where scope_id=p_scope returning * into n;
 insert into fabrik.scope_change(scope_id,field,old_value,new_value,changed_by_actor_id,reason)
 select p_scope,f.field,f.old_value,f.new_value,p_executor,p_reason
 from (values ('display_name',o.display_name,n.display_name),('description',o.description,n.description)) f(field,old_value,new_value)
 where f.old_value<>f.new_value;
 perform set_config('fabrik.renaming_scope','',true);
 return jsonb_build_object('scope_id',n.scope_id,'code',n.code,'old_name',o.display_name,'name',n.display_name,
  'old_description',o.description,'description',n.description,'changed_at',clock_timestamp(),
  'changed_by',fabrik_private.actor_name(p_executor),'reason',p_reason);
end $$;
reset role;
revoke all on function fabrik_private.renaming_scope(), fabrik_private.guard_scope_change(),
 fabrik_private.rename_scope(uuid,text,text,uuid,text) from public, anon, authenticated;
grant execute on function fabrik_private.renaming_scope() to fabrik_writer, fabrik_reader;
grant execute on function fabrik_private.rename_scope(uuid,text,text,uuid,text) to fabrik_writer;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
-- Changes a scope's name, its description, or both. The scope is named by its id, code or name.
-- Its id, code and files stay the same. Only a person who is an administrator renames a scope.
create or replace function fabrik.fabrik_rename_scope(p_scope text, p_display_name text default null, p_description text default null, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; sc fabrik.scope; n text:=nullif(btrim(coalesce(p_display_name,'')),''); d text:=nullif(btrim(coalesce(p_description,'')),'');
 clash fabrik.scope;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator renames a scope' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for the change, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 sc:=fabrik_private.named_scope(p_scope);
 if n is null and d is null then raise exception 'Give the new name, as p_display_name, or the new description, as p_description' using errcode='22023'; end if;
 if length(n)>200 then raise exception 'A scope''s name is at most 200 characters' using errcode='22023'; end if;
 if length(d)>4000 then raise exception 'A scope''s description is at most 4000 characters' using errcode='22023'; end if;
 if n=sc.display_name then n:=null; end if;
 if d=sc.description then d:=null; end if;
 if n is null and d is null then raise exception 'The scope % already has that name and description',sc.display_name using errcode='22023'; end if;
 select * into clash from fabrik.scope x where x.scope_id<>sc.scope_id and lower(n) in (lower(btrim(x.display_name)),lower(x.code)) limit 1;
 if found then
  raise exception 'Another scope has the name or code "%": % (code %)',n,clash.display_name,clash.code using errcode='23505';
 end if;
 return fabrik_private.rename_scope(sc.scope_id,n,d,a.actor_id,btrim(p_reason));
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_rename_scope(text,text,text,text) from public, anon;
grant execute on function fabrik.fabrik_rename_scope(text,text,text,text) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8g. Deleting an empty scope.
-- ===================================================================
-- A person who is an administrator deletes a scope that holds no record and no file. Its grants and
-- bucket go with it. The history of its files, moves and renames stays, without a link to the scope,
-- and a version saved under one of its grants keeps that grant's id.
-- Each deleted scope: its id, code, name and description, a summary of the grants deleted with it,
-- who deleted it, when and why. Append-only, written only by fabrik_private.delete_scope.
set role fabrik_owner;
create table if not exists fabrik.scope_deletion (
 event_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 scope_id uuid not null,
 code text not null,
 display_name text not null,
 description text not null,
 grants_removed jsonb not null check (jsonb_typeof(grants_removed)='array'),
 deleted_by_actor_id uuid not null references fabrik.actor(actor_id),
 reason text not null check (length(btrim(reason)) between 1 and 4000)
);
create index if not exists scope_deletion_actor_idx on fabrik.scope_deletion(deleted_by_actor_id);
create index if not exists scope_deletion_time_idx on fabrik.scope_deletion(at desc);
alter table fabrik.scope_deletion enable row level security;
revoke all on fabrik.scope_deletion from public;
grant select on fabrik.scope_deletion to fabrik_identity, fabrik_writer, fabrik_reader;

-- The scope a deletion in this transaction is deleting; set only by fabrik_private.delete_scope.
create or replace function fabrik_private.deleting_scope() returns uuid
language sql stable set search_path=pg_catalog as $$
 select nullif(current_setting('fabrik.deleting_scope',true),'')::uuid
$$;

-- The scope deletion log takes a row only from delete_scope, for the scope it is deleting.
create or replace function fabrik_private.guard_scope_deletion() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' and current_user='fabrik_owner' and new.scope_id=fabrik_private.deleting_scope() then return new; end if;
 raise exception 'Scope deletions are append-only; use fabrik_delete_scope' using errcode='23514';
end $$;
drop trigger if exists scope_deletion_guard on fabrik.scope_deletion;
create trigger scope_deletion_guard before insert or update or delete on fabrik.scope_deletion
 for each row execute function fabrik_private.guard_scope_deletion();
drop trigger if exists scope_deletion_immutable on fabrik.scope_deletion;
create trigger scope_deletion_immutable before truncate on fabrik.scope_deletion
 for each statement execute function fabrik_private.guard_scope_deletion();

drop policy if exists scope_deletion_identity_read on fabrik.scope_deletion;
create policy scope_deletion_identity_read on fabrik.scope_deletion for select to fabrik_identity using (true);
drop policy if exists scope_deletion_writer_read on fabrik.scope_deletion;
create policy scope_deletion_writer_read on fabrik.scope_deletion for select to fabrik_writer using (true);
drop policy if exists scope_deletion_reader_read on fabrik.scope_deletion;
create policy scope_deletion_reader_read on fabrik.scope_deletion for select to fabrik_reader
 using ((select (fabrik_private.current_actor()).authority_class)='administrator');
reset role;

-- Deletes the empty bucket of a deleted scope. Owned by postgres, which may write storage.buckets;
-- fabrik_owner may not. Storage refuses a direct delete unless storage.allow_delete_query is true.
create or replace function fabrik_storage.delete_scope_bucket(p_code text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare n bigint;
begin
 select count(*) into n from storage.objects where bucket_id=p_code;
 if n>0 then raise exception 'The scope holds % files; delete them first',n using errcode='23503'; end if;
 perform set_config('storage.allow_delete_query','true',true);
 delete from storage.buckets where id=p_code;
 perform set_config('storage.allow_delete_query','false',true);
end $$;
revoke all on function fabrik_storage.delete_scope_bucket(text) from public, anon, authenticated;
grant execute on function fabrik_storage.delete_scope_bucket(text) to fabrik_owner;

set role fabrik_owner;
-- Deletes an empty scope, its grants and its bucket, and logs it. fabrik_delete_scope calls it after
-- every check except the scope's emptiness, which it checks here under the scope's lock.
create or replace function fabrik_private.delete_scope(p_scope uuid, p_executor uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s fabrik.scope; n bigint; k bigint; g jsonb;
begin
 select * into s from fabrik.scope where scope_id=p_scope for update;
 select count(*), count(*) filter (where deleted_at is not null) into n, k from fabrik.record where scope_id=p_scope;
 if n>0 then
  raise exception 'The scope % holds % records, % of them deleted; a scope is deleted only when it holds none',s.display_name,n,k using errcode='23503';
 end if;
 select coalesce(jsonb_agg(jsonb_build_object('authorisation_id',z.authorisation_id,'mode',z.mode,
   'executor',fabrik_private.actor_name(z.executor_actor_id),'accountable_human',fabrik_private.actor_name(z.accountable_human_id),
   'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds,'issued_at',z.issued_at,'revoked_at',z.revoked_at) order by z.issued_at,z.authorisation_id),'[]'::jsonb)
  into g from fabrik.authorisation z where z.scope_id=p_scope;
 perform set_config('fabrik.deleting_scope',p_scope::text,true);
 insert into fabrik.scope_deletion(scope_id,code,display_name,description,grants_removed,deleted_by_actor_id,reason)
 values (s.scope_id,s.code,s.display_name,s.description,g,p_executor,p_reason);
 delete from fabrik.authorisation where scope_id=p_scope;
 perform fabrik_storage.delete_scope_bucket(s.code);
 delete from fabrik.scope where scope_id=p_scope;
 perform set_config('fabrik.deleting_scope','',true);
 return jsonb_build_object('scope_id',s.scope_id,'code',s.code,'name',s.display_name,'description',s.description,
  'grants_removed',jsonb_array_length(g),'deleted_at',clock_timestamp(),
  'deleted_by',fabrik_private.actor_name(p_executor),'reason',p_reason);
end $$;
reset role;
revoke all on function fabrik_private.deleting_scope(), fabrik_private.guard_scope_deletion(),
 fabrik_private.delete_scope(uuid,uuid,text) from public, anon, authenticated;
grant execute on function fabrik_private.deleting_scope() to fabrik_writer, fabrik_reader;
grant execute on function fabrik_private.delete_scope(uuid,uuid,text) to fabrik_writer;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
-- Deletes a scope that holds no record and no file, with its grants and bucket. The scope is named
-- by its id, code or name. Only a person who is an administrator deletes a scope.
create or replace function fabrik.fabrik_delete_scope(p_scope text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; sc fabrik.scope;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator deletes a scope' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for the deletion, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 sc:=fabrik_private.named_scope(p_scope);
 if sc.code in ('general','routines','reference','administration') then
  raise exception 'The scope % is part of fabrik''s setup and is not deleted',sc.display_name using errcode='42501';
 end if;
 return fabrik_private.delete_scope(sc.scope_id,a.actor_id,btrim(p_reason));
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_delete_scope(text,text) from public, anon;
grant execute on function fabrik.fabrik_delete_scope(text,text) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8n. Activity owners.
-- ===================================================================
-- Every activity has one owner, the person accountable for it: an enabled person who can read
-- activities in its scope. A save names the owner by actor id, and fabrik writes the owner's name.
grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
-- Whether p_owner may own the activity p_record in p_scope: an enabled person who can read it. A
-- record not saved yet will be the saver's own, so a person whose read covers only their own
-- records may own it when they answer for the saver.
create or replace function fabrik_private.owner_ok(p_owner uuid, p_scope uuid, p_record uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select p_owner is not null
  and exists(select 1 from fabrik.actor x where x.actor_id=p_owner and x.actor_kind='human' and x.enabled)
  and (fabrik_private.scope_read_for(p_owner,p_scope,'activity',p_record)
   or (not exists(select 1 from fabrik.record r where r.record_id=p_record)
    and p_owner=(fabrik_private.current_actor()).accountable_human_id
    and exists(select 1 from fabrik.scope s join fabrik.authorisation z on z.scope_id=s.scope_id
     where s.scope_id=p_scope and s.enabled and z.executor_actor_id=p_owner and z.own_records and z.mode='standing_permission'
      and 'read'=any(z.allowed_actions) and 'activity'=any(z.record_kinds) and fabrik_private.authority_live(z.authorisation_id))))
$$;
-- A save request as its payload is stored: an activity's owner_label set to the owner's name, and a glossary term
-- saved under a new name with its old name added to its other names, unless it's there already. A rename that would
-- give a term more than 20 other names is refused. A save hashes the request as sent, and stores this payload.
create or replace function fabrik_private.with_owner_label(p jsonb) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare old text; t text; names jsonb;
begin
 if p->>'kind'='model' and p->'payload'->>'source_version'='fabrik_save_term'
    and jsonb_typeof(p->'payload'->'graph'->'nodes'->0->'attributes') is not distinct from 'object' then
  t:=p->'payload'->'graph'->'nodes'->0->'attributes'->>'term';
  select v.payload->'graph'->'nodes'->0->'attributes'->>'term' into old from fabrik.record_version v
  where v.record_id=(p->>'record_id')::uuid and v.payload->>'source_version'='fabrik_save_term' order by v.change_no desc limit 1;
  names:=case when jsonb_typeof(p->'payload'->'graph'->'nodes'->0->'attributes'->'other_names')='array'
   then p->'payload'->'graph'->'nodes'->0->'attributes'->'other_names' else '[]'::jsonb end;
  if nullif(btrim(old),'') is not null and lower(btrim(old)) is distinct from lower(btrim(coalesce(t,'')))
     and not exists (select 1 from jsonb_array_elements_text(names) o where lower(btrim(o))=lower(btrim(old))) then
   if jsonb_array_length(names)>=20 then
    raise exception '"%" keeps its old name "%" among its other names, and a term has at most 20. Take one out first', btrim(t), btrim(old)
     using errcode='22023';
   end if;
   p:=jsonb_set(p,'{payload,graph,nodes,0,attributes,other_names}',names||to_jsonb(btrim(old)));
  end if;
  return p;
 end if;
 if p->>'kind' is distinct from 'activity' or jsonb_typeof(p->'payload') is distinct from 'object' then
  return p;
 end if;
 if coalesce(p->'payload'->>'owner_actor_id','') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
  p:=jsonb_set(p,'{payload,owner_label}',to_jsonb(fabrik_private.actor_name((p->'payload'->>'owner_actor_id')::uuid)));
 end if;
 return p;
end $$;
revoke all on function fabrik_private.owner_ok(uuid,uuid,uuid), fabrik_private.with_owner_label(jsonb) from public, anon, authenticated;
grant execute on function fabrik_private.owner_ok(uuid,uuid,uuid), fabrik_private.with_owner_label(jsonb) to fabrik_owner, fabrik_writer, fabrik_reader;
reset role;
revoke create on schema fabrik_private from fabrik_identity;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- The activities in a scope the caller may read whose latest version has no owner, or an owner who
-- is not an enabled person who can read activities in the scope. An actor who cannot read the
-- scope gets none.
create or replace function fabrik.fabrik_find_unowned(p_scope_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 if p_scope_id is null or not fabrik_private.can_read_scope(p_scope_id) then return jsonb_build_object('items','[]'::jsonb); end if;
 return jsonb_build_object('items',coalesce((select jsonb_agg(jsonb_build_object('record_id',l.record_id,'index',l.payload->>'index','title',l.title,
   'activity_kind',l.payload->>'activity_kind','owner_actor_id',l.payload->>'owner_actor_id','owner_label',l.payload->>'owner_label')
   order by l.payload->>'index' nulls last,l.title,l.record_id)
  from (select distinct on(v.record_id) v.* from fabrik.record_version v join fabrik.record r using(record_id)
   where r.kind='activity' and r.scope_id=p_scope_id and r.deleted_at is null and r.record_id in (select fabrik_private.readable_records())
   order by v.record_id,v.change_no desc) l
  where not fabrik_private.owner_ok(case when coalesce(l.payload->>'owner_actor_id','') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then (l.payload->>'owner_actor_id')::uuid end,
   p_scope_id,l.record_id)),'[]'::jsonb));
end $$;

-- An activity's owner, found by words of their name among the people who can read its scope.
create or replace function fabrik.fabrik_set_owner(p_record text, p_person text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record); r jsonb:=fabrik_task.latest(rid); s uuid:=(r->'version'->>'scope_id')::uuid; people jsonb; who jsonb;
begin
 if fabrik_task.kind(r->'version'->'payload') is distinct from 'activity' then raise exception 'Only an activity has an owner' using errcode='22023'; end if;
 if btrim(coalesce(p_person,''))='' then raise exception 'Name the person who owns the activity' using errcode='22023'; end if;
 people:=fabrik.fabrik_find_people(s,p_person)->'items';
 if jsonb_array_length(people)>1 then
  select coalesce(jsonb_agg(x),'[]'::jsonb) into who from jsonb_array_elements(people) x where lower(x->>'display_name')=lower(btrim(p_person));
  if jsonb_array_length(who)=1 then people:=who; end if;
 end if;
 if jsonb_array_length(people)=0 then
  raise exception 'No person who can read % has a name with "%". An administrator can give them read in the scope',fabrik_task.scope_name(s),p_person using errcode='22023';
 end if;
 if jsonb_array_length(people)>1 then
  raise exception 'More than one person fits "%": %',p_person,(select string_agg(x->>'display_name',', ') from jsonb_array_elements(people) x) using errcode='22023';
 end if;
 return fabrik_task.change(rid,p_reason,jsonb_build_object('owner_actor_id',people->0->'actor_id'),null,null,p_preview);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_find_unowned(uuid), fabrik.fabrik_set_owner(text,text,text,boolean) from public, anon;
grant execute on function fabrik.fabrik_find_unowned(uuid), fabrik.fabrik_set_owner(text,text,text,boolean) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8p. Graph retrieval in file search.
-- ===================================================================
-- The graph's entity types are the glossary's classes, and its relation names the glossary's
-- relationships, so each fact links up under one name.
-- The chunks of a scope's files whose graph no agent has saved yet, for the caller's agent to read
-- and extract, with the glossary's classes and relationships to extract them with. Needs read in
-- the scope. Owned by postgres, which owns file search: the scope's bucket is checked here with
-- fabrik's storage rules, and file search lists its chunks.
create or replace function fabrik.fabrik_get_unextracted(p_scope text, p_limit integer default 20) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare sc fabrik.scope;
begin
 perform fabrik_private.read_actor();
 begin
  sc:=fabrik_private.named_scope(p_scope);
 exception when insufficient_privilege then sc:=null;
 end;
 if sc.code is null or sc.code not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Scope unavailable: no scope has the id, code or name "%"',p_scope using errcode='42501';
 end if;
 if to_regprocedure('file_search.unextracted(text,integer)') is null then
  raise exception 'File search''s graph is not set up yet: ask the administrator to run file-search.sql' using errcode='55000';
 end if;
 return jsonb_build_object('scope',sc.display_name,'code',sc.code,
  'classes',(select coalesce(jsonb_agg(term order by lower(term)),'[]'::jsonb) from fabrik.glossary_term where kind='class'),
  'relationships',(select coalesce(jsonb_agg(jsonb_build_object('relationship',term,'from_class',from_class,'to_class',to_class) order by lower(term)),'[]'::jsonb)
   from fabrik.glossary_term where kind='relationship'))||file_search.unextracted(sc.code,p_limit);
end $$;

-- Saves the entities and relations the caller's agent read in one chunk, once. Needs read and
-- create in the chunk's scope. Each entity's type is a glossary class, named in any case, and is
-- saved as the glossary names it. Each relation names a glossary relationship, as relationship,
-- from an entity of its from class to one of its to class, and keeps the relationship's name among
-- its keywords. Each entity merges by its normalised name and type, and the save names the caller
-- as the actor who saved it. With p_replace, the actor who saved the chunk's extraction, or an
-- administrator, replaces it.
create or replace function fabrik.fabrik_save_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb default '[]', p_replace boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text; saver uuid; x jsonb; cls text; rel fabrik.glossary_term; types jsonb:='{}'::jsonb;
 ents jsonb:='[]'::jsonb; rels jsonb:='[]'::jsonb; src text; tgt text;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.save_extraction(uuid,jsonb,jsonb,uuid,text,boolean)') is null then
  raise exception 'File search''s graph is not set up yet: ask the administrator to run file-search.sql' using errcode='55000';
 end if;
 select v.bucket_id into b from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id where c.chunk_id=p_chunk;
 if b is null or not exists(select 1 from fabrik.scope where code=b) or b not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Chunk unavailable: no chunk with the id "%" in a scope you may read',p_chunk using errcode='42501';
 end if;
 if b not in (select fabrik_storage.usable_buckets('create')) then
  raise exception 'Saving a chunk''s entities and relations needs create permission in its scope' using errcode='42501';
 end if;
 if coalesce(p_replace,false) then
  select x.saved_by into saver from file_search.chunk_extraction x where x.chunk_id=p_chunk;
  if saver is not null and saver<>a.actor_id and a.authority_class<>'administrator' then
   raise exception 'Only the actor who saved this chunk''s entities and relations, or an administrator, may replace them: %',fabrik_private.actor_name(saver) using errcode='42501';
  end if;
 end if;
 if jsonb_typeof(coalesce(p_entities,'[]'::jsonb))<>'array' or jsonb_typeof(coalesce(p_relations,'[]'::jsonb))<>'array' then
  raise exception 'Entities and relations are each a list' using errcode='22023';
 end if;
 for x in select value from jsonb_array_elements(coalesce(p_entities,'[]'::jsonb)) loop
  cls:=(select g.term from fabrik.glossary_term g where g.kind='class' and lower(g.term)=lower(btrim(coalesce(x->>'type',''))));
  if cls is null then
   raise exception 'The entity "%" has the type "%", which is not a class in the glossary. An entity''s type is one of the classes fabrik_get_unextracted lists',
    x->>'name',coalesce(x->>'type','') using errcode='23514';
  end if;
  ents:=ents||jsonb_build_array(x||jsonb_build_object('type',cls));
  types:=types||jsonb_build_object(file_search.graph_key(x->>'name'),cls);
 end loop;
 for x in select value from jsonb_array_elements(coalesce(p_relations,'[]'::jsonb)) loop
  select g.* into rel from fabrik.glossary_term g where g.kind='relationship' and lower(g.term)=lower(btrim(coalesce(x->>'relationship','')));
  if rel.term is null then
   raise exception 'The relation from "%" to "%" names "%", which is not a relationship in the glossary. A relation names one of the relationships fabrik_get_unextracted lists',
    x->>'source',x->>'target',coalesce(x->>'relationship','') using errcode='23514';
  end if;
  src:=types->>file_search.graph_key(x->>'source'); tgt:=types->>file_search.graph_key(x->>'target');
  if src is not null and tgt is not null and (src<>rel.from_class or tgt<>rel.to_class) then
   raise exception 'The relationship "%" goes from a % to a %, and "%" is a % and "%" a %',rel.term,rel.from_class,rel.to_class,
    x->>'source',src,x->>'target',tgt using errcode='23514';
  end if;
  rels:=rels||jsonb_build_array(x||jsonb_build_object('keywords',jsonb_build_array(rel.term)||case jsonb_typeof(x->'keywords') when 'array' then x->'keywords'
   when 'string' then to_jsonb(string_to_array(x->>'keywords',',')) else '[]'::jsonb end));
 end loop;
 return file_search.save_extraction(p_chunk,ents,rels,a.actor_id,a.display_name,coalesce(p_replace,false));
end $$;
revoke all on function fabrik.fabrik_get_unextracted(text,integer), fabrik.fabrik_save_extraction(uuid,jsonb,jsonb,boolean) from public, anon;
grant execute on function fabrik.fabrik_get_unextracted(text,integer), fabrik.fabrik_save_extraction(uuid,jsonb,jsonb,boolean) to authenticated;
notify pgrst, 'reload schema';


-- ===================================================================
-- 8q. Links through a change of state.
-- ===================================================================
-- A supports link from evidence to a version of a record still counts for the record's later
-- versions whose only changes are its state, its assignee or its completion note. The completion
-- check and the progress read take it so, and an agent links evidence once.
grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
-- A version's payload without the fields a change of state alters, and without the owner's name,
-- which fabrik sets from the owner at each save and a rename changes.
create or replace function fabrik_private.without_state(p_payload jsonb) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 select p_payload-array['state','assignee_actor_id','completion_note','owner_label']
$$;
-- Each evidence record, not deleted, whose latest version within the cutoff links supports to a
-- version of p_record with the given title and the same payload apart from its state, and that
-- version of the evidence. A null cutoff reads every change.
create or replace function fabrik_private.evidence_through_state(p_record uuid, p_title text, p_payload jsonb, p_cutoff bigint)
returns table(record_id uuid, version_id uuid)
language sql stable security definer set search_path=pg_catalog as $$
 select distinct ev.record_id,ev.version_id
 from fabrik.record_version tv
 join fabrik.version_link vl on vl.target_version_id=tv.version_id and vl.relation='supports'
 join fabrik.record_version ev on ev.version_id=vl.source_version_id
 join fabrik.record er on er.record_id=ev.record_id and er.kind='evidence' and er.deleted_at is null
 where tv.record_id=p_record and (p_cutoff is null or tv.change_no<=p_cutoff) and tv.title=p_title
  and fabrik_private.without_state(tv.payload)=fabrik_private.without_state(p_payload)
  and ev.change_no=(select max(x.change_no) from fabrik.record_version x where x.record_id=ev.record_id and (p_cutoff is null or x.change_no<=p_cutoff))
$$;
revoke all on function fabrik_private.without_state(jsonb), fabrik_private.evidence_through_state(uuid,text,jsonb,bigint) from public, anon, authenticated;
grant execute on function fabrik_private.without_state(jsonb), fabrik_private.evidence_through_state(uuid,text,jsonb,bigint) to fabrik_owner, fabrik_writer, fabrik_reader;
reset role;
revoke create on schema fabrik_private from fabrik_identity;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8r. Fast permission checks.
-- ===================================================================
-- An actor's live read grants are found once, as a set. Each read finds the actor's readable
-- records once, from them; the audit log passes its dates into that check, and a scope's
-- unowned activities their scope. A save's checks read without per-row
-- security, and still check the record and each link target against the actor's grants. Who may
-- read and save is unchanged.

-- Each standing permission an actor holds, by executor and scope.
set role fabrik_owner;
create index if not exists authorisation_standing_idx on fabrik.authorisation(executor_actor_id,scope_id)
 where mode='standing_permission' and revoked_at is null;
reset role;

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
-- The actor's live read grants: each scope, with its record kinds and record, or null for every
-- one, and whether the grant is limited to the actor's own records. An administrator has every
-- scope. An actor that is not enabled, or answers to no enabled person, has none.
create or replace function fabrik_private.read_grants(p_actor uuid)
returns table(actor_id uuid, scope_id uuid, record_kinds text[], record_id uuid, own_records boolean)
language sql stable security definer set search_path=pg_catalog rows 20 as $$
 select a.actor_id,s.scope_id,null::text[],null::uuid,false
 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id cross join fabrik.scope s
 where a.actor_id=p_actor and a.enabled and h.enabled and h.actor_kind='human' and a.authority_class='administrator'
 union all
 select a.actor_id,z.scope_id,z.record_kinds,z.record_id,z.own_records
 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
 join fabrik.authorisation z on z.executor_actor_id=a.actor_id and z.accountable_human_id=h.actor_id
  and z.mode='standing_permission' and z.revoked_at is null and 'read'=any(z.allowed_actions)
  and (z.expires_at is null or z.expires_at>clock_timestamp())
 join fabrik.scope s on s.scope_id=z.scope_id and s.enabled
 join fabrik.actor i on i.actor_id=z.issued_by_actor_id and i.enabled and i.authority_class='administrator'
 join fabrik.actor ih on ih.actor_id=i.accountable_human_id and ih.enabled and ih.actor_kind='human'
 where a.actor_id=p_actor and a.enabled and h.enabled and h.actor_kind='human' and a.authority_class<>'administrator'
$$;

-- The current actor's live read grants.
create or replace function fabrik_private.read_grants()
returns table(actor_id uuid, scope_id uuid, record_kinds text[], record_id uuid, own_records boolean)
language sql stable security definer set search_path=pg_catalog rows 20 as $$
 select * from fabrik_private.read_grants((fabrik_private.current_actor()).actor_id)
$$;

-- Whether the actor may read a record of the kind in the scope, or the scope as a whole when the
-- record is null. A grant limited to the actor's own records is checked against the record only.
create or replace function fabrik_private.scope_read_for(p_actor uuid, p_scope uuid, p_kind text, p_record uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik_private.read_grants(p_actor) g where g.scope_id=p_scope
  and (p_kind is null or g.record_kinds is null or p_kind=any(g.record_kinds))
  and (g.record_id is null or g.record_id=p_record)
  and case when g.own_records then p_record is not null and fabrik_private.is_own_record(p_actor,p_record) else true end)
$$;

-- Whether the current actor can read the scope as a whole. A grant limited to the actor's own
-- records does not make the scope readable as a whole.
create or replace function fabrik_private.can_read_scope(p_scope uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik_private.read_grants() g where g.scope_id=p_scope and not g.own_records)
$$;

-- Whether the current actor can see that the scope exists: any live read grant, limited or not.
create or replace function fabrik_private.can_see_scope(p_scope uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik_private.read_grants() g where g.scope_id=p_scope)
$$;

-- Every record is_own_record(p_actor, record) is true for, found as a set: each record whose creator
-- answers to the same person as the actor.
create or replace function fabrik_private.own_records_of(p_actor uuid) returns setof uuid
language sql stable security definer set search_path=pg_catalog rows 200 as $$
 select r.record_id from fabrik.actor x join fabrik.actor c on c.accountable_human_id=x.accountable_human_id
  join fabrik.record r on r.created_by=c.actor_id
 where x.actor_id=p_actor
$$;

-- The records the current actor may read, as can_read_record checks each, found as a set. Each
-- argument that is not null narrows them: the scope, the kind, words that all appear in one of the
-- record's titles, in any case, and a version saved from p_from until p_to. A grant limited to the
-- actor's own records reads them from own_records_of, once for each read.
create or replace function fabrik_private.readable_records(p_scope uuid, p_kind text, p_title text, p_from timestamptz, p_to timestamptz)
returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 with g as materialized (select * from fabrik_private.read_grants()),
 o as materialized (select fabrik_private.own_records_of(a.actor_id) record_id from (select distinct g.actor_id from g where g.own_records) a),
 w as materialized (select replace(replace(replace(x,'\','\\'),'%','\%'),'_','\_') w from regexp_split_to_table(btrim(coalesce(p_title,'')),'\s+') x where x<>'')
 select r.record_id from fabrik.record r
 where (p_scope is null or r.scope_id=p_scope) and (p_kind is null or r.kind=p_kind)
  and (not exists(select 1 from w) or exists(select 1 from fabrik.record_version v where v.record_id=r.record_id
   and not exists(select 1 from w where v.title not ilike '%'||w.w||'%')))
  and (p_from is null or exists(select 1 from fabrik.record_version v where v.record_id=r.record_id and v.recorded_at>=p_from and v.recorded_at<p_to))
  and exists(select 1 from g where g.scope_id=r.scope_id and (g.record_kinds is null or r.kind=any(g.record_kinds))
   and (g.record_id is null or g.record_id=r.record_id)
   and case when g.own_records then r.record_id in (select o.record_id from o) else true end)
$$;

-- The records the current actor may read.
create or replace function fabrik_private.readable_records() returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik_private.readable_records(null,null,null,null,null)
$$;

-- The versions saved from p_from until p_to whose record the current actor may read, with each
-- record's kind and scope. Only the records with a version in the period are checked.
create or replace function fabrik_private.audit_versions(p_from timestamptz, p_to timestamptz)
returns table(recorded_at timestamptz, version_id uuid, record_id uuid, title text, change_reason text, executor_actor_id uuid,
 version_number integer, authorisation_id uuid, accountable_human_id uuid, kind text, scope_id uuid)
language sql stable security definer set search_path=pg_catalog as $$
 select v.recorded_at,v.version_id,v.record_id,v.title,v.change_reason,v.executor_actor_id,v.version_number,v.authorisation_id,v.accountable_human_id,r.kind,r.scope_id
 from fabrik.record_version v join fabrik.record r on r.record_id=v.record_id
 where v.recorded_at>=p_from and v.recorded_at<p_to and r.record_id in (select fabrik_private.readable_records(null,null,null,p_from,p_to))
$$;

-- The records a save request links to, read without per-row security, for hold_records.
create or replace function fabrik_private.link_targets(p_request jsonb) returns uuid[]
language sql stable security definer set search_path=pg_catalog as $$
 select array(select tv.record_id from fabrik.record_version tv
  where tv.version_id in (select (lnk->>'target_version_id')::uuid from jsonb_array_elements(p_request->'links') lnk))
$$;

-- Whether a link from p_source to p_target is in one scope and the current actor reads both
-- records. Each record is checked once.
create or replace function fabrik_private.can_link(p_source uuid,p_target uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.record_version sv join fabrik.record sr on sr.record_id=sv.record_id
  join fabrik.record_version tv on tv.version_id=p_target join fabrik.record tr on tr.record_id=tv.record_id
  where sv.version_id=p_source and sr.scope_id=tr.scope_id)
 and fabrik_private.can_read_record((select record_id from fabrik.record_version where version_id=p_source))
 and fabrik_private.can_read_record((select record_id from fabrik.record_version where version_id=p_target))
$$;

revoke all on function fabrik_private.read_grants(uuid), fabrik_private.read_grants(),
 fabrik_private.readable_records(uuid,text,text,timestamptz,timestamptz), fabrik_private.link_targets(jsonb) from public, anon, authenticated;
grant execute on function fabrik_private.read_grants(uuid), fabrik_private.read_grants() to fabrik_owner, fabrik_writer, fabrik_reader;
grant execute on function fabrik_private.readable_records(uuid,text,text,timestamptz,timestamptz) to fabrik_owner, fabrik_reader;
revoke all on function fabrik_private.own_records_of(uuid) from public, anon, authenticated;
grant execute on function fabrik_private.own_records_of(uuid) to fabrik_owner, fabrik_writer, fabrik_reader;
grant execute on function fabrik_private.link_targets(jsonb) to fabrik_writer;

reset role;

-- check_version reads as fabrik_identity and calls what validate_version calls.
grant execute on function fabrik_private.validate_shape(jsonb), fabrik_private.require_object(jsonb,text[],text[]),
 fabrik_private.require_text(jsonb,text,boolean,integer,boolean), fabrik_private.require_array(jsonb,text,integer),
 fabrik_private.iso_time(jsonb,text), fabrik_private.validate_reference(text,text),
 fabrik_private.owner_ok(uuid,uuid,uuid), fabrik_private.with_owner_label(jsonb), fabrik_private.evidence_through_state(uuid,text,jsonb,bigint) to fabrik_identity;
set role fabrik_identity;
-- A save request's checks, run as fabrik_identity, without per-row security. Each check of the
-- record and each link target against the actor's grants stays.
CREATE OR REPLACE FUNCTION fabrik_private.check_version(p jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare oldv fabrik.record_version; b jsonb:=p->'payload'; link_item jsonb; target_row record; rid uuid:=(p->>'record_id')::uuid;
 actions text[]; oldstate text; newstate text; k text; added uuid[]; problems text[];
begin
 perform fabrik_private.validate_shape(p);
 perform fabrik_private.assert_request_scope(p,(fabrik_private.current_actor()).actor_id);
 select * into oldv from fabrik.record_version where record_id=rid order by change_no desc limit 1;
 -- A save from an older version is refused before its checks. save_version checks again just before it
 -- writes, after every lock a save waits for.
 if oldv.version_id is distinct from (p->>'expected_previous_version_id')::uuid then
  raise exception 'This record was changed by another save. Read it again, then save again.' using errcode='40001';
 end if;
 if oldv.version_id is null then
  if exists(select 1 from fabrik.record where record_id=rid) then raise exception 'Record has no saved version' using errcode='23514'; end if;
  actions:=array['create'];
 else
  if (select kind from fabrik.record where record_id=rid)<>p->>'kind' then raise exception 'Record kind is fixed' using errcode='23514'; end if;
  actions:=array['edit'];
 end if;
 if p->>'kind'='activity' then
  newstate:=b->>'state'; oldstate:=fabrik_private.activity_state(oldv.payload->>'state');
  if oldv.version_id is null and newstate<>'pending' then raise exception 'New activity starts pending' using errcode='23514'; end if;
  if oldv.version_id is not null then
   -- The baseline may change, in any state, and the version's reason says why.
   if b->>'activity_kind'<>oldv.payload->>'activity_kind' then raise exception 'Activity kind is fixed' using errcode='23514'; end if;
   if oldstate<>newstate then
    if not ((oldstate='pending' and newstate in ('in_progress','cancelled')) or (oldstate='in_progress' and newstate in ('paused','completed','cancelled')) or
      (oldstate='paused' and newstate in ('in_progress','cancelled')) or (oldstate='completed' and newstate='in_progress')) then
     raise exception 'Invalid activity state transition' using errcode='23514';
    end if;
    actions:=actions||case when newstate='in_progress' and oldstate='completed' then 'reopen' when newstate='in_progress' then 'start'
      when newstate='paused' then 'hold' when newstate='completed' then 'complete' else 'cancel' end;
   end if;
   if oldstate='completed' and b->'completion_requirements' is distinct from oldv.payload->'completion_requirements' and newstate<>'in_progress' then
    raise exception 'Changed completion requirements must reopen the activity' using errcode='23514';
   end if;
  end if;
  -- A new assignee is an enabled person who can read activities in the scope.
  if b->>'assignee_actor_id' is not null and b->'assignee_actor_id' is distinct from oldv.payload->'assignee_actor_id' and (
    not exists(select 1 from fabrik.actor x where x.actor_id=(b->>'assignee_actor_id')::uuid and x.actor_kind='human' and x.enabled)
    or not fabrik_private.scope_read_for((b->>'assignee_actor_id')::uuid,(p->>'scope_id')::uuid,'activity',rid)) then
   raise exception 'Assignee is not a person who can read this scope' using errcode='23514';
  end if;
  -- Every activity's owner is an enabled person who can read activities in the scope.
  if not fabrik_private.owner_ok((b->>'owner_actor_id')::uuid,(p->>'scope_id')::uuid,rid) then
   raise exception 'Owner is not a person who can read this scope' using errcode='23514';
  end if;
  if exists(select 1 from jsonb_array_elements(b->'blockers') n join fabrik.record_version v on v.record_id=rid
    cross join lateral jsonb_array_elements(v.payload->'blockers') prev
    where n->>'blocker_id'=prev->>'blocker_id' and n->>'description'<>prev->>'description') then
   raise exception 'Blocker IDs cannot be reused for different descriptions' using errcode='23514';
  end if;
  -- Supporting evidence: a supports link from this version to evidence, or from evidence to a version
  -- of this record that differs from this one only in its state.
  if newstate='completed' and (length(btrim(b->>'completion_requirements'))=0 or length(btrim(b->>'completion_note'))=0 or jsonb_array_length(b->'blockers')<>0 or
    (not exists(select 1 from jsonb_array_elements(p->'links') z join fabrik.record_version v on v.version_id=(z->>'target_version_id')::uuid
      join fabrik.record r on r.record_id=v.record_id where z->>'relation'='supports' and r.kind='evidence')
     and not exists(select 1 from fabrik_private.evidence_through_state(rid,p->>'title',fabrik_private.with_owner_label(p)->'payload',null)))) then
   raise exception 'Completion requires requirements, note, no blockers and supporting evidence' using errcode='23514';
  end if;
 elsif p->>'kind'='decision' then
  if (oldv.version_id is null and b->>'decision'<>'') or (oldv.version_id is not null and b->'decision' is distinct from oldv.payload->'decision') then actions:=actions||'decide'::text; end if;
 end if;
 for link_item in select value from jsonb_array_elements(p->'links') loop
  select v.*,r.kind,r.scope_id into target_row from fabrik.record_version v join fabrik.record r using(record_id) where v.version_id=(link_item->>'target_version_id')::uuid;
  if not found or target_row.scope_id<>(p->>'scope_id')::uuid or not fabrik_private.can_read_record(target_row.record_id) then raise exception 'Link target unavailable' using errcode='42501'; end if;
  if link_item->>'relation' in ('parent','depends_on') then
   if p->>'kind'<>'activity' or target_row.kind<>'activity' or target_row.record_id=rid then raise exception 'Invalid activity link' using errcode='23514'; end if;
   if link_item->>'relation'='parent' and target_row.payload->>'activity_kind'<>'plan' then raise exception 'Parent must be a plan' using errcode='23514'; end if;
  end if;
 end loop;
 select z->>'relation' into k from jsonb_array_elements(p->'links') z join fabrik.relation_type rt on rt.code=z->>'relation'
  where rt.single_parent group by 1 having count(*)>1 limit 1;
 if k is not null then raise exception 'Only one % is allowed',k using errcode='23514'; end if;
 -- A link that adds a target record can close a loop: walk from each added target.
 foreach k in array array['depends_on','parent'] loop
  added:=array(select distinct t.record_id from jsonb_array_elements(p->'links') z join fabrik.record_version t on t.version_id=(z->>'target_version_id')::uuid
   where z->>'relation'=k and t.record_id not in (select pt.record_id from fabrik.version_link pl join fabrik.record_version pt on pt.version_id=pl.target_version_id
    where pl.source_version_id=oldv.version_id and pl.relation=k));
  if cardinality(added)>0 then
   -- Saves that add a parent or a dependency wait for each other, so two of them never close a loop together.
   perform pg_advisory_xact_lock(19483,31002);
   if fabrik_private.activity_loop(rid,k,added) then raise exception 'Circular activity relationship' using errcode='23514'; end if;
  end if;
 end loop;
 -- No activity finishes before what it contains or waits on.
 if p->>'kind'='activity' then
  -- Only a save that changes a finish, a task type, a parent or a dependency can break the order.
  -- Those saves wait for each other, so two of them never break it together.
  if oldv.version_id is null or coalesce(b->>'forecast_finish_at',b->>'baseline_finish_at')::timestamptz
    is distinct from coalesce(oldv.payload->>'forecast_finish_at',oldv.payload->>'baseline_finish_at')::timestamptz
   or b->>'task_type' is distinct from oldv.payload->>'task_type'
   or array(select z->>'relation'||' '||t.record_id from jsonb_array_elements(p->'links') z join fabrik.record_version t on t.version_id=(z->>'target_version_id')::uuid
     where z->>'relation' in ('parent','depends_on') order by 1)
    is distinct from array(select pl.relation||' '||pt.record_id from fabrik.version_link pl join fabrik.record_version pt on pt.version_id=pl.target_version_id
     where pl.source_version_id=oldv.version_id and pl.relation in ('parent','depends_on') order by 1) then
   perform pg_advisory_xact_lock(19483,31003);
   problems:=fabrik_private.finish_order_problems(p);
   if cardinality(problems)>0 then
    raise exception 'This finish cannot be saved: %.',array_to_string(problems,'; ') using errcode='23514';
   end if;
  end if;
 end if;
 return actions;
end $function$
;
revoke all on function fabrik_private.check_version(jsonb) from public, anon, authenticated;
grant execute on function fabrik_private.check_version(jsonb) to fabrik_writer;
reset role;
revoke create on schema fabrik_private from fabrik_identity;

grant create on schema fabrik, fabrik_private to fabrik_writer;
set role fabrik_writer;
-- A save request's checks, and the actions it takes: check_version's.
create or replace function fabrik_private.validate_version(p jsonb) returns text[]
language sql set search_path=pg_catalog as $$
 select fabrik_private.check_version(p)
$$;

reset role;
revoke create on schema fabrik, fabrik_private from fabrik_writer;

-- Who may read which file events: an administrator every one, others those in the scopes where they
-- hold read of the scope as a whole.
drop policy if exists file_event_reader_read on fabrik.file_event;
create policy file_event_reader_read on fabrik.file_event for select to fabrik_reader
 using (scope_id in (select g.scope_id from fabrik_private.read_grants() g where g.record_id is null and not g.own_records));

set role fabrik_owner;
-- The record named by its id, or by its exact title in any case among the records the caller may
-- read, in p_scope when it is given. Only the records whose title holds each word are read.
create or replace function fabrik_task.record_id(p_record text, p_scope uuid) returns uuid
language plpgsql stable set search_path=pg_catalog as $$
declare t text:=btrim(coalesce(p_record,'')); page jsonb; cut bigint; cur bigint; hits jsonb:='[]'::jsonb;
begin
 if t='' then raise exception 'Name a record by its id or its title' using errcode='22023'; end if;
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return t::uuid; end if;
 loop
  page:=fabrik.fabrik_find_records(null,p_scope,t,cut,cur,100);
  cut:=(page->>'cutoff')::bigint;
  hits:=hits||coalesce((select jsonb_agg(x) from jsonb_array_elements(page->'items') x where lower(btrim(x->>'title'))=lower(t)),'[]'::jsonb);
  cur:=(page->>'next_cursor')::bigint;
  exit when cur is null;
 end loop;
 if jsonb_array_length(hits)=1 then return (hits->0->>'record_id')::uuid; end if;
 if jsonb_array_length(hits)=0 then raise exception 'Record unavailable: no record you can read has the title "%"',t using errcode='42501'; end if;
 raise exception 'More than one record has the title "%": %',t,
  (select string_agg(format('%s (%s, saved %s, id %s)',x->>'title',fabrik_task.scope_name((x->>'scope_id')::uuid),x->>'saved_at',x->>'record_id'),'; ')
   from jsonb_array_elements(hits) x) using errcode='22023';
end $$;

-- The record named by its id, or by its exact title in any case among the records the caller may read.
create or replace function fabrik_task.record_id(p_record text) returns uuid
language sql stable set search_path=pg_catalog as $$
 select fabrik_task.record_id(p_record,null::uuid)
$$;
revoke all on function fabrik_task.record_id(text,uuid) from public, anon;
grant execute on function fabrik_task.record_id(text,uuid) to authenticated;
reset role;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- A new record. Fields not given take their empty value; a new task's type is work.
create or replace function fabrik.fabrik_add_record(p_scope text, p_kind text, p_title text, p_reason text, p_fields jsonb default '{}',
 p_parent text default null, p_preview boolean default false) returns jsonb
language sql set search_path=pg_catalog as $$
 select fabrik_task.add((fabrik_task.scope(p_scope)->>'scope_id')::uuid,p_kind,p_title,p_reason,p_fields,
  case when p_parent is not null then fabrik_task.record_id(p_parent,(fabrik_task.scope(p_scope)->>'scope_id')::uuid) end,p_preview)
$$;

-- The activities in a scope the caller may read whose latest version has no owner, or an owner who
-- is not an enabled person who can read activities in the scope. An actor who cannot read the
-- scope gets none.
create or replace function fabrik.fabrik_find_unowned(p_scope_id uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 if p_scope_id is null or not fabrik_private.can_read_scope(p_scope_id) then return jsonb_build_object('items','[]'::jsonb); end if;
 return jsonb_build_object('items',coalesce((select jsonb_agg(jsonb_build_object('record_id',l.record_id,'index',l.payload->>'index','title',l.title,
   'activity_kind',l.payload->>'activity_kind','owner_actor_id',l.payload->>'owner_actor_id','owner_label',l.payload->>'owner_label')
   order by l.payload->>'index' nulls last,l.title,l.record_id)
  from (select distinct on(v.record_id) v.* from fabrik.record_version v join fabrik.record r using(record_id)
   where r.kind='activity' and r.scope_id=p_scope_id and r.deleted_at is null and r.record_id in (select fabrik_private.readable_records(p_scope_id,'activity',null,null,null))
   order by v.record_id,v.change_no desc) l
  where not fabrik_private.owner_ok(case when coalesce(l.payload->>'owner_actor_id','') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then (l.payload->>'owner_actor_id')::uuid end,
   p_scope_id,l.record_id)),'[]'::jsonb));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8s. Private scopes.
-- ===================================================================
-- A scope can be private, with an owner: the person who made it, or the person an administrator
-- made it for. Only the owner and the people the owner grants read or change anything in it, and
-- administrator authority grants nothing there. The owner gives and ends its grants, and approves
-- each change, deletion and move in it. An administrator sees that it exists, its name and its
-- owner. Its privacy is fixed when it is made. Its owner hands it to another person, who then
-- holds the grants in it alone.
set role fabrik_owner;
alter table fabrik.scope add column if not exists is_private boolean not null default false;
alter table fabrik.scope add column if not exists owner_actor_id uuid references fabrik.actor(actor_id);
alter table fabrik.scope drop constraint if exists scope_private_owner_check;
alter table fabrik.scope add constraint scope_private_owner_check check (not is_private or owner_actor_id is not null);
create index if not exists scope_owner_idx on fabrik.scope(owner_actor_id);
alter table fabrik.scope_change drop constraint if exists scope_change_field_check;
alter table fabrik.scope_change add constraint scope_change_field_check check (field in ('display_name','description','owner_actor_id'));
alter table fabrik.scope_deletion add column if not exists is_private boolean not null default false;

-- The private scope a making or a handing on in this transaction opens to its owner; set only by
-- fabrik_private.open_scope_for.
create or replace function fabrik_private.opening_scope() returns uuid
language sql stable set search_path=pg_catalog as $$
 select nullif(current_setting('fabrik.opening_scope',true),'')::uuid
$$;

-- The private scope a handing on in this transaction is changing; set only by
-- fabrik_private.hand_on_scope.
create or replace function fabrik_private.handing_on_scope() returns uuid
language sql stable set search_path=pg_catalog as $$
 select nullif(current_setting('fabrik.handing_on_scope',true),'')::uuid
$$;
reset role;
revoke all on function fabrik_private.opening_scope(), fabrik_private.handing_on_scope() from public, anon, authenticated;
grant execute on function fabrik_private.opening_scope(), fabrik_private.handing_on_scope() to fabrik_writer, fabrik_reader;

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_owner;
grant create on schema fabrik_storage to fabrik_identity;
reset role;
set role fabrik_identity;
-- A private scope's owner, or null for a scope that is not private.
create or replace function fabrik_private.scope_owner(p_scope uuid) returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select owner_actor_id from fabrik.scope where scope_id=p_scope and is_private
$$;

-- Whether a grant or approval is live. In a private scope, its owner issued it; elsewhere, an
-- administrator.
create or replace function fabrik_private.authority_live(p_id uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.authorisation z
 join fabrik.scope s on s.scope_id=z.scope_id and s.enabled
 join fabrik.actor e on e.actor_id=z.executor_actor_id
 join fabrik.actor h on h.actor_id=z.accountable_human_id
 join fabrik.actor i on i.actor_id=z.issued_by_actor_id
 join fabrik.actor ih on ih.actor_id=i.accountable_human_id
 where z.authorisation_id=p_id and z.revoked_at is null and (z.expires_at is null or z.expires_at>clock_timestamp())
 and e.enabled and h.enabled and i.enabled and ih.enabled and h.actor_kind='human' and ih.actor_kind='human'
 and e.accountable_human_id=h.actor_id
 and case when s.is_private then z.issued_by_actor_id=s.owner_actor_id else i.authority_class='administrator' end)
$$;

-- The actor's live read grants: each scope, with its record kinds and record, or null for every
-- one, and whether the grant is limited to the actor's own records. An administrator has every
-- scope that is not private. In a private scope, every actor has only the grants its owner gave.
-- An actor that is not enabled, or answers to no enabled person, has none.
-- PL/pgSQL keeps the query's plan for the session. Row-level security and the permission checks call this many times
-- in one save, and as SQL the query was planned again at each call, which took most of a save's time.
create or replace function fabrik_private.read_grants(p_actor uuid)
returns table(actor_id uuid, scope_id uuid, record_kinds text[], record_id uuid, own_records boolean)
language plpgsql stable security definer set search_path=pg_catalog rows 20 as $$
#variable_conflict use_column
begin
 return query
 select a.actor_id,s.scope_id,null::text[],null::uuid,false
 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id cross join fabrik.scope s
 where a.actor_id=p_actor and a.enabled and h.enabled and h.actor_kind='human' and a.authority_class='administrator' and not s.is_private
 union all
 select a.actor_id,z.scope_id,z.record_kinds,z.record_id,z.own_records
 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
 join fabrik.authorisation z on z.executor_actor_id=a.actor_id and z.accountable_human_id=h.actor_id
  and z.mode='standing_permission' and z.revoked_at is null and 'read'=any(z.allowed_actions)
  and (z.expires_at is null or z.expires_at>clock_timestamp())
 join fabrik.scope s on s.scope_id=z.scope_id and s.enabled
 join fabrik.actor i on i.actor_id=z.issued_by_actor_id and i.enabled
  and case when s.is_private then i.actor_id=s.owner_actor_id else i.authority_class='administrator' end
 join fabrik.actor ih on ih.actor_id=i.accountable_human_id and ih.enabled and ih.actor_kind='human'
 where a.actor_id=p_actor and a.enabled and h.enabled and h.actor_kind='human' and (a.authority_class<>'administrator' or s.is_private);
end $$;

-- The scopes where the acting actor gives grants and approvals: each private scope they own, and,
-- for an administrator, every scope that is not private.
create or replace function fabrik_private.granting_scopes() returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 select s.scope_id from fabrik.scope s, lateral (select fabrik_private.acting_actor() a) x
 where case when s.is_private then s.owner_actor_id=(x.a).actor_id else (x.a).authority_class='administrator' end
$$;

-- Whether the actor may move records from p_from to p_to: a person who owns each private scope of
-- the two, and is an administrator where either is not private.
create or replace function fabrik_private.can_move(p_actor uuid, p_from uuid, p_to uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.actor a join fabrik.scope f on f.scope_id=p_from join fabrik.scope t on t.scope_id=p_to
  where a.actor_id=p_actor and a.actor_kind='human'
   and case when f.is_private then f.owner_actor_id=a.actor_id else a.authority_class='administrator' end
   and case when t.is_private then t.owner_actor_id=a.actor_id else a.authority_class='administrator' end)
$$;

-- The scopes the current actor sees, as fabrik_get_scopes lists them: each scope they hold a read grant
-- in, and, for an administrator, each private scope with its name and owner and no description.
create or replace function fabrik_private.read_scopes(p_cursor uuid, p_limit integer) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 with g as materialized (select distinct x.scope_id from fabrik_private.read_grants() x),
 page as (select s.scope_id,s.code,s.display_name,case when s.scope_id in (select scope_id from g) then s.description end description,
   s.enabled,s.is_private,s.owner_actor_id,fabrik_private.actor_name(s.owner_actor_id) owner_name
  from fabrik.scope s
  where (s.scope_id in (select scope_id from g) or (s.is_private and a.authority_class='administrator'))
   and (p_cursor is null or s.scope_id>p_cursor) order by s.scope_id limit p_limit)
 select jsonb_build_object('items',coalesce(jsonb_agg(to_jsonb(page) order by scope_id),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(scope_id order by scope_id desc))[1] end) into result from page;
 return result;
end $$;

-- The people in p_people, a list of objects with actor_id and display_name, that p_name names: by
-- actor id, or by words that all appear in the name, in any case. Of several, the one whose whole
-- name it is.
create or replace function fabrik_private.named_people(p_people jsonb, p_name text) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 with hits as (select x from jsonb_array_elements(p_people) x
  where x->>'actor_id'=lower(btrim(coalesce(p_name,'')))
   or (btrim(coalesce(p_name,''))<>'' and not exists(select 1 from regexp_split_to_table(btrim(p_name),'\s+') w
    where w<>'' and strpos(lower(x->>'display_name'),lower(w))=0))),
 whole as (select x from hits where lower(x->>'display_name')=lower(btrim(p_name)))
 select case when (select count(*) from hits)>1 and (select count(*) from whole)=1 then (select jsonb_agg(x) from whole)
  else coalesce((select jsonb_agg(x order by x->>'display_name',x->>'actor_id') from hits),'[]'::jsonb) end
$$;

-- The enabled actors p_name names, for an administrator or the owner of a private scope to name the
-- actor they grant. An administrator finds any actor; anyone else finds a person, or an agent or
-- application they answer for.
create or replace function fabrik_private.find_actors(p_name text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik_private.named_people(coalesce(jsonb_agg(jsonb_build_object('actor_id',x.actor_id,'display_name',x.display_name,'actor_kind',x.actor_kind,
   'accountable_human_id',x.accountable_human_id,'accountable_human_name',h.display_name)),'[]'::jsonb),p_name)
 from fabrik.actor x join fabrik.actor h on h.actor_id=x.accountable_human_id
 cross join lateral (select fabrik_private.current_actor() a) me
 where x.enabled and h.enabled
  and ((me.a).authority_class='administrator' or x.actor_kind='human' or x.accountable_human_id=(me.a).accountable_human_id)
$$;

-- The scope named by its id, then its code, then its name, in any case, among the scopes the current
-- actor sees, as fabrik_get_scopes lists them.
create or replace function fabrik_private.named_scope(p_scope text) returns fabrik.scope
language plpgsql stable security definer set search_path=pg_catalog as $$
declare s text:=lower(btrim(coalesce(p_scope,''))); k text; n integer; sc fabrik.scope; admin boolean:=(fabrik_private.current_actor()).authority_class='administrator';
begin
 foreach k in array array['scope_id','code','display_name'] loop
  select count(*) into n from fabrik.scope x where lower(to_jsonb(x)->>k)=s and (fabrik_private.can_see_scope(x.scope_id) or (admin and x.is_private));
  if n=1 then select * into sc from fabrik.scope x where lower(to_jsonb(x)->>k)=s and (fabrik_private.can_see_scope(x.scope_id) or (admin and x.is_private)); return sc; end if;
  if n>1 then
   raise exception 'More than one scope has the name "%": %',p_scope,(select string_agg(format('%s (code %s, id %s)',x.display_name,x.code,x.scope_id),'; ' order by x.code)
    from fabrik.scope x where lower(to_jsonb(x)->>k)=s and (fabrik_private.can_see_scope(x.scope_id) or (admin and x.is_private))) using errcode='22023';
  end if;
 end loop;
 raise exception 'Scope unavailable: no scope has the id, code or name "%"',p_scope using errcode='42501';
end $$;

-- The record named by its id, or by the exact title of its latest version in any case, among every
-- record the current actor may read that is not deleted.
create or replace function fabrik_private.named_record(p_record text) returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
declare t text:=btrim(coalesce(p_record,'')); hits uuid[];
begin
 if t='' then raise exception 'Name a record by its id or its title' using errcode='22023'; end if;
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
  if not exists(select 1 from fabrik.record where record_id=t::uuid) or not fabrik_private.can_read_record(t::uuid) then
   raise exception 'Record unavailable: no record has the id %',t using errcode='42501';
  end if;
  return t::uuid;
 end if;
 select array_agg(r.record_id order by r.record_id) into hits from fabrik.record r
  cross join lateral (select v.title from fabrik.record_version v where v.record_id=r.record_id order by v.change_no desc limit 1) lv
  where r.deleted_at is null and lower(btrim(lv.title))=lower(t) and fabrik_private.can_read_record(r.record_id);
 if cardinality(hits)=1 then return hits[1]; end if;
 if hits is null then raise exception 'Record unavailable: no record has the title "%"',t using errcode='42501'; end if;
 raise exception 'More than one record has the title "%": %',t,
  (select string_agg(format('%s (%s, id %s)',t,s.display_name,r.record_id),'; ' order by r.record_id)
   from fabrik.record r join fabrik.scope s using(scope_id) where r.record_id=any(hits)) using errcode='22023';
end $$;
reset role;

set role fabrik_identity;
-- Every bucket the signed-in actor may take an action in: each scope where they hold a live grant
-- of that action for the whole scope, and, for an administrator, every scope that is not private.
create or replace function fabrik_storage.usable_buckets(p_action text) returns setof text
language sql stable security definer set search_path=pg_catalog as $$
 select s.code from fabrik.actor x
  join fabrik.actor h on h.actor_id=x.accountable_human_id
  join fabrik.scope s on s.enabled
  where x.auth_user_id=fabrik_private.request_auth_uid()
   and x.enabled and h.enabled and h.actor_kind='human'
   and ((x.authority_class='administrator' and not s.is_private)
    or exists(select 1 from fabrik.authorisation z
     where z.executor_actor_id=x.actor_id and z.scope_id=s.scope_id and z.mode='standing_permission'
      and z.record_id is null and not z.own_records and p_action=any(z.allowed_actions)
      and fabrik_private.authority_live(z.authorisation_id)))
$$;
reset role;
set role fabrik_owner;
revoke create on schema fabrik_storage from fabrik_identity;
reset role;
revoke create on schema fabrik_private from fabrik_identity;
revoke all on function fabrik_private.scope_owner(uuid), fabrik_private.granting_scopes(), fabrik_private.can_move(uuid,uuid,uuid),
 fabrik_private.read_scopes(uuid,integer), fabrik_private.find_actors(text) from public, anon, authenticated;
grant execute on function fabrik_private.scope_owner(uuid), fabrik_private.granting_scopes(), fabrik_private.can_move(uuid,uuid,uuid)
 to fabrik_owner, fabrik_writer, fabrik_reader;
grant execute on function fabrik_private.read_scopes(uuid,integer), fabrik_private.find_actors(text) to fabrik_owner, fabrik_reader;
revoke all on function fabrik_private.named_people(jsonb,text) from public, anon, authenticated;
grant execute on function fabrik_private.named_people(jsonb,text) to fabrik_owner, fabrik_writer, fabrik_reader;

-- Who may read which deleted scopes: an administrator, and the person who deleted a private one.
drop policy if exists scope_deletion_reader_read on fabrik.scope_deletion;
create policy scope_deletion_reader_read on fabrik.scope_deletion for select to fabrik_reader
 using ((select (fabrik_private.current_actor()).authority_class)='administrator'
  or deleted_by_actor_id=(select (fabrik_private.current_actor()).actor_id));

-- Who may read which grants and approvals: the actor each names, and whoever gives them in its scope.
drop policy if exists authorisation_reader_read on fabrik.authorisation;
create policy authorisation_reader_read on fabrik.authorisation for select to fabrik_reader
 using (executor_actor_id=(select (fabrik_private.acting_actor()).actor_id)
  or scope_id in (select fabrik_private.granting_scopes()));

set role fabrik_owner;
create or replace function fabrik_private.guard_scope() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 perform fabrik_private.lock_writes();
 if tg_op='DELETE' then
  if current_user='fabrik_owner' and old.scope_id=fabrik_private.deleting_scope() then return old; end if;
  raise exception 'Disable scopes; delete only an empty one, with fabrik_delete_scope' using errcode='23514';
 end if;
 if tg_op='UPDATE' and row(new.scope_id,new.code,new.created_by,new.created_at,new.created_reason,new.is_private) is distinct from row(old.scope_id,old.code,old.created_by,old.created_at,old.created_reason,old.is_private) then
  raise exception 'Scope identity is fixed' using errcode='23514';
 end if;
 if tg_op='UPDATE' and new.owner_actor_id is distinct from old.owner_actor_id
  and not (current_user='fabrik_owner' and new.scope_id=fabrik_private.handing_on_scope()) then
  raise exception 'A private scope changes owner only when its owner hands it on, with fabrik_hand_on_scope' using errcode='23514';
 end if;
 return new;
end $$;

create or replace function fabrik_private.guard_authorisation() returns trigger
language plpgsql set search_path=pg_catalog as $$
declare a fabrik.actor; own uuid;
begin
 -- Deleting an empty scope deletes its grants and approvals, only from fabrik_private.delete_scope.
 if tg_op='DELETE' and current_user='fabrik_owner' and old.scope_id=fabrik_private.deleting_scope() then return old; end if;
 -- A deletion empties the approval requests that carried its record's content.
 if tg_op='UPDATE' and current_user='fabrik_owner' and fabrik_private.deleting_record() is not null then
  if old.mode='explicit_approval' and fabrik_private.carries_record(old.request_payload,fabrik_private.deleting_record())
   and (to_jsonb(new)-array['request_payload','reason'])=(to_jsonb(old)-array['request_payload','reason'])
   and new.request_payload=fabrik_private.erased_request(old.request_payload,fabrik_private.deleting_record())
   and new.reason=(case when old.request_payload->>'record_id'=fabrik_private.deleting_record()::text then 'Deleted' else old.reason end) then
   return new;
  end if;
  raise exception 'A deletion empties only the approvals that carry its record' using errcode='42501';
 end if;
 -- Handing a private scope on ends each grant and unused approval its old owner gave there, only
 -- from fabrik_private.hand_on_scope.
 if tg_op='UPDATE' and current_user='fabrik_owner' and old.scope_id=fabrik_private.handing_on_scope() then
  if old.revoked_at is null and new.revoked_at is not null and new.revoked_by_actor_id=old.issued_by_actor_id
   and (to_jsonb(new)-array['revoked_at','revoked_by_actor_id','revocation_reason'])=(to_jsonb(old)-array['revoked_at','revoked_by_actor_id','revocation_reason']) then
   return new;
  end if;
  raise exception 'Handing a scope on ends only the grants its old owner gave' using errcode='42501';
 end if;
 -- A private scope opens to its owner with one full grant, issued in their own name, only from
 -- fabrik_private.open_scope_for.
 if tg_op='INSERT' and current_user='fabrik_owner' and new.scope_id=fabrik_private.opening_scope() then
  if new.issued_by_actor_id=fabrik_private.scope_owner(new.scope_id) and new.executor_actor_id=new.issued_by_actor_id
   and new.accountable_human_id=new.issued_by_actor_id and new.mode='standing_permission' and new.record_id is null
   and not new.own_records and new.expires_at is null then
   return new;
  end if;
  raise exception 'A private scope opens with one full grant to its owner' using errcode='42501';
 end if;
 if current_user<>'fabrik_writer' then raise exception 'Use authority functions' using errcode='42501'; end if;
 a:=fabrik_private.acting_actor();
 if tg_op='DELETE' then raise exception 'Authorisations are retained' using errcode='23514'; end if;
 -- In a private scope, its owner gives and ends every grant and approval; elsewhere, an administrator.
 own:=fabrik_private.scope_owner(new.scope_id);
 if tg_op='INSERT' then
  if new.issued_by_actor_id<>a.actor_id or (own is null and a.authority_class<>'administrator') or (own is not null and a.actor_id<>own) then
   raise exception '%',case when own is null then 'Administrator issuer required' else 'Only the scope''s owner gives grants and approvals in a private scope' end using errcode='42501';
  end if;
  if not exists(select 1 from fabrik.actor e join fabrik.actor h on h.actor_id=e.accountable_human_id
   where e.actor_id=new.executor_actor_id and h.actor_id=new.accountable_human_id and h.actor_kind='human' and e.enabled and h.enabled) then
   raise exception 'Invalid executor or accountable human' using errcode='23514';
  end if;
  if new.expires_at is null and new.mode='explicit_approval' then
   raise exception 'Exact approval requires expiry' using errcode='23514';
  end if;
  return new;
 end if;
 if (to_jsonb(new)-array['revoked_at','revoked_by_actor_id','revocation_reason','consumed_version_id','consumed_deletion_id'])
   is distinct from (to_jsonb(old)-array['revoked_at','revoked_by_actor_id','revocation_reason','consumed_version_id','consumed_deletion_id']) then
  raise exception 'Authority scope is immutable; revoke and issue another grant' using errcode='23514';
 end if;
 if row(new.revoked_at,new.revoked_by_actor_id,new.revocation_reason) is distinct from row(old.revoked_at,old.revoked_by_actor_id,old.revocation_reason) then
  if (own is null and a.authority_class<>'administrator') or (own is not null and a.actor_id<>own)
   or old.revoked_at is not null or new.revoked_at is null or new.revoked_by_actor_id<>a.actor_id then
   raise exception 'Invalid revocation' using errcode='42501';
  end if;
 end if;
 if new.consumed_version_id is distinct from old.consumed_version_id then
  if old.consumed_version_id is not null or new.consumed_version_id is null or old.mode<>'explicit_approval'
    or new.executor_actor_id<>a.actor_id or not fabrik_private.authority_live(new.authorisation_id)
    or not exists(select 1 from fabrik.record_version where version_id=new.consumed_version_id and authorisation_id=new.authorisation_id and executor_actor_id=a.actor_id) then
   raise exception 'Invalid approval consumption' using errcode='42501';
  end if;
 end if;
 if new.consumed_deletion_id is distinct from old.consumed_deletion_id then
  if old.consumed_deletion_id is not null or old.consumed_version_id is not null or new.consumed_deletion_id is null or old.mode<>'explicit_approval'
    or new.executor_actor_id<>a.actor_id or not fabrik_private.authority_live(new.authorisation_id)
    or not exists(select 1 from fabrik.record_deletion where deletion_id=new.consumed_deletion_id and authorisation_id=new.authorisation_id and executor_actor_id=a.actor_id) then
   raise exception 'Invalid approval consumption' using errcode='42501';
  end if;
 end if;
 return new;
end $$;

-- Opens a private scope to its owner: one full grant, issued in their own name. Called only by
-- add_scope and hand_on_scope.
create or replace function fabrik_private.open_scope_for(p_scope uuid, p_owner uuid) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare kinds text[]:=array['activity','decision','model','evidence']; actions text[]:=array['read','create','edit','start','hold','complete','reopen','cancel','decide','delete'];
 req jsonb; g uuid;
begin
 req:=jsonb_build_object('scope_id',p_scope,'operation','grant','executor',p_owner,'kinds',kinds,'record',null,'actions',actions,'expiry',null,'reason','Owner of the private scope');
 perform set_config('fabrik.opening_scope',p_scope::text,true);
 insert into fabrik.authorisation(scope_id,executor_actor_id,accountable_human_id,issued_by_actor_id,mode,issuance_request_id,issuance_hash,record_kinds,record_id,allowed_actions,own_records,expires_at,reason)
 values(p_scope,p_owner,p_owner,p_owner,'standing_permission',gen_random_uuid(),
  encode(sha256(convert_to(jsonb_build_object('format',1,'request',req,'executor',p_owner,'human',p_owner)::text,'UTF8')),'hex'),
  kinds,null,actions,false,null,'Owner of the private scope') returning authorisation_id into g;
 perform set_config('fabrik.opening_scope','',true);
 return g;
end $$;

-- Adds a scope, with its bucket, and opens a private one to its owner. The audit log shows it as
-- scope_created, with who added it, when and why. fabrik_add_scope calls it after every check.
create or replace function fabrik_private.add_scope(p_code text, p_display_name text, p_description text, p_private boolean, p_owner uuid, p_creator uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s fabrik.scope; g uuid;
begin
 insert into fabrik.scope(code,display_name,description,created_by,created_reason,is_private,owner_actor_id)
 values(p_code,p_display_name,p_description,p_creator,p_reason,p_private,case when p_private then p_owner end) returning * into s;
 if p_private then g:=fabrik_private.open_scope_for(s.scope_id,p_owner); end if;
 return jsonb_build_object('scope_id',s.scope_id,'code',s.code,'name',s.display_name,'description',s.description,
  'created_at',s.created_at,'created_by',fabrik_private.actor_name(p_creator),'reason',p_reason,
  'is_private',s.is_private,'owner_actor_id',s.owner_actor_id,'owner_name',fabrik_private.actor_name(s.owner_actor_id),'owner_grant_id',g);
end $$;

-- Hands a private scope to p_owner, logs it, ends each grant and unused approval the old owner gave
-- there, and opens it to the new owner. fabrik_hand_on_scope calls it after every check.
create or replace function fabrik_private.hand_on_scope(p_scope uuid, p_owner uuid, p_executor uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare o fabrik.scope; n fabrik.scope; g uuid;
begin
 select * into o from fabrik.scope where scope_id=p_scope for update;
 if not o.is_private or o.owner_actor_id is distinct from p_executor then raise exception 'Only the scope''s owner hands it on' using errcode='42501'; end if;
 perform set_config('fabrik.handing_on_scope',p_scope::text,true);
 update fabrik.scope set owner_actor_id=p_owner where scope_id=p_scope returning * into n;
 update fabrik.authorisation set revoked_at=clock_timestamp(),revoked_by_actor_id=p_executor,revocation_reason='The scope was handed on: '||p_reason
 where scope_id=p_scope and issued_by_actor_id=o.owner_actor_id and revoked_at is null and consumed_version_id is null and consumed_deletion_id is null;
 perform set_config('fabrik.handing_on_scope','',true);
 perform set_config('fabrik.renaming_scope',p_scope::text,true);
 insert into fabrik.scope_change(scope_id,field,old_value,new_value,changed_by_actor_id,reason)
 values(p_scope,'owner_actor_id',o.owner_actor_id::text,p_owner::text,p_executor,p_reason);
 perform set_config('fabrik.renaming_scope','',true);
 g:=fabrik_private.open_scope_for(p_scope,p_owner);
 return jsonb_build_object('scope_id',n.scope_id,'code',n.code,'name',n.display_name,
  'old_owner_actor_id',o.owner_actor_id,'old_owner_name',fabrik_private.actor_name(o.owner_actor_id),
  'owner_actor_id',n.owner_actor_id,'owner_name',fabrik_private.actor_name(n.owner_actor_id),'owner_grant_id',g,
  'changed_at',clock_timestamp(),'reason',p_reason);
end $$;

-- Deletes an empty scope, its grants and its bucket, and logs it. fabrik_delete_scope calls it after
-- every check except the scope's emptiness, which it checks here under the scope's lock.
create or replace function fabrik_private.delete_scope(p_scope uuid, p_executor uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s fabrik.scope; n bigint; k bigint; g jsonb;
begin
 select * into s from fabrik.scope where scope_id=p_scope for update;
 select count(*), count(*) filter (where deleted_at is not null) into n, k from fabrik.record where scope_id=p_scope;
 if n>0 then
  raise exception 'The scope % holds % records, % of them deleted; a scope is deleted only when it holds none',s.display_name,n,k using errcode='23503';
 end if;
 select coalesce(jsonb_agg(jsonb_build_object('authorisation_id',z.authorisation_id,'mode',z.mode,
   'executor',fabrik_private.actor_name(z.executor_actor_id),'accountable_human',fabrik_private.actor_name(z.accountable_human_id),
   'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds,'issued_at',z.issued_at,'revoked_at',z.revoked_at) order by z.issued_at,z.authorisation_id),'[]'::jsonb)
  into g from fabrik.authorisation z where z.scope_id=p_scope;
 perform set_config('fabrik.deleting_scope',p_scope::text,true);
 insert into fabrik.scope_deletion(scope_id,code,display_name,description,grants_removed,deleted_by_actor_id,reason,is_private)
 values (s.scope_id,s.code,s.display_name,s.description,g,p_executor,p_reason,s.is_private);
 delete from fabrik.authorisation where scope_id=p_scope;
 perform fabrik_storage.delete_scope_bucket(s.code);
 delete from fabrik.scope where scope_id=p_scope;
 perform set_config('fabrik.deleting_scope','',true);
 return jsonb_build_object('scope_id',s.scope_id,'code',s.code,'name',s.display_name,'description',s.description,
  'grants_removed',jsonb_array_length(g),'deleted_at',clock_timestamp(),
  'deleted_by',fabrik_private.actor_name(p_executor),'reason',p_reason);
end $$;

-- The grant to save a request with: none for a person who is an administrator, outside a private
-- scope, or for an actor whose every save needs an approval; otherwise the caller's live standing
-- grant in the request's scope that covers its kind, its record and every action, soonest expiry first.
create or replace function fabrik_task.grant_for(p_request jsonb, p_actions text[]) returns uuid
language plpgsql stable set search_path=pg_catalog as $$
declare me jsonb:=fabrik.fabrik_get_actor(); g uuid; private boolean;
begin
 if (me->>'requires_human_approval')::boolean then return null; end if;
 if me->>'actor_kind'='human' and me->>'authority_class'='administrator' then
  private:=coalesce((select (x->>'is_private')::boolean from jsonb_array_elements(fabrik_task.scopes()) x where x->>'scope_id'=p_request->>'scope_id'),false);
  if not private then return null; end if;
 end if;
 g:=fabrik_task.standing_grant((p_request->>'scope_id')::uuid,p_request->>'kind',(p_request->>'record_id')::uuid,p_actions);
 if g is null then
  private:=coalesce(private,(select (x->>'is_private')::boolean from jsonb_array_elements(fabrik_task.scopes()) x where x->>'scope_id'=p_request->>'scope_id'),false);
  raise exception 'No grant of yours covers % on % records in %. %',
   array_to_string(p_actions,', '),p_request->>'kind',fabrik_task.scope_name((p_request->>'scope_id')::uuid),
   case when private then 'Its owner can grant it, or approve this exact change' else 'An administrator can grant it, or approve this exact change' end using errcode='42501';
 end if;
 return g;
end $$;
reset role;
revoke all on function fabrik_private.open_scope_for(uuid,uuid), fabrik_private.add_scope(text,text,text,boolean,uuid,uuid,text),
 fabrik_private.hand_on_scope(uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function fabrik_private.add_scope(text,text,text,boolean,uuid,uuid,text), fabrik_private.hand_on_scope(uuid,uuid,uuid,text) to fabrik_writer;

grant create on schema fabrik, fabrik_private to fabrik_writer;
set role fabrik_writer;
-- Administrator provisioning, run in the SQL Editor by the postgres login only. A private scope's
-- grants are its owner's to give.
CREATE OR REPLACE FUNCTION fabrik_private.provision_grant(p_approver_actor_id uuid, p_issuance_request_id uuid, p_executor_id uuid, p_scope_id uuid, p_record_kinds text[], p_record_id uuid, p_actions text[], p_expires_at timestamp with time zone, p_reason text, p_own_records boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare previous_actor text; a fabrik.actor; e fabrik.actor; z fabrik.authorisation; h text; req jsonb;
begin
 if fabrik_private.request_auth_uid() is not null or not pg_has_role(session_user,'fabrik_owner','MEMBER') then
  raise exception 'Provisioning requires the administrator login without an Auth identity' using errcode='42501';
 end if;
 if p_approver_actor_id is null then raise exception 'Administrator approver required' using errcode='22023'; end if;
 if fabrik_private.scope_owner(p_scope_id) is not null then
  raise exception 'A private scope''s grants are given by its owner, with fabrik_grant_permission' using errcode='42501';
 end if;
 previous_actor:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',p_approver_actor_id::text,true);
 perform fabrik_private.lock_writes(); a:=fabrik_private.acting_actor();
 if a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 select * into e from fabrik.actor where actor_id=p_executor_id and enabled;
 if not found then raise exception 'Executor unavailable' using errcode='22023'; end if;
 if p_scope_id is null or not exists(select 1 from fabrik.scope where scope_id=p_scope_id and enabled) then raise exception 'Scope unavailable' using errcode='22023'; end if;
 req:=jsonb_build_object('scope_id',p_scope_id,'operation','grant','executor',p_executor_id,'kinds',p_record_kinds,'record',p_record_id,'actions',p_actions,'expiry',p_expires_at,'reason',p_reason)
  ||case when coalesce(p_own_records,false) then jsonb_build_object('own_records',true) else '{}'::jsonb end;
 h:=fabrik_private.canonical_request_hash(req,a.actor_id,e.accountable_human_id);
 select * into z from fabrik.authorisation where issued_by_actor_id=a.actor_id and issuance_request_id=p_issuance_request_id;
 if found then
  if z.issuance_hash<>h then raise exception 'Issuance retry differs' using errcode='22023'; end if;
  perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true); return to_jsonb(z);
 end if;
 if p_expires_at is not null and (not isfinite(p_expires_at) or p_expires_at<=clock_timestamp()) then raise exception 'Expiry must be in the future' using errcode='22023'; end if;
 if p_record_id is not null and not exists(select 1 from fabrik.record where record_id=p_record_id and scope_id=p_scope_id and kind=any(p_record_kinds)) then
  raise exception 'Record scope does not match kinds' using errcode='22023';
 end if;
 if coalesce(p_own_records,false) then
  if p_record_id is not null then raise exception 'A grant limited to own records covers no single record' using errcode='22023'; end if;
  if p_actions is null or 'delete'=any(p_actions) then raise exception 'A grant limited to own records does not carry delete' using errcode='22023'; end if;
  if not 'read'=any(p_actions) then raise exception 'A grant limited to own records carries read' using errcode='22023'; end if;
 end if;
 insert into fabrik.authorisation(scope_id,executor_actor_id,accountable_human_id,issued_by_actor_id,mode,issuance_request_id,issuance_hash,record_kinds,record_id,allowed_actions,own_records,expires_at,reason)
 values(p_scope_id,e.actor_id,e.accountable_human_id,a.actor_id,'standing_permission',p_issuance_request_id,h,p_record_kinds,p_record_id,p_actions,coalesce(p_own_records,false),p_expires_at,p_reason) returning * into z;
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true); return to_jsonb(z);
exception when others then
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true);
 raise;
end $function$
;

CREATE OR REPLACE FUNCTION fabrik_private.provision_revocation(p_approver_actor_id uuid, p_authorisation_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare previous_actor text; a fabrik.actor; z fabrik.authorisation;
begin
 if fabrik_private.request_auth_uid() is not null or not pg_has_role(session_user,'fabrik_owner','MEMBER') then
  raise exception 'Provisioning requires the administrator login without an Auth identity' using errcode='42501';
 end if;
 if p_approver_actor_id is null then raise exception 'Administrator approver required' using errcode='22023'; end if;
 if fabrik_private.scope_owner((select scope_id from fabrik.authorisation where authorisation_id=p_authorisation_id)) is not null then
  raise exception 'A private scope''s grants are ended by its owner, with fabrik_revoke_authorisation' using errcode='42501';
 end if;
 previous_actor:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',p_approver_actor_id::text,true);
 perform fabrik_private.lock_writes(); a:=fabrik_private.acting_actor();
 if a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 if p_reason is null or length(btrim(p_reason)) not between 1 and 4000 then raise exception 'Revocation reason required' using errcode='22023'; end if;
 select * into z from fabrik.authorisation where authorisation_id=p_authorisation_id;
 if not found then raise exception 'Authorisation unavailable' using errcode='22023'; end if;
 if z.revoked_at is not null then perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true); return to_jsonb(z); end if;
 update fabrik.authorisation set revoked_at=clock_timestamp(),revoked_by_actor_id=a.actor_id,revocation_reason=p_reason
 where authorisation_id=p_authorisation_id returning * into z;
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true); return to_jsonb(z);
exception when others then
 perform set_config('fabrik.provisioning_actor',coalesce(previous_actor,''),true);
 raise;
end $function$
;

reset role;
revoke create on schema fabrik, fabrik_private from fabrik_writer;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- Each grant and approval the caller may read, with p_executor_id the ones it names: an
-- administrator's, or a private scope's owner's, of anyone; anyone else's, their own.
create or replace function fabrik.fabrik_get_authorisations(p_executor_id uuid default null,p_cursor uuid default null,p_limit integer default 100) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if a.authority_class<>'administrator' and p_executor_id is not null and p_executor_id<>a.actor_id
  and not exists(select 1 from fabrik_private.granting_scopes()) then return jsonb_build_object('items','[]'::jsonb,'next_cursor',null); end if;
 with page as (select * from fabrik.authorisation where (p_executor_id is null or executor_actor_id=p_executor_id)
  and (p_cursor is null or authorisation_id>p_cursor) order by authorisation_id limit p_limit)
 select jsonb_build_object('items',coalesce(jsonb_agg(to_jsonb(page) order by authorisation_id),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(authorisation_id order by authorisation_id desc))[1] end) into result from page;
 return result;
end $$;

create or replace function fabrik.fabrik_get_scopes(p_cursor uuid default null,p_limit integer default 100) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik_private.read_scopes(p_cursor,p_limit)
$$;

-- The enabled actors whose names hold every word given, for an administrator or the owner of a
-- private scope, to name the actor they grant.
create or replace function fabrik.fabrik_find_actors(p_name text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor:=fabrik_private.read_actor();
begin
 if a.actor_kind<>'human' or (a.authority_class<>'administrator' and not exists(select 1 from fabrik_private.granting_scopes())) then
  raise exception 'Only an administrator, or the owner of a private scope, finds people to grant' using errcode='42501';
 end if;
 if btrim(coalesce(p_name,''))='' then raise exception 'Give words of the name, as p_name' using errcode='22023'; end if;
 return jsonb_build_object('items',fabrik_private.find_actors(p_name));
end $$;

-- What moving the named records to the named scope would do, as the request fabrik_move_records takes.
-- A person who owns each private scope of the two previews it, and is an administrator where either
-- is not private.
create or replace function fabrik.fabrik_preview_move(p_records text[], p_to_scope text, p_reason text default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor:=fabrik_private.read_actor(); ids uuid[]; t text; sc fabrik.scope; f jsonb;
begin
 if a.actor_kind<>'human' or (a.authority_class<>'administrator' and not exists(select 1 from fabrik_private.granting_scopes())) then
  raise exception 'Only a person who is an administrator moves records' using errcode='42501';
 end if;
 if p_records is null or cardinality(p_records)=0 then raise exception 'Name the records to move' using errcode='22023'; end if;
 foreach t in array p_records loop ids:=ids||fabrik_private.named_record(t); end loop;
 ids:=array(select distinct x from unnest(ids) x order by 1);
 sc:=fabrik_private.named_scope(p_to_scope);
 if not sc.enabled then raise exception 'Scope unavailable: % is disabled',sc.display_name using errcode='42501'; end if;
 f:=fabrik_private.move_facts(ids,sc.scope_id);
 if f->'from_scope_id'='null'::jsonb then
  raise exception 'Every record in a move is in the same scope. These are in %',(select string_agg(distinct fabrik_private.scope_name(r.scope_id),', ')
   from fabrik.record r where r.record_id=any(ids)) using errcode='22023';
 end if;
 if not fabrik_private.can_move(a.actor_id,(f->>'from_scope_id')::uuid,sc.scope_id) then
  raise exception 'Only the owner of a private scope moves records into or out of it, and only an administrator moves them elsewhere' using errcode='42501';
 end if;
 if (f->>'from_scope_id')::uuid=sc.scope_id then raise exception 'The records are already in %',sc.display_name using errcode='22023'; end if;
 return jsonb_build_object('operation','move','request_id',gen_random_uuid(),'from_scope_id',f->'from_scope_id','from_scope_name',f->'from_scope_name',
  'to_scope_id',sc.scope_id,'to_scope_name',f->'to_scope_name','records',f->'records','reason',p_reason,
  'outside_links',f->'outside_links','refused',f->'refused','losing_access',f->'losing_access','gaining_access',f->'gaining_access');
end $$;

reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8t. Refused changes are logged.
-- ===================================================================
-- Each change fabrik refuses for want of permission: when, the actor, the function, the scope, the
-- record's kind and id where the call names them, and fabrik's message. Append-only, written only by
-- fabrik_private.log_refusal.
set role fabrik_owner;
create table if not exists fabrik.refusal_event (
 event_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 actor_id uuid references fabrik.actor(actor_id),
 auth_user_id uuid,
 function_name text not null,
 scope_id uuid,
 kind text,
 record_id uuid,
 problem text not null
);
create index if not exists refusal_event_time_idx on fabrik.refusal_event(at desc);
create index if not exists refusal_event_scope_time_idx on fabrik.refusal_event(scope_id,at desc);
create index if not exists refusal_event_actor_idx on fabrik.refusal_event(actor_id);
alter table fabrik.refusal_event enable row level security;
revoke all on fabrik.refusal_event from public;
grant select on fabrik.refusal_event to fabrik_reader;

create or replace function fabrik_private.guard_refusal_event()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 raise exception 'The refusal log is append-only' using errcode='23514';
end $$;
revoke all on function fabrik_private.guard_refusal_event() from public, anon, authenticated;
drop trigger if exists refusal_event_immutable on fabrik.refusal_event;
create trigger refusal_event_immutable before update or delete on fabrik.refusal_event
 for each row execute function fabrik_private.guard_refusal_event();
drop trigger if exists refusal_event_no_truncate on fabrik.refusal_event;
create trigger refusal_event_no_truncate before truncate on fabrik.refusal_event
 for each statement execute function fabrik_private.guard_refusal_event();

-- Logs a refusal as the signed-in actor, and gives the answer a refused call returns. The scope is
-- named by its id, code or name, and the record by its id. Where only the record is named, its scope
-- and kind are those of a record the actor may read. An actor fabrik refuses as disabled is named by
-- their sign-in.
create or replace function fabrik_private.log_refusal(p_function text, p_problem text, p_scope text, p_kind text, p_record text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; sid uuid; rid uuid; k text:=left(nullif(btrim(coalesce(p_kind,'')),''),200); s text:=lower(btrim(coalesce(p_scope,'')));
 known boolean:=true; uuid_shape text:='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
begin
 begin a:=fabrik_private.current_actor();
 exception when others then
  known:=false;
  select * into a from fabrik.actor where auth_user_id=fabrik_private.request_auth_uid() limit 1;
 end;
 if s ~ uuid_shape then
  select scope_id into sid from fabrik.scope where scope_id=s::uuid;
 elsif s<>'' then
  select min(scope_id::text)::uuid into sid from fabrik.scope where code=s or lower(btrim(display_name))=s having count(*)=1;
 end if;
 if lower(btrim(coalesce(p_record,''))) ~ uuid_shape then
  rid:=lower(btrim(p_record))::uuid;
  if (sid is null or k is null) and known and fabrik_private.can_read_record(rid) then
   select coalesce(sid,r.scope_id),coalesce(k,r.kind) into sid,k from fabrik.record r where r.record_id=rid;
  end if;
 end if;
 insert into fabrik.refusal_event(actor_id,auth_user_id,function_name,scope_id,kind,record_id,problem)
 values(a.actor_id,fabrik_private.request_auth_uid(),p_function,sid,k,rid,coalesce(p_problem,'Refused'));
 return jsonb_build_object('refused',true,'problem',coalesce(p_problem,'Refused'));
end $$;
reset role;
revoke all on function fabrik_private.log_refusal(text,text,text,text,text) from public, anon, authenticated;
grant execute on function fabrik_private.log_refusal(text,text,text,text,text) to fabrik_writer;

-- Who may read which refusals: the refused actor their own, an administrator each one outside a
-- private scope, and a private scope's owner those in it.
drop policy if exists refusal_event_reader_read on fabrik.refusal_event;
create policy refusal_event_reader_read on fabrik.refusal_event for select to fabrik_reader
 using (actor_id=(select (fabrik_private.current_actor()).actor_id)
 or ((select (fabrik_private.current_actor()).authority_class)='administrator' and (scope_id is null or fabrik_private.scope_owner(scope_id) is null))
 or (scope_id is not null and fabrik_private.scope_owner(scope_id)=(select (fabrik_private.current_actor()).actor_id)));

-- The bodies of the functions that change data, as they were, each under its name without fabrik_. A
-- body that calls another calls its body, so a refusal there still undoes the whole call.
grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
CREATE OR REPLACE FUNCTION fabrik_private.grant_permission(p_issuance_request_id uuid, p_executor_id uuid, p_scope_id uuid, p_record_kinds text[], p_record_id uuid, p_actions text[], p_expires_at timestamp with time zone, p_reason text, p_own_records boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare a fabrik.actor; e fabrik.actor; z fabrik.authorisation; h text; req jsonb; own uuid;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 -- In a private scope, its owner gives every grant; elsewhere, an administrator.
 own:=fabrik_private.scope_owner(p_scope_id);
 if own is not null then
  if a.actor_id<>own then raise exception 'Only the scope''s owner gives grants in a private scope' using errcode='42501'; end if;
 elsif a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 select * into e from fabrik.actor where actor_id=p_executor_id and enabled;
 if not found then raise exception 'Executor unavailable' using errcode='22023'; end if;
 if p_scope_id is null or not exists(select 1 from fabrik.scope where scope_id=p_scope_id and enabled) then raise exception 'Scope unavailable' using errcode='22023'; end if;
 req:=jsonb_build_object('scope_id',p_scope_id,'operation','grant','executor',p_executor_id,'kinds',p_record_kinds,'record',p_record_id,'actions',p_actions,'expiry',p_expires_at,'reason',p_reason)
  ||case when coalesce(p_own_records,false) then jsonb_build_object('own_records',true) else '{}'::jsonb end;
 h:=fabrik_private.canonical_request_hash(req,a.actor_id,e.accountable_human_id);
 select * into z from fabrik.authorisation where issued_by_actor_id=a.actor_id and issuance_request_id=p_issuance_request_id;
 if found then
  if z.issuance_hash<>h then raise exception 'Issuance retry differs' using errcode='22023'; end if;
  return to_jsonb(z);
 end if;
 if p_expires_at is not null and (not isfinite(p_expires_at) or p_expires_at<=clock_timestamp()) then raise exception 'Expiry must be in the future' using errcode='22023'; end if;
 if p_record_id is not null and not exists(select 1 from fabrik.record where record_id=p_record_id and scope_id=p_scope_id and kind=any(p_record_kinds)) then
  raise exception 'Record scope does not match kinds' using errcode='22023';
 end if;
 if coalesce(p_own_records,false) then
  if p_record_id is not null then raise exception 'A grant limited to own records covers no single record' using errcode='22023'; end if;
  if p_actions is null or 'delete'=any(p_actions) then raise exception 'A grant limited to own records does not carry delete' using errcode='22023'; end if;
  if not 'read'=any(p_actions) then raise exception 'A grant limited to own records carries read' using errcode='22023'; end if;
 end if;
 insert into fabrik.authorisation(scope_id,executor_actor_id,accountable_human_id,issued_by_actor_id,mode,issuance_request_id,issuance_hash,record_kinds,record_id,allowed_actions,own_records,expires_at,reason)
 values(p_scope_id,e.actor_id,e.accountable_human_id,a.actor_id,'standing_permission',p_issuance_request_id,h,p_record_kinds,p_record_id,p_actions,coalesce(p_own_records,false),p_expires_at,p_reason) returning * into z;
 return to_jsonb(z);
end $function$
;

create or replace function fabrik_private.grant_permission(p_issuance_request_id uuid,p_executor_id uuid,p_record_kinds text[],p_record_id uuid,p_actions text[],p_expires_at timestamptz,p_reason text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
begin raise exception 'scope_id is required; use the scoped grant function' using errcode='22023'; end $$;

CREATE OR REPLACE FUNCTION fabrik_private.approve_change(p_issuance_request_id uuid, p_executor_id uuid, p_request jsonb, p_expires_at timestamp with time zone, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare a fabrik.actor; e fabrik.actor; z fabrik.authorisation; ih text; rh text; actions text[]; existing_id uuid; own uuid;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 -- In a private scope, its owner approves every change; elsewhere, an administrator.
 own:=fabrik_private.scope_owner(case when p_request->>'scope_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (p_request->>'scope_id')::uuid end);
 if own is not null then
  if a.actor_id<>own then raise exception 'Only the scope''s owner approves changes in a private scope' using errcode='42501'; end if;
 elsif a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 if p_request ? 'operation' then
  if a.actor_kind<>'human' then raise exception 'Record deletion needs a human administrator''s approval' using errcode='42501'; end if;
 else
  perform fabrik_private.validate_shape(p_request);
 end if;
 select * into e from fabrik.actor where actor_id=p_executor_id and enabled;
 if not found then raise exception 'Executor unavailable' using errcode='22023'; end if;
 if e.requires_human_approval and a.actor_kind<>'human' then raise exception 'Executor requires human-issued approval' using errcode='42501'; end if;
 perform fabrik_private.assert_request_scope(p_request,e.actor_id);
 rh:=fabrik_private.canonical_request_hash(p_request,e.actor_id,e.accountable_human_id);
 ih:=fabrik_private.canonical_request_hash(jsonb_build_object('operation','approve','request',p_request,'executor',p_executor_id,'expiry',p_expires_at,'reason',p_reason),a.actor_id,e.accountable_human_id);
 select * into z from fabrik.authorisation where issued_by_actor_id=a.actor_id and issuance_request_id=p_issuance_request_id;
 if found then
  if z.issuance_hash<>ih then raise exception 'Issuance retry differs' using errcode='22023'; end if;
  return to_jsonb(z);
 end if;
 if p_expires_at is null or not isfinite(p_expires_at) or p_expires_at<=clock_timestamp() then raise exception 'Exact approval needs future expiry' using errcode='22023'; end if;
 actions:=case when p_request ? 'operation' then fabrik_private.validate_deletion(p_request) else fabrik_private.validate_version(p_request) end;
 select record_id into existing_id from fabrik.record where record_id=(p_request->>'record_id')::uuid;
 insert into fabrik.authorisation(scope_id,executor_actor_id,accountable_human_id,issued_by_actor_id,mode,issuance_request_id,issuance_hash,record_kinds,record_id,allowed_actions,request_id,request_payload,request_hash,expires_at,reason)
 values((p_request->>'scope_id')::uuid,e.actor_id,e.accountable_human_id,a.actor_id,'explicit_approval',p_issuance_request_id,ih,array[p_request->>'kind'],existing_id,actions,
  (p_request->>'request_id')::uuid,p_request,rh,p_expires_at,p_reason) returning * into z;
 return to_jsonb(z);
end $function$
;

create or replace function fabrik_private.revoke_authorisation(p_authorisation_id uuid,p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; z fabrik.authorisation; own uuid;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 select * into z from fabrik.authorisation where authorisation_id=p_authorisation_id;
 -- In a private scope, its owner ends every grant; elsewhere, an administrator.
 own:=fabrik_private.scope_owner(z.scope_id);
 if own is not null then
  if a.actor_id<>own then raise exception 'Only the scope''s owner ends grants in a private scope' using errcode='42501'; end if;
 elsif a.authority_class<>'administrator' then raise exception 'Administrator authority required' using errcode='42501'; end if;
 if p_reason is null or length(btrim(p_reason)) not between 1 and 4000 then raise exception 'Revocation reason required' using errcode='22023'; end if;
 if z.authorisation_id is null then raise exception 'Authorisation unavailable' using errcode='22023'; end if;
 if z.revoked_at is not null then return to_jsonb(z); end if;
 update fabrik.authorisation set revoked_at=clock_timestamp(),revoked_by_actor_id=a.actor_id,revocation_reason=p_reason
 where authorisation_id=p_authorisation_id returning * into z;
 return to_jsonb(z);
end $$;

CREATE OR REPLACE FUNCTION fabrik_private.save_version(p_request jsonb, p_authorisation_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare a fabrik.actor; z fabrik.authorisation; v fabrik.record_version; oldv fabrik.record_version;
 h text; actions text[]; aid uuid:=p_authorisation_id; l jsonb; rid uuid; vnum integer; vid uuid; t timestamptz; w jsonb:='[]'::jsonb; k text; own uuid;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 perform fabrik_private.validate_shape(p_request);
 rid:=(p_request->>'record_id')::uuid;
 -- The record and each record it links to stay as they are until the save ends: a deletion or a
 -- move waits. Other saves go on.
 perform fabrik_private.hold_records(rid||fabrik_private.link_targets(p_request),false);
 perform fabrik_private.assert_request_scope(p_request,a.actor_id);
 h:=fabrik_private.canonical_request_hash(p_request,a.actor_id,a.accountable_human_id);
 select * into v from fabrik.record_version where request_id=(p_request->>'request_id')::uuid;
 if found then
  if v.executor_actor_id<>a.actor_id or v.request_hash<>h or not fabrik_private.can_read_record(v.record_id) then
   raise exception 'Save retry unavailable or different' using errcode='42501';
  end if;
  return to_jsonb(v)||jsonb_build_object('scope_id',(p_request->>'scope_id')::uuid,'warnings',w);
 end if;
 actions:=fabrik_private.validate_version(p_request);
 if aid is null then
  -- A person approves their own change where they approve others': as an administrator outside a
  -- private scope, or as a private scope's owner in it.
  own:=fabrik_private.scope_owner((p_request->>'scope_id')::uuid);
  if a.actor_kind<>'human' or (own is null and a.authority_class<>'administrator') or (own is not null and a.actor_id<>own) then
   raise exception 'Supply the id of a grant or approval that covers this change' using errcode='42501';
  end if;
  aid:=(fabrik_private.approve_change((p_request->>'request_id')::uuid,a.actor_id,p_request,clock_timestamp()+interval '5 minutes',p_request->>'reason')->>'authorisation_id')::uuid;
 end if;
 perform fabrik_private.hold_approval(aid);
 z:=fabrik_private.assert_authority(p_request,aid,actions);
 select * into oldv from fabrik.record_version where record_id=rid order by change_no desc limit 1;
 -- check_version refused a save from an older version. A save of the same record kept since, while this
 -- one waited for a lock, is refused here.
 if oldv.version_id is distinct from (p_request->>'expected_previous_version_id')::uuid then
  raise exception 'This record was changed by another save. Read it again, then save again.' using errcode='40001';
 end if;
 t:=clock_timestamp(); vid:=gen_random_uuid(); vnum:=coalesce(oldv.version_number,0)+1;
 begin
  if oldv.version_id is null then
   insert into fabrik.record(record_id,kind,scope_id,created_by,created_at) values(rid,p_request->>'kind',(p_request->>'scope_id')::uuid,a.actor_id,t);
  end if;
  insert into fabrik.record_version(version_id,record_id,version_number,previous_version_id,change_no,request_id,request_hash,recorded_at,
   executor_actor_id,accountable_human_id,authority_mode,authorisation_id,title,change_reason,payload)
  values(vid,rid,vnum,oldv.version_id,nextval('fabrik.change_no_seq'::regclass),(p_request->>'request_id')::uuid,h,t,
   a.actor_id,a.accountable_human_id,z.mode,z.authorisation_id,p_request->>'title',p_request->>'reason',fabrik_private.with_owner_label(p_request)->'payload') returning * into v;
 exception when unique_violation then
  -- Another save of the same record, or of the same request, finished first.
  get stacked diagnostics k=constraint_name;
  if k in ('record_pkey','record_version_record_id_version_number_key','record_version_request_id_key') then
   raise exception 'This record was changed by another save. Read it again, then save again.' using errcode='40001';
  end if;
  raise;
 end;
 perform set_config('fabrik.saving_version',vid::text,true);
 for l in select value from jsonb_array_elements(p_request->'links') loop
  insert into fabrik.version_link(source_version_id,target_version_id,relation,locator,note)
   values(vid,(l->>'target_version_id')::uuid,l->>'relation',l->>'locator',l->>'note');
 end loop;
 perform set_config('fabrik.saving_version','',true);
 if z.mode='explicit_approval' then
  update fabrik.authorisation set consumed_version_id=vid where authorisation_id=z.authorisation_id;
 end if;
 return to_jsonb(v)||jsonb_build_object('scope_id',(p_request->>'scope_id')::uuid,'warnings',w);
end $function$
;

-- Deletes a record's content under an exact approval, used once: a human administrator's, or, in a
-- private scope, its owner's. The actor needs a live grant with delete for the record's kind, unless
-- an administrator outside a private scope.
create or replace function fabrik_private.delete_record(p_request jsonb, p_authorisation_id uuid default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; z fabrik.authorisation; d fabrik.record_deletion; actions text[]; own uuid;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if jsonb_typeof(p_request) is distinct from 'object' or p_request->>'operation' is distinct from 'delete' then
  raise exception 'A deletion request has operation delete' using errcode='22023';
 end if;
 select * into d from fabrik.record_deletion where request_id=(p_request->>'request_id')::uuid;
 if found then
  if d.executor_actor_id<>a.actor_id or d.record_id::text is distinct from p_request->>'record_id' then
   raise exception 'Deletion retry unavailable or different' using errcode='42501';
  end if;
  return to_jsonb(d);
 end if;
 -- The record waits for the saves under way on it and on records linking to it, and holds off new ones.
 perform fabrik_private.hold_records(array[(p_request->>'record_id')::uuid],true);
 perform fabrik_private.assert_request_scope(p_request,a.actor_id);
 actions:=fabrik_private.validate_deletion(p_request);
 if p_authorisation_id is null then raise exception 'Record deletion needs an approval' using errcode='42501'; end if;
 perform fabrik_private.hold_approval(p_authorisation_id);
 z:=fabrik_private.assert_authority(p_request,p_authorisation_id,actions);
 own:=fabrik_private.scope_owner((p_request->>'scope_id')::uuid);
 if own is not null then
  if z.mode<>'explicit_approval' or z.issued_by_actor_id<>own then
   raise exception 'Record deletion in a private scope needs its owner''s approval' using errcode='42501';
  end if;
 elsif z.mode<>'explicit_approval' or not exists(select 1 from fabrik.actor where actor_id=z.issued_by_actor_id and actor_kind='human' and authority_class='administrator') then
  raise exception 'Record deletion needs a human administrator''s approval' using errcode='42501';
 end if;
 if (own is not null or a.authority_class<>'administrator') and not exists(select 1 from fabrik.authorisation g where g.executor_actor_id=a.actor_id
   and g.scope_id=(p_request->>'scope_id')::uuid and g.mode='standing_permission' and 'delete'=any(g.allowed_actions)
   and p_request->>'kind'=any(g.record_kinds) and (g.record_id is null or g.record_id=(p_request->>'record_id')::uuid)
   and fabrik_private.authority_live(g.authorisation_id)) then
  raise exception 'Action outside authority scope' using errcode='42501';
 end if;
 d:=fabrik_private.erase_record(p_request,z.authorisation_id,a.actor_id,a.accountable_human_id);
 update fabrik.authorisation set consumed_deletion_id=d.deletion_id where authorisation_id=z.authorisation_id;
 return to_jsonb(d);
end $$;

-- Moves the records in a request from fabrik_preview_move, unchanged but for its reason. Refused when
-- anything the preview showed has changed. A person who owns each private scope of the two moves
-- them, and is an administrator where either is not private.
create or replace function fabrik_private.move_records(p_request jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; f jsonb; ids uuid[]; to_scope fabrik.scope; k text; m fabrik.record_move;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or (a.authority_class<>'administrator' and not exists(select 1 from fabrik_private.granting_scopes())) then
  raise exception 'Only a person who is an administrator moves records' using errcode='42501';
 end if;
 perform fabrik_private.require_object(p_request,array['operation','request_id','from_scope_id','from_scope_name','to_scope_id','to_scope_name',
  'records','reason','outside_links','refused','losing_access','gaining_access']);
 if p_request->>'operation' is distinct from 'move' then raise exception 'A move request has operation move' using errcode='22023'; end if;
 foreach k in array array['request_id','from_scope_id','to_scope_id'] loop
  perform fabrik_private.require_text(p_request,k,false,36,true); perform (p_request->>k)::uuid;
 end loop;
 perform fabrik_private.require_array(p_request,'records',10000);
 ids:=array(select (x->>'record_id')::uuid from jsonb_array_elements(p_request->'records') x order by 1);
 select * into m from fabrik.record_move where request_id=(p_request->>'request_id')::uuid limit 1;
 if found then
  if m.executor_actor_id<>a.actor_id or ids is distinct from array(select record_id from fabrik.record_move where request_id=m.request_id order by 1) then
   raise exception 'Move retry unavailable or different' using errcode='42501';
  end if;
  return fabrik_private.move_result(m.request_id);
 end if;
 if jsonb_typeof(p_request->'reason') is distinct from 'string' or btrim(p_request->>'reason')='' then
  raise exception 'Give the reason for the move, as p_reason when previewing it' using errcode='22023';
 end if;
 perform fabrik_private.require_text(p_request,'reason',false,4000,true);
 if cardinality(ids)=0 then raise exception 'Name the records to move' using errcode='22023'; end if;
 select * into to_scope from fabrik.scope where scope_id=(p_request->>'to_scope_id')::uuid and enabled;
 if not found then raise exception 'Scope unavailable' using errcode='42501'; end if;
 -- The records wait for the saves under way on them and on records linking to them, and hold off new ones.
 perform fabrik_private.hold_records(ids,true);
 f:=fabrik_private.move_facts(ids,to_scope.scope_id);
 if not fabrik_private.can_move(a.actor_id,(f->>'from_scope_id')::uuid,to_scope.scope_id) then
  raise exception 'Only the owner of a private scope moves records into or out of it, and only an administrator moves them elsewhere' using errcode='42501';
 end if;
 if f->'from_scope_id' is distinct from p_request->'from_scope_id' or f->'records' is distinct from p_request->'records'
  or f->'outside_links' is distinct from p_request->'outside_links' or f->'refused' is distinct from p_request->'refused'
  or f->'losing_access' is distinct from p_request->'losing_access' or f->'gaining_access' is distinct from p_request->'gaining_access' then
  raise exception 'The move has changed; preview it again' using errcode='23514';
 end if;
 if (f->>'from_scope_id')::uuid=to_scope.scope_id then raise exception 'The records are already in %',to_scope.display_name using errcode='22023'; end if;
 if jsonb_array_length(f->'outside_links')>0 then
  raise exception 'A record outside the move links to or from one in it. Add it to the move, or save a version without the link' using errcode='23514';
 end if;
 if jsonb_array_length(f->'refused')>0 then raise exception 'The preview refuses the move: %',f->'refused' using errcode='23514'; end if;
 return fabrik_private.move_records(p_request,a.actor_id,f);
end $$;

-- Changes a scope's name, its description, or both. The scope is named by its id, code or name.
-- Its id, code and files stay the same. A person who is an administrator renames a scope that is
-- not private, and its owner renames a private one.
create or replace function fabrik_private.rename_scope(p_scope text, p_display_name text default null, p_description text default null, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; sc fabrik.scope; n text:=nullif(btrim(coalesce(p_display_name,'')),''); d text:=nullif(btrim(coalesce(p_description,'')),'');
 clash fabrik.scope;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or (a.authority_class<>'administrator' and not exists(select 1 from fabrik_private.granting_scopes())) then
  raise exception 'Only a person who is an administrator renames a scope' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for the change, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 sc:=fabrik_private.named_scope(p_scope);
 if sc.is_private then
  if a.actor_id<>sc.owner_actor_id then raise exception 'Only the scope''s owner renames a private scope' using errcode='42501'; end if;
 elsif a.authority_class<>'administrator' then raise exception 'Only a person who is an administrator renames a scope' using errcode='42501'; end if;
 if n is null and d is null then raise exception 'Give the new name, as p_display_name, or the new description, as p_description' using errcode='22023'; end if;
 if length(n)>200 then raise exception 'A scope''s name is at most 200 characters' using errcode='22023'; end if;
 if length(d)>4000 then raise exception 'A scope''s description is at most 4000 characters' using errcode='22023'; end if;
 if n=sc.display_name then n:=null; end if;
 if d=sc.description then d:=null; end if;
 if n is null and d is null then raise exception 'The scope % already has that name and description',sc.display_name using errcode='22023'; end if;
 select * into clash from fabrik.scope x where x.scope_id<>sc.scope_id and lower(n) in (lower(btrim(x.display_name)),lower(x.code)) limit 1;
 if found then
  raise exception 'Another scope has the name or code "%": % (code %)',n,clash.display_name,clash.code using errcode='23505';
 end if;
 return fabrik_private.rename_scope(sc.scope_id,n,d,a.actor_id,btrim(p_reason));
end $$;

-- Deletes a scope that holds no record and no file, with its grants and bucket. The scope is named
-- by its id, code or name. A person who is an administrator deletes a scope that is not private,
-- and its owner deletes a private one.
create or replace function fabrik_private.delete_scope(p_scope text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; sc fabrik.scope;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or (a.authority_class<>'administrator' and not exists(select 1 from fabrik_private.granting_scopes())) then
  raise exception 'Only a person who is an administrator deletes a scope' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for the deletion, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 sc:=fabrik_private.named_scope(p_scope);
 if sc.is_private then
  if a.actor_id<>sc.owner_actor_id then raise exception 'Only the scope''s owner deletes a private scope' using errcode='42501'; end if;
 elsif a.authority_class<>'administrator' then raise exception 'Only a person who is an administrator deletes a scope' using errcode='42501'; end if;
 if sc.code in ('general','routines','reference','administration') then
  raise exception 'The scope % is part of fabrik''s setup and is not deleted',sc.display_name using errcode='42501';
 end if;
 return fabrik_private.delete_scope(sc.scope_id,a.actor_id,btrim(p_reason));
end $$;

create or replace function fabrik_private.add_scope(p_code text, p_display_name text, p_description text, p_reason text default null,
 p_private boolean default false, p_owner text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; c text:=btrim(coalesce(p_code,'')); n text:=btrim(coalesce(p_display_name,'')); d text:=btrim(coalesce(p_description,''));
 private boolean:=coalesce(p_private,false); o uuid; people jsonb; clash fabrik.scope;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator adds a scope' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for the change, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 if not private and p_owner is not null then raise exception 'Only a private scope has an owner' using errcode='22023'; end if;
 if c !~ '^[a-z][a-z0-9_]{0,62}$' then
  raise exception 'A scope''s code is lower case letters, digits and underscores, starting with a letter, at most 63 characters' using errcode='22023';
 end if;
 if private and (c in ('general','routines','reference') or starts_with(c,'sessions_')) then
  raise exception 'The code % is kept for fabrik''s own scopes',c using errcode='22023';
 end if;
 if n='' or length(n)>200 then raise exception 'Give the scope''s name, at most 200 characters, as p_display_name' using errcode='22023'; end if;
 if d='' or length(d)>4000 then raise exception 'Give what the scope covers, at most 4000 characters, as p_description' using errcode='22023'; end if;
 select * into clash from fabrik.scope x where c=x.code or lower(n) in (lower(btrim(x.display_name)),lower(x.code)) limit 1;
 if found then
  raise exception 'Another scope has the name or code "%": % (code %)',case when c=clash.code then c else n end,clash.display_name,clash.code using errcode='23505';
 end if;
 if private then
  if p_owner is null then
   o:=a.actor_id;
  else
   people:=fabrik_private.named_people((select coalesce(jsonb_agg(jsonb_build_object('actor_id',x.actor_id,'display_name',x.display_name)),'[]'::jsonb)
    from fabrik.actor x where x.actor_kind='human' and x.enabled),p_owner);
   if jsonb_array_length(people)=0 then raise exception 'No enabled person has a name with "%"',p_owner using errcode='22023'; end if;
   if jsonb_array_length(people)>1 then
    raise exception 'More than one person fits "%": %',p_owner,(select string_agg(x->>'display_name',', ') from jsonb_array_elements(people) x) using errcode='22023';
   end if;
   o:=(people->0->>'actor_id')::uuid;
  end if;
 end if;
 return fabrik_private.add_scope(c,n,d,private,o,a.actor_id,btrim(p_reason));
end $$;

-- Hands a private scope to another person, named by words of their name among the people who can
-- read the whole scope. Only its owner hands it on. Each grant the old owner gave there ends, their
-- own among them, and the new owner holds a full grant.
create or replace function fabrik_private.hand_on_scope(p_scope text, p_person text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; sc fabrik.scope; people jsonb;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for handing the scope on, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 sc:=fabrik_private.named_scope(p_scope);
 if not sc.is_private then raise exception 'Only a private scope is handed on' using errcode='22023'; end if;
 if a.actor_id is distinct from sc.owner_actor_id then raise exception 'Only the scope''s owner hands it on' using errcode='42501'; end if;
 if btrim(coalesce(p_person,''))='' then raise exception 'Name the person to hand the scope to, as p_person' using errcode='22023'; end if;
 people:=fabrik_private.named_people((select coalesce(jsonb_agg(jsonb_build_object('actor_id',x.actor_id,'display_name',x.display_name)),'[]'::jsonb)
  from fabrik.actor x where x.actor_kind='human' and x.enabled and x.actor_id<>a.actor_id
   and fabrik_private.scope_read_for(x.actor_id,sc.scope_id,null,null)),p_person);
 if jsonb_array_length(people)=0 then
  raise exception 'No other person who can read % has a name with "%". Give them read in the scope first, with fabrik_grant_permission',sc.display_name,p_person using errcode='22023';
 end if;
 if jsonb_array_length(people)>1 then
  raise exception 'More than one person fits "%": %',p_person,(select string_agg(x->>'display_name',', ') from jsonb_array_elements(people) x) using errcode='22023';
 end if;
 return fabrik_private.hand_on_scope(sc.scope_id,(people->0->>'actor_id')::uuid,a.actor_id,btrim(p_reason));
end $$;

reset role;
revoke create on schema fabrik_private from fabrik_writer;
create or replace function fabrik_private.save_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb default '[]', p_replace boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text; saver uuid; x jsonb; cls text; rel fabrik.glossary_term; types jsonb:='{}'::jsonb;
 ents jsonb:='[]'::jsonb; rels jsonb:='[]'::jsonb; src text; tgt text;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.save_extraction(uuid,jsonb,jsonb,uuid,text,boolean)') is null then
  raise exception 'File search''s graph is not set up yet: ask the administrator to run file-search.sql' using errcode='55000';
 end if;
 select v.bucket_id into b from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id where c.chunk_id=p_chunk;
 if b is null or not exists(select 1 from fabrik.scope where code=b) or b not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Chunk unavailable: no chunk with the id "%" in a scope you may read',p_chunk using errcode='42501';
 end if;
 if b not in (select fabrik_storage.usable_buckets('create')) then
  raise exception 'Saving a chunk''s entities and relations needs create permission in its scope' using errcode='42501';
 end if;
 if coalesce(p_replace,false) then
  select x.saved_by into saver from file_search.chunk_extraction x where x.chunk_id=p_chunk;
  if saver is not null and saver<>a.actor_id and a.authority_class<>'administrator' then
   raise exception 'Only the actor who saved this chunk''s entities and relations, or an administrator, may replace them: %',fabrik_private.actor_name(saver) using errcode='42501';
  end if;
 end if;
 if jsonb_typeof(coalesce(p_entities,'[]'::jsonb))<>'array' or jsonb_typeof(coalesce(p_relations,'[]'::jsonb))<>'array' then
  raise exception 'Entities and relations are each a list' using errcode='22023';
 end if;
 for x in select value from jsonb_array_elements(coalesce(p_entities,'[]'::jsonb)) loop
  cls:=(select g.term from fabrik.glossary_term g where g.kind='class' and lower(g.term)=lower(btrim(coalesce(x->>'type',''))));
  if cls is null then
   raise exception 'The entity "%" has the type "%", which is not a class in the glossary. An entity''s type is one of the classes fabrik_get_unextracted lists',
    x->>'name',coalesce(x->>'type','') using errcode='23514';
  end if;
  ents:=ents||jsonb_build_array(x||jsonb_build_object('type',cls));
  types:=types||jsonb_build_object(file_search.graph_key(x->>'name'),cls);
 end loop;
 for x in select value from jsonb_array_elements(coalesce(p_relations,'[]'::jsonb)) loop
  select g.* into rel from fabrik.glossary_term g where g.kind='relationship' and lower(g.term)=lower(btrim(coalesce(x->>'relationship','')));
  if rel.term is null then
   raise exception 'The relation from "%" to "%" names "%", which is not a relationship in the glossary. A relation names one of the relationships fabrik_get_unextracted lists',
    x->>'source',x->>'target',coalesce(x->>'relationship','') using errcode='23514';
  end if;
  src:=types->>file_search.graph_key(x->>'source'); tgt:=types->>file_search.graph_key(x->>'target');
  if src is not null and tgt is not null and (src<>rel.from_class or tgt<>rel.to_class) then
   raise exception 'The relationship "%" goes from a % to a %, and "%" is a % and "%" a %',rel.term,rel.from_class,rel.to_class,
    x->>'source',src,x->>'target',tgt using errcode='23514';
  end if;
  rels:=rels||jsonb_build_array(x||jsonb_build_object('keywords',jsonb_build_array(rel.term)||case jsonb_typeof(x->'keywords') when 'array' then x->'keywords'
   when 'string' then to_jsonb(string_to_array(x->>'keywords',',')) else '[]'::jsonb end));
 end loop;
 return file_search.save_extraction(p_chunk,ents,rels,a.actor_id,a.display_name,coalesce(p_replace,false));
end $$;
revoke all on function fabrik_private.grant_permission(uuid,uuid,uuid,text[],uuid,text[],timestamptz,text,boolean),
 fabrik_private.grant_permission(uuid,uuid,text[],uuid,text[],timestamptz,text),
 fabrik_private.approve_change(uuid,uuid,jsonb,timestamptz,text),
 fabrik_private.revoke_authorisation(uuid,text),
 fabrik_private.save_version(jsonb,uuid),
 fabrik_private.delete_record(jsonb,uuid),
 fabrik_private.move_records(jsonb),
 fabrik_private.rename_scope(text,text,text,text),
 fabrik_private.delete_scope(text,text),
 fabrik_private.add_scope(text,text,text,text,boolean,text),
 fabrik_private.hand_on_scope(text,text,text),
 fabrik_private.save_extraction(uuid,jsonb,jsonb,boolean) from public, anon, authenticated;

-- Each function that changes data runs its body. On a permission refusal, the body's work is
-- undone, the refusal is logged, and the call answers {"refused": true, "problem": <fabrik's message>}
-- in place of the error. Any other error is raised as before.
grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
CREATE OR REPLACE FUNCTION fabrik.fabrik_grant_permission(p_issuance_request_id uuid, p_executor_id uuid, p_scope_id uuid, p_record_kinds text[], p_record_id uuid, p_actions text[], p_expires_at timestamp with time zone, p_reason text, p_own_records boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare m text; c text;
begin
 return fabrik_private.grant_permission(p_issuance_request_id,p_executor_id,p_scope_id,p_record_kinds,p_record_id,p_actions,p_expires_at,p_reason,p_own_records);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_grant_permission',m,p_scope_id::text,array_to_string(p_record_kinds,', '),p_record_id::text);
end $function$
;

create or replace function fabrik.fabrik_grant_permission(p_issuance_request_id uuid,p_executor_id uuid,p_record_kinds text[],p_record_id uuid,p_actions text[],p_expires_at timestamptz,p_reason text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_private.grant_permission(p_issuance_request_id,p_executor_id,p_record_kinds,p_record_id,p_actions,p_expires_at,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_grant_permission',m,null,array_to_string(p_record_kinds,', '),p_record_id::text);
end $$;

CREATE OR REPLACE FUNCTION fabrik.fabrik_approve_change(p_issuance_request_id uuid, p_executor_id uuid, p_request jsonb, p_expires_at timestamp with time zone, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare m text; c text;
begin
 return fabrik_private.approve_change(p_issuance_request_id,p_executor_id,p_request,p_expires_at,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_approve_change',m,p_request->>'scope_id',p_request->>'kind',p_request->>'record_id');
end $function$
;

create or replace function fabrik.fabrik_revoke_authorisation(p_authorisation_id uuid,p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_private.revoke_authorisation(p_authorisation_id,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_revoke_authorisation',m,(select z.scope_id::text from fabrik.authorisation z where z.authorisation_id=p_authorisation_id),null,null);
end $$;

CREATE OR REPLACE FUNCTION fabrik.fabrik_save_version(p_request jsonb, p_authorisation_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog'
 SET "TimeZone" TO 'UTC'
AS $function$
declare m text; c text;
begin
 return fabrik_private.save_version(p_request,p_authorisation_id);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_save_version',m,p_request->>'scope_id',p_request->>'kind',p_request->>'record_id');
end $function$
;

create or replace function fabrik.fabrik_delete_record(p_request jsonb, p_authorisation_id uuid default null)
returns jsonb language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.delete_record(p_request,p_authorisation_id);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_delete_record',m,p_request->>'scope_id',p_request->>'kind',p_request->>'record_id');
end $$;

create or replace function fabrik.fabrik_move_records(p_request jsonb) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.move_records(p_request);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_move_records',m,p_request->>'from_scope_id',null,null);
end $$;

create or replace function fabrik.fabrik_rename_scope(p_scope text, p_display_name text default null, p_description text default null, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.rename_scope(p_scope,p_display_name,p_description,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_rename_scope',m,p_scope,null,null);
end $$;

create or replace function fabrik.fabrik_delete_scope(p_scope text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.delete_scope(p_scope,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_delete_scope',m,p_scope,null,null);
end $$;

-- Adds a scope, with its private bucket for files. Only a person who is an administrator adds one,
-- giving the reason. The code is lower case letters, digits and underscores, starting with a letter;
-- no other scope may have the same code or name. A private scope's owner is the person named as
-- p_owner, by their id or words of their name, or the administrator themselves; it opens to its
-- owner with a full grant.
create or replace function fabrik.fabrik_add_scope(p_code text, p_display_name text, p_description text, p_reason text default null,
 p_private boolean default false, p_owner text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.add_scope(p_code,p_display_name,p_description,p_reason,p_private,p_owner);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_add_scope',m,null,null,null);
end $$;

create or replace function fabrik.fabrik_hand_on_scope(p_scope text, p_person text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.hand_on_scope(p_scope,p_person,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_hand_on_scope',m,p_scope,null,null);
end $$;

reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_add_scope(text,text,text,text,boolean,text), fabrik.fabrik_hand_on_scope(text,text,text), fabrik.fabrik_find_actors(text) from public, anon;
grant execute on function fabrik.fabrik_add_scope(text,text,text,text,boolean,text), fabrik.fabrik_hand_on_scope(text,text,text), fabrik.fabrik_find_actors(text) to authenticated;
create or replace function fabrik.fabrik_save_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb default '[]', p_replace boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_private.save_extraction(p_chunk,p_entities,p_relations,p_replace);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_save_extraction',m,(select v.bucket_id from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id where c.chunk_id=p_chunk),null,null);
end $$;

-- The task functions' bodies, as they were, each under its name without fabrik_. A task function saves
-- through save_version's body, so a refusal raises and undoes all of the task function's saves, and
-- the task function's wrapper alone logs it.
set role fabrik_owner;
grant create on schema fabrik_task to fabrik_writer;
reset role;
set role fabrik_writer;
create or replace function fabrik_task.save_version(p_request jsonb, p_authorisation_id uuid) returns jsonb
language sql volatile security definer set search_path=pg_catalog as $$
 select fabrik_private.save_version(p_request,p_authorisation_id)
$$;
reset role;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_writer;
grant create on schema fabrik_task to fabrik_reader;
create or replace function fabrik_task.save(p_request jsonb, p_actions text[], p_preview boolean) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare g uuid:=fabrik_task.grant_for(p_request,p_actions);
begin
 if coalesce(p_preview,false) then
  perform fabrik_task.check_shape(p_request);
  return jsonb_build_object('preview',true,'request',p_request,'authorisation_id',g,'actions',to_jsonb(p_actions));
 end if;
 if (fabrik.fabrik_get_actor()->>'requires_human_approval')::boolean then
  raise exception 'Every save by this actor needs a person''s approval. Save the preview''s request with an approval, as the fabrik:records skill''s section 5 describes'
   using errcode='42501';
 end if;
 return fabrik_task.save_version(p_request,g);
end $$;

-- Logs a task function's refusal as the signed-in actor.
create or replace function fabrik_task.refused(p_function text, p_problem text, p_scope text, p_kind text, p_record text) returns jsonb
language sql volatile security definer set search_path=pg_catalog as $$
 select fabrik_private.log_refusal(p_function,p_problem,p_scope,p_kind,p_record)
$$;
reset role;
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik_task.add_record(p_scope text, p_kind text, p_title text, p_reason text, p_fields jsonb default '{}',
 p_parent text default null, p_preview boolean default false) returns jsonb
language sql set search_path=pg_catalog as $$
 select fabrik_task.add((fabrik_task.scope(p_scope)->>'scope_id')::uuid,p_kind,p_title,p_reason,p_fields,
  case when p_parent is not null then fabrik_task.record_id(p_parent,(fabrik_task.scope(p_scope)->>'scope_id')::uuid) end,p_preview)
$$;

create or replace function fabrik_task.change_record(p_record text, p_reason text, p_fields jsonb default '{}', p_title text default null,
 p_preview boolean default false) returns jsonb
language sql set search_path=pg_catalog as $$
 select fabrik_task.change(fabrik_task.record_id(p_record),p_reason,p_fields,p_title,null,p_preview)
$$;

create or replace function fabrik_task.set_state(p_record text, p_state text, p_reason text, p_note text default null,
 p_preview boolean default false) returns jsonb
language sql set search_path=pg_catalog as $$
 select fabrik_task.change(fabrik_task.record_id(p_record),p_reason,
  jsonb_build_object('state',p_state)||case when p_note is not null then jsonb_build_object('completion_note',p_note) else '{}'::jsonb end,null,null,p_preview)
$$;

create or replace function fabrik_task.link(p_record text, p_target text, p_relation text, p_reason text, p_note text default null,
 p_locator text default null, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record);
begin
 return fabrik_task.change(rid,p_reason,'{}'::jsonb,null,
  fabrik_task.links_with(fabrik_task.latest(rid),fabrik_task.record_id(p_target),p_relation,p_note,p_locator),p_preview);
end $$;

create or replace function fabrik_task.unlink(p_record text, p_target text, p_relation text, p_reason text,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record); tid uuid:=fabrik_task.record_id(p_target); r jsonb:=fabrik_task.latest(rid);
 gone jsonb; links jsonb;
begin
 select coalesce(jsonb_agg(m->'link_id'),'[]'::jsonb) into gone from jsonb_array_elements(fabrik_task.version_links((r->'version'->>'version_id')::uuid)) m
 where m->>'relation'=p_relation and m->>'target_record_id'=tid::text;
 if jsonb_array_length(gone)=0 then raise exception 'The record has no % link to that record',p_relation using errcode='22023'; end if;
 select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('target_version_id',l->'target_version_id','relation',l->'relation','locator',l->'locator','note',l->'note'))
  order by (l->>'link_id')::uuid),'[]'::jsonb) into links
 from jsonb_array_elements(r->'links') l where not gone @> jsonb_build_array(l->'link_id');
 return fabrik_task.change(rid,p_reason,'{}'::jsonb,null,links,p_preview);
end $$;

create or replace function fabrik_task.assign(p_record text, p_person text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record); s uuid:=(fabrik_task.latest(rid)->'version'->>'scope_id')::uuid; people jsonb; who jsonb;
begin
 if p_person is null then return fabrik_task.change(rid,p_reason,'{"assignee_actor_id":null}',null,null,p_preview); end if;
 people:=fabrik.fabrik_find_people(s,p_person)->'items';
 if jsonb_array_length(people)>1 then
  select coalesce(jsonb_agg(x),'[]'::jsonb) into who from jsonb_array_elements(people) x where lower(x->>'display_name')=lower(btrim(p_person));
  if jsonb_array_length(who)=1 then people:=who; end if;
 end if;
 if jsonb_array_length(people)=0 then
  raise exception 'No person who can read % has a name with "%". An administrator can give them read in the scope',fabrik_task.scope_name(s),p_person using errcode='22023';
 end if;
 if jsonb_array_length(people)>1 then
  raise exception 'More than one person fits "%": %',p_person,(select string_agg(x->>'display_name',', ') from jsonb_array_elements(people) x) using errcode='22023';
 end if;
 return fabrik_task.change(rid,p_reason,jsonb_build_object('assignee_actor_id',people->0->'actor_id'),null,null,p_preview);
end $$;

create or replace function fabrik_task.add_blocker(p_task text, p_title text, p_requirements text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare t jsonb:=fabrik_task.task(fabrik_task.record_id(p_task)); tv jsonb:=t->'record'->'version'; idx text; n int; fields jsonb; b jsonb; tl jsonb;
begin
 if tv->'payload' ? 'index' then
  select coalesce(max(substr(x#>>'{}',length(tv->'payload'->>'index')+3)::int),0)+1 into n from jsonb_array_elements(t->'indexes') x
  where starts_with(x#>>'{}',(tv->'payload'->>'index')||'-B') and substr(x#>>'{}',length(tv->'payload'->>'index')+3) ~ '^[0-9]{1,6}$';
  idx:=(tv->'payload'->>'index')||'-B'||n;
 end if;
 if btrim(coalesce(p_requirements,''))='' then raise exception 'Give the blocker''s requirements: what clears it' using errcode='22023'; end if;
 fields:=jsonb_build_object('task_type','blocker','completion_requirements',p_requirements)||case when idx is not null then jsonb_build_object('index',idx) else '{}'::jsonb end
  ||case when tv->'payload' ? 'owner_actor_id' then jsonb_build_object('owner_actor_id',tv->'payload'->'owner_actor_id') else '{}'::jsonb end;
 if coalesce(p_preview,false) then
  return jsonb_build_object('preview',true,'saves',jsonb_build_array(
   jsonb_build_object('new_record',p_title,'kind','activity','fields',fields,'parent',t->'plan_id'),
   jsonb_build_object('record',tv->'title','depends_on',p_title,'blockers_add',p_title)));
 end if;
 b:=fabrik_task.add((tv->>'scope_id')::uuid,'activity',p_title,p_reason,fields,(t->>'plan_id')::uuid,false);
 tl:=fabrik_task.request_links(t->'record')||jsonb_build_array(jsonb_build_object('target_version_id',b->'version_id','relation','depends_on'));
 return jsonb_build_object('blocker',b,'task',fabrik_task.change((tv->>'record_id')::uuid,p_reason,
  jsonb_build_object('blockers',(tv->'payload'->'blockers')||jsonb_build_array(jsonb_build_object('blocker_id',b->'record_id','description',p_title))),null,tl,false));
end $$;

create or replace function fabrik_task.add_deliverable(p_task text, p_title text, p_requirements text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare t jsonb:=fabrik_task.task(fabrik_task.record_id(p_task)); tv jsonb:=t->'record'->'version'; idx text; last text; fields jsonb; d jsonb; tl jsonb;
begin
 if tv->'payload' ? 'index' then
  select max(right(x#>>'{}',1)) into last from jsonb_array_elements(t->'indexes') x
  where length(x#>>'{}')=length(tv->'payload'->>'index')+1 and starts_with(x#>>'{}',tv->'payload'->>'index') and right(x#>>'{}',1) between 'a' and 'z';
  if last='z' then raise exception 'The task has deliverables a to z' using errcode='22023'; end if;
  idx:=(tv->'payload'->>'index')||coalesce(chr(ascii(last)+1),'a');
 end if;
 fields:=jsonb_build_object('task_type','deliverable','completion_requirements',coalesce(p_requirements,''))
  ||case when idx is not null then jsonb_build_object('index',idx) else '{}'::jsonb end
  ||case when tv->'payload' ? 'owner_actor_id' then jsonb_build_object('owner_actor_id',tv->'payload'->'owner_actor_id') else '{}'::jsonb end;
 if coalesce(p_preview,false) then
  return jsonb_build_object('preview',true,'saves',jsonb_build_array(
   jsonb_build_object('new_record',p_title,'kind','activity','fields',fields,'parent',t->'plan_id'),
   jsonb_build_object('record',tv->'title','depends_on',p_title)));
 end if;
 d:=fabrik_task.add((tv->>'scope_id')::uuid,'activity',p_title,p_reason,fields,(t->>'plan_id')::uuid,false);
 tl:=fabrik_task.request_links(t->'record')||jsonb_build_array(jsonb_build_object('target_version_id',d->'version_id','relation','depends_on'));
 return jsonb_build_object('deliverable',d,'task',fabrik_task.change((tv->>'record_id')::uuid,p_reason,'{}'::jsonb,null,tl,false));
end $$;

create or replace function fabrik_task.clear_blocker(p_blocker text, p_note text, p_evidence text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare bid uuid:=fabrik_task.record_id(p_blocker); bv jsonb:=fabrik_task.latest(bid)->'version'; st text; tasks jsonb; x jsonb; saves jsonb:='[]'::jsonb;
 eid uuid; ev jsonb;
begin
 if bv->'payload'->>'task_type' is distinct from 'blocker' then raise exception 'Name a blocker' using errcode='22023'; end if;
 st:=case bv->'payload'->>'state' when 'planned' then 'pending' when 'active' then 'in_progress' when 'on_hold' then 'paused' else bv->'payload'->>'state' end;
 if st not in ('completed','cancelled') then
  if btrim(coalesce(p_note,''))='' then raise exception 'Give the completion note: how the blocker was cleared' using errcode='22023'; end if;
  eid:=fabrik_task.record_id(p_evidence);
  ev:=fabrik_task.latest(eid)->'version';
  if fabrik_task.kind(ev->'payload') is distinct from 'evidence' then raise exception 'Name the evidence that the blocker is cleared' using errcode='22023'; end if;
 end if;
 select coalesce(jsonb_agg(a order by a->>'record_id'),'[]'::jsonb) into tasks from jsonb_array_elements(fabrik_task.activities((bv->>'scope_id')::uuid)) a
  where a->'payload'->'blockers' @> jsonb_build_array(jsonb_build_object('blocker_id',bid::text));
 if coalesce(p_preview,false) then
  return jsonb_build_object('preview',true,'saves',
   case when st in ('pending','paused') then jsonb_build_array(jsonb_build_object('record',bv->'title','state','in_progress')) else '[]'::jsonb end
   ||case when st not in ('completed','cancelled') then jsonb_build_array(jsonb_build_object('record',bv->'title','state','completed','completion_note',p_note,'supports',ev->'title')) else '[]'::jsonb end
   ||coalesce((select jsonb_agg(jsonb_build_object('record',a->'title','blockers_remove',bv->'title')) from jsonb_array_elements(tasks) a),'[]'::jsonb));
 end if;
 if st in ('pending','paused') then saves:=saves||jsonb_build_array(fabrik_task.change(bid,p_reason,'{"state":"in_progress"}',null,null,false)); end if;
 if st not in ('completed','cancelled') then
  saves:=saves||jsonb_build_array(fabrik_task.change(bid,p_reason,jsonb_build_object('state','completed','completion_note',p_note),null,
   fabrik_task.links_with(fabrik_task.latest(bid),eid,'supports',null,null),false));
 end if;
 for x in select value from jsonb_array_elements(tasks) loop
  saves:=saves||jsonb_build_array(fabrik_task.change((x->>'record_id')::uuid,p_reason,
   jsonb_build_object('blockers',(select coalesce(jsonb_agg(k),'[]'::jsonb) from jsonb_array_elements(fabrik_task.latest((x->>'record_id')::uuid)->'version'->'payload'->'blockers') k
    where k->>'blocker_id'<>bid::text)),null,null,false));
 end loop;
 return jsonb_build_object('saves',saves);
end $$;

create or replace function fabrik_task.set_owner(p_record text, p_person text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record); r jsonb:=fabrik_task.latest(rid); s uuid:=(r->'version'->>'scope_id')::uuid; people jsonb; who jsonb;
begin
 if fabrik_task.kind(r->'version'->'payload') is distinct from 'activity' then raise exception 'Only an activity has an owner' using errcode='22023'; end if;
 if btrim(coalesce(p_person,''))='' then raise exception 'Name the person who owns the activity' using errcode='22023'; end if;
 people:=fabrik.fabrik_find_people(s,p_person)->'items';
 if jsonb_array_length(people)>1 then
  select coalesce(jsonb_agg(x),'[]'::jsonb) into who from jsonb_array_elements(people) x where lower(x->>'display_name')=lower(btrim(p_person));
  if jsonb_array_length(who)=1 then people:=who; end if;
 end if;
 if jsonb_array_length(people)=0 then
  raise exception 'No person who can read % has a name with "%". An administrator can give them read in the scope',fabrik_task.scope_name(s),p_person using errcode='22023';
 end if;
 if jsonb_array_length(people)>1 then
  raise exception 'More than one person fits "%": %',p_person,(select string_agg(x->>'display_name',', ') from jsonb_array_elements(people) x) using errcode='22023';
 end if;
 return fabrik_task.change(rid,p_reason,jsonb_build_object('owner_actor_id',people->0->'actor_id'),null,null,p_preview);
end $$;

-- Each task function runs its body, and answers a permission refusal as the functions that change
-- data do.
create or replace function fabrik.fabrik_add_record(p_scope text, p_kind text, p_title text, p_reason text, p_fields jsonb default '{}',
 p_parent text default null, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_task.add_record(p_scope,p_kind,p_title,p_reason,p_fields,p_parent,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_task.refused('fabrik_add_record',m,p_scope,p_kind,null);
end $$;

create or replace function fabrik.fabrik_change_record(p_record text, p_reason text, p_fields jsonb default '{}', p_title text default null,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.change_record(p_record,p_reason,p_fields,p_title,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_record); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_change_record',m,null,null,coalesce(r::text,p_record));
end $$;

create or replace function fabrik.fabrik_set_state(p_record text, p_state text, p_reason text, p_note text default null,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.set_state(p_record,p_state,p_reason,p_note,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_record); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_set_state',m,null,null,coalesce(r::text,p_record));
end $$;

create or replace function fabrik.fabrik_link(p_record text, p_target text, p_relation text, p_reason text, p_note text default null,
 p_locator text default null, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.link(p_record,p_target,p_relation,p_reason,p_note,p_locator,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_record); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_link',m,null,null,coalesce(r::text,p_record));
end $$;

create or replace function fabrik.fabrik_unlink(p_record text, p_target text, p_relation text, p_reason text,
 p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.unlink(p_record,p_target,p_relation,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_record); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_unlink',m,null,null,coalesce(r::text,p_record));
end $$;

create or replace function fabrik.fabrik_assign(p_record text, p_person text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.assign(p_record,p_person,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_record); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_assign',m,null,null,coalesce(r::text,p_record));
end $$;

create or replace function fabrik.fabrik_add_blocker(p_task text, p_title text, p_requirements text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.add_blocker(p_task,p_title,p_requirements,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_task); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_add_blocker',m,null,null,coalesce(r::text,p_task));
end $$;

create or replace function fabrik.fabrik_add_deliverable(p_task text, p_title text, p_requirements text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.add_deliverable(p_task,p_title,p_requirements,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_task); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_add_deliverable',m,null,null,coalesce(r::text,p_task));
end $$;

create or replace function fabrik.fabrik_clear_blocker(p_blocker text, p_note text, p_evidence text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.clear_blocker(p_blocker,p_note,p_evidence,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_blocker); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_clear_blocker',m,null,null,coalesce(r::text,p_blocker));
end $$;

create or replace function fabrik.fabrik_set_owner(p_record text, p_person text, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.set_owner(p_record,p_person,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_record); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_set_owner',m,null,null,coalesce(r::text,p_record));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_reader;
reset role;
revoke all on function fabrik_task.refused(text,text,text,text,text), fabrik_task.save_version(jsonb,uuid), fabrik_task.add_record(text,text,text,text,jsonb,text,boolean), fabrik_task.change_record(text,text,jsonb,text,boolean), fabrik_task.set_state(text,text,text,text,boolean), fabrik_task.link(text,text,text,text,text,text,boolean), fabrik_task.unlink(text,text,text,text,boolean), fabrik_task.assign(text,text,text,boolean), fabrik_task.add_blocker(text,text,text,text,boolean), fabrik_task.add_deliverable(text,text,text,text,boolean), fabrik_task.clear_blocker(text,text,text,text,boolean), fabrik_task.set_owner(text,text,text,boolean) from public, anon;
grant execute on function fabrik_task.refused(text,text,text,text,text), fabrik_task.save_version(jsonb,uuid), fabrik_task.add_record(text,text,text,text,jsonb,text,boolean), fabrik_task.change_record(text,text,jsonb,text,boolean), fabrik_task.set_state(text,text,text,text,boolean), fabrik_task.link(text,text,text,text,text,text,boolean), fabrik_task.unlink(text,text,text,text,boolean), fabrik_task.assign(text,text,text,boolean), fabrik_task.add_blocker(text,text,text,text,boolean), fabrik_task.add_deliverable(text,text,text,text,boolean), fabrik_task.clear_blocker(text,text,text,text,boolean), fabrik_task.set_owner(text,text,text,boolean) to authenticated;

notify pgrst, 'reload schema';

-- ===================================================================
-- 8u. Access templates live in fabrik.
-- ===================================================================
-- An access template is a named set of grants: its code, description, authority class and grants.
-- Each grant names a scope by its code, its record kinds, its actions and whether it is limited to
-- the person's own records. Every signed-in actor reads the templates. Only a person who is an
-- administrator changes one, giving a reason, and each change is logged with the old and new grants.
set role fabrik_owner;
create table if not exists fabrik.access_template (
 code text primary key check (code ~ '^[a-z][a-z0-9_]{0,62}$'),
 description text not null check (length(btrim(description)) between 1 and 4000),
 authority_class text not null check (authority_class in ('restricted','administrator')),
 grants jsonb not null default '[]'::jsonb check (jsonb_typeof(grants)='array'),
 changed_at timestamptz not null default clock_timestamp(),
 changed_by_actor_id uuid references fabrik.actor(actor_id)
);
create index if not exists access_template_actor_idx on fabrik.access_template(changed_by_actor_id);
alter table fabrik.access_template enable row level security;
revoke all on fabrik.access_template from public;

-- Each change to an access template: its code, its description, authority class and grants before
-- (null for a new template) and after, who changed it, when and why. Append-only, written only by
-- fabrik_private.save_access_template.
create table if not exists fabrik.access_template_change (
 event_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 code text not null,
 old_value jsonb,
 new_value jsonb not null,
 changed_by_actor_id uuid not null references fabrik.actor(actor_id),
 reason text not null check (length(btrim(reason)) between 1 and 4000)
);
create index if not exists access_template_change_actor_idx on fabrik.access_template_change(changed_by_actor_id);
create index if not exists access_template_change_time_idx on fabrik.access_template_change(at desc);
alter table fabrik.access_template_change enable row level security;
revoke all on fabrik.access_template_change from public;
grant select on fabrik.access_template_change to fabrik_reader;
drop policy if exists access_template_change_reader_read on fabrik.access_template_change;
create policy access_template_change_reader_read on fabrik.access_template_change for select to fabrik_reader using (true);

create or replace function fabrik_private.guard_access_template_change()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 raise exception 'The access template log is append-only' using errcode='23514';
end $$;
revoke all on function fabrik_private.guard_access_template_change() from public, anon, authenticated;
drop trigger if exists access_template_change_immutable on fabrik.access_template_change;
create trigger access_template_change_immutable before update or delete on fabrik.access_template_change
 for each row execute function fabrik_private.guard_access_template_change();
drop trigger if exists access_template_change_no_truncate on fabrik.access_template_change;
create trigger access_template_change_no_truncate before truncate on fabrik.access_template_change
 for each statement execute function fabrik_private.guard_access_template_change();

-- The template every fabrik starts with: administrator. A template an administrator has already
-- changed stays as it is.
insert into fabrik.access_template(code,description,authority_class,grants) values
 ('administrator','An administrator: administrator authority, which reads and changes every scope''s records with no grant, and keeps scopes and actors.','administrator',
  '[]')
on conflict (code) do nothing;

-- Every template, for any signed-in actor, in code order. Each grant also names its scope.
create or replace function fabrik_private.access_templates() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 return jsonb_build_object('items',coalesce((select jsonb_agg(jsonb_build_object('code',t.code,'description',t.description,'authority_class',t.authority_class,
   'grants',(select coalesce(jsonb_agg(g||jsonb_build_object('scope_name',s.display_name) order by o),'[]'::jsonb)
     from jsonb_array_elements(t.grants) with ordinality x(g,o) left join fabrik.scope s on s.code=g->>'scope'),
   'changed_at',t.changed_at,'changed_by',fabrik_private.actor_name(t.changed_by_actor_id)) order by t.code) from fabrik.access_template t),'[]'::jsonb));
end $$;

-- A template's grants in their stored form, each kind and action once and in fabrik's order, or the
-- error that refuses them: a scope that does not exist, is private or is a sessions scope, an
-- unknown kind or action, or a grant limited to own records that carries delete or lacks read.
create or replace function fabrik_private.template_grants(p_grants jsonb) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare g jsonb; sc fabrik.scope; kinds text[]; acts text[]; out jsonb:='[]'::jsonb;
 all_kinds text[]:=array['activity','decision','model','evidence'];
 all_actions text[]:=array['read','create','edit','start','hold','complete','reopen','cancel','decide','delete'];
begin
 if jsonb_typeof(p_grants) is distinct from 'array' then raise exception 'A template''s grants are a list' using errcode='22023'; end if;
 for g in select x from jsonb_array_elements(p_grants) x loop
  if jsonb_typeof(g)<>'object' or (select array_agg(k order by k) from jsonb_object_keys(g) k)<>array['actions','own_records','record_kinds','scope']
   or jsonb_typeof(g->'scope')<>'string' or jsonb_typeof(g->'record_kinds')<>'array' or jsonb_typeof(g->'actions')<>'array'
   or jsonb_typeof(g->'own_records')<>'boolean' then
   raise exception 'Each grant has exactly scope, record_kinds, actions and own_records: %',g using errcode='22023';
  end if;
  select * into sc from fabrik.scope where code=g->>'scope';
  if not found or not sc.enabled then raise exception 'There is no scope with the code %',g->>'scope' using errcode='22023'; end if;
  if sc.is_private or sc.code like 'sessions\_%' then raise exception 'A template names shared scopes only, and % is not one',sc.display_name using errcode='22023'; end if;
  if exists(select 1 from jsonb_array_elements(g->'record_kinds') k where jsonb_typeof(k)<>'string' or not k#>>'{}'=any(all_kinds)) then
   raise exception 'A grant''s record kinds are activity, decision, model and evidence: %',g->'record_kinds' using errcode='22023'; end if;
  if exists(select 1 from jsonb_array_elements(g->'actions') k where jsonb_typeof(k)<>'string' or not k#>>'{}'=any(all_actions)) then
   raise exception 'A grant''s actions are %: %',array_to_string(all_actions,', '),g->'actions' using errcode='22023'; end if;
  kinds:=array(select k from unnest(all_kinds) with ordinality u(k,o) where g->'record_kinds' ? k order by o);
  acts:=array(select k from unnest(all_actions) with ordinality u(k,o) where g->'actions' ? k order by o);
  if cardinality(kinds)=0 or cardinality(acts)=0 then raise exception 'A grant names at least one record kind and one action: %',g using errcode='22023'; end if;
  if (g->>'own_records')::boolean and 'delete'=any(acts) then raise exception 'A grant limited to own records does not carry delete' using errcode='22023'; end if;
  if (g->>'own_records')::boolean and not 'read'=any(acts) then raise exception 'A grant limited to own records carries read' using errcode='22023'; end if;
  if exists(select 1 from jsonb_array_elements(out) o where o->>'scope'=sc.code and o->'own_records'=g->'own_records') then
   raise exception 'The template has two grants in % that are both % own records',sc.display_name,
    case when (g->>'own_records')::boolean then 'limited to' else 'beyond' end using errcode='22023'; end if;
  out:=out||jsonb_build_array(jsonb_build_object('scope',sc.code,'record_kinds',to_jsonb(kinds),'actions',to_jsonb(acts),'own_records',g->'own_records'));
 end loop;
 return out;
end $$;

-- Adds a template, or changes one's grants, description or authority class, and logs the change. A
-- null leaves that part as it is. Only a person who is an administrator changes a template, and no
-- template names the administration scope.
create or replace function fabrik_private.save_access_template(p_code text, p_grants jsonb, p_description text, p_authority_class text, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; o fabrik.access_template; n fabrik.access_template; c text:=lower(btrim(coalesce(p_code,'')));
 old_value jsonb; new_value jsonb;
begin
 a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator changes an access template' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for the change, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 if c !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'A template''s code is lower case letters, digits and underscores, starting with a letter' using errcode='22023'; end if;
 lock table fabrik.access_template in share row exclusive mode;
 select * into o from fabrik.access_template where code=c;
 if found then
  n:=o;
  old_value:=jsonb_build_object('description',o.description,'authority_class',o.authority_class,'grants',o.grants);
 elsif p_description is null or p_authority_class is null or p_grants is null then
  raise exception 'A new template needs its description, authority class and grants' using errcode='22023';
 end if;
 n.code:=c;
 n.description:=coalesce(nullif(btrim(coalesce(p_description,'')),''),o.description);
 n.authority_class:=coalesce(p_authority_class,o.authority_class);
 n.grants:=case when p_grants is null then o.grants else fabrik_private.template_grants(p_grants) end;
 -- The setup and access records in Administration are read by administrators alone.
 if exists(select 1 from jsonb_array_elements(n.grants) x where x->>'scope'='administration') then
  raise exception 'Only administrators work in the administration scope, and no template names it' using errcode='22023'; end if;
 if n.description is null or length(n.description)>4000 then raise exception 'A template''s description is 1 to 4000 characters' using errcode='22023'; end if;
 if n.authority_class not in ('restricted','administrator') then raise exception 'A template''s authority class is restricted or administrator' using errcode='22023'; end if;
 if n.authority_class='administrator' and jsonb_array_length(n.grants)>0 then
  raise exception 'The administrator authority class reads and changes every scope, and its template has no grants' using errcode='22023'; end if;
 new_value:=jsonb_build_object('description',n.description,'authority_class',n.authority_class,'grants',n.grants);
 if new_value=old_value then raise exception 'The % access template already has that description, authority class and grants',c using errcode='22023'; end if;
 insert into fabrik.access_template(code,description,authority_class,grants,changed_at,changed_by_actor_id)
 values(c,n.description,n.authority_class,n.grants,clock_timestamp(),a.actor_id)
 on conflict (code) do update set description=excluded.description,authority_class=excluded.authority_class,grants=excluded.grants,
  changed_at=excluded.changed_at,changed_by_actor_id=excluded.changed_by_actor_id;
 insert into fabrik.access_template_change(code,old_value,new_value,changed_by_actor_id,reason) values(c,old_value,new_value,a.actor_id,btrim(p_reason));
 return jsonb_build_object('code',c,'old',old_value,'new',new_value,'changed_at',clock_timestamp(),'changed_by',a.display_name,'reason',btrim(p_reason));
end $$;

-- Issues each grant of a template that the person lacks, approved by p_approver, and gives each grant
-- it issued. A grant is held when the person has a live grant on the whole of its scope with each of
-- its record kinds and actions, limited to own records only where the template's grant is. Run as the
-- postgres login, as bootstrap.sql step 3f does, it issues each grant with provision_grant. Called by
-- a signed-in person, through fabrik_apply_access_template, it issues each one as them, and they must be
-- an administrator. A scope the template names and fabrik lacks stops it before any grant.
create or replace function fabrik_private.apply_access_template(p_approver uuid, p_person uuid, p_template text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; t fabrik.access_template; g jsonb; sid uuid; kinds text[]; acts text[]; own boolean; z jsonb;
 issued jsonb:='[]'::jsonb; held int:=0; missing text; approver uuid:=p_approver; signed_in boolean:=fabrik_private.request_auth_uid() is not null;
begin
 if signed_in then
  a:=fabrik_private.current_actor();
  if a.actor_kind<>'human' or a.authority_class<>'administrator' then
   raise exception 'Only a person who is an administrator applies an access template' using errcode='42501'; end if;
  if approver is not null and approver<>a.actor_id then
   raise exception 'A template''s grants are approved by the administrator who applies it' using errcode='42501'; end if;
  approver:=a.actor_id;
 end if;
 select * into t from fabrik.access_template where code=lower(btrim(coalesce(p_template,'')));
 if not found then raise exception 'There is no access template %',p_template using errcode='22023'; end if;
 if not exists(select 1 from fabrik.actor where actor_id=p_person and enabled) then raise exception 'Executor unavailable' using errcode='22023'; end if;
 select string_agg(distinct x->>'scope',', ') into missing from jsonb_array_elements(t.grants) x
  where not exists(select 1 from fabrik.scope s where s.code=x->>'scope' and s.enabled);
 if missing is not null then raise exception 'The % access template names scopes this fabrik lacks: %',t.code,missing using errcode='22023'; end if;
 for g in select x from jsonb_array_elements(t.grants) x loop
  select scope_id into sid from fabrik.scope where code=g->>'scope';
  kinds:=array(select jsonb_array_elements_text(g->'record_kinds'));
  acts:=array(select jsonb_array_elements_text(g->'actions'));
  own:=(g->>'own_records')::boolean;
  if exists(select 1 from fabrik.authorisation z where z.executor_actor_id=p_person and z.scope_id=sid and z.record_id is null
   and z.mode='standing_permission' and z.record_kinds @> kinds and z.allowed_actions @> acts and (own or not z.own_records)
   and fabrik_private.authority_live(z.authorisation_id)) then
   held:=held+1;
   continue;
  end if;
  if signed_in then
   z:=fabrik_private.grant_permission(gen_random_uuid(),p_person,sid,kinds,null,acts,null,'The '||t.code||' access template.',own);
  else
   z:=fabrik_private.provision_grant(approver,gen_random_uuid(),p_person,sid,kinds,null,acts,null,'The '||t.code||' access template.',own);
  end if;
  issued:=issued||jsonb_build_array(jsonb_build_object('authorisation_id',z->'authorisation_id','scope',g->>'scope','record_kinds',g->'record_kinds',
   'actions',g->'actions','own_records',own));
 end loop;
 return jsonb_build_object('template',t.code,'person_id',p_person,'person_name',fabrik_private.actor_name(p_person),'issued',issued,'already_held',held);
end $$;
reset role;
revoke all on function fabrik_private.access_templates(), fabrik_private.template_grants(jsonb),
 fabrik_private.save_access_template(text,jsonb,text,text,text), fabrik_private.apply_access_template(uuid,uuid,text) from public, anon, authenticated;
grant execute on function fabrik_private.grant_permission(uuid,uuid,uuid,text[],uuid,text[],timestamptz,text,boolean) to fabrik_owner;
grant execute on function fabrik_private.access_templates(), fabrik_private.save_access_template(text,jsonb,text,text,text),
 fabrik_private.apply_access_template(uuid,uuid,text) to fabrik_writer;

-- The functions actors call. A change refused for want of permission is logged and answered, as the
-- other functions that change data do.
grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
-- Every access template, for any signed-in actor.
create or replace function fabrik.fabrik_get_access_templates() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select fabrik_private.access_templates()
$$;

-- Adds a template, or changes one, with the reason. A null leaves that part as it is.
create or replace function fabrik.fabrik_save_access_template(p_code text, p_grants jsonb default null, p_description text default null,
 p_authority_class text default null, p_reason text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.save_access_template(p_code,p_grants,p_description,p_authority_class,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_save_access_template',m,null,null,null);
end $$;

-- Issues each grant of the template the person lacks, as the signed-in administrator.
create or replace function fabrik.fabrik_apply_access_template(p_person uuid, p_template text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.apply_access_template(null,p_person,p_template);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_apply_access_template',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_get_access_templates(), fabrik.fabrik_save_access_template(text,jsonb,text,text,text),
 fabrik.fabrik_apply_access_template(uuid,text) from public, anon;
grant execute on function fabrik.fabrik_get_access_templates(), fabrik.fabrik_save_access_template(text,jsonb,text,text,text),
 fabrik.fabrik_apply_access_template(uuid,text) to authenticated;

-- The audit log gives each change to an access template as access_template_changed, with the old and
-- new grants, to every reader.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- What happened from p_from until p_to, newest first, as far as the caller may read. Each item
-- names its time, event, scope, actor and subject, with the ids that lead to the full entry. A
-- private scope's handing on is scope_handed_on, and an administrator sees no description of a
-- deleted private scope, nor its grants, unless they deleted it. A refused change is change_refused,
-- for the refused actor, an administrator, and a private scope's owner, with the scope only for a
-- reader who can see it. A change to an access template is access_template_changed. A scope's making
-- is scope_created, with the reason it was added.
create or replace function fabrik.fabrik_get_audit(p_from timestamptz, p_to timestamptz, p_cursor text default null, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; c_at bigint; c_key text; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if p_from is null or p_to is null or p_from>=p_to then raise exception 'A period needs a start before its end' using errcode='22023'; end if;
 if p_cursor is not null then
  if p_cursor !~ '^[0-9]+/[a-z]:[0-9a-f-]+$' then raise exception 'Invalid audit cursor' using errcode='22023'; end if;
  c_at:=split_part(p_cursor,'/',1)::bigint; c_key:=split_part(p_cursor,'/',2);
 end if;
 with events as (
  select v.recorded_at at,'v:'||v.version_id::text k,'record_saved' event,r.scope_id,v.executor_actor_id actor_id,v.title subject,v.change_reason reason,
   jsonb_build_object('record_id',v.record_id,'kind',r.kind,'version_id',v.version_id,'version_number',v.version_number,
    'authorisation_id',v.authorisation_id,'accountable_human_id',v.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(v.accountable_human_id)) details
  from fabrik_private.audit_versions(p_from,p_to) v cross join lateral (select v.kind,v.scope_id) r
  union all
  select d.deleted_at,'d:'||d.deletion_id::text,'record_deleted',d.scope_id,d.executor_actor_id,d.kind,d.reason,
   jsonb_build_object('record_id',d.record_id,'kind',d.kind,'deletion_id',d.deletion_id,'authorisation_id',d.authorisation_id,
    'accountable_human_id',d.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(d.accountable_human_id),
    'approved_by_actor_id',z.issued_by_actor_id,'approved_by_name',fabrik_private.actor_name(z.issued_by_actor_id),'content_sha256',d.content_sha256)
  from fabrik.record_deletion d left join fabrik.authorisation z on z.authorisation_id=d.authorisation_id
  where d.deleted_at>=p_from and d.deleted_at<p_to
  union all
  select m.moved_at,'m:'||m.move_id::text,'record_moved',m.to_scope_id,m.executor_actor_id,
   coalesce(case when fabrik_private.can_read_record(m.record_id) then
    (select v.title from fabrik.record_version v where v.record_id=m.record_id order by v.change_no desc limit 1) end,m.kind),m.reason,
   jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id,'request_id',m.request_id,
    'from_scope_id',m.from_scope_id,'from_scope_name',fabrik_private.scope_name(m.from_scope_id),
    'to_scope_id',m.to_scope_id,'to_scope_name',fabrik_private.scope_name(m.to_scope_id))
   ||case when a.authority_class='administrator' then jsonb_build_object('losing_access',m.losing_access,'gaining_access',m.gaining_access) else '{}'::jsonb end
  from fabrik.record_move m where m.moved_at>=p_from and m.moved_at<p_to
  union all
  select c.at,'c:'||lpad(c.event_id::text,19,'0'),case when c.field='owner_actor_id' then 'scope_handed_on' else 'scope_renamed' end,c.scope_id,c.changed_by_actor_id,
   case when c.field='owner_actor_id' then fabrik_private.actor_name(c.new_value::uuid) else c.new_value end,c.reason,
   jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value)
   ||case when c.field='owner_actor_id' then jsonb_build_object('old_owner_name',fabrik_private.actor_name(c.old_value::uuid),
    'new_owner_name',fabrik_private.actor_name(c.new_value::uuid)) else '{}'::jsonb end
  from fabrik.scope_change c where c.at>=p_from and c.at<p_to
  union all
  select s.created_at,'o:'||s.scope_id::text,'scope_created',s.scope_id,s.created_by,s.display_name,coalesce(s.created_reason,'Made at setup'),
   jsonb_build_object('code',s.code,'description',s.description,'is_private',s.is_private,'owner_name',fabrik_private.actor_name(s.owner_actor_id))
  from fabrik.scope s where s.created_at>=p_from and s.created_at<p_to
  union all
  select x.at,'x:'||lpad(x.event_id::text,19,'0'),'scope_deleted',null::uuid,x.deleted_by_actor_id,x.display_name,x.reason,
   jsonb_build_object('deleted_scope_id',x.scope_id,'code',x.code,'is_private',x.is_private,
    'description',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.description end,
    'grants_removed',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.grants_removed end)
  from fabrik.scope_deletion x where x.at>=p_from and x.at<p_to
  union all
  select z.issued_at,'g:'||z.authorisation_id::text,case when z.mode='explicit_approval' then 'approval_given' else 'grant_issued' end,z.scope_id,z.issued_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,
    'record_kinds',z.record_kinds,'record_id',z.record_id,'own_records',z.own_records,'expires_at',z.expires_at)
  from fabrik.authorisation z where z.issued_at>=p_from and z.issued_at<p_to
  union all
  select z.revoked_at,'r:'||z.authorisation_id::text,'grant_revoked',z.scope_id,z.revoked_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.revocation_reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds)
  from fabrik.authorisation z where z.revoked_at>=p_from and z.revoked_at<p_to
  union all
  select c.changed_at,'a:'||c.change_id::text,case when c.old_value is null then 'actor_created' else 'actor_changed' end,null::uuid,c.changed_by_actor_id,
   fabrik_private.actor_name(c.actor_id),null::text,
   jsonb_build_object('changed_actor_id',c.actor_id)||case when c.old_value is null then '{}'::jsonb
    else jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value) end
  from fabrik.actor_change c where c.changed_at>=p_from and c.changed_at<p_to and (c.old_value is not null or c.field='actor_id')
  union all
  select f.at,'f:'||lpad(f.event_id::text,19,'0'),'file_'||f.event,f.scope_id,f.actor_id,f.name,null::text,
   jsonb_build_object('object_id',f.object_id,'previous_name',f.previous_name,'attributed_by',f.attributed_by,'login',f.login)
  from fabrik.file_event f where f.at>=p_from and f.at<p_to
  union all
  select s.at,'s:'||lpad(s.event_id::text,19,'0'),s.event,null::uuid,s.actor_id,fabrik_private.actor_name(s.actor_id),null::text,
   jsonb_build_object('session_id',s.session_id,'auth_user_id',s.auth_user_id,'user_agent',s.user_agent,'ip',s.ip)
  from fabrik.sign_in_event s where s.at>=p_from and s.at<p_to
  union all
  select n.at,'n:'||lpad(n.event_id::text,19,'0'),'change_refused',
   case when a.authority_class='administrator' or fabrik_private.can_see_scope(n.scope_id) or fabrik_private.scope_owner(n.scope_id)=a.actor_id then n.scope_id end,
   n.actor_id,n.problem,null::text,
   jsonb_build_object('function',n.function_name,'kind',n.kind,'record_id',n.record_id,'problem',n.problem,'auth_user_id',n.auth_user_id)
  from fabrik.refusal_event n where n.at>=p_from and n.at<p_to
  union all
  select t.at,'t:'||lpad(t.event_id::text,19,'0'),'access_template_changed',null::uuid,t.changed_by_actor_id,t.code,t.reason,
   jsonb_build_object('code',t.code,'old_grants',t.old_value->'grants','new_grants',t.new_value->'grants',
    'old_description',t.old_value->>'description','new_description',t.new_value->>'description',
    'old_authority_class',t.old_value->>'authority_class','new_authority_class',t.new_value->>'authority_class')
  from fabrik.access_template_change t where t.at>=p_from and t.at<p_to),
 keyed as (select e.*,(extract(epoch from e.at)*1000000)::bigint micros from events e),
 page as (select * from keyed where p_cursor is null or (micros,k)<(c_at,c_key) order by micros desc,k desc limit p_limit)
 select jsonb_build_object(
  'items',coalesce(jsonb_agg(jsonb_build_object('at',p.at,'event',p.event,'scope_id',p.scope_id,'scope_name',fabrik_private.scope_name(p.scope_id),
    'actor_id',p.actor_id,'actor_name',fabrik_private.actor_name(p.actor_id),'subject',p.subject,'reason',p.reason)||p.details order by p.micros desc,p.k desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(p.micros::text||'/'||p.k order by p.micros,p.k))[1] end) into result
 from page p;
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

-- ===================================================================

-- ===================================================================
-- 8w. A record named by its title, and a read's cutoff, found from the readable records as a set.
-- Upgrade 0002-set-based-lookups.
-- ===================================================================
grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
-- The highest change number among the records the current actor may read.
create or replace function fabrik_private.readable_cutoff() returns bigint
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(max(v.change_no),0) from fabrik.record_version v where v.record_id in (select fabrik_private.readable_records())
$$;

-- The record named by its id, or by the exact title of its latest version in any case, among every
-- record the current actor may read that is not deleted. A title is looked up among the readable
-- records whose titles hold its words.
create or replace function fabrik_private.named_record(p_record text) returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
declare t text:=btrim(coalesce(p_record,'')); hits uuid[];
begin
 if t='' then raise exception 'Name a record by its id or its title' using errcode='22023'; end if;
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
  if not exists(select 1 from fabrik.record where record_id=t::uuid) or not fabrik_private.can_read_record(t::uuid) then
   raise exception 'Record unavailable: no record has the id %',t using errcode='42501';
  end if;
  return t::uuid;
 end if;
 select array_agg(r.record_id order by r.record_id) into hits from fabrik.record r
  cross join lateral (select v.title from fabrik.record_version v where v.record_id=r.record_id order by v.change_no desc limit 1) lv
  where r.record_id in (select fabrik_private.readable_records(null,null,t,null,null))
   and r.deleted_at is null and lower(btrim(lv.title))=lower(t);
 if cardinality(hits)=1 then return hits[1]; end if;
 if hits is null then raise exception 'Record unavailable: no record has the title "%"',t using errcode='42501'; end if;
 raise exception 'More than one record has the title "%": %',t,
  (select string_agg(format('%s (%s, id %s)',t,s.display_name,r.record_id),'; ' order by r.record_id)
   from fabrik.record r join fabrik.scope s using(scope_id) where r.record_id=any(hits)) using errcode='22023';
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_identity;
revoke all on function fabrik_private.readable_cutoff() from public, anon, authenticated;
grant execute on function fabrik_private.readable_cutoff() to fabrik_owner, fabrik_writer, fabrik_reader;

grant create on schema fabrik_private to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik_private.read_cutoff(p_cutoff bigint) returns bigint
language plpgsql stable set search_path=pg_catalog as $$
declare m bigint;
begin
 perform fabrik_private.read_actor();
 m:=fabrik_private.readable_cutoff();
 if p_cutoff is not null and (p_cutoff<0 or p_cutoff>m) then raise exception 'Cutoff outside accessible history' using errcode='22023'; end if;
 return coalesce(p_cutoff,m);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_reader;

-- Row-level security reads the person's grants a fixed number of times, however many records fabrik
-- holds, and matches each record's scope, kind and creator against them. A version, a deletion and
-- a link are visible when their records are, and a link joins two records in one scope.
set role fabrik_owner;
alter policy record_writer_read on fabrik.record using (exists(select 1 from fabrik_private.read_grants() g
 where g.scope_id=record.scope_id and (g.record_kinds is null or record.kind=any(g.record_kinds))
 and (g.record_id is null or g.record_id=record.record_id)
 and (not g.own_records or fabrik_private.is_own_record(g.actor_id,record.record_id))));
alter policy record_reader_read on fabrik.record using (exists(select 1 from fabrik_private.read_grants() g
 where g.scope_id=record.scope_id and (g.record_kinds is null or record.kind=any(g.record_kinds))
 and (g.record_id is null or g.record_id=record.record_id)
 and (not g.own_records or fabrik_private.is_own_record(g.actor_id,record.record_id))));
alter policy version_writer_read on fabrik.record_version using (exists(select 1 from fabrik.record r where r.record_id=record_version.record_id));
alter policy version_reader_read on fabrik.record_version using (exists(select 1 from fabrik.record r where r.record_id=record_version.record_id));
alter policy deletion_reader_read on fabrik.record_deletion using (exists(select 1 from fabrik.record r where r.record_id=record_deletion.record_id));
alter policy link_writer_read on fabrik.version_link using (exists(select 1 from fabrik.record_version sv join fabrik.record sr on sr.record_id=sv.record_id
 join fabrik.record_version tv on tv.version_id=version_link.target_version_id join fabrik.record tr on tr.record_id=tv.record_id
 where sv.version_id=version_link.source_version_id and sr.scope_id=tr.scope_id));
alter policy link_reader_read on fabrik.version_link using (exists(select 1 from fabrik.record_version sv join fabrik.record sr on sr.record_id=sv.record_id
 join fabrik.record_version tv on tv.version_id=version_link.target_version_id join fabrik.record tr on tr.record_id=tv.record_id
 where sv.version_id=version_link.source_version_id and sr.scope_id=tr.scope_id));
alter policy link_writer_insert on fabrik.version_link with check (exists(select 1 from fabrik.record_version sv join fabrik.record sr on sr.record_id=sv.record_id
 join fabrik.record_version tv on tv.version_id=version_link.target_version_id join fabrik.record tr on tr.record_id=tv.record_id
 where sv.version_id=version_link.source_version_id and sr.scope_id=tr.scope_id));
reset role;

-- ===================================================================
-- 9. The upgrades this build already contains, so a new project has none pending.
-- ===================================================================
-- ===================================================================
-- 8x. A second factor at sign-in, for administrators.
-- ===================================================================
-- One setting: off or administrators. Under administrators, a call signed in with a password alone is refused to each
-- actor whose authority class is administrator: request_auth_uid() gives no caller for it, so each fabrik function, Storage
-- policy and file search policy refuses it. Every other actor keeps its password sign-in. The
-- level of a sign-in is the access token's aal claim: aal2 once the sign-in gave a code from an authenticator app.
set role fabrik_owner;
create table if not exists fabrik_private.sign_in_setting (
 only_row boolean primary key default true check (only_row),
 second_factor text not null default 'off' check (second_factor in ('off','administrators')),
 changed_at timestamptz not null default clock_timestamp()
);
insert into fabrik_private.sign_in_setting(second_factor) values('off') on conflict (only_row) do nothing;
revoke all on fabrik_private.sign_in_setting from public, anon, authenticated;
grant select, update on fabrik_private.sign_in_setting to fabrik_writer;

-- Each change of the setting: its old and new value, the reason, the administrator and the time. Append-only.
create table if not exists fabrik.sign_in_setting_change (
 event_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 old_value text not null check (old_value in ('off','administrators')),
 new_value text not null check (new_value in ('off','administrators')),
 reason text not null check (length(btrim(reason)) between 1 and 4000),
 changed_by_actor_id uuid not null references fabrik.actor(actor_id)
);
create index if not exists sign_in_setting_change_time_idx on fabrik.sign_in_setting_change(at desc);
create index if not exists sign_in_setting_change_actor_idx on fabrik.sign_in_setting_change(changed_by_actor_id);
alter table fabrik.sign_in_setting_change enable row level security;
revoke all on fabrik.sign_in_setting_change from public, anon, authenticated;
grant select on fabrik.sign_in_setting_change to fabrik_writer, fabrik_reader;
grant insert on fabrik.sign_in_setting_change to fabrik_writer;
drop policy if exists sign_in_setting_change_internal on fabrik.sign_in_setting_change;
create policy sign_in_setting_change_internal on fabrik.sign_in_setting_change for all to fabrik_writer using (true) with check (true);
drop policy if exists sign_in_setting_change_reader_read on fabrik.sign_in_setting_change;
create policy sign_in_setting_change_reader_read on fabrik.sign_in_setting_change for select to fabrik_reader using (true);

create or replace function fabrik_private.guard_sign_in_setting_change()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 raise exception 'The second factor log is append-only' using errcode='23514';
end $$;
revoke all on function fabrik_private.guard_sign_in_setting_change() from public, anon, authenticated;
drop trigger if exists sign_in_setting_change_immutable on fabrik.sign_in_setting_change;
create trigger sign_in_setting_change_immutable before update or delete on fabrik.sign_in_setting_change
 for each row execute function fabrik_private.guard_sign_in_setting_change();
drop trigger if exists sign_in_setting_change_no_truncate on fabrik.sign_in_setting_change;
create trigger sign_in_setting_change_no_truncate before truncate on fabrik.sign_in_setting_change
 for each statement execute function fabrik_private.guard_sign_in_setting_change();
reset role;

-- Owned by the postgres login, as request_auth_uid() is. The level of the caller's sign-in: aal2 or aal1.
create or replace function fabrik_private.request_aal()
returns text language sql stable security definer set search_path=pg_catalog
as $$ select case when auth.jwt()->>'aal'='aal2' then 'aal2' else 'aal1' end $$;

-- True when the setting covers the Auth user and the sign-in's level is not aal2.
create or replace function fabrik_private.second_factor_missing(p_auth_user_id uuid, p_aal text)
returns boolean language sql stable security definer set search_path=pg_catalog
as $$
 select p_auth_user_id is not null and p_aal is distinct from 'aal2' and exists(
  select 1 from fabrik_private.sign_in_setting s where s.second_factor='administrators'
   and exists(select 1 from fabrik.actor a where a.auth_user_id=p_auth_user_id and a.authority_class='administrator'))
$$;

-- The caller's Auth user, or null for a sign-in the setting refuses.
create or replace function fabrik_private.request_auth_uid()
returns uuid language sql stable security definer set search_path=pg_catalog
as $$ select case when fabrik_private.second_factor_missing(auth.uid(), fabrik_private.request_aal()) then null else auth.uid() end $$;

revoke all on function fabrik_private.request_aal(), fabrik_private.second_factor_missing(uuid,text), fabrik_private.request_auth_uid() from public, anon, authenticated;
grant execute on function fabrik_private.request_aal(), fabrik_private.request_auth_uid() to fabrik_owner, fabrik_identity, fabrik_writer, fabrik_reader;

-- Sets the second factor. Only a person who is an administrator sets it, with a reason. Turning it on needs the
-- administrator's own sign-in to carry a code, so an administrator with no authenticator app leaves it off.
grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.set_second_factor(p_value text, p_reason text) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; was text; at_ timestamptz:=clock_timestamp();
begin
 a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator sets the second factor' using errcode='42501';
 end if;
 if p_value is null or p_value not in ('off','administrators') then
  raise exception 'The second factor is off or administrators, as p_value' using errcode='22023';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for the change, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 if p_value<>'off' and fabrik_private.request_aal()<>'aal2' then
  raise exception 'Sign in with a code from your authenticator app, then set the second factor' using errcode='22023';
 end if;
 select s.second_factor into was from fabrik_private.sign_in_setting s for update;
 if was=p_value then raise exception 'The second factor is already %',p_value using errcode='22023'; end if;
 update fabrik_private.sign_in_setting set second_factor=p_value, changed_at=at_;
 insert into fabrik.sign_in_setting_change(at,old_value,new_value,reason,changed_by_actor_id) values(at_,was,p_value,btrim(p_reason),a.actor_id);
 return jsonb_build_object('second_factor',p_value,'was',was,'changed_at',at_);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.set_second_factor(text,text) from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_set_second_factor(p_value text, p_reason text) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.set_second_factor(p_value,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_set_second_factor',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_set_second_factor(text,text) from public, anon;
grant execute on function fabrik.fabrik_set_second_factor(text,text) to authenticated;

-- The audit log, with each change of the second factor, as second_factor_set, to administrators.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- What happened from p_from until p_to, newest first, as far as the caller may read. Each item
-- names its time, event, scope, actor and subject, with the ids that lead to the full entry. A
-- private scope's handing on is scope_handed_on, and an administrator sees no description of a
-- deleted private scope, nor its grants, unless they deleted it. A refused change is change_refused,
-- for the refused actor, an administrator, and a private scope's owner, with the scope only for a
-- reader who can see it. A change to an access template is access_template_changed. A scope's making
-- is scope_created, with the reason it was added. A change of the second factor is second_factor_set,
-- for administrators.
create or replace function fabrik.fabrik_get_audit(p_from timestamptz, p_to timestamptz, p_cursor text default null, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; c_at bigint; c_key text; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if p_from is null or p_to is null or p_from>=p_to then raise exception 'A period needs a start before its end' using errcode='22023'; end if;
 if p_cursor is not null then
  if p_cursor !~ '^[0-9]+/[a-z]:[0-9a-f-]+$' then raise exception 'Invalid audit cursor' using errcode='22023'; end if;
  c_at:=split_part(p_cursor,'/',1)::bigint; c_key:=split_part(p_cursor,'/',2);
 end if;
 with events as (
  select v.recorded_at at,'v:'||v.version_id::text k,'record_saved' event,r.scope_id,v.executor_actor_id actor_id,v.title subject,v.change_reason reason,
   jsonb_build_object('record_id',v.record_id,'kind',r.kind,'version_id',v.version_id,'version_number',v.version_number,
    'authorisation_id',v.authorisation_id,'accountable_human_id',v.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(v.accountable_human_id)) details
  from fabrik_private.audit_versions(p_from,p_to) v cross join lateral (select v.kind,v.scope_id) r
  union all
  select d.deleted_at,'d:'||d.deletion_id::text,'record_deleted',d.scope_id,d.executor_actor_id,d.kind,d.reason,
   jsonb_build_object('record_id',d.record_id,'kind',d.kind,'deletion_id',d.deletion_id,'authorisation_id',d.authorisation_id,
    'accountable_human_id',d.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(d.accountable_human_id),
    'approved_by_actor_id',z.issued_by_actor_id,'approved_by_name',fabrik_private.actor_name(z.issued_by_actor_id),'content_sha256',d.content_sha256)
  from fabrik.record_deletion d left join fabrik.authorisation z on z.authorisation_id=d.authorisation_id
  where d.deleted_at>=p_from and d.deleted_at<p_to
  union all
  select m.moved_at,'m:'||m.move_id::text,'record_moved',m.to_scope_id,m.executor_actor_id,
   coalesce(case when fabrik_private.can_read_record(m.record_id) then
    (select v.title from fabrik.record_version v where v.record_id=m.record_id order by v.change_no desc limit 1) end,m.kind),m.reason,
   jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id,'request_id',m.request_id,
    'from_scope_id',m.from_scope_id,'from_scope_name',fabrik_private.scope_name(m.from_scope_id),
    'to_scope_id',m.to_scope_id,'to_scope_name',fabrik_private.scope_name(m.to_scope_id))
   ||case when a.authority_class='administrator' then jsonb_build_object('losing_access',m.losing_access,'gaining_access',m.gaining_access) else '{}'::jsonb end
  from fabrik.record_move m where m.moved_at>=p_from and m.moved_at<p_to
  union all
  select c.at,'c:'||lpad(c.event_id::text,19,'0'),case when c.field='owner_actor_id' then 'scope_handed_on' else 'scope_renamed' end,c.scope_id,c.changed_by_actor_id,
   case when c.field='owner_actor_id' then fabrik_private.actor_name(c.new_value::uuid) else c.new_value end,c.reason,
   jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value)
   ||case when c.field='owner_actor_id' then jsonb_build_object('old_owner_name',fabrik_private.actor_name(c.old_value::uuid),
    'new_owner_name',fabrik_private.actor_name(c.new_value::uuid)) else '{}'::jsonb end
  from fabrik.scope_change c where c.at>=p_from and c.at<p_to
  union all
  select s.created_at,'o:'||s.scope_id::text,'scope_created',s.scope_id,s.created_by,s.display_name,coalesce(s.created_reason,'Made at setup'),
   jsonb_build_object('code',s.code,'description',s.description,'is_private',s.is_private,'owner_name',fabrik_private.actor_name(s.owner_actor_id))
  from fabrik.scope s where s.created_at>=p_from and s.created_at<p_to
  union all
  select x.at,'x:'||lpad(x.event_id::text,19,'0'),'scope_deleted',null::uuid,x.deleted_by_actor_id,x.display_name,x.reason,
   jsonb_build_object('deleted_scope_id',x.scope_id,'code',x.code,'is_private',x.is_private,
    'description',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.description end,
    'grants_removed',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.grants_removed end)
  from fabrik.scope_deletion x where x.at>=p_from and x.at<p_to
  union all
  select z.issued_at,'g:'||z.authorisation_id::text,case when z.mode='explicit_approval' then 'approval_given' else 'grant_issued' end,z.scope_id,z.issued_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,
    'record_kinds',z.record_kinds,'record_id',z.record_id,'own_records',z.own_records,'expires_at',z.expires_at)
  from fabrik.authorisation z where z.issued_at>=p_from and z.issued_at<p_to
  union all
  select z.revoked_at,'r:'||z.authorisation_id::text,'grant_revoked',z.scope_id,z.revoked_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.revocation_reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds)
  from fabrik.authorisation z where z.revoked_at>=p_from and z.revoked_at<p_to
  union all
  select c.changed_at,'a:'||c.change_id::text,case when c.old_value is null then 'actor_created' else 'actor_changed' end,null::uuid,c.changed_by_actor_id,
   fabrik_private.actor_name(c.actor_id),null::text,
   jsonb_build_object('changed_actor_id',c.actor_id)||case when c.old_value is null then '{}'::jsonb
    else jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value) end
  from fabrik.actor_change c where c.changed_at>=p_from and c.changed_at<p_to and (c.old_value is not null or c.field='actor_id')
  union all
  select f.at,'f:'||lpad(f.event_id::text,19,'0'),'file_'||f.event,f.scope_id,f.actor_id,f.name,null::text,
   jsonb_build_object('object_id',f.object_id,'previous_name',f.previous_name,'attributed_by',f.attributed_by,'login',f.login)
  from fabrik.file_event f where f.at>=p_from and f.at<p_to
  union all
  select s.at,'s:'||lpad(s.event_id::text,19,'0'),s.event,null::uuid,s.actor_id,fabrik_private.actor_name(s.actor_id),null::text,
   jsonb_build_object('session_id',s.session_id,'auth_user_id',s.auth_user_id,'user_agent',s.user_agent,'ip',s.ip)
  from fabrik.sign_in_event s where s.at>=p_from and s.at<p_to
  union all
  select n.at,'n:'||lpad(n.event_id::text,19,'0'),'change_refused',
   case when a.authority_class='administrator' or fabrik_private.can_see_scope(n.scope_id) or fabrik_private.scope_owner(n.scope_id)=a.actor_id then n.scope_id end,
   n.actor_id,n.problem,null::text,
   jsonb_build_object('function',n.function_name,'kind',n.kind,'record_id',n.record_id,'problem',n.problem,'auth_user_id',n.auth_user_id)
  from fabrik.refusal_event n where n.at>=p_from and n.at<p_to
  union all
  select t.at,'t:'||lpad(t.event_id::text,19,'0'),'access_template_changed',null::uuid,t.changed_by_actor_id,t.code,t.reason,
   jsonb_build_object('code',t.code,'old_grants',t.old_value->'grants','new_grants',t.new_value->'grants',
    'old_description',t.old_value->>'description','new_description',t.new_value->>'description',
    'old_authority_class',t.old_value->>'authority_class','new_authority_class',t.new_value->>'authority_class')
  from fabrik.access_template_change t where t.at>=p_from and t.at<p_to
  union all
  select q2.at,'h:'||lpad(q2.event_id::text,19,'0'),'second_factor_set',null::uuid,q2.changed_by_actor_id,q2.new_value,q2.reason,
   jsonb_build_object('old_value',q2.old_value,'new_value',q2.new_value)
  from fabrik.sign_in_setting_change q2 where q2.at>=p_from and q2.at<p_to and a.authority_class='administrator'),
 keyed as (select e.*,(extract(epoch from e.at)*1000000)::bigint micros from events e),
 page as (select * from keyed where p_cursor is null or (micros,k)<(c_at,c_key) order by micros desc,k desc limit p_limit)
 select jsonb_build_object(
  'items',coalesce(jsonb_agg(jsonb_build_object('at',p.at,'event',p.event,'scope_id',p.scope_id,'scope_name',fabrik_private.scope_name(p.scope_id),
    'actor_id',p.actor_id,'actor_name',fabrik_private.actor_name(p.actor_id),'subject',p.subject,'reason',p.reason)||p.details order by p.micros desc,p.k desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(p.micros::text||'/'||p.k order by p.micros,p.k))[1] end) into result
 from page p;
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

-- ===================================================================

-- ===================================================================
-- 8y. The graph reader, off until the business adds its own Anthropic API key.
-- ===================================================================
-- The hosted function graph-reader reads each waiting part of the business's files with Claude, through Anthropic's
-- Message Batches API, every 15 minutes, and saves what it finds as the part's entities and relations, in the name of
-- Graph reader, an application actor with no sign-in. It is off until an administrator keeps the business's own
-- Anthropic API key in the Vault with graph-reader's set_key, so the business decides what goes to Claude, and pays
-- for it. Until then, and in the scopes it leaves out, a person's agent reads parts in the person's own Claude
-- subscription, as before. It reads no private scope's files, no sessions scope's and no Administration file. Each entity's type is one of the glossary's classes and each relation one of its
-- relationships; a finding that fits none is dropped and kept with its reason. fabrik_get_graph_reader says whether it
-- is on and which scopes it reads, and fabrik_get_file_parts gives a file's parts, for a person to correct one. The
-- audit log gives each batch to administrators.
-- Owned by the postgres login, which owns file search and reads the Vault.

-- Graph reader's actor id, or null before its first save.
create or replace function fabrik_private.graph_reader_id() returns uuid
language sql stable set search_path=pg_catalog as $$
 select x.actor_id from fabrik.actor x
 where x.actor_kind='application' and x.auth_user_id is null and x.display_name='Graph reader' order by x.actor_id limit 1
$$;

-- Graph reader's actor id, made the first time, accountable to the first enabled administrator, who approves it.
create or replace function fabrik_private.graph_reader() returns uuid
language plpgsql volatile set search_path=pg_catalog as $$
declare id uuid:=fabrik_private.graph_reader_id(); admin uuid; previous text;
begin
 if id is not null then return id; end if;
 perform pg_advisory_xact_lock(hashtextextended('fabrik_private.graph_reader',19483));
 id:=fabrik_private.graph_reader_id();
 if id is not null then return id; end if;
 select x.actor_id into admin from fabrik.actor x
 where x.actor_kind='human' and x.authority_class='administrator' and x.enabled order by x.actor_id limit 1;
 if admin is null then raise exception 'fabrik has no administrator yet' using errcode='55000'; end if;
 previous:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',admin::text,true);
 insert into fabrik.actor(display_name,actor_kind,accountable_human_id,authority_class,requires_human_approval,enabled)
 values('Graph reader','application',admin,'restricted',false,true) returning actor_id into id;
 perform set_config('fabrik.provisioning_actor',coalesce(previous,''),true);
 return id;
end $$;

-- The scopes whose files graph-reader reads, by their buckets' names: every enabled scope except private scopes,
-- sessions scopes and the Administration scope.
create or replace function fabrik_private.graph_reader_buckets() returns text[]
language sql stable set search_path=pg_catalog as $$
 select coalesce(array_agg(s.code order by s.code),'{}') from fabrik.scope s
 where s.enabled and not s.is_private and s.code<>'administration'
  and s.code not like 'sessions\_%'
$$;

-- True once an administrator has kept the business's Anthropic API key in the Vault with graph-reader's set_key.
create or replace function fabrik_private.graph_reader_on() returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from vault.decrypted_secrets where name='anthropic_api_key' and coalesce(decrypted_secret,'')<>'')
$$;

-- A read's entities and relations fitted to the glossary, as fabrik_save_extraction holds a person's: each entity's type
-- is a class, written as the glossary writes it, and each relation names a relationship from an entity of its from
-- class to one of its to class, with the relationship's name among its keywords. A finding that fits none is dropped,
-- with its reason, in place of refusing the part. Lists that are not lists are given back as they came.
create or replace function fabrik_private.fit_glossary(p_entities jsonb, p_relations jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare x jsonb; cls text; rel fabrik.glossary_term; types jsonb:='{}'::jsonb; src text; tgt text;
 ents jsonb:='[]'::jsonb; rels jsonb:='[]'::jsonb; dropped jsonb:='[]'::jsonb;
begin
 if jsonb_typeof(coalesce(p_entities,'null'))<>'array' or jsonb_typeof(coalesce(p_relations,'null'))<>'array' then
  return jsonb_build_object('entities',p_entities,'relations',p_relations,'dropped','[]'::jsonb);
 end if;
 for x in select value from jsonb_array_elements(p_entities) loop
  cls:=(select g.term from fabrik.glossary_term g where g.kind='class' and lower(g.term)=lower(btrim(coalesce(x->>'type',''))));
  if cls is null then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason','An entity''s type is not a class in the glossary','item',x));
   continue;
  end if;
  ents:=ents||jsonb_build_array(x||jsonb_build_object('type',cls));
  -- A name given twice keeps its first class, as file search's trim keeps its first entity.
  if not types ? file_search.graph_key(x->>'name') then types:=types||jsonb_build_object(file_search.graph_key(x->>'name'),cls); end if;
 end loop;
 for x in select value from jsonb_array_elements(p_relations) loop
  select g.* into rel from fabrik.glossary_term g where g.kind='relationship' and lower(g.term)=lower(btrim(coalesce(x->>'relationship','')));
  if rel.term is null then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason','A relation names no relationship in the glossary','item',x));
   continue;
  end if;
  src:=types->>file_search.graph_key(x->>'source'); tgt:=types->>file_search.graph_key(x->>'target');
  if src is not null and tgt is not null and (src<>rel.from_class or tgt<>rel.to_class) then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason','A relation''s ends are not the classes its relationship joins','item',x));
   continue;
  end if;
  rels:=rels||jsonb_build_array(x||jsonb_build_object('keywords',jsonb_build_array(rel.term)||case jsonb_typeof(x->'keywords') when 'array' then x->'keywords' else '[]'::jsonb end));
 end loop;
 return jsonb_build_object('entities',ents,'relations',rels,'dropped',dropped);
end $$;

-- Closes graph-reader's open batch with its results, each read fitted to the glossary, saved under Graph reader.
create or replace function fabrik_private.save_graph_batch(p_batch uuid, p_results jsonb, p_usage jsonb) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare r jsonb; f jsonb; fitted jsonb:='[]'::jsonb;
begin
 if jsonb_typeof(coalesce(p_results,'null'))<>'array' then raise exception 'The results are a list' using errcode='22023'; end if;
 for r in select value from jsonb_array_elements(p_results) loop
  if r ? 'entities' then
   f:=fabrik_private.fit_glossary(r->'entities',r->'relations');
   r:=r||jsonb_build_object('entities',f->'entities','relations',f->'relations','dropped',f->'dropped');
  end if;
  fitted:=fitted||jsonb_build_array(r);
 end loop;
 return file_search.close_graph_batch(p_batch,fitted,p_usage,fabrik_private.graph_reader(),'Graph reader');
end $$;

-- Called every 15 minutes by the schedule schedule.sql sets up. Calls graph-reader while a batch is open, or, once
-- the business's key is in the Vault and its glossary has a class, while a part waits and the month's cost is
-- under the cap.
create or replace function fabrik_private.graph_reader_dispatch() returns boolean
language plpgsql volatile set search_path=pg_catalog as $$
declare address text; secret text;
begin
 if to_regprocedure('file_search.graph_has_work(text[])') is null then return false; end if;
 if not fabrik_private.graph_reader_on() then return false; end if;
 if not exists(select 1 from file_search.graph_batch where closed_at is null)
    and not exists(select 1 from fabrik.glossary_term where kind='class') then return false; end if;
 select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
 select decrypted_secret into secret from vault.decrypted_secrets where name='graph_reader_secret';
 if address is null or secret is null then
  raise exception 'The project address or the graph reader secret is missing from Vault: run schedule.sql' using errcode='55000';
 end if;
 if not file_search.graph_has_work(fabrik_private.graph_reader_buckets()) then return false; end if;
 perform net.http_post(url:=address||'/functions/v1/graph-reader', body:='{}'::jsonb,
  headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret), timeout_milliseconds:=150000);
 return true;
end $$;

-- Each batch graph-reader sent, and each it closed, with its drops by reason, for the audit log.
create or replace function fabrik_private.graph_batch_events(p_from timestamptz, p_to timestamptz)
returns table(at timestamptz, k text, event text, actor_id uuid, subject text, details jsonb)
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 if to_regclass('file_search.graph_batch') is null then return; end if;
 return query execute $q$
  select b.sent_at,'b:'||b.batch_id::text,'graph_batch_sent',fabrik_private.graph_reader_id(),
   format('%s parts sent to Claude',cardinality(b.chunks)),
   jsonb_build_object('batch_id',b.batch_id,'api_batch_id',b.api_batch_id,'model',b.model,'parts',cardinality(b.chunks))
  from file_search.graph_batch b where b.sent_at>=$1 and b.sent_at<$2
  union all
  select b.closed_at,'e:'||b.batch_id::text,'graph_batch_saved',fabrik_private.graph_reader_id(),
   format('%s parts saved, %s failed, %s findings dropped',b.saved,b.failed,b.dropped),
   jsonb_build_object('batch_id',b.batch_id,'api_batch_id',b.api_batch_id,'model',b.model,'parts',cardinality(b.chunks),
    'saved',b.saved,'failed',b.failed,'retried',b.retried,'input_tokens',b.input_tokens,'cache_write_tokens',b.cache_write_tokens,
    'cache_read_tokens',b.cache_read_tokens,'output_tokens',b.output_tokens,'cost_usd',b.cost_usd,'problem',b.problem,'dropped',b.dropped,
    'drops',coalesce((select jsonb_object_agg(r.reason,r.n) from (select d.reason,count(*)::int as n from file_search.graph_drop d
     where d.batch_id=b.batch_id group by d.reason) r),'{}'::jsonb))
  from file_search.graph_batch b where b.closed_at>=$1 and b.closed_at<$2 and b.sent_at is not null$q$ using p_from,p_to;
end $$;

revoke all on function fabrik_private.graph_reader_id(), fabrik_private.graph_reader(), fabrik_private.graph_reader_buckets(),
 fabrik_private.graph_reader_on(), fabrik_private.fit_glossary(jsonb,jsonb), fabrik_private.save_graph_batch(uuid,jsonb,jsonb),
 fabrik_private.graph_reader_dispatch(), fabrik_private.graph_batch_events(timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function fabrik_private.graph_reader_id() to fabrik_writer, fabrik_reader;
grant execute on function fabrik_private.graph_batch_events(timestamptz,timestamptz) to fabrik_reader;

-- Whether graph-reader is on, the scopes it reads, and, for an administrator, the month's cost and its cap. An agent
-- reads a part itself only where it is off, or the scope is not one it reads. waiting_for_classes is true while the key
-- is kept and the glossary has no class: graph_reader_dispatch then sends no new batch, so no part is read until a
-- class is saved.
create or replace function fabrik.fabrik_get_graph_reader() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; result jsonb; cost jsonb; is_on boolean:=fabrik_private.graph_reader_on();
begin
 a:=fabrik_private.read_actor();
 result:=jsonb_build_object('on',is_on,
  'waiting_for_classes',is_on and not exists(select 1 from fabrik.glossary_term g where g.kind='class'),
  'scopes',(select coalesce(jsonb_agg(s.code order by s.code),'[]'::jsonb) from unnest(fabrik_private.graph_reader_buckets()) s(code)
   where s.code in (select fabrik_storage.usable_buckets('read'))));
 if a.authority_class='administrator' and to_regclass('file_search.graph_settings') is not null then
  execute 'select jsonb_build_object(''month_cost_usd'',file_search.graph_month_cost(),''monthly_cap_usd'',s.monthly_cap_usd) from file_search.graph_settings s'
   into strict cost;
  result:=result||cost;
 end if;
 return result;
end $$;
revoke all on function fabrik.fabrik_get_graph_reader() from public, anon;
grant execute on function fabrik.fabrik_get_graph_reader() to authenticated;

-- Each part of a file in a scope, from p_from on, with its text and where its graph stands: read, with who saved it;
-- failed, with the reason; in a batch; or waiting. Needs read in the scope. A person reads a part's text and chunk_id
-- here to correct its graph with fabrik_save_extraction.
create or replace function fabrik.fabrik_get_file_parts(p_scope text, p_file text, p_from integer default 0, p_limit integer default 20) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare sc fabrik.scope;
begin
 perform fabrik_private.read_actor();
 begin
  sc:=fabrik_private.named_scope(p_scope);
 exception when insufficient_privilege then sc:=null;
 end;
 if sc.code is null or sc.code not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Scope unavailable: no scope has the id, code or name "%"',p_scope using errcode='42501';
 end if;
 if to_regprocedure('file_search.file_parts(text,text,integer,integer)') is null then
  raise exception 'File search''s graph reader is not set up yet: apply file search''s upgrade 0003-graph-reader' using errcode='55000';
 end if;
 return jsonb_build_object('scope',sc.display_name,'code',sc.code)||file_search.file_parts(sc.code,p_file,p_from,p_limit);
end $$;
revoke all on function fabrik.fabrik_get_file_parts(text,text,integer,integer) from public, anon;
grant execute on function fabrik.fabrik_get_file_parts(text,text,integer,integer) to authenticated;

-- fabrik_save_extraction, as section 8p holds it, with Graph reader's save replaceable by a person with read and create.
-- Saves the entities and relations the caller's agent read in one chunk, once. Needs read and
-- create in the chunk's scope. Each entity's type is a glossary class, named in any case, and is
-- saved as the glossary names it. Each relation names a glossary relationship, as relationship,
-- from an entity of its from class to one of its to class, and keeps the relationship's name among
-- its keywords. Each entity merges by its normalised name and type, and the save names the caller
-- as the actor who saved it. With p_replace, the actor who saved the chunk's extraction, or an
-- administrator, replaces it, and a person with read and create in the scope replaces Graph reader's.
create or replace function fabrik.fabrik_save_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb default '[]', p_replace boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text; saver uuid; x jsonb; cls text; rel fabrik.glossary_term; types jsonb:='{}'::jsonb;
 ents jsonb:='[]'::jsonb; rels jsonb:='[]'::jsonb; src text; tgt text;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.save_extraction(uuid,jsonb,jsonb,uuid,text,boolean)') is null then
  raise exception 'File search''s graph is not set up yet: ask the administrator to run file-search.sql' using errcode='55000';
 end if;
 select v.bucket_id into b from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id where c.chunk_id=p_chunk;
 if b is null or not exists(select 1 from fabrik.scope where code=b) or b not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Chunk unavailable: no chunk with the id "%" in a scope you may read',p_chunk using errcode='42501';
 end if;
 if b not in (select fabrik_storage.usable_buckets('create')) then
  raise exception 'Saving a chunk''s entities and relations needs create permission in its scope' using errcode='42501';
 end if;
 if coalesce(p_replace,false) then
  select x.saved_by into saver from file_search.chunk_extraction x where x.chunk_id=p_chunk;
  if saver is not null and saver<>a.actor_id and a.authority_class<>'administrator' and saver is distinct from fabrik_private.graph_reader_id() then
   raise exception 'Only the actor who saved this chunk''s entities and relations, or an administrator, may replace them: %',fabrik_private.actor_name(saver) using errcode='42501';
  end if;
 end if;
 if jsonb_typeof(coalesce(p_entities,'[]'::jsonb))<>'array' or jsonb_typeof(coalesce(p_relations,'[]'::jsonb))<>'array' then
  raise exception 'Entities and relations are each a list' using errcode='22023';
 end if;
 for x in select value from jsonb_array_elements(coalesce(p_entities,'[]'::jsonb)) loop
  cls:=(select g.term from fabrik.glossary_term g where g.kind='class' and lower(g.term)=lower(btrim(coalesce(x->>'type',''))));
  if cls is null then
   raise exception 'The entity "%" has the type "%", which is not a class in the glossary. An entity''s type is one of the classes fabrik_get_unextracted lists',
    x->>'name',coalesce(x->>'type','') using errcode='23514';
  end if;
  ents:=ents||jsonb_build_array(x||jsonb_build_object('type',cls));
  types:=types||jsonb_build_object(file_search.graph_key(x->>'name'),cls);
 end loop;
 for x in select value from jsonb_array_elements(coalesce(p_relations,'[]'::jsonb)) loop
  select g.* into rel from fabrik.glossary_term g where g.kind='relationship' and lower(g.term)=lower(btrim(coalesce(x->>'relationship','')));
  if rel.term is null then
   raise exception 'The relation from "%" to "%" names "%", which is not a relationship in the glossary. A relation names one of the relationships fabrik_get_unextracted lists',
    x->>'source',x->>'target',coalesce(x->>'relationship','') using errcode='23514';
  end if;
  src:=types->>file_search.graph_key(x->>'source'); tgt:=types->>file_search.graph_key(x->>'target');
  if src is not null and tgt is not null and (src<>rel.from_class or tgt<>rel.to_class) then
   raise exception 'The relationship "%" goes from a % to a %, and "%" is a % and "%" a %',rel.term,rel.from_class,rel.to_class,
    x->>'source',src,x->>'target',tgt using errcode='23514';
  end if;
  rels:=rels||jsonb_build_array(x||jsonb_build_object('keywords',jsonb_build_array(rel.term)||case jsonb_typeof(x->'keywords') when 'array' then x->'keywords'
   when 'string' then to_jsonb(string_to_array(x->>'keywords',',')) else '[]'::jsonb end));
 end loop;
 return file_search.save_extraction(p_chunk,ents,rels,a.actor_id,a.display_name,coalesce(p_replace,false));
end $$;

-- The audit log, with each batch graph-reader sent and closed, as graph_batch_sent and graph_batch_saved, to
-- administrators.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- What happened from p_from until p_to, newest first, as far as the caller may read. Each item
-- names its time, event, scope, actor and subject, with the ids that lead to the full entry. A
-- private scope's handing on is scope_handed_on, and an administrator sees no description of a
-- deleted private scope, nor its grants, unless they deleted it. A refused change is change_refused,
-- for the refused actor, an administrator, and a private scope's owner, with the scope only for a
-- reader who can see it. A change to an access template is access_template_changed. A scope's making
-- is scope_created, with the reason it was added. A change of the second factor is second_factor_set,
-- for administrators. Each batch graph-reader sent and closed is graph_batch_sent and graph_batch_saved, for
-- administrators.
create or replace function fabrik.fabrik_get_audit(p_from timestamptz, p_to timestamptz, p_cursor text default null, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; c_at bigint; c_key text; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if p_from is null or p_to is null or p_from>=p_to then raise exception 'A period needs a start before its end' using errcode='22023'; end if;
 if p_cursor is not null then
  if p_cursor !~ '^[0-9]+/[a-z]:[0-9a-f-]+$' then raise exception 'Invalid audit cursor' using errcode='22023'; end if;
  c_at:=split_part(p_cursor,'/',1)::bigint; c_key:=split_part(p_cursor,'/',2);
 end if;
 with events as (
  select v.recorded_at at,'v:'||v.version_id::text k,'record_saved' event,r.scope_id,v.executor_actor_id actor_id,v.title subject,v.change_reason reason,
   jsonb_build_object('record_id',v.record_id,'kind',r.kind,'version_id',v.version_id,'version_number',v.version_number,
    'authorisation_id',v.authorisation_id,'accountable_human_id',v.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(v.accountable_human_id)) details
  from fabrik_private.audit_versions(p_from,p_to) v cross join lateral (select v.kind,v.scope_id) r
  union all
  select d.deleted_at,'d:'||d.deletion_id::text,'record_deleted',d.scope_id,d.executor_actor_id,d.kind,d.reason,
   jsonb_build_object('record_id',d.record_id,'kind',d.kind,'deletion_id',d.deletion_id,'authorisation_id',d.authorisation_id,
    'accountable_human_id',d.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(d.accountable_human_id),
    'approved_by_actor_id',z.issued_by_actor_id,'approved_by_name',fabrik_private.actor_name(z.issued_by_actor_id),'content_sha256',d.content_sha256)
  from fabrik.record_deletion d left join fabrik.authorisation z on z.authorisation_id=d.authorisation_id
  where d.deleted_at>=p_from and d.deleted_at<p_to
  union all
  select m.moved_at,'m:'||m.move_id::text,'record_moved',m.to_scope_id,m.executor_actor_id,
   coalesce(case when fabrik_private.can_read_record(m.record_id) then
    (select v.title from fabrik.record_version v where v.record_id=m.record_id order by v.change_no desc limit 1) end,m.kind),m.reason,
   jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id,'request_id',m.request_id,
    'from_scope_id',m.from_scope_id,'from_scope_name',fabrik_private.scope_name(m.from_scope_id),
    'to_scope_id',m.to_scope_id,'to_scope_name',fabrik_private.scope_name(m.to_scope_id))
   ||case when a.authority_class='administrator' then jsonb_build_object('losing_access',m.losing_access,'gaining_access',m.gaining_access) else '{}'::jsonb end
  from fabrik.record_move m where m.moved_at>=p_from and m.moved_at<p_to
  union all
  select c.at,'c:'||lpad(c.event_id::text,19,'0'),case when c.field='owner_actor_id' then 'scope_handed_on' else 'scope_renamed' end,c.scope_id,c.changed_by_actor_id,
   case when c.field='owner_actor_id' then fabrik_private.actor_name(c.new_value::uuid) else c.new_value end,c.reason,
   jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value)
   ||case when c.field='owner_actor_id' then jsonb_build_object('old_owner_name',fabrik_private.actor_name(c.old_value::uuid),
    'new_owner_name',fabrik_private.actor_name(c.new_value::uuid)) else '{}'::jsonb end
  from fabrik.scope_change c where c.at>=p_from and c.at<p_to
  union all
  select s.created_at,'o:'||s.scope_id::text,'scope_created',s.scope_id,s.created_by,s.display_name,coalesce(s.created_reason,'Made at setup'),
   jsonb_build_object('code',s.code,'description',s.description,'is_private',s.is_private,'owner_name',fabrik_private.actor_name(s.owner_actor_id))
  from fabrik.scope s where s.created_at>=p_from and s.created_at<p_to
  union all
  select x.at,'x:'||lpad(x.event_id::text,19,'0'),'scope_deleted',null::uuid,x.deleted_by_actor_id,x.display_name,x.reason,
   jsonb_build_object('deleted_scope_id',x.scope_id,'code',x.code,'is_private',x.is_private,
    'description',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.description end,
    'grants_removed',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.grants_removed end)
  from fabrik.scope_deletion x where x.at>=p_from and x.at<p_to
  union all
  select z.issued_at,'g:'||z.authorisation_id::text,case when z.mode='explicit_approval' then 'approval_given' else 'grant_issued' end,z.scope_id,z.issued_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,
    'record_kinds',z.record_kinds,'record_id',z.record_id,'own_records',z.own_records,'expires_at',z.expires_at)
  from fabrik.authorisation z where z.issued_at>=p_from and z.issued_at<p_to
  union all
  select z.revoked_at,'r:'||z.authorisation_id::text,'grant_revoked',z.scope_id,z.revoked_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.revocation_reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds)
  from fabrik.authorisation z where z.revoked_at>=p_from and z.revoked_at<p_to
  union all
  select c.changed_at,'a:'||c.change_id::text,case when c.old_value is null then 'actor_created' else 'actor_changed' end,null::uuid,c.changed_by_actor_id,
   fabrik_private.actor_name(c.actor_id),null::text,
   jsonb_build_object('changed_actor_id',c.actor_id)||case when c.old_value is null then '{}'::jsonb
    else jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value) end
  from fabrik.actor_change c where c.changed_at>=p_from and c.changed_at<p_to and (c.old_value is not null or c.field='actor_id')
  union all
  select f.at,'f:'||lpad(f.event_id::text,19,'0'),'file_'||f.event,f.scope_id,f.actor_id,f.name,null::text,
   jsonb_build_object('object_id',f.object_id,'previous_name',f.previous_name,'attributed_by',f.attributed_by,'login',f.login)
  from fabrik.file_event f where f.at>=p_from and f.at<p_to
  union all
  select s.at,'s:'||lpad(s.event_id::text,19,'0'),s.event,null::uuid,s.actor_id,fabrik_private.actor_name(s.actor_id),null::text,
   jsonb_build_object('session_id',s.session_id,'auth_user_id',s.auth_user_id,'user_agent',s.user_agent,'ip',s.ip)
  from fabrik.sign_in_event s where s.at>=p_from and s.at<p_to
  union all
  select n.at,'n:'||lpad(n.event_id::text,19,'0'),'change_refused',
   case when a.authority_class='administrator' or fabrik_private.can_see_scope(n.scope_id) or fabrik_private.scope_owner(n.scope_id)=a.actor_id then n.scope_id end,
   n.actor_id,n.problem,null::text,
   jsonb_build_object('function',n.function_name,'kind',n.kind,'record_id',n.record_id,'problem',n.problem,'auth_user_id',n.auth_user_id)
  from fabrik.refusal_event n where n.at>=p_from and n.at<p_to
  union all
  select t.at,'t:'||lpad(t.event_id::text,19,'0'),'access_template_changed',null::uuid,t.changed_by_actor_id,t.code,t.reason,
   jsonb_build_object('code',t.code,'old_grants',t.old_value->'grants','new_grants',t.new_value->'grants',
    'old_description',t.old_value->>'description','new_description',t.new_value->>'description',
    'old_authority_class',t.old_value->>'authority_class','new_authority_class',t.new_value->>'authority_class')
  from fabrik.access_template_change t where t.at>=p_from and t.at<p_to
  union all
  select q2.at,'h:'||lpad(q2.event_id::text,19,'0'),'second_factor_set',null::uuid,q2.changed_by_actor_id,q2.new_value,q2.reason,
   jsonb_build_object('old_value',q2.old_value,'new_value',q2.new_value)
  from fabrik.sign_in_setting_change q2 where q2.at>=p_from and q2.at<p_to and a.authority_class='administrator'
  union all
  select g.at,g.k,g.event,null::uuid,g.actor_id,g.subject,null::text,g.details
  from fabrik_private.graph_batch_events(p_from,p_to) g where a.authority_class='administrator'),
 keyed as (select e.*,(extract(epoch from e.at)*1000000)::bigint micros from events e),
 page as (select * from keyed where p_cursor is null or (micros,k)<(c_at,c_key) order by micros desc,k desc limit p_limit)
 select jsonb_build_object(
  'items',coalesce(jsonb_agg(jsonb_build_object('at',p.at,'event',p.event,'scope_id',p.scope_id,'scope_name',fabrik_private.scope_name(p.scope_id),
    'actor_id',p.actor_id,'actor_name',fabrik_private.actor_name(p.actor_id),'subject',p.subject,'reason',p.reason)||p.details order by p.micros desc,p.k desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(p.micros::text||'/'||p.k order by p.micros,p.k))[1] end) into result
 from page p;
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

-- ===================================================================

-- ===================================================================
-- 8z. Private sessions, for named people.
-- ===================================================================
-- Each person's agent uploads the text of every session to the person's sessions scope, and an administrator reads
-- every scope that is not private, so administrators read every person's sessions. An administrator makes one
-- person's sessions scope private, owned by that person, on the business's instruction, with
-- fabrik_make_sessions_private: each grant there ends, and the person holds one grant on evidence, issued in their own
-- name. An administrator then sees the scope's name and owner, and nothing in it. Its owner alone makes it ordinary
-- again, with fabrik_make_sessions_ordinary. fabrik_add_scope makes a private sessions scope for the person its code names.
-- The audit log gives sessions_made_private and sessions_made_ordinary.
set role fabrik_owner;
alter table fabrik.scope_change drop constraint if exists scope_change_field_check;
alter table fabrik.scope_change add constraint scope_change_field_check check (field in ('display_name','description','owner_actor_id','is_private'));

-- The sessions scope a change of privacy in this transaction is changing; set only by
-- fabrik_private.set_sessions_privacy.
create or replace function fabrik_private.changing_privacy() returns uuid
language sql stable set search_path=pg_catalog as $$
 select nullif(current_setting('fabrik.changing_privacy',true),'')::uuid
$$;
reset role;
revoke all on function fabrik_private.changing_privacy() from public, anon, authenticated;
grant execute on function fabrik_private.changing_privacy() to fabrik_writer, fabrik_reader;

-- Who may read which scope changes: whoever reads the scope, and an administrator, of a change to a
-- sessions scope's privacy.
drop policy if exists scope_change_reader_read on fabrik.scope_change;
create policy scope_change_reader_read on fabrik.scope_change for select to fabrik_reader
 using (fabrik_private.scope_read_for((select (fabrik_private.current_actor()).actor_id),scope_id,null,null)
  or (field='is_private' and (select (fabrik_private.current_actor()).authority_class)='administrator'));

set role fabrik_owner;
create or replace function fabrik_private.guard_scope() returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 perform fabrik_private.lock_writes();
 if tg_op='DELETE' then
  if current_user='fabrik_owner' and old.scope_id=fabrik_private.deleting_scope() then return old; end if;
  raise exception 'Disable scopes; delete only an empty one, with fabrik_delete_scope' using errcode='23514';
 end if;
 -- A sessions scope becomes private, or ordinary again, only from fabrik_private.set_sessions_privacy.
 if tg_op='UPDATE' and current_user='fabrik_owner' and new.scope_id=fabrik_private.changing_privacy() and starts_with(new.code,'sessions_')
  and row(new.scope_id,new.code,new.created_by,new.created_at,new.created_reason) is not distinct from row(old.scope_id,old.code,old.created_by,old.created_at,old.created_reason) then
  return new;
 end if;
 if tg_op='UPDATE' and row(new.scope_id,new.code,new.created_by,new.created_at,new.created_reason,new.is_private) is distinct from row(old.scope_id,old.code,old.created_by,old.created_at,old.created_reason,old.is_private) then
  raise exception 'Scope identity is fixed' using errcode='23514';
 end if;
 if tg_op='UPDATE' and new.owner_actor_id is distinct from old.owner_actor_id
  and not (current_user='fabrik_owner' and new.scope_id=fabrik_private.handing_on_scope()) then
  raise exception 'A private scope changes owner only when its owner hands it on, with fabrik_hand_on_scope' using errcode='23514';
 end if;
 return new;
end $$;

create or replace function fabrik_private.guard_authorisation() returns trigger
language plpgsql set search_path=pg_catalog as $$
declare a fabrik.actor; own uuid;
begin
 -- Deleting an empty scope deletes its grants and approvals, only from fabrik_private.delete_scope.
 if tg_op='DELETE' and current_user='fabrik_owner' and old.scope_id=fabrik_private.deleting_scope() then return old; end if;
 -- A deletion empties the approval requests that carried its record's content.
 if tg_op='UPDATE' and current_user='fabrik_owner' and fabrik_private.deleting_record() is not null then
  if old.mode='explicit_approval' and fabrik_private.carries_record(old.request_payload,fabrik_private.deleting_record())
   and (to_jsonb(new)-array['request_payload','reason'])=(to_jsonb(old)-array['request_payload','reason'])
   and new.request_payload=fabrik_private.erased_request(old.request_payload,fabrik_private.deleting_record())
   and new.reason=(case when old.request_payload->>'record_id'=fabrik_private.deleting_record()::text then 'Deleted' else old.reason end) then
   return new;
  end if;
  raise exception 'A deletion empties only the approvals that carry its record' using errcode='42501';
 end if;
 -- Handing a private scope on ends each grant and unused approval its old owner gave there, only
 -- from fabrik_private.hand_on_scope.
 if tg_op='UPDATE' and current_user='fabrik_owner' and old.scope_id=fabrik_private.handing_on_scope() then
  if old.revoked_at is null and new.revoked_at is not null and new.revoked_by_actor_id=old.issued_by_actor_id
   and (to_jsonb(new)-array['revoked_at','revoked_by_actor_id','revocation_reason'])=(to_jsonb(old)-array['revoked_at','revoked_by_actor_id','revocation_reason']) then
   return new;
  end if;
  raise exception 'Handing a scope on ends only the grants its old owner gave' using errcode='42501';
 end if;
 -- Making a sessions scope private, or ordinary again, ends each grant there, only from
 -- fabrik_private.set_sessions_privacy. A sessions scope opens to its person with one grant on
 -- evidence, from its owner where it is private and from an administrator where it is not, only from
 -- fabrik_private.open_sessions_for.
 if tg_op in ('INSERT','UPDATE') and current_user='fabrik_owner' and new.scope_id=fabrik_private.changing_privacy() then
  if tg_op='UPDATE' and old.revoked_at is null and new.revoked_at is not null
   and (to_jsonb(new)-array['revoked_at','revoked_by_actor_id','revocation_reason'])=(to_jsonb(old)-array['revoked_at','revoked_by_actor_id','revocation_reason']) then
   return new;
  end if;
  if tg_op='INSERT' and new.executor_actor_id=new.accountable_human_id and new.mode='standing_permission' and new.record_id is null
   and not new.own_records and new.expires_at is null and new.record_kinds=array['evidence']
   and (new.issued_by_actor_id=fabrik_private.scope_owner(new.scope_id)
    or (fabrik_private.scope_owner(new.scope_id) is null and exists(select 1 from fabrik.actor i where i.actor_id=new.issued_by_actor_id
     and i.enabled and i.actor_kind='human' and i.authority_class='administrator'))) then
   return new;
  end if;
  raise exception 'Changing a sessions scope''s privacy ends its grants and opens it to its person alone' using errcode='42501';
 end if;
 -- A private scope opens to its owner with one full grant, issued in their own name, only from
 -- fabrik_private.open_scope_for.
 if tg_op='INSERT' and current_user='fabrik_owner' and new.scope_id=fabrik_private.opening_scope() then
  if new.issued_by_actor_id=fabrik_private.scope_owner(new.scope_id) and new.executor_actor_id=new.issued_by_actor_id
   and new.accountable_human_id=new.issued_by_actor_id and new.mode='standing_permission' and new.record_id is null
   and not new.own_records and new.expires_at is null then
   return new;
  end if;
  raise exception 'A private scope opens with one full grant to its owner' using errcode='42501';
 end if;
 if current_user<>'fabrik_writer' then raise exception 'Use authority functions' using errcode='42501'; end if;
 a:=fabrik_private.acting_actor();
 if tg_op='DELETE' then raise exception 'Authorisations are retained' using errcode='23514'; end if;
 -- In a private scope, its owner gives and ends every grant and approval; elsewhere, an administrator.
 own:=fabrik_private.scope_owner(new.scope_id);
 if tg_op='INSERT' then
  -- A private sessions scope holds its person's own grant alone, so the upload hook finds one
  -- sessions scope for each person.
  if own is not null and exists(select 1 from fabrik.scope s where s.scope_id=new.scope_id and starts_with(s.code,'sessions_')) then
   raise exception 'A private sessions scope holds its person''s own grant alone' using errcode='42501';
  end if;
  if new.issued_by_actor_id<>a.actor_id or (own is null and a.authority_class<>'administrator') or (own is not null and a.actor_id<>own) then
   raise exception '%',case when own is null then 'Administrator issuer required' else 'Only the scope''s owner gives grants and approvals in a private scope' end using errcode='42501';
  end if;
  if not exists(select 1 from fabrik.actor e join fabrik.actor h on h.actor_id=e.accountable_human_id
   where e.actor_id=new.executor_actor_id and h.actor_id=new.accountable_human_id and h.actor_kind='human' and e.enabled and h.enabled) then
   raise exception 'Invalid executor or accountable human' using errcode='23514';
  end if;
  if new.expires_at is null and new.mode='explicit_approval' then
   raise exception 'Exact approval requires expiry' using errcode='23514';
  end if;
  return new;
 end if;
 if (to_jsonb(new)-array['revoked_at','revoked_by_actor_id','revocation_reason','consumed_version_id','consumed_deletion_id'])
   is distinct from (to_jsonb(old)-array['revoked_at','revoked_by_actor_id','revocation_reason','consumed_version_id','consumed_deletion_id']) then
  raise exception 'Authority scope is immutable; revoke and issue another grant' using errcode='23514';
 end if;
 if row(new.revoked_at,new.revoked_by_actor_id,new.revocation_reason) is distinct from row(old.revoked_at,old.revoked_by_actor_id,old.revocation_reason) then
  if (own is null and a.authority_class<>'administrator') or (own is not null and a.actor_id<>own)
   or old.revoked_at is not null or new.revoked_at is null or new.revoked_by_actor_id<>a.actor_id then
   raise exception 'Invalid revocation' using errcode='42501';
  end if;
 end if;
 if new.consumed_version_id is distinct from old.consumed_version_id then
  if old.consumed_version_id is not null or new.consumed_version_id is null or old.mode<>'explicit_approval'
    or new.executor_actor_id<>a.actor_id or not fabrik_private.authority_live(new.authorisation_id)
    or not exists(select 1 from fabrik.record_version where version_id=new.consumed_version_id and authorisation_id=new.authorisation_id and executor_actor_id=a.actor_id) then
   raise exception 'Invalid approval consumption' using errcode='42501';
  end if;
 end if;
 if new.consumed_deletion_id is distinct from old.consumed_deletion_id then
  if old.consumed_deletion_id is not null or old.consumed_version_id is not null or new.consumed_deletion_id is null or old.mode<>'explicit_approval'
    or new.executor_actor_id<>a.actor_id or not fabrik_private.authority_live(new.authorisation_id)
    or not exists(select 1 from fabrik.record_deletion where deletion_id=new.consumed_deletion_id and authorisation_id=new.authorisation_id and executor_actor_id=a.actor_id) then
   raise exception 'Invalid approval consumption' using errcode='42501';
  end if;
 end if;
 return new;
end $$;

-- Opens a sessions scope to its person: one grant on evidence, with read, create, edit and delete,
-- issued by p_issuer, as bootstrap.sql's is. Called only by add_scope and set_sessions_privacy.
create or replace function fabrik_private.open_sessions_for(p_scope uuid, p_person uuid, p_issuer uuid) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare kinds text[]:=array['evidence']; actions text[]:=array['read','create','edit','delete']; req jsonb; g uuid;
begin
 req:=jsonb_build_object('scope_id',p_scope,'operation','grant','executor',p_person,'kinds',kinds,'record',null,'actions',actions,'expiry',null,
  'reason','Their agent keeps the text of each session with them here.');
 perform set_config('fabrik.changing_privacy',p_scope::text,true);
 insert into fabrik.authorisation(scope_id,executor_actor_id,accountable_human_id,issued_by_actor_id,mode,issuance_request_id,issuance_hash,record_kinds,record_id,allowed_actions,own_records,expires_at,reason)
 values(p_scope,p_person,p_person,p_issuer,'standing_permission',gen_random_uuid(),
  encode(sha256(convert_to(jsonb_build_object('format',1,'request',req,'executor',p_person,'human',p_person)::text,'UTF8')),'hex'),
  kinds,null,actions,false,null,'Their agent keeps the text of each session with them here.') returning authorisation_id into g;
 perform set_config('fabrik.changing_privacy','',true);
 return g;
end $$;

-- Adds a scope, with its bucket, and opens a private one to its owner: a private sessions scope
-- with one grant on evidence, and any other with a full grant. fabrik_add_scope calls it after every check.
create or replace function fabrik_private.add_scope(p_code text, p_display_name text, p_description text, p_private boolean, p_owner uuid, p_creator uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s fabrik.scope; g uuid;
begin
 insert into fabrik.scope(code,display_name,description,created_by,created_reason,is_private,owner_actor_id)
 values(p_code,p_display_name,p_description,p_creator,p_reason,p_private,case when p_private then p_owner end) returning * into s;
 if p_private and starts_with(p_code,'sessions_') then
  g:=fabrik_private.open_sessions_for(s.scope_id,p_owner,p_owner);
 elsif p_private then
  g:=fabrik_private.open_scope_for(s.scope_id,p_owner);
 end if;
 return jsonb_build_object('scope_id',s.scope_id,'code',s.code,'name',s.display_name,'description',s.description,
  'created_at',s.created_at,'created_by',fabrik_private.actor_name(p_creator),'reason',p_reason,
  'is_private',s.is_private,'owner_actor_id',s.owner_actor_id,'owner_name',fabrik_private.actor_name(s.owner_actor_id),'owner_grant_id',g);
end $$;

-- The sessions scopes of a person: the scope whose code names their Auth user id, and each scope
-- whose code starts sessions_ where they hold a live grant with create on the whole scope.
create or replace function fabrik_private.sessions_scopes(p_person uuid) returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 select s.scope_id from fabrik.scope s join fabrik.actor p on p.actor_id=p_person
 where s.code='sessions_'||replace(p.auth_user_id::text,'-','')
  or (starts_with(s.code,'sessions_') and exists(select 1 from fabrik.authorisation z where z.scope_id=s.scope_id and z.executor_actor_id=p_person
   and z.mode='standing_permission' and z.record_id is null and not z.own_records and 'create'=any(z.allowed_actions)
   and fabrik_private.authority_live(z.authorisation_id)))
$$;

-- Makes a sessions scope private, owned by p_person, or ordinary again. Ends each grant and unused
-- approval there, opens the scope to p_person with a grant p_issuer gives, and logs the change.
-- make_sessions_private and make_sessions_ordinary call it after every check.
create or replace function fabrik_private.set_sessions_privacy(p_scope uuid, p_private boolean, p_person uuid, p_executor uuid, p_issuer uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare o fabrik.scope; n fabrik.scope; g uuid; ended integer;
begin
 select * into o from fabrik.scope where scope_id=p_scope for update;
 if o.is_private=p_private then
  raise exception 'The scope % is already %',o.display_name,case when p_private then 'private' else 'ordinary' end using errcode='22023';
 end if;
 perform set_config('fabrik.changing_privacy',p_scope::text,true);
 update fabrik.authorisation set revoked_at=clock_timestamp(),revoked_by_actor_id=p_executor,
  revocation_reason=case when p_private then 'The sessions were made private: ' else 'The sessions were made ordinary: ' end||p_reason
 where scope_id=p_scope and revoked_at is null and consumed_version_id is null and consumed_deletion_id is null;
 get diagnostics ended=row_count;
 update fabrik.scope set is_private=p_private,owner_actor_id=case when p_private then p_person end where scope_id=p_scope returning * into n;
 g:=fabrik_private.open_sessions_for(p_scope,p_person,p_issuer);
 perform set_config('fabrik.changing_privacy','',true);
 perform set_config('fabrik.renaming_scope',p_scope::text,true);
 insert into fabrik.scope_change(scope_id,field,old_value,new_value,changed_by_actor_id,reason)
 values(p_scope,'is_private',o.is_private::text,p_private::text,p_executor,p_reason);
 perform set_config('fabrik.renaming_scope','',true);
 return jsonb_build_object('scope_id',n.scope_id,'code',n.code,'name',n.display_name,'is_private',n.is_private,
  'owner_actor_id',n.owner_actor_id,'owner_name',fabrik_private.actor_name(n.owner_actor_id),
  'person_actor_id',p_person,'person_name',fabrik_private.actor_name(p_person),'grants_ended',ended,
  'grant_id',g,'issued_by',fabrik_private.actor_name(p_issuer),
  'changed_at',clock_timestamp(),'changed_by',fabrik_private.actor_name(p_executor),'reason',p_reason);
end $$;
reset role;
revoke all on function fabrik_private.open_sessions_for(uuid,uuid,uuid), fabrik_private.sessions_scopes(uuid),
 fabrik_private.set_sessions_privacy(uuid,boolean,uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function fabrik_private.sessions_scopes(uuid), fabrik_private.set_sessions_privacy(uuid,boolean,uuid,uuid,uuid,text) to fabrik_writer;

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
-- Checks a new scope and adds it. A private scope's code starts sessions_ only when it names its owner's Auth user id.
create or replace function fabrik_private.add_scope(p_code text, p_display_name text, p_description text, p_reason text default null,
 p_private boolean default false, p_owner text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; c text:=btrim(coalesce(p_code,'')); n text:=btrim(coalesce(p_display_name,'')); d text:=btrim(coalesce(p_description,''));
 private boolean:=coalesce(p_private,false); o uuid; people jsonb; clash fabrik.scope;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator adds a scope' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for the change, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 if not private and p_owner is not null then raise exception 'Only a private scope has an owner' using errcode='22023'; end if;
 if c !~ '^[a-z][a-z0-9_]{0,62}$' then
  raise exception 'A scope''s code is lower case letters, digits and underscores, starting with a letter, at most 63 characters' using errcode='22023';
 end if;
 if private and c in ('general','routines','reference') then
  raise exception 'The code % is kept for fabrik''s own scopes',c using errcode='22023';
 end if;
 if n='' or length(n)>200 then raise exception 'Give the scope''s name, at most 200 characters, as p_display_name' using errcode='22023'; end if;
 if d='' or length(d)>4000 then raise exception 'Give what the scope covers, at most 4000 characters, as p_description' using errcode='22023'; end if;
 select * into clash from fabrik.scope x where c=x.code or lower(n) in (lower(btrim(x.display_name)),lower(x.code)) limit 1;
 if found then
  raise exception 'Another scope has the name or code "%": % (code %)',case when c=clash.code then c else n end,clash.display_name,clash.code using errcode='23505';
 end if;
 if private then
  if p_owner is null then
   o:=a.actor_id;
  else
   people:=fabrik_private.named_people((select coalesce(jsonb_agg(jsonb_build_object('actor_id',x.actor_id,'display_name',x.display_name)),'[]'::jsonb)
    from fabrik.actor x where x.actor_kind='human' and x.enabled),p_owner);
   if jsonb_array_length(people)=0 then raise exception 'No enabled person has a name with "%"',p_owner using errcode='22023'; end if;
   if jsonb_array_length(people)>1 then
    raise exception 'More than one person fits "%": %',p_owner,(select string_agg(x->>'display_name',', ') from jsonb_array_elements(people) x) using errcode='22023';
   end if;
   o:=(people->0->>'actor_id')::uuid;
  end if;
 end if;
 if private and starts_with(c,'sessions_') and c is distinct from (select 'sessions_'||replace(x.auth_user_id::text,'-','') from fabrik.actor x where x.actor_id=o) then
  raise exception 'The code % is kept for fabrik''s own scopes. A private sessions scope''s code is sessions_ and its owner''s Auth user id with its hyphens removed',c using errcode='22023';
 end if;
 return fabrik_private.add_scope(c,n,d,private,o,a.actor_id,btrim(p_reason));
end $$;

create or replace function fabrik_private.make_sessions_private(p_person text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; people jsonb; p uuid; hits uuid[]; sc fabrik.scope;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator makes a person''s sessions private' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for making the sessions private, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 if btrim(coalesce(p_person,''))='' then raise exception 'Name the person whose sessions are made private, as p_person' using errcode='22023'; end if;
 people:=fabrik_private.named_people((select coalesce(jsonb_agg(jsonb_build_object('actor_id',x.actor_id,'display_name',x.display_name)),'[]'::jsonb)
  from fabrik.actor x where x.actor_kind='human' and x.enabled),p_person);
 if jsonb_array_length(people)=0 then raise exception 'No enabled person has a name with "%"',p_person using errcode='22023'; end if;
 if jsonb_array_length(people)>1 then
  raise exception 'More than one person fits "%": %',p_person,(select string_agg(x->>'display_name',', ') from jsonb_array_elements(people) x) using errcode='22023';
 end if;
 p:=(people->0->>'actor_id')::uuid;
 select array_agg(distinct x) into hits from fabrik_private.sessions_scopes(p) x;
 if hits is null then
  raise exception '% has no sessions scope. Make it as adding the person does',people->0->>'display_name' using errcode='22023';
 end if;
 if cardinality(hits)>1 then
  raise exception '% has more than one sessions scope: %',people->0->>'display_name',
   (select string_agg(format('%s (code %s)',x.display_name,x.code),'; ' order by x.code) from fabrik.scope x where x.scope_id=any(hits)) using errcode='22023';
 end if;
 select * into sc from fabrik.scope where scope_id=hits[1];
 if sc.is_private then raise exception 'The scope % is already private',sc.display_name using errcode='22023'; end if;
 return fabrik_private.set_sessions_privacy(sc.scope_id,true,p,a.actor_id,p,btrim(p_reason));
end $$;

create or replace function fabrik_private.make_sessions_ordinary(p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; sc fabrik.scope; issuer uuid;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 select s.* into sc from fabrik.scope s where s.is_private and s.owner_actor_id=a.actor_id and starts_with(s.code,'sessions_')
  order by s.code='sessions_'||replace(a.auth_user_id::text,'-','') desc, s.code limit 1;
 if not found or a.actor_kind<>'human' then
  raise exception 'Only the owner of a private sessions scope makes it ordinary' using errcode='42501';
 end if;
 if p_reason is null or btrim(p_reason)='' then raise exception 'Give the reason for making the sessions ordinary, as p_reason' using errcode='22023'; end if;
 if length(btrim(p_reason))>4000 then raise exception 'A reason is at most 4000 characters' using errcode='22023'; end if;
 select x.actor_id into issuer from fabrik.actor x
  where x.enabled and x.actor_kind='human' and x.authority_class='administrator'
  order by x.actor_id=sc.created_by desc,
   x.actor_id is not distinct from (select c.changed_by_actor_id from fabrik.scope_change c where c.scope_id=sc.scope_id and c.field='is_private' and c.new_value='true'
    order by c.event_id desc limit 1) desc,
   x.actor_id limit 1;
 if issuer is null then
  raise exception 'fabrik has no enabled administrator to give the grant in %',sc.display_name using errcode='22023';
 end if;
 return fabrik_private.set_sessions_privacy(sc.scope_id,false,a.actor_id,a.actor_id,issuer,btrim(p_reason));
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.make_sessions_private(text,text), fabrik_private.make_sessions_ordinary(text) from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
-- Makes a person's sessions scope private, owned by them, and ends each grant there. Only a person who is an
-- administrator makes it, on the business's instruction.
create or replace function fabrik.fabrik_make_sessions_private(p_person text, p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.make_sessions_private(p_person,p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_make_sessions_private',m,null,null,null);
end $$;

-- Makes the caller's private sessions scope ordinary again, so administrators read it.
create or replace function fabrik.fabrik_make_sessions_ordinary(p_reason text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.make_sessions_ordinary(p_reason);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_make_sessions_ordinary',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_make_sessions_private(text,text), fabrik.fabrik_make_sessions_ordinary(text) from public, anon;
grant execute on function fabrik.fabrik_make_sessions_private(text,text), fabrik.fabrik_make_sessions_ordinary(text) to authenticated;

-- The audit log, with each change of a sessions scope's privacy, as sessions_made_private and sessions_made_ordinary.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- What happened from p_from until p_to, newest first, as far as the caller may read. Each item
-- names its time, event, scope, actor and subject, with the ids that lead to the full entry. A
-- private scope's handing on is scope_handed_on, and an administrator sees no description of a
-- deleted private scope, nor its grants, unless they deleted it. A refused change is change_refused,
-- for the refused actor, an administrator, and a private scope's owner, with the scope only for a
-- reader who can see it. A change to an access template is access_template_changed. A scope's making
-- is scope_created, with the reason it was added. A change of the second factor is second_factor_set,
-- for administrators. Each batch graph-reader sent and closed is graph_batch_sent and graph_batch_saved, for
-- administrators.
create or replace function fabrik.fabrik_get_audit(p_from timestamptz, p_to timestamptz, p_cursor text default null, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; c_at bigint; c_key text; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if p_from is null or p_to is null or p_from>=p_to then raise exception 'A period needs a start before its end' using errcode='22023'; end if;
 if p_cursor is not null then
  if p_cursor !~ '^[0-9]+/[a-z]:[0-9a-f-]+$' then raise exception 'Invalid audit cursor' using errcode='22023'; end if;
  c_at:=split_part(p_cursor,'/',1)::bigint; c_key:=split_part(p_cursor,'/',2);
 end if;
 with events as (
  select v.recorded_at at,'v:'||v.version_id::text k,'record_saved' event,r.scope_id,v.executor_actor_id actor_id,v.title subject,v.change_reason reason,
   jsonb_build_object('record_id',v.record_id,'kind',r.kind,'version_id',v.version_id,'version_number',v.version_number,
    'authorisation_id',v.authorisation_id,'accountable_human_id',v.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(v.accountable_human_id)) details
  from fabrik_private.audit_versions(p_from,p_to) v cross join lateral (select v.kind,v.scope_id) r
  union all
  select d.deleted_at,'d:'||d.deletion_id::text,'record_deleted',d.scope_id,d.executor_actor_id,d.kind,d.reason,
   jsonb_build_object('record_id',d.record_id,'kind',d.kind,'deletion_id',d.deletion_id,'authorisation_id',d.authorisation_id,
    'accountable_human_id',d.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(d.accountable_human_id),
    'approved_by_actor_id',z.issued_by_actor_id,'approved_by_name',fabrik_private.actor_name(z.issued_by_actor_id),'content_sha256',d.content_sha256)
  from fabrik.record_deletion d left join fabrik.authorisation z on z.authorisation_id=d.authorisation_id
  where d.deleted_at>=p_from and d.deleted_at<p_to
  union all
  select m.moved_at,'m:'||m.move_id::text,'record_moved',m.to_scope_id,m.executor_actor_id,
   coalesce(case when fabrik_private.can_read_record(m.record_id) then
    (select v.title from fabrik.record_version v where v.record_id=m.record_id order by v.change_no desc limit 1) end,m.kind),m.reason,
   jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id,'request_id',m.request_id,
    'from_scope_id',m.from_scope_id,'from_scope_name',fabrik_private.scope_name(m.from_scope_id),
    'to_scope_id',m.to_scope_id,'to_scope_name',fabrik_private.scope_name(m.to_scope_id))
   ||case when a.authority_class='administrator' then jsonb_build_object('losing_access',m.losing_access,'gaining_access',m.gaining_access) else '{}'::jsonb end
  from fabrik.record_move m where m.moved_at>=p_from and m.moved_at<p_to
  union all
  select c.at,'c:'||lpad(c.event_id::text,19,'0'),case c.field when 'owner_actor_id' then 'scope_handed_on'
    when 'is_private' then case when c.new_value='true' then 'sessions_made_private' else 'sessions_made_ordinary' end else 'scope_renamed' end,c.scope_id,c.changed_by_actor_id,
   case c.field when 'owner_actor_id' then fabrik_private.actor_name(c.new_value::uuid) when 'is_private' then fabrik_private.scope_name(c.scope_id) else c.new_value end,c.reason,
   jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value)
   ||case when c.field='owner_actor_id' then jsonb_build_object('old_owner_name',fabrik_private.actor_name(c.old_value::uuid),
    'new_owner_name',fabrik_private.actor_name(c.new_value::uuid)) else '{}'::jsonb end
  from fabrik.scope_change c where c.at>=p_from and c.at<p_to
  union all
  select s.created_at,'o:'||s.scope_id::text,'scope_created',s.scope_id,s.created_by,s.display_name,coalesce(s.created_reason,'Made at setup'),
   jsonb_build_object('code',s.code,'description',s.description,'is_private',s.is_private,'owner_name',fabrik_private.actor_name(s.owner_actor_id))
  from fabrik.scope s where s.created_at>=p_from and s.created_at<p_to
  union all
  select x.at,'x:'||lpad(x.event_id::text,19,'0'),'scope_deleted',null::uuid,x.deleted_by_actor_id,x.display_name,x.reason,
   jsonb_build_object('deleted_scope_id',x.scope_id,'code',x.code,'is_private',x.is_private,
    'description',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.description end,
    'grants_removed',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.grants_removed end)
  from fabrik.scope_deletion x where x.at>=p_from and x.at<p_to
  union all
  select z.issued_at,'g:'||z.authorisation_id::text,case when z.mode='explicit_approval' then 'approval_given' else 'grant_issued' end,z.scope_id,z.issued_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,
    'record_kinds',z.record_kinds,'record_id',z.record_id,'own_records',z.own_records,'expires_at',z.expires_at)
  from fabrik.authorisation z where z.issued_at>=p_from and z.issued_at<p_to
  union all
  select z.revoked_at,'r:'||z.authorisation_id::text,'grant_revoked',z.scope_id,z.revoked_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.revocation_reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds)
  from fabrik.authorisation z where z.revoked_at>=p_from and z.revoked_at<p_to
  union all
  select c.changed_at,'a:'||c.change_id::text,case when c.old_value is null then 'actor_created' else 'actor_changed' end,null::uuid,c.changed_by_actor_id,
   fabrik_private.actor_name(c.actor_id),null::text,
   jsonb_build_object('changed_actor_id',c.actor_id)||case when c.old_value is null then '{}'::jsonb
    else jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value) end
  from fabrik.actor_change c where c.changed_at>=p_from and c.changed_at<p_to and (c.old_value is not null or c.field='actor_id')
  union all
  select f.at,'f:'||lpad(f.event_id::text,19,'0'),'file_'||f.event,f.scope_id,f.actor_id,f.name,null::text,
   jsonb_build_object('object_id',f.object_id,'previous_name',f.previous_name,'attributed_by',f.attributed_by,'login',f.login)
  from fabrik.file_event f where f.at>=p_from and f.at<p_to
  union all
  select s.at,'s:'||lpad(s.event_id::text,19,'0'),s.event,null::uuid,s.actor_id,fabrik_private.actor_name(s.actor_id),null::text,
   jsonb_build_object('session_id',s.session_id,'auth_user_id',s.auth_user_id,'user_agent',s.user_agent,'ip',s.ip)
  from fabrik.sign_in_event s where s.at>=p_from and s.at<p_to
  union all
  select n.at,'n:'||lpad(n.event_id::text,19,'0'),'change_refused',
   case when a.authority_class='administrator' or fabrik_private.can_see_scope(n.scope_id) or fabrik_private.scope_owner(n.scope_id)=a.actor_id then n.scope_id end,
   n.actor_id,n.problem,null::text,
   jsonb_build_object('function',n.function_name,'kind',n.kind,'record_id',n.record_id,'problem',n.problem,'auth_user_id',n.auth_user_id)
  from fabrik.refusal_event n where n.at>=p_from and n.at<p_to
  union all
  select t.at,'t:'||lpad(t.event_id::text,19,'0'),'access_template_changed',null::uuid,t.changed_by_actor_id,t.code,t.reason,
   jsonb_build_object('code',t.code,'old_grants',t.old_value->'grants','new_grants',t.new_value->'grants',
    'old_description',t.old_value->>'description','new_description',t.new_value->>'description',
    'old_authority_class',t.old_value->>'authority_class','new_authority_class',t.new_value->>'authority_class')
  from fabrik.access_template_change t where t.at>=p_from and t.at<p_to
  union all
  select q2.at,'h:'||lpad(q2.event_id::text,19,'0'),'second_factor_set',null::uuid,q2.changed_by_actor_id,q2.new_value,q2.reason,
   jsonb_build_object('old_value',q2.old_value,'new_value',q2.new_value)
  from fabrik.sign_in_setting_change q2 where q2.at>=p_from and q2.at<p_to and a.authority_class='administrator'
  union all
  select g.at,g.k,g.event,null::uuid,g.actor_id,g.subject,null::text,g.details
  from fabrik_private.graph_batch_events(p_from,p_to) g where a.authority_class='administrator'),
 keyed as (select e.*,(extract(epoch from e.at)*1000000)::bigint micros from events e),
 page as (select * from keyed where p_cursor is null or (micros,k)<(c_at,c_key) order by micros desc,k desc limit p_limit)
 select jsonb_build_object(
  'items',coalesce(jsonb_agg(jsonb_build_object('at',p.at,'event',p.event,'scope_id',p.scope_id,'scope_name',fabrik_private.scope_name(p.scope_id),
    'actor_id',p.actor_id,'actor_name',fabrik_private.actor_name(p.actor_id),'subject',p.subject,'reason',p.reason)||p.details order by p.micros desc,p.k desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(p.micros::text||'/'||p.k order by p.micros,p.k))[1] end) into result
 from page p;
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

-- ===================================================================

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- The record that came from another system: the one whose current version's payload.source names the system and
-- the id it had there, among the records the caller may read that are not deleted. Null when there is none. A
-- deleted record's versions are emptied, so it never matches. The first record created wins if two carry one source.
create or replace function fabrik.fabrik_find_by_source(p_system text, p_id text) returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
declare found_id uuid;
begin
 perform fabrik_private.read_actor();
 select r.record_id into found_id from fabrik.record_version v join fabrik.record r using(record_id)
 where v.payload->'source' is not null and v.payload->'source'->>'id'=p_id and v.payload->'source'->>'system'=p_system
  and r.deleted_at is null
  and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id)
  and fabrik_private.can_read_record(r.record_id)
 order by r.created_at,r.record_id limit 1;
 return found_id;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_find_by_source(text,text) from public, anon;
grant execute on function fabrik.fabrik_find_by_source(text,text) to authenticated;
notify pgrst, 'reload schema';

-- Several links from one record, saved as one version. Each is {target, relation, note, locator}, the target named
-- as fabrik_link names it, and goes to the target's latest version. As fabrik_link does, each replaces the record's
-- link of that relation to the same record, and a parent replaces any other parent. A list that names one link
-- twice is refused.
grant create on schema fabrik to fabrik_reader;
set role fabrik_owner;
grant create on schema fabrik_task to fabrik_reader;
reset role;
set role fabrik_reader;
create or replace function fabrik_task.link_many(p_record text, p_links jsonb, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record); r jsonb; added jsonb; kept jsonb; made jsonb;
begin
 if jsonb_typeof(p_links) is distinct from 'array' or jsonb_array_length(p_links)=0 or exists(select 1 from jsonb_array_elements(p_links) l
   where jsonb_typeof(l) is distinct from 'object' or jsonb_typeof(l->'target') is distinct from 'string' or jsonb_typeof(l->'relation') is distinct from 'string') then
  raise exception 'Give the links as a list, each with a target and a relation' using errcode='22023';
 end if;
 if jsonb_array_length(p_links)>200 then raise exception 'Too many items: links' using errcode='22023'; end if;
 select jsonb_agg(jsonb_build_object('target_record_id',fabrik_task.record_id(l->>'target'),'relation',l->'relation','note',l->'note','locator',l->'locator') order by n)
  into added from jsonb_array_elements(p_links) with ordinality x(l,n);
 if exists(select 1 from jsonb_array_elements(added) a group by a->>'relation',a->>'target_record_id' having count(*)>1)
   or (select count(*) from jsonb_array_elements(added) a where a->>'relation'='parent')>1 then
  raise exception 'The list names one link twice' using errcode='22023';
 end if;
 r:=fabrik_task.latest(rid);
 select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('target_version_id',l->'target_version_id','relation',l->'relation','locator',l->'locator','note',l->'note'))
  order by (l->>'link_id')::uuid),'[]'::jsonb) into kept
 from jsonb_array_elements(r->'links') l
 where not exists(select 1 from jsonb_array_elements(fabrik_task.version_links((r->'version'->>'version_id')::uuid)) m
   join jsonb_array_elements(added) a on a->>'relation'=m->>'relation' and (a->>'target_record_id'=m->>'target_record_id' or a->>'relation'='parent')
  where m->>'link_id'=l->>'link_id');
 select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('target_version_id',fabrik_task.latest((a->>'target_record_id')::uuid)->'version'->'version_id',
  'relation',a->'relation','locator',a->'locator','note',a->'note')) order by n) into made from jsonb_array_elements(added) with ordinality y(a,n);
 return fabrik_task.change(rid,p_reason,'{}'::jsonb,null,kept||made,p_preview);
end $$;

create or replace function fabrik.fabrik_link_many(p_record text, p_links jsonb, p_reason text, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.link_many(p_record,p_links,p_reason,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_record); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_link_many',m,null,null,coalesce(r::text,p_record));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_reader;
reset role;
revoke all on function fabrik_task.link_many(text,jsonb,text,boolean), fabrik.fabrik_link_many(text,jsonb,text,boolean) from public, anon;
grant execute on function fabrik_task.link_many(text,jsonb,text,boolean), fabrik.fabrik_link_many(text,jsonb,text,boolean) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- The lookups and the change the connector's ported tools share. A record whose latest payload holds
-- properties.trashed_at is trashed: the ported delete_record saves it so, and restore_record removes it.
-- The lookups leave trashed records out unless asked for them.
-- ===================================================================

-- A title names a record by one rule, here and in fabrik_task.record_id: the one record not trashed that has the
-- title, or, when no record not trashed has it, the one trashed record that has it. Where more than one could be
-- meant, the refusal lists each, a trashed one marked deleted. An id names any record.
set role fabrik_owner;
create or replace function fabrik_task.record_id(p_record text, p_scope uuid) returns uuid
language plpgsql stable set search_path=pg_catalog as $$
declare t text:=btrim(coalesce(p_record,'')); page jsonb; cut bigint; cur bigint; pages jsonb[]:='{}'; hits jsonb; live jsonb;
begin
 if t='' then raise exception 'Name a record by its id or its title' using errcode='22023'; end if;
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return t::uuid; end if;
 loop
  page:=fabrik.fabrik_find_records(null,p_scope,t,cut,cur,100);
  cut:=(page->>'cutoff')::bigint;
  pages:=array_append(pages,coalesce((select jsonb_agg(x) from jsonb_array_elements(page->'items') x where lower(btrim(x->>'title'))=lower(t)),'[]'::jsonb));
  cur:=(page->>'next_cursor')::bigint;
  exit when cur is null;
 end loop;
 hits:=fabrik_task.joined(pages);
 if jsonb_array_length(hits)=1 then return (hits->0->>'record_id')::uuid; end if;
 if jsonb_array_length(hits)=0 then raise exception 'Record unavailable: no record you can read has the title "%"',t using errcode='42501'; end if;
 -- Only where more than one has the title is each read for whether it is trashed.
 select jsonb_agg(x||jsonb_build_object('deleted',
  fabrik.fabrik_get_record((x->>'record_id')::uuid)->'version'->'payload'->'properties'->'trashed_at' is not null)) into hits
 from jsonb_array_elements(hits) x;
 select coalesce(jsonb_agg(x),'[]'::jsonb) into live from jsonb_array_elements(hits) x where not (x->>'deleted')::boolean;
 if jsonb_array_length(live)=1 then return (live->0->>'record_id')::uuid; end if;
 raise exception 'More than one record has the title "%": %',t,
  (select string_agg(format('%s (%s, saved %s%s, id %s)',x->>'title',fabrik_task.scope_name((x->>'scope_id')::uuid),x->>'saved_at',
    case when (x->>'deleted')::boolean then ', deleted' else '' end,x->>'record_id'),'; ')
   from jsonb_array_elements(hits) x) using errcode='22023';
end $$;
revoke all on function fabrik_task.record_id(text,uuid) from public, anon;
grant execute on function fabrik_task.record_id(text,uuid) to authenticated;

-- The record named by its id, or by its title by fabrik_task.record_id's rule and in its words, for the security
-- definer reads, which cannot run fabrik_task. A record the caller may not read, or a deleted one, is refused as
-- unavailable.
create or replace function fabrik_private.readable_record_id(p_record text) returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
declare t text:=btrim(coalesce(p_record,'')); rid uuid; hits jsonb; live jsonb;
begin
 if t='' then raise exception 'Name a record by its id or its title' using errcode='22023'; end if;
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then rid:=t::uuid;
 else
  select coalesce(jsonb_agg(jsonb_build_object('record_id',r.record_id,'title',v.title,'scope',s.display_name,'saved_at',v.recorded_at,
   'deleted',v.payload->'properties'->'trashed_at' is not null) order by v.change_no desc),'[]'::jsonb)
  into hits from fabrik.record_version v join fabrik.record r using(record_id) join fabrik.scope s on s.scope_id=r.scope_id
  where lower(btrim(v.title))=lower(t) and r.deleted_at is null
   and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id)
   and fabrik_private.can_read_record(r.record_id);
  if jsonb_array_length(hits)=0 then raise exception 'Record unavailable: no record you can read has the title "%"',t using errcode='42501'; end if;
  select coalesce(jsonb_agg(x),'[]'::jsonb) into live from jsonb_array_elements(hits) x where not (x->>'deleted')::boolean;
  if jsonb_array_length(hits)=1 then rid:=(hits->0->>'record_id')::uuid;
  elsif jsonb_array_length(live)=1 then rid:=(live->0->>'record_id')::uuid;
  else
   raise exception 'More than one record has the title "%": %',t,(select string_agg(format('%s (%s, saved %s%s, id %s)',x->>'title',x->>'scope',x->>'saved_at',
    case when (x->>'deleted')::boolean then ', deleted' else '' end,x->>'record_id'),'; ') from jsonb_array_elements(hits) x) using errcode='22023';
  end if;
 end if;
 if not fabrik_private.can_read_record(rid) or exists(select 1 from fabrik.record where record_id=rid and deleted_at is not null) then
  raise exception 'Record unavailable' using errcode='42501';
 end if;
 return rid;
end $$;
reset role;
revoke all on function fabrik_private.readable_record_id(text) from public, anon, authenticated;
grant execute on function fabrik_private.readable_record_id(text) to fabrik_reader;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- The records whose title is p_name, ignoring case and outer spaces, and whose payload.type is p_type when it is
-- given: latest versions of records the caller may read, not deleted, newest save first, at most 50. Trashed records
-- are left out unless p_trashed; each item's deleted is true for a trashed one.
create or replace function fabrik.fabrik_find_by_name(p_name text, p_type text default null, p_trashed boolean default false) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
 perform fabrik_private.read_actor();
 select coalesce(jsonb_agg(jsonb_build_object('record_id',x.record_id,'kind',x.kind,'type',x.payload->'type','title',x.title,
  'scope_id',x.scope_id,'saved_at',x.recorded_at,'deleted',x.payload->'properties'->'trashed_at' is not null) order by x.change_no desc),'[]'::jsonb) into result
 from (select r.record_id,r.kind,r.scope_id,v.title,v.payload,v.recorded_at,v.change_no
  from fabrik.record_version v join fabrik.record r using(record_id)
  where lower(btrim(v.title))=lower(btrim(coalesce(p_name,'')))
   and (p_type is null or v.payload->>'type'=p_type)
   and (coalesce(p_trashed,false) or v.payload->'properties'->'trashed_at' is null)
   and r.deleted_at is null
   and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id)
   and fabrik_private.can_read_record(r.record_id)
  order by v.change_no desc limit 50) x;
 return result;
end $$;

-- The records of one payload.type whose payload holds p_match, and whose title holds every word of p_words in any
-- case: latest versions of records the caller may read, not deleted, trashed ones only when p_trashed and otherwise
-- none. With p_own, only the caller's own: those whose first version was saved for the person the caller answers to,
-- which fabrik keeps and no payload can set. Each item's latest_own is true when its latest version was also saved for
-- that person, so a caller can leave out a record someone else changed last. With p_records, only those records.
-- Newest save first, at most p_limit (1 to 500); more is true when there were more.
create or replace function fabrik.fabrik_find_typed(p_type text, p_match jsonb default '{}', p_words text default null,
 p_trashed boolean default false, p_limit integer default 100, p_own boolean default false, p_records uuid[] default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare n integer:=coalesce(p_limit,100); words text[]; result jsonb; me fabrik.actor;
begin
 me:=fabrik_private.read_actor();
 if n<1 or n>500 then raise exception 'The limit is 1 to 500' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_match,'{}'::jsonb))<>'object' then raise exception 'The match is a JSON object' using errcode='22023'; end if;
 words:=array(select w from regexp_split_to_table(lower(btrim(coalesce(p_words,''))),'\s+') w where w<>'');
 select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object('record_id',x.record_id,'kind',x.kind,'scope_id',x.scope_id,'title',x.title,
  'version_id',x.version_id,'saved_at',x.recorded_at,'payload',x.payload,'latest_own',x.accountable_human_id=me.accountable_human_id)
  order by x.change_no desc) filter (where x.rn<=n),'[]'::jsonb),
  'more',count(*)>n) into result
 from (select r.record_id,r.kind,r.scope_id,v.title,v.version_id,v.recorded_at,v.payload,v.change_no,v.accountable_human_id,
  row_number() over (order by v.change_no desc) rn
  from fabrik.record_version v join fabrik.record r using(record_id)
  where v.payload->>'type'=p_type
   and (p_records is null or v.record_id=any(p_records))
   and v.payload@>coalesce(p_match,'{}'::jsonb)
   and (select bool_and(strpos(lower(coalesce(v.title,'')),w)>0) from unnest(words) w) is not false
   and (v.payload->'properties'->'trashed_at' is not null)=coalesce(p_trashed,false)
   and (not coalesce(p_own,false) or exists(select 1 from fabrik.record_version f where f.record_id=v.record_id and f.version_number=1
    and f.accountable_human_id=me.accountable_human_id))
   and r.deleted_at is null
   and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id)
   and fabrik_private.can_read_record(r.record_id)
  order by v.change_no desc limit n+1) x;
 return result;
end $$;

-- The contacts, records of type Person or Organization, whose properties.email is p_value in any case and with no outer
-- spaces (p_key email), or whose properties.telephone has p_value's digits and leading + (p_key telephone): latest
-- versions of records the caller may read, not deleted and not trashed. Items as fabrik_find_typed gives them, newest
-- save first, at most p_limit (1 to 500); more is true when there were more.
create or replace function fabrik.fabrik_find_contacts(p_key text, p_value text, p_limit integer default 10) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare n integer:=coalesce(p_limit,10); want text; result jsonb; me fabrik.actor;
begin
 me:=fabrik_private.read_actor();
 if n<1 or n>500 then raise exception 'The limit is 1 to 500' using errcode='22023'; end if;
 if coalesce(p_key,'') not in ('email','telephone') then raise exception 'The key is email or telephone' using errcode='22023'; end if;
 want:=case when p_key='email' then lower(btrim(coalesce(p_value,''))) else regexp_replace(coalesce(p_value,''),'[^0-9+]','','g') end;
 if want in ('','+') then raise exception 'Give the % to find',p_key using errcode='22023'; end if;
 select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object('record_id',x.record_id,'kind',x.kind,'scope_id',x.scope_id,'title',x.title,
  'version_id',x.version_id,'saved_at',x.recorded_at,'payload',x.payload,'latest_own',x.accountable_human_id=me.accountable_human_id)
  order by x.change_no desc) filter (where x.rn<=n),'[]'::jsonb),
  'more',count(*)>n) into result
 from (select r.record_id,r.kind,r.scope_id,v.title,v.version_id,v.recorded_at,v.payload,v.change_no,v.accountable_human_id,
  row_number() over (order by v.change_no desc) rn
  from fabrik.record_version v join fabrik.record r using(record_id)
  where v.payload->>'type' in ('Person','Organization')
   and case when p_key='email' then lower(btrim(v.payload->'properties'->>'email'))
    else regexp_replace(v.payload->'properties'->>'telephone','[^0-9+]','','g') end=want
   and v.payload->'properties'->'trashed_at' is null
   and r.deleted_at is null
   and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id)
   and fabrik_private.can_read_record(r.record_id)
  order by v.change_no desc limit n+1) x;
 return result;
end $$;

-- The records linked to or from p_record by a relation in p_relations. 'out': the targets of the links of
-- p_record's latest version, each at its latest version. 'in': the records whose latest version links to any version
-- of p_record. 'both': the two together. Records the caller may read, not deleted and not trashed, newest save first.
-- p_record is named as fabrik_task.record_id names a record, through fabrik_private.readable_record_id.
create or replace function fabrik.fabrik_linked(p_record text, p_relations text[], p_direction text default 'both') returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare rid uuid; latest uuid; result jsonb;
begin
 perform fabrik_private.read_actor();
 if coalesce(p_direction,'') not in ('out','in','both') then raise exception 'The direction is out, in or both' using errcode='22023'; end if;
 rid:=fabrik_private.readable_record_id(p_record);
 select v.version_id into latest from fabrik.record_version v where v.record_id=rid order by v.change_no desc limit 1;
 with found as (
  select tv.record_id,l.relation,'out' as direction,l.note from fabrik.version_link l join fabrik.record_version tv on tv.version_id=l.target_version_id
  where p_direction in ('out','both') and l.source_version_id=latest and l.relation=any(p_relations)
  union all
  select sv.record_id,l.relation,'in',l.note from fabrik.version_link l join fabrik.record_version sv on sv.version_id=l.source_version_id
   join fabrik.record_version tv on tv.version_id=l.target_version_id
  where p_direction in ('in','both') and tv.record_id=rid and l.relation=any(p_relations)
   and sv.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=sv.record_id))
 select coalesce(jsonb_agg(jsonb_build_object('record_id',f.record_id,'kind',r.kind,'type',v.payload->'type','title',v.title,'relation',f.relation,
  'direction',f.direction,'note',f.note,'saved_at',v.recorded_at,'payload',v.payload) order by v.change_no desc,f.relation,f.direction),'[]'::jsonb) into result
 from found f join fabrik.record r on r.record_id=f.record_id
 join fabrik.record_version v on v.record_id=f.record_id and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=f.record_id)
 where r.deleted_at is null and v.payload->'properties'->'trashed_at' is null and fabrik_private.can_read_record(r.record_id);
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_find_by_name(text,text,boolean), fabrik.fabrik_find_typed(text,jsonb,text,boolean,integer,boolean,uuid[]),
 fabrik.fabrik_find_contacts(text,text,integer), fabrik.fabrik_linked(text,text[],text) from public, anon;
grant execute on function fabrik.fabrik_find_by_name(text,text,boolean), fabrik.fabrik_find_typed(text,jsonb,text,boolean,integer,boolean,uuid[]),
 fabrik.fabrik_find_contacts(text,text,integer), fabrik.fabrik_linked(text,text[],text) to authenticated;
notify pgrst, 'reload schema';

-- A new version of a record whose properties are its old ones with p_properties merged in, a key given as JSON null
-- removed; p_fields merged into the payload's top level, as fabrik_change_record merges them; its title p_title when
-- given; its links kept. It answers as fabrik_change_record does.
grant create on schema fabrik to fabrik_reader;
set role fabrik_owner;
grant create on schema fabrik_task to fabrik_reader;
reset role;
set role fabrik_reader;
create or replace function fabrik_task.change_properties(p_record text, p_reason text, p_properties jsonb, p_fields jsonb default '{}',
 p_title text default null, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=fabrik_task.record_id(p_record); p jsonb:=coalesce(p_properties,'{}'::jsonb); f jsonb:=coalesce(p_fields,'{}'::jsonb); old jsonb; merged jsonb;
begin
 if jsonb_typeof(p)<>'object' then raise exception 'The properties are a JSON object' using errcode='22023'; end if;
 if jsonb_typeof(f)<>'object' then raise exception 'The fields are a JSON object' using errcode='22023'; end if;
 old:=fabrik_task.latest(rid)->'version'->'payload'->'properties';
 merged:=(case when jsonb_typeof(old)='object' then old else '{}'::jsonb end||p)-array(select key from jsonb_each(p) where value='null'::jsonb);
 -- A record with no properties gains none from a change that sets none.
 f:=f-'properties'||case when old is null and merged='{}'::jsonb then '{}'::jsonb else jsonb_build_object('properties',merged) end;
 return fabrik_task.change(rid,p_reason,f,p_title,null,p_preview);
end $$;

create or replace function fabrik.fabrik_change_properties(p_record text, p_reason text, p_properties jsonb, p_fields jsonb default '{}',
 p_title text default null, p_preview boolean default false) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r uuid;
begin
 return fabrik_task.change_properties(p_record,p_reason,p_properties,p_fields,p_title,p_preview);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 begin r:=fabrik_task.record_id(p_record); exception when others then r:=null; end;
 return fabrik_task.refused('fabrik_change_properties',m,null,null,coalesce(r::text,p_record));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_reader;
reset role;
revoke all on function fabrik_task.change_properties(text,text,jsonb,jsonb,text,boolean), fabrik.fabrik_change_properties(text,text,jsonb,jsonb,text,boolean) from public, anon;
grant execute on function fabrik_task.change_properties(text,text,jsonb,jsonb,text,boolean), fabrik.fabrik_change_properties(text,text,jsonb,jsonb,text,boolean) to authenticated;
notify pgrst, 'reload schema';

-- The tasks ready to start: open, untrashed tasks the caller may read, not deleted, with no blocks link to any of
-- their versions from the latest version of an open, untrashed task the caller may read. Open is neither completed
-- nor cancelled. With p_project, only the project's tasks: those its latest version links by has_task, and those
-- whose latest version has a parent link to it. Soonest forecast finish first, then by title.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_ready_tasks(p_project text default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare pid uuid; result jsonb;
begin
 perform fabrik_private.read_actor();
 if p_project is not null then
  pid:=fabrik_private.readable_record_id(p_project);
  -- A has_task link also comes from a person or a business that has a task, as maxy-code kept it: only a plan's are a project's.
  if not exists(select 1 from fabrik.record_version v where v.record_id=pid and v.payload->>'activity_kind'='plan'
   and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=pid)) then
   raise exception 'Not a project: "%" is not a plan',p_project using errcode='22023';
  end if;
 end if;
 with latest as (
  select r.record_id,v.version_id,v.title,v.payload,v.recorded_at
  from fabrik.record_version v join fabrik.record r using(record_id)
  where r.kind='activity' and v.payload->>'activity_kind'='task' and r.deleted_at is null
   and coalesce(v.payload->>'state','') not in ('completed','cancelled')
   and v.payload->'properties'->'trashed_at' is null
   and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id)
   and fabrik_private.can_read_record(r.record_id))
 select coalesce(jsonb_agg(jsonb_build_object('record_id',t.record_id,'title',t.title,'state',t.payload->'state','saved_at',t.recorded_at,'payload',t.payload)
  order by t.payload->>'forecast_finish_at' nulls last,t.title,t.record_id),'[]'::jsonb) into result
 from latest t
 where (pid is null
   or exists(select 1 from fabrik.version_link l join fabrik.record_version tv on tv.version_id=l.target_version_id
    where l.relation='has_task' and tv.record_id=t.record_id
     and l.source_version_id=(select p.version_id from fabrik.record_version p where p.record_id=pid order by p.change_no desc limit 1))
   or exists(select 1 from fabrik.version_link l join fabrik.record_version pv on pv.version_id=l.target_version_id
    where l.relation='parent' and l.source_version_id=t.version_id and pv.record_id=pid))
  and not exists(select 1 from fabrik.version_link l join fabrik.record_version tv on tv.version_id=l.target_version_id
   join latest b on b.version_id=l.source_version_id
   where l.relation='blocks' and tv.record_id=t.record_id);
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_ready_tasks(text) from public, anon;
grant execute on function fabrik.fabrik_ready_tasks(text) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8za. Mailbox settings, for the fabrik-apps connector's mail tools.
-- ===================================================================
-- Where each mailbox is and who signs in to it, one row per mailbox. The password is not here: it is saved in Vault as
-- the secret imap_<name>, by the connector, once fabrik_list_mailboxes or fabrik_save_mailbox has accepted the caller as
-- an administrator. Only the three functions below read or change a row, and only for an administrator.
set role fabrik_owner;
create table if not exists fabrik_private.mailbox (
 name text primary key check (name ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
 host text not null,
 port int not null default 993 check (port between 1 and 65535),
 username text not null,
 updated_at timestamptz not null default now(),
 address text check (address is null or (length(address)<=320 and address ~ '^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$')),
 smtp_host text,
 smtp_port int not null default 465 check (smtp_port between 1 and 65535),
 signature text,
 signature_html text check (signature_html is null or length(signature_html)<=50000),
 watch boolean not null default false
);
revoke all on fabrik_private.mailbox from public, anon, authenticated;
grant select on fabrik_private.mailbox to fabrik_reader;
grant select, insert, update on fabrik_private.mailbox to fabrik_writer;
reset role;

-- Saves a mailbox's settings: adds it, or changes the one that has the name. Only an administrator saves one. The name is
-- lowercase letters, digits, _ and -, at most 40, and starts with a letter or digit. The From address is one email
-- address, the username when none is given. A mailbox with an SMTP host sends as well as drafts: ports 587, 25 and
-- 2525 use STARTTLS and any other port implicit TLS. The signature is plain text, at most 2,000 characters, put under
-- the body of each draft and message. A refusal for a person who is not an administrator is logged, as the second
-- factor's is. Answers the saved row, never a password.
grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.save_mailbox(p_name text, p_host text, p_port int, p_username text, p_address text default null,
 p_smtp_host text default null, p_smtp_port int default 465, p_signature text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; n text:=lower(btrim(coalesce(p_name,''))); h text:=lower(btrim(coalesce(p_host,''))); u text:=btrim(coalesce(p_username,''));
 e text:=nullif(btrim(coalesce(p_address,'')),''); sh text:=nullif(lower(btrim(coalesce(p_smtp_host,''))),'');
 sig text:=nullif(btrim(coalesce(p_signature,''),E' \n\r\t'),'');
 dns constant text:='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$'; m fabrik_private.mailbox;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then raise exception 'Only an administrator saves a mailbox' using errcode='42501'; end if;
 if n !~ '^[a-z0-9][a-z0-9_-]{0,39}$' then
  raise exception 'A mailbox name is lowercase letters, digits, _ and -, at most 40, starting with a letter or digit, as p_name' using errcode='22023';
 end if;
 if length(h)>253 or h !~ dns then raise exception 'Give the mailbox''s host as a DNS name: letters, digits and inner hyphens in dot-separated labels of at most 63, at most 253 in all, as p_host' using errcode='22023'; end if;
 if p_port is null or p_port<1 or p_port>65535 then raise exception 'The port is from 1 to 65535, as p_port' using errcode='22023'; end if;
 if u='' or length(u)>320 or u ~ '[[:cntrl:]]' then raise exception 'Give the username, at most 320 characters and no control characters, as p_username' using errcode='22023'; end if;
 e:=coalesce(e,u);
 if length(e)>320 or e !~ '^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$' then
  raise exception 'Give the From address as one email address, such as ann@example.com, as p_address' using errcode='22023';
 end if;
 if sh is not null and (length(sh)>253 or sh !~ dns) then
  raise exception 'Give the SMTP host as a DNS name, as p_smtp_host, or none for a mailbox that only drafts' using errcode='22023';
 end if;
 if p_smtp_port is null or p_smtp_port<1 or p_smtp_port>65535 then raise exception 'The SMTP port is from 1 to 65535, as p_smtp_port' using errcode='22023'; end if;
 if length(sig)>2000 then raise exception 'The signature is at most 2,000 characters, as p_signature' using errcode='22023'; end if;
 insert into fabrik_private.mailbox(name,host,port,username,updated_at,address,smtp_host,smtp_port,signature)
 values(n,h,p_port,u,clock_timestamp(),e,sh,p_smtp_port,sig)
 on conflict (name) do update set host=excluded.host, port=excluded.port, username=excluded.username, updated_at=excluded.updated_at,
  address=excluded.address, smtp_host=excluded.smtp_host, smtp_port=excluded.smtp_port, signature=excluded.signature
 returning * into m;
 return jsonb_build_object('name',m.name,'host',m.host,'port',m.port,'username',m.username,'address',m.address,'smtp_host',m.smtp_host,
  'smtp_port',m.smtp_port,'signature',m.signature,'updated_at',m.updated_at);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.save_mailbox(text,text,int,text,text,text,int,text) from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_save_mailbox(p_name text, p_host text, p_port int, p_username text, p_address text default null,
 p_smtp_host text default null, p_smtp_port int default 465, p_signature text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.save_mailbox(p_name,p_host,p_port,p_username,p_address,p_smtp_host,p_smtp_port,p_signature);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_save_mailbox',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_save_mailbox(text,text,int,text,text,text,int,text) from public, anon;
grant execute on function fabrik.fabrik_save_mailbox(text,text,int,text,text,text,int,text) to authenticated;

-- Sets a mailbox's plain-text signature, its HTML signature or both, for an administrator. A part given as null is kept,
-- and a part given as an empty string, or as spaces alone, is removed. The plain-text signature is at most 2,000
-- characters and the HTML one at most 50,000. A refusal for a person who is not an administrator is logged, as the
-- mailbox's save is. Answers the mailbox's name and both signatures as they are now stored.
grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.save_mailbox_signature(p_name text, p_text text default null, p_html text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; n text:=lower(btrim(coalesce(p_name,'')));
 t text:=btrim(p_text,E' \n\r\t'); h text:=btrim(p_html,E' \n\r\t'); m fabrik_private.mailbox;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then raise exception 'Only an administrator sets a mailbox''s signature' using errcode='42501'; end if;
 if p_text is null and p_html is null then raise exception 'Give the plain-text signature as p_text, the HTML signature as p_html, or both' using errcode='22023'; end if;
 if length(t)>2000 then raise exception 'The signature is at most 2,000 characters, as p_text' using errcode='22023'; end if;
 if length(h)>50000 then raise exception 'The HTML signature is at most 50,000 characters, as p_html' using errcode='22023'; end if;
 update fabrik_private.mailbox set
  signature=case when p_text is null then signature else nullif(t,'') end,
  signature_html=case when p_html is null then signature_html else nullif(h,'') end,
  updated_at=clock_timestamp()
 where name=n returning * into m;
 if m.name is null then raise exception 'No mailbox is named "%"', n using errcode='22023'; end if;
 return jsonb_build_object('name',m.name,'signature',m.signature,'signature_html',m.signature_html,'updated_at',m.updated_at);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.save_mailbox_signature(text,text,text) from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_save_mailbox_signature(p_name text, p_text text default null, p_html text default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare m text; c text;
begin
 return fabrik_private.save_mailbox_signature(p_name,p_text,p_html);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_save_mailbox_signature',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_save_mailbox_signature(text,text,text) from public, anon;
grant execute on function fabrik.fabrik_save_mailbox_signature(text,text,text) to authenticated;

-- Every mailbox's settings, whether source-watch keeps it current, and its time of saving, by name, for an
-- administrator. Never a password.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_list_mailboxes() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 if a.actor_kind is distinct from 'human' or a.authority_class is distinct from 'administrator' then raise exception 'Only an administrator lists mailboxes' using errcode='42501'; end if;
 return jsonb_build_object('items',coalesce((select jsonb_agg(jsonb_build_object('name',m.name,'host',m.host,'port',m.port,'username',m.username,
  'address',m.address,'smtp_host',m.smtp_host,'smtp_port',m.smtp_port,'signature',m.signature,'signature_html',m.signature_html,'watch',m.watch,
  'updated_at',m.updated_at) order by m.name) from fabrik_private.mailbox m),'[]'::jsonb));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_list_mailboxes() from public, anon;
grant execute on function fabrik.fabrik_list_mailboxes() to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- The public agents: chat boxes on the owner's website, which the public-agent hosted function answers from each
-- agent's INSTRUCTIONS.md and KNOWLEDGE.md in the private bucket public-agent. The bucket has no rule for a signed-in person, so only the
-- function reads or writes it, with the project's service key. The settings row holds the Claude model and the daily
-- cap in tokens, and the Turnstile site key the chat page draws its check with. The usage table holds each day's tokens, counted from Claude's answers, and nothing a visitor typed.
-- Only the function reads or changes either table.
set role fabrik_owner;
create table if not exists fabrik_private.public_agent_setting (
 id boolean primary key default true check (id),
 model text not null default 'claude-haiku-5-5' check (model ~ '^claude-[a-z0-9.-]{1,60}$'),
 daily_cap_tokens integer not null default 500000 check (daily_cap_tokens between 1000 and 100000000),
 updated_at timestamptz not null default now()
);
alter table fabrik_private.public_agent_setting add column if not exists turnstile_sitekey text
 check (turnstile_sitekey ~ '^[0-9]x[A-Za-z0-9_-]{18,60}$');
insert into fabrik_private.public_agent_setting(id) values (true) on conflict (id) do nothing;
create table if not exists fabrik_private.public_agent_usage (
 day date primary key,
 tokens bigint not null default 0 check (tokens >= 0)
);
alter table fabrik_private.public_agent_setting enable row level security;
alter table fabrik_private.public_agent_usage enable row level security;
revoke all on fabrik_private.public_agent_setting, fabrik_private.public_agent_usage from public, anon, authenticated;
reset role;
insert into storage.buckets(id, name, public) values ('public-agent', 'public-agent', false) on conflict (id) do nothing;

-- Any number of public agents, as upgrade 0014 makes them: one row each in public_agent, and each day's tokens per agent.
-- Whether the project has used the chat box, read as the postgres login, which reads Storage and the Vault.
select set_config('fabrik.chat_used', (exists (select 1 from storage.objects where bucket_id = 'public-agent' and name = 'KNOWLEDGE.md')
  or exists (select 1 from vault.secrets where name = 'public_agent_anthropic_key'))::text, true);

set role fabrik_owner;
create table if not exists fabrik_private.public_agent (
 slug text primary key check (slug ~ '^[a-z0-9-]{1,40}$'),
 name text not null check (length(btrim(name)) between 1 and 80),
 purpose text not null default '' check (length(purpose) <= 500),
 model text not null default 'claude-haiku-5-5' check (model ~ '^claude-[a-z0-9.-]{1,60}$'),
 daily_cap_tokens integer not null default 500000 check (daily_cap_tokens between 1000 and 100000000),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now()
);
alter table fabrik_private.public_agent enable row level security;
revoke all on fabrik_private.public_agent from public, anon, authenticated;
alter table fabrik_private.public_agent_setting add column if not exists page_address text
 check (page_address ~ '^https://[a-z0-9.-]{1,253}(:[0-9]{1,5})?$');
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'fabrik_private' and table_name = 'public_agent_setting' and column_name = 'model') then
    if current_setting('fabrik.chat_used', true) = 'true' or exists (select 1 from fabrik_private.public_agent_usage) then
      insert into fabrik_private.public_agent(slug, name, model, daily_cap_tokens)
      select 'chat', 'Chat', model, daily_cap_tokens from fabrik_private.public_agent_setting where id
      on conflict (slug) do nothing;
    end if;
    alter table fabrik_private.public_agent_setting drop column model, drop column daily_cap_tokens;
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'fabrik_private' and table_name = 'public_agent_usage' and column_name = 'slug') then
    alter table fabrik_private.public_agent_usage add column slug text;
    update fabrik_private.public_agent_usage set slug = 'chat';
    alter table fabrik_private.public_agent_usage alter column slug set not null,
      drop constraint public_agent_usage_pkey, add primary key (slug, day),
      add foreign key (slug) references fabrik_private.public_agent(slug) on delete cascade;
  end if;
end $$;
reset role;

-- Each public agent's topic, as upgrade 0021 adds it: a short text the chat pages group the agents by, empty for none.
set role fabrik_owner;
alter table fabrik_private.public_agent add column if not exists topic text not null default '' check (length(topic) <= 80);
reset role;

-- Each public agent's greeting, as upgrade 0022 adds it: plain text its chat page shows as the first message of a new
-- conversation, without calling Claude, empty for none.
set role fabrik_owner;
alter table fabrik_private.public_agent add column if not exists greeting text not null default '' check (length(greeting) <= 600);
reset role;

-- Each public-agent pass's questions, as upgrade 0023 adds them: the pass's signature, the time it ends and how many
-- questions it has answered. The public-agent function takes one question from the row before it calls Claude, and
-- refuses the pass once it has answered 20. Nothing in a row names a visitor. Only the public-agent function reads or
-- changes it.
set role fabrik_owner;
create table if not exists fabrik_private.public_agent_pass (
 signature text primary key check (signature ~ '^[0-9a-f]{64}$'),
 until timestamptz not null,
 questions integer not null default 0 check (questions >= 0)
);
create index if not exists public_agent_pass_until on fabrik_private.public_agent_pass (until);
alter table fabrik_private.public_agent_pass enable row level security;
revoke all on fabrik_private.public_agent_pass from public, anon, authenticated;
reset role;

-- The public agents' conversations, as upgrade 0015 keeps them: one row for each question an agent answered, with the
-- conversation's id the chat page made, the agent, the time, the question, the answer shown and its tokens. Nothing
-- that identifies a visitor is kept. Only the public-agent function reads or changes it.
set role fabrik_owner;
create table if not exists fabrik_private.public_exchange (
 id bigint generated always as identity primary key,
 conversation uuid not null,
 slug text not null references fabrik_private.public_agent(slug) on delete cascade,
 at timestamptz not null default now(),
 question text not null,
 answer text not null,
 input_tokens integer not null default 0 check (input_tokens >= 0),
 output_tokens integer not null default 0 check (output_tokens >= 0)
);
create index if not exists public_exchange_slug_at on fabrik_private.public_exchange (slug, at);
create index if not exists public_exchange_conversation on fabrik_private.public_exchange (conversation);
alter table fabrik_private.public_exchange enable row level security;
revoke all on fabrik_private.public_exchange from public, anon, authenticated;
reset role;

-- ===================================================================
-- 8z. Tags: a scope's files tagged with the glossary's terms of a class, such as its topics.
-- ===================================================================
-- A glossary term that names one thing of a class, such as the topic Masks, names that class as instance_of, and may
-- name the broader term of the same class it comes under as broader. An entity of a class that has such terms is one of
-- them, saved as the glossary writes it, and each term it comes under is saved with it. A file is tagged with a term
-- when one of its parts holds the term's entity: the graph reader gives a part the terms it names or is about as it
-- reads it, and fabrik_tag_file adds them to a file read before. Search follows a term's entity to the parts it came
-- from, and fabrik_get_tagged_files lists a term's files.

-- The glossary's terms that name one thing of a class, each with its class, the term it comes under, and its definition.
create or replace function fabrik_private.glossary_instances() returns table(term text, class text, broader text, definition text)
language sql stable set search_path=pg_catalog as $$
 select g.term, g.instance_of, g.broader, g.definition from fabrik.glossary_term g where g.instance_of is not null
$$;

-- The term of the class p_class that a name gives, by its term or one of its other names, in any case, as the glossary
-- writes it; or null.
create or replace function fabrik_private.instance_named(p_class text, p_name text) returns text
language sql stable set search_path=pg_catalog as $$
 select g.term from fabrik.glossary_term g
 where g.instance_of=p_class and (lower(g.term)=lower(btrim(p_name)) or lower(btrim(p_name)) in (select lower(o) from unnest(g.other_names) o))
 order by lower(g.term)=lower(btrim(p_name)) desc, g.term limit 1
$$;

-- The terms p_term comes under, the nearest first.
create or replace function fabrik_private.broader_terms(p_term text) returns setof text
language sql stable set search_path=pg_catalog as $$
 with recursive up(term, n) as (
  select g.broader, 1 from fabrik.glossary_term g where g.term=p_term and g.broader is not null
  union all
  select g.broader, u.n+1 from up u join fabrik.glossary_term g on g.term=u.term where g.broader is not null and u.n<100)
 select term from up order by n
$$;

-- p_term and the terms that come under it, at any depth.
create or replace function fabrik_private.narrower_terms(p_term text) returns setof text
language sql stable set search_path=pg_catalog as $$
 with recursive down(term, n) as (
  select p_term, 0
  union all
  select g.term, d.n+1 from down d join fabrik.glossary_term g on g.broader=d.term where d.n<100)
 select distinct term from down
$$;

-- Entities held to the glossary, with each term they name that comes under another followed by the terms it comes
-- under, where the list lacks them.
create or replace function fabrik_private.with_broader(p_entities jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare x jsonb; t text; ents jsonb:=p_entities; seen jsonb:='{}'::jsonb;
begin
 for x in select value from jsonb_array_elements(p_entities) loop
  seen:=seen||jsonb_build_object(file_search.graph_key(x->>'name'),true);
 end loop;
 for x in select value from jsonb_array_elements(p_entities) loop
  continue when not exists(select 1 from fabrik.glossary_term g where g.term=x->>'name' and g.instance_of=x->>'type');
  for t in select b from fabrik_private.broader_terms(x->>'name') b loop
   continue when seen ? file_search.graph_key(t);
   ents:=ents||jsonb_build_array(jsonb_build_object('name',t,'type',x->>'type','description',format('The part is about %s, which comes under %s.',x->>'name',t)));
   seen:=seen||jsonb_build_object(file_search.graph_key(t),true);
  end loop;
 end loop;
 return ents;
end $$;

-- A read's entities and relations fitted to the glossary, as fabrik_save_extraction holds a person's: each entity's type
-- is a class, written as the glossary writes it, and each relation names a relationship from an entity of its from
-- class to one of its to class, with the relationship's name among its keywords. An entity of a class that has terms
-- naming one thing of it is one of them, saved as the glossary writes it, with the terms it comes under. A finding that
-- fits none is dropped, with its reason, in place of refusing the part. Lists that are not lists are given back as they came.
create or replace function fabrik_private.fit_glossary(p_entities jsonb, p_relations jsonb) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare x jsonb; cls text; rel fabrik.glossary_term; types jsonb:='{}'::jsonb; src text; tgt text; term text;
 ents jsonb:='[]'::jsonb; rels jsonb:='[]'::jsonb; dropped jsonb:='[]'::jsonb;
begin
 if jsonb_typeof(coalesce(p_entities,'null'))<>'array' or jsonb_typeof(coalesce(p_relations,'null'))<>'array' then
  return jsonb_build_object('entities',p_entities,'relations',p_relations,'dropped','[]'::jsonb);
 end if;
 for x in select value from jsonb_array_elements(p_entities) loop
  cls:=(select g.term from fabrik.glossary_term g where g.kind='class' and lower(g.term)=lower(btrim(coalesce(x->>'type',''))));
  if cls is null then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason','An entity''s type is not a class in the glossary','item',x));
   continue;
  end if;
  if exists(select 1 from fabrik.glossary_term g where g.instance_of=cls) then
   term:=fabrik_private.instance_named(cls,x->>'name');
   if term is null then
    dropped:=dropped||jsonb_build_array(jsonb_build_object('reason','An entity is not one of its class''s terms in the glossary','item',x));
    continue;
   end if;
   x:=x||jsonb_build_object('name',term);
  end if;
  ents:=ents||jsonb_build_array(x||jsonb_build_object('type',cls));
 end loop;
 ents:=fabrik_private.with_broader(ents);
 -- A name given twice keeps its first class, as file search's trim keeps its first entity.
 for x in select value from jsonb_array_elements(ents) loop
  if not types ? file_search.graph_key(x->>'name') then types:=types||jsonb_build_object(file_search.graph_key(x->>'name'),x->>'type'); end if;
 end loop;
 for x in select value from jsonb_array_elements(p_relations) loop
  select g.* into rel from fabrik.glossary_term g where g.kind='relationship' and lower(g.term)=lower(btrim(coalesce(x->>'relationship','')));
  if rel.term is null then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason','A relation names no relationship in the glossary','item',x));
   continue;
  end if;
  src:=types->>file_search.graph_key(x->>'source'); tgt:=types->>file_search.graph_key(x->>'target');
  if src is not null and tgt is not null and (src<>rel.from_class or tgt<>rel.to_class) then
   dropped:=dropped||jsonb_build_array(jsonb_build_object('reason','A relation''s ends are not the classes its relationship joins','item',x));
   continue;
  end if;
  rels:=rels||jsonb_build_array(x||jsonb_build_object('keywords',jsonb_build_array(rel.term)||case jsonb_typeof(x->'keywords') when 'array' then x->'keywords' else '[]'::jsonb end));
 end loop;
 return jsonb_build_object('entities',ents,'relations',rels,'dropped',dropped);
end $$;

-- A person's entities and relations held to the glossary, for fabrik_save_extraction and fabrik_add_extraction, and
-- refused at the first that does not fit: each entity's type is a glossary class, named in any case, and is saved as
-- the glossary names it; an entity of a class that has terms naming one thing of it is one of them, saved as the
-- glossary writes it, with the terms it comes under; each relation names a glossary relationship, as relationship,
-- from an entity of its from class to one of its to class, and keeps the relationship's name among its keywords.
-- p_known gives the class of each entity the chunk already holds, by its graph key, for a relation to name.
create or replace function fabrik_private.fit_extraction(p_entities jsonb, p_relations jsonb, p_known jsonb default '{}') returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare x jsonb; cls text; rel fabrik.glossary_term; types jsonb:=coalesce(p_known,'{}'::jsonb); src text; tgt text; term text;
 ents jsonb:='[]'::jsonb; rels jsonb:='[]'::jsonb;
begin
 if jsonb_typeof(coalesce(p_entities,'[]'::jsonb))<>'array' or jsonb_typeof(coalesce(p_relations,'[]'::jsonb))<>'array' then
  raise exception 'Entities and relations are each a list' using errcode='22023';
 end if;
 for x in select value from jsonb_array_elements(coalesce(p_entities,'[]'::jsonb)) loop
  cls:=(select g.term from fabrik.glossary_term g where g.kind='class' and lower(g.term)=lower(btrim(coalesce(x->>'type',''))));
  if cls is null then
   raise exception 'The entity "%" has the type "%", which is not a class in the glossary. An entity''s type is one of the classes fabrik_get_unextracted lists',
    x->>'name',coalesce(x->>'type','') using errcode='23514';
  end if;
  if exists(select 1 from fabrik.glossary_term g where g.instance_of=cls) then
   term:=fabrik_private.instance_named(cls,x->>'name');
   if term is null then
    raise exception 'The % "%" is not one of the glossary''s terms of that class. An entity of the class is one of the terms fabrik_get_unextracted lists as instances',
     cls,x->>'name' using errcode='23514';
   end if;
   x:=x||jsonb_build_object('name',term);
  end if;
  ents:=ents||jsonb_build_array(x||jsonb_build_object('type',cls));
 end loop;
 ents:=fabrik_private.with_broader(ents);
 for x in select value from jsonb_array_elements(ents) loop
  types:=types||jsonb_build_object(file_search.graph_key(x->>'name'),x->>'type');
 end loop;
 for x in select value from jsonb_array_elements(coalesce(p_relations,'[]'::jsonb)) loop
  select g.* into rel from fabrik.glossary_term g where g.kind='relationship' and lower(g.term)=lower(btrim(coalesce(x->>'relationship','')));
  if rel.term is null then
   raise exception 'The relation from "%" to "%" names "%", which is not a relationship in the glossary. A relation names one of the relationships fabrik_get_unextracted lists',
    x->>'source',x->>'target',coalesce(x->>'relationship','') using errcode='23514';
  end if;
  src:=types->>file_search.graph_key(x->>'source'); tgt:=types->>file_search.graph_key(x->>'target');
  if src is not null and tgt is not null and (src<>rel.from_class or tgt<>rel.to_class) then
   raise exception 'The relationship "%" goes from a % to a %, and "%" is a % and "%" a %',rel.term,rel.from_class,rel.to_class,
    x->>'source',src,x->>'target',tgt using errcode='23514';
  end if;
  rels:=rels||jsonb_build_array(x||jsonb_build_object('keywords',jsonb_build_array(rel.term)||case jsonb_typeof(x->'keywords') when 'array' then x->'keywords'
   when 'string' then to_jsonb(string_to_array(x->>'keywords',',')) else '[]'::jsonb end));
 end loop;
 return jsonb_build_object('entities',ents,'relations',rels);
end $$;

revoke all on function fabrik_private.glossary_instances(), fabrik_private.instance_named(text,text), fabrik_private.broader_terms(text),
 fabrik_private.narrower_terms(text), fabrik_private.with_broader(jsonb), fabrik_private.fit_extraction(jsonb,jsonb,jsonb) from public, anon, authenticated;

-- The chunks of a scope's files whose graph no agent has saved yet, for the caller's agent to read and extract, with
-- the glossary's classes and relationships to extract them with, and its terms that name one thing of a class as
-- instances, each with its class and the term it comes under as broader. A definition needs read in the reference
-- scope, through get_reference, so none is given here. Needs read in the scope.
-- Owned by postgres, which owns file search: the scope's bucket is checked here with fabrik's storage rules, and file
-- search lists its chunks.
create or replace function fabrik.fabrik_get_unextracted(p_scope text, p_limit integer default 20) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare sc fabrik.scope;
begin
 perform fabrik_private.read_actor();
 begin
  sc:=fabrik_private.named_scope(p_scope);
 exception when insufficient_privilege then sc:=null;
 end;
 if sc.code is null or sc.code not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Scope unavailable: no scope has the id, code or name "%"',p_scope using errcode='42501';
 end if;
 if to_regprocedure('file_search.unextracted(text,integer)') is null then
  raise exception 'File search''s graph is not set up yet: ask the administrator to run file-search.sql' using errcode='55000';
 end if;
 return jsonb_build_object('scope',sc.display_name,'code',sc.code,
  'classes',(select coalesce(jsonb_agg(term order by lower(term)),'[]'::jsonb) from fabrik.glossary_term where kind='class'),
  'relationships',(select coalesce(jsonb_agg(jsonb_build_object('relationship',term,'from_class',from_class,'to_class',to_class) order by lower(term)),'[]'::jsonb)
   from fabrik.glossary_term where kind='relationship'),
  'instances',(select coalesce(jsonb_agg(jsonb_build_object('term',i.term,'class',i.class,'broader',i.broader)
    order by lower(i.class), lower(i.term)),'[]'::jsonb) from fabrik_private.glossary_instances() i))||file_search.unextracted(sc.code,p_limit);
end $$;

-- fabrik_save_extraction, as section 8y holds it, with the glossary's terms of a class held by fit_extraction.
-- Saves the entities and relations the caller's agent read in one chunk, once. Needs read and create in the chunk's
-- scope. The entities and relations are held to the glossary by fit_extraction. Each entity merges by its normalised
-- name and type, and the save names the caller as the actor who saved it. With p_replace, the actor who saved the
-- chunk's extraction, or an administrator, replaces it, and a person with read and create in the scope replaces Graph
-- reader's.
create or replace function fabrik.fabrik_save_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb default '[]', p_replace boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text; saver uuid; fitted jsonb;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.save_extraction(uuid,jsonb,jsonb,uuid,text,boolean)') is null then
  raise exception 'File search''s graph is not set up yet: ask the administrator to run file-search.sql' using errcode='55000';
 end if;
 select v.bucket_id into b from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id where c.chunk_id=p_chunk;
 if b is null or not exists(select 1 from fabrik.scope where code=b) or b not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Chunk unavailable: no chunk with the id "%" in a scope you may read',p_chunk using errcode='42501';
 end if;
 if b not in (select fabrik_storage.usable_buckets('create')) then
  raise exception 'Saving a chunk''s entities and relations needs create permission in its scope' using errcode='42501';
 end if;
 if coalesce(p_replace,false) then
  select x.saved_by into saver from file_search.chunk_extraction x where x.chunk_id=p_chunk;
  if saver is not null and saver<>a.actor_id and a.authority_class<>'administrator' and saver is distinct from fabrik_private.graph_reader_id() then
   raise exception 'Only the actor who saved this chunk''s entities and relations, or an administrator, may replace them: %',fabrik_private.actor_name(saver) using errcode='42501';
  end if;
 end if;
 fitted:=fabrik_private.fit_extraction(p_entities,p_relations);
 return file_search.save_extraction(p_chunk,fitted->'entities',fitted->'relations',a.actor_id,a.display_name,coalesce(p_replace,false));
end $$;

-- Adds entities and relations to a chunk whose entities and relations were saved before, and keeps what is there, as
-- a tag is added to a part already read. Needs read and create in the chunk's scope. The entities and relations are
-- held to the glossary by fit_extraction, and a relation may name an entity the chunk already holds. The entities the
-- chunk holds already are kept as they are. The additions are saved under the caller.
create or replace function fabrik.fabrik_add_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb default '[]') returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text; known jsonb; fitted jsonb;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.add_extraction(uuid,jsonb,jsonb,uuid,text)') is null then
  raise exception 'File search cannot add to a part yet: apply file search''s upgrade 0009-add-extraction' using errcode='55000';
 end if;
 select v.bucket_id into b from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id where c.chunk_id=p_chunk;
 if b is null or not exists(select 1 from fabrik.scope where code=b) or b not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Chunk unavailable: no chunk with the id "%" in a scope you may read',p_chunk using errcode='42501';
 end if;
 if b not in (select fabrik_storage.usable_buckets('create')) then
  raise exception 'Adding to a chunk''s entities and relations needs create permission in its scope' using errcode='42501';
 end if;
 if not exists(select 1 from file_search.chunk_extraction where chunk_id=p_chunk) then
  raise exception 'This part is not read for connections yet: save its entities and relations with fabrik_save_extraction first' using errcode='22023';
 end if;
 select coalesce(jsonb_object_agg(x.k,x.entity_type),'{}'::jsonb) into known from (
  select distinct on (file_search.graph_key(s.name)) file_search.graph_key(s.name) as k, s.entity_type
  from file_search.entity_source s where s.chunk_id=p_chunk order by file_search.graph_key(s.name), s.saved_at, s.entity_id) x;
 fitted:=fabrik_private.fit_extraction(p_entities,p_relations,known);
 return file_search.add_extraction(p_chunk,fitted->'entities',fitted->'relations',a.actor_id,a.display_name);
end $$;

-- Tags a file with glossary terms that each name one thing of a class, such as its topics, and keeps what its parts
-- hold. Each term, named by its term or one of its other names, is added to the file's first part as an entity of its
-- class, with each term it comes under. A tag the file has already is kept as it is. Needs read and create in the
-- scope, and the file's first part read for connections.
create or replace function fabrik.fabrik_tag_file(p_scope text, p_file text, p_terms text[]) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare sc fabrik.scope; given text; i record; tags text[]:='{}'; ents jsonb:='[]'::jsonb; f record; chunk uuid; t text;
begin
 perform fabrik_private.current_actor();
 begin
  sc:=fabrik_private.named_scope(p_scope);
 exception when insufficient_privilege then sc:=null;
 end;
 if sc.code is null or sc.code not in (select fabrik_storage.usable_buckets('read')) then
  raise exception 'Scope unavailable: no scope has the id, code or name "%"',p_scope using errcode='42501';
 end if;
 if sc.code not in (select fabrik_storage.usable_buckets('create')) then
  raise exception 'Tagging a file needs create permission in its scope' using errcode='42501';
 end if;
 if p_terms is null or cardinality(p_terms) not between 1 and 20 then
  raise exception 'Give 1 to 20 terms' using errcode='22023';
 end if;
 foreach given in array p_terms loop
  select g.term, g.instance_of into i from fabrik.glossary_term g
  where g.instance_of is not null and (lower(g.term)=lower(btrim(given)) or lower(btrim(given)) in (select lower(o) from unnest(g.other_names) o))
  order by lower(g.term)=lower(btrim(given)) desc, g.term limit 1;
  if i.term is null then
   raise exception 'No glossary term that names one thing of a class is called "%". get_reference''s glossary gives each term''s instance_of',given using errcode='22023';
  end if;
  if not i.term=any(tags) then
   tags:=tags||i.term;
   ents:=ents||jsonb_build_array(jsonb_build_object('name',i.term,'type',i.instance_of,'description',format('The file %s is about %s.',p_file,i.term)));
  end if;
 end loop;
 select v.version_id, v.state into f from storage.objects o join file_search.file_version v on v.object_id=o.id
 where o.bucket_id=sc.code and o.name=p_file and v.state not in ('retired','purged') order by v.queued_at desc limit 1;
 if f.version_id is null then
  raise exception 'No file "%" in the scope %',p_file,sc.display_name using errcode='22023';
 end if;
 if f.state<>'extracted' then
  raise exception 'fabrik is still preparing the file "%", or cannot read it (%): tag it once read_file gives its parts',p_file,f.state using errcode='22023';
 end if;
 select c.chunk_id into chunk from file_search.chunk c where c.version_id=f.version_id order by c.ordinal limit 1;
 if chunk is null or not exists(select 1 from file_search.chunk_extraction where chunk_id=chunk) then
  raise exception 'The first part of "%" is not read for connections yet: tag the file once it is',p_file using errcode='22023';
 end if;
 foreach t in array tags loop
  tags:=tags||array(select b from fabrik_private.broader_terms(t) b where not b=any(tags));
 end loop;
 return jsonb_build_object('scope',sc.display_name,'code',sc.code,'file',p_file,'tags',to_jsonb(tags))
  ||fabrik.fabrik_add_extraction(chunk,ents,'[]'::jsonb);
end $$;

-- With p_term, the files tagged with that term, or with a term that comes under it, in the scopes the caller may read,
-- or in p_scope alone: each with its scope and the terms of that class it is tagged with, by path, p_limit from p_from
-- on, with how many there are. Without p_term, each glossary term that names one thing of a class, with its class, the
-- term it comes under and how many of those files it tags.
create or replace function fabrik.fabrik_get_tagged_files(p_term text default null, p_scope text default null, p_from integer default 0, p_limit integer default 200) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare sc fabrik.scope; buckets text[]; i record; names text[]; result jsonb;
begin
 perform fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 1000 or p_from is null or p_from<0 then
  raise exception 'Limit must be 1 through 1000, and from 0 or more' using errcode='22023';
 end if;
 if p_scope is not null then
  begin
   sc:=fabrik_private.named_scope(p_scope);
  exception when insufficient_privilege then sc:=null;
  end;
  if sc.code is null or sc.code not in (select fabrik_storage.usable_buckets('read')) then
   raise exception 'Scope unavailable: no scope has the id, code or name "%"',p_scope using errcode='42501';
  end if;
  buckets:=array[sc.code];
 else
  buckets:=array(select fabrik_storage.usable_buckets('read'));
 end if;
 if to_regclass('file_search.entity_source') is null then
  raise exception 'File search''s graph is not set up yet: ask the administrator to run file-search.sql' using errcode='55000';
 end if;
 if p_term is null then
  select jsonb_build_object('terms',coalesce(jsonb_agg(jsonb_build_object('term',g.term,'class',g.class,'broader',g.broader,'files',
    (select count(distinct s.object_id) from file_search.entity e join file_search.entity_source s on s.entity_id=e.entity_id
      join file_search.chunk c on c.chunk_id=s.chunk_id join file_search.file_version v on v.version_id=c.version_id and v.state not in ('retired','purged')
      join storage.objects o on o.id=s.object_id
     where e.type_key=file_search.graph_key(g.class) and e.name_key=file_search.graph_key(g.term) and o.bucket_id=any(buckets)))
    order by lower(g.class), lower(coalesce(g.broader,g.term)), g.broader is not null, lower(g.term)),'[]'::jsonb))
  into result from fabrik_private.glossary_instances() g;
  return result;
 end if;
 select g.term, g.instance_of into i from fabrik.glossary_term g
 where g.instance_of is not null and (lower(g.term)=lower(btrim(p_term)) or lower(btrim(p_term)) in (select lower(o) from unnest(g.other_names) o))
 order by lower(g.term)=lower(btrim(p_term)) desc, g.term limit 1;
 if i.term is null then
  raise exception 'No glossary term that names one thing of a class is called "%". fabrik_get_tagged_files with no term lists them',p_term using errcode='22023';
 end if;
 names:=array(select file_search.graph_key(n) from fabrik_private.narrower_terms(i.term) n);
 with tagged as (
  select o.bucket_id, o.name, array_agg(distinct s.name order by s.name) as terms
  from file_search.entity e join file_search.entity_source s on s.entity_id=e.entity_id
  join file_search.chunk c on c.chunk_id=s.chunk_id join file_search.file_version v on v.version_id=c.version_id and v.state not in ('retired','purged')
  join storage.objects o on o.id=s.object_id
  where e.type_key=file_search.graph_key(i.instance_of) and e.name_key=any(names) and o.bucket_id=any(buckets)
  group by o.bucket_id, o.name)
 select jsonb_build_object('term',i.term,'class',i.instance_of,
  'narrower',(select coalesce(jsonb_agg(n order by lower(n)),'[]'::jsonb) from fabrik_private.narrower_terms(i.term) n where n<>i.term),
  'total',(select count(*) from tagged),
  'files',coalesce((select jsonb_agg(jsonb_build_object('scope',x.display_name,'code',x.bucket_id,'file',x.name,'terms',to_jsonb(x.terms)) order by x.bucket_id, x.name)
   from (select g.*, s.display_name from tagged g join fabrik.scope s on s.code=g.bucket_id order by g.bucket_id, g.name offset p_from limit p_limit) x),'[]'::jsonb))
 into result;
 return result;
end $$;

revoke all on function fabrik.fabrik_add_extraction(uuid,jsonb,jsonb), fabrik.fabrik_tag_file(text,text,text[]),
 fabrik.fabrik_get_tagged_files(text,text,integer,integer) from public, anon;
grant execute on function fabrik.fabrik_add_extraction(uuid,jsonb,jsonb), fabrik.fabrik_tag_file(text,text,text[]),
 fabrik.fabrik_get_tagged_files(text,text,integer,integer) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8z. Shared logins, from fabrik's upgrade 0019-shared-logins.
-- ===================================================================
-- fabrik keeps the logins a business's staff share for outside portals: each one's scope, service, web address,
-- username and notes in fabrik_private.shared_login, and its password and previous password in Vault alone. A person
-- who is an administrator adds, changes and removes a login, and a person whose grant in the login's scope holds read,
-- unlimited, opens it on the Login card. An agent or an application opens none. The Data API refuses the functions
-- that save and open a password to every token, and the fabrik-apps function calls them for the Login card alone.

-- Each shared login. The password is the Vault secret secret_id, and the password before the last change
-- previous_secret_id. A service and username are one login, in any case.
set role fabrik_owner;
create table if not exists fabrik_private.shared_login (
 login_id uuid primary key default gen_random_uuid(),
 scope_id uuid not null references fabrik.scope(scope_id),
 service text not null check (btrim(service)<>'' and length(service)<=200),
 web_address text check (web_address ~ '^https?://[^[:space:]]+$' and length(web_address)<=2000),
 username text not null check (btrim(username)<>'' and length(username)<=320),
 notes text check (length(notes)<=2000),
 secret_id uuid not null unique,
 previous_secret_id uuid unique,
 password_changed_at timestamptz not null default clock_timestamp(),
 previous_changed_at timestamptz,
 added_at timestamptz not null default clock_timestamp(),
 added_by uuid not null references fabrik.actor(actor_id),
 changed_at timestamptz not null default clock_timestamp(),
 changed_by uuid not null references fabrik.actor(actor_id)
);
create unique index if not exists shared_login_service_username on fabrik_private.shared_login(lower(btrim(service)),lower(btrim(username)));
create index if not exists shared_login_scope_idx on fabrik_private.shared_login(scope_id);
create index if not exists shared_login_added_by_idx on fabrik_private.shared_login(added_by);
create index if not exists shared_login_changed_by_idx on fabrik_private.shared_login(changed_by);
alter table fabrik_private.shared_login enable row level security;
revoke all on fabrik_private.shared_login from public, anon, authenticated;

-- Each add, change, removal and opening of a shared login, for the audit log. It holds no password: fields names each
-- field a change made, password among them.
create table if not exists fabrik_private.shared_login_event (
 event_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 actor_id uuid not null references fabrik.actor(actor_id),
 login_id uuid not null,
 scope_id uuid not null,
 event text not null check (event in ('login_added','login_changed','login_removed','login_opened')),
 service text not null,
 username text not null,
 fields text[] not null default '{}'
);
create index if not exists shared_login_event_at_idx on fabrik_private.shared_login_event(at);
create index if not exists shared_login_event_actor_idx on fabrik_private.shared_login_event(actor_id);
alter table fabrik_private.shared_login_event enable row level security;
revoke all on fabrik_private.shared_login_event from public, anon, authenticated;
grant select, insert, update, delete on fabrik_private.shared_login to fabrik_writer;
grant select on fabrik_private.shared_login to fabrik_reader;
grant select, insert on fabrik_private.shared_login_event to fabrik_writer;
grant select on fabrik_private.shared_login_event to fabrik_reader;
reset role;

-- Vault, as the postgres login, which alone of fabrik's logins reaches it. Each function takes only a shared login's
-- secret: a new one, one a login holds, or one no login holds any longer. fabrik_writer alone runs them.
create or replace function fabrik_private.login_secret_new(p_password text) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
begin
 return vault.create_secret(p_password, null, 'A shared login''s password in fabrik');
end $$;

create or replace function fabrik_private.login_secret_read(p_secret_id uuid) returns text
language sql stable security definer set search_path=pg_catalog as $$
 select s.decrypted_secret from vault.decrypted_secrets s
 where s.id=p_secret_id and exists(select 1 from fabrik_private.shared_login l where l.secret_id=p_secret_id or l.previous_secret_id=p_secret_id)
$$;

create or replace function fabrik_private.login_secret_drop(p_secret_id uuid) returns void
language sql volatile security definer set search_path=pg_catalog as $$
 delete from vault.secrets s where s.id=p_secret_id and s.description='A shared login''s password in fabrik'
  and not exists(select 1 from fabrik_private.shared_login l where l.secret_id=p_secret_id or l.previous_secret_id=p_secret_id)
$$;
revoke all on function fabrik_private.login_secret_new(text), fabrik_private.login_secret_read(uuid), fabrik_private.login_secret_drop(uuid)
 from public, anon, authenticated, service_role;
grant execute on function fabrik_private.login_secret_new(text), fabrik_private.login_secret_read(uuid), fabrik_private.login_secret_drop(uuid)
 to fabrik_writer;

-- A shared login as fabrik gives it, without its password.
grant create on schema fabrik_private to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik_private.login_json(l fabrik_private.shared_login) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('login_id',l.login_id,'scope_id',l.scope_id,'scope_name',fabrik_private.scope_name(l.scope_id),
  'service',l.service,'web_address',l.web_address,'username',l.username,'notes',l.notes,
  'password_changed_at',l.password_changed_at,'has_previous',l.previous_secret_id is not null,
  'changed_at',l.changed_at,'changed_by_name',fabrik_private.actor_name(l.changed_by))
$$;

-- Whether the actor opens the logins of a scope: a person, not an agent or an application, whose grant there holds
-- read, for every record of its kinds, not one record or the holder's own.
create or replace function fabrik_private.opens_logins(p_scope uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select (fabrik_private.current_actor()).actor_kind='human' and exists(select 1 from fabrik_private.read_grants() g
  where g.scope_id=p_scope and not g.own_records and g.record_id is null)
$$;

-- The login named by its id, or by its service where one login the actor opens has it.
create or replace function fabrik_private.login_named(p_login text) returns fabrik_private.shared_login
language plpgsql stable security definer set search_path=pg_catalog as $$
declare l fabrik_private.shared_login; n int;
begin
 if btrim(coalesce(p_login,'')) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
  select * into l from fabrik_private.shared_login x where x.login_id=btrim(p_login)::uuid and fabrik_private.opens_logins(x.scope_id);
  return l;
 end if;
 select count(*) into n from fabrik_private.shared_login x where lower(btrim(x.service))=lower(btrim(p_login)) and fabrik_private.opens_logins(x.scope_id);
 if n>1 then raise exception 'More than one shared login has that service. Name it by its login_id, from fabrik_find_logins' using errcode='22023'; end if;
 select * into l from fabrik_private.shared_login x where lower(btrim(x.service))=lower(btrim(p_login)) and fabrik_private.opens_logins(x.scope_id);
 return l;
end $$;
reset role;
revoke all on function fabrik_private.login_json(fabrik_private.shared_login), fabrik_private.opens_logins(uuid),
 fabrik_private.login_named(text) from public, anon, authenticated;
grant execute on function fabrik_private.login_json(fabrik_private.shared_login), fabrik_private.opens_logins(uuid),
 fabrik_private.login_named(text) to fabrik_owner, fabrik_writer, fabrik_reader;

-- Who reads which shared logins and their events: the functions that change them, each one, and a reader the logins of
-- the scopes whose logins the actor opens.
drop policy if exists shared_login_writer_all on fabrik_private.shared_login;
create policy shared_login_writer_all on fabrik_private.shared_login for all to fabrik_writer using (true) with check (true);
drop policy if exists shared_login_reader_read on fabrik_private.shared_login;
create policy shared_login_reader_read on fabrik_private.shared_login for select to fabrik_reader using (fabrik_private.opens_logins(scope_id));
drop policy if exists shared_login_event_writer_all on fabrik_private.shared_login_event;
create policy shared_login_event_writer_all on fabrik_private.shared_login_event for all to fabrik_writer using (true) with check (true);
drop policy if exists shared_login_event_reader_read on fabrik_private.shared_login_event;
create policy shared_login_event_reader_read on fabrik_private.shared_login_event for select to fabrik_reader
 using ((fabrik_private.current_actor()).authority_class='administrator' or fabrik_private.opens_logins(scope_id));

-- The logins the actor opens, without passwords, those whose service, username or web address holds p_search alone
-- when it is given.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_find_logins(p_search text default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 return jsonb_build_object('administrator',a.actor_kind='human' and a.authority_class='administrator','logins',coalesce((
  select jsonb_agg(fabrik_private.login_json(l) order by lower(l.service),lower(l.username))
  from fabrik_private.shared_login l
  where fabrik_private.opens_logins(l.scope_id)
   and (nullif(btrim(p_search),'') is null or strpos(lower(concat_ws(' ',l.service,l.username,l.web_address)),lower(btrim(p_search)))>0)),'[]'::jsonb));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke create on schema fabrik_private from fabrik_reader;
revoke all on function fabrik.fabrik_find_logins(text) from public, anon;
grant execute on function fabrik.fabrik_find_logins(text) to authenticated;

-- The bodies of the functions that change shared logins. A refusal names no value given, so no password reaches the
-- refusal log.
grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.save_login(p_login uuid, p_scope text, p_service text, p_web_address text,
 p_username text, p_notes text, p_password text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; l fabrik_private.shared_login; was fabrik_private.shared_login; sid uuid; s text:=lower(btrim(coalesce(p_scope,'')));
 fields text[]:='{}'; old_secret uuid;
begin
 a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator adds or changes a shared login' using errcode='42501'; end if;
 if p_password is not null and (p_password='' or length(p_password)>256) then
  raise exception 'A password holds 1 to 256 characters' using errcode='22023'; end if;
 if s<>'' then
  if s ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
   select scope_id into sid from fabrik.scope where scope_id=s::uuid and enabled and not is_private;
  else
   select min(scope_id::text)::uuid into sid from fabrik.scope where (code=s or lower(btrim(display_name))=s) and enabled and not is_private having count(*)=1;
  end if;
  if sid is null then raise exception 'That scope is not one an administrator keeps a shared login in. Name an enabled scope that is not private, by its id, code or name' using errcode='22023'; end if;
 end if;
 if p_login is null then
  -- A new login.
  if sid is null or btrim(coalesce(p_service,''))='' or btrim(coalesce(p_username,''))='' or p_password is null then
   raise exception 'A new shared login needs its scope, service, username and password' using errcode='22023'; end if;
  insert into fabrik_private.shared_login(scope_id,service,web_address,username,notes,secret_id,added_by,changed_by)
  values(sid,btrim(p_service),nullif(btrim(p_web_address),''),btrim(p_username),nullif(btrim(p_notes),''),
   fabrik_private.login_secret_new(p_password),a.actor_id,a.actor_id)
  returning * into l;
  insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username)
  values(a.actor_id,l.login_id,l.scope_id,'login_added',l.service,l.username);
  return jsonb_build_object('saved','added','login',fabrik_private.login_json(l));
 end if;
 -- A change: each field given replaces the one held, an empty web address or notes clears it, and a new password
 -- moves the one held to the previous password.
 select * into was from fabrik_private.shared_login where login_id=p_login for update;
 if not found then raise exception 'No shared login has that login_id' using errcode='22023'; end if;
 l:=was;
 if sid is not null then l.scope_id:=sid; end if;
 if p_service is not null then
  if btrim(p_service)='' then raise exception 'A shared login keeps a service' using errcode='22023'; end if;
  l.service:=btrim(p_service); end if;
 if p_username is not null then
  if btrim(p_username)='' then raise exception 'A shared login keeps a username' using errcode='22023'; end if;
  l.username:=btrim(p_username); end if;
 if p_web_address is not null then l.web_address:=nullif(btrim(p_web_address),''); end if;
 if p_notes is not null then l.notes:=nullif(btrim(p_notes),''); end if;
 fields:=array_remove(array[
  case when l.scope_id is distinct from was.scope_id then 'scope' end,
  case when l.service is distinct from was.service then 'service' end,
  case when l.web_address is distinct from was.web_address then 'web_address' end,
  case when l.username is distinct from was.username then 'username' end,
  case when l.notes is distinct from was.notes then 'notes' end,
  case when p_password is not null then 'password' end],null);
 if cardinality(fields)=0 then return jsonb_build_object('saved','unchanged','login',fabrik_private.login_json(was)); end if;
 if p_password is not null then
  old_secret:=was.previous_secret_id;
  l.previous_secret_id:=was.secret_id; l.previous_changed_at:=was.password_changed_at;
  l.secret_id:=fabrik_private.login_secret_new(p_password); l.password_changed_at:=clock_timestamp();
 end if;
 l.changed_at:=clock_timestamp(); l.changed_by:=a.actor_id;
 update fabrik_private.shared_login x set scope_id=l.scope_id,service=l.service,web_address=l.web_address,username=l.username,notes=l.notes,
  secret_id=l.secret_id,previous_secret_id=l.previous_secret_id,password_changed_at=l.password_changed_at,previous_changed_at=l.previous_changed_at,
  changed_at=l.changed_at,changed_by=l.changed_by
 where x.login_id=l.login_id returning * into l;
 if old_secret is not null then perform fabrik_private.login_secret_drop(old_secret); end if;
 insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username,fields)
 values(a.actor_id,l.login_id,l.scope_id,'login_changed',l.service,l.username,fields);
 return jsonb_build_object('saved','changed','fields',to_jsonb(fields),'login',fabrik_private.login_json(l));
end $$;

create or replace function fabrik_private.remove_login(p_login uuid) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; l fabrik_private.shared_login;
begin
 a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator removes a shared login' using errcode='42501'; end if;
 delete from fabrik_private.shared_login where login_id=p_login returning * into l;
 if not found then raise exception 'No shared login has that login_id' using errcode='22023'; end if;
 perform fabrik_private.login_secret_drop(l.secret_id);
 if l.previous_secret_id is not null then perform fabrik_private.login_secret_drop(l.previous_secret_id); end if;
 insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username)
 values(a.actor_id,l.login_id,l.scope_id,'login_removed',l.service,l.username);
 return jsonb_build_object('removed',true,'login_id',l.login_id,'service',l.service,'username',l.username);
end $$;

create or replace function fabrik_private.open_login(p_login text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; l fabrik_private.shared_login;
begin
 a:=fabrik_private.current_actor();
 l:=fabrik_private.login_named(p_login);
 if l.login_id is null then raise exception 'No shared login by that name or id is one you may open' using errcode='42501'; end if;
 insert into fabrik_private.shared_login_event(actor_id,login_id,scope_id,event,service,username)
 values(a.actor_id,l.login_id,l.scope_id,'login_opened',l.service,l.username);
 return fabrik_private.login_json(l)||jsonb_build_object('password',fabrik_private.login_secret_read(l.secret_id),
  'previous_password',case when l.previous_secret_id is not null then fabrik_private.login_secret_read(l.previous_secret_id) end,
  'previous_changed_at',l.previous_changed_at);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.save_login(uuid,text,text,text,text,text,text), fabrik_private.remove_login(uuid),
 fabrik_private.open_login(text) from public, anon, authenticated;

-- The functions a person calls. A permission refusal is logged, and given as {"refused": true, "problem": ...}.
grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_save_login(p_login uuid default null, p_scope text default null, p_service text default null,
 p_web_address text default null, p_username text default null, p_notes text default null, p_password text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_private.save_login(p_login,p_scope,p_service,p_web_address,p_username,p_notes,p_password);
exception
 when insufficient_privilege then
  get stacked diagnostics m=message_text, c=pg_exception_context;
  if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
  return fabrik_private.log_refusal('fabrik_save_login',m,null,null,null);
 when unique_violation then
  raise exception 'A shared login already has that service and username' using errcode='23505';
 when check_violation then
  raise exception 'A shared login''s service holds up to 200 characters, its username up to 320, its notes up to 2,000, and its web address starts http:// or https://' using errcode='23514';
end $$;

create or replace function fabrik.fabrik_remove_login(p_login uuid) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_private.remove_login(p_login);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_remove_login',m,null,null,null);
end $$;

create or replace function fabrik.fabrik_open_login(p_login text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare m text; c text;
begin
 return fabrik_private.open_login(p_login);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_open_login',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
-- A password goes in or out only through the fabrik-apps function's own database connection, the postgres login,
-- which calls fabrik_save_login and fabrik_open_login as the person once the Login card's pass holds. The Data API
-- refuses both to every token, the person's own included, so an agent holding the person's sign-in opens and saves none.
revoke all on function fabrik.fabrik_save_login(uuid,text,text,text,text,text,text), fabrik.fabrik_remove_login(uuid), fabrik.fabrik_open_login(text) from public, anon, authenticated;
grant execute on function fabrik.fabrik_save_login(uuid,text,text,text,text,text,text), fabrik.fabrik_open_login(text) to postgres;
grant execute on function fabrik.fabrik_remove_login(uuid) to authenticated;

set role fabrik_owner;
-- Deletes an empty scope, its grants and its bucket, and logs it. fabrik_delete_scope calls it after
-- every check except the scope's emptiness, which it checks here under the scope's lock. A scope that
-- holds a shared login is not empty, and the refusal names each login.
create or replace function fabrik_private.delete_scope(p_scope uuid, p_executor uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s fabrik.scope; n bigint; k bigint; g jsonb; logins text;
begin
 select * into s from fabrik.scope where scope_id=p_scope for update;
 select count(*), count(*) filter (where deleted_at is not null) into n, k from fabrik.record where scope_id=p_scope;
 if n>0 then
  raise exception 'The scope % holds % records, % of them deleted; a scope is deleted only when it holds none',s.display_name,n,k using errcode='23503';
 end if;
 select string_agg(l.service||' ('||l.username||')',', ' order by lower(l.service),lower(l.username)) into logins
  from fabrik_private.shared_login l where l.scope_id=p_scope;
 if logins is not null then
  raise exception 'The scope % holds the shared logins %; an administrator removes them on the Login card before the scope is deleted',s.display_name,logins using errcode='23503';
 end if;
 select coalesce(jsonb_agg(jsonb_build_object('authorisation_id',z.authorisation_id,'mode',z.mode,
   'executor',fabrik_private.actor_name(z.executor_actor_id),'accountable_human',fabrik_private.actor_name(z.accountable_human_id),
   'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds,'issued_at',z.issued_at,'revoked_at',z.revoked_at) order by z.issued_at,z.authorisation_id),'[]'::jsonb)
  into g from fabrik.authorisation z where z.scope_id=p_scope;
 perform set_config('fabrik.deleting_scope',p_scope::text,true);
 insert into fabrik.scope_deletion(scope_id,code,display_name,description,grants_removed,deleted_by_actor_id,reason,is_private)
 values (s.scope_id,s.code,s.display_name,s.description,g,p_executor,p_reason,s.is_private);
 delete from fabrik.authorisation where scope_id=p_scope;
 perform fabrik_storage.delete_scope_bucket(s.code);
 delete from fabrik.scope where scope_id=p_scope;
 perform set_config('fabrik.deleting_scope','',true);
 return jsonb_build_object('scope_id',s.scope_id,'code',s.code,'name',s.display_name,'description',s.description,
  'grants_removed',jsonb_array_length(g),'deleted_at',clock_timestamp(),
  'deleted_by',fabrik_private.actor_name(p_executor),'reason',p_reason);
end $$;
reset role;

-- The audit log gives each add, change, removal and opening of a shared login, to an administrator and to each person
-- who opens the login's scope's logins.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- What happened from p_from until p_to, newest first, as far as the caller may read. Each item
-- names its time, event, scope, actor and subject, with the ids that lead to the full entry. A
-- private scope's handing on is scope_handed_on, and an administrator sees no description of a
-- deleted private scope, nor its grants, unless they deleted it. A refused change is change_refused,
-- for the refused actor, an administrator, and a private scope's owner, with the scope only for a
-- reader who can see it. A change to an access template is access_template_changed. A scope's making
-- is scope_created, with the reason it was added. A change of the second factor is second_factor_set,
-- for administrators. Each batch graph-reader sent and closed is graph_batch_sent and graph_batch_saved, for
-- administrators. Each add, change, removal and opening of a shared login is login_added, login_changed,
-- login_removed or login_opened, without the password, for an administrator and for each person who opens the logins
-- of its scope.
create or replace function fabrik.fabrik_get_audit(p_from timestamptz, p_to timestamptz, p_cursor text default null, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; c_at bigint; c_key text; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if p_from is null or p_to is null or p_from>=p_to then raise exception 'A period needs a start before its end' using errcode='22023'; end if;
 if p_cursor is not null then
  if p_cursor !~ '^[0-9]+/[a-z]:[0-9a-f-]+$' then raise exception 'Invalid audit cursor' using errcode='22023'; end if;
  c_at:=split_part(p_cursor,'/',1)::bigint; c_key:=split_part(p_cursor,'/',2);
 end if;
 with events as (
  select v.recorded_at at,'v:'||v.version_id::text k,'record_saved' event,r.scope_id,v.executor_actor_id actor_id,v.title subject,v.change_reason reason,
   jsonb_build_object('record_id',v.record_id,'kind',r.kind,'version_id',v.version_id,'version_number',v.version_number,
    'authorisation_id',v.authorisation_id,'accountable_human_id',v.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(v.accountable_human_id)) details
  from fabrik_private.audit_versions(p_from,p_to) v cross join lateral (select v.kind,v.scope_id) r
  union all
  select d.deleted_at,'d:'||d.deletion_id::text,'record_deleted',d.scope_id,d.executor_actor_id,d.kind,d.reason,
   jsonb_build_object('record_id',d.record_id,'kind',d.kind,'deletion_id',d.deletion_id,'authorisation_id',d.authorisation_id,
    'accountable_human_id',d.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(d.accountable_human_id),
    'approved_by_actor_id',z.issued_by_actor_id,'approved_by_name',fabrik_private.actor_name(z.issued_by_actor_id),'content_sha256',d.content_sha256)
  from fabrik.record_deletion d left join fabrik.authorisation z on z.authorisation_id=d.authorisation_id
  where d.deleted_at>=p_from and d.deleted_at<p_to
  union all
  select m.moved_at,'m:'||m.move_id::text,'record_moved',m.to_scope_id,m.executor_actor_id,
   coalesce(case when fabrik_private.can_read_record(m.record_id) then
    (select v.title from fabrik.record_version v where v.record_id=m.record_id order by v.change_no desc limit 1) end,m.kind),m.reason,
   jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id,'request_id',m.request_id,
    'from_scope_id',m.from_scope_id,'from_scope_name',fabrik_private.scope_name(m.from_scope_id),
    'to_scope_id',m.to_scope_id,'to_scope_name',fabrik_private.scope_name(m.to_scope_id))
   ||case when a.authority_class='administrator' then jsonb_build_object('losing_access',m.losing_access,'gaining_access',m.gaining_access) else '{}'::jsonb end
  from fabrik.record_move m where m.moved_at>=p_from and m.moved_at<p_to
  union all
  select c.at,'c:'||lpad(c.event_id::text,19,'0'),case c.field when 'owner_actor_id' then 'scope_handed_on'
    when 'is_private' then case when c.new_value='true' then 'sessions_made_private' else 'sessions_made_ordinary' end else 'scope_renamed' end,c.scope_id,c.changed_by_actor_id,
   case c.field when 'owner_actor_id' then fabrik_private.actor_name(c.new_value::uuid) when 'is_private' then fabrik_private.scope_name(c.scope_id) else c.new_value end,c.reason,
   jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value)
   ||case when c.field='owner_actor_id' then jsonb_build_object('old_owner_name',fabrik_private.actor_name(c.old_value::uuid),
    'new_owner_name',fabrik_private.actor_name(c.new_value::uuid)) else '{}'::jsonb end
  from fabrik.scope_change c where c.at>=p_from and c.at<p_to
  union all
  select s.created_at,'o:'||s.scope_id::text,'scope_created',s.scope_id,s.created_by,s.display_name,coalesce(s.created_reason,'Made at setup'),
   jsonb_build_object('code',s.code,'description',s.description,'is_private',s.is_private,'owner_name',fabrik_private.actor_name(s.owner_actor_id))
  from fabrik.scope s where s.created_at>=p_from and s.created_at<p_to
  union all
  select x.at,'x:'||lpad(x.event_id::text,19,'0'),'scope_deleted',null::uuid,x.deleted_by_actor_id,x.display_name,x.reason,
   jsonb_build_object('deleted_scope_id',x.scope_id,'code',x.code,'is_private',x.is_private,
    'description',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.description end,
    'grants_removed',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.grants_removed end)
  from fabrik.scope_deletion x where x.at>=p_from and x.at<p_to
  union all
  select z.issued_at,'g:'||z.authorisation_id::text,case when z.mode='explicit_approval' then 'approval_given' else 'grant_issued' end,z.scope_id,z.issued_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,
    'record_kinds',z.record_kinds,'record_id',z.record_id,'own_records',z.own_records,'expires_at',z.expires_at)
  from fabrik.authorisation z where z.issued_at>=p_from and z.issued_at<p_to
  union all
  select z.revoked_at,'r:'||z.authorisation_id::text,'grant_revoked',z.scope_id,z.revoked_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.revocation_reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds)
  from fabrik.authorisation z where z.revoked_at>=p_from and z.revoked_at<p_to
  union all
  select c.changed_at,'a:'||c.change_id::text,case when c.old_value is null then 'actor_created' else 'actor_changed' end,null::uuid,c.changed_by_actor_id,
   fabrik_private.actor_name(c.actor_id),null::text,
   jsonb_build_object('changed_actor_id',c.actor_id)||case when c.old_value is null then '{}'::jsonb
    else jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value) end
  from fabrik.actor_change c where c.changed_at>=p_from and c.changed_at<p_to and (c.old_value is not null or c.field='actor_id')
  union all
  select f.at,'f:'||lpad(f.event_id::text,19,'0'),'file_'||f.event,f.scope_id,f.actor_id,f.name,null::text,
   jsonb_build_object('object_id',f.object_id,'previous_name',f.previous_name,'attributed_by',f.attributed_by,'login',f.login)
  from fabrik.file_event f where f.at>=p_from and f.at<p_to
  union all
  select s.at,'s:'||lpad(s.event_id::text,19,'0'),s.event,null::uuid,s.actor_id,fabrik_private.actor_name(s.actor_id),null::text,
   jsonb_build_object('session_id',s.session_id,'auth_user_id',s.auth_user_id,'user_agent',s.user_agent,'ip',s.ip)
  from fabrik.sign_in_event s where s.at>=p_from and s.at<p_to
  union all
  select n.at,'n:'||lpad(n.event_id::text,19,'0'),'change_refused',
   case when a.authority_class='administrator' or fabrik_private.can_see_scope(n.scope_id) or fabrik_private.scope_owner(n.scope_id)=a.actor_id then n.scope_id end,
   n.actor_id,n.problem,null::text,
   jsonb_build_object('function',n.function_name,'kind',n.kind,'record_id',n.record_id,'problem',n.problem,'auth_user_id',n.auth_user_id)
  from fabrik.refusal_event n where n.at>=p_from and n.at<p_to
  union all
  select t.at,'t:'||lpad(t.event_id::text,19,'0'),'access_template_changed',null::uuid,t.changed_by_actor_id,t.code,t.reason,
   jsonb_build_object('code',t.code,'old_grants',t.old_value->'grants','new_grants',t.new_value->'grants',
    'old_description',t.old_value->>'description','new_description',t.new_value->>'description',
    'old_authority_class',t.old_value->>'authority_class','new_authority_class',t.new_value->>'authority_class')
  from fabrik.access_template_change t where t.at>=p_from and t.at<p_to
  union all
  select q2.at,'h:'||lpad(q2.event_id::text,19,'0'),'second_factor_set',null::uuid,q2.changed_by_actor_id,q2.new_value,q2.reason,
   jsonb_build_object('old_value',q2.old_value,'new_value',q2.new_value)
  from fabrik.sign_in_setting_change q2 where q2.at>=p_from and q2.at<p_to and a.authority_class='administrator'
  union all
  select g.at,g.k,g.event,null::uuid,g.actor_id,g.subject,null::text,g.details
  from fabrik_private.graph_batch_events(p_from,p_to) g where a.authority_class='administrator'
  union all
  select sl.at,'i:'||lpad(sl.event_id::text,19,'0'),sl.event,sl.scope_id,sl.actor_id,sl.service,null::text,
   jsonb_build_object('login_id',sl.login_id,'service',sl.service,'username',sl.username,'fields',to_jsonb(sl.fields))
  from fabrik_private.shared_login_event sl where sl.at>=p_from and sl.at<p_to
   and (a.authority_class='administrator' or fabrik_private.opens_logins(sl.scope_id))),
 keyed as (select e.*,(extract(epoch from e.at)*1000000)::bigint micros from events e),
 page as (select * from keyed where p_cursor is null or (micros,k)<(c_at,c_key) order by micros desc,k desc limit p_limit)
 select jsonb_build_object(
  'items',coalesce(jsonb_agg(jsonb_build_object('at',p.at,'event',p.event,'scope_id',p.scope_id,'scope_name',fabrik_private.scope_name(p.scope_id),
    'actor_id',p.actor_id,'actor_name',fabrik_private.actor_name(p.actor_id),'subject',p.subject,'reason',p.reason)||p.details order by p.micros desc,p.k desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(p.micros::text||'/'||p.k order by p.micros,p.k))[1] end) into result
 from page p;
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;

-- Adding a person, as upgrade 0024 does. An administrator adds another person to fabrik in one step, on the Add person
-- card: the fabrik-apps function makes their Supabase Auth user, then calls add_person over its own database connection.

-- Owned by the postgres login, which provision_actor and apply_access_template need, and which the fabrik-apps function
-- connects as. The administrator's actor id for the Auth user p_auth_user signed in at p_aal, or a refusal in their words.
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

-- Adds the person whose Auth user is p_auth_user, as the administrator person_adder finds for p_adder and p_aal. p_access
-- is restricted, for staff, or administrator. Staff get the grants of the access template p_template, when one is named;
-- an administrator gets none, since an administrator reads and changes every scope. An actor already made for the Auth
-- user is kept as it is, and only the template's missing grants are given.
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

-- 0025-vault-keys: a shared login's password is locked in the person's browser, on the Login card, before fabrik
-- keeps it. The text is upgrades/0025-vault-keys.sql's.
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
-- Upgrade 0037-new-key-needs-fields gives this text again, to projects that applied 0025 before it refused a new key
-- without locked fields.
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

-- 0026-vault-only: no new password goes into Vault, and the old open refuses a locked login. The text is
-- upgrades/0026-vault-only.sql's.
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

-- 0027-vault-restore-cancel: a person cancels their own restore request, and an actor no longer an administrator
-- loses their copy of the recovery key. The text is upgrades/0027-vault-restore-cancel.sql's.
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

-- 0028-vault-recovery-holders: fabrik counts the administrators who hold the recovery key, keeps an open task while one
-- holds it alone, and takes a new recovery key once none does. The text is upgrades/0028-vault-recovery-holders.sql's.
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

-- 0029-served-content: fabrik keeps the signed content bundle, the card pages and guides fabrik update sends, one row
-- for each bundle, read and written by the postgres login alone. The text is upgrades/0029-served-content.sql's.
set role fabrik_owner;
create table if not exists fabrik_private.served_content (
 serial int primary key check (serial > 0),
 body text not null,
 signature text not null,
 saved_at timestamptz not null default now()
);
reset role;
revoke all on fabrik_private.served_content from public, anon, authenticated, service_role;

-- ===================================================================
-- 8zb. File search's vectors, made on the person's own computer. Upgrade 0030-embed-on-the-device.
-- ===================================================================
-- The fabrik command makes file search's vectors on the computer of the person signed in, after the hosted worker has
-- taken a file's text: fabrik embed, and upload_file for the file it sends. The worker's embed job takes what has
-- waited an hour, such as a file saved from claude.ai or the phone, and every record's parts. File search's upgrade 0011-embed-on-the-device
-- holds what these call.
-- The scopes where the signed-in person may open files and add or change them, as fabrik's storage rules decide it: a
-- grant on the whole scope with read, and with create or edit; or every scope that is not private, for an
-- administrator. A vector changes what everyone's search finds, so reading a scope alone is not enough.
create or replace function fabrik_private.embedding_buckets() returns text[]
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(array_agg(distinct b order by b), '{}'::text[]) from fabrik_storage.usable_buckets('read') b
 where b in (select fabrik_storage.usable_buckets('create') union select fabrik_storage.usable_buckets('edit'))
$$;
revoke all on function fabrik_private.embedding_buckets() from public, anon, authenticated;

-- How many parts wait for their vector that the person's computer may make, claimed or not, as waiting. Also how many
-- more wait in the scopes they only read, as waiting_for_others: someone who may add or change files there makes
-- those. Each is counted on its own. With file search's upgrade 0021-claims-by-index each count stops at 10,000, so a
-- subtraction of two stopped counts would give 0. at_least is true when a count stopped. Upgrade
-- 0052-claim-counts-by-file.
create or replace function fabrik_private.embedding_waiting(p_buckets text[]) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare w jsonb:=file_search.waiting_for_device(p_buckets);
 r jsonb:=file_search.waiting_for_device(array(select x from fabrik_storage.usable_buckets('read') x
  where not x=any(coalesce(p_buckets, '{}'))));
begin
 return jsonb_build_object('waiting', w, 'waiting_for_others', jsonb_build_object(
   'chunks', (r->>'chunks')::bigint, 'sentences', (r->>'sentences')::bigint,
   'at_least', coalesce((r->>'at_least')::boolean, false)));
end $$;
revoke all on function fabrik_private.embedding_waiting(text[]) from public, anon, authenticated;

-- Claims up to p_limit parts waiting for their vector, 0 through 50, as {kind, id, body}, chunks before sentences, and
-- says how many still wait. p_file, a stored file's id, as upload_file gives it, claims only that file's parts, and
-- file then gives the state of its current content, such as waiting while the worker has not yet taken its text, or
-- null for a file the person may not open and change, or that file search does not index.
create or replace function fabrik.fabrik_claim_embedding(p_limit integer default 50, p_file uuid default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; claimed jsonb;
begin
 a:=fabrik_private.current_actor();
 if p_limit is null or p_limit not between 0 and 50 then raise exception 'p_limit is 0 through 50' using errcode='22023'; end if;
 if to_regprocedure('file_search.claim_for_device(uuid,text[],integer,uuid)') is null then
  raise exception 'This project''s file search makes its vectors in a hosted function alone: ask the administrator to apply file search''s upgrade 0011-embed-on-the-device' using errcode='55000';
 end if;
 b:=fabrik_private.embedding_buckets();
 select coalesce(jsonb_agg(jsonb_build_object('kind',c.kind,'id',c.id,'body',c.body)),'[]'::jsonb) into claimed
 from file_search.claim_for_device(a.actor_id,b,p_limit,p_file) c;
 return jsonb_build_object('claimed',claimed,'claim_minutes',10)||fabrik_private.embedding_waiting(b)
  ||case when p_file is null then '{}'::jsonb else jsonb_build_object('file',(select jsonb_build_object('state',v.state,'error',v.error)
   from file_search.file_version v where v.object_id=p_file and v.bucket_id=any(b) order by v.queued_at desc limit 1)) end;
end $$;

-- Keeps one claimed part's vector, 384 numbers as '[n,n,...]', or the reason it was not made, as p_error. p_kind is
-- chunk or sentence, as the claim gave it. Refused, and logged, for a part another person claimed, one whose claim is
-- over 10 minutes old, or one in a scope where the person may no longer open and change files. recorded is false for a
-- part that no longer waits, such as one whose file was replaced.
create or replace function fabrik.fabrik_record_embedding(p_kind text, p_id uuid, p_embedding text, p_error text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; m text; c text;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.record_for_device(uuid,text[],text,uuid,text,text)') is null then
  raise exception 'This project''s file search makes its vectors in a hosted function alone: ask the administrator to apply file search''s upgrade 0011-embed-on-the-device' using errcode='55000';
 end if;
 return jsonb_build_object('kind',p_kind,'id',p_id,
  'recorded',file_search.record_for_device(a.actor_id,fabrik_private.embedding_buckets(),p_kind,p_id,p_embedding,p_error));
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if c not like '%file_search.record_for_device%' then raise; end if;
 return fabrik_private.log_refusal('fabrik_record_embedding',m,
  (select v.bucket_id from file_search.file_version v where v.version_id=coalesce(
    (select k.version_id from file_search.chunk k where p_kind='chunk' and k.chunk_id=p_id),
    (select k.version_id from file_search.chunk_sentence s join file_search.chunk k on k.chunk_id=s.chunk_id where p_kind='sentence' and s.sentence_id=p_id))),
  null,null);
end $$;

-- How many parts wait for their vector, for fabrik embed and a search's answer to report.
create or replace function fabrik.fabrik_waiting_embedding() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 if to_regprocedure('file_search.waiting_for_device(text[])') is null then
  raise exception 'This project''s file search makes its vectors in a hosted function alone: ask the administrator to apply file search''s upgrade 0011-embed-on-the-device' using errcode='55000';
 end if;
 return fabrik_private.embedding_waiting(fabrik_private.embedding_buckets());
end $$;
revoke all on function fabrik.fabrik_claim_embedding(integer,uuid), fabrik.fabrik_record_embedding(text,uuid,text,text),
 fabrik.fabrik_waiting_embedding() from public, anon;
grant execute on function fabrik.fabrik_claim_embedding(integer,uuid), fabrik.fabrik_record_embedding(text,uuid,text,text),
 fabrik.fabrik_waiting_embedding() to authenticated;
notify pgrst, 'reload schema';

-- Keeps up to 50 claimed parts' vectors, each 384 numbers as '[n,n,...]', or the reasons they were not made, in one
-- call: p_rows is [{kind, id, embedding}] or [{kind, id, error}], kind chunk or sentence, as the claim gave them. Gives
-- each row's outcome: kept; failed, for a vector not of unit length, kept as the reason it was refused; passed over,
-- for a part that no longer waits; or refused, with its problem, for a part fabrik_record_embedding refuses: one
-- another person claimed, whose claim is over 10 minutes old, or in a scope where the person may no longer open and
-- change files. Each refused part is logged as a refusal, as fabrik_record_embedding logs one. Rows not as described
-- are refused whole. Upgrade 0055-record-embeddings.
create or replace function fabrik.fabrik_record_embeddings(p_rows jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; r record; out jsonb:='[]'::jsonb;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.record_batch_for_device(uuid,text[],jsonb)') is null then
  raise exception 'This project''s file search records each vector on its own: ask the administrator to apply file search''s upgrade 0025-writes-in-batches' using errcode='55000';
 end if;
 for r in select * from file_search.record_batch_for_device(a.actor_id, fabrik_private.embedding_buckets(), p_rows) loop
  if r.outcome='refused' then perform fabrik_private.log_refusal('fabrik_record_embeddings', r.problem, r.bucket, null, null); end if;
  out:=out||jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('kind', r.kind, 'id', r.id, 'outcome', r.outcome, 'problem', r.problem)));
 end loop;
 return jsonb_build_object('recorded', out);
exception when data_exception then
 -- A vector that fits the shape check but does not read, such as 1.2.3, is refused as fabrik_record_embedding refuses it.
 if sqlstate='22023' then raise; end if;
 raise exception 'Each embedding is 384 numbers, as ''[n,n,...]'': %', sqlerrm using errcode='22023';
end $$;
revoke all on function fabrik.fabrik_record_embeddings(jsonb) from public, anon;
grant execute on function fabrik.fabrik_record_embeddings(jsonb) to authenticated;

-- ===================================================================
-- 8zc. The job queue. Upgrade 0031-job-queue.
-- ===================================================================
-- Work runs in one of three lanes. A hosted job runs in a hosted function in the business's own project, called by the
-- schedule, once job_settings switches its kind on. A device job runs in the fabrik command on the computer of a person
-- signed in, between their turns, with Node and no Claude. A session job needs Claude, a connector or AI on the person's
-- own plan, and runs in a Claude session when the person agrees. A job goes only to a person whose grants already
-- cover its scope's files: the scopes fabrik_private.embedding_buckets() gives.

create table if not exists fabrik_private.job (
 job_id uuid primary key default gen_random_uuid(),
 lane text not null check (lane in ('hosted','device','session')),
 kind text not null check (kind ~ '^[a-z][a-z0-9_-]{0,62}$'),
 scope_id uuid not null references fabrik.scope(scope_id) on delete cascade,
 priority integer not null default 5 check (priority between 0 and 9),
 dedupe_key text check (length(dedupe_key) between 1 and 500),
 payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload)='object'),
 admin_only boolean not null default false,
 fallback_after interval check (fallback_after>=interval '0'),
 state text not null default 'waiting' check (state in ('waiting','claimed','done','failed')),
 attempts integer not null default 0 check (attempts>=0),
 claimed_by uuid,
 claimed_at timestamptz,
 result jsonb,
 error text,
 created_at timestamptz not null default clock_timestamp(),
 finished_at timestamptz,
 swept_at timestamptz,
 constraint job_fallback_lane check (fallback_after is null or lane in ('device','hosted'))
);
create index if not exists job_waiting on fabrik_private.job(lane, priority, created_at) where state='waiting';
create index if not exists job_claimed on fabrik_private.job(claimed_at) where state='claimed';
create index if not exists job_sweep on fabrik_private.job(kind, swept_at nulls first, created_at) where state in ('waiting','claimed');
create unique index if not exists job_open_dedupe on fabrik_private.job(dedupe_key)
 where dedupe_key is not null and state in ('waiting','claimed');
revoke all on fabrik_private.job from public, anon, authenticated;

-- Each claim of a job, and its end, for the audit log: a job tried again has one row for each try.
create table if not exists fabrik_private.job_claim (
 claim_id uuid primary key default gen_random_uuid(),
 job_id uuid not null references fabrik_private.job(job_id) on delete cascade,
 claimed_by uuid not null,
 claimed_at timestamptz not null default clock_timestamp(),
 ended_at timestamptz,
 outcome text check (outcome in ('done','error','released')),
 error text
);
create index if not exists job_claim_job on fabrik_private.job_claim(job_id, claimed_at);
create index if not exists job_claim_at on fabrik_private.job_claim(claimed_at);
create index if not exists job_claim_ended on fabrik_private.job_claim(ended_at) where ended_at is not null;
create index if not exists job_claim_open on fabrik_private.job_claim(job_id) where ended_at is null;
revoke all on fabrik_private.job_claim from public, anon, authenticated;

-- Which kinds of job run in a hosted function, one row each, all off until a routine step or an administrator switches
-- one on. hosted_function names the function the schedule calls while one of its jobs waits in the hosted lane. An
-- embed job names none: file search's own worker makes any vector still waiting after worker_wait, and jobs_dispatch
-- closes the job.
create table if not exists fabrik_private.job_settings (
 kind text primary key check (kind ~ '^[a-z][a-z0-9_-]{0,62}$'),
 hosted_on boolean not null default false,
 hosted_function text check (hosted_function ~ '^[a-z][a-z0-9-]{0,62}$'),
 changed_at timestamptz not null default clock_timestamp()
);
insert into fabrik_private.job_settings(kind) values ('embed'), ('connections') on conflict (kind) do nothing;
revoke all on fabrik_private.job_settings from public, anon, authenticated;

-- Adds a job, in the scope whose code p_scope gives, and returns its id. While a job with the same p_dedupe_key waits or
-- is claimed, it adds none and returns that job's id. p_priority is 0 through 9, 0 first. p_fallback_after, for a device
-- job, is how long it waits for a computer before it moves to the hosted lane.
create or replace function fabrik_private.enqueue_job(p_lane text, p_kind text, p_scope text, p_payload jsonb default '{}'::jsonb,
 p_priority integer default 5, p_dedupe_key text default null, p_admin_only boolean default false, p_fallback_after interval default null)
returns uuid language plpgsql volatile security definer set search_path=pg_catalog as $$
declare sid uuid; id uuid;
begin
 select s.scope_id into sid from fabrik.scope s where s.code=p_scope;
 if sid is null then raise exception 'No scope has the code %', p_scope using errcode='22023'; end if;
 if p_fallback_after is not null and p_lane<>'device' then
  raise exception 'Only a device job falls back to the hosted lane' using errcode='22023'; end if;
 loop
  insert into fabrik_private.job(lane, kind, scope_id, payload, priority, dedupe_key, admin_only, fallback_after)
  values (p_lane, p_kind, sid, coalesce(p_payload, '{}'::jsonb), coalesce(p_priority, 5), p_dedupe_key, coalesce(p_admin_only, false), p_fallback_after)
  on conflict (dedupe_key) where dedupe_key is not null and state in ('waiting','claimed') do nothing
  returning job_id into id;
  if id is not null then return id; end if;
  select j.job_id into id from fabrik_private.job j where j.dedupe_key=p_dedupe_key and j.state in ('waiting','claimed');
  if id is not null then return id; end if;
 end loop;
end $$;
revoke all on function fabrik_private.enqueue_job(text,text,text,jsonb,integer,text,boolean,interval) from public, anon, authenticated;

-- Whether a job's claim still holds: a claim lasts 10 minutes.
create or replace function fabrik_private.job_claim_holds(p_claimed_at timestamptz) returns boolean
language sql volatile set search_path=pg_catalog as $$
 select p_claimed_at is not null and p_claimed_at>=clock_timestamp()-interval '10 minutes'
$$;
revoke all on function fabrik_private.job_claim_holds(timestamptz) from public, anon, authenticated;

-- Ends each claim with no end that no longer holds, of the job p_job or of every job: its job was claimed again, moved,
-- closed or failed, or its 10 minutes ran out. It ends when its 10 minutes did, or now if that is sooner, as job_failed
-- in the audit log, with the reason. Returns how many it ended.
create or replace function fabrik_private.end_lapsed_claims(p_job uuid default null) returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer;
begin
 update fabrik_private.job_claim c set ended_at=least(clock_timestamp(), c.claimed_at+interval '10 minutes'), outcome='error',
  error='The claim ran out after 10 minutes, unfinished'
 from fabrik_private.job j
 where j.job_id=c.job_id and c.ended_at is null and (p_job is null or c.job_id=p_job)
  and not (j.state='claimed' and j.claimed_by=c.claimed_by and j.claimed_at=c.claimed_at and fabrik_private.job_claim_holds(j.claimed_at));
 get diagnostics n=row_count;
 return n;
end $$;
revoke all on function fabrik_private.end_lapsed_claims(uuid) from public, anon, authenticated;

-- A job as its claimant sees it.
create or replace function fabrik_private.job_json(p_job fabrik_private.job) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('job_id', p_job.job_id, 'lane', p_job.lane, 'kind', p_job.kind,
  'scope', (select s.code from fabrik.scope s where s.scope_id=p_job.scope_id), 'payload', p_job.payload,
  'priority', p_job.priority, 'attempt', p_job.attempts, 'state', p_job.state, 'claimed_at', p_job.claimed_at,
  'finished_at', p_job.finished_at, 'result', p_job.result, 'error', p_job.error)
$$;
revoke all on function fabrik_private.job_json(fabrik_private.job) from public, anon, authenticated;

-- How many jobs wait, by lane and kind: those the person may claim as waiting, and those in the scopes they read that
-- wait for someone else, or for a hosted function, as waiting_for_others. An administrator also gets the failed jobs in
-- the scopes they read.
create or replace function fabrik_private.jobs_waiting(p_actor fabrik.actor) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 with b as (select fabrik_private.embedding_buckets() as mine, array(select fabrik_storage.usable_buckets('read')) as readable),
 open as (
  select j.lane, j.kind, j.lane in ('device','session') and s.code=any(b.mine)
    and (not j.admin_only or p_actor.authority_class='administrator') as claimable
  from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id cross join b
  where j.state in ('waiting','claimed') and j.attempts<5 and s.code=any(b.readable)),
 counted as (select o.claimable, o.lane, o.kind, count(*) as n from open o group by 1, 2, 3)
 select jsonb_build_object(
  'waiting', coalesce((select jsonb_agg(jsonb_build_object('lane', c.lane, 'kind', c.kind, 'jobs', c.n) order by c.lane, c.kind)
   from counted c where c.claimable), '[]'::jsonb),
  'waiting_for_others', coalesce((select jsonb_agg(jsonb_build_object('lane', c.lane, 'kind', c.kind, 'jobs', c.n) order by c.lane, c.kind)
   from counted c where not c.claimable), '[]'::jsonb))
  ||case when p_actor.authority_class='administrator' then jsonb_build_object('failed', coalesce((select jsonb_agg(
   fabrik_private.job_json(j) order by j.finished_at desc) from (select f.* from fabrik_private.job f
   join fabrik.scope s on s.scope_id=f.scope_id cross join b where f.state='failed' and s.code=any(b.readable)
   order by f.finished_at desc limit 50) j), '[]'::jsonb)) else '{}'::jsonb end
$$;
revoke all on function fabrik_private.jobs_waiting(fabrik.actor) from public, anon, authenticated;

-- Claims one job of the lane p_lane, device or session, of the kinds p_kinds names, or of any kind when it is null, for
-- 10 minutes: the highest priority first, then the oldest. A job is claimed only in a scope where the person may open
-- files and add or change them, an admin_only job only by an administrator, and a job whose claim is over 10 minutes old
-- may be claimed again. Each claim counts an attempt. job is null when none waits for the person.
create or replace function fabrik.fabrik_claim_job(p_lane text, p_kinds text[] default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; j fabrik_private.job;
begin
 a:=fabrik_private.current_actor();
 if p_lane is null or p_lane not in ('device','session') then
  raise exception 'A person claims a device or a session job: p_lane is device or session' using errcode='22023'; end if;
 b:=fabrik_private.embedding_buckets();
 with picked as materialized (
  select w.job_id from fabrik_private.job w join fabrik.scope s on s.scope_id=w.scope_id
  where w.lane=p_lane and (p_kinds is null or w.kind=any(p_kinds)) and s.code=any(b)
   and (not w.admin_only or a.authority_class='administrator') and w.attempts<5
   and (w.state='waiting' or (w.state='claimed' and not fabrik_private.job_claim_holds(w.claimed_at)))
  order by w.priority, w.created_at limit 1 for update of w skip locked)
 update fabrik_private.job u set state='claimed', attempts=u.attempts+1, claimed_by=a.actor_id, claimed_at=clock_timestamp()
 from picked p where u.job_id=p.job_id
 returning u.* into j;
 if j.job_id is null then
  return jsonb_build_object('job', null)||fabrik_private.jobs_waiting(a);
 end if;
 perform fabrik_private.end_lapsed_claims(j.job_id);
 insert into fabrik_private.job_claim(job_id, claimed_by, claimed_at) values (j.job_id, a.actor_id, j.claimed_at);
 return jsonb_build_object('job', fabrik_private.job_json(j), 'claim_minutes', 10);
end $$;

-- Ends a claimed job: with p_error null, done, keeping p_result; with p_error, the reason it failed. A job that failed
-- stays claimed until its claim's 10 minutes are up, then waits for anyone, and fails for good on its fifth attempt.
-- Refused, and logged, for a job another person claimed, one whose claim is over 10 minutes old, or one in a scope where
-- the person may no longer open and change files. The job keeps who ran it, when they claimed it and when it ended.
create or replace function fabrik.fabrik_finish_job(p_job uuid, p_result jsonb default null, p_error text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; j fabrik_private.job; code text;
begin
 a:=fabrik_private.current_actor();
 if p_job is null then raise exception 'Name the job, as its claim gave it' using errcode='22023'; end if;
 if p_result is not null and jsonb_typeof(p_result)<>'object' then raise exception 'A job''s result is a JSON object' using errcode='22023'; end if;
 select * into j from fabrik_private.job where job_id=p_job for update;
 select s.code into code from fabrik.scope s where s.scope_id=j.scope_id;
 if j.job_id is null or j.state<>'claimed' or j.claimed_by is distinct from a.actor_id or not fabrik_private.job_claim_holds(j.claimed_at) then
  return fabrik_private.log_refusal('fabrik_finish_job',
   'Refused: this job is not claimed by you, or its claim is over 10 minutes old. Claim it again', code, null, null);
 end if;
 if not (code=any(fabrik_private.embedding_buckets())) then
  return fabrik_private.log_refusal('fabrik_finish_job', 'Refused: you may no longer run jobs in the scope this job is in', code, null, null);
 end if;
 if p_error is null then
  update fabrik_private.job set state='done', result=coalesce(p_result, '{}'::jsonb), error=null, finished_at=clock_timestamp()
  where job_id=p_job returning * into j;
  -- Data mapper's terms for an object with a name, an email address or a phone number start matching by themselves.
  if j.kind='propose_terms' then perform fabrik_private.queue_match(j); end if;
 else
  update fabrik_private.job set result=p_result, error=left(p_error, 2000),
   state=case when attempts>=5 then 'failed' else 'claimed' end, finished_at=case when attempts>=5 then clock_timestamp() end
  where job_id=p_job returning * into j;
 end if;
 update fabrik_private.job_claim set ended_at=clock_timestamp(), outcome=case when p_error is null then 'done' else 'error' end,
  error=left(p_error, 2000)
 where claim_id=(select c.claim_id from fabrik_private.job_claim c where c.job_id=p_job and c.claimed_by=a.actor_id and c.ended_at is null
  order by c.claimed_at desc limit 1);
 return jsonb_build_object('job', fabrik_private.job_json(j));
end $$;

-- Hands a claimed job back unfinished, such as when a run stops at its time limit or the computer goes onto battery:
-- the job waits again for anyone, and the attempt its claim counted is taken back, so a long job is never failed for
-- running out of time. p_progress, a JSON object of 64 KB at most, keeps how far the run got. Accepted only from the
-- claimant while the claim holds, before they finish it, and while they may still open and change files in its scope;
-- refused, and logged, otherwise. The claim ends in the audit log as
-- job_released.
create or replace function fabrik.fabrik_release_job(p_job uuid, p_progress jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; j fabrik_private.job; code text; claim uuid;
begin
 a:=fabrik_private.current_actor();
 if p_job is null then raise exception 'Name the job, as its claim gave it' using errcode='22023'; end if;
 if p_progress is not null and jsonb_typeof(p_progress)<>'object' then raise exception 'A job''s progress is a JSON object' using errcode='22023'; end if;
 if pg_column_size(p_progress)>65536 then raise exception 'A job''s progress is 64 KB at most' using errcode='22023'; end if;
 select * into j from fabrik_private.job where job_id=p_job for update;
 select s.code into code from fabrik.scope s where s.scope_id=j.scope_id;
 select c.claim_id into claim from fabrik_private.job_claim c
 where c.job_id=p_job and c.claimed_by=a.actor_id and c.claimed_at=j.claimed_at and c.ended_at is null;
 if j.job_id is null or j.state<>'claimed' or j.claimed_by is distinct from a.actor_id or not fabrik_private.job_claim_holds(j.claimed_at)
    or claim is null then
  return fabrik_private.log_refusal('fabrik_release_job',
   'Refused: this job is not claimed by you, its claim is over 10 minutes old, or you have already ended it', code, null, null);
 end if;
 if not (code=any(fabrik_private.embedding_buckets())) then
  return fabrik_private.log_refusal('fabrik_release_job', 'Refused: you may no longer run jobs in the scope this job is in', code, null, null);
 end if;
 update fabrik_private.job set state='waiting', attempts=greatest(attempts-1, 0), claimed_by=null, claimed_at=null,
  result=coalesce(p_progress, result)
 where job_id=p_job returning * into j;
 update fabrik_private.job_claim set ended_at=clock_timestamp(), outcome='released', error=null where claim_id=claim;
 return jsonb_build_object('job', fabrik_private.job_json(j));
end $$;

-- How many jobs wait that the person may claim, by lane and kind, and how many wait for others.
create or replace function fabrik.fabrik_waiting_jobs() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 return fabrik_private.jobs_waiting(fabrik_private.read_actor());
end $$;
revoke all on function fabrik.fabrik_claim_job(text,text[]), fabrik.fabrik_finish_job(uuid,jsonb,text),
 fabrik.fabrik_release_job(uuid,jsonb), fabrik.fabrik_waiting_jobs() from public, anon;
grant execute on function fabrik.fabrik_claim_job(text,text[]), fabrik.fabrik_finish_job(uuid,jsonb,text),
 fabrik.fabrik_release_job(uuid,jsonb), fabrik.fabrik_waiting_jobs() to authenticated;

-- Jobs done in the last hour, by kind, for fabrik_work_status. Upgrade 0048-work-status.
create index if not exists job_finished on fabrik_private.job(finished_at) include (kind, scope_id) where state='done';

-- Who does a kind of work now, as fabrik_work_status names them: you, a computer signed in as the person; other,
-- another person's computer; database, a hosted function of the business's own project; session, a person's Claude
-- Code session.
create or replace function fabrik_private.work_now(p_you boolean, p_other boolean, p_database boolean, p_session boolean) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 select to_jsonb(array_remove(array[case when p_you then 'you' end, case when p_other then 'other' end,
  case when p_database then 'database' end, case when p_session then 'session' end], null))
$$;
revoke all on function fabrik_private.work_now(boolean,boolean,boolean,boolean) from public, anon, authenticated;

-- Where each kind of the business's own work stands, in the scopes the person reads: what waits, what was done in the
-- last hour, and who does it now, as fabrik_private.work_now names them. The kinds are reading files' text, parts'
-- vectors, sentences' vectors and connections, counted from file search's running counts, then triage and each other
-- kind of job in the job queue. Each count stops at 100,000, with at_least true when it stopped there. A count is a
-- number alone, never a file's name. The job queue's extract, embed and connections jobs are counted in their kinds'
-- parts, not again: a connections job closes the moment connections are on, while its file's parts still wait. jobs
-- gives the queue's own counts by kind and lane. Needs file search's upgrade 0020-work-tally for the file counts;
-- without it, only the queue's jobs are counted. Upgrade 0048-work-status.
create or replace function fabrik.fabrik_work_status() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cap constant integer:=100000; readable text[]; fs jsonb; reader boolean:=fabrik_private.graph_reader_on();
 since timestamptz:=clock_timestamp()-interval '1 hour'; jobs jsonb; work jsonb:='[]'::jsonb; k text; c jsonb; j jsonb;
begin
 a:=fabrik_private.read_actor();
 readable:=array(select fabrik_storage.usable_buckets('read'));
 if to_regprocedure('file_search.work_counts(text[],text[],uuid)') is not null then
  fs:=file_search.work_counts(readable,
   array(select x from unnest(fabrik_private.graph_reader_buckets()) x where x=any(readable)), a.actor_id);
 end if;
 -- The job queue's open jobs in the scopes the person reads, to 100,000 in all, and those done in the last hour.
 with open as materialized (
  select o.kind, o.lane, o.state='claimed' and fabrik_private.job_claim_holds(o.claimed_at) as held, o.claimed_by
  from fabrik_private.job o join fabrik.scope s on s.scope_id=o.scope_id
  where o.state in ('waiting','claimed') and o.attempts<5 and s.code=any(readable) limit cap+1),
 done as (
  select d.kind, count(*) as n from (select f.kind from fabrik_private.job f join fabrik.scope s on s.scope_id=f.scope_id
   where f.state='done' and f.finished_at>=since and s.code=any(readable) limit cap+1) d group by d.kind),
 kinds as (select o.kind from open o union select d.kind from done d union select 'triage')
 select coalesce(jsonb_agg(jsonb_build_object('kind',kk.kind,
   'waiting',(select count(*) from open o where o.kind=kk.kind),
   'lanes',(select coalesce(jsonb_object_agg(l.lane,l.n),'{}'::jsonb) from (select o.lane, count(*) n from open o where o.kind=kk.kind group by o.lane) l),
   'done_last_hour',coalesce((select d.n from done d where d.kind=kk.kind),0),
   'now',fabrik_private.work_now(
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='device' and o.claimed_by=a.actor_id),
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='device' and o.claimed_by<>a.actor_id),
    exists(select 1 from open o where o.kind=kk.kind and o.lane='hosted')
     and coalesce((select st.hosted_on from fabrik_private.job_settings st where st.kind=kk.kind),false),
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='session')),
   'at_least',(select count(*) from open)>cap) order by kk.kind),'[]'::jsonb) into jobs
 from kinds kk;

 if fs is not null then
  -- Files' text and vectors: a computer that claimed some, and file search's hosted worker, which takes what waited.
  foreach k in array array['text','parts','sentences'] loop
   c:=fs->k;
   work:=work||jsonb_build_array(jsonb_build_object('kind',k,
    'label',case k when 'text' then 'Reading files'' text' when 'parts' then 'Parts'' vectors' else 'Sentences'' vectors' end,
    'unit',case k when 'text' then 'files' when 'parts' then 'parts' else 'sentences' end,
    'waiting',c->'waiting','files',c->'files','done_last_hour',c->'done_last_hour','at_least',c->'at_least',
    'now',fabrik_private.work_now((c->>'claimed_by_you')::boolean,(c->>'claimed_by_others')::boolean,
     (fs->'hosted'->>case k when 'text' then 'extract' else 'embed' end)::boolean and (c->>'waiting')::bigint>0,false)));
  end loop;
  -- Connections: the graph reader in the business's project while connections are on, else a session that claimed a
  -- connections job.
  c:=fs->'connections';
  j:=(select x from jsonb_array_elements(jobs) x where x->>'kind'='connections');
  work:=work||jsonb_build_array(jsonb_build_object('kind','connections','label','Connections','unit','parts',
   'waiting',c->'waiting','files',c->'files','done_last_hour',c->'done_last_hour','at_least',c->'at_least',
   'now',fabrik_private.work_now(false,false,reader and (c->>'waiting')::bigint>0,coalesce(j->'now' ? 'session',false))));
 end if;
 -- Triage and each other kind of job, counted by jobs.
 work:=work||coalesce((select jsonb_agg(jsonb_build_object('kind',x->>'kind',
   'label',case x->>'kind' when 'triage' then 'Triage' else initcap(replace(x->>'kind','_',' ')) end,'unit','jobs',
   'waiting',x->'waiting','done_last_hour',x->'done_last_hour','at_least',x->'at_least','now',x->'now') order by x->>'kind')
  from jsonb_array_elements(jobs) x
  where fs is null or x->>'kind' not in ('extract','embed','connections')),'[]'::jsonb);
 return jsonb_build_object('work',work,'jobs',jobs,'reader',jsonb_build_object('on',reader),
  'hosted',coalesce(fs->'hosted','{}'::jsonb),'checked_at',clock_timestamp());
end $$;
revoke all on function fabrik.fabrik_work_status() from public, anon;
grant execute on function fabrik.fabrik_work_status() to authenticated;

-- Each claim of a job and its end, for the audit log: job_claimed, and job_done, job_released or job_failed, with the
-- person who claimed it as the actor.
create or replace function fabrik_private.job_events(p_from timestamptz, p_to timestamptz)
returns table(at timestamptz, k text, event text, scope_id uuid, actor_id uuid, subject text, details jsonb)
language sql stable security definer set search_path=pg_catalog as $$
 select c.claimed_at, 'j:'||c.claim_id::text, 'job_claimed', j.scope_id, c.claimed_by, j.kind||' job',
  jsonb_build_object('job_id', j.job_id, 'lane', j.lane, 'kind', j.kind, 'claim_id', c.claim_id)
 from fabrik_private.job_claim c join fabrik_private.job j on j.job_id=c.job_id where c.claimed_at>=p_from and c.claimed_at<p_to
 union all
 select c.ended_at, 'k:'||c.claim_id::text, case c.outcome when 'done' then 'job_done' when 'released' then 'job_released' else 'job_failed' end, j.scope_id, c.claimed_by,
  j.kind||' job', jsonb_build_object('job_id', j.job_id, 'lane', j.lane, 'kind', j.kind, 'claim_id', c.claim_id, 'error', c.error)
 from fabrik_private.job_claim c join fabrik_private.job j on j.job_id=c.job_id where c.ended_at>=p_from and c.ended_at<p_to
$$;
revoke all on function fabrik_private.job_events(timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function fabrik_private.job_events(timestamptz,timestamptz) to fabrik_reader;

-- Closes each embed job that no computer holds once nothing of its file waits for a vector: file search's worker made
-- them, or the file was replaced. Checks at most 500 jobs a call. Returns how many it closed.
create or replace function fabrik_private.close_embed_jobs() returns integer
language plpgsql volatile security definer set search_path=pg_catalog set enable_seqscan to off as $$
declare n integer;
begin
 if to_regclass('file_search.chunk_sentence') is null then return 0; end if;
 with batch as materialized (
  select j.job_id, (j.payload->>'file')::uuid as file from fabrik_private.job j
  where j.kind='embed' and j.state in ('waiting','claimed') and (j.state='waiting' or not fabrik_private.job_claim_holds(j.claimed_at))
  order by j.swept_at nulls first, j.created_at limit 500 for update skip locked),
 judged as materialized (
  select b.job_id,
   (select 1 from file_search.chunk c where c.object_id=b.file and c.state='waiting' and c.attempts<5
     and (select v.state from file_search.file_version v where v.version_id=c.version_id) not in ('retired','purged') limit 1) is null
   and (select 1 from file_search.chunk_sentence w where w.object_id=b.file and w.state='waiting' and w.attempts<5
     and (select c.state not in ('waiting','embedded') or v.state in ('retired','purged') from file_search.chunk c
      join file_search.file_version v on v.version_id=c.version_id where c.chunk_id=w.chunk_id) is false limit 1) is null as finished
  from batch b),
 swept as (
  update fabrik_private.job j set swept_at=clock_timestamp(),
   state=case when g.finished then 'done' else j.state end,
   finished_at=case when g.finished then clock_timestamp() else j.finished_at end,
   result=case when g.finished then jsonb_build_object('closed_by', 'fabrik', 'reason', 'Nothing of the file waits for a vector') else j.result end
  from judged g where j.job_id=g.job_id
  returning g.finished)
 select count(*) filter (where finished) into n from swept;
 return n;
end $$;
revoke all on function fabrik_private.close_embed_jobs() from public, anon, authenticated;

-- Closes each connections job no session holds once connections are on, since fabrik then reads the file itself, or
-- once no part of its file waits to be read. Checks at most 500 jobs a call while connections are off. Returns how many
-- it closed.
create or replace function fabrik_private.close_connections_jobs() returns integer
language plpgsql volatile security definer set search_path=pg_catalog set enable_seqscan to off as $$
declare n integer;
begin
 if to_regclass('file_search.chunk_extraction') is null or to_regclass('file_search.chunk_extraction_attempt') is null then return 0; end if;
 if fabrik_private.graph_reader_on() then
  update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
   result=jsonb_build_object('closed_by', 'fabrik', 'reason', 'Connections are on, so fabrik reads the file itself')
  where j.kind='connections' and j.lane='session'
   and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)));
  get diagnostics n=row_count;
  return n;
 end if;
 with batch as materialized (
  select j.job_id, (j.payload->>'file')::uuid as file from fabrik_private.job j
  where j.kind='connections' and j.lane='session' and j.state in ('waiting','claimed')
   and (j.state='waiting' or not fabrik_private.job_claim_holds(j.claimed_at))
  order by j.swept_at nulls first, j.created_at limit 500 for update skip locked),
 judged as materialized (
  select b.job_id, (select 1 from file_search.file_version v join file_search.chunk c on c.version_id=v.version_id
    where v.object_id=b.file and v.state='extracted'
     and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
     and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
    limit 1) is null as finished
  from batch b),
 swept as (
  update fabrik_private.job j set swept_at=clock_timestamp(),
   state=case when g.finished then 'done' else j.state end,
   finished_at=case when g.finished then clock_timestamp() else j.finished_at end,
   result=case when g.finished then jsonb_build_object('closed_by', 'fabrik', 'reason', 'No part of the file waits to be read') else j.result end
  from judged g where j.job_id=g.job_id
  returning g.finished)
 select count(*) filter (where finished) into n from swept;
 return n;
end $$;
revoke all on function fabrik_private.close_connections_jobs() from public, anon, authenticated;

-- Called every minute by the schedule schedule.sql sets up. Moves each device job past its fallback_after to the hosted
-- lane, fails each job whose fifth claim ran out, closes the embed and connections jobs with nothing left to do, ends
-- each claim that ran out, releases each new item that waited 30 minutes for its attachments, and calls the hosted
-- function of each kind job_settings switches on while one of its jobs waits in the hosted lane. Returns how many
-- functions it called.
create or replace function fabrik_private.jobs_dispatch() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare address text; secret text; k record; called integer:=0;
begin
 update fabrik_private.job set lane='hosted', state='waiting'
 where lane='device' and fallback_after is not null and created_at+fallback_after<clock_timestamp() and attempts<5
  and (state='waiting' or (state='claimed' and not fabrik_private.job_claim_holds(claimed_at)));
 update fabrik_private.job set state='failed', finished_at=clock_timestamp(), error=coalesce(error, 'No answer after five attempts')
 where state='claimed' and attempts>=5 and not fabrik_private.job_claim_holds(claimed_at);
 perform fabrik_private.close_embed_jobs();
 perform fabrik_private.close_connections_jobs();
 perform fabrik_private.end_lapsed_claims();
 perform fabrik_private.release_items();
 for k in select s.kind, s.hosted_function from fabrik_private.job_settings s
  where s.hosted_on and s.hosted_function is not null
   and exists (select 1 from fabrik_private.job j where j.lane='hosted' and j.kind=s.kind and j.state='waiting')
  order by s.kind loop
  if address is null then
   select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
   select decrypted_secret into secret from vault.decrypted_secrets where name='fabrik_jobs_secret';
   if address is null or secret is null then
    raise exception 'The project address or the jobs secret is missing from Vault: run schedule.sql' using errcode='55000';
   end if;
  end if;
  perform net.http_post(url:=address||'/functions/v1/'||k.hosted_function, body:=jsonb_build_object('kind', k.kind),
   headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret), timeout_milliseconds:=150000);
  called:=called+1;
 end loop;
 return called;
end $$;
revoke all on function fabrik_private.jobs_dispatch() from public, anon, authenticated;

-- A file whose text file search has taken gets an embed job, for the computer of a person who may change files in its
-- scope, falling back to file search's worker after worker_wait, once file search makes vectors on the device. While
-- connections are off, a file in a scope they read gets a connections job for a session too. A job that cannot be added
-- never stops file search: the file's parts wait as before, and a warning names the reason.
create or replace function fabrik_private.file_text_jobs() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if new.object_id is null or not exists (select 1 from fabrik.scope s where s.code=new.bucket_id) then return new; end if;
 begin
  if to_regprocedure('file_search.worker_wait()') is not null then
   perform fabrik_private.enqueue_job('device', 'embed', new.bucket_id,
    jsonb_build_object('file', new.object_id, 'name', new.name, 'version', new.version_id), 5, 'embed:'||new.object_id, false,
    file_search.worker_wait());
  end if;
  if not fabrik_private.graph_reader_on() and new.bucket_id=any(fabrik_private.graph_reader_buckets()) then
   perform fabrik_private.enqueue_job('session', 'connections', new.bucket_id,
    jsonb_build_object('file', new.object_id, 'name', new.name, 'version', new.version_id), 5, 'connections:'||new.object_id);
  end if;
 exception when others then
  raise warning 'fabrik added no job for the file %: %', new.name, sqlerrm;
 end;
 return new;
end $$;
revoke all on function fabrik_private.file_text_jobs() from public, anon, authenticated;
do $$
begin
 if to_regclass('file_search.file_version') is not null then
  create or replace trigger file_text_jobs after update of state on file_search.file_version
   for each row when (new.state='extracted' and old.state is distinct from 'extracted') execute function fabrik_private.file_text_jobs();
 end if;
end $$;

-- The audit log gives each claim of a job and its end, to administrators and to the person who claimed it.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- What happened from p_from until p_to, newest first, as far as the caller may read. Each item
-- names its time, event, scope, actor and subject, with the ids that lead to the full entry. A
-- private scope's handing on is scope_handed_on, and an administrator sees no description of a
-- deleted private scope, nor its grants, unless they deleted it. A refused change is change_refused,
-- for the refused actor, an administrator, and a private scope's owner, with the scope only for a
-- reader who can see it. A change to an access template is access_template_changed. A scope's making
-- is scope_created, with the reason it was added. A change of the second factor is second_factor_set,
-- for administrators. Each batch graph-reader sent and closed is graph_batch_sent and graph_batch_saved, for
-- administrators. Each add, change, removal and opening of a shared login is login_added, login_changed,
-- login_removed or login_opened, without the password, for an administrator and for each person who opens the logins
-- of its scope. Each claim of a job and its end is job_claimed, and job_done, job_released or job_failed, for
-- administrators and for the person who claimed it.
create or replace function fabrik.fabrik_get_audit(p_from timestamptz, p_to timestamptz, p_cursor text default null, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; c_at bigint; c_key text; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if p_from is null or p_to is null or p_from>=p_to then raise exception 'A period needs a start before its end' using errcode='22023'; end if;
 if p_cursor is not null then
  if p_cursor !~ '^[0-9]+/[a-z]:[0-9a-f-]+$' then raise exception 'Invalid audit cursor' using errcode='22023'; end if;
  c_at:=split_part(p_cursor,'/',1)::bigint; c_key:=split_part(p_cursor,'/',2);
 end if;
 with events as (
  select v.recorded_at at,'v:'||v.version_id::text k,'record_saved' event,r.scope_id,v.executor_actor_id actor_id,v.title subject,v.change_reason reason,
   jsonb_build_object('record_id',v.record_id,'kind',r.kind,'version_id',v.version_id,'version_number',v.version_number,
    'authorisation_id',v.authorisation_id,'accountable_human_id',v.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(v.accountable_human_id)) details
  from fabrik_private.audit_versions(p_from,p_to) v cross join lateral (select v.kind,v.scope_id) r
  union all
  select d.deleted_at,'d:'||d.deletion_id::text,'record_deleted',d.scope_id,d.executor_actor_id,d.kind,d.reason,
   jsonb_build_object('record_id',d.record_id,'kind',d.kind,'deletion_id',d.deletion_id,'authorisation_id',d.authorisation_id,
    'accountable_human_id',d.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(d.accountable_human_id),
    'approved_by_actor_id',z.issued_by_actor_id,'approved_by_name',fabrik_private.actor_name(z.issued_by_actor_id),'content_sha256',d.content_sha256)
  from fabrik.record_deletion d left join fabrik.authorisation z on z.authorisation_id=d.authorisation_id
  where d.deleted_at>=p_from and d.deleted_at<p_to
  union all
  select m.moved_at,'m:'||m.move_id::text,'record_moved',m.to_scope_id,m.executor_actor_id,
   coalesce(case when fabrik_private.can_read_record(m.record_id) then
    (select v.title from fabrik.record_version v where v.record_id=m.record_id order by v.change_no desc limit 1) end,m.kind),m.reason,
   jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id,'request_id',m.request_id,
    'from_scope_id',m.from_scope_id,'from_scope_name',fabrik_private.scope_name(m.from_scope_id),
    'to_scope_id',m.to_scope_id,'to_scope_name',fabrik_private.scope_name(m.to_scope_id))
   ||case when a.authority_class='administrator' then jsonb_build_object('losing_access',m.losing_access,'gaining_access',m.gaining_access) else '{}'::jsonb end
  from fabrik.record_move m where m.moved_at>=p_from and m.moved_at<p_to
  union all
  select c.at,'c:'||lpad(c.event_id::text,19,'0'),case c.field when 'owner_actor_id' then 'scope_handed_on'
    when 'is_private' then case when c.new_value='true' then 'sessions_made_private' else 'sessions_made_ordinary' end else 'scope_renamed' end,c.scope_id,c.changed_by_actor_id,
   case c.field when 'owner_actor_id' then fabrik_private.actor_name(c.new_value::uuid) when 'is_private' then fabrik_private.scope_name(c.scope_id) else c.new_value end,c.reason,
   jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value)
   ||case when c.field='owner_actor_id' then jsonb_build_object('old_owner_name',fabrik_private.actor_name(c.old_value::uuid),
    'new_owner_name',fabrik_private.actor_name(c.new_value::uuid)) else '{}'::jsonb end
  from fabrik.scope_change c where c.at>=p_from and c.at<p_to
  union all
  select s.created_at,'o:'||s.scope_id::text,'scope_created',s.scope_id,s.created_by,s.display_name,coalesce(s.created_reason,'Made at setup'),
   jsonb_build_object('code',s.code,'description',s.description,'is_private',s.is_private,'owner_name',fabrik_private.actor_name(s.owner_actor_id))
  from fabrik.scope s where s.created_at>=p_from and s.created_at<p_to
  union all
  select x.at,'x:'||lpad(x.event_id::text,19,'0'),'scope_deleted',null::uuid,x.deleted_by_actor_id,x.display_name,x.reason,
   jsonb_build_object('deleted_scope_id',x.scope_id,'code',x.code,'is_private',x.is_private,
    'description',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.description end,
    'grants_removed',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.grants_removed end)
  from fabrik.scope_deletion x where x.at>=p_from and x.at<p_to
  union all
  select z.issued_at,'g:'||z.authorisation_id::text,case when z.mode='explicit_approval' then 'approval_given' else 'grant_issued' end,z.scope_id,z.issued_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,
    'record_kinds',z.record_kinds,'record_id',z.record_id,'own_records',z.own_records,'expires_at',z.expires_at)
  from fabrik.authorisation z where z.issued_at>=p_from and z.issued_at<p_to
  union all
  select z.revoked_at,'r:'||z.authorisation_id::text,'grant_revoked',z.scope_id,z.revoked_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.revocation_reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds)
  from fabrik.authorisation z where z.revoked_at>=p_from and z.revoked_at<p_to
  union all
  select c.changed_at,'a:'||c.change_id::text,case when c.old_value is null then 'actor_created' else 'actor_changed' end,null::uuid,c.changed_by_actor_id,
   fabrik_private.actor_name(c.actor_id),null::text,
   jsonb_build_object('changed_actor_id',c.actor_id)||case when c.old_value is null then '{}'::jsonb
    else jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value) end
  from fabrik.actor_change c where c.changed_at>=p_from and c.changed_at<p_to and (c.old_value is not null or c.field='actor_id')
  union all
  select f.at,'f:'||lpad(f.event_id::text,19,'0'),'file_'||f.event,f.scope_id,f.actor_id,f.name,null::text,
   jsonb_build_object('object_id',f.object_id,'previous_name',f.previous_name,'attributed_by',f.attributed_by,'login',f.login)
  from fabrik.file_event f where f.at>=p_from and f.at<p_to
  union all
  select s.at,'s:'||lpad(s.event_id::text,19,'0'),s.event,null::uuid,s.actor_id,fabrik_private.actor_name(s.actor_id),null::text,
   jsonb_build_object('session_id',s.session_id,'auth_user_id',s.auth_user_id,'user_agent',s.user_agent,'ip',s.ip)
  from fabrik.sign_in_event s where s.at>=p_from and s.at<p_to
  union all
  select n.at,'n:'||lpad(n.event_id::text,19,'0'),'change_refused',
   case when a.authority_class='administrator' or fabrik_private.can_see_scope(n.scope_id) or fabrik_private.scope_owner(n.scope_id)=a.actor_id then n.scope_id end,
   n.actor_id,n.problem,null::text,
   jsonb_build_object('function',n.function_name,'kind',n.kind,'record_id',n.record_id,'problem',n.problem,'auth_user_id',n.auth_user_id)
  from fabrik.refusal_event n where n.at>=p_from and n.at<p_to
  union all
  select t.at,'t:'||lpad(t.event_id::text,19,'0'),'access_template_changed',null::uuid,t.changed_by_actor_id,t.code,t.reason,
   jsonb_build_object('code',t.code,'old_grants',t.old_value->'grants','new_grants',t.new_value->'grants',
    'old_description',t.old_value->>'description','new_description',t.new_value->>'description',
    'old_authority_class',t.old_value->>'authority_class','new_authority_class',t.new_value->>'authority_class')
  from fabrik.access_template_change t where t.at>=p_from and t.at<p_to
  union all
  select q2.at,'h:'||lpad(q2.event_id::text,19,'0'),'second_factor_set',null::uuid,q2.changed_by_actor_id,q2.new_value,q2.reason,
   jsonb_build_object('old_value',q2.old_value,'new_value',q2.new_value)
  from fabrik.sign_in_setting_change q2 where q2.at>=p_from and q2.at<p_to and a.authority_class='administrator'
  union all
  select g.at,g.k,g.event,null::uuid,g.actor_id,g.subject,null::text,g.details
  from fabrik_private.graph_batch_events(p_from,p_to) g where a.authority_class='administrator'
  union all
  select sl.at,'i:'||lpad(sl.event_id::text,19,'0'),sl.event,sl.scope_id,sl.actor_id,sl.service,null::text,
   jsonb_build_object('login_id',sl.login_id,'service',sl.service,'username',sl.username,'fields',to_jsonb(sl.fields))
  from fabrik_private.shared_login_event sl where sl.at>=p_from and sl.at<p_to
   and (a.authority_class='administrator' or fabrik_private.opens_logins(sl.scope_id))
  union all
  select je.at,je.k,je.event,je.scope_id,je.actor_id,je.subject,null::text,je.details
  from fabrik_private.job_events(p_from,p_to) je where a.authority_class='administrator' or je.actor_id=a.actor_id),
 keyed as (select e.*,(extract(epoch from e.at)*1000000)::bigint micros from events e),
 page as (select * from keyed where p_cursor is null or (micros,k)<(c_at,c_key) order by micros desc,k desc limit p_limit)
 select jsonb_build_object(
  'items',coalesce(jsonb_agg(jsonb_build_object('at',p.at,'event',p.event,'scope_id',p.scope_id,'scope_name',fabrik_private.scope_name(p.scope_id),
    'actor_id',p.actor_id,'actor_name',fabrik_private.actor_name(p.actor_id),'subject',p.subject,'reason',p.reason)||p.details order by p.micros desc,p.k desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(p.micros::text||'/'||p.k order by p.micros,p.k))[1] end) into result
 from page p;
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';










-- ===================================================================
-- 8zd. Sources and their matches. Upgrade 0032-sources.
-- ===================================================================

-- The records two sources hold for the same thing. Each row says that one source's record, its key in one object, is
-- the entity entity_id, with the confidence and the reason it was joined, who saved it and, for a person's join or
-- split, who confirmed it. A row is never changed but to end it: a correction ends the row and adds a new one, so the
-- earlier one is kept. A row with no reason, or a reason with no rule, is refused.
create table if not exists fabrik_private.same_as (
 same_as_id uuid primary key default gen_random_uuid(),
 scope_id uuid not null references fabrik.scope(scope_id) on delete cascade,
 source text not null check (source ~ '^[a-z][a-z0-9_]{0,62}$'),
 object text not null check (length(object) between 1 and 200),
 key text not null check (length(key) between 1 and 500),
 entity_id uuid not null,
 label text check (length(label)<=500),
 match_values text[] not null default '{}' check (cardinality(match_values)<=20),
 confidence numeric(4,3) not null check (confidence between 0 and 1),
 reason jsonb not null check (jsonb_typeof(reason)='object' and jsonb_typeof(reason->'rule')='string' and octet_length(reason::text)<=4000),
 saved_by uuid not null references fabrik.actor(actor_id),
 confirmed_by uuid references fabrik.actor(actor_id),
 saved_at timestamptz not null default clock_timestamp(),
 ended_at timestamptz,
 ended_by uuid references fabrik.actor(actor_id)
);
create unique index if not exists same_as_live on fabrik_private.same_as(source, object, key) where ended_at is null;
create index if not exists same_as_entity on fabrik_private.same_as(entity_id) where ended_at is null;
create index if not exists same_as_values on fabrik_private.same_as using gin(match_values) where ended_at is null;
create index if not exists same_as_label on fabrik_private.same_as(lower(label)) where ended_at is null;
revoke all on fabrik_private.same_as from public, anon, authenticated;

-- The pairs a person split with "Not the same", or rejected in review: no match job, match_judge or rerun joins them
-- again. Only a person's "Same as…" lifts a ban. Each pair is kept with a before b, as text sorts them.
create table if not exists fabrik_private.not_same (
 not_same_id uuid primary key default gen_random_uuid(),
 a_source text not null, a_object text not null, a_key text not null,
 b_source text not null, b_object text not null, b_key text not null,
 split_by uuid not null references fabrik.actor(actor_id),
 split_at timestamptz not null default clock_timestamp(),
 reason text not null check (length(btrim(reason)) between 1 and 2000),
 lifted_by uuid references fabrik.actor(actor_id),
 lifted_at timestamptz,
 check ((a_source, a_object, a_key) < (b_source, b_object, b_key))
);
create unique index if not exists not_same_live on fabrik_private.not_same(a_source, a_object, a_key, b_source, b_object, b_key) where lifted_at is null;
revoke all on fabrik_private.not_same from public, anon, authenticated;

-- Each source whose hosted pulls an administrator switched on, and where each object's hosted pull got to. A source
-- with no row, or hosted false, has no hosted pull. record_id is the source record the administrator switched on, and
-- api each object's api as that record held it then: source-pull calls those addresses alone, so a later change to the
-- record, or another record of the same name, sends the key nowhere new until an administrator switches it on again.
-- history_done names each object whose history a hosted pull has brought in whole, as its first page with no next one.
create table if not exists fabrik_private.source_hosted (
 source text primary key check (source ~ '^[a-z][a-z0-9_]{0,62}$'),
 hosted boolean not null default false,
 record_id uuid,
 api jsonb not null default '{}'::jsonb check (jsonb_typeof(api)='object'),
 cursors jsonb not null default '{}'::jsonb check (jsonb_typeof(cursors)='object'),
 changed_by uuid not null references fabrik.actor(actor_id),
 changed_at timestamptz not null default clock_timestamp(),
 history_done text[] not null default '{}'
);
revoke all on fabrik_private.source_hosted from public, anon, authenticated;

-- A pull runs in a session, or in the hosted function source-pull once a source's hosted pulls are on.
insert into fabrik_private.job_settings(kind, hosted_on, hosted_function) values ('pull', false, 'source-pull')
 on conflict (kind) do nothing;

-- A record's links to the entities it is about: its payload's properties.source_keys, such as ["mail/contacts/c-17"].
set role fabrik_owner;
create index if not exists version_source_keys on fabrik.record_version using gin((payload->'properties'->'source_keys'))
 where payload->'properties' ? 'source_keys';
reset role;

-- ---- Data mapper ----

-- Data mapper's actor id, or null before its first use.
create or replace function fabrik_private.data_mapper_id() returns uuid
language sql stable set search_path=pg_catalog as $$
 select x.actor_id from fabrik.actor x
 where x.actor_kind='application' and x.auth_user_id is null and x.display_name='Data mapper' order by x.actor_id limit 1
$$;

-- Data mapper's actor id, made the first time, accountable to the first enabled administrator.
create or replace function fabrik_private.data_mapper() returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare id uuid:=fabrik_private.data_mapper_id(); admin uuid; previous text;
begin
 if id is not null then return id; end if;
 perform pg_advisory_xact_lock(hashtextextended('fabrik_private.data_mapper',19483));
 id:=fabrik_private.data_mapper_id();
 if id is not null then return id; end if;
 select x.actor_id into admin from fabrik.actor x
 where x.actor_kind='human' and x.authority_class='administrator' and x.enabled order by x.actor_id limit 1;
 if admin is null then raise exception 'fabrik has no administrator yet' using errcode='55000'; end if;
 previous:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',admin::text,true);
 insert into fabrik.actor(display_name,actor_kind,accountable_human_id,authority_class,requires_human_approval,enabled)
 values('Data mapper','application',admin,'restricted',false,true) returning actor_id into id;
 perform set_config('fabrik.provisioning_actor',coalesce(previous,''),true);
 return id;
end $$;

-- Data mapper's grant to read, add and change model records in the reference scope, where the glossary and the data
-- dictionary are, given by the actor's accountable administrator when it has none that is live. Returns Data mapper's id.
create or replace function fabrik_private.data_mapper_grant() returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare id uuid:=fabrik_private.data_mapper(); admin uuid; ref uuid; previous text;
begin
 select s.scope_id into ref from fabrik.scope s where s.code='reference';
 if ref is null then raise exception 'fabrik has no reference scope, where the glossary is kept' using errcode='55000'; end if;
 if exists (select 1 from fabrik.authorisation z where z.executor_actor_id=id and z.scope_id=ref and z.mode='standing_permission'
   and 'edit'=any(z.allowed_actions) and 'model'=any(z.record_kinds) and fabrik_private.authority_live(z.authorisation_id)) then
  return id;
 end if;
 select x.accountable_human_id into admin from fabrik.actor x where x.actor_id=id;
 previous:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',admin::text,true);
 perform fabrik_private.provision_grant(admin, gen_random_uuid(), id, ref, array['model'], null::uuid, array['read','create','edit'],
  null::timestamptz, 'Data mapper saves the glossary, the data dictionary and relation types it works out from the copies', false);
 perform set_config('fabrik.provisioning_actor',coalesce(previous,''),true);
 return id;
end $$;
-- Data mapper's actor id, or an error saying how to make it. fabrik makes Data mapper, and its grant, as the postgres
-- login: this upgrade, or first-administrator.sql in a new project. A signed-in person's request makes no actor.
create or replace function fabrik_private.data_mapper_ready() returns uuid
language plpgsql stable security definer set search_path=pg_catalog as $$
declare id uuid:=fabrik_private.data_mapper_id();
begin
 if id is null then raise exception 'Data mapper is not set up: an administrator applies upgrade 0032-sources' using errcode='55000'; end if;
 return id;
end $$;
revoke all on function fabrik_private.data_mapper_id(), fabrik_private.data_mapper(), fabrik_private.data_mapper_grant(), fabrik_private.data_mapper_ready() from public, anon, authenticated;
grant execute on function fabrik_private.data_mapper_id() to fabrik_identity, fabrik_writer, fabrik_reader;

-- Who acts as Data mapper, for one transaction of one connection: a row is added by fabrik_private.act_as_data_mapper
-- for the claimant of a job, and removed when the save ends. current_actor gives Data mapper for that transaction alone.
create table if not exists fabrik_private.acting_as (
 backend_pid integer not null,
 xact bigint not null,
 actor_id uuid not null references fabrik.actor(actor_id),
 for_actor uuid not null references fabrik.actor(actor_id),
 job_id uuid not null,
 primary key (backend_pid, xact)
);
revoke all on fabrik_private.acting_as from public, anon, authenticated;
grant select on fabrik_private.acting_as to fabrik_identity, fabrik_reader;

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
-- The signed-in person's actor; or Data mapper, for the rest of a transaction in which act_as_data_mapper made the
-- person, the claimant of a propose_terms job, act as it.
CREATE OR REPLACE FUNCTION fabrik_private.current_actor()
 RETURNS fabrik.actor
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog'
AS $function$
declare a fabrik.actor; d fabrik.actor;
begin
 select x.* into a from fabrik.actor x join fabrik.actor h on h.actor_id=x.accountable_human_id
 where x.auth_user_id=fabrik_private.request_auth_uid() and x.enabled and h.enabled and h.actor_kind='human';
 if not found then raise exception 'No enabled fabrik actor for this Auth user' using errcode='42501'; end if;
 if coalesce(current_setting('fabrik.acting_job',true),'')<>'' then
  select x.* into d from fabrik_private.acting_as w join fabrik.actor x on x.actor_id=w.actor_id
  join fabrik.actor h on h.actor_id=x.accountable_human_id
  where w.backend_pid=pg_backend_pid() and w.xact=txid_current_if_assigned() and w.for_actor=a.actor_id
   and x.enabled and h.enabled and h.actor_kind='human';
  if found then return d; end if;
 end if;
 return a;
end $function$
;
reset role;
revoke create on schema fabrik_private from fabrik_identity;

-- Makes the signed-in person act as Data mapper for the rest of the transaction, while they hold a live claim on the
-- propose_terms job p_job. Refused otherwise.
create or replace function fabrik_private.act_as_data_mapper(p_job uuid) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; j fabrik_private.job; dm uuid;
begin
 a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' then raise exception 'Only a person''s claim makes Data mapper save' using errcode='42501'; end if;
 select * into j from fabrik_private.job where job_id=p_job;
 if j.job_id is null or j.kind<>'propose_terms' or j.state<>'claimed' or j.claimed_by is distinct from a.actor_id
    or not fabrik_private.job_claim_holds(j.claimed_at) then
  raise exception 'Data mapper saves only for the person holding a live claim on a propose_terms job: claim it again' using errcode='42501';
 end if;
 -- A grant taken away while the claim is live stops Data mapper saving for the person at once.
 if not coalesce((select s.code from fabrik.scope s where s.scope_id=j.scope_id)=any(fabrik_private.embedding_buckets()), false) then
  raise exception 'Data mapper saves only for a person who may still read, add and change files in the job''s scope' using errcode='42501';
 end if;
 dm:=fabrik_private.data_mapper_ready();
 insert into fabrik_private.acting_as(backend_pid, xact, actor_id, for_actor, job_id) values (pg_backend_pid(), txid_current(), dm, a.actor_id, p_job)
 on conflict (backend_pid, xact) do update set actor_id=excluded.actor_id, for_actor=excluded.for_actor, job_id=excluded.job_id;
 perform set_config('fabrik.acting_job', p_job::text, true);
 return dm;
end $$;

-- Ends act_as_data_mapper for this transaction.
create or replace function fabrik_private.stop_acting() returns void
language plpgsql volatile security definer set search_path=pg_catalog as $$
begin
 delete from fabrik_private.acting_as where backend_pid=pg_backend_pid() and xact=txid_current_if_assigned();
 perform set_config('fabrik.acting_job', '', true);
end $$;

-- Whether Data mapper acts for a person's claimed job in this transaction.
create or replace function fabrik_private.acting_for_job() returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(current_setting('fabrik.acting_job',true),'')<>'' and exists(select 1 from fabrik_private.acting_as w
  where w.backend_pid=pg_backend_pid() and w.xact=txid_current_if_assigned() and w.actor_id=fabrik_private.data_mapper_id())
$$;
revoke all on function fabrik_private.act_as_data_mapper(uuid), fabrik_private.stop_acting(), fabrik_private.acting_for_job() from public, anon, authenticated;
grant execute on function fabrik_private.act_as_data_mapper(uuid), fabrik_private.stop_acting(), fabrik_private.acting_for_job() to fabrik_reader;

grant create on schema fabrik_task, fabrik to fabrik_reader;
set role fabrik_reader;
-- act_as_data_mapper and stop_acting, for the functions below, which run as the person.
create or replace function fabrik_task.act_as_data_mapper(p_job uuid) returns uuid
language sql volatile security definer set search_path=pg_catalog as $$ select fabrik_private.act_as_data_mapper(p_job) $$;
create or replace function fabrik_task.stop_acting() returns void
language sql volatile security definer set search_path=pg_catalog as $$ select fabrik_private.stop_acting() $$;

-- An administrator, or Data mapper saving for a person's claimed propose_terms job.
create or replace function fabrik_task.require_administrator() returns void
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 if (fabrik_private.read_actor()).authority_class<>'administrator' and not fabrik_private.acting_for_job() then
  raise exception 'Administrator authority required' using errcode='42501';
 end if;
end $$;

-- The glossary, the data dictionary and relation types, saved in Data mapper's name for the person holding a live
-- claim on the propose_terms job p_job, each as fabrik_save_term, fabrik_save_dictionary and fabrik_save_relation_type
-- save them, in the reference scope. A job of a ringfenced system, in a systems_<name> scope, saves them in that scope
-- alone, with map_ringfenced. Each save is a new version, so a person's correction later keeps Data mapper's.
create or replace function fabrik.fabrik_map_term(p_job uuid, p_term text, p_kind text, p_definition text, p_reason text,
 p_other_names text[] default '{}', p_from_class text default null, p_to_class text default null,
 p_instance_of text default null, p_broader text default null) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r jsonb;
begin
 perform fabrik_task.act_as_data_mapper(p_job);
 r:=fabrik_task.map_ringfenced(p_job,'term',jsonb_build_object('term',p_term,'kind',p_kind,'definition',p_definition,'reason',p_reason,
  'other_names',to_jsonb(coalesce(p_other_names,'{}')),'from_class',p_from_class,'to_class',p_to_class,'instance_of',p_instance_of,'broader',p_broader));
 if r is null then
  r:=fabrik_task.save_term(p_term,p_kind,p_definition,p_reason,p_other_names,p_from_class,p_to_class,false,p_instance_of,p_broader);
 end if;
 perform fabrik_task.stop_acting();
 return r;
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_task.refused('fabrik_map_term',m,'reference','model',null);
end $$;

create or replace function fabrik.fabrik_map_dictionary(p_job uuid, p_table text, p_class text, p_meaning text, p_columns jsonb,
 p_reason text) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r jsonb;
begin
 perform fabrik_task.act_as_data_mapper(p_job);
 r:=fabrik_task.map_ringfenced(p_job,'dictionary',jsonb_build_object('table',p_table,'class',p_class,'meaning',p_meaning,'columns',p_columns,'reason',p_reason));
 if r is null then r:=fabrik_task.save_dictionary(p_table,p_class,p_meaning,p_columns,p_reason,false); end if;
 perform fabrik_task.stop_acting();
 return r;
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_task.refused('fabrik_map_dictionary',m,'reference','model',null);
end $$;

create or replace function fabrik.fabrik_map_relation_type(p_job uuid, p_code text, p_description text, p_reason text default null) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r jsonb;
begin
 perform fabrik_task.act_as_data_mapper(p_job);
 r:=fabrik_task.map_ringfenced(p_job,'relation',jsonb_build_object('code',p_code,'description',p_description,'reason',coalesce(nullif(btrim(p_reason),''),'Relation type '||btrim(coalesce(p_code,'')))));
 if r is null then r:=fabrik_task.save_relation_type(p_code,p_description,p_reason,false); end if;
 perform fabrik_task.stop_acting();
 return r;
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_task.refused('fabrik_map_relation_type',m,'reference','model',null);
end $$;
reset role;
revoke create on schema fabrik_task, fabrik from fabrik_reader;
revoke all on function fabrik_task.act_as_data_mapper(uuid), fabrik_task.stop_acting() from public, anon;
grant execute on function fabrik_task.act_as_data_mapper(uuid), fabrik_task.stop_acting() to authenticated;
revoke all on function fabrik.fabrik_map_term(uuid,text,text,text,text,text[],text,text,text,text),
 fabrik.fabrik_map_dictionary(uuid,text,text,text,jsonb,text), fabrik.fabrik_map_relation_type(uuid,text,text,text) from public, anon;
grant execute on function fabrik.fabrik_map_term(uuid,text,text,text,text,text[],text,text,text,text),
 fabrik.fabrik_map_dictionary(uuid,text,text,text,jsonb,text), fabrik.fabrik_map_relation_type(uuid,text,text,text) to authenticated;

-- The glossary's and the data dictionary's rows, kept as before, with one change: Data mapper may save a relation type
-- for the claimant of a propose_terms job, as an administrator may.
grant execute on function fabrik_private.acting_for_job() to fabrik_writer;
grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.keep_reference() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare src text:=new.payload->>'source_version'; n jsonb; a jsonb; old_term text; x jsonb; t text;
begin
 if src is null or src not in ('fabrik_save_term','fabrik_save_dictionary','fabrik_save_relation_type') then return null; end if;
 n:=new.payload->'graph'->'nodes'->0; a:=n->'attributes';
 -- Data mapper changes only what it saved itself: a record a person saved last, and a relation fabrik seeded, stay
 -- theirs, so a job's claimant can't change them in Data mapper's name.
 if new.executor_actor_id=fabrik_private.data_mapper_id() then
  if exists (select 1 from fabrik.record_version p where p.record_id=new.record_id and p.version_id<>new.version_id)
     and (select p.executor_actor_id from fabrik.record_version p where p.record_id=new.record_id and p.version_id<>new.version_id
          order by p.change_no desc limit 1) is distinct from new.executor_actor_id then
   raise exception 'Data mapper changes only what it saved: a person saved this last, and only a person changes it' using errcode='42501';
  end if;
  if src='fabrik_save_relation_type' and exists (select 1 from fabrik.relation_type r where r.code=a->>'code' and r.record_id is null) then
   raise exception 'The relation "%" is one of fabrik''s own, and only an administrator saves it',a->>'code' using errcode='42501';
  end if;
 end if;
 -- A ringfenced system's term, record kind or relation stays a record in its systems_<name> scope, read only by those
 -- who read that scope: none of it goes into the tables everyone reads.
 if fabrik_private.in_ringfenced_scope(new.record_id) then return null; end if;
 if not fabrik_private.in_reference_scope(new.record_id) then
  raise exception 'A glossary term or a record kind is a model record in the reference scope, or a ringfenced system''s scope' using errcode='23514';
 end if;
 if src='fabrik_save_relation_type' then
  if jsonb_array_length(new.payload->'graph'->'nodes')<>1 or n->>'type' is distinct from 'relation_type' or n->>'label' is distinct from a->>'code' then
   raise exception 'A relation type''s record holds one node, the relation' using errcode='23514';
  end if;
  if exists(select 1 from fabrik.relation_type r where r.record_id=new.record_id and r.code<>a->>'code') then
   raise exception 'A relation''s code is fixed: save "%" as a new relation',a->>'code' using errcode='23514';
  end if;
  -- Every route that saves a relation's version, fabrik_save_version included, comes through here: an administrator's,
  -- or Data mapper's for a person's claimed propose_terms job.
  if not exists(select 1 from fabrik.actor x where x.actor_id=new.executor_actor_id and x.authority_class='administrator')
     and not (new.executor_actor_id=fabrik_private.data_mapper_id() and fabrik_private.acting_for_job()) then
   raise exception 'Administrator authority required to save a relation' using errcode='42501';
  end if;
  if coalesce(a->>'code','') !~ '^[a-z]+(_[a-z]+)*$' or length(a->>'code')>100 or length(btrim(coalesce(a->>'description','')))=0 then
   raise exception 'A relation is lower-case words joined by underscores, such as depends_on, with a description' using errcode='22023';
  end if;
  -- A code belongs to one record. A seeded relation with no record yet takes the first record that names it.
  if exists(select 1 from fabrik.relation_type r where r.code=a->>'code' and r.record_id is not null and r.record_id<>new.record_id) then
   raise exception 'The relation "%" belongs to another record',a->>'code' using errcode='23514';
  end if;
  insert into fabrik.relation_type(code,description,record_id,version_id)
  values(a->>'code',a->>'description',new.record_id,new.version_id)
  on conflict (code) do update set description=excluded.description,record_id=excluded.record_id,version_id=excluded.version_id;
  return null;
 end if;
 if src='fabrik_save_term' then
  if jsonb_array_length(new.payload->'graph'->'nodes')<>1 or n->>'type' is distinct from a->>'kind' or n->>'label' is distinct from a->>'term' then
   raise exception 'A glossary term''s record holds one node, the term' using errcode='23514';
  end if;
  select term into old_term from fabrik.glossary_term where record_id=new.record_id;
  if old_term is not null and old_term<>a->>'term' then
   raise exception 'A term''s name is fixed: save "%" as a new term',a->>'term' using errcode='23514';
  end if;
  if a->>'kind'='relationship' then
   foreach t in array array[a->>'from_class',a->>'to_class'] loop
    if not exists(select 1 from fabrik.glossary_term g where g.term=t and g.kind='class') then
     raise exception 'A relationship''s ends are classes, and "%" is not a class in the glossary',t using errcode='23514';
    end if;
   end loop;
  end if;
  if a->>'instance_of' is not null and not exists(select 1 from fabrik.glossary_term g where g.term=a->>'instance_of' and g.kind='class') then
   raise exception 'A term is one of a class, and "%" is not a class in the glossary',a->>'instance_of' using errcode='23514';
  end if;
  if a->>'broader' is not null then
   if not exists(select 1 from fabrik.glossary_term g where g.term=a->>'broader' and g.instance_of is not distinct from a->>'instance_of') then
    raise exception 'A broader term is one of the same class, and "%" is not a % in the glossary',a->>'broader',coalesce(a->>'instance_of','') using errcode='23514';
   end if;
   if exists(with recursive up(term,n) as (select a->>'broader',1 union all
     select g.broader,u.n+1 from up u join fabrik.glossary_term g on g.term=u.term where g.broader is not null and u.n<1000)
    select 1 from up where term=a->>'term') then
    raise exception '"%" cannot come under "%", which comes under it',a->>'term',a->>'broader' using errcode='23514';
   end if;
  end if;
  if exists(select 1 from fabrik.glossary_term g where g.broader=a->>'term' and g.instance_of is distinct from a->>'instance_of') then
   raise exception '"%" has narrower terms, so it stays one of the class they are',a->>'term' using errcode='23514';
  end if;
  insert into fabrik.glossary_term(term,kind,definition,other_names,from_class,to_class,instance_of,broader,record_id,version_id)
  values(a->>'term',a->>'kind',a->>'definition',coalesce((select array_agg(v order by v) from jsonb_array_elements_text(a->'other_names') v),'{}'),
   a->>'from_class',a->>'to_class',a->>'instance_of',a->>'broader',new.record_id,new.version_id)
  on conflict (record_id) do update set kind=excluded.kind,definition=excluded.definition,other_names=excluded.other_names,
   from_class=excluded.from_class,to_class=excluded.to_class,instance_of=excluded.instance_of,broader=excluded.broader,version_id=excluded.version_id;
  return null;
 end if;
 if n->>'type' is distinct from 'table' then raise exception 'A record kind''s record starts with its table node' using errcode='23514'; end if;
 if exists(select 1 from fabrik.dictionary_table d where d.record_id=new.record_id and d.table_name<>a->>'table')
  or exists(select 1 from fabrik.dictionary_table d where d.table_name=a->>'table' and d.record_id<>new.record_id) then
  raise exception 'A record kind''s name is fixed: save "%" as a new record kind',a->>'table' using errcode='23514';
 end if;
 if not exists(select 1 from fabrik.glossary_term g where g.term=a->>'class' and g.kind='class') then
  raise exception 'A record kind needs its glossary class, and "%" is not a class in the glossary',coalesce(a->>'class','') using errcode='23514';
 end if;
 delete from fabrik.dictionary_source where table_name=a->>'table';
 delete from fabrik.dictionary_column where table_name=a->>'table';
 insert into fabrik.dictionary_table(table_name,class_term,meaning,record_id,version_id) values(a->>'table',a->>'class',a->>'meaning',new.record_id,new.version_id)
 on conflict (record_id) do update set class_term=excluded.class_term,meaning=excluded.meaning,version_id=excluded.version_id;
 for x in select value->'attributes' from jsonb_array_elements(new.payload->'graph'->'nodes') where value->>'type'='column' loop
  insert into fabrik.dictionary_column(table_name,column_name,type,required,term,meaning,version_id)
  values(a->>'table',x->>'column',x->>'type',(x->>'required')::boolean,x->>'term',x->>'meaning',new.version_id);
 end loop;
 for x in select value->'attributes' from jsonb_array_elements(new.payload->'graph'->'nodes') where value->>'type'='source' loop
  insert into fabrik.dictionary_source(table_name,column_name,system,field,version_id)
  values(a->>'table',x->>'column',x->>'system',x->>'field',new.version_id);
 end loop;
 return null;
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.keep_reference() from public, anon, authenticated;
grant execute on function fabrik_private.keep_reference() to fabrik_owner;

-- ---- A ringfenced system's terms, fields and relations ----

-- A ringfenced system's terms, record kinds and relations stay in its own systems_<name> scope, as model records alone:
-- none goes into the glossary's, the data dictionary's or the relations' tables, which everyone reads. Only those who
-- read the scope read them, through fabrik_get_reference. A term, field or relation that joins a ringfenced system to
-- another one is saved there too, by a propose_terms job of the ringfenced system.

-- Whether a record is a model record in a systems_<name> scope.
create or replace function fabrik_private.in_ringfenced_scope(p_record uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.record r join fabrik.scope s on s.scope_id=r.scope_id
  where r.record_id=p_record and r.kind='model' and s.code like 'systems\_%')
$$;

-- The latest version of each term, record kind and relation kept in a systems_<name> scope, or in p_scope alone.
create or replace function fabrik_private.ringfenced_entries(p_scope uuid default null)
 returns table(scope_id uuid, scope text, record_id uuid, version_id uuid, src text, title text, nodes jsonb)
language sql stable security definer set search_path=pg_catalog as $$
 select s.scope_id, s.code, l.record_id, l.version_id, l.payload->>'source_version', l.title, coalesce(l.payload->'graph'->'nodes', '[]'::jsonb)
 from fabrik.scope s join fabrik.record r on r.scope_id=s.scope_id and r.kind='model' and r.deleted_at is null
 cross join lateral (select v.record_id, v.version_id, v.title, v.payload from fabrik.record_version v where v.record_id=r.record_id order by v.change_no desc limit 1) l
 where s.code like 'systems\_%' and (p_scope is null or s.scope_id=p_scope)
  and l.payload->>'source_version' in ('fabrik_save_term','fabrik_save_dictionary','fabrik_save_relation_type')
$$;

-- A term as the glossary or the scope p_scope holds it: {term, kind}, matched in any case, or null. A name no term has
-- finds the term that holds it among its other names, such as a term renamed since.
create or replace function fabrik_private.known_term(p_scope uuid, p_term text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(
  (select jsonb_build_object('term', g.term, 'kind', g.kind) from fabrik.glossary_term g where lower(g.term)=lower(btrim(coalesce(p_term,''))) limit 1),
  (select jsonb_build_object('term', e.nodes->0->'attributes'->>'term', 'kind', e.nodes->0->'attributes'->>'kind')
   from fabrik_private.ringfenced_entries(p_scope) e
   where e.src='fabrik_save_term' and lower(e.nodes->0->'attributes'->>'term')=lower(btrim(coalesce(p_term,''))) limit 1),
  (select jsonb_build_object('term', g.term, 'kind', g.kind) from fabrik.glossary_term g
   where exists (select 1 from unnest(g.other_names) o where lower(o)=lower(btrim(coalesce(p_term,'')))) order by g.term limit 1),
  (select jsonb_build_object('term', e.nodes->0->'attributes'->>'term', 'kind', e.nodes->0->'attributes'->>'kind')
   from fabrik_private.ringfenced_entries(p_scope) e
   where e.src='fabrik_save_term' and exists (select 1 from jsonb_array_elements_text(case when jsonb_typeof(e.nodes->0->'attributes'->'other_names')='array'
     then e.nodes->0->'attributes'->'other_names' else '[]'::jsonb end) o where lower(o)=lower(btrim(coalesce(p_term,''))))
   order by e.nodes->0->'attributes'->>'term' limit 1))
$$;

-- A term as the glossary or the scope p_scope names it now: one renamed since keeps its old name among its other
-- names, so a field that names the old one gives the new one. A term neither holds stays as it is.
create or replace function fabrik_private.term_now(p_scope uuid, p_term text) returns text
language sql stable security definer set search_path=pg_catalog as $$
 select case when nullif(btrim(coalesce(p_term,'')),'') is null then p_term else coalesce(fabrik_private.known_term(p_scope, p_term)->>'term', p_term) end
$$;
revoke all on function fabrik_private.term_now(uuid,text) from public, anon, authenticated;

-- The ringfenced entries the person reads, in fabrik_get_reference's shapes, each with its scope: {glossary, tables,
-- columns, sources}.
create or replace function fabrik_private.ringfenced_reference() returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 with mine as (select e.* from fabrik_private.ringfenced_entries() e where fabrik_private.can_read_record(e.record_id))
 select jsonb_build_object(
  'glossary', (select coalesce(jsonb_agg(jsonb_build_object('term', a->>'term', 'kind', a->>'kind', 'definition', a->>'definition',
     'other_names', coalesce(a->'other_names', '[]'::jsonb), 'from_class', a->>'from_class', 'to_class', a->>'to_class', 'instance_of', a->>'instance_of',
     'broader', a->>'broader', 'record_id', m.record_id, 'version_id', m.version_id, 'scope', m.scope) order by lower(a->>'term')), '[]'::jsonb)
   from mine m cross join lateral (select m.nodes->0->'attributes' a) x where m.src='fabrik_save_term'),
  'tables', (select coalesce(jsonb_agg(jsonb_build_object('table', a->>'table', 'class', a->>'class', 'meaning', a->>'meaning',
     'record_id', m.record_id, 'version_id', m.version_id, 'scope', m.scope) order by a->>'table'), '[]'::jsonb)
   from mine m cross join lateral (select m.nodes->0->'attributes' a) x where m.src='fabrik_save_dictionary'),
  'columns', (select coalesce(jsonb_agg(jsonb_build_object('table', m.nodes->0->'attributes'->>'table', 'column', n->'attributes'->>'column',
     'type', n->'attributes'->>'type', 'required', n->'attributes'->'required', 'term', fabrik_private.term_now(m.scope_id, n->'attributes'->>'term'),
     'meaning', n->'attributes'->>'meaning',
     'scope', m.scope) order by m.nodes->0->'attributes'->>'table', n->'attributes'->>'column'), '[]'::jsonb)
   from mine m cross join lateral jsonb_array_elements(m.nodes) n where m.src='fabrik_save_dictionary' and n->>'type'='column'),
  'sources', (select coalesce(jsonb_agg(jsonb_build_object('table', m.nodes->0->'attributes'->>'table', 'column', n->'attributes'->>'column',
     'system', n->'attributes'->>'system', 'field', n->'attributes'->>'field', 'scope', m.scope)
     order by m.nodes->0->'attributes'->>'table', n->'attributes'->>'column'), '[]'::jsonb)
   from mine m cross join lateral jsonb_array_elements(m.nodes) n where m.src='fabrik_save_dictionary' and n->>'type'='source'))
$$;

-- Data mapper's grant to read, add and change model records in one scope, given by its accountable administrator when
-- it has none that is live there. Run as the postgres login: this upgrade gives it in each systems_<name> scope there
-- is, and an administrator gives it with fabrik_grant_permission when making a new one.
create or replace function fabrik_private.data_mapper_grant_in(p_scope uuid) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare id uuid:=fabrik_private.data_mapper_ready(); admin uuid; previous text;
begin
 if exists (select 1 from fabrik.authorisation z where z.executor_actor_id=id and z.scope_id=p_scope and z.mode='standing_permission'
   and 'edit'=any(z.allowed_actions) and 'model'=any(z.record_kinds) and fabrik_private.authority_live(z.authorisation_id)) then
  return id;
 end if;
 select x.accountable_human_id into admin from fabrik.actor x where x.actor_id=id;
 previous:=current_setting('fabrik.provisioning_actor',true);
 perform set_config('fabrik.provisioning_actor',admin::text,true);
 perform fabrik_private.provision_grant(admin, gen_random_uuid(), id, p_scope, array['model'], null::uuid, array['read','create','edit'],
  null::timestamptz, 'Data mapper saves a ringfenced system''s terms, fields and relations in its own scope', false);
 perform set_config('fabrik.provisioning_actor',coalesce(previous,''),true);
 return id;
end $$;

-- Saves one term, record kind or relation in Data mapper's name in the systems_<name> scope of the propose_terms job
-- p_job, for the person acting as Data mapper for it in this transaction. p_what is term, dictionary or relation, and
-- p_args holds what fabrik_map_term, fabrik_map_dictionary or fabrik_map_relation_type take. A class, term or system
-- it names is one in the glossary or in that scope. Returns null for a job outside a systems_<name> scope, which saves
-- in the reference scope as before.
create or replace function fabrik_private.map_ringfenced(p_job uuid, p_what text, p_args jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare sid uuid; code text; t text; ttl text; payload jsonb; names jsonb; e jsonb; f jsonb; g jsonb; c jsonb; b jsonb; x jsonb; s jsonb;
 nodes jsonb; col text; n int:=0; rid uuid; latest jsonb; req jsonb; kind text; raw text; given jsonb:='{}';
begin
 select j.scope_id, sc.code into sid, code from fabrik_private.job j join fabrik.scope sc on sc.scope_id=j.scope_id where j.job_id=p_job;
 if code is null or code not like 'systems\_%' then return null; end if;
 if not fabrik_private.acting_for_job() or not exists (select 1 from fabrik_private.acting_as w where w.backend_pid=pg_backend_pid()
    and w.xact=txid_current_if_assigned() and w.job_id=p_job) then
  raise exception 'Data mapper saves only for the person holding a live claim on a propose_terms job: claim it again' using errcode='42501';
 end if;
 if not exists (select 1 from fabrik.authorisation z where z.executor_actor_id=fabrik_private.data_mapper_id() and z.scope_id=sid
   and z.mode='standing_permission' and 'edit'=any(z.allowed_actions) and 'model'=any(z.record_kinds) and fabrik_private.authority_live(z.authorisation_id)) then
  raise exception 'Data mapper has no grant in %: an administrator gives it read, create and edit on model records there', code using errcode='42501';
 end if;
 if p_what='term' then
  t:=btrim(coalesce(p_args->>'term','')); kind:=p_args->>'kind';
  if length(t) not between 1 and 100 then raise exception 'A term is 1 to 100 characters' using errcode='22023'; end if;
  if kind is null or kind not in ('term','class','relationship') then raise exception 'A term''s kind is term, class or relationship' using errcode='22023'; end if;
  if length(btrim(coalesce(p_args->>'definition',''))) not between 1 and 1000 then raise exception 'A definition is 1 to 1000 characters' using errcode='22023'; end if;
  select coalesce(jsonb_agg(distinct btrim(v)),'[]'::jsonb) into names
  from jsonb_array_elements_text(case when jsonb_typeof(p_args->'other_names')='array' then p_args->'other_names' else '[]'::jsonb end) v
  where btrim(v)<>'' and lower(btrim(v))<>lower(t);
  if jsonb_array_length(names)>20 then raise exception 'A term has at most 20 other names' using errcode='22023'; end if;
  if kind='relationship' then
   f:=fabrik_private.known_term(sid, p_args->>'from_class'); g:=fabrik_private.known_term(sid, p_args->>'to_class');
   if f->>'kind' is distinct from 'class' or g->>'kind' is distinct from 'class' then
    raise exception 'A relationship''s ends are classes in the glossary or in %', code using errcode='23514';
   end if;
  end if;
  if nullif(btrim(p_args->>'instance_of'),'') is not null then
   c:=fabrik_private.known_term(sid, p_args->>'instance_of');
   if c->>'kind' is distinct from 'class' then raise exception 'A term is one of a class, and "%" is not a class in the glossary or in %',btrim(p_args->>'instance_of'),code using errcode='23514'; end if;
  end if;
  if nullif(btrim(p_args->>'broader'),'') is not null then
   b:=fabrik_private.known_term(sid, p_args->>'broader');
   if b is null then raise exception '"%" is not a term in the glossary or in %',btrim(p_args->>'broader'),code using errcode='23514'; end if;
  end if;
  ttl:='Glossary: '||t;
  payload:=jsonb_build_object('model_kind','observed_current','source_version','fabrik_save_term','source_status','saved',
   'description',btrim(p_args->>'definition'),'graph',jsonb_build_object('format_version',1,'nodes',jsonb_build_array(jsonb_build_object(
    'id','term','type',kind,'label',t,'attributes',jsonb_build_object('term',t,'kind',kind,'definition',btrim(p_args->>'definition'),'other_names',names,
     'from_class',f->>'term','to_class',g->>'term','instance_of',c->>'term','broader',b->>'term'))),'edges','[]'::jsonb));
 elsif p_what='dictionary' then
  t:=btrim(coalesce(p_args->>'table',''));
  if t !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'A record kind''s name is lower case letters, digits and underscores, starting with a letter' using errcode='22023'; end if;
  if length(btrim(coalesce(p_args->>'meaning',''))) not between 1 and 1000 then raise exception 'A record kind''s meaning is 1 to 1000 characters' using errcode='22023'; end if;
  c:=fabrik_private.known_term(sid, p_args->>'class');
  if c->>'kind' is distinct from 'class' then
   raise exception 'A record kind needs its class, and "%" is not a class in the glossary or in %',coalesce(btrim(p_args->>'class'),''),code using errcode='23514';
  end if;
  if jsonb_typeof(coalesce(p_args->'columns','[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_args->'columns','[]'::jsonb))>200 then
   raise exception 'The fields are a list of at most 200' using errcode='22023';
  end if;
  nodes:=jsonb_build_array(jsonb_build_object('id','table','type','table','label',t,
   'attributes',jsonb_build_object('table',t,'class',c->>'term','meaning',btrim(p_args->>'meaning'))));
  for x in select value from jsonb_array_elements(coalesce(p_args->'columns','[]'::jsonb)) loop
   -- A field's name is kept in snake case, such as html_link for htmlLink, with the name it was given as given_as.
   raw:=btrim(coalesce(x->>'column',''));
   col:=lower(btrim(regexp_replace(regexp_replace(regexp_replace(raw,'([A-Z]+)([A-Z][a-z])','\1_\2','g'),'([a-z0-9])([A-Z])','\1_\2','g'),'[^A-Za-z0-9]+','_','g'),'_'));
   if col !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'A field''s name is letters, digits and underscores, starting with a letter: "%"',raw using errcode='22023'; end if;
   if given ? col then
    if given->>col<>raw then raise exception 'The fields "%" and "%" are both % in the dictionary: give one of them another name',given->>col,raw,col using errcode='22023'; end if;
    raise exception 'The field % is given twice',col using errcode='22023';
   end if;
   given:=given||jsonb_build_object(col,raw);
   if length(btrim(coalesce(x->>'type',''))) not between 1 and 40 then raise exception 'The field % has a type of 1 to 40 characters',col using errcode='22023'; end if;
   if jsonb_typeof(x->'required') is distinct from 'boolean' then raise exception 'The field % says whether it is required, true or false',col using errcode='22023'; end if;
   if length(btrim(coalesce(x->>'meaning',''))) not between 1 and 1000 then raise exception 'The field % has a meaning of 1 to 1000 characters',col using errcode='22023'; end if;
   e:=case when coalesce(btrim(x->>'term'),'')<>'' then fabrik_private.known_term(sid, x->>'term') end;
   if coalesce(btrim(x->>'term'),'')<>'' and e is null then
    raise exception 'The field % holds "%", which is not in the glossary or in %',col,btrim(x->>'term'),code using errcode='23514';
   end if;
   nodes:=nodes||jsonb_build_array(jsonb_build_object('id','column:'||col,'type','column','label',col,'attributes',jsonb_build_object(
    'column',col,'type',btrim(x->>'type'),'required',x->'required','term',e->>'term','meaning',btrim(x->>'meaning'))
    ||case when raw<>col then jsonb_build_object('given_as',raw) else '{}'::jsonb end));
   for s in select value from jsonb_array_elements(case when jsonb_typeof(x->'sources')='array' then x->'sources' else '[]'::jsonb end) loop
    e:=fabrik_private.known_term(sid, s->>'system');
    if e is null then raise exception 'The field % comes from "%", which is not in the glossary or in %',col,coalesce(btrim(s->>'system'),''),code using errcode='23514'; end if;
    if length(btrim(coalesce(s->>'field',''))) not between 1 and 200 then raise exception 'The field % names its field in % in 1 to 200 characters',col,e->>'term' using errcode='22023'; end if;
    n:=n+1;
    nodes:=nodes||jsonb_build_array(jsonb_build_object('id','source:'||n,'type','source','label',btrim(s->>'field'),'attributes',jsonb_build_object(
     'column',col,'system',e->>'term','field',btrim(s->>'field'))));
   end loop;
  end loop;
  ttl:='Data dictionary: '||t;
  payload:=jsonb_build_object('model_kind','observed_current','source_version','fabrik_save_dictionary','source_status','saved',
   'description',btrim(p_args->>'meaning'),'graph',jsonb_build_object('format_version',1,'nodes',nodes,'edges','[]'::jsonb));
 elsif p_what='relation' then
  t:=btrim(coalesce(p_args->>'code',''));
  if t !~ '^[a-z]+(_[a-z]+)*$' or length(t)>100 then raise exception 'A relation is lower-case words joined by underscores, such as depends_on' using errcode='22023'; end if;
  if length(btrim(coalesce(p_args->>'description',''))) not between 1 and 1000 then raise exception 'A description is 1 to 1000 characters' using errcode='22023'; end if;
  ttl:='Relation: '||t;
  payload:=jsonb_build_object('model_kind','observed_current','source_version','fabrik_save_relation_type','source_status','saved',
   'description',btrim(p_args->>'description'),'graph',jsonb_build_object('format_version',1,'nodes',jsonb_build_array(jsonb_build_object(
    'id','relation','type','relation_type','label',t,'attributes',jsonb_build_object('code',t,'description',btrim(p_args->>'description')))),'edges','[]'::jsonb));
 else
  raise exception 'Data mapper saves a term, a dictionary entry or a relation' using errcode='22023';
 end if;
 select e2.record_id into rid from fabrik_private.ringfenced_entries(sid) e2 where lower(e2.title)=lower(ttl) order by e2.record_id limit 1;
 if rid is null then
  req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',gen_random_uuid(),'scope_id',sid,'kind','model',
   'expected_previous_version_id',null,'title',ttl,'reason',p_args->>'reason','payload',payload,'links','[]'::jsonb);
  return fabrik_task.save(req,array['create'],false);
 end if;
 latest:=fabrik_task.latest(rid);
 req:=jsonb_build_object('request_id',gen_random_uuid(),'record_id',rid,'scope_id',sid,'kind','model',
  'expected_previous_version_id',latest->'version'->'version_id','title',ttl,'reason',p_args->>'reason','payload',payload,
  'links',fabrik_task.request_links(latest));
 return fabrik_task.save(req,array['edit'],false);
end $$;
revoke all on function fabrik_private.in_ringfenced_scope(uuid), fabrik_private.ringfenced_entries(uuid), fabrik_private.known_term(uuid,text),
 fabrik_private.ringfenced_reference(), fabrik_private.data_mapper_grant_in(uuid), fabrik_private.map_ringfenced(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function fabrik_private.in_ringfenced_scope(uuid) to fabrik_writer;
grant execute on function fabrik_private.ringfenced_reference(), fabrik_private.map_ringfenced(uuid,text,jsonb) to fabrik_reader;

grant create on schema fabrik_task, fabrik to fabrik_reader;
set role fabrik_reader;
-- map_ringfenced, for fabrik_map_term, fabrik_map_dictionary and fabrik_map_relation_type, which run as the person.
create or replace function fabrik_task.map_ringfenced(p_job uuid, p_what text, p_args jsonb) returns jsonb
language sql volatile security definer set search_path=pg_catalog as $$ select fabrik_private.map_ringfenced(p_job, p_what, p_args) $$;

-- The glossary or the data dictionary, as before, with the entries of each ringfenced system whose scope the person
-- reads, each with its scope. A person who doesn't read a systems_<name> scope sees none of its terms or fields.
create or replace function fabrik.fabrik_get_reference(p_part text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare rf jsonb;
begin
 perform fabrik_private.read_actor();
 if p_part is null or p_part not in ('glossary','dictionary') then
  raise exception 'Name the glossary or the dictionary' using errcode='22023';
 end if;
 if not fabrik_private.can_read_scope(fabrik_private.reference_scope()) then raise exception 'Scope or record unavailable' using errcode='42501'; end if;
 rf:=fabrik_private.ringfenced_reference();
 if p_part='glossary' then
  return jsonb_build_object('part','glossary','rows',(select coalesce(jsonb_agg(jsonb_build_object('term',term,'kind',kind,'definition',definition,
    'other_names',to_jsonb(other_names),'from_class',from_class,'to_class',to_class,'instance_of',instance_of,'broader',broader,
    'record_id',record_id,'version_id',version_id)
    order by lower(term)),'[]'::jsonb) from fabrik.glossary_term)||(rf->'glossary'));
 end if;
 return jsonb_build_object('part','dictionary',
  'tables',(select coalesce(jsonb_agg(jsonb_build_object('table',table_name,'class',class_term,'meaning',meaning,'record_id',record_id,'version_id',version_id)
    order by table_name),'[]'::jsonb) from fabrik.dictionary_table)||(rf->'tables'),
  'columns',(select coalesce(jsonb_agg(jsonb_build_object('table',table_name,'column',column_name,'type',type,'required',required,'term',term,'meaning',meaning)
    order by table_name,column_name),'[]'::jsonb) from fabrik.dictionary_column)||(rf->'columns'),
  'sources',(select coalesce(jsonb_agg(jsonb_build_object('table',table_name,'column',column_name,'system',system,'field',field)
    order by table_name,column_name,system),'[]'::jsonb) from fabrik.dictionary_source)||(rf->'sources'));
end $$;
reset role;
revoke create on schema fabrik_task, fabrik from fabrik_reader;
revoke all on function fabrik_task.map_ringfenced(uuid,text,jsonb) from public, anon;
grant execute on function fabrik_task.map_ringfenced(uuid,text,jsonb) to authenticated;

-- ---- Sources ----

-- Every source: the latest version of each model record titled "Source: <name>" in the systems scope or a
-- systems_<name> scope, with its name, its scope and its payload's properties: name, system, via and objects.
create or replace function fabrik_private.sources() returns table(source text, record_id uuid, scope_id uuid, scope text, title text, detail jsonb)
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(nullif(lower(btrim(l.payload->'properties'->>'name')),''), lower(btrim(substr(l.title, 9)))), l.record_id, s.scope_id, s.code, l.title,
  coalesce(l.payload->'properties', '{}'::jsonb)
 from fabrik.scope s join fabrik.record r on r.scope_id=s.scope_id and r.kind='model' and r.deleted_at is null
 cross join lateral (select v.title, v.payload, v.record_id from fabrik.record_version v where v.record_id=r.record_id order by v.change_no desc limit 1) l
 where s.enabled and (s.code='systems' or s.code like 'systems\_%') and l.title like 'Source: %'
$$;

-- One source, by its name, or null when no record or more than one holds that name. A second record with a source's
-- name, in any scope, makes the name stand for neither until one is renamed, so it never takes the first one's place.
create or replace function fabrik_private.source_of(p_source text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select case when count(*)=1 then (array_agg(jsonb_build_object('source', s.source, 'record_id', s.record_id, 'scope_id', s.scope_id,
  'scope', s.scope, 'title', s.title, 'detail', s.detail)))[1] end
 from fabrik_private.sources() s where s.source=lower(btrim(coalesce(p_source,'')))
$$;

-- Whether an object's api is one source-pull calls: an https:// address with nothing before its host, and the key sent
-- as a bearer token, in a header that isn't one the request itself needs, or as a query parameter.
create or replace function fabrik_private.api_holds(p jsonb) returns boolean
language sql immutable set search_path=pg_catalog as $$
 select coalesce(jsonb_typeof(p)='object'
  and coalesce(p->>'url','') ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[^[:space:]#]*)?$'
  and coalesce(p->>'auth','bearer') ~ '^(bearer|header:[A-Za-z][A-Za-z0-9-]{0,63}|query:[A-Za-z_][A-Za-z0-9_.-]{0,63})$'
  and lower(coalesce(p->>'auth','bearer')) not in ('header:host','header:cookie','header:content-length','header:content-type',
   'header:transfer-encoding','header:connection','header:proxy-authorization')
  and coalesce(p->>'cursor_param','cursor') ~ '^[A-Za-z_][A-Za-z0-9_.-]{0,63}$', false)
$$;

-- A source as a person reads it: where its copies are, its objects and whether its hosted pulls are on. An object whose
-- history a hosted pull brought in whole shows history_done true, as one a session's pull marked in the record does.
create or replace function fabrik_private.source_json(p_source text, p_scope text, p_record uuid, p_detail jsonb) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('source', p_source, 'system', coalesce(p_detail->>'system', p_source), 'via', p_detail->>'via',
  'account', nullif(btrim(p_detail->>'account'), ''), 'scope', p_scope, 'bucket', p_scope, 'folder', 'sources/'||p_source||'/', 'record_id', p_record,
  'ringfenced', p_scope<>'systems', 'hosted', coalesce((select h.hosted from fabrik_private.source_hosted h where h.source=p_source), false),
  'objects', case when jsonb_typeof(p_detail->'objects')='array' then (select coalesce(jsonb_agg(case when jsonb_typeof(o)='object'
     and o->>'name'=any(coalesce((select h.history_done from fabrik_private.source_hosted h where h.source=p_source), '{}'))
    then o||'{"history_done": true}'::jsonb else o end order by n), '[]'::jsonb) from jsonb_array_elements(p_detail->'objects') with ordinality x(o, n))
   else coalesce(p_detail->'objects', '[]'::jsonb) end,
  'last_copy', (select max(o->>'last_copy') from jsonb_array_elements(case when jsonb_typeof(p_detail->'objects')='array' then p_detail->'objects' else '[]'::jsonb end) o))
$$;
revoke all on function fabrik_private.sources(), fabrik_private.source_of(text), fabrik_private.source_json(text,text,uuid,jsonb),
 fabrik_private.api_holds(jsonb) from public, anon, authenticated;

-- The sources in the scopes the person reads.
create or replace function fabrik.fabrik_list_sources() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare readable text[];
begin
 perform fabrik_private.read_actor();
 readable:=array(select fabrik_storage.usable_buckets('read'));
 return jsonb_build_object('items', coalesce((select jsonb_agg(fabrik_private.source_json(s.source, s.scope, s.record_id, s.detail) order by s.source)
  from fabrik_private.sources() s where s.scope=any(readable)), '[]'::jsonb));
end $$;

-- Whether the person may read a source's copies, and where they are: its bucket and folder, its objects, and the date
-- of its last copy. A person who may not read its scope is refused, and the refusal logged, before any file is opened.
create or replace function fabrik.fabrik_query_scope(p_source text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare s jsonb;
begin
 perform fabrik_private.read_actor();
 s:=fabrik_private.source_of(p_source);
 if s is null or not ((s->>'scope')=any(array(select fabrik_storage.usable_buckets('read')))) then
  return fabrik_private.log_refusal('fabrik_query_scope', 'Refused: no source by that name is in a scope you may read', s->>'scope', 'model', null);
 end if;
 return fabrik_private.source_json(s->>'source', s->>'scope', (s->>'record_id')::uuid, s->'detail');
end $$;

-- The lane each kind of source job runs in.
create or replace function fabrik_private.source_job_lane(p_kind text) returns text
language sql immutable set search_path=pg_catalog as $$
 select case when p_kind in ('pull','propose_terms','match_judge','review','query','attachments') then 'session'
  when p_kind in ('profile','match','drift') then 'device' when p_kind='index_copy' then 'hosted' end
$$;

-- Queues a job for a source: pull, propose_terms, match_judge, review, query and attachments in a session; profile,
-- match and drift on a person's computer; and index_copy in source-pull. Only a person who may open and change files in
-- the source's scope queues one. A pull, profile, propose_terms or drift job for an object that already waits is not
-- queued twice, nor an index_copy job for a copy, nor an attachments job for a source. A pull is always a session's:
-- only the schedule queues a hosted pull, for a source whose hosted pulls are on. An index_copy job names one copy of
-- the source, a Parquet file under sources/<source>/<object>/ in the source's scope, and is queued with that scope's
-- bucket whatever the payload says. An attachments job takes the source and how many days back, 1 to 365, 90 when left
-- out.
create or replace function fabrik.fabrik_add_source_job(p_source text, p_kind text, p_payload jsonb default '{}'::jsonb, p_object text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s jsonb; lane text:=fabrik_private.source_job_lane(p_kind); id uuid; dedupe text; field text; kept jsonb; dropped integer:=0;
begin
 perform fabrik_private.current_actor();
 if lane is null then
  raise exception 'A source''s job is pull, profile, propose_terms, match, match_judge, review, drift, query, index_copy or attachments' using errcode='22023';
 end if;
 if p_payload is not null and jsonb_typeof(p_payload)<>'object' then raise exception 'A job''s payload is a JSON object' using errcode='22023'; end if;
 if pg_column_size(p_payload)>262144 then raise exception 'A job''s payload is 256 KB at most' using errcode='22023'; end if;
 s:=fabrik_private.source_of(p_source);
 if s is null or not ((s->>'scope')=any(fabrik_private.embedding_buckets())) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: no source by that name is in a scope where you may change files', s->>'scope', 'model', null);
 end if;
 -- A match job queued with no objects compares those a match job queued by itself would: each object in the source's
 -- scope with a field for a name, an email address or a phone number.
 if p_kind='match' and not coalesce(p_payload ? 'objects', false) then
  kept:=fabrik_private.match_objects((s->>'scope_id')::uuid);
  if jsonb_array_length(kept)<2 then
   raise exception 'Nothing in % to match yet. A match needs two objects with a field for a name, an email address or a phone number', s->>'scope'
    using errcode='22023';
  end if;
  p_payload:=coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('objects', kept);
  kept:=null;
 end if;
 -- A match job's objects and a match_judge job's pairs may name other sources: each must be in a scope where the person
 -- may change files too, so nobody queues work that reads, or carries rows from, a scope that isn't theirs.
 if exists (select 1 from (
   select o->>'source' as n from jsonb_array_elements(case when jsonb_typeof(p_payload->'objects')='array' then p_payload->'objects' else '[]'::jsonb end) o
   union all
   select p->side->>'source' from jsonb_array_elements(case when jsonb_typeof(p_payload->'pairs')='array' then p_payload->'pairs' else '[]'::jsonb end) p
    cross join (values ('a'), ('b')) v(side)) x
  where not coalesce((fabrik_private.source_of(x.n)->>'scope')=any(fabrik_private.embedding_buckets()), false)) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: the job names a source in a scope where you may not change files', s->>'scope', 'model', null);
 end if;
 -- A match_judge or review job carries the rows of the records it names, and anyone who may change files in its scope
 -- may claim it. So each record it names is in a source of the job's own scope, and no row of a ringfenced scope goes
 -- into a job in a wider one.
 field:=case p_kind when 'match_judge' then 'pairs' when 'review' then 'items' end;
 if field is not null and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p_payload->field)='array' then p_payload->field else '[]'::jsonb end) p
   cross join (values ('a'), ('b')) v(side)
  where jsonb_typeof(p->side)='object' and (fabrik_private.source_of(p->side->>'source')->>'scope') is distinct from (s->>'scope')) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: a match_judge or review job names only records of sources in its own scope', s->>'scope', 'model', null);
 end if;
 -- A pair a person split, or one already joined, goes to no match_judge or review job, so no later run asks about it again.
 if field is not null and jsonb_typeof(p_payload->field)='array' then
  select coalesce(jsonb_agg(p.value order by p.n) filter (where not fabrik_private.pair_settled(p.value)), '[]'::jsonb),
   count(*) filter (where fabrik_private.pair_settled(p.value))
  into kept, dropped from jsonb_array_elements(p_payload->field) with ordinality p(value, n);
  if dropped>0 then
   if jsonb_array_length(kept)=0 then
    return jsonb_build_object('job_id', null, 'lane', lane, 'kind', p_kind, 'scope', s->>'scope', 'dropped', dropped);
   end if;
   p_payload:=p_payload||jsonb_build_object(field, kept);
  end if;
 end if;
 if p_kind in ('pull','profile','propose_terms','drift') then
  dedupe:=p_kind||':'||(s->>'source')||':'||coalesce(nullif(btrim(p_object),''),'*');
 end if;
 -- An index_copy job reads a copy that is there, of this source, in its own scope; source-pull downloads the bucket and
 -- name the payload gives, so both are set here.
 if p_kind='index_copy' then
  field:=coalesce(p_payload->>'name', '');
  if field !~ ('^sources/'||(s->>'source')||'/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}/[^[:cntrl:]]+\.[Pp][Aa][Rr][Qq][Uu][Ee][Tt]$')
   or field ~ '(^|/)\.\.?(/|$)' or split_part(field, '/', 3)='attachments' then
   raise exception 'An index_copy job names a Parquet copy of %, under sources/%/<object>/', s->>'source', s->>'source' using errcode='22023';
  end if;
  if jsonb_typeof(coalesce(p_payload->'history', 'true'::jsonb))<>'boolean' then raise exception 'An index_copy job''s history is true or false' using errcode='22023'; end if;
  if nullif(btrim(p_object),'') is not null and btrim(p_object)<>split_part(field, '/', 3) then
   raise exception 'An index_copy job''s object is the folder its copy is in' using errcode='22023';
  end if;
  select o.id::text into dedupe from storage.objects o where o.bucket_id=s->>'scope' and o.name=field;
  if dedupe is null then raise exception 'No copy is stored at % in %', field, s->>'scope' using errcode='22023'; end if;
  dedupe:='index_copy:'||dedupe;
  p_object:=split_part(field, '/', 3);
  p_payload:=jsonb_build_object('bucket', s->>'scope', 'name', field, 'history', coalesce(p_payload->'history', 'true'::jsonb));
 end if;
 if p_kind='attachments' then
  if (case coalesce(jsonb_typeof(p_payload->'days'), 'null') when 'null' then false
    when 'number' then (p_payload->>'days')::numeric not between 1 and 365 or (p_payload->>'days')::numeric<>trunc((p_payload->>'days')::numeric)
    else true end) then
   raise exception 'An attachments job''s days is a whole number from 1 to 365' using errcode='22023';
  end if;
  dedupe:='attachments:'||(s->>'source');
  p_object:=null;
  p_payload:=jsonb_build_object('days', coalesce((p_payload->>'days')::integer, 90));
 end if;
 id:=fabrik_private.enqueue_job(lane, p_kind, s->>'scope',
  coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('source', s->>'source')||case when nullif(btrim(p_object),'') is not null then jsonb_build_object('object', btrim(p_object)) else '{}'::jsonb end,
  case p_kind when 'pull' then 5 when 'review' then 3 when 'query' then 2 else 6 end, dedupe);
 return jsonb_build_object('job_id', id, 'lane', lane, 'kind', p_kind, 'scope', s->>'scope')||case when dropped>0 then jsonb_build_object('dropped', dropped) else '{}'::jsonb end;
end $$;

-- The fields of one record kind of the data dictionary, as the reference scope or the systems_<name> scope p_scope
-- holds it: each field's name, its term as the glossary names it now, and its name in the source: the one its sources
-- give, or else the name it was given as, when it was kept in snake case.
create or replace function fabrik_private.dictionary_fields(p_scope uuid, p_table text)
 returns table(column_name text, term text, field text)
language sql stable security definer set search_path=pg_catalog as $$
 select c.column_name, fabrik_private.term_now(p_scope, c.term), coalesce(
  (select d.field from fabrik.dictionary_source d where d.table_name=c.table_name and d.column_name=c.column_name order by d.system limit 1),
  (select n->'attributes'->>'given_as' from fabrik.record_version v cross join lateral jsonb_array_elements(v.payload->'graph'->'nodes') n
   where v.version_id=c.version_id and n->>'id'='column:'||c.column_name))
 from fabrik.dictionary_column c where c.table_name=p_table
 union all
 select n->'attributes'->>'column', fabrik_private.term_now(p_scope, n->'attributes'->>'term'), coalesce(
  (select x->'attributes'->>'field' from jsonb_array_elements(e.nodes) x
   where x->>'type'='source' and x->'attributes'->>'column'=n->'attributes'->>'column' order by x->'attributes'->>'system' limit 1),
  n->'attributes'->>'given_as')
 from fabrik_private.ringfenced_entries(p_scope) e cross join lateral jsonb_array_elements(e.nodes) n
 where e.src='fabrik_save_dictionary' and e.nodes->0->'attributes'->>'table'=p_table and n->>'type'='column'
$$;

-- The objects a match job in the scope p_scope compares, from the sources in that scope alone, so a job names no object
-- or field of a scope its claimants may not read: each object whose record kind in the data dictionary, named
-- <source>_<object>, has a field for a name, an email address or a phone number. A name two sources share stands for
-- neither. Each is {source, object, key, fields}, fields giving each of those fields' names in the source.
create or replace function fabrik_private.match_objects(p_scope uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(jsonb_build_object('source', x.source, 'object', x.object, 'key', x.key, 'fields', x.fields) order by x.source, x.object), '[]'::jsonb)
 from (
  select s.source, o->>'name' as object, o->>'key' as key,
   (select jsonb_object_agg(r.role, r.field) from (
     select distinct on (v.role) v.role, coalesce(f.field, f.column_name) as field
     from fabrik_private.dictionary_fields(s.scope_id,
       lower(btrim(regexp_replace(regexp_replace(regexp_replace(s.source||'_'||(o->>'name'),'([A-Z]+)([A-Z][a-z])','\1_\2','g'),'([a-z0-9])([A-Z])','\1_\2','g'),'[^A-Za-z0-9]+','_','g'),'_'))) f
     cross join lateral (select case
       when lower(coalesce(f.term,'')||' '||f.column_name) ~ '(^|[^a-z])e[-_ ]?mail' then 'email'
       when lower(coalesce(f.term,'')||' '||f.column_name) ~ '(^|[^a-z])(phone|mobile|telephone)([^a-z]|$)' then 'phone'
       when lower(f.column_name) ~ '^(full_|display_|contact_|customer_|supplier_|person_)?name$'
         or lower(coalesce(f.term,'')) ~ '^(full |display |contact |customer |supplier |person )?name$' then 'name' end as role) v
     where v.role is not null order by v.role, f.column_name) r) as fields
  from fabrik_private.sources() s
  cross join lateral jsonb_array_elements(case when jsonb_typeof(s.detail->'objects')='array' then s.detail->'objects' else '[]'::jsonb end) o
  where s.scope_id=p_scope and coalesce(o->>'name','')<>'' and coalesce(o->>'key','')<>''
   and fabrik_private.source_of(s.source) is not null) x
 where x.fields is not null
$$;

-- Queues a match job by itself when Data mapper finishes the terms of an object the match job compares, so long as
-- there is another object in the same scope to compare it with. A match across scopes is queued by a person. One match
-- job queued this way waits at a time in a scope: a later one takes the waiting job's place, with the objects as they
-- are now. While one runs, it compares the objects as they were when it was queued, so another waits after it.
create or replace function fabrik_private.queue_match(j fabrik_private.job) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare objs jsonb:=fabrik_private.match_objects(j.scope_id); code text; id uuid; p jsonb;
begin
 if jsonb_array_length(objs)<2 or not exists (select 1 from jsonb_array_elements(objs) o where o->>'source'=j.payload->>'source'
   and (j.payload->>'object' is null or o->>'object'=j.payload->>'object')) then
  return null;
 end if;
 select s.code into code from fabrik.scope s where s.scope_id=j.scope_id;
 p:=jsonb_build_object('source', j.payload->>'source', 'objects', objs, 'after', j.job_id);
 select x.job_id into id from fabrik_private.job x where x.dedupe_key in ('match:'||code, 'match:'||code||':next') and x.state='waiting'
 order by x.created_at limit 1 for update;
 if id is not null then
  update fabrik_private.job set payload=p where job_id=id;
  return id;
 end if;
 return fabrik_private.enqueue_job('device', 'match', code, p, 6, case when exists (select 1 from fabrik_private.job x
  where x.dedupe_key='match:'||code and x.state='claimed') then 'match:'||code||':next' else 'match:'||code end);
end $$;
revoke all on function fabrik_private.dictionary_fields(uuid,text), fabrik_private.match_objects(uuid), fabrik_private.queue_match(fabrik_private.job)
 from public, anon, authenticated;

-- Switches a source's hosted pulls on or off. Administrators only. On needs the source's key in the Vault, kept with the
-- sources card, as source_key_<name>, and an api on each object to pull that api_holds passes. On keeps the source's
-- record and its objects' api as they are now, and source-pull calls those alone. The pull kind's hosted function is on
-- while any source's hosted pulls are.
create or replace function fabrik.fabrik_set_source_hosted(p_source text, p_on boolean) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; s jsonb; src text; api jsonb:='{}'::jsonb; ok boolean;
begin
 a:=fabrik_private.current_actor();
 if a.authority_class<>'administrator' then
  return fabrik_private.log_refusal('fabrik_set_source_hosted', 'Refused: only an administrator switches hosted pulls on or off', null, null, null);
 end if;
 s:=fabrik_private.source_of(p_source);
 if s is null and (select count(*) from fabrik_private.sources() x where x.source=lower(btrim(coalesce(p_source,''))))>1 then
  raise exception 'Two sources are named %: rename one first', p_source using errcode='22023';
 end if;
 if s is null then raise exception 'No source is named %', p_source using errcode='22023'; end if;
 src:=s->>'source';
 if coalesce(p_on,false) then
  if not exists (select 1 from vault.decrypted_secrets where name='source_key_'||src) then
   raise exception 'Keep the system''s API key on the sources card first' using errcode='55000';
  end if;
  select coalesce(jsonb_object_agg(o->>'name', o->'api'), '{}'::jsonb), coalesce(bool_and(fabrik_private.api_holds(o->'api') and o->>'name' ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'), false) into api, ok
  from jsonb_array_elements(case when jsonb_typeof(s->'detail'->'objects')='array' then s->'detail'->'objects' else '[]'::jsonb end) o
  where o ? 'api' and coalesce(btrim(o->>'name'),'')<>'';
  if api='{}'::jsonb then raise exception 'No object of % has an api to pull', src using errcode='22023'; end if;
  if not ok then
   raise exception 'Each api of % is an https:// address, with auth bearer, header:<name> or query:<name>, on an object named with letters, digits, _ . and - alone', src using errcode='22023';
  end if;
 end if;
 insert into fabrik_private.source_hosted(source, hosted, changed_by, record_id, api)
 values (src, coalesce(p_on,false), a.actor_id, case when coalesce(p_on,false) then (s->>'record_id')::uuid end, api)
 on conflict (source) do update set hosted=excluded.hosted, changed_by=excluded.changed_by, changed_at=clock_timestamp(),
  record_id=case when excluded.hosted then excluded.record_id else fabrik_private.source_hosted.record_id end,
  api=case when excluded.hosted then excluded.api else fabrik_private.source_hosted.api end;
 update fabrik_private.job_settings set hosted_on=exists(select 1 from fabrik_private.source_hosted h where h.hosted), changed_at=clock_timestamp()
 where kind='pull';
 if not coalesce(p_on,false) then
  update fabrik_private.job set state='done', finished_at=clock_timestamp(), result=jsonb_build_object('closed_by','fabrik','reason','Hosted pulls were switched off')
  where kind='pull' and lane='hosted' and state='waiting' and payload->>'source'=src;
 end if;
 return jsonb_build_object('source', src, 'hosted', coalesce(p_on,false));
end $$;

-- ---- Matches ----

-- A source key as JSON: {source, object, key}, each trimmed, or an error.
create or replace function fabrik_private.source_key(p jsonb) returns jsonb
language plpgsql immutable set search_path=pg_catalog as $$
begin
 if p is null or jsonb_typeof(p)<>'object' or coalesce(btrim(p->>'source'),'')='' or coalesce(btrim(p->>'object'),'')='' or coalesce(p->>'key','')='' then
  raise exception 'A source key names its source, object and key' using errcode='22023';
 end if;
 return jsonb_build_object('source', lower(btrim(p->>'source')), 'object', btrim(p->>'object'), 'key', p->>'key');
end $$;

-- Whether a person split the two keys, and the ban still holds.
create or replace function fabrik_private.banned(a jsonb, b jsonb) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik_private.not_same n
  where n.lifted_at is null and ((n.a_source, n.a_object, n.a_key, n.b_source, n.b_object, n.b_key)
   = (a->>'source', a->>'object', a->>'key', b->>'source', b->>'object', b->>'key')
   or (n.a_source, n.a_object, n.a_key, n.b_source, n.b_object, n.b_key)
   = (b->>'source', b->>'object', b->>'key', a->>'source', a->>'object', a->>'key')))
$$;

-- The live row of one source key, or null.
create or replace function fabrik_private.same_as_row(k jsonb) returns fabrik_private.same_as
language sql stable security definer set search_path=pg_catalog as $$
 select * from fabrik_private.same_as where source=k->>'source' and object=k->>'object' and key=k->>'key' and ended_at is null
$$;

-- The label Data mapper gave a source key: from its latest row, ended or not, or else from the latest match_judge or
-- review job that names it. Null when neither gives one.
create or replace function fabrik_private.key_label(k jsonb) returns text
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(
  (select m.label from fabrik_private.same_as m where m.source=k->>'source' and m.object=k->>'object' and m.key=k->>'key' and m.label is not null
   order by m.saved_at desc limit 1),
  (select nullif(btrim(p->v.side->>'label'),'') from fabrik_private.job j
   cross join lateral jsonb_array_elements(case when jsonb_typeof(j.payload->(case j.kind when 'review' then 'items' else 'pairs' end))='array'
    then j.payload->(case j.kind when 'review' then 'items' else 'pairs' end) else '[]'::jsonb end) p
   cross join (values ('a'), ('b')) v(side)
   where j.kind in ('match_judge','review') and jsonb_typeof(p->v.side)='object' and lower(btrim(p->v.side->>'source'))=k->>'source'
    and btrim(p->v.side->>'object')=k->>'object' and p->v.side->>'key'=k->>'key' and nullif(btrim(p->v.side->>'label'),'') is not null
   order by j.created_at desc limit 1))
$$;

-- Puts the key k in the entity p_entity: ends its live row, if it has one, and adds a row for it in p_entity, saved by
-- p_by, confirmed by p_confirmed, with the confidence and the reason. A key already in the entity is left as it is
-- unless p_replace. Returns whether it added a row.
create or replace function fabrik_private.join_entity(k jsonb, p_entity uuid, p_confidence numeric, p_reason jsonb, p_by uuid,
 p_confirmed uuid, p_replace boolean default false) returns boolean
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare r fabrik_private.same_as; s jsonb;
begin
 s:=fabrik_private.source_of(k->>'source');
 if s is null then raise exception 'No source is named %', k->>'source' using errcode='22023'; end if;
 r:=fabrik_private.same_as_row(k);
 if r.same_as_id is not null and r.entity_id=p_entity and not p_replace then return false; end if;
 if r.same_as_id is not null then
  update fabrik_private.same_as set ended_at=clock_timestamp(), ended_by=p_by where same_as_id=r.same_as_id;
 end if;
 insert into fabrik_private.same_as(scope_id, source, object, key, entity_id, label, match_values, confidence, reason, saved_by, confirmed_by)
 values ((s->>'scope_id')::uuid, k->>'source', k->>'object', k->>'key', p_entity, coalesce(nullif(btrim(k->>'label'),''), r.label, fabrik_private.key_label(k)),
  coalesce(nullif(array(select lower(btrim(v)) from jsonb_array_elements_text(case when jsonb_typeof(k->'values')='array' then k->'values' else '[]'::jsonb end) v
   where btrim(v)<>'' limit 20), '{}'), r.match_values, '{}'), p_confidence, p_reason, p_by, p_confirmed);
 return true;
end $$;

-- Moves every key of the entity p_from into p_to, each as a new row with its own confidence and reason, saved by p_by,
-- so a match that joins two entities leaves one.
create or replace function fabrik_private.merge_entity(p_from uuid, p_to uuid, p_by uuid) returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer;
begin
 if p_from=p_to then return 0; end if;
 with ended as (update fabrik_private.same_as set ended_at=clock_timestamp(), ended_by=p_by where entity_id=p_from and ended_at is null returning *)
 insert into fabrik_private.same_as(scope_id, source, object, key, entity_id, label, match_values, confidence, reason, saved_by, confirmed_by)
 select e.scope_id, e.source, e.object, e.key, p_to, e.label, e.match_values, e.confidence, e.reason, p_by, e.confirmed_by from ended e;
 get diagnostics n=row_count;
 return n;
end $$;

-- Whether any key of entity p_a is banned from any key of entity p_b, or a key k from any key of entity p_b.
create or replace function fabrik_private.entities_banned(p_a uuid, p_b uuid, k jsonb default null) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik_private.same_as x join fabrik_private.same_as y on y.entity_id=p_b and y.ended_at is null
  where ((p_a is not null and x.entity_id=p_a and x.ended_at is null) or (p_a is null and x.same_as_id is null))
   and fabrik_private.banned(jsonb_build_object('source', x.source, 'object', x.object, 'key', x.key), jsonb_build_object('source', y.source, 'object', y.object, 'key', y.key)))
 or (k is not null and exists(select 1 from fabrik_private.same_as y where y.entity_id=p_b and y.ended_at is null
   and fabrik_private.banned(k, jsonb_build_object('source', y.source, 'object', y.object, 'key', y.key))))
$$;

-- Whether a pair {a, b} of source keys is settled: a person split it, or its entities hold a split pair, or the two are
-- one entity already. A pair that doesn't name two keys is not.
create or replace function fabrik_private.pair_settled(p jsonb) returns boolean
language plpgsql stable security definer set search_path=pg_catalog as $$
declare ka jsonb; kb jsonb; ra fabrik_private.same_as; rb fabrik_private.same_as;
begin
 if jsonb_typeof(p->'a') is distinct from 'object' or jsonb_typeof(p->'b') is distinct from 'object' then return false; end if;
 begin
  ka:=fabrik_private.source_key(p->'a'); kb:=fabrik_private.source_key(p->'b');
 exception when invalid_parameter_value then return false;
 end;
 if fabrik_private.banned(ka, kb) then return true; end if;
 ra:=fabrik_private.same_as_row(ka); rb:=fabrik_private.same_as_row(kb);
 return coalesce((ra.same_as_id is not null and rb.same_as_id is not null and (ra.entity_id=rb.entity_id or fabrik_private.entities_banned(ra.entity_id, rb.entity_id)))
  or (ra.same_as_id is not null and rb.same_as_id is null and fabrik_private.entities_banned(null, ra.entity_id, kb))
  or (rb.same_as_id is not null and ra.same_as_id is null and fabrik_private.entities_banned(null, rb.entity_id, ka)), false);
end $$;

-- Keeps a batch of matches from the claimant of a live match or match_judge job, in Data mapper's name. p_matches is
-- [{a: {source, object, key, label, values}, b: {...}, confidence, reason}]: confidence 0.9 or above, and a reason with
-- its rule, such as {"rule": "email", "values": ["j@smith.co"]}. A match without a reason, or below 0.9, refuses the
-- batch. A pair a person split is skipped. Both sources must be in scopes where the claimant may change files.
create or replace function fabrik.fabrik_save_matches(p_job uuid, p_matches jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; j fabrik_private.job; m jsonb; ka jsonb; kb jsonb; ra fabrik_private.same_as; rb fabrik_private.same_as;
 dm uuid; e uuid; c numeric; mine text[]; saved integer:=0; already integer:=0; banned integer:=0; code text;
begin
 a:=fabrik_private.current_actor();
 select * into j from fabrik_private.job where job_id=p_job for update;
 select s.code into code from fabrik.scope s where s.scope_id=j.scope_id;
 if j.job_id is null or j.kind not in ('match','match_judge') or j.state<>'claimed' or j.claimed_by is distinct from a.actor_id
    or not fabrik_private.job_claim_holds(j.claimed_at) then
  return fabrik_private.log_refusal('fabrik_save_matches',
   'Refused: matches are saved only by the person holding a live claim on a match or match_judge job', code, null, null);
 end if;
 if p_matches is null or jsonb_typeof(p_matches)<>'array' or jsonb_array_length(p_matches)>500 then
  raise exception 'The matches are a list of at most 500' using errcode='22023';
 end if;
 mine:=fabrik_private.embedding_buckets();
 dm:=fabrik_private.data_mapper_ready();
 for m in select value from jsonb_array_elements(p_matches) loop
  if jsonb_typeof(m->'reason') is distinct from 'object' or jsonb_typeof(m->'reason'->'rule') is distinct from 'string' or btrim(m->'reason'->>'rule')='' then
   raise exception 'Every match carries its reason, with the rule it was made by' using errcode='23514';
  end if;
  c:=(m->>'confidence')::numeric;
  if c is null or c<0.9 or c>1 then
   raise exception 'A match is saved at 0.9 confidence or above: give one below to match_judge' using errcode='22023';
  end if;
  ka:=fabrik_private.source_key(m->'a')||jsonb_build_object('label', m->'a'->'label', 'values', m->'a'->'values');
  kb:=fabrik_private.source_key(m->'b')||jsonb_build_object('label', m->'b'->'label', 'values', m->'b'->'values');
  if not coalesce((fabrik_private.source_of(ka->>'source')->>'scope')=any(mine), false)
     or not coalesce((fabrik_private.source_of(kb->>'source')->>'scope')=any(mine), false) then
   return fabrik_private.log_refusal('fabrik_save_matches', 'Refused: a match names a source in a scope where you may not change files', code, null, null);
  end if;
  if fabrik_private.banned(ka, kb) then banned:=banned+1; continue; end if;
  ra:=fabrik_private.same_as_row(ka); rb:=fabrik_private.same_as_row(kb);
  if ra.same_as_id is not null and rb.same_as_id is not null and ra.entity_id=rb.entity_id then already:=already+1; continue; end if;
  -- A pair whose entities hold a split pair stays apart, and so do two entities a person placed.
  if (ra.same_as_id is not null and rb.same_as_id is not null and (fabrik_private.entities_banned(ra.entity_id, rb.entity_id)
      or (ra.confirmed_by is not null and rb.confirmed_by is not null)))
     or (ra.same_as_id is not null and rb.same_as_id is null and fabrik_private.entities_banned(null, ra.entity_id, kb))
     or (rb.same_as_id is not null and ra.same_as_id is null and fabrik_private.entities_banned(null, rb.entity_id, ka)) then
   banned:=banned+1; continue;
  end if;
  if ra.same_as_id is null and rb.same_as_id is null then
   e:=gen_random_uuid();
   perform fabrik_private.join_entity(ka, e, c, m->'reason', dm, null);
   perform fabrik_private.join_entity(kb, e, c, m->'reason', dm, null);
  elsif rb.same_as_id is null then
   perform fabrik_private.join_entity(kb, ra.entity_id, c, m->'reason', dm, null);
  elsif ra.same_as_id is null then
   perform fabrik_private.join_entity(ka, rb.entity_id, c, m->'reason', dm, null);
  elsif rb.confirmed_by is not null then
   perform fabrik_private.merge_entity(ra.entity_id, rb.entity_id, dm);
  else
   perform fabrik_private.merge_entity(rb.entity_id, ra.entity_id, dm);
  end if;
  saved:=saved+1;
 end loop;
 return jsonb_build_object('saved', saved, 'already', already, 'skipped_banned', banned);
end $$;

-- A person's "Not the same" or "Same as…", in their name. p_same false splits the two keys: the pair is banned from
-- matching again, and b leaves a's entity for one of its own. p_same true lifts any ban on the pair and puts b in a's
-- entity. Each keeps the earlier rows. The person must be able to change files in both sources' scopes.
create or replace function fabrik.fabrik_confirm_match(p_a jsonb, p_b jsonb, p_same boolean, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; ka jsonb; kb jsonb; ra fabrik_private.same_as; rb fabrik_private.same_as; mine text[]; lo jsonb; hi jsonb; e uuid;
 why jsonb;
begin
 a:=fabrik_private.current_actor();
 if p_same is null then raise exception 'Say whether the two are the same' using errcode='22023'; end if;
 if length(btrim(coalesce(p_reason,''))) not between 1 and 2000 then raise exception 'Give the reason, in 1 to 2000 characters' using errcode='22023'; end if;
 ka:=fabrik_private.source_key(p_a); kb:=fabrik_private.source_key(p_b);
 if ka=kb then raise exception 'Name two different records' using errcode='22023'; end if;
 mine:=fabrik_private.embedding_buckets();
 if not coalesce((fabrik_private.source_of(ka->>'source')->>'scope')=any(mine), false)
    or not coalesce((fabrik_private.source_of(kb->>'source')->>'scope')=any(mine), false) then
  return fabrik_private.log_refusal('fabrik_confirm_match', 'Refused: you may change matches only between sources in scopes where you may change files', null, null, null);
 end if;
 if (ka->>'source', ka->>'object', ka->>'key') < (kb->>'source', kb->>'object', kb->>'key') then lo:=ka; hi:=kb; else lo:=kb; hi:=ka; end if;
 ra:=fabrik_private.same_as_row(ka); rb:=fabrik_private.same_as_row(kb);
 why:=jsonb_build_object('rule', case when p_same then 'person' else 'split' end, 'by', a.display_name, 'text', btrim(p_reason));
 if p_same then
  update fabrik_private.not_same set lifted_at=clock_timestamp(), lifted_by=a.actor_id
  where lifted_at is null and (a_source, a_object, a_key, b_source, b_object, b_key)=(lo->>'source', lo->>'object', lo->>'key', hi->>'source', hi->>'object', hi->>'key');
  e:=coalesce(ra.entity_id, rb.entity_id, gen_random_uuid());
  -- A key that carries a split, left on its own before, takes the person's reason too.
  if ra.same_as_id is null or ra.reason->>'rule'='split' then perform fabrik_private.join_entity(ka, e, 1, why, a.actor_id, a.actor_id, true); end if;
  perform fabrik_private.join_entity(kb, e, 1, why, a.actor_id, a.actor_id, true);
 else
  insert into fabrik_private.not_same(a_source, a_object, a_key, b_source, b_object, b_key, split_by, reason)
  values (lo->>'source', lo->>'object', lo->>'key', hi->>'source', hi->>'object', hi->>'key', a.actor_id, btrim(p_reason))
  on conflict (a_source, a_object, a_key, b_source, b_object, b_key) where lifted_at is null do nothing;
  if ra.same_as_id is not null and rb.same_as_id is not null and ra.entity_id=rb.entity_id then
   perform fabrik_private.join_entity(kb, gen_random_uuid(), 1, why, a.actor_id, a.actor_id, true);
   -- A key left on its own in the entity keeps no match reason: it carries the split instead.
   if (select count(*) from fabrik_private.same_as r where r.entity_id=ra.entity_id and r.ended_at is null)=1 then
    select r.* into rb from fabrik_private.same_as r where r.entity_id=ra.entity_id and r.ended_at is null;
    perform fabrik_private.join_entity(jsonb_build_object('source', rb.source, 'object', rb.object, 'key', rb.key), ra.entity_id, 1, why, a.actor_id, a.actor_id, true);
   end if;
  end if;
 end if;
 return jsonb_build_object('same', p_same, 'a', fabrik_private.same_as_json(fabrik_private.same_as_row(ka)),
  'b', fabrik_private.same_as_json(fabrik_private.same_as_row(kb)));
end $$;

-- Ends the live matches of the source p_source in the scope p_scope, and of each source with no live record, in p_scope
-- or, when p_scope is null, anywhere. Each is kept as an ended row, ended by p_by. A key left alone in its entity by
-- them carries the ended reason in place of the match it lost. Returns how many matches it ended.
create or replace function fabrik_private.end_matches(p_scope uuid, p_source text, p_by uuid) returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer; ents uuid[]; r fabrik_private.same_as;
begin
 with ended as (update fabrik_private.same_as m set ended_at=clock_timestamp(), ended_by=p_by
  where m.ended_at is null and (p_scope is null or m.scope_id=p_scope)
   and ((p_source is not null and m.source=p_source) or not exists (select 1 from fabrik.scope s
    join fabrik.record x on x.scope_id=s.scope_id and x.kind='model' and x.deleted_at is null
    cross join lateral (select v.title, v.payload from fabrik.record_version v where v.record_id=x.record_id order by v.change_no desc limit 1) l
    where (s.code='systems' or s.code like 'systems\_%') and l.title like 'Source: %'
     and coalesce(nullif(lower(btrim(l.payload->'properties'->>'name')),''), lower(btrim(substr(l.title, 9))))=m.source))
  returning m.entity_id)
 select count(*), array_agg(distinct entity_id) into n, ents from ended;
 for r in select k.* from fabrik_private.same_as k where k.ended_at is null and k.entity_id=any(coalesce(ents, '{}'))
   and k.reason->>'rule' is distinct from 'ended'
   and (select count(*) from fabrik_private.same_as o where o.entity_id=k.entity_id and o.ended_at is null)=1 loop
  update fabrik_private.same_as set ended_at=clock_timestamp(), ended_by=p_by where same_as_id=r.same_as_id;
  insert into fabrik_private.same_as(scope_id, source, object, key, entity_id, label, match_values, confidence, reason, saved_by, confirmed_by)
  values (r.scope_id, r.source, r.object, r.key, r.entity_id, r.label, r.match_values, r.confidence,
   '{"rule": "ended", "text": "Its match''s source was deleted"}'::jsonb, coalesce(p_by, r.saved_by), r.confirmed_by);
 end loop;
 return n;
end $$;

-- A source record deleted ends the matches of its own keys, kept as ended rows, even when another source of its name is
-- left, so a new source of that name never takes them over. Matches of sources with no record in its scope end too. It
-- runs as the deletion empties the record's latest version, while that version's old title and payload still give the
-- source's name.
create or replace function fabrik_private.end_source_matches() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare who uuid; sid uuid;
begin
 if exists (select 1 from fabrik.record_version v where v.record_id=old.record_id and v.change_no>old.change_no) then return null; end if;
 select r.scope_id into sid from fabrik.record r join fabrik.scope s on s.scope_id=r.scope_id
 where r.record_id=old.record_id and r.kind='model' and (s.code='systems' or s.code like 'systems\_%');
 if sid is null then return null; end if;
 begin who:=(fabrik_private.current_actor()).actor_id; exception when others then who:=null; end;
 perform fabrik_private.end_matches(sid, coalesce(nullif(lower(btrim(old.payload->'properties'->>'name')),''), lower(btrim(substr(old.title, 9)))), who);
 return null;
end $$;
revoke all on function fabrik_private.key_label(jsonb), fabrik_private.end_matches(uuid,text,uuid), fabrik_private.end_source_matches() from public, anon, authenticated;
grant execute on function fabrik_private.end_source_matches() to fabrik_owner;
set role fabrik_owner;
create or replace trigger source_matches_erased after update of title on fabrik.record_version
 for each row when (old.title like 'Source: %' and new.title='Deleted') execute function fabrik_private.end_source_matches();
reset role;

-- One match as a person reads it.
create or replace function fabrik_private.same_as_json(r fabrik_private.same_as) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select case when r.same_as_id is null then null else jsonb_build_object('entity', r.entity_id, 'source', r.source, 'object', r.object, 'key', r.key,
  'label', r.label, 'confidence', r.confidence, 'reason', r.reason, 'saved_by', fabrik_private.actor_name(r.saved_by),
  'confirmed_by', fabrik_private.actor_name(r.confirmed_by), 'saved_at', r.saved_at) end
$$;

-- The keys of one entity in the scopes the person reads, oldest first.
create or replace function fabrik_private.entity_keys(p_entity uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(fabrik_private.same_as_json(r) order by r.saved_at, r.source, r.object, r.key), '[]'::jsonb)
 from fabrik_private.same_as r join fabrik.scope s on s.scope_id=r.scope_id
 where r.entity_id=p_entity and r.ended_at is null and s.code=any(array(select fabrik_storage.usable_buckets('read')))
$$;

-- Looks up a source key: its entity, and every key of that entity, each with its confidence and reason, in the scopes
-- the person reads. entity is null for a key no match holds, or one in a scope the person can't read.
create or replace function fabrik.fabrik_get_same_as(p_source text, p_object text, p_key text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare r fabrik_private.same_as;
begin
 perform fabrik_private.read_actor();
 r:=fabrik_private.same_as_row(fabrik_private.source_key(jsonb_build_object('source', p_source, 'object', p_object, 'key', p_key)));
 if r.same_as_id is null or not exists (select 1 from fabrik.scope s where s.scope_id=r.scope_id and s.code=any(array(select fabrik_storage.usable_buckets('read')))) then
  return jsonb_build_object('entity', null, 'keys', '[]'::jsonb);
 end if;
 return jsonb_build_object('entity', r.entity_id, 'keys', fabrik_private.entity_keys(r.entity_id));
end $$;

-- The entities a person may read that fit p_words: a source key written source/object/key, an email address or
-- phone number one of its records holds, or words of a name as a source gives it. At most 20.
create or replace function fabrik.fabrik_find_entities(p_words text) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare w text:=btrim(coalesce(p_words,'')); readable text[];
begin
 perform fabrik_private.read_actor();
 if length(w) not between 1 and 500 then raise exception 'Give a key, an email address or words of a name' using errcode='22023'; end if;
 readable:=array(select fabrik_storage.usable_buckets('read'));
 return jsonb_build_object('items', coalesce((select jsonb_agg(x order by x->>'label') from (
  select distinct on (r.entity_id) jsonb_build_object('entity', r.entity_id, 'label', r.label, 'source', r.source, 'object', r.object, 'key', r.key) x
  from fabrik_private.same_as r join fabrik.scope s on s.scope_id=r.scope_id
  where r.ended_at is null and s.code=any(readable)
   and ((r.source||'/'||r.object||'/'||r.key)=w or r.match_values @> array[lower(w)]
    or (w !~ '[@/]' and not exists (select 1 from regexp_split_to_table(lower(w), '\s+') t where t<>'' and position(t in lower(coalesce(r.label,'')))=0)))
  order by r.entity_id, r.saved_at limit 20) q), '[]'::jsonb));
end $$;

-- Everything fabrik holds about one entity, within the person's grants: its keys, each with its source, confidence and
-- reason, and the latest version of each record the person reads whose properties.source_keys name one of them.
create or replace function fabrik.fabrik_get_entity(p_entity uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare keys jsonb; names jsonb;
begin
 perform fabrik_private.read_actor();
 if p_entity is null then raise exception 'Name the entity' using errcode='22023'; end if;
 keys:=fabrik_private.entity_keys(p_entity);
 if jsonb_array_length(keys)=0 then
  return fabrik_private.log_refusal('fabrik_get_entity', 'Refused: no entity by that id is in a scope you may read', null, null, null);
 end if;
 select coalesce(jsonb_agg(k->>'source'||'/'||(k->>'object')||'/'||(k->>'key')), '[]'::jsonb) into names from jsonb_array_elements(keys) k;
 return jsonb_build_object('entity', p_entity, 'keys', keys,
  'sources', (select coalesce(jsonb_agg(distinct fabrik_private.source_json(s.source, s.scope, s.record_id, s.detail)), '[]'::jsonb)
   from fabrik_private.sources() s where s.source in (select k->>'source' from jsonb_array_elements(keys) k)
    and s.scope=any(array(select fabrik_storage.usable_buckets('read')))),
  'records', coalesce((select jsonb_agg(jsonb_build_object('record_id', v.record_id, 'title', v.title, 'kind', r.kind,
    'scope_name', fabrik_private.scope_name(r.scope_id), 'recorded_at', v.recorded_at) order by v.recorded_at desc)
   from fabrik.record_version v join fabrik.record r on r.record_id=v.record_id
   where v.payload->'properties' ? 'source_keys' and (v.payload->'properties'->'source_keys') ?| array(select jsonb_array_elements_text(names))
    and r.deleted_at is null and v.change_no=(select max(x.change_no) from fabrik.record_version x where x.record_id=v.record_id)
    and fabrik_private.can_read_record(r.record_id)), '[]'::jsonb));
end $$;

-- What Data mapper saved in its latest runs, from the result of each propose_terms job done in the last 30 days in the
-- scopes the person reads, and how many items wait for a person, by kind, in the review jobs that wait. matched is when
-- matching last ran, with how many pairs it joined, and match_waiting whether a match job waits for a computer.
create or replace function fabrik.fabrik_source_report() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare readable text[];
begin
 perform fabrik_private.read_actor();
 readable:=array(select fabrik_storage.usable_buckets('read'));
 return jsonb_build_object(
  'runs', coalesce((select jsonb_agg(x.r order by x.at desc) from (select j.finished_at at, (j.result->'report')||jsonb_build_object('finished_at', j.finished_at) r
   from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id
   where j.kind='propose_terms' and j.state='done' and j.result ? 'report' and j.finished_at>clock_timestamp()-interval '30 days' and s.code=any(readable)
   order by j.finished_at desc limit 5) x), '[]'::jsonb),
  'waiting', coalesce((select jsonb_object_agg(k, n) from (select coalesce(i->>'kind','item') k, count(*) n
   from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id
   cross join lateral jsonb_array_elements(case when jsonb_typeof(j.payload->'items')='array' then j.payload->'items' else '[]'::jsonb end) i
   where j.kind='review' and j.state in ('waiting','claimed') and s.code=any(readable) group by 1) w), '{}'::jsonb),
  'matched', (select jsonb_build_object('finished_at', j.finished_at, 'saved', coalesce((j.result->>'saved')::numeric, 0))
   from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id
   where j.kind='match' and j.state='done' and s.code=any(readable) order by j.finished_at desc limit 1),
  'match_waiting', exists (select 1 from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id
   where j.kind='match' and j.state in ('waiting','claimed') and s.code=any(readable)));
end $$;

revoke all on function fabrik_private.source_job_lane(text), fabrik_private.source_key(jsonb), fabrik_private.banned(jsonb,jsonb),
 fabrik_private.same_as_row(jsonb), fabrik_private.join_entity(jsonb,uuid,numeric,jsonb,uuid,uuid,boolean),
 fabrik_private.merge_entity(uuid,uuid,uuid), fabrik_private.entities_banned(uuid,uuid,jsonb), fabrik_private.pair_settled(jsonb),
 fabrik_private.same_as_json(fabrik_private.same_as), fabrik_private.entity_keys(uuid) from public, anon, authenticated;
revoke all on function fabrik.fabrik_list_sources(), fabrik.fabrik_query_scope(text), fabrik.fabrik_add_source_job(text,text,jsonb,text),
 fabrik.fabrik_set_source_hosted(text,boolean), fabrik.fabrik_save_matches(uuid,jsonb), fabrik.fabrik_confirm_match(jsonb,jsonb,boolean,text),
 fabrik.fabrik_get_same_as(text,text,text), fabrik.fabrik_find_entities(text), fabrik.fabrik_get_entity(uuid), fabrik.fabrik_source_report()
 from public, anon;
grant execute on function fabrik.fabrik_list_sources(), fabrik.fabrik_query_scope(text), fabrik.fabrik_add_source_job(text,text,jsonb,text),
 fabrik.fabrik_set_source_hosted(text,boolean), fabrik.fabrik_save_matches(uuid,jsonb), fabrik.fabrik_confirm_match(jsonb,jsonb,boolean,text),
 fabrik.fabrik_get_same_as(text,text,text), fabrik.fabrik_find_entities(text), fabrik.fabrik_get_entity(uuid), fabrik.fabrik_source_report()
 to authenticated;

-- ---- The schedule's source jobs, and the hosted lane ----

-- Every 15 minutes: a hosted pull for each object an administrator switched on, of each source whose record is still
-- there, unless one waits. Returns how many it queued.
create or replace function fabrik_private.sources_dispatch() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s record; o text; n integer:=0;
begin
 for s in select h.source, h.api, x.scope from fabrik_private.source_hosted h join fabrik_private.sources() x on x.record_id=h.record_id where h.hosted loop
  for o in select key from jsonb_each(s.api) loop
   perform fabrik_private.enqueue_job('hosted', 'pull', s.scope, jsonb_build_object('source', s.source, 'object', o), 5,
    'pull:hosted:'||s.source||':'||o);
   n:=n+1;
  end loop;
 end loop;
 return n;
end $$;

-- What source-pull needs for one hosted pull: the scope of the record an administrator switched on, the object's api as
-- it was then, the object's date and key fields as the record holds them now, and history_done, true once the record
-- says the object's history is in or a hosted pull brought it in whole. Null when the pull isn't switched on.
create or replace function fabrik_private.hosted_source(p_source text, p_object text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('source', h.source, 'scope', x.scope, 'system', coalesce(x.detail->>'system', h.source), 'api', h.api->p_object,
  'date', l.o->>'date', 'key', l.o->>'key',
  'history_done', coalesce(l.o->'history_done'='true'::jsonb, false) or p_object=any(h.history_done))
 from fabrik_private.source_hosted h join fabrik_private.sources() x on x.record_id=h.record_id
 left join lateral (select value as o from jsonb_array_elements(case when jsonb_typeof(x.detail->'objects')='array' then x.detail->'objects' else '[]'::jsonb end)
  where value->>'name'=p_object limit 1) l on true
 where h.source=p_source and h.hosted and h.api ? p_object
$$;

-- Each week: a drift job for each object of each source, for a person's computer. Returns how many it queued.
create or replace function fabrik_private.drift_dispatch() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s record; o jsonb; n integer:=0;
begin
 for s in select * from fabrik_private.sources() loop
  for o in select value from jsonb_array_elements(case when jsonb_typeof(s.detail->'objects')='array' then s.detail->'objects' else '[]'::jsonb end) loop
   perform fabrik_private.enqueue_job('device', 'drift', s.scope, jsonb_build_object('source', s.source, 'object', o->>'name'), 7,
    'drift:'||s.source||':'||(o->>'name'));
   n:=n+1;
  end loop;
 end loop;
 return n;
end $$;

-- The hosted function source-pull's side of the queue, run with its own database login: it claims one waiting hosted
-- job of the kind for 10 minutes, in Data mapper's name, with its source's hosted cursor, and finishes it, keeping the
-- object's new cursor. A pull that ends with done true, a page with no next one, marks the object's history done, so
-- the rows of every later pull go to triage. Nobody signed in calls these.
create or replace function fabrik_private.claim_hosted_job(p_kind text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare j fabrik_private.job; dm uuid:=fabrik_private.data_mapper_ready();
begin
 with picked as materialized (
  select w.job_id from fabrik_private.job w where w.lane='hosted' and w.kind=p_kind and w.attempts<5
   and (w.state='waiting' or (w.state='claimed' and not fabrik_private.job_claim_holds(w.claimed_at)))
   and (w.kind<>'pull' or exists (select 1 from fabrik_private.source_hosted h where h.source=w.payload->>'source' and h.hosted))
  order by w.priority, w.created_at limit 1 for update of w skip locked)
 update fabrik_private.job u set state='claimed', attempts=u.attempts+1, claimed_by=dm, claimed_at=clock_timestamp()
 from picked p where u.job_id=p.job_id returning u.* into j;
 if j.job_id is null then return jsonb_build_object('job', null); end if;
 perform fabrik_private.end_lapsed_claims(j.job_id);
 insert into fabrik_private.job_claim(job_id, claimed_by, claimed_at) values (j.job_id, dm, j.claimed_at);
 return jsonb_build_object('job', fabrik_private.job_json(j), 'cursor',
  (select h.cursors->(j.payload->>'object') from fabrik_private.source_hosted h where h.source=j.payload->>'source'));
end $$;

create or replace function fabrik_private.finish_hosted_job(p_job uuid, p_result jsonb, p_error text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare j fabrik_private.job; dm uuid:=fabrik_private.data_mapper_ready();
begin
 select * into j from fabrik_private.job where job_id=p_job and lane='hosted' and state='claimed' and claimed_by=dm for update;
 if j.job_id is null then raise exception 'That hosted job is not claimed' using errcode='55000'; end if;
 if p_error is null then
  update fabrik_private.job set state='done', result=coalesce(p_result,'{}'::jsonb), error=null, finished_at=clock_timestamp() where job_id=p_job returning * into j;
  if j.kind='pull' and p_result ? 'cursor' then
   update fabrik_private.source_hosted set cursors=cursors||jsonb_build_object(j.payload->>'object', p_result->'cursor') where source=j.payload->>'source';
  end if;
  if j.kind='pull' and p_result->'done'='true'::jsonb then
   update fabrik_private.source_hosted set history_done=history_done||(j.payload->>'object')
   where source=j.payload->>'source' and not ((j.payload->>'object')=any(history_done));
  end if;
 else
  update fabrik_private.job set result=p_result, error=left(p_error, 2000),
   state=case when attempts>=5 then 'failed' else 'claimed' end, finished_at=case when attempts>=5 then clock_timestamp() end
  where job_id=p_job returning * into j;
 end if;
 update fabrik_private.job_claim set ended_at=clock_timestamp(), outcome=case when p_error is null then 'done' else 'error' end, error=left(p_error, 2000)
 where claim_id=(select c.claim_id from fabrik_private.job_claim c where c.job_id=p_job and c.claimed_by=dm and c.ended_at is null order by c.claimed_at desc limit 1);
 return jsonb_build_object('job', fabrik_private.job_json(j));
end $$;
revoke all on function fabrik_private.hosted_source(text,text) from public, anon, authenticated;
revoke all on function fabrik_private.sources_dispatch(), fabrik_private.drift_dispatch(), fabrik_private.claim_hosted_job(text),
 fabrik_private.finish_hosted_job(uuid,jsonb,text) from public, anon, authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8ze. Keeping a person's own systems current. Upgrade 0035-keep-current.
-- ===================================================================

-- Each source an alert said changed, and when, and when the change was last marked fetched. An alert keeps nothing
-- else: not its body, not who sent it.
create table if not exists fabrik_private.source_change (
 source text primary key check (source ~ '^[a-z][a-z0-9_]{0,62}$'),
 changed_at timestamptz not null,
 cleared_at timestamptz
);
revoke all on fabrik_private.source_change from public, anon, authenticated;

-- Each source that sends alerts, the kind of signature its alerts carry, and its signing secret's id in the Vault, where
-- the secret is kept as source_alert_<source>.
create table if not exists fabrik_private.source_alert (
 source text primary key check (source ~ '^[a-z][a-z0-9_]{0,62}$'),
 kind text not null check (kind in ('github','linear','fireflies')),
 secret_id uuid not null,
 changed_by uuid not null references fabrik.actor(actor_id),
 changed_at timestamptz not null default clock_timestamp()
);
revoke all on fabrik_private.source_alert from public, anon, authenticated;

-- Each calendar feed kept on the sources card: its label, the source its events are copied to, the scope that source
-- was saved in, and its address's id in the Vault, where the address is kept as calendar_feed_<label>. The rest is
-- what the last fetch learned: the feed's ETag and Last-Modified, which the next fetch sends back, the SHA-256 of its
-- body, and when it was checked and copied, how many events it held, and what went wrong, never the address.
create table if not exists fabrik_private.calendar_feed (
 label text primary key check (label ~ '^[a-z][a-z0-9_]{0,39}$'),
 source text not null unique check (source='calendar_'||label),
 scope text not null check (scope ~ '^systems(_[a-z0-9_]{1,55})?$'),
 secret_id uuid not null,
 etag text check (length(etag)<=1000),
 last_modified text check (length(last_modified)<=100),
 sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
 last_checked timestamptz,
 last_copy timestamptz,
 events integer,
 last_error text check (length(last_error)<=500),
 changed_by uuid not null references fabrik.actor(actor_id),
 changed_at timestamptz not null default clock_timestamp()
);
revoke all on fabrik_private.calendar_feed from public, anon, authenticated;

-- Whether source-watch keeps a mailbox current, and where its last check got to: the inbox's UIDVALIDITY and UIDNEXT,
-- when it checked and copied, how many messages it has copied, what went wrong, never a password, and since when a
-- check holds it, so two checks never copy the same messages.
create table if not exists fabrik_private.mailbox_watch (
 name text primary key references fabrik_private.mailbox(name) on delete cascade on update cascade,
 uidvalidity text check (length(uidvalidity)<=40),
 uidnext bigint check (uidnext>=0),
 last_checked timestamptz,
 last_copy timestamptz,
 copied bigint not null default 0,
 last_error text check (length(last_error)<=500),
 running_since timestamptz
);
alter table fabrik_private.mailbox_watch add column if not exists running_since timestamptz;
revoke all on fabrik_private.mailbox_watch from public, anon, authenticated;

-- The sources an alert said changed since their last fetch, in the scopes the person reads, the oldest change first.
-- A source with no record in such a scope is left out.
create or replace function fabrik.fabrik_changed_sources() returns table(source text, changed_at timestamptz)
language plpgsql stable security definer set search_path=pg_catalog as $$
#variable_conflict use_column
declare readable text[];
begin
 perform fabrik_private.read_actor();
 readable:=array(select fabrik_storage.usable_buckets('read'));
 return query select c.source, c.changed_at from fabrik_private.source_change c
  where c.changed_at>coalesce(c.cleared_at,'-infinity'::timestamptz)
   and exists (select 1 from fabrik_private.sources() s where s.source=c.source and s.scope=any(readable))
  order by c.changed_at, c.source;
end $$;

-- Marks a source's change fetched, once what changed is saved, up to p_seen: the changed_at fabrik_changed_sources gave
-- when the fetch began, to the millisecond, as a client gives it. An alert that arrived after that lists the source again. Only a person who may change
-- files in the source's scope marks one; a refusal is logged.
drop function if exists fabrik.fabrik_clear_change(text);
create or replace function fabrik.fabrik_clear_change(p_source text, p_seen timestamptz default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s jsonb; c fabrik_private.source_change;
begin
 perform fabrik_private.current_actor();
 s:=fabrik_private.source_of(p_source);
 if s is null or not ((s->>'scope')=any(array(select fabrik_storage.usable_buckets('edit')))) then
  return fabrik_private.log_refusal('fabrik_clear_change', 'Refused: no source by that name is in a scope where you may change files', s->>'scope', 'model', null);
 end if;
 update fabrik_private.source_change set cleared_at=greatest(coalesce(cleared_at,'-infinity'::timestamptz), least(coalesce(p_seen + interval '1 millisecond', now()), now()))
  where source=s->>'source' returning * into c;
 return jsonb_build_object('source', s->>'source', 'cleared', c.source is not null, 'changed_at', c.changed_at, 'cleared_at', c.cleared_at);
end $$;
revoke all on function fabrik.fabrik_changed_sources(), fabrik.fabrik_clear_change(text,timestamptz) from public, anon;
grant execute on function fabrik.fabrik_changed_sources(), fabrik.fabrik_clear_change(text,timestamptz) to authenticated;

-- An object's last_copy as a time, or null when it is missing, not a date and time, or not finite. A copy's record is
-- saved by a session, so a bad value there skips that object and fails no call.
create or replace function fabrik_private.copy_time(p text) returns timestamptz
language plpgsql stable set search_path=pg_catalog set timezone='UTC' set datestyle='ISO,YMD' as $$
declare t timestamptz;
begin
 if p is null or p !~ '^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}(:?\d{2})?)?$' then return null; end if;
 t:=p::timestamptz;
 return case when isfinite(t) then t end;
exception when others then return null;
end $$;
revoke all on function fabrik_private.copy_time(text) from public, anon, authenticated;

-- Finds an object's last pull, done or failed, by its dedupe key, so a pull is not queued again within 15 minutes.
create index if not exists job_finished_dedupe on fabrik_private.job(dedupe_key, finished_at)
 where dedupe_key is not null and state in ('done','failed');

-- Queues a session pull for each object of a source copied through a Claude connector, its via connector, that names
-- its account, the address the connector is signed in to, and whose last
-- copy is over 15 minutes old, once its history is in, in the scopes where the person may change files: at most p_limit, 1 to 100, the
-- oldest copy first. A mailbox's source, a calendar feed's and a source whose hosted pulls are on are left out, since
-- fabrik copies them itself, and so is an object still loading its history, which the nightly task carries on. A pull
-- that waits or is claimed is not queued twice, and an object whose last pull ended, done or failed, in the last 15
-- minutes waits for the next, so a pull that finds nothing new or fails is not run every turn. Answers how many objects
-- are due, and how many session pulls the person may claim now. The changes hook calls it each turn while the person's
-- watch setting is on.
create or replace function fabrik.fabrik_queue_due_pulls(p_limit integer default 20) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; editable text[]; d record; n integer:=0;
begin
 perform fabrik_private.lock_writes();
 a:=fabrik_private.current_actor();
 editable:=fabrik_private.embedding_buckets();
 for d in
  select x.source, x.scope, o->>'name' as object, fabrik_private.copy_time(o->>'last_copy') as copied
  from fabrik_private.sources() x
  cross join lateral jsonb_array_elements(fabrik_private.source_json(x.source, x.scope, x.record_id, x.detail)->'objects') o
  where x.scope=any(editable)
   and x.detail->>'via'='connector'
   and coalesce(btrim(x.detail->>'account'), '')<>''
   and jsonb_typeof(o)='object'
   and o->>'name' ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
   and o->'history_done'='true'::jsonb
   and fabrik_private.copy_time(o->>'last_copy')<clock_timestamp()-interval '15 minutes'
   and not exists (select 1 from fabrik_private.job j where j.dedupe_key='pull:'||x.source||':'||(o->>'name')
    and j.state in ('done','failed') and j.finished_at>=clock_timestamp()-interval '15 minutes')
   and not coalesce((select h.hosted from fabrik_private.source_hosted h where h.source=x.source), false)
   and not exists (select 1 from fabrik_private.mailbox m where 'mail_'||replace(m.name, '-', '_')=x.source)
   and not exists (select 1 from fabrik_private.calendar_feed f where f.source=x.source)
  order by 4, 1, 3
  limit greatest(1, least(coalesce(p_limit, 20), 100))
 loop
  perform fabrik_private.enqueue_job('session', 'pull', d.scope, jsonb_build_object('source', d.source, 'object', d.object), 5,
   'pull:'||d.source||':'||d.object);
  n:=n+1;
 end loop;
 return jsonb_build_object('due', n, 'waiting', (select count(*) from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id
  where j.lane='session' and j.kind='pull' and j.attempts<5 and s.code=any(editable)
   and (not j.admin_only or a.authority_class='administrator')
   and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)))));
end $$;
revoke all on function fabrik.fabrik_queue_due_pulls(integer) from public, anon;
grant execute on function fabrik.fabrik_queue_due_pulls(integer) to authenticated;

-- Switches source-watch's check of a mailbox on or off, for an administrator; a refusal is logged. Answers the mailbox,
-- whether it is kept current, and the source its messages are copied to. Turning it off keeps where the check got to.
create or replace function fabrik.fabrik_set_mailbox_watch(p_name text, p_on boolean) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; n text:=lower(btrim(coalesce(p_name,''))); m fabrik_private.mailbox;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  return fabrik_private.log_refusal('fabrik_set_mailbox_watch', 'Refused: only an administrator keeps a mailbox current', null, null, null);
 end if;
 update fabrik_private.mailbox set watch=coalesce(p_on,false) where name=n returning * into m;
 if m.name is null then raise exception 'No mailbox is named "%"', n using errcode='22023'; end if;
 return jsonb_build_object('name', m.name, 'watch', m.watch, 'source', 'mail_'||replace(m.name,'-','_'));
end $$;

-- What the sources card shows an administrator: each mailbox kept current, each calendar feed and each source that
-- sends alerts, with where its last check got to. Never an address, a secret or a password.
create or replace function fabrik.fabrik_list_watched() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 if a.actor_kind is distinct from 'human' or a.authority_class is distinct from 'administrator' then
  raise exception 'Only an administrator lists what fabrik keeps current' using errcode='42501';
 end if;
 return jsonb_build_object(
  'mailboxes', coalesce((select jsonb_agg(jsonb_build_object('name', m.name, 'source', 'mail_'||replace(m.name,'-','_'), 'watch', m.watch,
    'last_checked', w.last_checked, 'last_copy', w.last_copy, 'copied', coalesce(w.copied,0), 'last_error', w.last_error) order by m.name)
   from fabrik_private.mailbox m left join fabrik_private.mailbox_watch w on w.name=m.name), '[]'::jsonb),
  'feeds', coalesce((select jsonb_agg(jsonb_build_object('label', f.label, 'source', f.source, 'scope', f.scope, 'last_checked', f.last_checked,
    'last_copy', f.last_copy, 'events', f.events, 'last_error', f.last_error) order by f.label) from fabrik_private.calendar_feed f), '[]'::jsonb),
  'alerts', coalesce((select jsonb_agg(jsonb_build_object('source', x.source, 'kind', x.kind, 'changed_at', x.changed_at,
    'last_alert', (select c.changed_at from fabrik_private.source_change c where c.source=x.source)) order by x.source)
   from fabrik_private.source_alert x), '[]'::jsonb));
end $$;
revoke all on function fabrik.fabrik_set_mailbox_watch(text,boolean), fabrik.fabrik_list_watched() from public, anon;
grant execute on function fabrik.fabrik_set_mailbox_watch(text,boolean), fabrik.fabrik_list_watched() to authenticated;

-- ---- The hosted functions' side, run with their own database login. Nobody signed in calls these. ----

-- Whether an actor is an administrator who is a person and may act now.
create or replace function fabrik_private.watch_administrator(p_actor uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists (select 1 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
  where a.actor_id=p_actor and a.enabled and a.authority_class='administrator' and a.actor_kind='human' and h.enabled)
$$;

-- Keeps one secret in the Vault by its name, adding it or changing its value, and gives its id.
create or replace function fabrik_private.keep_watch_secret(p_name text, p_value text, p_description text) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare id uuid;
begin
 perform pg_advisory_xact_lock(hashtextextended(p_name, 19483));
 select s.id into id from vault.secrets s where s.name=p_name;
 if id is null then id:=vault.create_secret(p_value, p_name, p_description);
 else perform vault.update_secret(id, p_value); end if;
 return id;
end $$;

-- Keeps a calendar feed's address in the Vault, for an administrator, with the source its events go to and that
-- source's scope. A new address forgets what the last fetch learned, so the next fetch copies the feed whole.
create or replace function fabrik_private.keep_calendar_feed(p_label text, p_address text, p_scope text, p_by uuid) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare l text:=lower(btrim(coalesce(p_label,''))); id uuid;
begin
 if not fabrik_private.watch_administrator(p_by) then raise exception 'Only an administrator keeps a calendar feed' using errcode='42501'; end if;
 if l !~ '^[a-z][a-z0-9_]{0,39}$' then
  raise exception 'A feed''s label is lowercase letters, digits and _, at most 40, starting with a letter' using errcode='22023';
 end if;
 if coalesce(p_address,'') !~ '^https://[^[:space:]]+$' or length(p_address)>2000 then
  raise exception 'A calendar''s address starts with https://' using errcode='22023';
 end if;
 id:=fabrik_private.keep_watch_secret('calendar_feed_'||l, p_address, 'The private address of the calendar feed '||l||', kept from the sources card');
 insert into fabrik_private.calendar_feed(label, source, scope, secret_id, changed_by) values (l, 'calendar_'||l, p_scope, id, p_by)
 on conflict (label) do update set scope=excluded.scope, secret_id=excluded.secret_id, etag=null, last_modified=null, sha256=null,
  last_error=null, changed_by=excluded.changed_by, changed_at=clock_timestamp();
 return jsonb_build_object('label', l, 'source', 'calendar_'||l, 'scope', p_scope);
end $$;

-- Removes a calendar feed and its address, for an administrator. Its copies stay. True when there was one.
create or replace function fabrik_private.drop_calendar_feed(p_label text, p_by uuid) returns boolean
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare l text:=lower(btrim(coalesce(p_label,''))); gone boolean;
begin
 if not fabrik_private.watch_administrator(p_by) then raise exception 'Only an administrator removes a calendar feed' using errcode='42501'; end if;
 delete from fabrik_private.calendar_feed where label=l;
 gone:=found;
 delete from vault.secrets where name='calendar_feed_'||l;
 return gone;
end $$;

-- Keeps a source's signing secret in the Vault, for an administrator, with the kind of signature its alerts carry.
create or replace function fabrik_private.keep_alert_secret(p_source text, p_kind text, p_secret text, p_by uuid) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s text:=lower(btrim(coalesce(p_source,''))); id uuid;
begin
 if not fabrik_private.watch_administrator(p_by) then raise exception 'Only an administrator keeps a signing secret' using errcode='42501'; end if;
 if s !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'Name the source, as fabrik_list_sources gives it' using errcode='22023'; end if;
 if p_kind not in ('github','linear','fireflies') then raise exception 'An alert''s kind is github, linear or fireflies' using errcode='22023'; end if;
 if length(coalesce(p_secret,''))<8 or length(p_secret)>1000 then raise exception 'A signing secret is 8 to 1,000 characters' using errcode='22023'; end if;
 id:=fabrik_private.keep_watch_secret('source_alert_'||s, p_secret, 'The secret '||s||'''s alerts are signed with, kept from the sources card');
 insert into fabrik_private.source_alert(source, kind, secret_id, changed_by) values (s, p_kind, id, p_by)
 on conflict (source) do update set kind=excluded.kind, secret_id=excluded.secret_id, changed_by=excluded.changed_by, changed_at=clock_timestamp();
 return jsonb_build_object('source', s, 'kind', p_kind);
end $$;

-- Removes a source's signing secret, for an administrator, so its alerts are refused. True when there was one.
create or replace function fabrik_private.drop_alert_secret(p_source text, p_by uuid) returns boolean
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s text:=lower(btrim(coalesce(p_source,''))); gone boolean;
begin
 if not fabrik_private.watch_administrator(p_by) then raise exception 'Only an administrator removes a signing secret' using errcode='42501'; end if;
 delete from fabrik_private.source_alert where source=s;
 gone:=found;
 delete from vault.secrets where name='source_alert_'||s;
 return gone;
end $$;

-- What source-alert checks an alert with: the kind of signature the source's alerts carry and its signing secret, or
-- null when the source has none.
create or replace function fabrik_private.alert_secret(p_source text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('kind', a.kind, 'secret', s.decrypted_secret)
 from fabrik_private.source_alert a join vault.decrypted_secrets s on s.id=a.secret_id where a.source=p_source
$$;

-- Records that a source changed, now. When the change was last marked fetched stays as it is.
create or replace function fabrik_private.mark_source_changed(p_source text) returns void
language sql volatile security definer set search_path=pg_catalog as $$
 insert into fabrik_private.source_change(source, changed_at) values (p_source, now())
 on conflict (source) do update set changed_at=excluded.changed_at
$$;

-- Called by the schedule schedule.sql sets up: calls source-watch with the jobs secret to check each mailbox kept current
-- (mode mail) or each calendar feed (mode calendar), only while there is one. Returns whether it called.
create or replace function fabrik_private.watch_dispatch(p_mode text) returns boolean
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare address text; secret text;
begin
 if p_mode='mail' then
  if not exists (select 1 from fabrik_private.mailbox where watch) then return false; end if;
 elsif p_mode='calendar' then
  if not exists (select 1 from fabrik_private.calendar_feed) then return false; end if;
 else
  raise exception 'source-watch''s mode is mail or calendar' using errcode='22023';
 end if;
 select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
 select decrypted_secret into secret from vault.decrypted_secrets where name='fabrik_jobs_secret';
 if address is null or secret is null then
  raise exception 'The project address or the jobs secret is missing from Vault: run schedule.sql' using errcode='55000';
 end if;
 perform net.http_post(url:=address||'/functions/v1/source-watch', body:=jsonb_build_object('mode', p_mode),
  headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret), timeout_milliseconds:=150000);
 return true;
end $$;
revoke all on function fabrik_private.watch_administrator(uuid), fabrik_private.keep_watch_secret(text,text,text),
 fabrik_private.keep_calendar_feed(text,text,text,uuid), fabrik_private.drop_calendar_feed(text,uuid),
 fabrik_private.keep_alert_secret(text,text,text,uuid), fabrik_private.drop_alert_secret(text,uuid), fabrik_private.alert_secret(text),
 fabrik_private.mark_source_changed(text), fabrik_private.watch_dispatch(text) from public, anon, authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8zf. What arrives, read once. Upgrade 0036-intake.
-- ===================================================================

-- A mailbox's check copies its Sent folder too, the folder the server marks \Sent, with its own UIDVALIDITY and UIDNEXT
-- beside the inbox's. While a folder's first copy, or its copy after a new UIDVALIDITY, still has messages to take,
-- history_until, or sent_history_until, holds the UIDNEXT that copy began at: each message below it is history.
alter table fabrik_private.mailbox_watch add column if not exists sent_uidvalidity text check (length(sent_uidvalidity)<=40),
 add column if not exists sent_uidnext bigint check (sent_uidnext>=0),
 add column if not exists history_until bigint check (history_until>=0),
 add column if not exists sent_history_until bigint check (sent_history_until>=0);

-- Each item that arrived: a row of a connected system, by its source, object and key, or a file's new version, by its
-- stored file and version, with source files, its bucket as its object and its name as its key. text holds what triage
-- reads, until triage is saved. waiting_on counts the item's attachments whose text file search has still to take, and
-- released_at is when the item was ready for triage. label names who it is from and its title, as a person is shown
-- them. sent is true for an email the person sent, which triage reads only for dated promises. triage_failed_at is when
-- the item's triage job failed for good. suspect holds the reasons a mailbox's check found an email suspect, each
-- { check, why }, or null. An item marked history is shown to no one.
create table if not exists fabrik_private.new_item (
 item_id uuid primary key default gen_random_uuid(),
 scope_id uuid not null references fabrik.scope(scope_id) on delete cascade,
 source text not null check (length(source) between 1 and 200),
 object text not null check (length(object) between 1 and 200),
 key text not null check (length(key) between 1 and 1000),
 object_id uuid,
 version_id uuid,
 item_date timestamptz,
 copied_at timestamptz not null default now(),
 text text,
 label jsonb not null default '{}'::jsonb check (jsonb_typeof(label)='object'),
 attachments jsonb not null default '[]'::jsonb check (jsonb_typeof(attachments)='array'),
 triage jsonb check (triage is null or jsonb_typeof(triage)='object'),
 history boolean not null default false,
 sent boolean not null default false,
 waiting_on integer not null default 0 check (waiting_on>=0),
 released_at timestamptz,
 triage_failed_at timestamptz,
 suspect jsonb check (suspect is null or jsonb_typeof(suspect)='array'),
 fetched boolean not null default false,
 constraint new_item_file check ((object_id is null)=(version_id is null))
);
create unique index if not exists new_item_row on fabrik_private.new_item(scope_id, source, object, key) where object_id is null;
create unique index if not exists new_item_version on fabrik_private.new_item(object_id, version_id) where object_id is not null;
create index if not exists new_item_shown on fabrik_private.new_item(scope_id, copied_at) where triage is not null and not history;
create index if not exists new_item_waiting on fabrik_private.new_item(copied_at) where released_at is null;
create index if not exists new_item_files on fabrik_private.new_item(scope_id, copied_at) where object_id is not null;
revoke all on fabrik_private.new_item from public, anon, authenticated;

-- Each person shown an item, and when. An item is shown once to each person who reads its scope.
create table if not exists fabrik_private.item_notice (
 item_id uuid not null references fabrik_private.new_item(item_id) on delete cascade,
 actor_id uuid not null references fabrik.actor(actor_id),
 notified_at timestamptz not null default now(),
 primary key (item_id, actor_id)
);
revoke all on fabrik_private.item_notice from public, anon, authenticated;

-- The domains the person has written to from each mailbox, as its Sent folder's copies give them. A mailbox's check
-- reads them to find an inbox email suspect: a Reply-To on a domain written to is not suspect, and a From domain that
-- looks like one written to, without being it, is.
create table if not exists fabrik_private.mail_known_domain (
 mailbox text not null references fabrik_private.mailbox(name) on delete cascade,
 domain text not null check (length(domain) between 1 and 253),
 first_seen timestamptz not null default now(),
 primary key (mailbox, domain)
);
revoke all on fabrik_private.mail_known_domain from public, anon, authenticated;

-- Triage runs in a hosted function while the business keeps its Anthropic API key, and an index_copy job reads an old
-- copy's rows in source-pull.
insert into fabrik_private.job_settings(kind, hosted_on, hosted_function) values ('triage', true, 'graph-reader'), ('index_copy', true, 'source-pull')
on conflict (kind) do nothing;

-- Queues one triage job for the items p_items of one scope, in the hosted lane while the business keeps its Anthropic
-- API key in the Vault, and in a session otherwise. Returns the job, or null when there is no item.
create or replace function fabrik_private.queue_triage(p_scope_id uuid, p_items uuid[]) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
begin
 if coalesce(cardinality(p_items), 0)=0 then return null; end if;
 return fabrik_private.enqueue_job(case when fabrik_private.graph_reader_on() then 'hosted' else 'session' end, 'triage',
  (select s.code from fabrik.scope s where s.scope_id=p_scope_id), jsonb_build_object('items', to_jsonb(p_items)), 4);
end $$;

-- A text a person is shown about an item, such as who it is from, as one line of at most p_max characters, with each
-- run of control characters written as one space. Null when nothing is left.
create or replace function fabrik_private.item_line(p_text text, p_max integer) returns text
language sql immutable set search_path=pg_catalog as $$
 select nullif(left(btrim(regexp_replace(coalesce(p_text, ''), '[[:cntrl:]]+', ' ', 'g')), p_max), '')
$$;
revoke all on function fabrik_private.item_line(text,integer) from public, anon, authenticated;

-- Notes the rows of one object of a source, in the scope p_scope, as new items. p_items is [{key, date, from, title,
-- text, attachments, sent, suspect, spam}], attachments [{filename, size, mime_type, path or skipped}], sent true for an
-- email the person sent, suspect the reasons a mailbox's check found it suspect, [{check, why}], and spam true when the
-- server marked it spam. Who it is from and its title keep one line of 200 characters, and each reason one of 240. A
-- row the server marked spam is triaged as noise at once, and goes to no triage job. p_fetched is true when the server
-- fetched the rows from the system itself, and false when a person gave them. A row already noted is left as it is,
-- unless it was given and this one was fetched: then this one replaces it under a new id, is triaged again, and is
-- shown again.
-- Each saved attachment whose text file search has already taken, or cannot take, is marked read, and the item waits
-- for the others. A row is history when p_history is true or its date is more than 7 days ago, and keeps no text. Every
-- other row is ready for triage once nothing waits, and one triage job takes those. Only the intake calls it, with the
-- hosted functions' own login. Returns how many it noted, how many of those are history, how many replaced a given
-- row, how many went to triage, and the triage job.
create or replace function fabrik_private.note_new_items(p_scope text, p_source text, p_object text, p_items jsonb, p_history boolean,
 p_fetched boolean default false)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare sid uuid; noted integer; old integer; ready uuid[]; replaced uuid[]; job uuid;
begin
 select s.scope_id into sid from fabrik.scope s where s.code=p_scope;
 if sid is null then raise exception 'No scope has the code %', p_scope using errcode='22023'; end if;
 if coalesce(btrim(p_source), '')='' or coalesce(btrim(p_object), '')='' then
  raise exception 'New items name their source and object' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_items, 'null'))<>'array' then raise exception 'New items are a list' using errcode='22023'; end if;
 if exists (select 1 from jsonb_array_elements(p_items) x where jsonb_typeof(x)<>'object' or coalesce(btrim(x->>'key'), '')=''
   or (x ? 'attachments' and jsonb_typeof(x->'attachments') not in ('array','null'))) then
  raise exception 'Each new item names its key, and its attachments are a list' using errcode='22023'; end if;
 -- A given row a fetched one replaces takes a new id, so a triage of the given row still under way saves nothing on
 -- it, and each person who was shown the given row is shown the fetched one.
 if coalesce(p_fetched, false) then
  delete from fabrik_private.item_notice n using fabrik_private.new_item i
  where n.item_id=i.item_id and i.scope_id=sid and i.source=lower(btrim(p_source)) and i.object=btrim(p_object) and i.object_id is null
   and not i.fetched and i.key in (select x->>'key' from jsonb_array_elements(p_items) x);
 end if;
 with given as (
  select distinct on (x->>'key') x->>'key' as key, (x->>'date')::timestamptz as item_date, x->>'text' as text,
   jsonb_strip_nulls(jsonb_build_object('from', fabrik_private.item_line(x->>'from', 200), 'title', fabrik_private.item_line(x->>'title', 200))) as label,
   coalesce(nullif(x->'attachments', 'null'::jsonb), '[]'::jsonb) as attachments, coalesce(x->'sent'='true'::jsonb, false) as sent,
   (select jsonb_agg(jsonb_build_object('check', left(e->>'check', 40), 'why', fabrik_private.item_line(e->>'why', 240)) order by r.at)
    from jsonb_array_elements(case when jsonb_typeof(x->'suspect')='array' then x->'suspect' else '[]'::jsonb end) with ordinality r(e, at)
    where jsonb_typeof(e)='object') as suspect,
   coalesce(x->'spam'='true'::jsonb, false) as spam
  from jsonb_array_elements(p_items) x),
 checked as (
  select g.key, g.item_date, g.text, g.label, g.sent, g.suspect, g.spam,
   coalesce((select jsonb_agg(case when jsonb_typeof(e)='object' and e ? 'path' and exists (select 1 from file_search.file_version v
      where v.bucket_id=p_scope and v.name=e->>'path' and v.state in ('extracted','no_text','unsupported','failed'))
     then e||'{"read": true}'::jsonb else e end order by a.at) from jsonb_array_elements(g.attachments) with ordinality a(e, at)), '[]'::jsonb) as attachments
  from given g),
 marked as (
  select c.*, (select count(*) from jsonb_array_elements(c.attachments) e where jsonb_typeof(e)='object' and e ? 'path'
    and not coalesce(e->'read'='true'::jsonb, false))::integer as waiting_on,
   coalesce(p_history, false) or coalesce(c.item_date<now()-interval '7 days', false) as history from checked c),
 added as (
  insert into fabrik_private.new_item(scope_id, source, object, key, item_date, label, text, attachments, history, sent, waiting_on, released_at,
   suspect, triage, fetched)
  select sid, lower(btrim(p_source)), btrim(p_object), m.key, m.item_date, m.label, case when not m.history and not m.spam then m.text end, m.attachments,
   m.history, m.sent, m.waiting_on, case when m.waiting_on=0 or m.spam then now() end, m.suspect,
   case when m.spam then jsonb_build_object('class', 'noise', 'summary', 'The mail server marked it as spam.', 'why', null, 'due', null,
    'related', '[]'::jsonb, 'triaged_at', now(), 'by', 'server') end, coalesce(p_fetched, false)
  from marked m
  on conflict (scope_id, source, object, key) where object_id is null do update set
   item_id=gen_random_uuid(), item_date=excluded.item_date, copied_at=now(), label=excluded.label, text=excluded.text, attachments=excluded.attachments,
   history=excluded.history, sent=excluded.sent, waiting_on=excluded.waiting_on, released_at=excluded.released_at,
   suspect=excluded.suspect, triage=excluded.triage, triage_failed_at=null, fetched=true
  where not new_item.fetched and excluded.fetched
  returning item_id, history, released_at, triage, xmax<>0 as replaced)
 select count(*) filter (where not a.replaced), count(*) filter (where a.history and not a.replaced),
  coalesce(array_agg(a.item_id order by a.item_id) filter (where not a.history and a.released_at is not null and a.triage is null), '{}'),
  coalesce(array_agg(a.item_id order by a.item_id) filter (where a.replaced), '{}')
 into noted, old, ready, replaced from added a;
 job:=fabrik_private.queue_triage(sid, ready);
 return jsonb_build_object('noted', noted, 'history', old, 'replaced', cardinality(replaced), 'queued', cardinality(ready), 'job_id', job);
end $$;

-- Keeps what triage says of an item: its class, a summary of one line of 160 characters, why, one line of 240, the
-- date it names as due, and the files and records it relates to. The item's text is cleared. An email the person sent
-- is a promise, with its due date, or noise, which makes it history. Any other item is action, know, noise or suspect.
-- Refused otherwise. A suspect row's attachments already saved, the files in its attachments' folder, stay, but their
-- chunks are withheld from search, the graph reader and embedding, what the graph reader read from them leaves the
-- graph, and the files' embed and connections jobs end.
-- Returns how many chunks it withheld.
create or replace function fabrik_private.save_triage(p_item_id uuid, p_triage jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare i fabrik_private.new_item; t jsonb; due date; cls text:=p_triage->>'class'; withheld integer:=0;
begin
 if jsonb_typeof(coalesce(p_triage, 'null'))<>'object' then raise exception 'Triage is a JSON object' using errcode='22023'; end if;
 select * into i from fabrik_private.new_item where item_id=p_item_id for update;
 if i.item_id is null then raise exception 'No new item has the id %', p_item_id using errcode='22023'; end if;
 if i.sent and coalesce(cls, '') not in ('promise','noise') then
  raise exception 'A sent email''s class is promise or noise' using errcode='22023'; end if;
 if not i.sent and coalesce(cls, '') not in ('action','know','noise','suspect') then
  raise exception 'Triage''s class is action, know, noise or suspect, and promise only for an email the person sent' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_triage->'summary', '""'::jsonb))<>'string' or jsonb_typeof(coalesce(p_triage->'why', 'null'::jsonb)) not in ('string','null')
  or jsonb_typeof(coalesce(p_triage->'related', '[]'::jsonb))<>'array' then
  raise exception 'Triage''s summary and why are text, and related is a list' using errcode='22023'; end if;
 begin due:=nullif(p_triage->>'due', '')::date;
 exception when others then raise exception 'Triage''s due is a date, as YYYY-MM-DD' using errcode='22023';
 end;
 if cls='promise' and due is null then raise exception 'A promise names its due date' using errcode='22023'; end if;
 t:=jsonb_build_object('class', cls, 'summary', coalesce(fabrik_private.item_line(p_triage->>'summary', 160), ''),
  'why', fabrik_private.item_line(p_triage->>'why', 240), 'due', due, 'related', coalesce(p_triage->'related', '[]'::jsonb), 'triaged_at', now());
 update fabrik_private.new_item set triage=t, text=null, released_at=coalesce(released_at, now()), triage_failed_at=null,
  history=history or (sent and cls='noise')
 where item_id=p_item_id returning * into i;
 if cls='suspect' and i.object_id is null then
  update file_search.chunk c set withheld=true
  from file_search.file_version v, fabrik.scope s
  where s.scope_id=i.scope_id and v.bucket_id=s.code and c.version_id=v.version_id and not c.withheld
   and starts_with(v.name, fabrik.fabrik_attachment_folder(i.source, i.key));
  get diagnostics withheld=row_count;
  -- What the graph reader already read from those files is taken out of the graph, with each entity and relation
  -- nothing else supports, so no view of the graph shows it.
  delete from file_search.entity_source x using file_search.chunk c, file_search.file_version v, fabrik.scope s
  where x.chunk_id=c.chunk_id and c.withheld and v.version_id=c.version_id and s.scope_id=i.scope_id and v.bucket_id=s.code
   and starts_with(v.name, fabrik.fabrik_attachment_folder(i.source, i.key));
  delete from file_search.relation_source x using file_search.chunk c, file_search.file_version v, fabrik.scope s
  where x.chunk_id=c.chunk_id and c.withheld and v.version_id=c.version_id and s.scope_id=i.scope_id and v.bucket_id=s.code
   and starts_with(v.name, fabrik.fabrik_attachment_folder(i.source, i.key));
  perform file_search.delete_unsupported();
  -- Nothing of those files waits for a vector or a reading any more, so their embed and connections jobs end.
  update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
   result=jsonb_build_object('closed_by', 'fabrik', 'reason', 'The file is withheld: triage found its email suspect')
  where j.kind in ('embed','connections') and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)))
   and j.payload->>'file' in (select v.object_id::text from file_search.file_version v join fabrik.scope s on s.code=v.bucket_id
    where s.scope_id=i.scope_id and v.object_id is not null and starts_with(v.name, fabrik.fabrik_attachment_folder(i.source, i.key)));
 end if;
 return jsonb_build_object('item_id', i.item_id, 'class', t->>'class', 'history', i.history, 'withheld', withheld);
end $$;

-- Releases each item that has waited 30 minutes for its attachments' text, and queues triage for those not history. Each
-- attachment still being read is marked skipped, as reading, in place of its path.
-- Moves each triage job no one has claimed to the hosted lane while the business keeps its Anthropic API key, and to a
-- session while it does not. Returns how many items it released.
create or replace function fabrik_private.release_items() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer; ready jsonb; s record; want text:=case when fabrik_private.graph_reader_on() then 'hosted' else 'session' end;
begin
 with released as (
  update fabrik_private.new_item i set released_at=now(),
   attachments=coalesce((select jsonb_agg(case when e ? 'path' and not exists (select 1 from file_search.file_version v
     where v.bucket_id=c.code and v.name=e->>'path' and v.state in ('extracted','no_text','unsupported','failed'))
    then (e-'path')||jsonb_build_object('skipped', 'reading') else e end order by x.at)
    from jsonb_array_elements(i.attachments) with ordinality x(e, at)), '[]'::jsonb)
  from fabrik.scope c where c.scope_id=i.scope_id and i.released_at is null and i.copied_at<now()-interval '30 minutes'
  returning i.item_id, i.scope_id, i.history, i.triage),
 counted as (select count(*) as n from released),
 by_scope as (select r.scope_id, jsonb_agg(r.item_id order by r.item_id) as items from released r
  where not r.history and r.triage is null group by r.scope_id)
 select c.n, coalesce((select jsonb_object_agg(b.scope_id, b.items) from by_scope b), '{}'::jsonb) into n, ready from counted c;
 for s in select key, value from jsonb_each(ready) loop
  perform fabrik_private.queue_triage(s.key::uuid, array(select jsonb_array_elements_text(s.value)::uuid));
 end loop;
 update fabrik_private.job set lane=want where kind='triage' and state='waiting' and lane<>want;
 return n;
end $$;
revoke all on function fabrik_private.queue_triage(uuid,uuid[]), fabrik_private.note_new_items(text,text,text,jsonb,boolean,boolean),
 fabrik_private.save_triage(uuid,jsonb), fabrik_private.release_items() from public, anon, authenticated;

-- A triage job that failed for good marks each of its items still untriaged, so no one waits for them, and no session
-- is started for them.
create or replace function fabrik_private.triage_failed() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 update fabrik_private.new_item set triage_failed_at=now()
 where triage is null and triage_failed_at is null and item_id::text in
  (select jsonb_array_elements_text(case when jsonb_typeof(new.payload->'items')='array' then new.payload->'items' else '[]'::jsonb end));
 return new;
end $$;
revoke all on function fabrik_private.triage_failed() from public, anon, authenticated;
create or replace trigger triage_failed after update of state on fabrik_private.job
 for each row when (new.kind='triage' and new.state='failed' and old.state<>'failed') execute function fabrik_private.triage_failed();

-- A file whose text file search took is a new item. A file's first version holds its whole text. A later version holds
-- only the lines it added since the version before, in order, compared by count, and is marked added; a later version
-- that added no line is none. A later version of a WhatsApp chat is titled by the chat's name and the count of its added
-- messages; a message it held before, whose sender was named since, is not added, and a version with no new message is
-- none. These are history, shown to no one: a WhatsApp chat's first save with text, even when an earlier save was
-- never read; each save of a WhatsApp chat the person archived, whose file the plugin marks with the line
-- <!-- wa-archived -->; a file under
-- files/<label>/, a watched folder's, stored within 10 minutes of that folder's first file, as its first scan is; and
-- each file once its scope has taken 20 files' items in the last 10 minutes. A copy of a connected system, a Parquet
-- file under sources/, is noted by the intake, and the files of a sessions scope and of plugins, reference and guides
-- are not noted. A source's saved attachment, under sources/<source>/attachments/<key>/, is part of the email's item
-- whose attachments list it by that path: once file search has read it, or cannot, it is marked read there, the email
-- waits for those still unread, and goes to triage when none is left. When triage already found that email suspect,
-- the attachment's chunks are withheld from search. A second version of the same attachment changes
-- nothing. Nothing here ever stops file search: a problem is a warning.
create or replace function fabrik_private.file_new_items() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare sid uuid; t text; i fabrik_private.new_item; r record; hist boolean; changed_at timestamptz; folder text; began timestamptz;
 prev uuid; added integer; chat text; item_label jsonb;
begin
 if new.object_id is null then return new; end if;
 select s.scope_id into sid from fabrik.scope s where s.code=new.bucket_id and s.code not like 'sessions\_%' and s.code not in ('plugins','reference','guides');
 if sid is null then return new; end if;
 begin
  if new.name ~ '^sources/[^/]+/attachments/[^/]+/' then
   -- An attachment of an email triage already found suspect is withheld from search as it is read.
   if exists (select 1 from fabrik_private.new_item x where x.scope_id=sid and x.object_id is null and x.source=split_part(new.name, '/', 2)
     and x.triage->>'class'='suspect' and starts_with(new.name, fabrik.fabrik_attachment_folder(x.source, x.key))) then
    update file_search.chunk set withheld=true where version_id=new.version_id and not withheld;
   end if;
   for r in update fabrik_private.new_item n set attachments=m.attachments, waiting_on=m.waiting,
     released_at=case when m.waiting=0 then coalesce(n.released_at, now()) else n.released_at end
    from (select x.item_id, x.released_at is not null as was_released, a.attachments,
      (select count(*) from jsonb_array_elements(a.attachments) e where jsonb_typeof(e)='object' and e ? 'path'
       and not coalesce(e->'read'='true'::jsonb, false))::integer as waiting
     from fabrik_private.new_item x
     cross join lateral (select jsonb_agg(case when jsonb_typeof(e)='object' and e->>'path'=new.name then e||'{"read": true}'::jsonb else e end
       order by y.at) as attachments from jsonb_array_elements(x.attachments) with ordinality y(e, at)) a
     where x.scope_id=sid and x.object_id is null and x.source=split_part(new.name, '/', 2)
      and x.attachments @> jsonb_build_array(jsonb_build_object('path', new.name))
      and not x.attachments @> jsonb_build_array(jsonb_build_object('path', new.name, 'read', true))) m
    where n.item_id=m.item_id
    returning n.item_id, n.waiting_on, n.history, n.triage is null as untriaged, m.was_released loop
    if r.waiting_on=0 and not r.was_released and not r.history and r.untriaged then
     perform fabrik_private.queue_triage(sid, array[r.item_id]);
    end if;
   end loop;
   return new;
  end if;
  if new.state<>'extracted' or (starts_with(new.name, 'sources/') and lower(new.name) like '%.parquet') then return new; end if;
  select v.version_id into prev from file_search.file_version v where v.object_id=new.object_id and v.version_id<>new.version_id
   and v.queued_at<new.queued_at and exists (select 1 from file_search.section y where y.version_id=v.version_id)
  order by v.queued_at desc limit 1;
  item_label:=jsonb_build_object('title', fabrik_private.item_line(regexp_replace(new.name, '^.*/', ''), 200));
  if prev is null then
   select left(string_agg(x.body, E'\n\n' order by x.ordinal), 100000) into t from file_search.section x where x.version_id=new.version_id;
  else
   -- Each line the version before lacks: a line it held n times is passed over the first n times it comes here. In a
   -- WhatsApp chat, a message line whose id the version before held is an old message whose sender was named since.
   with now_lines as (select z.l, x.ordinal, z.n, row_number() over (partition by z.l order by x.ordinal, z.n) as k
     from file_search.section x cross join lateral regexp_split_to_table(x.body, E'\n') with ordinality z(l, n)
     where x.version_id=new.version_id and btrim(z.l)<>''),
    before as (select z.l, count(*) as c from file_search.section x cross join lateral regexp_split_to_table(x.body, E'\n') z(l)
     where x.version_id=prev and btrim(z.l)<>'' group by z.l),
    seen as (select m[1] as id from file_search.section x cross join lateral regexp_matches(x.body, '<!-- wa:([A-Za-z0-9_.-]+) -->$', 'gn') m
     where x.version_id=prev and starts_with(new.name, 'whatsapp/'))
   select left(string_agg(a.l, E'\n' order by a.ordinal, a.n), 100000), count(*) filter (where a.l ~ '^- ')
   into t, added
   from now_lines a left join before b on b.l=a.l where a.k>coalesce(b.c, 0)
    and not exists (select 1 from seen e where e.id=substring(a.l from '<!-- wa:([A-Za-z0-9_.-]+) -->$'));
   item_label:=item_label||'{"added": true}'::jsonb;
   if starts_with(new.name, 'whatsapp/') then
    if added=0 then return new; end if;
    select substring(x.body from '^#[ ]+([^\n]*)') into chat from file_search.section x
    where x.version_id=new.version_id and x.body ~ '^#[ ]' order by x.ordinal limit 1;
    item_label:=item_label||jsonb_build_object('title', fabrik_private.item_line(added||case when added=1 then ' new message in ' else ' new messages in ' end
     ||coalesce(nullif(btrim(chat), ''), regexp_replace(new.name, '^.*/', '')), 200));
   end if;
  end if;
  if coalesce(btrim(t), '')='' then return new; end if;
  hist:=prev is null and starts_with(new.name, 'whatsapp/');
  if not hist and starts_with(new.name, 'whatsapp/') then
   hist:=exists (select 1 from file_search.section x where x.version_id=new.version_id and x.body ~ '(?n)^<!-- wa-archived -->$');
  end if;
  folder:=substring(new.name from '^files/[^/]+/');
  if not hist and folder is not null then
   select coalesce(o.updated_at, o.created_at) into changed_at from storage.objects o where o.id=new.object_id;
   select min(o.created_at) into began from storage.objects o
   where o.bucket_id=new.bucket_id and o.name like replace(replace(replace(folder, '\', '\\'), '%', '\%'), '_', '\_')||'%';
   hist:=coalesce(changed_at<began+interval '10 minutes', false);
  end if;
  if not hist then
   hist:=(select count(*) from fabrik_private.new_item n where n.scope_id=sid and n.object_id is not null
    and n.copied_at>now()-interval '10 minutes')>=20;
  end if;
  insert into fabrik_private.new_item(scope_id, source, object, key, object_id, version_id, item_date, label, text, history, released_at)
  values (sid, 'files', new.bucket_id, new.name, new.object_id, new.version_id, now(),
   item_label, case when not hist then t end, hist, now())
  on conflict (object_id, version_id) where object_id is not null do nothing
  returning * into i;
  if i.item_id is not null and not i.history then perform fabrik_private.queue_triage(sid, array[i.item_id]); end if;
 exception when others then
  raise warning 'fabrik noted no new item for the file %: %', new.name, sqlerrm;
 end;
 return new;
end $$;
revoke all on function fabrik_private.file_new_items() from public, anon, authenticated;
do $$
begin
 if to_regclass('file_search.file_version') is not null then
  create or replace trigger file_new_items after update of state on file_search.file_version
   for each row when (old.state='waiting' and new.state in ('extracted','no_text','unsupported','failed')) execute function fabrik_private.file_new_items();
 end if;
end $$;


-- ---- A person's side. ----

-- Checks that the person may give a source's rows, as take_rows does before it takes them: only a person who may read
-- and change files in the source's scope, and not a mailbox's or a calendar feed's source, which fabrik copies itself.
-- Items come only from a source's copy, so a list of items that is not empty is refused. A refusal is logged. Answers as fabrik_private.note_new_items does.
create or replace function fabrik.fabrik_note_new_items(p_source text, p_object text, p_items jsonb, p_history boolean default false)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s jsonb;
begin
 perform fabrik_private.lock_writes();
 perform fabrik_private.current_actor();
 s:=fabrik_private.source_of(p_source);
 if s is null or not ((s->>'scope')=any(array(select fabrik_storage.usable_buckets('read'))))
  or not ((s->>'scope')=any(array(select fabrik_storage.usable_buckets('edit')))) then
  return fabrik_private.log_refusal('fabrik_note_new_items', 'Refused: no source by that name is in a scope where you may change files', s->>'scope', 'model', null);
 end if;
 if exists (select 1 from fabrik_private.mailbox m where 'mail_'||replace(m.name, '-', '_')=s->>'source')
  or exists (select 1 from fabrik_private.calendar_feed f where f.source=s->>'source') then
  return fabrik_private.log_refusal('fabrik_note_new_items', 'Refused: fabrik copies this source itself', s->>'scope', 'model', null);
 end if;
 if jsonb_typeof(coalesce(p_items, '[]'::jsonb))<>'array' or jsonb_array_length(coalesce(p_items, '[]'::jsonb))>0 then
  return fabrik_private.log_refusal('fabrik_note_new_items', 'Refused: new items come from a source''s copy', s->>'scope', 'model', null);
 end if;
 return fabrik_private.note_new_items(s->>'scope', s->>'source', p_object, '[]'::jsonb, p_history);
end $$;

-- Up to p_limit triaged items, at most 50, in the scopes the person reads, copied since their read there began, that
-- they have not been shown and that are not history: suspect first, then action and promise, then know, the newest
-- first in each. An administrator reads every scope from the start. Each item gives its scope, source, object, key, who
-- it is from, its title, date, attachments, triage, and the reasons a mailbox's check found it suspect, or null. The noise items not yet shown are not listed: noise counts them, and
-- noise_ids gives the newest 200, to mark notified with the items shown. untriaged counts the items whose triage job
-- waits for a session, in the scopes where the person may change files, so may run it.
create or replace function fabrik.fabrik_waiting_items(p_limit integer default 20) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 return (with readable as (
   select s.scope_id, s.code, case when a.authority_class='administrator' then '-infinity'::timestamptz
    else coalesce((select min(z.issued_at) from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=s.scope_id
     and z.mode='standing_permission' and z.record_id is null and not z.own_records and 'read'=any(z.allowed_actions)
     and fabrik_private.authority_live(z.authorisation_id)), 'infinity'::timestamptz) end as since
   from fabrik.scope s where s.code in (select fabrik_storage.usable_buckets('read'))),
  unseen as (
   select n.*, r.code from fabrik_private.new_item n join readable r on r.scope_id=n.scope_id and n.copied_at>=r.since
   where not n.history and not exists (select 1 from fabrik_private.item_notice x where x.item_id=n.item_id and x.actor_id=a.actor_id)),
  shown as (
   select u.*, case u.triage->>'class' when 'suspect' then 0 when 'action' then 1 when 'promise' then 1 else 2 end as rank from unseen u
   where u.triage is not null and u.triage->>'class'<>'noise'
   order by rank, coalesce(u.item_date, u.copied_at) desc, u.item_id limit greatest(1, least(coalesce(p_limit, 20), 50))),
  noise as (select u.item_id, u.copied_at from unseen u where u.triage->>'class'='noise'),
  in_session as (
   select distinct e.v from fabrik_private.job j
   cross join lateral jsonb_array_elements_text(case when jsonb_typeof(j.payload->'items')='array' then j.payload->'items' else '[]'::jsonb end) e(v)
   where j.kind='triage' and j.lane='session' and j.state='waiting' and j.scope_id in (select s.scope_id from fabrik.scope s where s.code=any(fabrik_private.embedding_buckets())))
  select jsonb_build_object(
   'items', coalesce((select jsonb_agg(jsonb_build_object('item_id', i.item_id, 'scope', i.code, 'source', i.source, 'object', i.object,
     'key', i.key, 'from', i.label->>'from', 'title', i.label->>'title', 'item_date', coalesce(i.item_date, i.copied_at),
     'attachments', i.attachments, 'triage', i.triage, 'suspect', i.suspect) order by i.rank, coalesce(i.item_date, i.copied_at) desc, i.item_id) from shown i), '[]'::jsonb),
   'noise', (select count(*) from noise),
   'noise_ids', coalesce((select jsonb_agg(z.item_id order by z.copied_at desc, z.item_id)
     from (select * from noise order by copied_at desc, item_id limit 200) z), '[]'::jsonb),
   'untriaged', (select count(*) from unseen u where u.triage is null and u.triage_failed_at is null and u.item_id::text in (select v from in_session))));
end $$;

-- Marks the items p_item_ids shown to the person, in the scopes they read, noise items included. Returns how many it
-- marked.
create or replace function fabrik.fabrik_mark_notified(p_item_ids uuid[]) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; readable uuid[]; marked integer;
begin
 perform fabrik_private.lock_writes();
 a:=fabrik_private.current_actor();
 readable:=array(select s.scope_id from fabrik.scope s where s.code in (select fabrik_storage.usable_buckets('read')));
 insert into fabrik_private.item_notice(item_id, actor_id)
 select n.item_id, a.actor_id from fabrik_private.new_item n where n.item_id=any(coalesce(p_item_ids, '{}')) and n.scope_id=any(readable)
 on conflict (item_id, actor_id) do nothing;
 get diagnostics marked=row_count;
 return jsonb_build_object('marked', marked);
end $$;

-- Keeps what triage says of one item, as fabrik_private.save_triage does, for the person holding the item's triage job:
-- the item is in a scope where they may read and change files, it has no triage yet, and a triage job that names it is
-- claimed by them, with its claim still holding. A refusal is logged.
create or replace function fabrik.fabrik_save_triage(p_item_id uuid, p_triage jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; code text; untriaged boolean; held uuid;
begin
 perform fabrik_private.lock_writes();
 a:=fabrik_private.current_actor();
 -- The job is held before the item, in the order fabrik_finish_job takes them when a failed job marks its items.
 select j.job_id into held from fabrik_private.job j
 where j.kind='triage' and j.state='claimed' and j.claimed_by=a.actor_id and fabrik_private.job_claim_holds(j.claimed_at)
  and j.payload->'items' ? p_item_id::text
 limit 1 for share;
 select s.code, i.triage is null into code, untriaged from fabrik_private.new_item i join fabrik.scope s on s.scope_id=i.scope_id
 where i.item_id=p_item_id for update of i;
 if code is null or not (code=any(array(select fabrik_storage.usable_buckets('read'))))
  or not (code=any(array(select fabrik_storage.usable_buckets('edit')))) then
  return fabrik_private.log_refusal('fabrik_save_triage', 'Refused: no new item by that id is in a scope where you may change files', code, null, null);
 end if;
 if not untriaged or held is null then
  return fabrik_private.log_refusal('fabrik_save_triage', 'Refused: triage is saved by the person holding the item''s triage job', code, null, null);
 end if;
 return fabrik_private.save_triage(p_item_id, p_triage);
end $$;

-- The untriaged items of p_item_ids, as a session's triage reads them, in scopes where the person may read and change
-- files: each one's scope, source, object, key, who it is from, its title, date, whether the person sent it, whether its
-- text is only the lines a file added, its text, attachments, and the reasons a mailbox's check found it suspect, or null. An item that is
-- triaged, history, or in another scope is left out.
create or replace function fabrik.fabrik_get_new_items(p_item_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare b text[];
begin
 perform fabrik_private.read_actor();
 b:=array(select fabrik_storage.usable_buckets('read') intersect select fabrik_storage.usable_buckets('edit'));
 return jsonb_build_object('items', coalesce((select jsonb_agg(jsonb_build_object('item_id', n.item_id, 'scope', s.code, 'source', n.source,
   'object', n.object, 'key', n.key, 'from', n.label->>'from', 'title', n.label->>'title', 'item_date', coalesce(n.item_date, n.copied_at),
   'sent', n.sent, 'added', coalesce(n.label->'added'='true'::jsonb, false), 'text', n.text, 'attachments', n.attachments, 'suspect', n.suspect)
   order by n.copied_at, n.item_id)
  from fabrik_private.new_item n join fabrik.scope s on s.scope_id=n.scope_id
  where n.item_id=any(coalesce(p_item_ids, '{}')) and n.triage is null and not n.history and s.code=any(b)), '[]'::jsonb));
end $$;
-- The folder a row's attachments are saved in, as the intake's attachmentFolder writes it: sources/<source>/attachments/
-- <key>/, with each character of the key other than a letter, a digit, _, . or - written as _. When that changes the
-- key, or the key is empty, only dots or over 200 characters, the folder is the cleaned key cut to 190 characters, then
-- - and the first 8 hex digits of the key's SHA-256, so two keys never share a folder. Null for a source name fabrik
-- does not take.
create or replace function fabrik.fabrik_attachment_folder(p_source text, p_key text) returns text
language sql stable set search_path=pg_catalog as $$
 select 'sources/'||p_source||'/attachments/'||case when k.c=p_key and length(p_key) between 1 and 200 and p_key !~ '^\.+$' then p_key
  else left(k.c, 190)||'-'||left(encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex'), 8) end||'/'
 from (select regexp_replace(coalesce(p_key, ''), '[^A-Za-z0-9_.-]', '_', 'g') as c) k
 where p_source ~ '^[a-z][a-z0-9_]{0,62}$'
$$;
revoke all on function fabrik.fabrik_note_new_items(text,text,jsonb,boolean), fabrik.fabrik_waiting_items(integer),
 fabrik.fabrik_mark_notified(uuid[]), fabrik.fabrik_save_triage(uuid,jsonb), fabrik.fabrik_get_new_items(uuid[]),
 fabrik.fabrik_attachment_folder(text,text) from public, anon;
grant execute on function fabrik.fabrik_note_new_items(text,text,jsonb,boolean), fabrik.fabrik_waiting_items(integer),
 fabrik.fabrik_mark_notified(uuid[]), fabrik.fabrik_save_triage(uuid,jsonb), fabrik.fabrik_get_new_items(uuid[]),
 fabrik.fabrik_attachment_folder(text,text) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8zg. Files' text read on the person's own computer. Upgrade 0042-text-on-the-device.
-- ===================================================================
-- A person's computer reads a waiting file's text first, as it makes vectors, in the scopes where they may open files
-- and add or change them. The hosted worker reads only what no computer read after worker_wait(). It needs file
-- search's upgrade 0018-text-on-the-device.
-- Claims up to p_limit waiting files, at most 20, for 10 minutes, and says how many wait in the person's scopes, as
-- waiting, stopping at 10,000. With p_limit 0 it claims nothing. With p_file it claims that file alone. A file over
-- 50 MB is left to the hosted worker.
create or replace function fabrik.fabrik_claim_text(p_limit integer default 5, p_file uuid default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; claimed jsonb;
begin
 a:=fabrik_private.current_actor();
 if p_limit is null or p_limit not between 0 and 20 then raise exception 'p_limit is 0 through 20' using errcode='22023'; end if;
 if to_regprocedure('file_search.claim_text_for_device(uuid,text[],integer,uuid)') is null then
  raise exception 'This project''s file search reads files in a hosted function alone: ask the administrator to apply file search''s upgrade 0018-text-on-the-device' using errcode='55000';
 end if;
 b:=fabrik_private.embedding_buckets();
 select coalesce(jsonb_agg(jsonb_build_object('version_id',c.version_id,'file',c.object_id,'bucket',c.bucket_id,'name',c.name,
  'size',c.size,'mimetype',c.mimetype)),'[]'::jsonb) into claimed
 from file_search.claim_text_for_device(a.actor_id,b,p_limit,p_file) c;
 return jsonb_build_object('claimed',claimed,'claim_minutes',10,'waiting',file_search.waiting_text_for_device(b));
end $$;

-- Keeps the text the person's computer read of a file it claimed: p_outcome is extracted, no_text, unsupported or
-- failed, and p_chunks, p_sections and p_chunker are as file-search-worker gives them. Refused for a file not claimed by
-- the person, a claim over 10 minutes old, or a file in a scope where they may no longer add or change files.
create or replace function fabrik.fabrik_record_text(p_version_id uuid, p_outcome text, p_chunks jsonb default null, p_error text default null,
 p_sections jsonb default null, p_chunker smallint default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; n integer;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.record_text_for_device(uuid,text[],uuid,text,jsonb,text,jsonb,smallint)') is null then
  raise exception 'This project''s file search reads files in a hosted function alone: ask the administrator to apply file search''s upgrade 0018-text-on-the-device' using errcode='55000';
 end if;
 n:=file_search.record_text_for_device(a.actor_id, fabrik_private.embedding_buckets(), p_version_id, p_outcome, p_chunks, p_error, p_sections, p_chunker);
 return jsonb_build_object('version_id',p_version_id,'chunks',n,
  'state',(select v.state from file_search.file_version v where v.version_id=p_version_id));
end $$;
revoke all on function fabrik.fabrik_claim_text(integer,uuid), fabrik.fabrik_record_text(uuid,text,jsonb,text,jsonb,smallint) from public, anon;
grant execute on function fabrik.fabrik_claim_text(integer,uuid), fabrik.fabrik_record_text(uuid,text,jsonb,text,jsonb,smallint) to authenticated;
notify pgrst, 'reload schema';

-- ===================================================================
-- 8zh. Files' text read on the computer as a device job. Upgrade 0043-extract-jobs.
-- ===================================================================
-- A file that waits for its text gets an extract job, for the computer of a person who may change files in its scope,
-- as a file whose text is taken gets an embed job. It needs file search's upgrade 0018-text-on-the-device; without it,
-- no job is added and the hosted worker reads the file as before. Once the file has waited worker_wait(), the job moves
-- to the hosted lane, where it is closed, since file search's own worker then reads the file: an extract job names no
-- hosted function.
insert into fabrik_private.job_settings(kind) values ('extract') on conflict (kind) do nothing;

-- Adds the extract job of a file version that waits for its text. A job that cannot be added never stops file search:
-- the file waits for the worker as before, and a warning names the reason.
create or replace function fabrik_private.file_read_jobs() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='UPDATE' and old.state='waiting' then return new; end if;
 if new.object_id is null or not exists (select 1 from fabrik.scope s where s.code=new.bucket_id)
  or to_regprocedure('file_search.claim_text_for_device(uuid,text[],integer,uuid)') is null then return new; end if;
 begin
  perform fabrik_private.enqueue_job('device', 'extract', new.bucket_id,
   jsonb_build_object('file', new.object_id, 'name', new.name, 'version', new.version_id), 4, 'extract:'||new.object_id, false,
   file_search.worker_wait());
 exception when others then
  raise warning 'fabrik added no extract job for the file %: %', new.name, sqlerrm;
 end;
 return new;
end $$;
revoke all on function fabrik_private.file_read_jobs() from public, anon, authenticated;
do $$
begin
 if to_regclass('file_search.file_version') is not null then
  create or replace trigger file_read_jobs after insert or update of state on file_search.file_version
   for each row when (new.state='waiting') execute function fabrik_private.file_read_jobs();
 end if;
end $$;

-- Closes each extract job no computer holds once its file no longer waits for its text, or once it has moved to the
-- hosted lane, where file search's own worker reads the file. Checks at most 500 jobs in the device lane a call. Returns
-- how many it closed.
create or replace function fabrik_private.close_extract_jobs() returns integer
language plpgsql volatile security definer set search_path=pg_catalog set enable_seqscan to off as $$
declare n integer; m integer;
begin
 if to_regclass('file_search.file_version') is null then return 0; end if;
 update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
  result=jsonb_build_object('closed_by', 'fabrik', 'reason', 'File search''s hosted worker reads the file')
 where j.kind='extract' and j.lane='hosted' and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)));
 get diagnostics n=row_count;
 with batch as materialized (
  select j.job_id, (j.payload->>'file')::uuid as file from fabrik_private.job j
  where j.kind='extract' and j.state in ('waiting','claimed') and (j.state='waiting' or not fabrik_private.job_claim_holds(j.claimed_at))
  order by j.swept_at nulls first, j.created_at limit 500 for update skip locked),
 judged as materialized (
  select b.job_id, (select 1 from file_search.file_version v
    where v.object_id=b.file and v.state='waiting' and v.attempts<5 limit 1) is null as finished
  from batch b),
 swept as (
  update fabrik_private.job j set swept_at=clock_timestamp(),
   state=case when g.finished then 'done' else j.state end,
   finished_at=case when g.finished then clock_timestamp() else j.finished_at end,
   result=case when g.finished then jsonb_build_object('closed_by', 'fabrik', 'reason', 'The file no longer waits for its text') else j.result end
  from judged g where j.job_id=g.job_id
  returning g.finished)
 select count(*) filter (where finished) into m from swept;
 return n+m;
end $$;
revoke all on function fabrik_private.close_extract_jobs() from public, anon, authenticated;

-- Called every minute by the schedule schedule.sql sets up. Moves each device job past its fallback_after to the hosted
-- lane, fails each job whose fifth claim ran out, closes the extract, embed and connections jobs with nothing left to do, ends
-- each claim that ran out, releases each new item that waited 30 minutes for its attachments, and calls the hosted
-- function of each kind job_settings switches on while one of its jobs waits in the hosted lane. Returns how many
-- functions it called.
create or replace function fabrik_private.jobs_dispatch() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare address text; secret text; k record; called integer:=0;
begin
 update fabrik_private.job set lane='hosted', state='waiting'
 where lane='device' and fallback_after is not null and created_at+fallback_after<clock_timestamp() and attempts<5
  and (state='waiting' or (state='claimed' and not fabrik_private.job_claim_holds(claimed_at)));
 update fabrik_private.job set state='failed', finished_at=clock_timestamp(), error=coalesce(error, 'No answer after five attempts')
 where state='claimed' and attempts>=5 and not fabrik_private.job_claim_holds(claimed_at);
 perform fabrik_private.close_extract_jobs();
 perform fabrik_private.close_embed_jobs();
 perform fabrik_private.close_connections_jobs();
 perform fabrik_private.end_lapsed_claims();
 perform fabrik_private.release_items();
 for k in select s.kind, s.hosted_function from fabrik_private.job_settings s
  where s.hosted_on and s.hosted_function is not null
   and exists (select 1 from fabrik_private.job j where j.lane='hosted' and j.kind=s.kind and j.state='waiting')
  order by s.kind loop
  if address is null then
   select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
   select decrypted_secret into secret from vault.decrypted_secrets where name='fabrik_jobs_secret';
   if address is null or secret is null then
    raise exception 'The project address or the jobs secret is missing from Vault: run schedule.sql' using errcode='55000';
   end if;
  end if;
  perform net.http_post(url:=address||'/functions/v1/'||k.hosted_function, body:=jsonb_build_object('kind', k.kind),
   headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret), timeout_milliseconds:=150000);
  called:=called+1;
 end loop;
 return called;
end $$;
revoke all on function fabrik_private.jobs_dispatch() from public, anon, authenticated;

-- Each file already waiting for its text gets its extract job, waiting worker_wait() from now.
do $$
begin
 if to_regclass('file_search.file_version') is not null
  and to_regprocedure('file_search.claim_text_for_device(uuid,text[],integer,uuid)') is not null then
  perform fabrik_private.enqueue_job('device', 'extract', v.bucket_id,
   jsonb_build_object('file', v.object_id, 'name', v.name, 'version', v.version_id), 4, 'extract:'||v.object_id, false,
   file_search.worker_wait())
  from file_search.file_version v
  where v.state='waiting' and v.attempts<5 and v.object_id is not null and exists (select 1 from fabrik.scope s where s.code=v.bucket_id);
 end if;
end $$;

-- Ask in Slack, as upgrade 0051 adds it. slack_person ties a Slack user, in one workspace, to one actor. Only the
-- slack-events function's Sign in with Slack callback writes a row, once the person's own Slack sign-in gives the email
-- they sign in to fabrik with. Their Disconnect deletes it, and no administrator and no tool writes one. slack_event_seen
-- keeps each Slack event's id, and each Slack sign-in's state once it is used, for an hour, so a retried event is
-- answered once and a sign-in link works once. Neither holds a question or an answer. Only the slack-events function
-- reads or changes them.
set role fabrik_owner;
create table if not exists fabrik_private.slack_person (
 team_id text not null check (team_id ~ '^[TE][A-Z0-9]{2,30}$'),
 slack_user text not null check (slack_user ~ '^[UW][A-Z0-9]{2,30}$'),
 actor_id uuid not null,
 at timestamptz not null default now(),
 primary key (team_id, slack_user)
);
create index if not exists slack_person_actor on fabrik_private.slack_person (actor_id);
create table if not exists fabrik_private.slack_event_seen (
 event_id text primary key check (length(event_id) between 1 and 200),
 at timestamptz not null default now()
);
create index if not exists slack_event_seen_at on fabrik_private.slack_event_seen (at);
alter table fabrik_private.slack_person enable row level security;
alter table fabrik_private.slack_event_seen enable row level security;
revoke all on fabrik_private.slack_person, fabrik_private.slack_event_seen from public, anon, authenticated;
reset role;

-- The Auth user an actor's Slack questions are read as, or null: the actor has a sign-in, and it and the person
-- accountable for it are enabled. The slack-events function calls it, as the postgres login, before it ties a Slack user
-- to the actor and before each answer.
create or replace function fabrik_private.slack_actor_ok(p_actor uuid) returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select a.auth_user_id from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
 where a.actor_id=p_actor and a.enabled and h.enabled and a.auth_user_id is not null
$$;
revoke all on function fabrik_private.slack_actor_ok(uuid) from public, anon, authenticated, service_role;

-- Approvals sent to Slack, as upgrade 0054 adds them. slack_approval keeps each change sent to a person's Slack for
-- their approval: who asked, who approves, the exact request, why, when it expires, and where in Slack it went. A click
-- of Approve gives the approver's own approval of the exact request, with fabrik_approve_change, and keeps its id here.
-- Only the slack-events function reads or changes it.
set role fabrik_owner;
create table if not exists fabrik_private.slack_approval (
 approval_id uuid primary key,
 requester_actor_id uuid not null,
 approver_actor_id uuid not null,
 request jsonb not null,
 reason text not null check (length(reason) between 1 and 2000),
 requested_at timestamptz not null default now(),
 expires_at timestamptz not null,
 state text not null default 'pending' check (state in ('pending', 'approved', 'rejected')),
 decided_at timestamptz,
 authorisation_id uuid,
 team_id text not null check (team_id ~ '^[TE][A-Z0-9]{2,30}$'),
 slack_user text not null check (slack_user ~ '^[UW][A-Z0-9]{2,30}$'),
 channel text check (channel ~ '^D[A-Z0-9]{2,30}$'),
 ts text check (ts ~ '^[0-9]{1,12}\.[0-9]{1,10}$')
);
create index if not exists slack_approval_requested on fabrik_private.slack_approval (requested_at);
alter table fabrik_private.slack_approval enable row level security;
revoke all on fabrik_private.slack_approval from public, anon, authenticated;
reset role;

-- The approval of a change, kept for the slack-events function to send to the approver's Slack. It runs as the
-- requester, whose sign-in the function has set in request.jwt.claims, and checks the request's shape, the scope checks
-- fabrik_approve_change makes of the requester, with assert_request_scope, so a scope or record the requester can't use is
-- refused before anything is kept or sent, that the approver is the person who
-- approves changes there (its owner in a private scope, else an administrator), that the approver is not the
-- requester, and that the approver's Slack account is connected. One refusal covers every way the approver fails, so
-- it tells nobody who is an administrator or who has connected Slack. It answers what the direct message shows: the
-- change whole, each link with its relation and the title of the version it points at. The approval is good for 72 hours. Approvals more than 30 days past their time are deleted, at most
-- 100 a call.
create or replace function fabrik_private.slack_approval_ask(p_approver_email text, p_request jsonb, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare r fabrik.actor; p fabrik.actor; own uuid; s fabrik.scope; rec fabrik.record; latest text; team text; slack_user text; links jsonb:='[]'; id uuid:=gen_random_uuid();
 why text:=btrim(coalesce(p_reason,'')); exp timestamptz:=clock_timestamp()+interval '72 hours';
begin
 r:=fabrik_private.current_actor();
 if jsonb_typeof(p_request)<>'object' then raise exception 'Give the change as the request its preview gave' using errcode='22023'; end if;
 if why='' or length(why)>2000 then raise exception 'Say why the change is asked for, in at most 2000 characters' using errcode='22023'; end if;
 if p_request ? 'operation' then perform fabrik_private.validate_deletion(p_request);
 else perform fabrik_private.validate_shape(p_request); end if;
 -- The checks fabrik_approve_change makes of the requester when the approver approves: the scope is enabled, the record
 -- is one they read there, or a new one they may make there, and each link's target is one they read in that scope.
 perform fabrik_private.assert_request_scope(p_request, r.actor_id);
 select * into s from fabrik.scope where scope_id=(p_request->>'scope_id')::uuid and enabled;
 select * into rec from fabrik.record where record_id=(p_request->>'record_id')::uuid;
 if found then
  select v.title into latest from fabrik.record_version v where v.record_id=rec.record_id order by v.version_number desc limit 1;
 end if;
 if not p_request ? 'operation' then
  select coalesce(jsonb_agg(jsonb_build_object('relation', l->>'relation', 'to', v.title, 'note', l->>'note', 'locator', l->>'locator')
   order by n), '[]')
  into links from jsonb_array_elements(coalesce(p_request->'links', '[]')) with ordinality as e(l, n)
  left join fabrik.record_version v on v.version_id=(l->>'target_version_id')::uuid;
 end if;
 own:=fabrik_private.scope_owner(s.scope_id);
 select x.* into p from fabrik.actor x join auth.users u on u.id=x.auth_user_id
 where lower(u.email)=lower(btrim(coalesce(p_approver_email,''))) and x.actor_kind='human' and fabrik_private.slack_actor_ok(x.actor_id) is not null;
 if found and p.actor_id=r.actor_id then raise exception 'Approve your own change in Claude, not in Slack' using errcode='22023'; end if;
 select t.team_id, t.slack_user into team, slack_user from fabrik_private.slack_person t where t.actor_id=p.actor_id order by t.at desc limit 1;
 if p.actor_id is null or slack_user is null or (own is not null and p.actor_id<>own) or (own is null and p.authority_class<>'administrator') then
  raise exception 'That person can''t approve this change in Slack. The approver is an administrator, or a private scope''s owner, who has connected their Slack account on the Slack card' using errcode='42501';
 end if;
 delete from fabrik_private.slack_approval where approval_id in (select approval_id from fabrik_private.slack_approval
  where requested_at < now() - interval '33 days' and expires_at < now() - interval '30 days' order by requested_at limit 100);
 insert into fabrik_private.slack_approval(approval_id, requester_actor_id, approver_actor_id, request, reason, expires_at, team_id, slack_user)
 values (id, r.actor_id, p.actor_id, p_request, why, exp, team, slack_user);
 return jsonb_build_object('approval_id', id, 'state', 'pending', 'requester_name', r.display_name, 'approver_name', p.display_name,
  'scope', s.display_name, 'kind', p_request->>'kind', 'record_title', coalesce(latest, p_request->>'title'),
  'change', case when p_request ? 'operation' then 'deletion' when latest is null then 'new record' else 'new version' end,
  'title', p_request->>'title', 'change_reason', p_request->>'reason', 'payload', p_request->'payload',
  'links', links, 'dependents', jsonb_array_length(coalesce(p_request->'dependents', '[]'::jsonb)),
  'reason', why, 'requested_at', now(), 'expires_at', exp, 'team_id', team, 'slack_user', slack_user);
end $$;

-- Where in Slack an approval went, once its direct message is posted.
create or replace function fabrik_private.slack_approval_sent(p_approval uuid, p_channel text, p_ts text) returns void
language sql volatile security definer set search_path=pg_catalog as $$
 update fabrik_private.slack_approval set channel=p_channel, ts=p_ts where approval_id=p_approval and state='pending'
$$;

-- One click of Approve or Reject. It counts only from the Slack user and workspace the approval was sent to, while that
-- Slack user is still tied to the approver and the approver is enabled, while the approval waits and is in time. Approve
-- gives the approver's own approval of the exact request with fabrik_approve_change, as the approver at aal1, so fabrik's
-- own checks decide it, its expiry the approval's own; Reject records the decision alone. A second click changes
-- nothing. It answers the approval as it now stands, with already true after a second click.
create or replace function fabrik_private.slack_approval_decide(p_approval uuid, p_team text, p_slack_user text, p_decision text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare x fabrik_private.slack_approval; uid uuid; got jsonb; already boolean:=false;
begin
 if p_decision not in ('approved', 'rejected') then raise exception 'The decision is approved or rejected' using errcode='22023'; end if;
 select * into x from fabrik_private.slack_approval where approval_id=p_approval for update;
 if not found then raise exception 'fabrik has no such approval' using errcode='22023'; end if;
 if x.team_id<>p_team or x.slack_user<>p_slack_user
  or not exists(select 1 from fabrik_private.slack_person t where t.team_id=p_team and t.slack_user=p_slack_user and t.actor_id=x.approver_actor_id) then
  raise exception 'This approval was sent to someone else' using errcode='42501';
 end if;
 uid:=fabrik_private.slack_actor_ok(x.approver_actor_id);
 if uid is null then raise exception 'Your fabrik account isn''t enabled' using errcode='42501'; end if;
 if x.state<>'pending' then already:=true;
 elsif x.expires_at<=clock_timestamp() then raise exception 'This approval expired' using errcode='22023';
 elsif p_decision='rejected' then
  update fabrik_private.slack_approval set state='rejected', decided_at=now() where approval_id=p_approval returning * into x;
 else
  if fabrik_private.second_factor_missing(uid, 'aal1') then
   raise exception 'Your business asks administrators for a code from their authenticator app, which Slack can''t give. Approve it in Claude instead' using errcode='42501';
  end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  got:=fabrik.fabrik_approve_change(x.approval_id, x.requester_actor_id, x.request, x.expires_at, x.reason);
  perform set_config('request.jwt.claims', '', true);
  if got ? 'refused' then raise exception '%', got->>'problem' using errcode='42501'; end if;
  update fabrik_private.slack_approval set state='approved', decided_at=now(), authorisation_id=(got->>'authorisation_id')::uuid
  where approval_id=p_approval returning * into x;
 end if;
 return jsonb_build_object('approval_id', x.approval_id, 'state', x.state, 'decided_at', x.decided_at, 'already', already,
  'authorisation_id', x.authorisation_id, 'channel', x.channel, 'ts', x.ts, 'expires_at', x.expires_at,
  'approver_name', fabrik_private.actor_name(x.approver_actor_id), 'requester_name', fabrik_private.actor_name(x.requester_actor_id));
end $$;

-- An approval sent to Slack, for its requester or its approver: where it stands, and once approved, the id the
-- requester's save passes as its p_authorisation_id.
create or replace function fabrik_private.slack_approval_status(p_actor uuid, p_approval uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('approval_id', x.approval_id, 'state', case when x.state='pending' and x.expires_at<=now() then 'expired' else x.state end,
  'requested_at', x.requested_at, 'expires_at', x.expires_at, 'decided_at', x.decided_at, 'authorisation_id', x.authorisation_id,
  'request_id', x.request->>'request_id', 'approver_name', fabrik_private.actor_name(x.approver_actor_id),
  'requester_name', fabrik_private.actor_name(x.requester_actor_id))
 from fabrik_private.slack_approval x where x.approval_id=p_approval and p_actor in (x.requester_actor_id, x.approver_actor_id)
$$;
revoke all on function fabrik_private.slack_approval_ask(text,jsonb,text), fabrik_private.slack_approval_sent(uuid,text,text),
 fabrik_private.slack_approval_decide(uuid,text,text,text), fabrik_private.slack_approval_status(uuid,uuid)
 from public, anon, authenticated, service_role;

insert into fabrik_private.schema_upgrade(id) values ('0001-baseline'), ('0002-set-based-lookups'), ('0003-second-factor'), ('0004-graph-reader'), ('0005-private-sessions'), ('0006-record-source'), ('0007-ported-tools'), ('0008-mailbox'), ('0009-save-version-check'), ('0010-mail-send'), ('0011-mail-signature'), ('0012-public-agent'), ('0013-public-agent-sitekey'), ('0014-public-agents'), ('0015-public-exchanges'), ('0016-waiting-for-classes'), ('0017-glossary-tags'), ('0018-unextracted-terms'), ('0019-shared-logins'), ('0020-own-records-set'), ('0021-public-agent-topic'), ('0022-public-agent-greeting'), ('0023-public-agent-pass'), ('0024-add-person'), ('0025-vault-keys'), ('0026-vault-only'), ('0027-vault-restore-cancel'), ('0028-vault-recovery-holders'), ('0029-served-content'), ('0030-embed-on-the-device'), ('0031-job-queue'), ('0032-sources'), ('0033-sources-fixes'), ('0034-matches-and-renames'), ('0035-keep-current'), ('0036-intake'), ('0037-new-key-needs-fields'), ('0038-fetched-rows-win'), ('0039-triage-by-job-holder'), ('0040-file-items-added-lines'), ('0041-chat-first-read-save-history'), ('0042-text-on-the-device'), ('0043-extract-jobs'), ('0044-bounded-job-sweep'), ('0045-connector-refresh'), ('0046-pulls-connector-only'), ('0047-pulls-by-account'), ('0048-work-status'), ('0049-read-grants-plan'), ('0050-grant-lookup'), ('0051-slack'), ('0052-claim-counts-by-file'), ('0053-archived-chats-not-triaged'), ('0054-slack-approvals'), ('0055-record-embeddings');

-- ===================================================================
-- Next: bootstrap.sql creates the first administrator, the first scope
-- and each later user. tests.sql checks this setup and rolls back.
-- ===================================================================
