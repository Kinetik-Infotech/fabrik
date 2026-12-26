\set ON_ERROR_STOP on
create schema summary_check authorization postgres;
set role postgres;
create table summary_check.who (k text primary key, auth uuid, actor uuid);

do $f$
declare h uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); adm uuid; sa uuid;
begin
 insert into auth.users(id) values (h), (p);
 adm:=fabrik_private.provision_first_administrator(h, 'Summary check administrator');
 insert into fabrik.scope(code, display_name, description, created_by) values ('sum_a', 'Summary A', 'Summary check', adm) returning scope_id into sa;
 insert into fabrik.scope(code, display_name, description, created_by) values ('sum_b', 'Summary B', 'Summary check', adm);
 insert into summary_check.who values ('admin', h, adm),
  ('pat', p, fabrik_private.provision_actor(adm, p, 'Pat Summary', 'human', null, 'restricted', false));
 perform fabrik_private.provision_grant(adm, gen_random_uuid(), (select actor from summary_check.who where k='pat'), sa,
  array['activity','decision','model','evidence'], null::uuid, array['read'], null::timestamptz, 'Summary check', false);
end $f$;

create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from summary_check.who where k=p_who), 'role', 'authenticated')::text, true);
 execute 'set local role authenticated';
 execute p_sql into got;
 execute 'reset role';
 perform set_config('request.jwt.claims', '', true);
 return got;
end $$;
create function pg_temp.fail(p_what text, p_got anyelement) returns void language plpgsql as $$
begin raise exception 'FAIL: %: %', p_what, p_got; end $$;
create function pg_temp.summary(p_who text) returns jsonb language sql as $$
 select pg_temp.as_person(p_who, 'select fabrik.fabrik_database_summary()') $$;
create function pg_temp.scope(p_got jsonb, p_code text) returns jsonb language sql as $$
 select x from jsonb_array_elements(p_got->'scopes') x where x->>'code'=p_code $$;
create function pg_temp.rows(p_bucket text) returns jsonb language sql as $$
 with latest as (select l.version_id from storage.objects o
   join lateral (select v.version_id, row_number() over (order by v.queued_at desc) n from file_search.file_version v
    where v.object_id=o.id and v.state not in ('retired','purged')) l on l.n=1
   where o.bucket_id=p_bucket and o.archived_at is null),
  parts as (select c.chunk_id from file_search.chunk c join latest l on l.version_id=c.version_id)
 select jsonb_build_object('parts', (select count(*) from parts),
  'entity_mentions', (select count(*) from file_search.entity_source e join parts p on p.chunk_id=e.chunk_id),
  'relation_mentions', (select count(*) from file_search.relation_source r join parts p on p.chunk_id=r.chunk_id))
$$;
create function pg_temp.tally_holds(p_when text) returns void language plpgsql as $$
declare bk text; got jsonb; want jsonb;
begin
 foreach bk in array array['sum_a','sum_b'] loop
  got:=file_search.scope_counts(array[bk])->bk;
  want:=pg_temp.rows(bk);
  if (got->>'parts')::bigint<>(want->>'parts')::bigint or (got->>'entity_mentions')::bigint<>(want->>'entity_mentions')::bigint
   or (got->>'relation_mentions')::bigint<>(want->>'relation_mentions')::bigint then
   perform pg_temp.fail('the running counts of '||bk||' are not what its rows give, '||p_when, jsonb_build_object('running', got, 'rows', want)); end if;
 end loop;
 raise notice 'ok - the running counts of parts and mentions are what their rows give, %', p_when;
end $$;
create function pg_temp.settle() returns void language plpgsql as $$
begin
 update file_search.work_change set at=at-interval '2 minutes' where not settled;
 perform file_search.settle_work();
 update file_search.work_change set at=at-interval '2 minutes' where not settled;
 perform file_search.settle_work();
 if exists (select 1 from file_search.work_change where not settled) then
  perform pg_temp.fail('settle_work left changes unfolded', (select count(*) from file_search.work_change where not settled)); end if;
