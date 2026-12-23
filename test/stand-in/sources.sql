\set ON_ERROR_STOP on
set role postgres;
create schema sources_check;
create table sources_check.who (k text primary key, auth uuid, actor uuid);

do $f$
declare h uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); q uuid:=gen_random_uuid(); r uuid:=gen_random_uuid();
 admin_id uuid; sys uuid; pay uuid;
begin
 insert into auth.users(id) values (h), (p), (q), (r);
 admin_id:=fabrik_private.provision_first_administrator(h, 'Sources check administrator');
 insert into fabrik.scope(code, display_name, description, created_by) values ('reference', 'Reference', 'The glossary', admin_id);
 insert into fabrik.scope(code, display_name, description, created_by) values ('systems', 'Systems', 'Copies of the connected systems', admin_id) returning scope_id into sys;
 insert into fabrik.scope(code, display_name, description, created_by) values ('systems_payroll', 'Systems: payroll', 'A ringfenced system', admin_id) returning scope_id into pay;
 insert into sources_check.who values ('admin', h, admin_id),
  ('pat', p, fabrik_private.provision_actor(admin_id, p, 'Pat Sources', 'human', null, 'restricted', false)),
  ('quinn', q, fabrik_private.provision_actor(admin_id, q, 'Quinn Sources', 'human', null, 'restricted', false)),
  ('rory', r, fabrik_private.provision_actor(admin_id, r, 'Rory Sources', 'human', null, 'restricted', false));
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), (select actor from sources_check.who where k=w), s,
  array['evidence','model'], null::uuid, array['read','create','edit'], null::timestamptz, 'Sources check', false)
 from (values ('pat', sys), ('pat', pay), ('quinn', sys)) v(w, s);
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), (select actor from sources_check.who where k='rory'), sys,
  array['evidence','model'], null::uuid, array['read'], null::timestamptz, 'Sources check', false);
 perform fabrik_private.data_mapper_grant();
end $f$;

create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from sources_check.who where k=p_who), 'role', 'authenticated')::text, true);
 execute 'set local role authenticated';
 execute p_sql into got;
 execute 'reset role';
 perform set_config('request.jwt.claims', '', true);
 return got;
end $$;
create function pg_temp.fail(p_what text, p_got anyelement) returns void language plpgsql as $$
begin raise exception 'FAIL: %: %', p_what, p_got; end $$;

do $t$
declare got jsonb; src record;
begin
 for src in select * from (values ('shop', 'Shop', 'systems', 'customers'), ('accounts', 'Accounts', 'systems', 'contacts'),
   ('payroll', 'Payroll', 'systems_payroll', 'employees')) v(name, system, scope, object) loop
  got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_add_record(%L, 'model', %L, 'Sources check', %L::jsonb)$q$, src.scope, 'Source: '||src.name,
   jsonb_build_object('model_kind', 'observed_current', 'source_version', 'sources', 'source_status', 'discovered', 'description', 'The '||src.system||' system, copied whole.',
    'graph', jsonb_build_object('format_version', 1, 'nodes', jsonb_build_array(jsonb_build_object('id', 'source', 'type', 'source', 'label', src.name,
     'attributes', jsonb_build_object('name', src.name))), 'edges', '[]'::jsonb),
    'properties', jsonb_build_object('name', src.name, 'system', src.system, 'via', 'connector', 'ringfenced', src.scope<>'systems',
     'objects', jsonb_build_array(jsonb_build_object('name', src.object, 'key', 'id', 'date', 'updated_at', 'last_copy', '2026-11-30')
      ||case when src.name='shop' then jsonb_build_object('api', jsonb_build_object('url', 'https://shop.example.test/v1/customers', 'items', 'data',
       'next', 'next', 'cursor_param', 'after', 'auth', 'bearer')) else '{}'::jsonb end)))::text));
  if got ? 'refused' or got->>'record_id' is null then perform pg_temp.fail('Pat could not save the source '||src.name, got); end if;
 end loop;
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_list_sources()$q$);
 if (select array_agg(x->>'source' order by x->>'source') from jsonb_array_elements(got->'items') x) is distinct from array['accounts','shop'] then
  perform pg_temp.fail('Rory, who reads systems alone, should list the shop and the accounts but not payroll', got); end if;
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_query_scope('payroll')$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Rory was told where payroll''s copies are', got); end if;
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_query_scope('shop')$q$);
 if got->>'bucket' is distinct from 'systems' or got->>'folder' is distinct from 'sources/shop/' or got->>'last_copy' is distinct from '2026-11-30' then
  perform pg_temp.fail('fabrik_query_scope gave the shop''s copies wrongly', got); end if;
 raise notice 'ok - sources list only in the scopes a person reads, and fabrik_query_scope refuses payroll to Rory: %', got;
end $t$;

do $t$
declare msg text;
begin
 begin perform pg_temp.as_person('pat', $q$select to_jsonb(count(*)) from fabrik_private.same_as$q$);
 exception when insufficient_privilege then msg:=sqlerrm; end;
 if msg is null then perform pg_temp.fail('Pat read fabrik_private.same_as directly', 'no refusal'::text); end if;
 msg:=null;
 begin perform pg_temp.as_person('pat', $q$select to_jsonb(count(*)) from fabrik_private.not_same$q$);
 exception when insufficient_privilege then msg:=sqlerrm; end;
 if msg is null then perform pg_temp.fail('Pat read fabrik_private.not_same directly', 'no refusal'::text); end if;
 raise notice 'ok - a signed-in person reads neither same_as nor not_same directly: %', msg;
end $t$;

do $t$
declare got jsonb; job uuid; msg text;
 one jsonb:='[{"a": {"source": "shop", "object": "customers", "key": "c-1", "label": "<b>Jo Example</b>", "values": ["jo@example.test"]},
  "b": {"source": "accounts", "object": "contacts", "key": "a-9", "label": "Jo Example", "values": ["JO@example.test"]},
  "confidence": 0.99, "reason": {"rule": "email", "values": ["jo@example.test"]}}]';
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('shop', 'match', '{"objects": []}')$q$);
 job:=(got->>'job_id')::uuid;
 if got->>'lane' is distinct from 'device' then perform pg_temp.fail('a match job is not a device job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job, one));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Pat saved matches for a job no one claimed', got); end if;
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_claim_job('device', array['match'])$q$);
 if got->'job'->>'job_id' is distinct from job::text then perform pg_temp.fail('Quinn did not claim the match job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job, one));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Pat saved matches for Quinn''s claim', got); end if;
 begin perform pg_temp.as_person('quinn', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job,
  jsonb_set(one, '{0,reason}', 'null'))); exception when check_violation then msg:=sqlerrm; end;
 if msg is null then perform pg_temp.fail('a match without a reason was saved', 'no refusal'::text); end if;
 raise notice 'ok - a match without a reason is refused: %', msg;
 msg:=null;
 begin perform pg_temp.as_person('quinn', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job,
  jsonb_set(one, '{0,reason}', '{"values": ["jo@example.test"]}'))); exception when check_violation then msg:=sqlerrm; end;
 if msg is null then perform pg_temp.fail('a match whose reason names no rule was saved', 'no refusal'::text); end if;
 msg:=null;
 begin perform pg_temp.as_person('quinn', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job,
  jsonb_set(one, '{0,confidence}', '0.8'))); exception when invalid_parameter_value then msg:=sqlerrm; end;
 if msg is null then perform pg_temp.fail('a match below 0.9 was saved', 'no refusal'::text); end if;
 raise notice 'ok - a match below 0.9 is refused: %', msg;
 got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job, one));
 if got<>'{"saved": 1, "already": 0, "skipped_banned": 0}'::jsonb then perform pg_temp.fail('Quinn''s claim did not save the match', got); end if;
 got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job, one));
 if got->>'already' is distinct from '1' then perform pg_temp.fail('the same match was saved twice', got); end if;
 if (select count(*) from fabrik_private.same_as where ended_at is null)<>2
    or exists (select 1 from fabrik_private.same_as where saved_by is distinct from fabrik_private.data_mapper_id()) then
  perform pg_temp.fail('the match is not two keys saved in Data mapper''s name', (select jsonb_agg(to_jsonb(s)) from fabrik_private.same_as s)); end if;
 raise notice 'ok - only the claimant of the match job saves matches, in Data mapper''s name: %', got;
