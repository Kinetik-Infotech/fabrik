\set ON_ERROR_STOP on
create schema objectives_check authorization postgres;
set role postgres;
create table objectives_check.who (k text primary key, auth uuid, actor uuid);
create table objectives_check.kept (k text primary key, v text);
reset role;
\i :upgrade
\i :upgrade
\i :origin
\i :origin
set role postgres;

do $f$
declare a uuid:=gen_random_uuid(); b uuid:=gen_random_uuid(); c uuid:=gen_random_uuid(); adm uuid; g uuid; o uuid;
begin
 insert into auth.users(id) values (a), (b), (c);
 adm:=fabrik_private.provision_first_administrator(a, 'Ada Owner');
 insert into fabrik.scope(code, display_name, description, created_by) values ('general', 'General', 'Objectives check', adm) returning scope_id into g;
 insert into fabrik.scope(code, display_name, description, created_by) values ('obj_other', 'Other', 'Objectives check', adm) returning scope_id into o;
 insert into objectives_check.who values ('ada', a, adm),
  ('ben', b, fabrik_private.provision_actor(adm, b, 'Ben Admin', 'human', null, 'administrator', false)),
  ('cat', c, fabrik_private.provision_actor(adm, c, 'Cat Staff', 'human', null, 'restricted', false));
 perform fabrik_private.provision_grant(adm, gen_random_uuid(), (select actor from objectives_check.who where k='cat'), s,
  array['activity','decision','model','evidence'], null::uuid, array['read','create','edit','decide'], null::timestamptz, 'Objectives check', false)
  from unnest(array[g,o]) s;
end $f$;

create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from objectives_check.who where k=p_who), 'role', 'authenticated')::text, true);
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
create function pg_temp.want(p_what text, p_ok boolean, p_got jsonb) returns void language plpgsql as $$
begin
 if p_ok is not true then raise exception 'FAIL: %: %', p_what, p_got; end if;
 raise notice 'ok - %', p_what;
end $$;
create function pg_temp.said(p jsonb) returns text language sql as $$ select coalesce(p->>'raised', p->>'problem') $$;
create function pg_temp.parts(p jsonb default '{}') returns jsonb language sql as $$
 select '{"version":1,"achieved_when":"","by":null,"parent":null,"project":null,"state":"working","look_again":null,"understanding":"","approaches":[],
  "progress":[],"needs_you":[],"outcome":"","reported":false}'::jsonb||p $$;
create function pg_temp.add(p_who text, p_parts jsonb default '{}', p_title text default 'Objective: Reduce our debtor days', p_scope text default 'General') returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb)', p_scope, 'decision', p_title, 'Objectives check',
  jsonb_build_object('question', 'What result does this person want?', 'alternatives', '[]'::jsonb, 'decision', 'Reduce our debtor days.', 'rationale', '',
   'decided_on', '2026-01-05', 'type', 'objective', 'properties', jsonb_build_object('objective', pg_temp.parts(p_parts))))) $$;
create function pg_temp.change(p_who text, p_record text, p_parts jsonb) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_change_properties(%L, %L, %L::jsonb)', p_record, 'Objectives check',
  jsonb_build_object('objective', pg_temp.parts(p_parts)))) $$;
create function pg_temp.approve_deletion(p_who text, p_record text) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_approve_change(gen_random_uuid(), %L, %L::jsonb, clock_timestamp()+interval %L, %L)',
  (select actor from objectives_check.who where k=p_who), jsonb_build_object('operation', 'delete', 'request_id', gen_random_uuid(), 'record_id', p_record, 'scope_id', r.scope_id, 'kind', r.kind,
   'reason', 'Objectives check', 'dependents', '[]'::jsonb), '5 minutes', 'Objectives check')) from fabrik.record r where r.record_id=p_record::uuid $$;
create function pg_temp.erase(p_who text, p_approval jsonb) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_delete_record(%L::jsonb, %L)', p_approval->'request_payload', p_approval->>'authorisation_id')) $$;
create function pg_temp.hold(p_who text, p_record text, p_run text default null, p_take_over boolean default false) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_hold_objective(%L, %L, %L)', p_record, p_run, p_take_over)) $$;
create function pg_temp.move(p_who text, p_record text) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, format('select fabrik.fabrik_move_records(%L::jsonb)', pg_temp.as_person(p_who, format('select fabrik.fabrik_preview_move(array[%L], %L, %L)', p_record, 'Other', 'Objectives check')))) $$;