end $$;

reset role;
set session_replication_role=replica;
insert into fabrik.record(record_id, kind, created_by, scope_id)
 select gen_random_uuid(), k, (select actor from summary_check.who where k='admin'), (select scope_id from fabrik.scope where code='sum_a')
 from unnest(array['evidence','evidence','model']) k;
insert into fabrik.record(record_id, kind, created_by, scope_id)
 values (gen_random_uuid(), 'decision', (select actor from summary_check.who where k='admin'), (select scope_id from fabrik.scope where code='sum_b'));
set session_replication_role=origin;
set role postgres;
do $f$
declare v record; adm uuid:=(select actor from summary_check.who where k='admin'); c1 uuid; c2 uuid; c3 uuid;
begin
 insert into storage.objects(bucket_id, name, metadata) values
  ('sum_a', 'notes/one.md', '{"eTag":"s1","size":1200}'), ('sum_a', 'notes/two.md', '{"eTag":"s2","size":800}'),
  ('sum_b', 'notes/three.md', '{"eTag":"s3","size":500}');
 for v in select f.version_id, f.name from file_search.file_version f where f.bucket_id in ('sum_a','sum_b') and f.object_id is not null loop
  perform file_search.record_file_text(v.version_id, 'extracted',
   case v.name when 'notes/one.md'
    then '[{"ordinal":0,"place":"A","body":"Alex let Flat 1 to Blake.","section":0},{"ordinal":1,"place":"B","body":"The deposit is held.","section":0}]'
    else '[{"ordinal":0,"place":"A","body":"Casey manages Flat 2.","section":0}]' end::jsonb,
   null, '[{"ordinal":0,"place":"A","body":"Notes."}]', file_search.current_chunker());
 end loop;
 select c.chunk_id into c1 from file_search.chunk c join storage.objects o on o.id=c.object_id where o.name='notes/one.md' and c.ordinal=0;
 select c.chunk_id into c2 from file_search.chunk c join storage.objects o on o.id=c.object_id where o.name='notes/two.md';
 select c.chunk_id into c3 from file_search.chunk c join storage.objects o on o.id=c.object_id where o.name='notes/three.md';
 perform file_search.save_extraction(c1,
  '[{"name":"Alex","type":"person","description":"A landlord."},{"name":"Blake","type":"person","description":"A tenant."},{"name":"Flat 1","type":"property","description":"A flat."}]',
  '[{"source":"Alex","target":"Blake","description":"Alex lets to Blake."},{"source":"Alex","target":"Flat 1","description":"Alex owns Flat 1."},{"source":"Blake","target":"Flat 1","description":"Blake rents Flat 1."}]',
  adm, 'Summary check', false);
 perform file_search.save_extraction(c2, '[{"name":"Casey","type":"person","description":"An agent."}]', '[]', adm, 'Summary check', false);
 perform file_search.save_extraction(c3,
  '[{"name":"Casey","type":"person","description":"An agent."},{"name":"Flat 2","type":"property","description":"A flat."}]',
  '[{"source":"Casey","target":"Flat 2","description":"Casey manages Flat 2."}]', adm, 'Summary check', false);
 insert into fabrik_private.job(lane, kind, scope_id, state, attempts, error, finished_at, payload)
  values ('device', 'extract', (select scope_id from fabrik.scope where code='sum_a'), 'failed', 5,
   'Could not read notes/secret-lease.pdf', clock_timestamp(), '{"file":"notes/secret-lease.pdf"}');
end $f$;
select pg_temp.tally_holds('once mentions are saved');

select fabrik_private.add_scope('pat_private', 'Pat private', 'Summary check', true, (select actor from summary_check.who where k='pat'),
 (select actor from summary_check.who where k='admin'), 'Summary check');
