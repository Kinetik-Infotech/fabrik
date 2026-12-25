-- 0074-constitution
-- base: 885cd81
-- redeploy: fabrik-apps


set role fabrik_owner;
create table if not exists fabrik_private.owner (
 only_row boolean primary key default true check (only_row),
 actor_id uuid not null references fabrik.actor(actor_id),
 since timestamptz not null default clock_timestamp()
);
create index if not exists owner_actor_idx on fabrik_private.owner(actor_id);
create table if not exists fabrik_private.owner_change (
 change_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 from_actor_id uuid references fabrik.actor(actor_id),
 to_actor_id uuid not null references fabrik.actor(actor_id),
 by_actor_id uuid references fabrik.actor(actor_id),
 how text not null check (how in ('setup','upgrade','named','transferred'))
);
create index if not exists owner_change_at_idx on fabrik_private.owner_change(at);
create index if not exists owner_change_from_idx on fabrik_private.owner_change(from_actor_id);
create index if not exists owner_change_to_idx on fabrik_private.owner_change(to_actor_id);
create index if not exists owner_change_by_idx on fabrik_private.owner_change(by_actor_id);
alter table fabrik_private.owner enable row level security;
alter table fabrik_private.owner_change enable row level security;
revoke all on fabrik_private.owner, fabrik_private.owner_change from public, anon, authenticated;
create table if not exists fabrik_private.constitution (
 only_row boolean primary key default true check (only_row),
 record_id uuid not null references fabrik.record(record_id) on delete cascade deferrable initially deferred
);
create index if not exists constitution_record_idx on fabrik_private.constitution(record_id);
alter table fabrik_private.constitution enable row level security;
revoke all on fabrik_private.constitution from public, anon, authenticated;

create or replace function fabrik_private.guard_owner_change() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 raise exception 'The record of who owned fabrik is kept as it was written' using errcode='23514';
end $$;
drop trigger if exists owner_change_kept on fabrik_private.owner_change;
create trigger owner_change_kept before update or delete or truncate on fabrik_private.owner_change
 for each statement execute function fabrik_private.guard_owner_change();

create or replace function fabrik_private.current_owner() returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select o.actor_id from fabrik_private.owner o
$$;

create or replace function fabrik_private.owner_since() returns timestamptz
language sql stable security definer set search_path=pg_catalog as $$
 select o.since from fabrik_private.owner o
$$;

create or replace function fabrik_private.owner_candidate(p_actor uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik.actor x where x.actor_id=p_actor and x.enabled and x.actor_kind='human' and x.authority_class='administrator')
$$;

create or replace function fabrik_private.make_owner(p_to uuid, p_by uuid, p_how text) returns void
language plpgsql security definer set search_path=pg_catalog as $$
declare was uuid;
begin
 if not fabrik_private.owner_candidate(p_to) then
  raise exception 'The owner is an enabled person who is an administrator' using errcode='23514';
 end if;
 select o.actor_id into was from fabrik_private.owner o for update;
 if was is not distinct from p_to then raise exception 'That person already owns fabrik here' using errcode='23514'; end if;
 insert into fabrik_private.owner(only_row,actor_id) values (true,p_to)
  on conflict (only_row) do update set actor_id=excluded.actor_id, since=clock_timestamp();
 insert into fabrik_private.owner_change(from_actor_id,to_actor_id,by_actor_id,how) values (was,p_to,p_by,p_how);
end $$;

create or replace function fabrik_private.owner_events(p_from timestamptz, p_to timestamptz)
returns table(at timestamptz, k text, event text, actor_id uuid, subject text, details jsonb)
language sql stable security definer set search_path=pg_catalog as $$
 select c.at, 'p:'||lpad(c.change_id::text,19,'0'), case when c.from_actor_id is null then 'owner_named' else 'ownership_transferred' end,
  c.by_actor_id, fabrik_private.actor_name(c.to_actor_id),
  jsonb_build_object('owner_actor_id',c.to_actor_id,'owner_name',fabrik_private.actor_name(c.to_actor_id),
   'previous_owner_actor_id',c.from_actor_id,'previous_owner_name',fabrik_private.actor_name(c.from_actor_id),'how',c.how)
 from fabrik_private.owner_change c where c.at>=p_from and c.at<p_to
