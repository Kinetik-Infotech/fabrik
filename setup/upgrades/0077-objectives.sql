-- 0077-objectives
-- base: 011166d
-- redeploy: fabrik-apps

set role fabrik_owner;
create table if not exists fabrik_private.objective_run (
 record_id uuid primary key references fabrik.record(record_id),
 run_id uuid not null,
 actor_id uuid not null references fabrik.actor(actor_id),
 held_until timestamptz not null
);
create index if not exists objective_run_actor_idx on fabrik_private.objective_run(actor_id);
alter table fabrik_private.objective_run enable row level security;
revoke all on fabrik_private.objective_run from public, anon, authenticated;

create or replace function fabrik_private.objective_person(p_record uuid) returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select v.accountable_human_id from fabrik.record_version v where v.record_id=p_record and v.version_number=1
$$;

create or replace function fabrik_private.is_objective(p_record uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce((select r.kind='decision' and v.payload->>'type'='objective' from fabrik.record r join fabrik.record_version v using(record_id)
  where r.record_id=p_record order by v.change_no desc limit 1),false)
$$;

create or replace function fabrik_private.objective_others(p_record uuid, p_project uuid) returns uuid[]
language sql stable security definer set search_path=pg_catalog as $$
 with own as (select v.version_id from fabrik.record_version v where v.record_id=p_project),
 task as (select s.record_id from own join fabrik.version_link l on l.target_version_id=own.version_id and l.relation='parent'
    join fabrik.record_version s on s.version_id=l.source_version_id
   union select t.record_id from own join fabrik.version_link l on l.source_version_id=own.version_id and l.relation='has_task'
    join fabrik.record_version t on t.version_id=l.target_version_id)
 select coalesce(array_agg(task.record_id order by task.record_id),'{}') from task where exists(select 1 from fabrik.record_version v where v.record_id=task.record_id
  and v.accountable_human_id is distinct from fabrik_private.objective_person(p_record) and v.accountable_human_id is distinct from fabrik_private.current_owner())
$$;

create or replace function fabrik_private.hold_objective(p_record uuid, p_actor uuid, p_run uuid, p_take_over boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare h fabrik_private.objective_run; n timestamptz:=clock_timestamp(); fresh uuid:=gen_random_uuid();
begin
 if p_run is null then
  insert into fabrik_private.objective_run as o(record_id,run_id,actor_id,held_until) values (p_record,fresh,p_actor,n+interval '1 hour')
   on conflict (record_id) do update set run_id=excluded.run_id,actor_id=excluded.actor_id,held_until=excluded.held_until
   where o.held_until<=n or p_take_over
   returning * into h;
  if h.record_id is null then
   select * into h from fabrik_private.objective_run where record_id=p_record;
   raise exception 'Another session, signed in as %, is working on this objective. It holds it until % UTC unless it saves again.',
    fabrik_private.actor_name(h.actor_id),to_char(h.held_until at time zone 'UTC','HH24:MI') using errcode='55006';
  end if;
 else
  update fabrik_private.objective_run set held_until=n+interval '1 hour' where record_id=p_record and run_id=p_run and actor_id=p_actor returning * into h;
  if h.record_id is null then
   raise exception 'Another session has taken this objective since. Take it again with objective_work before you save.' using errcode='55006';
  end if;
 end if;
 return jsonb_build_object('run',h.run_id,'held_until',h.held_until);
end $$;

create or replace function fabrik_private.leave_objective(p_record uuid, p_actor uuid, p_run uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
begin
 delete from fabrik_private.objective_run where record_id=p_record and run_id=p_run and actor_id=p_actor;
 return found;
end $$;
reset role;
revoke all on function fabrik_private.objective_person(uuid), fabrik_private.is_objective(uuid), fabrik_private.objective_others(uuid,uuid), fabrik_private.hold_objective(uuid,uuid,uuid,boolean),
 fabrik_private.leave_objective(uuid,uuid,uuid) from public, anon, authenticated;
grant execute on function fabrik_private.objective_person(uuid), fabrik_private.is_objective(uuid) to fabrik_identity, fabrik_writer;
grant execute on function fabrik_private.objective_others(uuid,uuid) to fabrik_writer;
grant execute on function fabrik_private.hold_objective(uuid,uuid,uuid,boolean), fabrik_private.leave_objective(uuid,uuid,uuid) to fabrik_writer;

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.objective_shape(p jsonb) returns void
language plpgsql immutable set search_path=pg_catalog as $$
declare b jsonb:=p->'payload'; o jsonb:=p->'payload'->'properties'->'objective'; x jsonb; k text;
begin
 if p->>'title' !~ '^Objective: \S' then raise exception 'An objective''s title starts "Objective: "' using errcode='22023'; end if;
 if length(btrim(b->>'decision'))=0 then raise exception 'An objective states the result wanted' using errcode='22023'; end if;
 perform fabrik_private.require_object(o,array['version','achieved_when','by','parent','project','state','look_again','understanding','approaches',
  'progress','needs_you','outcome','reported']);
 if o->'version'<>'1'::jsonb then raise exception 'An objective''s version is 1' using errcode='22023'; end if;
 perform fabrik_private.require_text(o,'achieved_when',false,1000);
 foreach k in array array['by','look_again'] loop
  perform fabrik_private.require_text(o,k,true,10,true);
  if o->>k is not null and o->>k !~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$' then raise exception 'A date is written as 2026-12-31: %',k using errcode='22023'; end if;
 end loop;
 foreach k in array array['parent','project'] loop
  perform fabrik_private.require_text(o,k,true,36,true);
  if o->>k is not null and o->>k !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then raise exception 'Name the record by its id: %',k using errcode='22023'; end if;
 end loop;
 if jsonb_typeof(o->'state') is distinct from 'string' or o->>'state' not in ('working','waiting','stuck','achieved','stopped') then
  raise exception 'An objective is working, waiting, stuck, achieved or stopped' using errcode='22023';
 end if;
 perform fabrik_private.require_text(o,'understanding',false,6000);
 perform fabrik_private.require_text(o,'outcome',false,4000);
 if jsonb_typeof(o->'reported') is distinct from 'boolean' then raise exception 'reported is true or false' using errcode='22023'; end if;
 perform fabrik_private.require_array(o,'approaches',30);
 for x in select value from jsonb_array_elements(o->'approaches') loop
  perform fabrik_private.require_object(x,array['id','what','why','state','result']);
  perform fabrik_private.require_text(x,'id',false,40,true);
  perform fabrik_private.require_text(x,'what',false,500,true);
  perform fabrik_private.require_text(x,'why',false,1000,true);
  perform fabrik_private.require_text(x,'result',false,1000);
  if jsonb_typeof(x->'state') is distinct from 'string' or x->>'state' not in ('trying','kept','dropped') then
   raise exception 'An approach is trying, kept or dropped' using errcode='22023';
  end if;
  if x->>'state'<>'trying' and length(btrim(x->>'result'))=0 then raise exception 'An approach kept or dropped says what it did' using errcode='22023'; end if;
 end loop;
 if (select count(distinct y->>'id') from jsonb_array_elements(o->'approaches') y)<>jsonb_array_length(o->'approaches') then
  raise exception 'Each approach has its own id' using errcode='22023';
 end if;
 perform fabrik_private.require_array(o,'progress',100);
 for x in select value from jsonb_array_elements(o->'progress') loop
  perform fabrik_private.require_object(x,array['on','says']);
  perform fabrik_private.require_text(x,'on',false,10,true);
  if x->>'on' !~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$' then raise exception 'A date is written as 2026-12-31: on' using errcode='22023'; end if;
  perform fabrik_private.require_text(x,'says',false,500,true);
 end loop;
 perform fabrik_private.require_array(o,'needs_you',10);
 if exists(select 1 from jsonb_array_elements(o->'needs_you') n where jsonb_typeof(n) is distinct from 'string' or length(btrim(n#>>'{}')) not between 1 and 500) then
  raise exception 'Each thing the person is needed for is 1 to 500 characters' using errcode='22023';
 end if;
 if o->>'state'='waiting' and o->>'look_again' is null then raise exception 'An objective that waits says when to look again' using errcode='22023'; end if;
 if o->>'state'='stuck' and jsonb_array_length(o->'needs_you')=0 then raise exception 'An objective that is stuck says what it needs from the person' using errcode='22023'; end if;
 if o->>'state'='achieved' and (length(btrim(o->>'achieved_when'))=0 or length(btrim(o->>'outcome'))=0 or jsonb_array_length(o->'progress')=0) then
  raise exception 'An objective is achieved once it holds what counts as achieving it, its outcome and what shows it' using errcode='22023';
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
 if p->>'kind'='decision' and b->>'type'='objective' then perform fabrik_private.objective_shape(p); end if;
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
 if fabrik_private.is_objective((p_request->>'record_id')::uuid) and z.issued_by_actor_id is distinct from fabrik_private.current_owner()
   and z.issued_by_actor_id is distinct from fabrik_private.objective_person((p_request->>'record_id')::uuid) then
  raise exception 'Deleting an objective needs the approval of %, who set it, or of fabrik''s owner',
   fabrik_private.actor_name(fabrik_private.objective_person((p_request->>'record_id')::uuid)) using errcode='42501';
 end if;
 d:=fabrik_private.erase_record(p_request,z.authorisation_id,a.actor_id,a.accountable_human_id);
 update fabrik.authorisation set consumed_deletion_id=d.deletion_id where authorisation_id=z.authorisation_id;
 return to_jsonb(d);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.objective_shape(jsonb) from public, anon, authenticated;
grant execute on function fabrik_private.objective_shape(jsonb) to fabrik_identity;

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
create or replace function fabrik_private.objective_guard(p jsonb, p_old jsonb) returns void
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=(p->>'record_id')::uuid; me uuid:=(fabrik_private.current_actor()).accountable_human_id; whose uuid;
 up uuid:=(p->'payload'->'properties'->'objective'->>'parent')::uuid; above fabrik.record_version;
begin
 if p_old is not null then
  if p_old->>'type' is distinct from p->'payload'->>'type' then
   raise exception 'An objective stays an objective, and no other record becomes one' using errcode='23514';
  end if;
  whose:=fabrik_private.objective_person(rid);
  if me<>whose and me is distinct from fabrik_private.current_owner() then
   raise exception 'Only %, who set this objective, changes it',fabrik_private.actor_name(whose) using errcode='42501';
  end if;
  if p_old->'properties'->'objective'->'parent' is not distinct from p->'payload'->'properties'->'objective'->'parent' then return; end if;
  if p_old->'properties'->'objective'->>'parent' is not null then
   raise exception 'What an objective is part of is fixed once it is set' using errcode='23514';
  end if;
  if up=rid or exists(select 1 from fabrik.record_version c join fabrik.record k using(record_id) where k.kind='decision' and c.payload->>'type'='objective'
    and c.payload->'properties'->'objective'->>'parent'=rid::text) then
   raise exception 'An objective with smaller ones under it stays at the top' using errcode='23514';
  end if;
 end if;
 if up is null then return; end if;
 select v.* into above from fabrik.record_version v join fabrik.record r using(record_id)
  where v.record_id=up and r.deleted_at is null and r.scope_id=(p->>'scope_id')::uuid order by v.change_no desc limit 1;
 if above.version_id is null or not fabrik_private.is_objective(up) or above.payload->'properties'->>'trashed_at' is not null
   or not fabrik_private.can_read_record(up) then
  raise exception 'A smaller objective is part of an objective in the same scope' using errcode='23514';
 end if;
 if fabrik_private.objective_person(up)<>me then
  raise exception 'Only %, who set the objective above, sets a smaller one under it',fabrik_private.actor_name(fabrik_private.objective_person(up)) using errcode='42501';
 end if;
 if above.payload->'properties'->'objective'->>'state' in ('achieved','stopped') then
  raise exception 'The objective above is no longer being worked on' using errcode='23514';
 end if;
 if exists(select 1 from fabrik.record_version g where g.record_id=(above.payload->'properties'->'objective'->>'parent')::uuid
   and g.payload->'properties'->'objective'->>'parent' is not null) then
  raise exception 'Objectives go three levels deep at most' using errcode='23514';
 end if;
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
  if p->>'kind'='decision' and (b->>'type'='objective' or oldv.payload->>'type'='objective') then perform fabrik_private.objective_guard(p,oldv.payload); end if;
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
  select record_id,'The record is an objective, which only '||fabrik_private.actor_name(fabrik_private.objective_person(recs.record_id))||', who set it, or fabrik''s owner moves'
   from recs where fabrik_private.is_objective(recs.record_id)
    and (fabrik_private.current_actor()).accountable_human_id not in (fabrik_private.objective_person(recs.record_id),coalesce(fabrik_private.current_owner(),fabrik_private.objective_person(recs.record_id)))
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
revoke all on function fabrik_private.objective_guard(jsonb,jsonb) from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_hold_objective(p_record uuid, p_run uuid default null, p_take_over boolean default false) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare a fabrik.actor:=fabrik_private.current_actor(); v fabrik.record_version; whose uuid;
begin
 if not fabrik_private.can_read_record(p_record) then raise exception 'Record unavailable' using errcode='42501'; end if;
 select * into v from fabrik.record_version where record_id=p_record order by change_no desc limit 1;
 if not fabrik_private.is_objective(p_record) or v.payload->'properties'->>'trashed_at' is not null then
  raise exception 'The record is not an objective in force' using errcode='22023';
 end if;
 whose:=fabrik_private.objective_person(p_record);
 if a.accountable_human_id<>whose and a.accountable_human_id is distinct from fabrik_private.current_owner() then
  raise exception 'Only %, who set this objective, works on it',fabrik_private.actor_name(whose) using errcode='42501';
 end if;
 if p_run is null and v.payload->'properties'->'objective'->>'state' in ('achieved','stopped') then
  raise exception 'This objective is %. The person sets it going again first.',v.payload->'properties'->'objective'->>'state' using errcode='22023';
 end if;
 return fabrik_private.hold_objective(p_record,a.actor_id,p_run,coalesce(p_take_over,false))
  ||jsonb_build_object('others',to_jsonb(fabrik_private.objective_others(p_record,(v.payload->'properties'->'objective'->>'project')::uuid)));
end $$;

create or replace function fabrik.fabrik_leave_objective(p_record uuid, p_run uuid) returns boolean
language plpgsql security definer set search_path=pg_catalog as $$
begin
 return fabrik_private.leave_objective(p_record,(fabrik_private.current_actor()).actor_id,p_run);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_hold_objective(uuid,uuid,boolean), fabrik.fabrik_leave_objective(uuid,uuid) from public, anon;
grant execute on function fabrik.fabrik_hold_objective(uuid,uuid,boolean), fabrik.fabrik_leave_objective(uuid,uuid) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0077-objectives') on conflict (id) do nothing;