insert into storage.objects(bucket_id, name, metadata) values ('pat_private', 'notes/mine.md', '{"eTag":"p1","size":300}');
reset role;
set session_replication_role=replica;
insert into fabrik.record(record_id, kind, created_by, scope_id) values (gen_random_uuid(), 'evidence',
 (select actor from summary_check.who where k='pat'), (select scope_id from fabrik.scope where code='pat_private'));
set session_replication_role=origin;
set role postgres;
do $t$
declare mine jsonb:=pg_temp.scope(pg_temp.summary('pat'), 'pat_private');
begin
 if mine is null or mine->'records'->>'evidence'<>'1' or mine->'files'->>'count'<>'1' then
  perform pg_temp.fail('Pat does not see their own private scope, its record and its file', mine); end if;
 if pg_temp.summary('admin')::text like '%pat_private%' or pg_temp.summary('admin')::text like '%Pat private%' then
  perform pg_temp.fail('the administrator sees Pat''s private scope', pg_temp.summary('admin')->'scopes'); end if;
 raise notice 'ok - Pat sees their own private scope, and the administrator does not see it listed';
end $t$;

do $t$
declare got jsonb:=pg_temp.summary('admin'); a jsonb; b jsonb;
begin
 a:=pg_temp.scope(got, 'sum_a'); b:=pg_temp.scope(got, 'sum_b');
 if a is null or b is null then perform pg_temp.fail('the administrator does not see both scopes', got->'scopes'); end if;
 if a->'records'<>'{"activity":0,"decision":0,"model":1,"evidence":2,"at_least":false}'::jsonb
  or a->'files'<>'{"count":2,"bytes":2000,"at_least":false}'::jsonb
  or a->'text'<>'{"read":2,"no_text":0,"unsupported":0,"failed":0,"waiting":0,"not_queued":0}'::jsonb
  or (a->>'parts')::int<>3
  or a->'graph'<>'{"entity_mentions":4,"relation_mentions":3,"at_least":false}'::jsonb then
  perform pg_temp.fail('sum_a''s counts are not its 3 records, 2 files of 3 parts, and 4 entity and 3 relation mentions', a); end if;
 if b->'records'->>'decision'<>'1' or b->'graph'<>'{"entity_mentions":2,"relation_mentions":1,"at_least":false}'::jsonb then
  perform pg_temp.fail('sum_b''s counts are not its record and its part''s mentions', b); end if;
 if got->'whole_graph'<>'{"entities":5,"relations":4,"at_least":false}'::jsonb then
  perform pg_temp.fail('the whole graph is not its 5 entities and 4 relations', got->'whole_graph'); end if;
 if jsonb_array_length(got->'jobs'->'failed')<>1 or got->'jobs'->'failed'->0->>'error' not like '%secret-lease%' then
  perform pg_temp.fail('the administrator does not see the failed job with its error', got->'jobs'); end if;
 if got->'work'->'work' is null then perform pg_temp.fail('the work waiting is not fabrik_work_status''s answer', got->'work'); end if;
 raise notice 'ok - the administrator sees both scopes, their records, files, parts and mentions, the whole graph and the failed job: %', a;
end $t$;

do $t$
declare got jsonb:=pg_temp.summary('pat');
begin
 if (select array_agg(x->>'code') from jsonb_array_elements(got->'scopes') x where x->>'code' like 'sum_%')<>array['sum_a']
  or pg_temp.scope(got, 'sum_a')->'graph'<>'{"entity_mentions":4,"relation_mentions":3,"at_least":false}'::jsonb then
  perform pg_temp.fail('Pat does not see sum_a alone, with its mentions', got->'scopes'); end if;
 if got->'whole_graph'<>'null'::jsonb then perform pg_temp.fail('Pat sees the whole graph', got->'whole_graph'); end if;
 if got->'jobs' ? 'failed' or got::text like '%secret-lease%' then perform pg_temp.fail('Pat sees failed jobs', got->'jobs'); end if;
 raise notice 'ok - Pat sees sum_a alone, with no whole graph and no failed jobs';