$$;

create or replace function fabrik_private.is_constitution(p_record uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select exists(select 1 from fabrik_private.constitution c where c.record_id=p_record)
$$;

create or replace function fabrik_private.constitution_record() returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select c.record_id from fabrik_private.constitution c join fabrik.record r on r.record_id=c.record_id where r.deleted_at is null
$$;

create or replace function fabrik_private.keep_constitution(p_record uuid) returns void
language sql security definer set search_path=pg_catalog as $$
 insert into fabrik_private.constitution(only_row,record_id) values (true,p_record)
  on conflict (only_row) do update set record_id=excluded.record_id
$$;

create or replace function fabrik_private.constitution_latest() returns fabrik.record_version
language sql stable security definer set search_path=pg_catalog as $$
 select v.* from fabrik.record_version v where v.record_id=fabrik_private.constitution_record() order by v.change_no desc limit 1
$$;

create or replace function fabrik_private.guard_actor_change()
returns trigger language plpgsql set search_path=pg_catalog as $$
begin
 perform fabrik_private.lock_writes();
 if not pg_has_role(session_user,'fabrik_owner','MEMBER') or fabrik_private.request_auth_uid() is not null then
  raise exception 'Actor changes require the administrator login without an Auth identity' using errcode='42501';
 end if;
 if tg_op='DELETE' then raise exception 'Retire actors; do not delete them' using errcode='23514'; end if;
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
  if old.actor_id=fabrik_private.current_owner() and (not new.enabled or new.authority_class<>'administrator')
    and exists(select 1 from fabrik.actor x where x.actor_id<>old.actor_id and x.enabled and x.actor_kind='human' and x.authority_class='administrator') then
   raise exception 'This person owns fabrik here. Pass ownership on first, with fabrik_transfer_ownership.' using errcode='23514';
  end if;
 end if;
 return new;
end $$;

create or replace function fabrik_private.provision_first_administrator(p_auth_user_id uuid, p_display_name text)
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
 perform fabrik_private.make_owner(id,null,'setup');
 return id;
end $$;

do $$
declare n integer; only_one uuid;
begin
 if not exists(select 1 from fabrik_private.owner) then
  select count(*), min(x.actor_id::text)::uuid into n, only_one from fabrik.actor x
  where x.enabled and x.actor_kind='human' and x.authority_class='administrator';
  if n=1 then perform fabrik_private.make_owner(only_one,null,'upgrade'); end if;
 end if;
end $$;
reset role;

revoke all on function fabrik_private.guard_owner_change(), fabrik_private.current_owner(), fabrik_private.owner_since(), fabrik_private.owner_candidate(uuid),
 fabrik_private.make_owner(uuid,uuid,text), fabrik_private.owner_events(timestamptz,timestamptz),
 fabrik_private.is_constitution(uuid), fabrik_private.constitution_record(), fabrik_private.constitution_latest(),
 fabrik_private.keep_constitution(uuid) from public, anon, authenticated;
grant execute on function fabrik_private.keep_constitution(uuid) to fabrik_identity;
grant execute on function fabrik_private.current_owner(), fabrik_private.is_constitution(uuid), fabrik_private.constitution_record()
 to fabrik_identity, fabrik_writer, fabrik_reader;
grant execute on function fabrik_private.owner_candidate(uuid), fabrik_private.make_owner(uuid,uuid,text) to fabrik_writer;
grant execute on function fabrik_private.owner_events(timestamptz,timestamptz), fabrik_private.owner_since(), fabrik_private.constitution_latest() to fabrik_reader;

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.constitution_shape(p jsonb) returns void
language plpgsql immutable set search_path=pg_catalog as $$
declare b jsonb:=p->'payload'; c jsonb:=p->'payload'->'properties'->'constitution'; x jsonb; k text;
 actions constant text[]:=array['create_task','send','pay','book','buy','accept_terms','delete'];
begin
 if p->>'title' !~ '^Constitution: \S' then raise exception 'A constitution''s title starts "Constitution: "' using errcode='22023'; end if;
 if length(btrim(b->>'decision'))=0 then raise exception 'A constitution states the purpose' using errcode='22023'; end if;
 perform fabrik_private.require_object(c,array['version','boundaries','risk','capital','autonomy','review']);
 if c->'version'<>'1'::jsonb then raise exception 'A constitution''s version is 1' using errcode='22023'; end if;
 perform fabrik_private.require_array(c,'boundaries',20);
 for x in select value from jsonb_array_elements(c->'boundaries') loop
  perform fabrik_private.require_object(x,array['id','text']);
  perform fabrik_private.require_text(x,'id',false,40,true);
  perform fabrik_private.require_text(x,'text',false,500,true);
  if (x->>'id') !~ '^[a-z0-9][a-z0-9_-]*$' then raise exception 'A boundary''s id holds lower-case letters, digits, - and _' using errcode='22023'; end if;
 end loop;
 if (select count(distinct y->>'id') from jsonb_array_elements(c->'boundaries') y)<>jsonb_array_length(c->'boundaries') then
  raise exception 'Each boundary has its own id' using errcode='22023';
 end if;
 perform fabrik_private.require_text(c,'risk',false,2000);
 if c->'capital'<>'null'::jsonb then
  perform fabrik_private.require_object(c->'capital',array['amount','currency','period']);
  if jsonb_typeof(c->'capital'->'amount') is distinct from 'number' or (c->'capital'->>'amount')::numeric<0 then
   raise exception 'Capital has an amount of 0 or more' using errcode='22023';
  end if;
  if jsonb_typeof(c->'capital'->'currency') is distinct from 'string' or (c->'capital'->>'currency') !~ '^[A-Z]{3}$' then
   raise exception 'Capital has a currency of three capital letters' using errcode='22023';
  end if;
  if coalesce(c->'capital'->>'period','') not in ('month','quarter','year','total') or jsonb_typeof(c->'capital'->'period') is distinct from 'string' then
   raise exception 'Capital''s period is month, quarter, year or total' using errcode='22023';
  end if;
 end if;
 perform fabrik_private.require_object(c->'autonomy',actions);
 foreach k in array actions loop
  if jsonb_typeof(c->'autonomy'->k) is distinct from 'string' or c->'autonomy'->>k not in ('ask','allowed') then
   raise exception 'What fabrik may do without asking is ask or allowed: %',k using errcode='22023';
  end if;
  if k<>'create_task' and c->'autonomy'->>k<>'ask' then
   raise exception 'fabrik always asks before this action: %',k using errcode='22023';
  end if;
 end loop;
 perform fabrik_private.require_object(c->'review',array['proposals_per_objective','open_proposals']);
 if jsonb_typeof(c->'review'->'proposals_per_objective') is distinct from 'number' or (c->'review'->>'proposals_per_objective') !~ '^[1-3]$' then
  raise exception 'Proposals for each objective are 1 to 3' using errcode='22023';
 end if;
 if jsonb_typeof(c->'review'->'open_proposals') is distinct from 'number' or (c->'review'->>'open_proposals') !~ '^([1-9]|[1-4][0-9]|50)$' then
  raise exception 'Open proposals are 1 to 50' using errcode='22023';
 end if;
end $$;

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
  if exists(select 1 from fabrik.relation_type t where t.code=x->>'relation' and t.retired_at is not null) then
   raise exception 'The link relation "%" was deleted, so no new link may use it: use one fabrik_list_relation_types lists',x->>'relation' using errcode='22023';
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
 if b ? 'source' then
  if jsonb_typeof(b->'source') is distinct from 'object' then raise exception 'Invalid source' using errcode='22023'; end if;
  perform fabrik_private.require_object(b->'source',array['system','id']);
  perform fabrik_private.require_text(b->'source','system',false,100,true);
  perform fabrik_private.require_text(b->'source','id',false,200,true);
 end if;
 if b ? 'type' then perform fabrik_private.require_text(b,'type',false,100,true); end if;
 if b ? 'labels' then
  perform fabrik_private.require_array(b,'labels',200);
  if exists(select 1 from jsonb_array_elements(b->'labels') l where jsonb_typeof(l) is distinct from 'string' or length(l#>>'{}')>200) then
   raise exception 'Invalid labels' using errcode='22023'; end if;
 end if;
 if b ? 'properties' and jsonb_typeof(b->'properties') is distinct from 'object' then raise exception 'Invalid properties' using errcode='22023'; end if;
 if p->>'kind'='decision' and b->>'type'='constitution' then perform fabrik_private.constitution_shape(p); end if;
end $function$
;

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
 if fabrik_private.is_constitution((p_request->>'record_id')::uuid) and z.issued_by_actor_id is distinct from fabrik_private.current_owner() then
  raise exception 'Deleting the constitution needs the owner''s approval' using errcode='42501';
 end if;
 d:=fabrik_private.erase_record(p_request,z.authorisation_id,a.actor_id,a.accountable_human_id);
 update fabrik.authorisation set consumed_deletion_id=d.deletion_id where authorisation_id=z.authorisation_id;
 return to_jsonb(d);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.constitution_shape(jsonb) from public, anon, authenticated;
grant execute on function fabrik_private.constitution_shape(jsonb) to fabrik_identity;

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
create or replace function fabrik_private.constitution_guard(p jsonb, p_has_old boolean) returns void
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=(p->>'record_id')::uuid; own uuid:=fabrik_private.current_owner(); held uuid; named boolean:=p->'payload'->>'type' is not distinct from 'constitution';
begin
 if fabrik_private.is_constitution(rid) then
  if not named then raise exception 'A constitution stays a constitution, and no other record becomes one' using errcode='23514'; end if;
 elsif not named then
  return;
 elsif p_has_old then
  raise exception 'A constitution stays a constitution, and no other record becomes one' using errcode='23514';
 end if;
 if (select s.code from fabrik.scope s where s.scope_id=(p->>'scope_id')::uuid) is distinct from 'general' then
  raise exception 'The constitution is kept in General' using errcode='23514';
 end if;
 if own is null then
  raise exception 'fabrik has no owner here yet. An administrator names one with fabrik_name_owner.' using errcode='42501';
 end if;
 if (fabrik_private.current_actor()).actor_id<>own then
  raise exception 'Only the owner, %, changes the constitution',fabrik_private.actor_name(own) using errcode='42501';
 end if;
 perform pg_advisory_xact_lock(19483,31074);
 held:=fabrik_private.constitution_record();
 if held is not null and held<>rid then
  raise exception 'This project already has a constitution. Change that record, or delete it for good first.' using errcode='23514';
 end if;
 if held is null then perform fabrik_private.keep_constitution(rid); end if;
end $$;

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
  if b->>'assignee_actor_id' is not null and b->'assignee_actor_id' is distinct from oldv.payload->'assignee_actor_id' and (
    not exists(select 1 from fabrik.actor x where x.actor_id=(b->>'assignee_actor_id')::uuid and x.actor_kind='human' and x.enabled)
    or not fabrik_private.scope_read_for((b->>'assignee_actor_id')::uuid,(p->>'scope_id')::uuid,'activity',rid)) then
   raise exception 'Assignee is not a person who can read this scope' using errcode='23514';
  end if;
  if not fabrik_private.owner_ok((b->>'owner_actor_id')::uuid,(p->>'scope_id')::uuid,rid) then
   raise exception 'Owner is not a person who can read this scope' using errcode='23514';
  end if;
  if exists(select 1 from jsonb_array_elements(b->'blockers') n join fabrik.record_version v on v.record_id=rid
    cross join lateral jsonb_array_elements(v.payload->'blockers') prev
    where n->>'blocker_id'=prev->>'blocker_id' and n->>'description'<>prev->>'description') then
   raise exception 'Blocker IDs cannot be reused for different descriptions' using errcode='23514';
  end if;
  if newstate='completed' and (length(btrim(b->>'completion_requirements'))=0 or length(btrim(b->>'completion_note'))=0 or jsonb_array_length(b->'blockers')<>0 or
    (not exists(select 1 from jsonb_array_elements(p->'links') z join fabrik.record_version v on v.version_id=(z->>'target_version_id')::uuid
      join fabrik.record r on r.record_id=v.record_id where z->>'relation'='supports' and r.kind='evidence')
     and not exists(select 1 from fabrik_private.evidence_through_state(rid,p->>'title',fabrik_private.with_owner_label(p)->'payload',null)))) then
   raise exception 'Completion requires requirements, note, no blockers and supporting evidence' using errcode='23514';
  end if;
 elsif p->>'kind'='decision' then
  if b->>'type'='constitution' or oldv.payload->>'type'='constitution' then perform fabrik_private.constitution_guard(p,oldv.version_id is not null); end if;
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
 foreach k in array array['depends_on','parent'] loop
  added:=array(select distinct t.record_id from jsonb_array_elements(p->'links') z join fabrik.record_version t on t.version_id=(z->>'target_version_id')::uuid
   where z->>'relation'=k and t.record_id not in (select pt.record_id from fabrik.version_link pl join fabrik.record_version pt on pt.version_id=pl.target_version_id
    where pl.source_version_id=oldv.version_id and pl.relation=k));
  if cardinality(added)>0 then
   perform pg_advisory_xact_lock(19483,31002);
   if fabrik_private.activity_loop(rid,k,added) then raise exception 'Circular activity relationship' using errcode='23514'; end if;
  end if;
 end loop;
 if p->>'kind'='activity' then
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
  select record_id,'The record is the constitution, which stays in General' from recs where fabrik_private.is_constitution(recs.record_id)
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
reset role;
revoke create on schema fabrik_private from fabrik_identity;
revoke all on function fabrik_private.constitution_guard(jsonb,boolean) from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_name_owner(p_actor uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 perform pg_advisory_xact_lock(19483,31075);
 if not fabrik_private.owner_candidate(a.actor_id) then
  raise exception 'Only an administrator names the owner' using errcode='42501';
 end if;
 if fabrik_private.current_owner() is not null then
  raise exception 'fabrik already has an owner here, %. Only they pass ownership on, with fabrik_transfer_ownership.',
   fabrik_private.actor_name(fabrik_private.current_owner()) using errcode='42501';
 end if;
 if p_actor is null then raise exception 'Name the person who owns fabrik here' using errcode='22023'; end if;
 perform fabrik_private.make_owner(p_actor,a.actor_id,'named');
 return jsonb_build_object('actor_id',p_actor,'name',fabrik_private.actor_name(p_actor));
end $$;

create or replace function fabrik.fabrik_transfer_ownership(p_to uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 perform pg_advisory_xact_lock(19483,31075);
 if fabrik_private.current_owner() is null or a.actor_id<>fabrik_private.current_owner() then
  raise exception 'Only the owner passes ownership on' using errcode='42501';
 end if;
 if p_to is null then raise exception 'Name the person to pass ownership to' using errcode='22023'; end if;
 perform fabrik_private.make_owner(p_to,a.actor_id,'transferred');
 return jsonb_build_object('actor_id',p_to,'name',fabrik_private.actor_name(p_to),'previous_actor_id',a.actor_id,'previous_name',a.display_name);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_get_owner() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 if fabrik_private.current_owner() is null then return null; end if;
 return jsonb_build_object('actor_id',fabrik_private.current_owner(),'name',fabrik_private.actor_name(fabrik_private.current_owner()),
  'since',fabrik_private.owner_since(),'you',fabrik_private.current_owner()=a.actor_id);
end $$;

create or replace function fabrik.fabrik_constitution() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; v fabrik.record_version;
begin
 a:=fabrik_private.read_actor();
 v:=fabrik_private.constitution_latest();
 if v.version_id is null or v.payload->'properties'->>'trashed_at' is not null then return null; end if;
 return jsonb_build_object('record_id',v.record_id,'version_id',v.version_id,'version_number',v.version_number,'title',v.title,
  'purpose',v.payload->>'decision','boundaries',v.payload->'properties'->'constitution'->'boundaries',
  'autonomy',v.payload->'properties'->'constitution'->'autonomy','saved_at',v.recorded_at,
  'owner_actor_id',fabrik_private.current_owner(),'owner_name',fabrik_private.actor_name(fabrik_private.current_owner()),
  'you_own',fabrik_private.current_owner() is not distinct from a.actor_id);
end $$;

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
  from fabrik_private.job_events(p_from,p_to) je where a.authority_class='administrator' or je.actor_id=a.actor_id
  union all
  select cv.at,'w:'||lpad(cv.version_id::text,19,'0'),'calendar_event_'||cv.change,cl.scope_id,cv.actor_id,cv.summary,cv.reason,
   jsonb_build_object('calendar_id',cv.calendar_id,'calendar_name',cl.name,'event_id',cv.event_id,'uid',cv.uid,'by',cv.by_whom)
  from fabrik_private.calendar_event_version cv join fabrik.calendar cl on cl.calendar_id=cv.calendar_id
  where cv.at>=p_from and cv.at<p_to
  union all
  select cc.at,'y:'||lpad(cc.change_id::text,19,'0'),case cc.change when 'created' then 'calendar_created' when 'changed' then 'calendar_changed'
    else 'calendar_'||cc.change end,cl.scope_id,cc.actor_id,cl.name,cc.reason,
   jsonb_build_object('calendar_id',cc.calendar_id,'calendar_name',cl.name)
  from fabrik_private.calendar_change cc join fabrik.calendar cl on cl.calendar_id=cc.calendar_id
  where cc.at>=p_from and cc.at<p_to
  union all
  select sc.at,'l:'||lpad(sc.change_id::text,19,'0'),'slack_channel_scopes_set',null::uuid,sc.actor_id,'Scopes open to Slack channels',null::text,
   jsonb_build_object('added',(select coalesce(jsonb_agg(jsonb_build_object('scope_id',x,'scope_name',fabrik_private.scope_name(x))),'[]'::jsonb) from unnest(sc.added) x),
    'removed',(select coalesce(jsonb_agg(jsonb_build_object('scope_id',x,'scope_name',fabrik_private.scope_name(x))),'[]'::jsonb) from unnest(sc.removed) x))
  from fabrik_private.slack_channel_scope_change sc where sc.at>=p_from and sc.at<p_to and a.authority_class='administrator'
  union all
  select oe.at,oe.k,oe.event,null::uuid,oe.actor_id,oe.subject,null::text,oe.details
  from fabrik_private.owner_events(p_from,p_to) oe),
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
revoke all on function fabrik.fabrik_name_owner(uuid), fabrik.fabrik_transfer_ownership(uuid), fabrik.fabrik_get_owner(), fabrik.fabrik_constitution()
 from public, anon;
grant execute on function fabrik.fabrik_name_owner(uuid), fabrik.fabrik_transfer_ownership(uuid), fabrik.fabrik_get_owner(), fabrik.fabrik_constitution()
 to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0074-constitution') on conflict (id) do nothing;
