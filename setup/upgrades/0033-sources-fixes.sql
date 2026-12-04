-- 0033-sources-fixes
-- base: 615c691
-- redeploy: fabrik-apps, source-query
-- Fixes to connected systems, from their first live check. fabrik_query_scope and fabrik_get_entity are volatile, so a
-- refusal is logged and the person reads it, rather than a database error. A field named in camel or mixed case, such
-- as htmlLink, is kept in the data dictionary in snake case, html_link, with the name it was given as given_as, and two
-- names that become one are refused, naming both. A term renamed in its own record keeps its old name among its other
-- names: known_term finds it by that name, and the dictionary's fields name it by its new one. When a propose_terms job
-- is done, fabrik_finish_job queues a match job by itself, comparing every object of a source in the job's scope whose
-- record kind, named <source>_<object>, has a field for a name, an email address or a phone number, so long as there
-- are two. A match across scopes is queued by a person, so a job names no object of a scope its claimants can't read.
-- fabrik_source_report says when matching last ran and whether a match job waits. A person's Same as keeps the labels
-- Data mapper gave the keys, and Not the same leaves a key alone with the split as its reason. Deleting a source record
-- ends its keys' matches. fabrik_get_history takes null for its cursor and its size. The same text is in setup.sql.
-- Safe to run twice. Run as the postgres login.

grant create on schema fabrik_task, fabrik to fabrik_reader;
set role fabrik_reader;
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

reset role;
revoke create on schema fabrik_task, fabrik from fabrik_reader;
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

-- A source record deleted ends the matches of its keys, kept as ended rows, once no source of that name is left.
create or replace function fabrik_private.end_source_matches() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare who uuid;
begin
 if old.deleted_at is not null or new.deleted_at is null or new.kind<>'model' then return null; end if;
 begin who:=(fabrik_private.current_actor()).actor_id; exception when others then who:=null; end;
 update fabrik_private.same_as m set ended_at=clock_timestamp(), ended_by=who
 where m.scope_id=new.scope_id and m.ended_at is null and not exists (select 1 from fabrik_private.sources() s where s.source=m.source);
 return null;
end $$;

revoke all on function fabrik_private.key_label(jsonb), fabrik_private.end_source_matches() from public, anon, authenticated;
grant execute on function fabrik_private.end_source_matches() to fabrik_owner;
set role fabrik_owner;
create or replace trigger source_matches_deleted after update of deleted_at on fabrik.record
 for each row execute function fabrik_private.end_source_matches();
reset role;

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

notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0033-sources-fixes') on conflict (id) do nothing;
