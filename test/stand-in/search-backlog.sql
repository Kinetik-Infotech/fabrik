-- Upgrade 0020-search-by-index: one file search over a project's backlog reads its parts, entities and relations through
-- their indexes, never every part of the files searched. A project with 150,000 parts, their vectors and a graph made
-- the same day ran one search past two minutes, and it failed: the search held every part the person could open in a
-- table of its own and read that table whole at each step, and once for each entity and relation the graph reached.
-- Here 3,000 files hold 45,000 parts, 9,000 entities and their relations, and the question's words match one part in
-- five. One search reads a bounded number of pages of each table, writes no temporary file, and its counts of what
-- waits stop at 100. run.sh runs it as supabase_admin on its own copy of a new build. It ends in a PASS notice, and a
-- failure is an error.
\set ON_ERROR_STOP on
create schema search_check authorization postgres;
set role postgres;
create table search_check.who (k text primary key, auth uuid, actor uuid);

-- An administrator, whose scope's bucket holds the files.
do $f$
declare h uuid:=gen_random_uuid(); admin_id uuid;
begin
 insert into auth.users(id) values (h);
 admin_id:=fabrik_private.provision_first_administrator(h, 'Search check administrator');
 insert into fabrik.scope(code, display_name, description, created_by) values ('search_a', 'Search A', 'Search check', admin_id);
 insert into search_check.who values ('admin', h, admin_id);
end $f$;

-- Runs one statement as one person, as the fabrik plugin's rpc does, and gives its answer.
create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from search_check.who where k=p_who), 'role', 'authenticated')::text, true);
 execute 'set local role authenticated';
 execute p_sql into got;
 execute 'reset role';
 perform set_config('request.jwt.claims', '', true);
 return got;
end $$;
create function pg_temp.fail(p_what text, p_got anyelement) returns void language plpgsql as $$
begin raise exception 'FAIL: %: %', p_what, p_got; end $$;

-- 200 topics, each a direction in the vectors' space, so the parts and entities cluster as a project's do.
create table search_check.topic as
 select t, (select array_agg((random()-0.5)::real) from generate_series(1,384) k where t is not null) as v from generate_series(0,199) t;
reset role;

-- The files, their sections and their parts, written past the triggers that queue files and count work, as a
-- migration's worker left them: every part read and embedded, and none yet read for the graph. The vector indexes are
-- built once it is all written, as upgrade 0020 builds them on a project's parts.
drop index if exists file_search.chunk_meaning;
drop index if exists file_search.entity_meaning;
set session_replication_role=replica;
insert into storage.objects(id, bucket_id, name, metadata)
 select gen_random_uuid(), 'search_a', 'files/f'||g||'.md', '{"eTag":"e"}' from generate_series(1,3000) g;
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
 select id, 'e', bucket_id, name, 'extracted', now() from storage.objects where bucket_id='search_a';
insert into file_search.section(version_id, object_id, ordinal, place, body)
 select v.version_id, v.object_id, i, 'Part '||i, 'Section '||i||' of '||v.name||'.'
 from file_search.file_version v cross join generate_series(0,14) i where v.bucket_id='search_a';
insert into file_search.chunk(version_id, object_id, ordinal, place, body, section_ordinal, state, embedding, embedded_at)
 select v.version_id, v.object_id, i, 'Part '||i,
  'Part '||i||' of '||v.name||', a '||(array['brochure','tenancy','inventory','valuation','survey'])[1+(abs(hashtext(v.name||i))%5)]||
  ' for the property at '||(abs(hashtext(v.name))%1000)||' High Street.', i, 'embedded',
  (select array_agg(x+((random()-0.5)*0.4)::real order by n) from search_check.topic t, unnest(t.v) with ordinality u(x, n)
   where t.t=abs(hashtext(v.name||i))%200)::extensions.vector, now()
 from file_search.file_version v cross join generate_series(0,14) i where v.bucket_id='search_a';
-- The graph: 9,000 entities, each named by five parts, and each related to the next. Each source's description is long
-- enough that its table holds more pages than a search may touch, so a search that read it whole would show.
insert into file_search.entity(entity_id, name, name_key, entity_type, type_key, state, embedding, embedded_at)
 select gen_random_uuid(), 'Place '||g, 'place '||g, 'place', 'place', 'embedded',
  (select array_agg(x+((random()-0.5)*0.4)::real order by n) from search_check.topic t, unnest(t.v) with ordinality u(x, n) where t.t=g%200)::extensions.vector, now()
 from generate_series(1,9000) g;
with e as (select entity_id, name, row_number() over (order by name_key) as n from file_search.entity where type_key='place'),
 c as (select chunk_id, object_id, row_number() over (order by chunk_id) as n from file_search.chunk c
  join file_search.file_version v using (version_id, object_id) where v.bucket_id='search_a')
insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by)
 select e.entity_id, c.chunk_id, c.object_id, e.name, 'place', repeat('A place on the high street, near the station. ', 9), (select actor from search_check.who)
 from c join e on e.n=1+(c.n%9000);
insert into file_search.relation(relation_id, source_id, target_id)
 select gen_random_uuid(), a.entity_id, b.entity_id from
  (select entity_id, row_number() over (order by name_key) as n from file_search.entity where type_key='place') a
  join (select entity_id, row_number() over (order by name_key) as n from file_search.entity where type_key='place') b on b.n=a.n+1;
insert into file_search.relation_source(relation_id, chunk_id, object_id, keywords, description, saved_by)
 select distinct on (r.relation_id, s.chunk_id) r.relation_id, s.chunk_id, s.object_id, '{near}', repeat('Next to it, on the same side of the street. ', 9), (select actor from search_check.who)
 from file_search.relation r join file_search.entity_source s on s.entity_id=r.source_id;
set session_replication_role=origin;
set maintenance_work_mem='256MB';
set max_parallel_maintenance_workers=2;
create index chunk_meaning on file_search.chunk
 using hnsw ((embedding::extensions.halfvec(384)) extensions.halfvec_cosine_ops) where embedding is not null;
create index entity_meaning on file_search.entity
 using hnsw ((embedding::extensions.halfvec(384)) extensions.halfvec_cosine_ops) where embedding is not null;
reset maintenance_work_mem;
reset max_parallel_maintenance_workers;
vacuum analyze file_search.chunk;
vacuum analyze file_search.entity;
vacuum analyze file_search.entity_source;
vacuum analyze file_search.relation;
vacuum analyze file_search.relation_source;
vacuum analyze file_search.file_version;
vacuum analyze storage.objects;

-- One search, with the question's vector, across every bucket the administrator may open.
set role postgres;
select pg_stat_force_next_flush();
create table search_check.io_before as
 select s.relid, s.heap_blks_read+s.heap_blks_hit as heap, c.relpages as pages
 from pg_statio_all_tables s join pg_class c on c.oid=s.relid
 where s.relid in ('file_search.chunk'::regclass, 'file_search.entity'::regclass, 'file_search.entity_source'::regclass,
  'file_search.relation_source'::regclass);
create table search_check.temp_before as select temp_bytes as temp from pg_stat_database where datname=current_database();
create table search_check.got as select clock_timestamp() as began, pg_temp.as_person('admin',
 format('select file_search.search(%L, %L::real[], null, 5)', 'property brochure',
  (select array_agg(v[k] order by k) from search_check.topic, generate_series(1,384) k where t=7))) as got, clock_timestamp() as ended;
select pg_stat_force_next_flush();
do $t$
declare got jsonb; took interval; r record; temp bigint;
begin
 select g.got, g.ended-g.began into got, took from search_check.got g;
 if jsonb_array_length(got->'hits')<>5 or (got->'stages'->>'words')::int<>50 or (got->'stages'->>'meaning')::int<>50
  or (got->'stages'->>'graph')::int=0 or jsonb_array_length(got->'stages'->'graph_seeds')<>10 then
  perform pg_temp.fail('the search did not find five hits by its words, its meaning and the graph', got->'stages'); end if;
 raise notice 'ok - one search over 45,000 parts finds % hits by its words, its meaning and the graph, in %', jsonb_array_length(got->'hits'), took;
 for r in select b.relid::regclass as rel, s.heap_blks_read+s.heap_blks_hit-b.heap as touched, b.pages
  from search_check.io_before b join pg_statio_all_tables s on s.relid=b.relid order by 1 loop
  -- The word search ranks at most 1,000 of the 9,000 parts whose words match, each count reads at most 100 parts, and
  -- the rest reads a few hundred pages: never more than 2,500 pages of a table, nor half of it. Each table holds at least
  -- 2,000 pages, so a search that read it whole would show.
  if r.pages<2000 or r.touched>least(2500, r.pages/2) then
   perform pg_temp.fail('one search read the backlog of '||r.rel, jsonb_build_object('pages', r.pages, 'touched', r.touched)); end if;
  raise notice 'ok - one search touches % of the % pages of %', r.touched, r.pages, r.rel;
 end loop;
 select d.temp_bytes-b.temp into temp from pg_stat_database d, search_check.temp_before b where d.datname=current_database();
 if temp>0 then perform pg_temp.fail('one search wrote the parts it searched to a temporary file', temp); end if;
 raise notice 'ok - one search writes no temporary file';
 if (got->'stages'->>'awaiting_extraction')::int<>100 or not (got->'stages'->'at_least') ? 'awaiting_extraction' then
  perform pg_temp.fail('45,000 parts waiting for the graph did not count as at least 100', got->'stages'); end if;
 raise notice 'ok - 45,000 parts waiting for the graph count as at least 100';
end $t$;
reset role;
do $$ begin raise notice 'PASS: search backlog'; end $$;
