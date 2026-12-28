\set ON_ERROR_STOP on
create schema constitution_check authorization postgres;
set role postgres;
create table constitution_check.who (k text primary key, auth uuid, actor uuid);
create table constitution_check.kept (k text primary key, v jsonb);

do $f$
declare a uuid:=gen_random_uuid(); adm uuid;
begin
 insert into auth.users(id) values (a);
 adm:=fabrik_private.provision_first_administrator(a, 'Ada Owner');
 insert into constitution_check.who values ('ada', a, adm);
 if fabrik_private.current_owner() is distinct from adm then raise exception 'FAIL: setup did not name the first administrator as owner'; end if;
 raise notice 'ok - setup names the first administrator as owner';
end $f$;

reset role;
delete from fabrik_private.owner;
\i :upgrade
\i :register
set role postgres;

do $f$
declare b uuid:=gen_random_uuid(); c uuid:=gen_random_uuid(); d uuid:=gen_random_uuid(); adm uuid; g uuid;
begin
 select actor into adm from constitution_check.who where k='ada';
 if fabrik_private.current_owner() is distinct from adm
  or (select how from fabrik_private.owner_change order by change_id desc limit 1) is distinct from 'upgrade' then
  raise exception 'FAIL: the upgrade did not name the only administrator as owner';
 end if;
 raise notice 'ok - the upgrade names an install''s only administrator as owner';
 insert into auth.users(id) values (b), (c), (d);
 insert into fabrik.scope(code, display_name, description, created_by) values ('general', 'General', 'Constitution check', adm) returning scope_id into g;
 insert into fabrik.scope(code, display_name, description, created_by) values ('con_other', 'Other', 'Constitution check', adm);
 insert into constitution_check.who values
  ('ben', b, fabrik_private.provision_actor(adm, b, 'Ben Admin', 'human', null, 'administrator', false)),
  ('cat', c, fabrik_private.provision_actor(adm, c, 'Cat Staff', 'human', null, 'restricted', false)),
  ('dee', d, fabrik_private.provision_actor(adm, d, 'Dee New', 'human', null, 'restricted', false));
 perform fabrik_private.provision_grant(adm, gen_random_uuid(), (select actor from constitution_check.who where k='cat'), g,
  array['activity','decision','model','evidence'], null::uuid, array['read','create','edit','decide'], null::timestamptz, 'Constitution check', false);
end $f$;

reset role;
delete from fabrik_private.owner;
\i :upgrade
\i :register
set role postgres;

create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from constitution_check.who where k=p_who), 'role', 'authenticated')::text, true);
 execute 'set local role authenticated';
 begin
  execute p_sql into got;
 exception when others then
  got:=jsonb_build_object('raised', sqlerrm, 'code', sqlstate);
 end;
 execute 'reset role';
 perform set_config('request.jwt.claims', '', true);
 return got;
end $$;
create function pg_temp.who(p_who text) returns uuid language sql as $$ select actor from constitution_check.who where k=p_who $$;
create function pg_temp.want(p_what text, p_ok boolean, p_got jsonb) returns void language plpgsql as $$
begin
 if p_ok is not true then raise exception 'FAIL: %: %', p_what, p_got; end if;
 raise notice 'ok - %', p_what;
end $$;
create function pg_temp.fields(p_constitution jsonb default '{}', p_autonomy jsonb default '{}') returns jsonb language sql as $$
 select jsonb_build_object('question', 'What is this business for, and within what limits?', 'alternatives', '[]'::jsonb,
  'decision', 'Sell garden tools to people who grow their own food.', 'rationale', '', 'decided_on', '2026-01-05', 'type', 'constitution',
  'properties', jsonb_build_object('constitution', jsonb_build_object('version', 1,
   'boundaries', jsonb_build_array(jsonb_build_object('id', 'no-credit', 'text', 'Never sell on credit.')),
   'risk', 'Lose no more than one month of sales on any one bet.', 'capital', jsonb_build_object('amount', 5000, 'currency', 'GBP', 'period', 'quarter'),
   'autonomy', '{"create_task":"ask","send":"ask","pay":"ask","book":"ask","buy":"ask","accept_terms":"ask","delete":"ask"}'::jsonb||p_autonomy,
   'review', '{"proposals_per_objective":2,"open_proposals":10}'::jsonb)||p_constitution)) $$;
