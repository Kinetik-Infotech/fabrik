-- 0066-retire-relations
-- base: 966427e
-- redeploy: fabrik-apps
-- Deleting a link relation's record with delete_record retires the relation. get_reference leaves it out, and a save
-- with a new link of it is refused. The links saved with it stay, on the versions that hold them. The deletion is
-- refused while any record's latest version links with the relation, and the refusal says how many records do.
-- restore_record brings the relation back. Before, a deleted relation stayed on the list and took new links.
-- The same text is in setup.sql. Adds retired_at to fabrik.relation_type. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
alter table fabrik.relation_type add column if not exists retired_at timestamptz;
-- A retired relation takes no new link, on any route that saves one.
create or replace function fabrik_private.guard_version_link() returns trigger
language plpgsql set search_path=pg_catalog as $$
declare retired timestamptz;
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
 -- A retired relation takes no new link. The lock waits for a deletion of the relation's record that is under way, which
 -- counts the links saved before it, so a link saved beside that deletion is either counted or refused.
 select t.retired_at into retired from fabrik.relation_type t where t.code=new.relation for share;
 if retired is not null then
  raise exception 'The link relation "%" was deleted, so no new link may use it: use one fabrik_list_relation_types lists',new.relation using errcode='23514';
 end if;
 return new;
end $$;
reset role;

-- A save request naming a retired relation is refused before anything is saved, a preview too.
grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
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
-- A relation's record saved marked deleted retires it, once no record's latest version links with it; saved again
-- unmarked, it brings it back.
create or replace function fabrik_private.keep_reference() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare src text:=new.payload->>'source_version'; n jsonb; a jsonb; old_term text; x jsonb; t text; used bigint;
 retired timestamptz;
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
  -- A version marked deleted, as delete_record saves it, retires the relation, and one not marked deleted brings it back.
  -- It is refused while any record's latest version links with the relation, since saving that record again would carry
  -- the link forward. The lock makes a link being saved beside it wait, then see the relation retired.
  if new.payload->'properties'->'trashed_at' is not null then
   perform 1 from fabrik.relation_type r where r.code=a->>'code' for update;
   select count(distinct v.record_id) into used
   from fabrik.version_link l join fabrik.record_version v on v.version_id=l.source_version_id join fabrik.record r on r.record_id=v.record_id
   where l.relation=a->>'code' and r.deleted_at is null
    and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id);
   if used>0 then
    raise exception 'The relation "%" is in use: % link% with it in % latest version. Change those links, then delete it',a->>'code',
     case when used=1 then 'one record' else used||' records' end, case when used=1 then 's' else '' end,
     case when used=1 then 'its' else 'their' end using errcode='23514';
   end if;
   retired:=clock_timestamp();
  end if;
  insert into fabrik.relation_type(code,description,record_id,version_id,retired_at)
  values(a->>'code',a->>'description',new.record_id,new.version_id,retired)
  on conflict (code) do update set description=excluded.description,record_id=excluded.record_id,version_id=excluded.version_id,
   retired_at=excluded.retired_at;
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

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_list_relation_types() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 return (select coalesce(jsonb_agg(jsonb_build_object('code',t.code,'description',t.description,'single_parent',t.single_parent) order by t.code),'[]'::jsonb)
  from fabrik.relation_type t where t.retired_at is null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0066-retire-relations') on conflict (id) do nothing;