end $t$;

do $f$
declare adm uuid:=(select actor from summary_check.who where k='admin'); c1 uuid;
begin
 select c.chunk_id into c1 from file_search.chunk c join storage.objects o on o.id=c.object_id where o.name='notes/one.md' and c.ordinal=0;
 perform file_search.save_extraction(c1, '[{"name":"Alex","type":"person","description":"A landlord."}]', '[]', adm, 'Summary check', true);
end $f$;
select pg_temp.tally_holds('once a reading is replaced with fewer mentions');
update storage.objects set metadata='{"eTag":"s2b","size":900}' where name='notes/two.md';
select pg_temp.tally_holds('once a file has a new version not yet read');
do $f$
declare v uuid;
begin
 select f.version_id into v from file_search.file_version f where f.name='notes/two.md' and f.state='waiting';
 if v is null then perform pg_temp.fail('a changed file was not queued again', (select jsonb_agg(f) from file_search.file_version f where f.name='notes/two.md')); end if;
 perform file_search.record_file_text(v, 'extracted',
  '[{"ordinal":0,"place":"A","body":"Casey manages Flat 2.","section":0},{"ordinal":1,"place":"B","body":"Drew owns it.","section":0}]',
  null, '[{"ordinal":0,"place":"A","body":"Notes."}]', file_search.current_chunker());
end $f$;
select pg_temp.tally_holds('once the new version is read');
select pg_temp.settle();
select pg_temp.tally_holds('once settle_work folds every change in');

do $f$
declare r uuid:=gen_random_uuid(); v uuid; o uuid;
begin
 v:=file_search.queue_record(r, gen_random_uuid(), 1, 'sum_a', 'A record of Flat 1', '{"body":"Alex let Flat 1."}');
 perform file_search.record_file_text(v, 'extracted',
  '[{"ordinal":0,"place":"A","body":"Alex let Flat 1.","section":0},{"ordinal":1,"place":"B","body":"Blake pays rent.","section":0}]',
  null, '[{"ordinal":0,"place":"A","body":"A record."}]', file_search.current_chunker());
 if not exists (select 1 from file_search.chunk where record_id=r) then
  perform pg_temp.fail('a record''s text gave no parts', r); end if;
 if exists (select 1 from file_search.work_change where object_id=r and kind in ('chunks','entity_mentions','relation_mentions'))
  or exists (select 1 from file_search.work_tally where object_id=r and kind in ('chunks','entity_mentions','relation_mentions')) then
  perform pg_temp.fail('a record''s parts were counted as a file''s', r); end if;
 select id into o from storage.objects where name='notes/three.md';
 perform set_config('storage.allow_delete_query', 'true', true);
 delete from storage.objects where id=o;
 perform file_search.purge(o);
 if (select coalesce(sum(n),0) from (select waiting as n from file_search.work_tally where object_id=o and kind in ('chunks','entity_mentions','relation_mentions')
   union all select waiting from file_search.work_change where object_id=o and kind in ('chunks','entity_mentions','relation_mentions')) x)<>0 then
  perform pg_temp.fail('a purged file still counts parts or mentions', o); end if;
end $f$;
select pg_temp.tally_holds('once a record has parts and a file is purged');

reset role;
set session_replication_role=replica;
insert into storage.objects(id, bucket_id, name, metadata)
 select gen_random_uuid(), 'sum_a', 'bulk/f'||g||'.md', '{"eTag":"e","size":100}' from generate_series(1,3000) g;
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
 select id, 'e', bucket_id, name, 'extracted', now() from storage.objects where bucket_id='sum_a' and name like 'bulk/%';
insert into file_search.chunk(version_id, object_id, ordinal, place, body, section_ordinal, graph_read)
 select v.version_id, v.object_id, i, 'Part '||i, 'Part '||i||' of '||v.name||', a note on a property.', i, true
 from file_search.file_version v cross join generate_series(0,14) i where v.name like 'bulk/%';