create function pg_temp.add(p_who text, p_fields jsonb, p_title text default 'Constitution: Green Fork') returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb)', 'General', 'decision', p_title, 'Constitution check', p_fields)) $$;
create function pg_temp.change(p_who text, p_record text, p_fields jsonb) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_change_record(%L, %L, %L::jsonb)', p_record, 'Constitution check', p_fields)) $$;
create function pg_temp.properties(p_who text, p_record text, p_properties jsonb) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_change_properties(%L, %L, %L::jsonb)', p_record, 'Constitution check', p_properties)) $$;
create function pg_temp.constitution(p_who text) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, 'select to_jsonb(fabrik.fabrik_constitution())') $$;
create function pg_temp.approve_deletion(p_who text, p_for text, p_record text) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_approve_change(gen_random_uuid(), %L, %L::jsonb, clock_timestamp()+interval %L, %L)', pg_temp.who(p_for),
  jsonb_build_object('operation', 'delete', 'request_id', gen_random_uuid(), 'record_id', p_record, 'scope_id', (select scope_id from fabrik.scope where code='general'),
   'kind', 'decision', 'reason', 'Constitution check', 'dependents', '[]'::jsonb), '5 minutes', 'Constitution check')) $$;
create function pg_temp.delete(p_who text, p_approval jsonb) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_delete_record(%L::jsonb, %L)', p_approval->'request_payload', p_approval->>'authorisation_id')) $$;