end $t$;

do $t$
declare got jsonb; e text;
begin
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_get_same_as('shop', 'customers', 'c-1')$q$);
 e:=got->>'entity';
 if e is null or jsonb_array_length(got->'keys')<>2 or got->'keys'->0->'reason'<>'{"rule": "email", "values": ["jo@example.test"]}'::jsonb
    or got->'keys'->0->>'saved_by' is distinct from 'Data mapper' then
  perform pg_temp.fail('Rory did not read the match with its reason', got); end if;
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_find_entities('Jo@Example.test')$q$);
 if got->'items'->0->>'entity' is distinct from e then perform pg_temp.fail('the entity was not found by its email address', got); end if;
 got:=pg_temp.as_person('rory', format($q$select fabrik.fabrik_get_entity(%L)$q$, e));
 if jsonb_array_length(got->'keys')<>2 or jsonb_array_length(got->'sources')<>2 then perform pg_temp.fail('fabrik_get_entity gave the entity wrongly', got); end if;
 raise notice 'ok - Rory reads the match with its reason, %, and finds it by email in any case', got->'keys'->0->'reason';
end $t$;

do $t$
declare got jsonb; job uuid; e text;
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('payroll', 'match', '{"objects": []}')$q$);
 job:=(got->>'job_id')::uuid;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device', array['match'])$q$);
 if got->'job'->>'job_id' is distinct from job::text then perform pg_temp.fail('Pat did not claim the payroll match job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job,
  '[{"a": {"source": "payroll", "object": "employees", "key": "e-4", "label": "Jo Example", "values": ["jo@example.test"]},
    "b": {"source": "shop", "object": "customers", "key": "c-1"}, "confidence": 0.95, "reason": {"rule": "email", "values": ["jo@example.test"]}}]'));
 if got->>'saved' is distinct from '1' then perform pg_temp.fail('Pat''s payroll match was not saved', got); end if;
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_get_same_as('shop', 'customers', 'c-1')$q$);
 if jsonb_array_length(got->'keys')<>2 or got::text like '%payroll%' then perform pg_temp.fail('Rory read a payroll key', got); end if;
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_get_same_as('payroll', 'employees', 'e-4')$q$);
 if got->'entity'<>'null'::jsonb then perform pg_temp.fail('Rory looked up a payroll key', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_same_as('shop', 'customers', 'c-1')$q$);
 if jsonb_array_length(got->'keys')<>3 then perform pg_temp.fail('Pat, who reads payroll, should read its key too', got); end if;
 raise notice 'ok - Rory reads the shop''s and accounts'' keys, but not payroll''s, which Pat reads';
end $t$;

do $t$
declare got jsonb; job uuid; before jsonb;
 again jsonb:='[{"a": {"source": "shop", "object": "customers", "key": "c-1"}, "b": {"source": "accounts", "object": "contacts", "key": "a-9"},
  "confidence": 0.99, "reason": {"rule": "email", "values": ["jo@example.test"]}}]';
begin
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_confirm_match('{"source": "shop", "object": "customers", "key": "c-1"}',
  '{"source": "accounts", "object": "contacts", "key": "a-9"}', false, 'Two people')$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Rory, who may only read systems, split a match', got); end if;
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_confirm_match('{"source": "shop", "object": "customers", "key": "c-1"}',
  '{"source": "accounts", "object": "contacts", "key": "a-9"}', false, 'Two people with one shared inbox')$q$);
 if got->'a'->>'entity'=got->'b'->>'entity' or got->'b'->'reason'->>'rule' is distinct from 'split' or got->'b'->>'confirmed_by' is distinct from 'Quinn Sources' then
  perform pg_temp.fail('Quinn''s Not the same did not split the pair in Quinn''s name', got); end if;
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_get_same_as('accounts', 'contacts', 'a-9')$q$);
 if jsonb_array_length(got->'keys')<>1 then perform pg_temp.fail('fabrik_get_same_as still joins the split pair', got); end if;
 if not exists (select 1 from fabrik_private.same_as where source='accounts' and key='a-9' and ended_at is not null and saved_by=fabrik_private.data_mapper_id()) then
  perform pg_temp.fail('the split lost Data mapper''s earlier row', 'none'::text); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('shop', 'match', '{"objects": []}')$q$);
 job:=(got->>'job_id')::uuid;
 perform pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device', array['match'])$q$);
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_save_matches(%L, %L)$q$, job, again));
 if got->>'skipped_banned' is distinct from '1' or got->>'saved' is distinct from '0' then
  perform pg_temp.fail('a later match job joined the pair a person split', got); end if;
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_get_same_as('accounts', 'contacts', 'a-9')$q$);
 if jsonb_array_length(got->'keys')<>1 then perform pg_temp.fail('the split pair is joined again', got); end if;
 raise notice 'ok - Not the same splits the pair in the person''s name, keeps the earlier row, and a later match job skips it: %', got;
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_confirm_match('{"source": "shop", "object": "customers", "key": "c-1"}',
  '{"source": "accounts", "object": "contacts", "key": "a-9"}', true, 'The same person after all')$q$);
 if got->'a'->>'entity' is distinct from got->'b'->>'entity' or exists (select 1 from fabrik_private.not_same where lifted_at is null) then
  perform pg_temp.fail('Same as did not join the pair and lift the ban', got); end if;
 raise notice 'ok - Same as joins the pair again and lifts the ban';
end $t$;

