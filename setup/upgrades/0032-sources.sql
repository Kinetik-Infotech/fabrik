-- 0032-sources
-- base: c54e4e7
-- redeploy: fabrik-apps, source-pull, source-query
-- Living memory: the systems a person connects in Claude are copied as Parquet into their scopes' Storage, and Data
-- mapper, an application actor, saves what they hold. A source is a model record titled "Source: <name>" in the
-- systems scope or a systems_<name> scope. fabrik_list_sources lists them, fabrik_query_scope says whether the person
-- may read one's copies and where they are, and fabrik_add_source_job queues its jobs. fabrik_save_matches keeps the
-- records two sources hold for the same thing, each with its reason, from the claimant of a match or match_judge job,
-- and skips a pair a person split. fabrik_confirm_match splits or joins a pair in the person's name. fabrik_get_same_as,
-- fabrik_find_entities and fabrik_get_entity read them within the person's grants. fabrik_map_term,
-- fabrik_map_dictionary and fabrik_map_relation_type save the glossary, the data dictionary and relation types in Data
-- mapper's name for the claimant of a propose_terms job: in the reference scope, or, for a ringfenced system, in its own
-- systems_<name> scope alone, where only its readers see them in fabrik_get_reference. fabrik_set_source_hosted
-- switches a source's hosted pulls on or off, every one off until an administrator keeps its key. Each week the
-- schedule queues a drift job for each source's objects, and every 15 minutes a hosted pull for each source switched
-- on. The same text is in setup.sql.
-- Safe to run twice. Run as the postgres login.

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
create table if not exists fabrik_private.source_hosted (
 source text primary key check (source ~ '^[a-z][a-z0-9_]{0,62}$'),
 hosted boolean not null default false,
 record_id uuid,
 api jsonb not null default '{}'::jsonb check (jsonb_typeof(api)='object'),
 cursors jsonb not null default '{}'::jsonb check (jsonb_typeof(cursors)='object'),
 changed_by uuid not null references fabrik.actor(actor_id),
 changed_at timestamptz not null default clock_timestamp()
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

-- A term as the glossary or the scope p_scope holds it: {term, kind}, matched in any case, or null.
create or replace function fabrik_private.known_term(p_scope uuid, p_term text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(
  (select jsonb_build_object('term', g.term, 'kind', g.kind) from fabrik.glossary_term g where lower(g.term)=lower(btrim(coalesce(p_term,''))) limit 1),
  (select jsonb_build_object('term', e.nodes->0->'attributes'->>'term', 'kind', e.nodes->0->'attributes'->>'kind')
   from fabrik_private.ringfenced_entries(p_scope) e
   where e.src='fabrik_save_term' and lower(e.nodes->0->'attributes'->>'term')=lower(btrim(coalesce(p_term,''))) limit 1))
$$;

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
     'type', n->'attributes'->>'type', 'required', n->'attributes'->'required', 'term', n->'attributes'->>'term', 'meaning', n->'attributes'->>'meaning',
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
 nodes jsonb; col text; n int:=0; rid uuid; latest jsonb; req jsonb; kind text;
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
   col:=btrim(coalesce(x->>'column',''));
   if col !~ '^[a-z][a-z0-9_]{0,62}$' then raise exception 'A field''s name is lower case letters, digits and underscores, starting with a letter: "%"',col using errcode='22023'; end if;
   if nodes @> jsonb_build_array(jsonb_build_object('id','column:'||col)) then raise exception 'The field % is given twice',col using errcode='22023'; end if;
   if length(btrim(coalesce(x->>'type',''))) not between 1 and 40 then raise exception 'The field % has a type of 1 to 40 characters',col using errcode='22023'; end if;
   if jsonb_typeof(x->'required') is distinct from 'boolean' then raise exception 'The field % says whether it is required, true or false',col using errcode='22023'; end if;
   if length(btrim(coalesce(x->>'meaning',''))) not between 1 and 1000 then raise exception 'The field % has a meaning of 1 to 1000 characters',col using errcode='22023'; end if;
   e:=case when coalesce(btrim(x->>'term'),'')<>'' then fabrik_private.known_term(sid, x->>'term') end;
   if coalesce(btrim(x->>'term'),'')<>'' and e is null then
    raise exception 'The field % holds "%", which is not in the glossary or in %',col,btrim(x->>'term'),code using errcode='23514';
   end if;
   nodes:=nodes||jsonb_build_array(jsonb_build_object('id','column:'||col,'type','column','label',col,'attributes',jsonb_build_object(
    'column',col,'type',btrim(x->>'type'),'required',x->'required','term',e->>'term','meaning',btrim(x->>'meaning'))));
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

-- A source as a person reads it: where its copies are, its objects and whether its hosted pulls are on.
create or replace function fabrik_private.source_json(p_source text, p_scope text, p_record uuid, p_detail jsonb) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('source', p_source, 'system', coalesce(p_detail->>'system', p_source), 'via', p_detail->>'via',
  'scope', p_scope, 'bucket', p_scope, 'folder', 'sources/'||p_source||'/', 'record_id', p_record,
  'ringfenced', p_scope<>'systems', 'hosted', coalesce((select h.hosted from fabrik_private.source_hosted h where h.source=p_source), false),
  'objects', coalesce(p_detail->'objects', '[]'::jsonb),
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
language plpgsql stable security definer set search_path=pg_catalog as $$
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
 select case when p_kind in ('pull','propose_terms','match_judge','review','query') then 'session'
  when p_kind in ('profile','match','drift') then 'device' end
$$;

-- Queues a job for a source: pull, propose_terms, match_judge, review and query in a session; profile, match and drift
-- on a person's computer. Only a person who may open and change files in the source's scope queues one. A pull,
-- profile, propose_terms or drift job for an object that already waits is not queued twice. A pull is always a
-- session's: only the schedule queues a hosted pull, for a source whose hosted pulls are on.
create or replace function fabrik.fabrik_add_source_job(p_source text, p_kind text, p_payload jsonb default '{}'::jsonb, p_object text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s jsonb; lane text:=fabrik_private.source_job_lane(p_kind); id uuid; dedupe text; field text; kept jsonb; dropped integer:=0;
begin
 perform fabrik_private.current_actor();
 if lane is null then raise exception 'A source''s job is pull, profile, propose_terms, match, match_judge, review, drift or query' using errcode='22023'; end if;
 if p_payload is not null and jsonb_typeof(p_payload)<>'object' then raise exception 'A job''s payload is a JSON object' using errcode='22023'; end if;
 if pg_column_size(p_payload)>262144 then raise exception 'A job''s payload is 256 KB at most' using errcode='22023'; end if;
 s:=fabrik_private.source_of(p_source);
 if s is null or not ((s->>'scope')=any(fabrik_private.embedding_buckets())) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: no source by that name is in a scope where you may change files', s->>'scope', 'model', null);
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
 id:=fabrik_private.enqueue_job(lane, p_kind, s->>'scope',
  coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('source', s->>'source')||case when nullif(btrim(p_object),'') is not null then jsonb_build_object('object', btrim(p_object)) else '{}'::jsonb end,
  case p_kind when 'pull' then 5 when 'review' then 3 when 'query' then 2 else 6 end, dedupe);
 return jsonb_build_object('job_id', id, 'lane', lane, 'kind', p_kind, 'scope', s->>'scope')||case when dropped>0 then jsonb_build_object('dropped', dropped) else '{}'::jsonb end;
end $$;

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
 values ((s->>'scope_id')::uuid, k->>'source', k->>'object', k->>'key', p_entity, coalesce(nullif(btrim(k->>'label'),''), r.label),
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
  if ra.same_as_id is null then perform fabrik_private.join_entity(ka, e, 1, why, a.actor_id, a.actor_id); end if;
  perform fabrik_private.join_entity(kb, e, 1, why, a.actor_id, a.actor_id, true);
 else
  insert into fabrik_private.not_same(a_source, a_object, a_key, b_source, b_object, b_key, split_by, reason)
  values (lo->>'source', lo->>'object', lo->>'key', hi->>'source', hi->>'object', hi->>'key', a.actor_id, btrim(p_reason))
  on conflict (a_source, a_object, a_key, b_source, b_object, b_key) where lifted_at is null do nothing;
  if ra.same_as_id is not null and rb.same_as_id is not null and ra.entity_id=rb.entity_id then
   perform fabrik_private.join_entity(kb, gen_random_uuid(), 1, why, a.actor_id, a.actor_id, true);
  end if;
 end if;
 return jsonb_build_object('same', p_same, 'a', fabrik_private.same_as_json(fabrik_private.same_as_row(ka)),
  'b', fabrik_private.same_as_json(fabrik_private.same_as_row(kb)));
end $$;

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
language plpgsql stable security definer set search_path=pg_catalog as $$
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
-- scopes the person reads, and how many items wait for a person, by kind, in the review jobs that wait.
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
   where j.kind='review' and j.state in ('waiting','claimed') and s.code=any(readable) group by 1) w), '{}'::jsonb));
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
-- it was then, and the object's date and key fields as the record holds them now. Null when the pull isn't switched on.
create or replace function fabrik_private.hosted_source(p_source text, p_object text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('source', h.source, 'scope', x.scope, 'system', coalesce(x.detail->>'system', h.source), 'api', h.api->p_object,
  'date', l.o->>'date', 'key', l.o->>'key')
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
-- object's new cursor. Nobody signed in calls these.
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

-- The schedule, as schedule.sql sets it: every 15 minutes a hosted pull for each source switched on, which queues none
-- while every source is off, and each Sunday at 3am a drift job for each source's objects.
select cron.schedule('fabrik-sources', '*/15 * * * *', 'select fabrik_private.sources_dispatch()');
select cron.schedule('fabrik-drift', '0 3 * * 0', 'select fabrik_private.drift_dispatch()');

-- Data mapper, and its grants in the reference scope and each systems_<name> scope, once fabrik has its first administrator.
do $$
begin
 if exists (select 1 from fabrik.actor where actor_kind='human' and authority_class='administrator' and enabled)
    and exists (select 1 from fabrik.scope where code='reference') then
  perform fabrik_private.data_mapper_grant();
  perform fabrik_private.data_mapper_grant_in(s.scope_id) from fabrik.scope s where s.code like 'systems\_%' and s.enabled;
 end if;
end $$;

insert into fabrik_private.schema_upgrade(id) values ('0032-sources') on conflict (id) do nothing;