do $f$
declare got jsonb; rid text; second text; moved jsonb; approval jsonb; seen text;
begin
 perform pg_temp.want('with several administrators the upgrade leaves the owner unset', fabrik_private.current_owner() is null, to_jsonb(fabrik_private.current_owner()));
 got:=pg_temp.add('ada', pg_temp.fields());
 perform pg_temp.want('with no owner, nobody saves a constitution', got->>'problem' like 'fabrik has no owner here yet%', got);
 got:=pg_temp.as_person('cat', format('select fabrik.fabrik_name_owner(%L)', pg_temp.who('cat')));
 perform pg_temp.want('a person who is no administrator names no owner', got->>'raised'='Only an administrator names the owner', got);
 got:=pg_temp.as_person('ben', format('select fabrik.fabrik_name_owner(%L)', pg_temp.who('cat')));
 perform pg_temp.want('the owner named is an administrator', got->>'raised'='The owner is an enabled person who is an administrator', got);
 got:=pg_temp.as_person('ben', format('select fabrik.fabrik_name_owner(%L)', pg_temp.who('ada')));
 perform pg_temp.want('an administrator names the owner', got->>'name'='Ada Owner' and fabrik_private.current_owner()=pg_temp.who('ada'), got);
 got:=pg_temp.as_person('ben', format('select fabrik.fabrik_name_owner(%L)', pg_temp.who('ben')));
 perform pg_temp.want('a named owner is not named again', got->>'raised' like 'fabrik already has an owner here, Ada Owner.%', got);
 got:=pg_temp.as_person('cat', 'select fabrik.fabrik_get_owner()');
 perform pg_temp.want('anyone reads who the owner is', got->>'name'='Ada Owner' and got->'you'='false'::jsonb, got);
 got:=pg_temp.as_person('ada', 'select fabrik.fabrik_get_owner()');
 perform pg_temp.want('the owner is told it is them', got->'you'='true'::jsonb, got);

 perform pg_temp.want('no constitution reads as none', pg_temp.constitution('cat') is null, pg_temp.constitution('cat'));
 got:=pg_temp.add('ben', pg_temp.fields());
 perform pg_temp.want('another administrator saves no constitution', got->'refused'='true'::jsonb
  and got->>'problem'='Only the owner, Ada Owner, changes the constitution', got);
 got:=pg_temp.add('cat', pg_temp.fields());
 perform pg_temp.want('a person with every grant in General saves no constitution', got->'refused'='true'::jsonb, got);
 got:=pg_temp.add('ada', pg_temp.fields('{}', '{"send":"allowed"}'));
 perform pg_temp.want('send is never allowed without asking', got->>'raised'='fabrik always asks before this action: send', got);
 foreach seen in array array['pay','book','buy','accept_terms','delete'] loop
  got:=pg_temp.add('ada', pg_temp.fields('{}', jsonb_build_object(seen, 'allowed')));
  perform pg_temp.want(seen||' is never allowed without asking', got->>'raised'='fabrik always asks before this action: '||seen, got);
 end loop;
 got:=pg_temp.add('ada', pg_temp.fields(), 'Our rules');
 perform pg_temp.want('a constitution''s title says so', got->>'raised' like 'A constitution''s title starts%', got);
 got:=pg_temp.add('ada', pg_temp.fields(jsonb_build_object('boundaries',
  (select jsonb_agg(jsonb_build_object('id', 'b'||n, 'text', 'A limit')) from generate_series(1, 21) n))));
 perform pg_temp.want('21 boundaries are refused', got ? 'raised', got);
 got:=pg_temp.add('ada', pg_temp.fields('{"boundaries":[{"id":"a","text":"One"},{"id":"a","text":"Two"}]}'));
 perform pg_temp.want('two boundaries with one id are refused', got->>'raised'='Each boundary has its own id', got);
 got:=pg_temp.add('ada', pg_temp.fields('{"capital":{"amount":5000,"currency":"pounds","period":"quarter"}}'));
 perform pg_temp.want('a currency is three capital letters', got->>'raised'='Capital has a currency of three capital letters', got);
 got:=pg_temp.add('ada', pg_temp.fields('{"review":{"proposals_per_objective":4,"open_proposals":10}}'));
 perform pg_temp.want('four proposals for an objective are refused', got->>'raised'='Proposals for each objective are 1 to 3', got);
 got:=pg_temp.add('ada', pg_temp.fields('{"budget":1}'));
 perform pg_temp.want('an unknown part is refused', got ? 'raised', got);

 got:=pg_temp.as_person('ada', format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb, null, true)', 'General', 'decision', 'Constitution: Approved alone', 'Constitution check', pg_temp.fields()));
 approval:=pg_temp.as_person('ada', format('select fabrik.fabrik_approve_change(gen_random_uuid(), %L, %L::jsonb, clock_timestamp()+interval %L, %L)',
  pg_temp.who('ada'), got->'request', '5 minutes', 'Constitution check'));
 insert into constitution_check.kept values ('approval', approval);
 got:=pg_temp.as_person('ada', format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb, null, true)', 'General', 'decision', 'Constitution: Approved and taken', 'Constitution check', pg_temp.fields()));
 insert into constitution_check.kept values ('taken', pg_temp.as_person('ada', format('select fabrik.fabrik_approve_change(gen_random_uuid(), %L, %L::jsonb, clock_timestamp()+interval %L, %L)',
  pg_temp.who('ada'), got->'request', '5 minutes', 'Constitution check')));
end $f$;