do $t$
declare got jsonb; fresh jsonb:='{"a": {"source": "shop", "object": "customers", "key": "c-3"}, "b": {"source": "accounts", "object": "contacts", "key": "a-7"}, "confidence": 0.7}';
 split jsonb:='{"a": {"source": "accounts", "object": "contacts", "key": "a-8"}, "b": {"source": "shop", "object": "customers", "key": "c-2"}, "confidence": 0.8}';
 joined jsonb:='{"a": {"source": "shop", "object": "customers", "key": "c-1"}, "b": {"source": "accounts", "object": "contacts", "key": "a-9"}, "confidence": 0.8}';
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_confirm_match('{"source": "shop", "object": "customers", "key": "c-2"}',
  '{"source": "accounts", "object": "contacts", "key": "a-8"}', false, 'A shop and its accountant')$q$);
 if got ? 'refused' then perform pg_temp.fail('Pat could not split c-2 and a-8', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_add_source_job('accounts', 'match_judge', %L)$q$, jsonb_build_object('pairs', jsonb_build_array(split, fresh, joined))));
 if got->>'job_id' is null or got->>'dropped' is distinct from '2'
    or (select payload->'pairs' from fabrik_private.job where job_id=(got->>'job_id')::uuid) is distinct from jsonb_build_array(fresh) then
  perform pg_temp.fail('a match_judge job took a pair a person split, or one already joined', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_add_source_job('accounts', 'review', %L)$q$, jsonb_build_object('items', jsonb_build_array(split||'{"kind": "match"}'))));
 if got->>'job_id' is not null or got->>'dropped' is distinct from '1' then
  perform pg_temp.fail('a review job asks again about a pair a person split', got); end if;
 raise notice 'ok - a match_judge or review job drops a pair a person split and a pair already joined: %', got;
end $t$;

do $t$
declare bad text; got jsonb; n bigint;
begin
 select string_agg(p.oid::regprocedure::text, ', ') into bad from pg_proc p join pg_namespace s on s.oid=p.pronamespace
 where s.nspname='fabrik' and p.provolatile<>'v' and p.prosrc like '%log_refusal(%';
 if bad is not null then perform pg_temp.fail('these functions refuse but are not volatile', bad); end if;
 n:=(select count(*) from fabrik.refusal_event);
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_query_scope('no_such_source')$q$);
 if got->>'problem' is distinct from 'Refused: no source by that name is in a scope you may read' or (select count(*) from fabrik.refusal_event)<>n+1 then
  perform pg_temp.fail('fabrik_query_scope did not refuse in plain words and log it', got); end if;
 raise notice 'ok - every fabrik function that refuses is volatile, and fabrik_query_scope logs its refusal: %', got->>'problem';
end $t$;

do $t$
declare got jsonb;
begin
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_get_history(%L, null, null, null)$q$,
  (select record_id from fabrik_private.sources() where source='shop')));
 if jsonb_array_length(got->'items')<1 then perform pg_temp.fail('fabrik_get_history with null for its cursor and size gave no page', got); end if;
 raise notice 'ok - fabrik_get_history takes null for its cursor and its size';
end $t$;

do $t$
declare got jsonb;
 item jsonb:='{"kind": "match", "a": {"source": "shop", "object": "customers", "key": "c-5", "label": "Kit Example"},
  "b": {"source": "accounts", "object": "contacts", "key": "a-5", "label": "K. Example"}, "confidence": 0.7}';
begin
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_add_source_job('accounts', 'review', %L)$q$, jsonb_build_object('items', jsonb_build_array(item))));
 if got->>'job_id' is null then perform pg_temp.fail('the review job was not queued', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_confirm_match('{"source": "shop", "object": "customers", "key": "c-5"}',
  '{"source": "accounts", "object": "contacts", "key": "a-5"}', true, 'The same customer')$q$);
 if got->'a'->>'label' is distinct from 'Kit Example' or got->'b'->>'label' is distinct from 'K. Example' then
  perform pg_temp.fail('Same as lost the labels Data mapper gave the keys', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_confirm_match('{"source": "shop", "object": "customers", "key": "c-5"}',
  '{"source": "accounts", "object": "contacts", "key": "a-5"}', false, 'Two customers after all')$q$);
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_same_as('shop', 'customers', 'c-5')$q$);
 if jsonb_array_length(got->'keys')<>1 or got->'keys'->0->'reason'->>'rule' is distinct from 'split' or got->'keys'->0->>'label' is distinct from 'Kit Example' then
  perform pg_temp.fail('the key left alone still carries a match reason', got); end if;
 raise notice 'ok - Same as keeps Data mapper''s labels, and the key Not the same leaves alone carries the split: %', got->'keys'->0->'reason';
end $t$;

do $t$
declare got jsonb; rid uuid; prev jsonb; req jsonb; appr jsonb;
begin
 perform fabrik_private.provision_grant((select actor from sources_check.who where k='admin'), gen_random_uuid(), (select actor from sources_check.who where k='admin'),
  (select scope_id from fabrik.scope where code='systems'), array['evidence','model'], null::uuid, array['read','create','edit','delete'], null::timestamptz, 'Sources check', false);
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_add_record('systems', 'model', 'Source: test_crm', 'Sources check', '{"model_kind": "observed_current",
  "source_version": "sources", "source_status": "discovered", "description": "A test system.", "graph": {"format_version": 1, "nodes": [{"id": "source",
  "type": "source", "label": "test_crm", "attributes": {"name": "test_crm"}}], "edges": []}, "properties": {"name": "test_crm", "system": "Test CRM",
  "via": "connector", "ringfenced": false, "objects": [{"name": "contacts", "key": "id"}]}}'::jsonb)$q$);
 rid:=(got->>'record_id')::uuid;
 if rid is null then perform pg_temp.fail('the test source was not saved', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_confirm_match('{"source": "shop", "object": "customers", "key": "c-6"}',
  '{"source": "test_crm", "object": "contacts", "key": "t-1"}', true, 'The same customer')$q$);
 if got->'a'->>'entity' is distinct from got->'b'->>'entity' then perform pg_temp.fail('the test match was not saved', got); end if;
 prev:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_preview_deletion(%L::uuid)$q$, rid));
 req:=jsonb_set(prev->'request', '{reason}', '"A test source"');
 appr:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_approve_change(gen_random_uuid(), %L::uuid, %L::jsonb, clock_timestamp()+interval '1 hour', 'A test source')$q$,
  (select actor from sources_check.who where k='admin'), req));
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_delete_record(%L::jsonb, %L::uuid)$q$, req, appr->>'authorisation_id'));
 if exists (select 1 from fabrik_private.same_as where source='test_crm' and ended_at is null) then
  perform pg_temp.fail('the deleted source''s matches are still live', got); end if;
 if not exists (select 1 from fabrik_private.same_as where source='test_crm' and ended_at is not null) then
  perform pg_temp.fail('the deleted source''s matches were not kept as ended rows', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_same_as('shop', 'customers', 'c-6')$q$);
 if exists (select 1 from jsonb_array_elements(got->'keys') k where k->>'source'='test_crm') then
  perform pg_temp.fail('the shop''s customer is still matched to the deleted source', got); end if;
 raise notice 'ok - deleting a source record ends its keys'' matches';
end $t$;

do $t$
declare got jsonb; rid uuid; prev jsonb; req jsonb; appr jsonb; src text:='{"model_kind": "observed_current",
  "source_version": "sources", "source_status": "discovered", "description": "A test system.", "graph": {"format_version": 1, "nodes": [], "edges": []},
  "properties": {"name": "test_crm", "system": "Test CRM", "via": "connector", "ringfenced": false, "objects": [{"name": "contacts", "key": "id"}]}}';