insert into file_search.entity(entity_id, name, name_key, entity_type, type_key)
 select gen_random_uuid(), 'Bulk '||g, 'bulk '||g, 'place', 'place' from generate_series(1,2000) g;
with c as (select chunk_id, object_id, row_number() over (order by chunk_id) as n from file_search.chunk c
  where exists (select 1 from storage.objects o where o.id=c.object_id and o.name like 'bulk/%')),
 e as (select entity_id, row_number() over (order by name_key) as n from file_search.entity where name_key like 'bulk %')
insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by)
 select e.entity_id, c.chunk_id, c.object_id, 'Bulk', 'place', 'A place.', (select actor from summary_check.who where k='admin')
 from c join e on e.n=1+(c.n%2000) where c.n<=20000;
insert into file_search.relation(relation_id, source_id, target_id)
 select gen_random_uuid(), a.entity_id, b.entity_id from
  (select entity_id, row_number() over (order by name_key) n from file_search.entity where name_key like 'bulk %') a
  join (select entity_id, row_number() over (order by name_key) n from file_search.entity where name_key like 'bulk %') b on b.n=a.n+1;
with s as (select e.chunk_id, e.object_id, e.entity_id, row_number() over (order by e.chunk_id) n from file_search.entity_source e
  where e.name='Bulk')
insert into file_search.relation_source(relation_id, chunk_id, object_id, description, saved_by)
 select r.relation_id, s.chunk_id, s.object_id, 'Next to.', (select actor from summary_check.who where k='admin')
 from s join file_search.relation r on r.source_id=s.entity_id where s.n<=5000
 on conflict do nothing;
set session_replication_role=origin;
select file_search.work_recount_graph(array(select id from storage.objects where name like 'bulk/%'));
set role postgres;
select pg_temp.settle();
reset role;
vacuum (analyze) file_search.chunk, file_search.entity_source, file_search.relation_source, file_search.work_tally, file_search.work_change;
set role postgres;
select pg_temp.tally_holds('with 3,000 more files');
select pg_stat_force_next_flush();
create table summary_check.io_before as select s.relid, s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read+s.idx_blks_hit,0) as touched,
 c.relpages as pages from pg_statio_all_tables s join pg_class c on c.oid=s.relid
 where s.relid in ('file_search.chunk'::regclass, 'file_search.entity_source'::regclass, 'file_search.relation_source'::regclass);
create table summary_check.got as select pg_temp.summary('admin') as got, clock_timestamp() as ended;
select pg_stat_force_next_flush();
do $t$
declare r record; a jsonb:=pg_temp.scope((select got from summary_check.got), 'sum_a'); want jsonb:=pg_temp.rows('sum_a');
begin
 for r in select b.relid::regclass as rel, s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read+s.idx_blks_hit,0)-b.touched as touched, b.pages
  from summary_check.io_before b join pg_statio_all_tables s on s.relid=b.relid order by 1 loop
  if r.pages<50 or r.touched>r.pages/10 then
   perform pg_temp.fail('one fabrik_database_summary call read '||r.rel||' whole', jsonb_build_object('pages', r.pages, 'touched', r.touched)); end if;
  raise notice 'ok - one fabrik_database_summary call over 45,000 parts touches % of the % pages of %', r.touched, r.pages, r.rel;
 end loop;
 if (a->>'parts')::bigint<>(want->>'parts')::bigint or (a->'graph'->>'entity_mentions')::bigint<>(want->>'entity_mentions')::bigint
  or (a->'graph'->>'relation_mentions')::bigint<>(want->>'relation_mentions')::bigint or (a->'files'->>'count')::int<>3002 then
  perform pg_temp.fail('sum_a''s counts over 3,000 more files are not what its rows give', jsonb_build_object('summary', a, 'rows', want)); end if;
 raise notice 'ok - sum_a gives % parts, % entity mentions and % relation mentions, as its rows do',
  a->>'parts', a->'graph'->>'entity_mentions', a->'graph'->>'relation_mentions';