do $f$
declare got jsonb; rid text; second text; moved jsonb; approval jsonb; taken jsonb; seen text;
begin
 select v into approval from constitution_check.kept where k='approval';
 select v into taken from constitution_check.kept where k='taken';
 perform pg_temp.want('the owner approves a first constitution without saving it', approval->>'authorisation_id' is not null and pg_temp.constitution('cat') is null, approval);
 got:=pg_temp.as_person('ben', format('select fabrik.fabrik_save_version(%L::jsonb)', jsonb_build_object('request_id', gen_random_uuid(),
  'record_id', taken->'request_payload'->'record_id', 'scope_id', taken->'request_payload'->'scope_id', 'kind', 'activity', 'expected_previous_version_id', null,
  'title', 'A task under the approved id', 'links', '[]'::jsonb, 'reason', 'Constitution check', 'payload', jsonb_build_object('activity_kind', 'task', 'description', '',
   'completion_requirements', '', 'state', 'pending', 'baseline_start_at', null, 'baseline_finish_at', null, 'forecast_start_at', null, 'forecast_finish_at', null,
   'blockers', '[]'::jsonb, 'external_references', '[]'::jsonb, 'completion_note', '', 'owner_actor_id', pg_temp.who('ben')))));
 perform pg_temp.want('a task saved under the id of a constitution approved alone is no constitution', got->>'version_id' is not null
  and fabrik_private.constitution_record() is null and not fabrik_private.is_constitution((got->>'record_id')::uuid) and pg_temp.constitution('cat') is null,
  jsonb_build_object('saved', got, 'constitution', fabrik_private.constitution_record()));

 got:=pg_temp.add('ada', pg_temp.fields('{"capital":null}', '{"create_task":"allowed"}'));
 rid:=got->>'record_id';
 perform pg_temp.want('the owner saves the constitution', rid is not null and got->>'title'='Constitution: Green Fork', got);
 got:=pg_temp.add('ada', pg_temp.fields(), 'Constitution: Second');
 perform pg_temp.want('a second constitution is refused', got->>'raised' like 'This project already has a constitution.%', got);
 got:=pg_temp.as_person('ada', format('select fabrik.fabrik_save_version(%L::jsonb, %L)', approval->'request_payload', approval->>'authorisation_id'));
 perform pg_temp.want('the constitution approved earlier is refused as a second', coalesce(got->>'raised', got->>'problem') like 'This project already has a constitution.%', got);
 got:=pg_temp.as_person('dee', format('select fabrik.fabrik_get_record(%L)', rid));
 perform pg_temp.want('a person with no grant reads no record of General', got is null or got ? 'raised', got);
 got:=pg_temp.constitution('dee');
 perform pg_temp.want('a person with no grant reads the purpose, the boundaries and what fabrik may do',
  got->>'purpose'='Sell garden tools to people who grow their own food.' and got->'boundaries'->0->>'id'='no-credit'
  and got->'autonomy'->>'create_task'='allowed' and got->'autonomy'->>'send'='ask' and got->>'record_id'=rid
  and got->'version_number'='1'::jsonb and got->>'owner_name'='Ada Owner' and not got ?| array['risk','capital','review'], got);

 got:=pg_temp.change('ben', rid, '{"decision":"Sell anything."}');
 perform pg_temp.want('another administrator changes no constitution', got->>'problem'='Only the owner, Ada Owner, changes the constitution', got);
 got:=pg_temp.change('ben', rid, '{"type":"note"}');
 perform pg_temp.want('another administrator makes it no other kind of record', got ? 'raised' or got->'refused'='true'::jsonb, got);
 got:=pg_temp.change('ada', rid, '{"type":"note"}');
 perform pg_temp.want('the owner makes it no other kind of record either', got->>'raised' like 'A constitution stays a constitution%', got);
 got:=pg_temp.add('ada', '{"question":"Which supplier?","alternatives":[],"decision":"","rationale":"","decided_on":null}', 'Supplier choice');
 second:=got->>'record_id';
 got:=pg_temp.change('ada', second, '{"type":"constitution"}');
 perform pg_temp.want('no other record becomes the constitution', got ? 'raised', got);
 got:=pg_temp.properties('ben', rid, '{"trashed_at":"2026-01-06T00:00:00Z"}');
 perform pg_temp.want('another administrator trashes no constitution', got->'refused'='true'::jsonb, got);
 moved:=pg_temp.as_person('ben', format('select fabrik.fabrik_preview_move(array[%L], %L, %L)', rid, 'Other', 'Constitution check'));
 perform pg_temp.want('a move''s preview refuses the constitution', moved->'refused'->0->>'reason'='The record is the constitution, which stays in General', moved);
 foreach seen in array array['ben','ada'] loop
  got:=pg_temp.as_person(seen, format('select fabrik.fabrik_move_records(%L::jsonb)', moved));
  perform pg_temp.want(seen||' moves no constitution', got ? 'raised' and (select s.code from fabrik.record r join fabrik.scope s using (scope_id) where r.record_id=rid::uuid)='general', got);
 end loop;

 got:=pg_temp.properties('ada', rid, '{"trashed_at":"2026-01-06T00:00:00Z"}');
 perform pg_temp.want('the owner trashes the constitution', got->>'record_id'=rid, got);
 perform pg_temp.want('a trashed constitution is not in force', pg_temp.constitution('cat') is null, pg_temp.constitution('cat'));
 got:=pg_temp.add('ada', pg_temp.fields(), 'Constitution: Second');
 perform pg_temp.want('a trashed constitution is still the one', got->>'raised' like 'This project already has a constitution.%', got);
 got:=pg_temp.properties('ben', rid, '{"trashed_at":null}');
 perform pg_temp.want('another administrator restores no constitution', got->'refused'='true'::jsonb, got);
 got:=pg_temp.properties('ada', rid, '{"trashed_at":null}');
 perform pg_temp.want('the owner restores it', (pg_temp.constitution('cat'))->'version_number'='3'::jsonb, pg_temp.constitution('cat'));

 got:=pg_temp.as_person('ben', format('select fabrik.fabrik_transfer_ownership(%L)', pg_temp.who('ben')));
 perform pg_temp.want('only the owner passes ownership on', got->>'raised'='Only the owner passes ownership on', got);
 got:=pg_temp.as_person('ada', format('select fabrik.fabrik_transfer_ownership(%L)', pg_temp.who('cat')));
 perform pg_temp.want('ownership passes to an administrator alone', got->>'raised'='The owner is an enabled person who is an administrator', got);
 seen:=null;
 begin perform fabrik_private.provision_actor_enabled(pg_temp.who('ben'), pg_temp.who('ada'), false); exception when others then seen:=sqlerrm; end;
 perform pg_temp.want('the owner is not disabled', seen like 'This person owns fabrik here.%', to_jsonb(seen));
 seen:=null;
 begin
  perform set_config('fabrik.provisioning_actor', pg_temp.who('ben')::text, true);
  execute 'reset role';
  update fabrik.actor set authority_class='restricted' where actor_id=pg_temp.who('ada');
 exception when others then seen:=sqlerrm; end;
 perform set_config('fabrik.provisioning_actor', '', true);
 execute 'set role postgres';
 perform pg_temp.want('the owner''s authority is not lowered', seen like 'This person owns fabrik here.%', to_jsonb(seen));

 approval:=pg_temp.approve_deletion('ben', 'ada', rid);
 got:=pg_temp.delete('ada', approval);
 perform pg_temp.want('a deletion another administrator approved is refused', coalesce(got->>'raised', got->>'problem')='Deleting the constitution needs the owner''s approval'
  and (select deleted_at is null from fabrik.record where record_id=rid::uuid), jsonb_build_object('approval', approval, 'deletion', got));

 got:=pg_temp.as_person('ada', format('select fabrik.fabrik_transfer_ownership(%L)', pg_temp.who('ben')));
 perform pg_temp.want('the owner passes ownership on', got->>'name'='Ben Admin' and fabrik_private.current_owner()=pg_temp.who('ben'), got);
 got:=pg_temp.change('ada', rid, '{"decision":"Sell anything."}');
 perform pg_temp.want('the earlier owner changes no constitution', got->>'problem'='Only the owner, Ben Admin, changes the constitution', got);
 got:=pg_temp.change('ben', rid, '{"decision":"Sell garden tools and seeds."}');
 perform pg_temp.want('the new owner changes it', (pg_temp.constitution('cat'))->>'purpose'='Sell garden tools and seeds.', got);
 seen:=null;
 begin execute 'reset role'; update fabrik_private.owner_change set how='named'; exception when others then seen:=sqlerrm; end;
 execute 'set role postgres';
 perform pg_temp.want('the record of owners is not rewritten', seen='The record of who owned fabrik is kept as it was written', to_jsonb(seen));
 got:=pg_temp.as_person('cat', 'select fabrik.fabrik_get_audit(clock_timestamp()-interval ''1 hour'', clock_timestamp()+interval ''1 minute'')');
 perform pg_temp.want('the audit log shows each naming and transfer',
  jsonb_path_query_array(got, '$.items[*] ? (@.event == "owner_named" || @.event == "ownership_transferred").how')
   ='["transferred","named","upgrade","setup"]'::jsonb
  and jsonb_path_query_first(got, '$.items[*] ? (@.event == "ownership_transferred")')->>'actor_name'='Ada Owner'
  and jsonb_path_query_first(got, '$.items[*] ? (@.event == "ownership_transferred")')->>'owner_name'='Ben Admin',
  jsonb_path_query_array(got, '$.items[*] ? (@.event like_regex "owner")'));

 approval:=pg_temp.approve_deletion('ben', 'ada', rid);
 got:=pg_temp.delete('ada', approval);
 perform pg_temp.want('a deletion the owner approved goes through', (select deleted_at is not null from fabrik.record where record_id=rid::uuid)
  and pg_temp.constitution('cat') is null, jsonb_build_object('approval', approval, 'deletion', got));
 got:=pg_temp.add('ben', pg_temp.fields(), 'Constitution: Green Fork again');
 perform pg_temp.want('once it is deleted for good, the owner saves a new one', (pg_temp.constitution('cat'))->>'title'='Constitution: Green Fork again', got);
 rid:=got->>'record_id';
 execute 'reset role'; delete from fabrik_private.constitution; execute 'set role postgres';
 perform pg_temp.want('a decision of the type that the owner''s save did not make is not the constitution',
  pg_temp.constitution('cat') is null and not fabrik_private.is_constitution(rid::uuid), pg_temp.constitution('cat'));
 got:=pg_temp.change('ben', rid, '{"decision":"Sell anything."}');
 perform pg_temp.want('nobody saves such a decision as a constitution again',
  coalesce(got->>'raised', got->>'problem')='A constitution stays a constitution, and no other record becomes one', got);
 got:=pg_temp.add('ben', pg_temp.fields(), 'Constitution: Green Fork kept');
 perform pg_temp.want('the owner saves the constitution beside it', (pg_temp.constitution('cat'))->>'title'='Constitution: Green Fork kept'
  and (pg_temp.constitution('cat'))->>'record_id'<>rid, got);
 insert into constitution_check.kept values ('plain', to_jsonb(second));