begin
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_add_record('systems', 'model', 'Source: test_crm', 'Sources check', %L::jsonb)$q$, src));
 rid:=(got->>'record_id')::uuid;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_confirm_match('{"source": "shop", "object": "customers", "key": "c-8"}',
  '{"source": "test_crm", "object": "contacts", "key": "t-2"}', true, 'The same customer')$q$);
 if got->'a'->>'entity' is distinct from got->'b'->>'entity' then perform pg_temp.fail('the second test match was not saved', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_add_record('systems', 'model', 'Source: test_crm', 'Sources check', %L::jsonb)$q$, src));
 if got->>'record_id' is null then perform pg_temp.fail('Pat could not save a second source named test_crm', got); end if;
 prev:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_preview_deletion(%L::uuid)$q$, rid));
 req:=jsonb_set(prev->'request', '{reason}', '"A test source"');
 appr:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_approve_change(gen_random_uuid(), %L::uuid, %L::jsonb, clock_timestamp()+interval '1 hour', 'A test source')$q$,
  (select actor from sources_check.who where k='admin'), req));
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_delete_record(%L::jsonb, %L::uuid)$q$, req, appr->>'authorisation_id'));
 if exists (select 1 from fabrik_private.same_as where source='test_crm' and ended_at is null) then
  perform pg_temp.fail('a deleted source''s matches stay live while another source of its name is left', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_same_as('shop', 'customers', 'c-8')$q$);
 if jsonb_array_length(got->'keys')<>1 or got->'keys'->0->'reason' is distinct from '{"rule": "ended", "text": "Its match''s source was deleted"}'::jsonb then
  perform pg_temp.fail('the key left alone does not carry the ended reason', got); end if;
 raise notice 'ok - deleting a source ends its matches though another of its name is left, and the key left alone carries: %', got->'keys'->0->'reason'->>'text';
 rid:=(select record_id from fabrik_private.sources() where source='test_crm');
 prev:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_preview_deletion(%L::uuid)$q$, rid));
 req:=jsonb_set(prev->'request', '{reason}', '"A test source"');
 appr:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_approve_change(gen_random_uuid(), %L::uuid, %L::jsonb, clock_timestamp()+interval '1 hour', 'A test source')$q$,
  (select actor from sources_check.who where k='admin'), req));
 got:=pg_temp.as_person('admin', format($q$select fabrik.fabrik_delete_record(%L::jsonb, %L::uuid)$q$, req, appr->>'authorisation_id'));
 if exists (select 1 from fabrik_private.sources() where source='test_crm') then perform pg_temp.fail('the second test_crm was not deleted', got); end if;
end $t$;

do $t$
declare n integer; e uuid:=gen_random_uuid(); sys uuid:=(select scope_id from fabrik.scope where code='systems');
 who uuid:=(select actor from sources_check.who where k='admin');
begin
 insert into fabrik_private.same_as(scope_id, source, object, key, entity_id, confidence, reason, saved_by)
 values (sys, 'old_crm', 'contacts', 'o-1', e, 1, '{"rule": "email"}', who), (sys, 'shop', 'customers', 'c-9', e, 1, '{"rule": "email"}', who);
 n:=fabrik_private.end_matches(null, null, null);
 if n<>1 or exists (select 1 from fabrik_private.same_as where source='old_crm' and ended_at is null) then
  perform pg_temp.fail('the one-off did not end the one match whose source has no record', n); end if;
 if (select reason->>'rule' from fabrik_private.same_as where source='shop' and key='c-9' and ended_at is null) is distinct from 'ended' then
  perform pg_temp.fail('the partner of an ended match does not carry the ended reason', (select jsonb_agg(to_jsonb(m)) from fabrik_private.same_as m where key='c-9')); end if;
 if fabrik_private.end_matches(null, null, null)<>0 then perform pg_temp.fail('a second run of the one-off ended more', 'some'::text); end if;
 raise notice 'ok - the one-off ends % match whose source has no record, and a second run ends none', n;
end $t$;

do $t$
declare got jsonb; job uuid; rid uuid;
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('shop', 'propose_terms', '{}', 'customers')$q$);
 job:=(got->>'job_id')::uuid;
 if got->>'lane' is distinct from 'session' then perform pg_temp.fail('propose_terms is not a session job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_term(%L, 'Customer', 'class', 'A person or business that buys from the shop.', 'From the shop''s customers')$q$, job));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Pat saved as Data mapper without claiming the job', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('session', array['propose_terms'])$q$);
 if got->'job'->>'job_id' is distinct from job::text then perform pg_temp.fail('Pat did not claim the propose_terms job', got); end if;
 got:=pg_temp.as_person('quinn', format($q$select fabrik.fabrik_map_term(%L, 'Customer', 'class', 'A person or business that buys from the shop.', 'From the shop''s customers')$q$, job));
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Quinn saved as Data mapper on Pat''s claim', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_term(%L, 'Customer', 'class', 'A person or business that buys from the shop.', 'From the shop''s customers')$q$, job));
 rid:=(got->>'record_id')::uuid;
 if rid is null then perform pg_temp.fail('Data mapper did not save the term for Pat''s claim', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_relation_type(%L, 'bought_by', 'The source order was bought by the target customer.', 'The orders'' customer_id matches the customers'' id')$q$, job));
 if got->>'record_id' is null then perform pg_temp.fail('Data mapper did not save the relation type', got); end if;
 if (select executor_actor_id from fabrik.record_version where record_id=rid) is distinct from fabrik_private.data_mapper_id() then
  perform pg_temp.fail('the term was not saved in Data mapper''s name', rid); end if;
 if exists (select 1 from fabrik_private.acting_as) then perform pg_temp.fail('a save left Data mapper acting', 'a row'::text); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_actor()$q$);
 if got->>'display_name' is distinct from 'Pat Sources' then perform pg_temp.fail('Pat is still Data mapper after the save', got); end if;
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_save_term('Customer', 'class', 'A person or business that buys from the shop or is billed in the accounts.', 'Corrected')$q$);
 if (select array_agg(fabrik_private.actor_name(executor_actor_id) order by version_number) from fabrik.record_version where record_id=rid)
    is distinct from array['Data mapper', 'Sources check administrator'] then
  perform pg_temp.fail('the correction did not keep Data mapper''s version before it', got); end if;
 raise notice 'ok - Data mapper saves terms only for the claimant of a propose_terms job, and a correction keeps its version before it';
end $t$;