end $t$;

reset role;
set session_replication_role=replica;
insert into fabrik.record(record_id, kind, created_by, scope_id)
 select gen_random_uuid(), (array['activity','decision','model','evidence'])[1+g%4], (select actor from summary_check.who where k='admin'),
  (select scope_id from fabrik.scope where code='sum_b') from generate_series(1,100000) g;
set session_replication_role=origin;
alter table fabrik.record alter column scope_id set (n_distinct=1);
vacuum (analyze) fabrik.record;
do $t$
declare seen real:=(select n_distinct from pg_stats where schemaname='fabrik' and tablename='record' and attname='scope_id');
begin
 if seen is distinct from 1 then perform pg_temp.fail('the planner does not take fabrik.record for one scope''s records', seen); end if;
end $t$;
set role postgres;
select pg_stat_force_next_flush();
create table summary_check.records_before as select s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read+s.idx_blks_hit,0) as touched,
 c.relpages as pages from pg_statio_all_tables s join pg_class c on c.oid=s.relid where s.relid='fabrik.record'::regclass;
create table summary_check.pat_got as select pg_temp.summary('pat') as got;
select pg_stat_force_next_flush();
do $t$
declare r record;
begin
 select s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read+s.idx_blks_hit,0)-b.touched as touched, b.pages into r
 from summary_check.records_before b, pg_statio_all_tables s where s.relid='fabrik.record'::regclass;
 if r.pages<50 or r.touched>r.pages/10 then
  perform pg_temp.fail('Pat''s summary read the records of a scope Pat may not read', jsonb_build_object('pages', r.pages, 'touched', r.touched)); end if;
 if (select got from summary_check.pat_got)::text like '%sum_b%' then
  perform pg_temp.fail('Pat sees sum_b', (select got from summary_check.pat_got)->'scopes'); end if;
 raise notice 'ok - Pat''s summary touches % of the % pages of fabrik.record, with 100,000 records in a scope Pat may not read', r.touched, r.pages;
end $t$;

reset role;
do $f$
declare adm uuid:=(select actor from summary_check.who where k='admin'); sa uuid:=(select scope_id from fabrik.scope where code='sum_a');
 sb uuid:=(select scope_id from fabrik.scope where code='sum_b'); w text; h uuid; who uuid; s uuid;
begin
 foreach w in array array['own','one','none'] loop
  h:=gen_random_uuid();
  insert into auth.users(id) values (h);
  who:=fabrik_private.provision_actor(adm, h, 'Summary '||w, 'human', null, 'restricted', false);
  insert into summary_check.who values (w, h, who);
  if w='own' then
   foreach s in array array[sa, sb] loop
    perform fabrik_private.provision_grant(adm, gen_random_uuid(), who, s, array['decision','evidence'], null::uuid, array['read'],
     null::timestamptz, 'Summary check', true);
   end loop;
  elsif w='one' then
   perform fabrik_private.provision_grant(adm, gen_random_uuid(), who, sb, array['decision'], null::uuid, array['read'],
    null::timestamptz, 'Summary check', false);
  end if;
 end loop;
 set local session_replication_role=replica;
 update fabrik.authorisation set record_id=(select record_id from fabrik.record where scope_id=sb and kind='decision' limit 1)
  where executor_actor_id=(select actor from summary_check.who where k='one');
 insert into fabrik.record(record_id, kind, created_by, scope_id, deleted_at)
  select gen_random_uuid(), x.kind, (select actor from summary_check.who where k='own'), x.scope_id, x.deleted_at
  from (values ('evidence', sa, null::timestamptz), ('evidence', sb, null), ('decision', sb, null), ('decision', sb, null),
   ('model', sb, null), ('evidence', sb, clock_timestamp())) x(kind, scope_id, deleted_at);