end $f$;

do $f$
declare got jsonb;
begin
 got:=pg_temp.properties('ben', (pg_temp.constitution('cat'))->>'record_id', jsonb_build_object('constitution',
  pg_temp.fields('{"principles":[{"id":"use-it","title":"I use what I sell","text":"I only sell what I use myself."}]}')->'properties'->'constitution'));
 perform pg_temp.want('before the upgrade, a constitution with principles is refused', got->>'raised'='Missing or unknown JSON fields', got);
end $f$;

reset role;
\i :principles
set role postgres;

create function pg_temp.with_principles(p_who text, p_principles jsonb) returns jsonb language sql as $$
 select pg_temp.properties(p_who, (pg_temp.constitution('cat'))->>'record_id', jsonb_build_object('constitution',
  pg_temp.fields(jsonb_build_object('principles', p_principles))->'properties'->'constitution')) $$;
create function pg_temp.principles(p_count integer) returns jsonb language sql as $$
 select jsonb_agg(jsonb_build_object('id', 'p'||n, 'title', 'Principle '||n, 'text', 'How the business behaves, '||n||'.') order by n) from generate_series(1, p_count) n $$;

do $f$
declare got jsonb; seen jsonb;
begin
 seen:=pg_temp.constitution('dee');
 perform pg_temp.want('a constitution saved before the upgrade reads as having no principles',
  seen->'principles'='[]'::jsonb and seen->>'title'='Constitution: Green Fork kept' and seen->'boundaries'->0->>'id'='no-credit', seen);
 got:=pg_temp.change('ben', seen->>'record_id', '{"decision":"Sell garden tools, seeds and gloves."}');
 seen:=pg_temp.constitution('dee');
 perform pg_temp.want('a constitution saved before the upgrade saves again with no principles',
  got ? 'record_id' and seen->>'purpose'='Sell garden tools, seeds and gloves.' and seen->'principles'='[]'::jsonb
  and not (select v.payload->'properties'->'constitution' ? 'principles' from fabrik.record_version v where v.version_id=(seen->>'version_id')::uuid),
  jsonb_build_object('saved', got, 'read', seen));
 got:=pg_temp.with_principles('ada', pg_temp.principles(1));
 perform pg_temp.want('a person who is not the owner saves no principles', got->>'problem'='Only the owner, Ben Admin, changes the constitution', got);
 got:=pg_temp.with_principles('ben', pg_temp.principles(8));
 perform pg_temp.want('8 principles are refused', got->>'raised'='Too many items: principles', got);
 got:=pg_temp.with_principles('ben', '[{"id":"a","title":"One","text":"One."},{"id":"a","title":"Two","text":"Two."}]');
 perform pg_temp.want('two principles with one id are refused', got->>'raised'='Each principle has its own id', got);
 got:=pg_temp.with_principles('ben', '[{"id":"Use It","title":"One","text":"One."}]');
 perform pg_temp.want('a principle''s id holds no capital or space', got->>'raised'='A principle''s id holds lower-case letters, digits, - and _', got);
 got:=pg_temp.with_principles('ben', jsonb_build_array(jsonb_build_object('id', 'a', 'title', repeat('t', 61), 'text', 'One.')));
 perform pg_temp.want('a principle''s title of 61 characters is refused', got->>'raised'='Invalid text field: title', got);
 got:=pg_temp.with_principles('ben', jsonb_build_array(jsonb_build_object('id', 'a', 'title', 'One', 'text', repeat('t', 601))));
 perform pg_temp.want('a principle''s text of 601 characters is refused', got->>'raised'='Invalid text field: text', got);
 got:=pg_temp.with_principles('ben', '[{"id":"a","text":"One."}]');
 perform pg_temp.want('a principle with no title is refused', got->>'raised'='Missing or unknown JSON fields', got);
 got:=pg_temp.with_principles('ben', '[{"id":"a","title":"One","text":"One.","weight":2}]');
 perform pg_temp.want('a principle with an unknown part is refused', got->>'raised'='Missing or unknown JSON fields', got);
 got:=pg_temp.with_principles('ben', '{"a":"One"}');
 perform pg_temp.want('principles that are no list are refused', got->>'raised'='Expected array: principles', got);
 seen:=pg_temp.constitution('dee');
 perform pg_temp.want('a refused save leaves the constitution as it was', seen->'principles'='[]'::jsonb, seen);
 got:=pg_temp.with_principles('ben', pg_temp.principles(7));
 seen:=pg_temp.constitution('dee');
 perform pg_temp.want('the owner saves 7 principles, and a person with no grant reads them in order with the boundaries',
  got ? 'record_id' and jsonb_array_length(seen->'principles')=7 and seen->'principles'->0='{"id":"p1","title":"Principle 1","text":"How the business behaves, 1."}'::jsonb
  and seen->'principles'->6->>'id'='p7' and seen->'boundaries'->0->>'id'='no-credit' and not seen ?| array['risk','capital','review'],
  jsonb_build_object('saved', got, 'read', seen));
 got:=pg_temp.with_principles('ben', '[]');
 seen:=pg_temp.constitution('dee');
 perform pg_temp.want('the owner removes every principle', got ? 'record_id' and seen->'principles'='[]'::jsonb, seen);