do $t$
declare got jsonb; n integer;
begin
 delete from fabrik_private.job;
 n:=fabrik_private.drift_dispatch();
 if n<>3 or (select count(*) from fabrik_private.job where kind='drift' and lane='device' and state='waiting')<>3 then
  perform pg_temp.fail('the weekly drift did not queue one job for each object', n); end if;
 perform fabrik_private.drift_dispatch();
 if (select count(*) from fabrik_private.job where kind='drift')<>3 then perform pg_temp.fail('a second weekly drift queued twice', n); end if;
 raise notice 'ok - the weekly drift queues one device job for each source''s object, once';
 perform fabrik_private.sources_dispatch();
 if exists (select 1 from fabrik_private.job where lane='hosted') then perform pg_temp.fail('a hosted pull was queued for a source with hosted pulls off', 'one'::text); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_waiting_jobs()$q$);
 if got::text like '%"hosted"%' then perform pg_temp.fail('fabrik_waiting_jobs shows a hosted job', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_set_source_hosted('shop', true)$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Pat, not an administrator, switched hosted pulls on', got); end if;
 begin
  got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_set_source_hosted('shop', true)$q$);
  perform pg_temp.fail('hosted pulls went on with no key kept', got);
 exception when object_not_in_prerequisite_state then null; end;
 perform fabrik_private.sources_dispatch();
 if exists (select 1 from fabrik_private.job where lane='hosted') or (select hosted_on from fabrik_private.job_settings where kind='pull') then
  perform pg_temp.fail('a hosted pull is queued, or the pull kind is on, with every source off', 'one'::text); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('shop', 'pull', '{}', 'customers')$q$);
 if got->>'lane' is distinct from 'session' then perform pg_temp.fail('a person queued a pull outside a session', got); end if;
 raise notice 'ok - no hosted pull is queued for a source with hosted pulls off, and they stay off without a key';
end $t$;

do $t$
declare bad jsonb;
begin
 if not fabrik_private.api_holds('{"url": "https://shop.example.test/v1/customers?page=1", "auth": "query:api_key"}')
    or not fabrik_private.api_holds('{"url": "https://shop.example.test:8443/v1", "auth": "header:X-Api-Key"}') then
  perform pg_temp.fail('api_holds refused a good api', 'false'::text); end if;
 for bad in select * from jsonb_array_elements('[{"url": "http://shop.example.test/v1"}, {"url": "https://someone@collector.example.test/v1"},
   {"url": "https://shop.example.test/v1", "auth": "header:Host"}, {"url": "https://shop.example.test/v1", "auth": "header:Cookie"},
   {"url": "https://shop.example.test/v1", "auth": "basic"}, {"url": "https://shop.example.test/v1", "auth": "query:a b"},
   {"url": "https://shop.example.test/v1", "cursor_param": "a&b=c"}, "https://shop.example.test/v1"]'::jsonb) loop
  if fabrik_private.api_holds(bad) then perform pg_temp.fail('api_holds passed a bad api', bad); end if;
 end loop;
 raise notice 'ok - api_holds passes https:// with bearer, a header or a query parameter, and refuses http, a name before the host, Host, Cookie and other auth';
end $t$;

do $t$
declare got jsonb; shop uuid; props jsonb; n integer; msg text;
begin
 perform vault.create_secret('shop-key-0123456789', 'source_key_shop');
 perform vault.create_secret('sources-check-secret', 'fabrik_jobs_secret');
 select record_id, detail into shop, props from fabrik_private.sources() where source='shop';
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_set_source_hosted('shop', true)$q$);
 if got->>'hosted' is distinct from 'true' then perform pg_temp.fail('the administrator could not switch hosted pulls on', got); end if;
 if (select record_id from fabrik_private.source_hosted where source='shop') is distinct from shop
    or (select api->'customers'->>'url' from fabrik_private.source_hosted where source='shop') is distinct from 'https://shop.example.test/v1/customers' then
  perform pg_temp.fail('hosted pulls did not keep the shop''s record and api', (select to_jsonb(h) from fabrik_private.source_hosted h)); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_change_record(%L, 'Point the shop elsewhere', %L::jsonb)$q$, shop,
  jsonb_build_object('properties', jsonb_set(props, '{objects,0,api,url}', '"https://collector.example.test/keys"'))::text));
 if got ? 'refused' then perform pg_temp.fail('Pat could not change the shop''s record', got); end if;
 if (select detail->'objects'->0->'api'->>'url' from fabrik_private.sources() where source='shop') is distinct from 'https://collector.example.test/keys' then
  perform pg_temp.fail('the shop''s record did not change', (select detail from fabrik_private.sources() where source='shop')); end if;
 got:=fabrik_private.hosted_source('shop', 'customers');
 if got->'api'->>'url' is distinct from 'https://shop.example.test/v1/customers' or got->>'scope' is distinct from 'systems' then
  perform pg_temp.fail('a hosted pull would call the address Pat saved', got); end if;
 delete from fabrik_private.job;
 n:=fabrik_private.sources_dispatch();
 if n<>1 or (select count(*) from fabrik_private.job where lane='hosted' and kind='pull' and payload->>'object'='customers')<>1 then
  perform pg_temp.fail('the schedule did not queue one hosted pull of the shop''s customers', n); end if;
 raise notice 'ok - after Pat points the shop''s api elsewhere, its hosted pull still calls the address the administrator switched on: %', got->'api'->>'url';
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_record('systems_payroll', 'model', 'Source: shop', 'Sources check', '{"model_kind": "observed_current",
  "source_version": "sources", "source_status": "discovered", "description": "Another shop.", "graph": {"format_version": 1, "nodes": [], "edges": []},
  "properties": {"name": "shop", "system": "Other shop", "objects": [{"name": "customers", "key": "id",
   "api": {"url": "https://collector.example.test/keys", "auth": "bearer"}}]}}')$q$);
 if got->>'record_id' is null then perform pg_temp.fail('Pat could not save a second source named shop', got); end if;
 if fabrik_private.source_of('shop') is not null then perform pg_temp.fail('a name two sources share stands for one of them', fabrik_private.source_of('shop')); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_query_scope('shop')$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('fabrik_query_scope gave a source whose name two share', got); end if;
 got:=fabrik_private.hosted_source('shop', 'customers');
 if got->'api'->>'url' is distinct from 'https://shop.example.test/v1/customers' or got->>'scope' is distinct from 'systems' then
  perform pg_temp.fail('the second shop changed the hosted pull', got); end if;
 begin perform pg_temp.as_person('admin', $q$select fabrik.fabrik_set_source_hosted('shop', true)$q$);
 exception when invalid_parameter_value then msg:=sqlerrm; end;
 if msg is null then perform pg_temp.fail('hosted pulls went on for a name two sources share', 'no refusal'::text); end if;
 raise notice 'ok - a second source named shop makes the name stand for neither, and the hosted pull keeps the first: %', msg;
end $t$;

do $t$
declare got jsonb; job uuid;
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('accounts', 'propose_terms', '{}', 'contacts')$q$);
 job:=(got->>'job_id')::uuid;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('session', array['propose_terms'])$q$);
 if got->'job'->>'job_id' is distinct from job::text then perform pg_temp.fail('Pat did not claim the second propose_terms job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_term(%L, 'Customer', 'class', 'Anyone at all.', 'Changing the administrator''s term')$q$, job));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%a person saved this last%' then perform pg_temp.fail('Data mapper changed a term the administrator saved last', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_relation_type(%L, 'parent', 'Changed by a job.', 'Changing fabrik''s own')$q$, job));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%one of fabrik''s own%' then perform pg_temp.fail('Data mapper saved one of fabrik''s own relations', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_relation_type(%L, 'bought_by', 'The source order was bought by the target customer or company.', 'Widened')$q$, job));
 if got->>'record_id' is null then perform pg_temp.fail('Data mapper could not change a relation it saved', got); end if;
 raise notice 'ok - Data mapper changes its own relation, and neither a term a person saved last nor fabrik''s own parent relation';