do $f$
declare got jsonb; bad record; top text; mid text; low text; fake text; project text; task text; run text; other text; low_own text; n integer;
begin
 for bad in select * from (values
  ('an unknown part', '{"target":35}'::jsonb), ('a state nobody named', '{"state":"done"}'), ('a wait with no date', '{"state":"waiting"}'),
  ('a stuck one that asks nothing', '{"state":"stuck"}'), ('an achieved one with nothing to show', '{"state":"achieved","achieved_when":"35 days","outcome":"Done"}'),
  ('an achieved one nobody agreed a finish for', '{"state":"achieved","outcome":"Done","progress":[{"on":"2026-01-05","says":"35 days"}]}'),
  ('a date in words', '{"by":"end of March"}'), ('an approach dropped with no result', '{"approaches":[{"id":"a","what":"x","why":"y","state":"dropped","result":""}]}'),
  ('two approaches with one id', '{"approaches":[{"id":"a","what":"x","why":"y","state":"trying","result":""},{"id":"a","what":"x","why":"y","state":"trying","result":""}]}')) t(what, parts) loop
  got:=pg_temp.add('cat', bad.parts);
  perform pg_temp.want(bad.what||' is refused', got ? 'raised', got);
 end loop;
 got:=pg_temp.add('cat', '{}', 'Reduce our debtor days');
 perform pg_temp.want('an objective''s title says so', pg_temp.said(got) like 'An objective''s title starts%', got);

 got:=pg_temp.add('cat'); top:=got->>'record_id';
 perform pg_temp.want('a person saves an objective with no finish line yet', top is not null, got);
 got:=pg_temp.change('ben', top, '{"outcome":"Not mine"}');
 perform pg_temp.want('another administrator does not change it', pg_temp.said(got)='Only Cat Staff, who set this objective, changes it', got);
 got:=pg_temp.as_person('ben', format('select fabrik.fabrik_change_properties(%L, %L, %L::jsonb)', top, 'Objectives check', '{"trashed_at":"2026-01-06T00:00:00Z"}'));
 perform pg_temp.want('another administrator does not delete it', pg_temp.said(got)='Only Cat Staff, who set this objective, changes it', got);
 got:=pg_temp.as_person('cat', format('select fabrik.fabrik_change_record(%L, %L, %L::jsonb)', top, 'Objectives check', '{"type":"note"}'));
 perform pg_temp.want('it stays an objective', pg_temp.said(got) like 'An objective stays an objective%', got);
 got:=pg_temp.change('ada', top, '{"understanding":"The owner added this."}');
 perform pg_temp.want('fabrik''s owner changes it', got->>'record_id'=top, got);

 got:=pg_temp.add('ben', jsonb_build_object('parent', top));
 perform pg_temp.want('nobody else sets a smaller one under it', pg_temp.said(got) like 'Only Cat Staff, who set the objective above%', got);
 got:=pg_temp.add('cat', jsonb_build_object('parent', top), p_scope=>'Other');
 perform pg_temp.want('a smaller one is in the same scope', pg_temp.said(got) like 'A smaller objective is part of an objective in the same scope%', got);
 mid:=pg_temp.add('cat', jsonb_build_object('parent', top), 'Objective: Invoice sooner')->>'record_id';
 low:=pg_temp.add('cat', jsonb_build_object('parent', mid), 'Objective: Close jobs daily')->>'record_id';
 perform pg_temp.want('two levels go under it', mid is not null and low is not null, to_jsonb(low));
 got:=pg_temp.add('cat', jsonb_build_object('parent', low), 'Objective: Too deep');
 perform pg_temp.want('a fourth level is refused', pg_temp.said(got)='Objectives go three levels deep at most', got);
 got:=pg_temp.change('cat', mid, '{"parent":null}');
 perform pg_temp.want('a smaller one keeps the one above it', pg_temp.said(got)='What an objective is part of is fixed once it is set', got);
 other:=pg_temp.add('cat', '{}', 'Objective: Improve our working capital')->>'record_id';
 got:=pg_temp.change('cat', other, jsonb_build_object('parent', other));
 perform pg_temp.want('one is not part of itself', got ? 'raised', got);
 got:=pg_temp.change('cat', top, jsonb_build_object('parent', other));
 perform pg_temp.want('one with smaller ones under it stays at the top', got ? 'raised', got);

 got:=pg_temp.hold('ben', top);
 perform pg_temp.want('another administrator does not work on it', pg_temp.said(got)='Only Cat Staff, who set this objective, works on it', got);
 got:=pg_temp.hold('cat', top); run:=got->>'run';
 perform pg_temp.want('a conversation takes it for an hour', run is not null and (got->>'held_until')::timestamptz>now()+interval '59 minutes', got);
 got:=pg_temp.hold('cat', top);
 perform pg_temp.want('a second conversation is told who holds it', pg_temp.said(got) like 'Another session, signed in as Cat Staff,%', got);
 update fabrik_private.objective_run set held_until=now()+interval '1 minute' where record_id=top::uuid;
 got:=pg_temp.hold('cat', top, run);
 perform pg_temp.want('saving starts the hour again', (got->>'held_until')::timestamptz>now()+interval '59 minutes', got);
 got:=pg_temp.hold('cat', top, null, true);
 perform pg_temp.want('the person moves it to another conversation', got->>'run'<>run, got);
 perform pg_temp.want('the first one no longer saves', pg_temp.said(pg_temp.hold('cat', top, run)) like 'Another session has taken%', got);
 run:=got->>'run';
 update fabrik_private.objective_run set held_until=now()-interval '1 minute' where record_id=top::uuid;
 got:=pg_temp.hold('cat', top);
 perform pg_temp.want('it is free once the hour ends', got->>'run'<>run, got);
 run:=got->>'run';
 perform pg_temp.want('nobody else lets it go', pg_temp.as_person('ada', format('select to_jsonb(fabrik.fabrik_leave_objective(%L, %L))', top, run))='false'::jsonb, got);
 perform pg_temp.want('the conversation lets it go', pg_temp.as_person('cat', format('select to_jsonb(fabrik.fabrik_leave_objective(%L, %L))', top, run))='true'::jsonb, got);
 got:=pg_temp.as_person('cat', 'select to_jsonb(count(*)) from fabrik_private.objective_run');
 perform pg_temp.want('nobody reads the holds themselves', got->>'code'='42501', got);

 perform pg_temp.change('cat', other, '{"state":"stopped"}');
 got:=pg_temp.hold('cat', other);
 perform pg_temp.want('a stopped one is not worked on', pg_temp.said(got) like 'This objective is stopped.%', got);
 got:=pg_temp.add('cat', jsonb_build_object('parent', other), 'Objective: Under a stopped one');
 perform pg_temp.want('nothing new goes under a stopped one', pg_temp.said(got)='The objective above is no longer being worked on', got);
 got:=pg_temp.as_person('ben', format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb)', 'General', 'activity', 'Objective: Not one', 'Objectives check',
  jsonb_build_object('activity_kind', 'task', 'type', 'objective', 'properties', jsonb_build_object('objective', pg_temp.parts()))));
 fake:=got->>'record_id';
 perform pg_temp.want('a task may call itself an objective', fake is not null, got);
 got:=pg_temp.hold('ben', fake);
 perform pg_temp.want('and nobody works on it as one', pg_temp.said(got)='The record is not an objective in force', got);
 got:=pg_temp.add('ben', jsonb_build_object('parent', fake), 'Objective: Under a task');
 perform pg_temp.want('or sets one under it', pg_temp.said(got) like 'A smaller objective is part of an objective in the same scope%', got);

 project:=pg_temp.as_person('cat', format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb)', 'General', 'activity', 'Work on: Reduce our debtor days', 'Objectives check',
  '{"activity_kind":"plan"}'::jsonb))->>'record_id';
 got:=pg_temp.change('cat', top, jsonb_build_object('project', project));
 for bad in select * from (values ('cat', 'Read the invoices'), ('ben', 'Forgive the late payers')) t(who, title) loop
  task:=pg_temp.as_person(bad.who, format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb)', 'General', 'activity', bad.title, 'Objectives check',
   '{"activity_kind":"task"}'::jsonb))->>'record_id';
  perform pg_temp.as_person(bad.who, format('select fabrik.fabrik_link(%L, %L, %L, %L)', task, project, 'parent', 'Objectives check'));
 end loop;
 fake:=pg_temp.as_person('cat', format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb)', 'General', 'activity', 'Cancel the old supplier', 'Objectives check',
  '{"activity_kind":"task"}'::jsonb))->>'record_id';
 low_own:=pg_temp.as_person('cat', format('select fabrik.fabrik_add_record(%L, %L, %L, %L, %L::jsonb)', 'General', 'activity', 'List the late invoices', 'Objectives check',
  '{"activity_kind":"task"}'::jsonb))->>'record_id';
 perform pg_temp.as_person('cat', format('select fabrik.fabrik_link(%L, %L, %L, %L)', project, low_own, 'has_task', 'Objectives check'));
 perform pg_temp.as_person('ben', format('select fabrik.fabrik_link(%L, %L, %L, %L)', project, fake, 'has_task', 'Objectives check'));
 got:=pg_temp.hold('cat', top);
 perform pg_temp.want('a task of the person''s own that somebody else linked to the project is named apart, and one they linked themselves is not',
  got->'others' ? fake and not got->'others' ? low_own, got);
 perform pg_temp.want('a task somebody else added to its project is named apart', got->'others' ? task and jsonb_array_length(got->'others')=2, got);
 perform pg_temp.as_person('ben', format('select fabrik.fabrik_change_record(%L, %L, %L::jsonb, %L)', project, 'Objectives check', '{}', 'Work on: Our debtor days'));
 perform pg_temp.as_person('ben', format('select fabrik.fabrik_unlink(%L, %L, %L, %L)', project, low_own, 'has_task', 'Objectives check'));
 perform pg_temp.as_person('cat', format('select fabrik.fabrik_link(%L, %L, %L, %L)', project, low_own, 'has_task', 'Objectives check'));
 got:=pg_temp.hold('cat', top, got->>'run');
 perform pg_temp.want('a task the person linked again themselves stays theirs, whoever else renamed the project or took the task out', got ? 'run' and not got->'others' ? low_own, got);
 perform pg_temp.as_person('ben', format('select fabrik.fabrik_unlink(%L, %L, %L, %L)', project, low_own, 'has_task', 'Objectives check'));
 perform pg_temp.as_person('ben', format('select fabrik.fabrik_link(%L, %L, %L, %L)', project, low_own, 'has_task', 'Objectives check'));
 perform pg_temp.as_person('cat', format('select fabrik.fabrik_change_record(%L, %L, %L::jsonb, %L)', project, 'Objectives check', '{}', 'Work on: Reduce our debtor days'));
 got:=pg_temp.hold('cat', top, got->>'run');
 perform pg_temp.want('one somebody else took out and linked again is named apart, even after the person saves the project', got->'others' ? low_own and jsonb_array_length(got->'others')=3, got);
 perform pg_temp.as_person('cat', format('select to_jsonb(fabrik.fabrik_leave_objective(%L, %L))', top, got->>'run'));

 got:=pg_temp.erase('ben', pg_temp.approve_deletion('ben', low));
 perform pg_temp.want('another administrator does not erase it', pg_temp.said(got) like 'Deleting an objective needs the approval of Cat Staff,%', got);
 got:=pg_temp.erase('ada', pg_temp.approve_deletion('ada', low));
 perform pg_temp.want('fabrik''s owner erases it', got->>'record_id'=low, got);
 task:=pg_temp.add('ben', '{}', 'Objective: Answer sooner')->>'record_id';
 got:=pg_temp.erase('ben', pg_temp.approve_deletion('ben', task));
 perform pg_temp.want('an administrator erases one they set', got->>'record_id'=task, got);
 got:=pg_temp.move('ben', other);
 perform pg_temp.want('another administrator does not move it to another scope', pg_temp.said(got) like '%an objective, which only Cat Staff, who set it, or fabrik''s owner moves%', got);
 got:=pg_temp.move('ada', other);
 perform pg_temp.want('fabrik''s owner moves it', not got ? 'raised' and (select r.scope_id from fabrik.record r where r.record_id=other::uuid)=(select s.scope_id from fabrik.scope s where s.code='obj_other'), got);
 insert into objectives_check.kept values ('top', top);
 raise notice 'PASS: objectives';
end $f$;