end $f$;
set role postgres;
create table summary_check.reads (k text primary key, before bigint, after bigint, got jsonb);
create function pg_temp.touched() returns bigint language sql volatile as $$
 select heap_blks_read+heap_blks_hit+coalesce(idx_blks_read+idx_blks_hit,0) from pg_statio_all_tables where relid='fabrik.record'::regclass $$;
select pg_stat_force_next_flush();
insert into summary_check.reads(k, before) values ('own', pg_temp.touched());
update summary_check.reads set got=pg_temp.summary('own') where k='own';
select pg_stat_force_next_flush();
update summary_check.reads set after=pg_temp.touched() where k='own';
select pg_stat_force_next_flush();
insert into summary_check.reads(k, before) values ('one', pg_temp.touched());
update summary_check.reads set got=pg_temp.summary('one') where k='one';
select pg_stat_force_next_flush();
update summary_check.reads set after=pg_temp.touched() where k='one';
select pg_stat_force_next_flush();
insert into summary_check.reads(k, before) values ('none', pg_temp.touched());
update summary_check.reads set got=pg_temp.summary('none') where k='none';
select pg_stat_force_next_flush();
update summary_check.reads set after=pg_temp.touched() where k='none';
select pg_stat_force_next_flush();
insert into summary_check.reads(k, before) values ('admin', pg_temp.touched());
update summary_check.reads set got=pg_temp.summary('admin') where k='admin';
select pg_stat_force_next_flush();
update summary_check.reads set after=pg_temp.touched() where k='admin';
do $t$
declare r record; pages bigint:=(select relpages from pg_class where oid='fabrik.record'::regclass);
 live bigint:=(select count(*) from fabrik.record where deleted_at is null);
begin
 for r in select x.k, x.after-x.before as touched, x.got from summary_check.reads x where x.k<>'admin' loop
  if r.touched>pages/10 then
   perform pg_temp.fail('the summary of '||r.k||' read records they may not read', jsonb_build_object('pages', pages, 'touched', r.touched)); end if;
  raise notice 'ok - the summary of % touches % of the % pages of fabrik.record', r.k, r.touched, pages;
 end loop;
 select x.after-x.before as touched, x.got into r from summary_check.reads x where x.k='admin';
 if r.touched>live*3/2 then
  perform pg_temp.fail('the administrator''s summary counts a record more than once', jsonb_build_object('records', live, 'touched', r.touched)); end if;
 raise notice 'ok - the administrator''s summary touches % pages for % records', r.touched, live;
 select x.got into r from summary_check.reads x where x.k='own';
 if pg_temp.scope(r.got, 'sum_a')->'records'<>'{"activity":0,"decision":0,"model":0,"evidence":1,"at_least":false}'::jsonb
  or pg_temp.scope(r.got, 'sum_b')->'records'<>'{"activity":0,"decision":2,"model":0,"evidence":1,"at_least":false}'::jsonb then
  perform pg_temp.fail('a person limited to their own decisions and evidence does not see 1 in sum_a and 3 in sum_b', r.got->'scopes'); end if;
 select x.got into r from summary_check.reads x where x.k='one';
 if pg_temp.scope(r.got, 'sum_b')->'records'<>'{"activity":0,"decision":1,"model":0,"evidence":0,"at_least":false}'::jsonb
  or pg_temp.scope(r.got, 'sum_a') is not null then
  perform pg_temp.fail('a person with one record does not see that one alone', r.got->'scopes'); end if;
 select x.got into r from summary_check.reads x where x.k='none';
 if r.got->'scopes'<>'[]'::jsonb then perform pg_temp.fail('a person with no grant sees a scope', r.got->'scopes'); end if;
 raise notice 'ok - a person limited to their own records, one with a single record and one with no grant see those records alone';
end $t$;

do $$ begin raise notice 'PASS: database summary'; end $$;