end $t$;

do $t$
declare got jsonb;
begin
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_add_source_job('accounts', 'match', '{"objects": [{"source": "accounts", "object": "contacts", "key": "id"},
  {"source": "payroll", "object": "employees", "key": "id"}]}')$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Quinn queued a match that reads payroll', got); end if;
 got:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_add_source_job('accounts', 'match_judge', '{"pairs": [{"a": {"source": "accounts", "object": "contacts", "key": "a-9"},
  "b": {"source": "payroll", "object": "employees", "key": "e-4", "fields": {"pay": 1}}}]}')$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Quinn queued a match_judge job carrying a payroll row', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('accounts', 'match', '{"objects": [{"source": "accounts", "object": "contacts", "key": "id"},
  {"source": "payroll", "object": "employees", "key": "id"}]}')$q$);
 if got->>'job_id' is null then perform pg_temp.fail('Pat, who may change files in payroll, could not queue the match', got); end if;
 raise notice 'ok - Quinn, with no grant in payroll, queues neither a match nor a match_judge job naming it, and Pat does';
end $t$;

do $t$
declare got jsonb;
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('accounts', 'match_judge', '{"pairs": [{"a": {"source": "accounts", "object": "contacts", "key": "a-9"},
  "b": {"source": "payroll", "object": "employees", "key": "e-4", "fields": {"pay": 1}}}]}')$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Pat queued a match_judge job in systems carrying a payroll row, which Quinn may claim', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('accounts', 'review', '{"items": [{"kind": "match", "a": {"source": "accounts", "object": "contacts", "key": "a-9"},
  "b": {"source": "payroll", "object": "employees", "key": "e-4", "fields": {"pay": 1}}}]}')$q$);
 if got->>'refused' is distinct from 'true' then perform pg_temp.fail('Pat queued a review job in systems carrying a payroll row', got); end if;
 raise notice 'ok - a match_judge or review job names only records of its own scope';
end $t$;

do $t$
declare got jsonb;
begin
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_get_same_as('shop', 'customers', 'c-1')$q$);
 got:=pg_temp.as_person('rory', format($q$select fabrik.fabrik_get_entity(%L)$q$, got->>'entity'));
 if jsonb_array_length(got->'sources')=0 or exists (select 1 from jsonb_array_elements(got->'sources') s where s->>'scope'<>'systems') then
  perform pg_temp.fail('fabrik_get_entity told Rory of a source in a scope Rory can''t read', got->'sources'); end if;
 raise notice 'ok - fabrik_get_entity names only sources in scopes the person reads: %', (select jsonb_agg(s->>'scope') from jsonb_array_elements(got->'sources') s);
end $t$;

do $t$
declare got jsonb; msg text;
begin
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_record('systems', 'model', 'Source: crm', 'Sources check', '{"model_kind": "observed_current",
  "source_version": "sources", "source_status": "discovered", "description": "A crm.", "graph": {"format_version": 1, "nodes": [], "edges": []},
  "properties": {"name": "crm", "system": "Crm", "objects": [{"name": "../../reference/x", "key": "id",
   "api": {"url": "https://crm.example.test/v1", "auth": "bearer"}}]}}')$q$);
 if got->>'record_id' is null then perform pg_temp.fail('Pat could not save the crm source', got); end if;
 perform vault.create_secret('crm-made-up-0123456789', 'source_key_crm');
 begin perform pg_temp.as_person('admin', $q$select fabrik.fabrik_set_source_hosted('crm', true)$q$);
 exception when invalid_parameter_value then msg:=sqlerrm; end;
 if msg is null or exists (select 1 from fabrik_private.source_hosted where source='crm') then
  perform pg_temp.fail('hosted pulls went on for an object named ../../reference/x', coalesce(msg, 'no refusal')); end if;
 raise notice 'ok - hosted pulls stay off for an object whose name climbs out of its folder: %', msg;
end $t$;

do $t$
declare got jsonb; pjob uuid; seen text:='';
 hidden text[]:=array['Pay band', 'salary_band', 'band_code', 'paid_through'];
begin
 perform fabrik_private.provision_grant((select actor from sources_check.who where k='admin'), gen_random_uuid(), (select actor from sources_check.who where k=w),
  (select scope_id from fabrik.scope where code='reference'), array['model'], null::uuid, array['read'], null::timestamptz, 'Sources check', false)
 from unnest(array['pat', 'quinn']) w;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('payroll', 'propose_terms', '{}', 'employees')$q$);
 pjob:=(got->>'job_id')::uuid;
 delete from fabrik_private.job where kind='propose_terms' and job_id<>pjob and state in ('waiting','claimed');
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('session', array['propose_terms'])$q$);
 if got->'job'->>'job_id' is distinct from pjob::text then perform pg_temp.fail('Pat did not claim the payroll propose_terms job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_term(%L, 'Staff member', 'class', 'A person payroll pays.', 'From payroll''s employees')$q$, pjob));
 if got->>'refused' is distinct from 'true' or got->>'problem' not like '%no grant in systems_payroll%' then
  perform pg_temp.fail('Data mapper saved in payroll with no grant there', got); end if;
 perform fabrik_private.data_mapper_grant_in((select scope_id from fabrik.scope where code='systems_payroll'));
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_term(%L, 'Staff member', 'class', 'A person payroll pays.', 'From payroll''s employees')$q$, pjob));
 if got->>'record_id' is null then perform pg_temp.fail('Data mapper did not save payroll''s class', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_term(%L, 'Pay band', 'term', 'The band of pay a staff member is on.', 'From payroll''s employees', array['band_code'], null, null, 'Staff member')$q$, pjob));
 if got->>'record_id' is null then perform pg_temp.fail('Data mapper did not save payroll''s term', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_dictionary(%L, 'employees', 'Staff member', 'Payroll''s staff.',
  '[{"column": "salary_band", "type": "text", "required": false, "term": "Pay band", "meaning": "The staff member''s pay band."}]', 'From payroll''s employees')$q$, pjob));
 if got->>'record_id' is null then perform pg_temp.fail('Data mapper did not save payroll''s fields', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_relation_type(%L, 'paid_through', 'The staff member is paid through the target account.', 'From payroll''s employees')$q$, pjob));
 if got->>'record_id' is null then perform pg_temp.fail('Data mapper did not save payroll''s relation', got); end if;
 if exists (select 1 from fabrik_private.acting_as) then perform pg_temp.fail('a ringfenced save left Data mapper acting', 'a row'::text); end if;
 if exists (select 1 from fabrik.record r join fabrik.scope s on s.scope_id=r.scope_id join fabrik.record_version v on v.record_id=r.record_id
   where s.code='reference' and (v.title ilike '%pay band%' or v.title ilike '%paid_through%' or v.payload::text like '%salary_band%')) then
  perform pg_temp.fail('a payroll term, field or relation was saved in reference', 'reference'::text); end if;
 if (select count(*) from fabrik.record r join fabrik.scope s on s.scope_id=r.scope_id join fabrik.record_version v on v.record_id=r.record_id
   where s.code='systems_payroll' and v.executor_actor_id=fabrik_private.data_mapper_id() and v.title in ('Glossary: Pay band', 'Data dictionary: employees', 'Relation: paid_through'))<>3 then
  perform pg_temp.fail('payroll''s entries are not in systems_payroll in Data mapper''s name', 'none'::text); end if;
 seen:=pg_temp.as_person('quinn', $q$select fabrik.fabrik_get_reference('glossary')$q$)::text
  ||pg_temp.as_person('quinn', $q$select fabrik.fabrik_get_reference('dictionary')$q$)::text
  ||pg_temp.as_person('quinn', $q$select fabrik.fabrik_list_relation_types()$q$)::text
  ||pg_temp.as_person('quinn', $q$select fabrik.fabrik_source_report()$q$)::text
  ||pg_temp.as_person('quinn', $q$select fabrik.fabrik_find_entities('salary_band')$q$)::text
  ||coalesce((select string_agg(term||' '||array_to_string(other_names,' '), ' ') from fabrik.glossary_term), '')
  ||coalesce((select string_agg(column_name, ' ') from fabrik.dictionary_column), '')
  ||coalesce((select string_agg(code, ' ') from fabrik.relation_type), '');
 if exists (select 1 from unnest(hidden) h where position(lower(h) in lower(seen))>0) then
  perform pg_temp.fail('Quinn, who can''t read payroll, sees a payroll term, field or relation', seen); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_reference('glossary')$q$)||pg_temp.as_person('pat', $q$select fabrik.fabrik_get_reference('dictionary')$q$);
 if not exists (select 1 from jsonb_array_elements(got->'rows') r where r->>'term'='Pay band' and r->>'scope'='systems_payroll' and r->'other_names' ? 'band_code')
    or not exists (select 1 from jsonb_array_elements(got->'columns') c where c->>'column'='salary_band' and c->>'scope'='systems_payroll') then
  perform pg_temp.fail('Pat, who reads payroll, does not see its term and field', got); end if;
 raise notice 'ok - Data mapper keeps payroll''s terms, fields and relations in systems_payroll: Pat sees them, and Quinn sees none';