end $f$;

reset role;
update fabrik_private.constitution set record_id=(select (v#>>'{}')::uuid from constitution_check.kept where k='plain');
\i :register
set role postgres;
do $f$
declare plain uuid:=(select (v#>>'{}')::uuid from constitution_check.kept where k='plain');
begin
 perform pg_temp.want('the upgrade drops a registered record that was never saved as a constitution',
  not fabrik_private.is_constitution(plain) and pg_temp.constitution('cat') is null, pg_temp.constitution('cat'));
 perform pg_temp.want('only the trigger''s function registers a constitution',
  not has_function_privilege('fabrik_identity', 'fabrik_private.keep_constitution(uuid)', 'execute')
  and not has_function_privilege('fabrik_writer', 'fabrik_private.keep_constitution(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'fabrik_private.register_constitution()', 'execute')
  and (select p.prosecdef and p.proowner='fabrik_owner'::regrole and p.proconfig=array['search_path=pg_catalog']
   from pg_proc p where p.oid='fabrik_private.register_constitution()'::regprocedure),
  (select to_jsonb(p.proacl::text) from pg_proc p where p.oid='fabrik_private.keep_constitution(uuid)'::regprocedure));
 insert into constitution_check.kept values ('fields', pg_temp.fields());
end $f$;
do $$ begin raise notice 'PASS: constitution'; end $$;