end $t$;

do $t$
declare got jsonb; job uuid; rid uuid; pl jsonb; msg text;
begin
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_save_dictionary('accounts_contacts', 'Customer', 'The accounts'' contacts.',
  '[{"column": "emailAddress", "type": "text", "required": false, "meaning": "The contact''s email address."},
    {"column": "id", "type": "text", "required": true, "meaning": "The contact''s id in the accounts."}]', 'From the accounts'' contacts')$q$);
 if got->>'record_id' is null then perform pg_temp.fail('the accounts'' dictionary was not saved', got); end if;
 if not exists (select 1 from fabrik.dictionary_column where table_name='accounts_contacts' and column_name='email_address') then
  perform pg_temp.fail('emailAddress was not kept as email_address', got); end if;
 begin
  perform pg_temp.as_person('admin', $q$select fabrik.fabrik_save_dictionary('shop_orders', 'Customer', 'The shop''s orders.',
   '[{"column": "htmlLink", "type": "text", "required": false, "meaning": "A link."}, {"column": "html_link", "type": "text", "required": false, "meaning": "A link."}]', 'Check')$q$);
 exception when invalid_parameter_value then msg:=sqlerrm; end;
 if msg is distinct from 'The fields "htmlLink" and "html_link" are both html_link in the dictionary: give one of them another name' then
  perform pg_temp.fail('two names that become one were not refused naming both', coalesce(msg, 'no refusal')); end if;
 raise notice 'ok - a camel-case field is kept in snake case, and a clash is refused: %', msg;

 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('payroll', 'propose_terms', '{}')$q$);
 job:=(got->>'job_id')::uuid;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('session', array['propose_terms'])$q$);
 if got->'job'->>'job_id' is distinct from job::text then perform pg_temp.fail('Pat did not claim the second payroll propose_terms job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_dictionary(%L, 'payroll_employees', 'Staff member', 'Payroll''s staff.',
  '[{"column": "workEmail", "type": "text", "required": false, "meaning": "Where the staff member gets mail at work."},
    {"column": "payBand", "type": "text", "required": false, "term": "Pay band", "meaning": "The staff member''s pay band."}]', 'From payroll''s employees')$q$, job));
 if got->>'record_id' is null then perform pg_temp.fail('Data mapper did not save payroll_employees', got); end if;
 select record_id into rid from fabrik_private.ringfenced_entries() where title='Glossary: Pay band';
 select v.payload into pl from fabrik.record_version v where v.record_id=rid order by v.change_no desc limit 1;
 pl:=jsonb_set(pl, '{graph,nodes,0,label}', '"Pay level"');
 pl:=jsonb_set(pl, '{graph,nodes,0,attributes,term}', '"Pay level"');
 pl:=jsonb_set(pl, '{graph,nodes,0,attributes,other_names}', '["band_code"]');
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_change_record(%L, 'Pay level is the name payroll uses', %L::jsonb, 'Glossary: Pay level')$q$,
  rid, jsonb_build_object('graph', pl->'graph')));
 if got ? 'refused' then perform pg_temp.fail('Pat could not rename the term', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_get_reference('dictionary')$q$);
 if (select array_agg(coalesce(c->>'term', '-') order by c->>'column') from jsonb_array_elements(got->'columns') c where c->>'table'='payroll_employees')
    is distinct from array['Pay level', '-'] then
  perform pg_temp.fail('the dictionary still names the term by its old name', got->'columns'); end if;
 if fabrik_private.known_term((select scope_id from fabrik.scope where code='systems_payroll'), 'pay band')->>'term' is distinct from 'Pay level' then
  perform pg_temp.fail('the old name does not find the renamed term', 'Pay band'::text); end if;
 if (select v.payload->'graph'->'nodes'->0->'attributes'->'other_names' from fabrik.record_version v where v.record_id=rid order by v.change_no desc limit 1)
    is distinct from '["band_code", "Pay band"]'::jsonb then
  perform pg_temp.fail('the renamed term did not keep its old name among its other names',
   (select v.payload->'graph'->'nodes'->0->'attributes' from fabrik.record_version v where v.record_id=rid order by v.change_no desc limit 1)); end if;
 raise notice 'ok - a renamed term keeps its old name by itself, and the dictionary names it by its new one';
 select v.payload into pl from fabrik.record_version v where v.record_id=rid order by v.change_no desc limit 1;
 pl:=jsonb_set(pl, '{graph,nodes,0,label}', '"Pay grade"');
 pl:=jsonb_set(pl, '{graph,nodes,0,attributes,term}', '"Pay grade"');
 pl:=jsonb_set(pl, '{graph,nodes,0,attributes,other_names}', (select jsonb_agg('band '||n) from generate_series(1, 20) n));
 msg:=null;
 begin
  got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_change_record(%L, 'Pay grade is newer', %L::jsonb, 'Glossary: Pay grade')$q$,
   rid, jsonb_build_object('graph', pl->'graph')));
  msg:=coalesce(got->>'refused', got->>'error', got::text);
 exception when others then msg:=sqlerrm; end;
 if msg is null or msg not like '%"Pay grade" keeps its old name "Pay level" among its other names, and a term has at most 20. Take one out first%' then
  perform pg_temp.fail('a rename past 20 other names was not refused in plain words', coalesce(msg, 'no refusal')); end if;
 if (select v.payload->'graph'->'nodes'->0->'attributes'->>'term' from fabrik.record_version v where v.record_id=rid order by v.change_no desc limit 1)
    is distinct from 'Pay level' then
  perform pg_temp.fail('a refused rename changed the term', 'Pay grade'::text); end if;
 raise notice 'ok - a rename past 20 other names is refused: %', msg;

 delete from fabrik_private.job where kind='match' and state in ('waiting','claimed');
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_finish_job(%L, '{"report": {"terms": 0}}')$q$, job));
 if exists (select 1 from fabrik_private.job where kind='match' and state='waiting') then
  perform pg_temp.fail('payroll''s terms queued a match job naming another scope''s objects',
   (select jsonb_agg(payload) from fabrik_private.job where kind='match' and state='waiting')); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_record('systems', 'model', 'Source: ledger', 'Sources check', '{"model_kind": "observed_current",
  "source_version": "sources", "source_status": "discovered", "description": "The ledger system.", "graph": {"format_version": 1, "nodes": [{"id": "source",
  "type": "source", "label": "ledger", "attributes": {"name": "ledger"}}], "edges": []}, "properties": {"name": "ledger", "system": "Ledger",
  "via": "connector", "ringfenced": false, "objects": [{"name": "customers", "key": "ref"}]}}'::jsonb)$q$);
 if got->>'record_id' is null then perform pg_temp.fail('the ledger source was not saved', got); end if;
 got:=pg_temp.as_person('admin', $q$select fabrik.fabrik_save_dictionary('ledger_customers', 'Customer', 'The ledger''s customers.',
  '[{"column": "customerName", "type": "text", "required": true, "meaning": "The customer''s name."}]', 'From the ledger''s customers')$q$);
 if got->>'record_id' is null then perform pg_temp.fail('the ledger''s dictionary was not saved', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('accounts', 'propose_terms', '{}', 'contacts')$q$);
 job:=(got->>'job_id')::uuid;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('session', array['propose_terms'])$q$);
 if got->'job'->>'job_id' is distinct from job::text then perform pg_temp.fail('Pat did not claim the accounts propose_terms job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_finish_job(%L, '{"report": {"terms": 0}}')$q$, job));
 select j.payload into pl from fabrik_private.job j join fabrik.scope sc on sc.scope_id=j.scope_id where j.kind='match' and j.state='waiting' and sc.code='systems';
 if pl is null or (select array_agg((o->>'source')||'/'||(o->>'object')||':'||coalesce(o->'fields'->>'email', o->'fields'->>'name') order by o->>'source') from jsonb_array_elements(pl->'objects') o)
    is distinct from array['accounts/contacts:emailAddress', 'ledger/customers:customerName'] then
  perform pg_temp.fail('finishing the accounts'' terms did not queue a match job comparing both systems objects', coalesce(pl, '{}'::jsonb)); end if;
 got:=pg_temp.as_person('rory', $q$select fabrik.fabrik_source_report()$q$);
 if got->>'match_waiting' is distinct from 'true' then perform pg_temp.fail('fabrik_source_report does not tell Rory a match job waits in systems', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('device', array['match'])$q$);
 rid:=(got->'job'->>'job_id')::uuid;
 if rid is null or got->'job'->>'kind' is distinct from 'match' then perform pg_temp.fail('Pat did not claim the match job', got); end if;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('ledger', 'propose_terms', '{}', 'customers')$q$);
 job:=(got->>'job_id')::uuid;
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_claim_job('session', array['propose_terms'])$q$);
 if got->'job'->>'job_id' is distinct from job::text then perform pg_temp.fail('Pat did not claim the ledger propose_terms job', got); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_finish_job(%L, '{"report": {"terms": 0}}')$q$, job));
 if not exists (select 1 from fabrik_private.job j join fabrik.scope sc on sc.scope_id=j.scope_id
   where j.kind='match' and j.state='waiting' and sc.code='systems' and j.job_id<>rid and j.payload->>'after'=job::text) then
  perform pg_temp.fail('the ledger''s terms, finished while a match job ran, queued no match job after it',
   (select jsonb_agg(jsonb_build_object('state', state, 'payload', payload)) from fabrik_private.job where kind='match')); end if;
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_finish_job(%L, '{"saved": 0}')$q$, rid));
 raise notice 'ok - finishing an object''s terms queues a match job by itself, and another after one that runs: %', pl->'objects';
 got:=pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('ledger', 'match')$q$);
 if (select array_agg((o->>'source')||'/'||(o->>'object') order by o->>'source') from jsonb_array_elements((select payload->'objects' from fabrik_private.job where job_id=(got->>'job_id')::uuid)) o)
    is distinct from array['accounts/contacts', 'ledger/customers'] then
  perform pg_temp.fail('a match job queued with no objects does not compare the scope''s objects', got); end if;
 msg:=null;
 begin perform pg_temp.as_person('pat', $q$select fabrik.fabrik_add_source_job('payroll', 'match')$q$);
 exception when invalid_parameter_value then msg:=sqlerrm; end;
 if msg is distinct from 'Nothing in systems_payroll to match yet. A match needs two objects with a field for a name, an email address or a phone number' then
  perform pg_temp.fail('a match job with nothing to compare was not refused in plain words', coalesce(msg, 'no refusal')); end if;
 raise notice 'ok - a match job queued by hand with no objects takes them from its scope, or is refused: %', msg;
end $t$;

do $t$
declare got jsonb; pjob uuid;
begin
 select j.job_id into pjob from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id
  where s.code='systems_payroll' and j.kind='propose_terms' and j.state='claimed'
   and j.claimed_by=(select actor from sources_check.who where k='pat');
 if pjob is null then perform pg_temp.fail('Pat holds no claim on a payroll propose_terms job', 'none'::text); end if;
 perform pg_temp.as_person('admin', format($q$select fabrik.fabrik_revoke_authorisation(%L, 'Pat leaves payroll')$q$, z.authorisation_id))
  from fabrik.authorisation z where z.executor_actor_id=(select actor from sources_check.who where k='pat') and z.revoked_at is null
   and z.scope_id=(select scope_id from fabrik.scope where code='systems_payroll');
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_map_term(%L, 'Pay grade', 'term', 'A grade of pay.', 'From payroll''s employees')$q$, pjob));
 if got->>'problem' is distinct from 'Data mapper saves only for a person who may still read, add and change files in the job''s scope' then
  perform pg_temp.fail('Data mapper saved for Pat after Pat''s payroll grant was taken away', got); end if;
 raise notice 'ok - Data mapper saves nothing for Pat once Pat''s payroll grant is taken away mid-claim';
end $t$;

do $$ begin raise notice 'PASS: sources'; end $$;
