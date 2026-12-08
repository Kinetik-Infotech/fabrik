-- Upgrade 0021-search-by-index: one file search over a project's backlog reads its parts, entities and relations through
-- their indexes, never every part of the files searched. A project with 150,000 parts, their vectors and a graph made
-- the same day ran one search past two minutes, and it failed: the search held every part the person could open in a
-- table of its own and read that table whole at each step, and once for each entity and relation the graph reached.
-- Here 3,000 files hold 45,000 parts, 9,000 entities and their relations, and the question's words match one part in
-- five. One search reads the parts whose words match and a bounded number of other pages of each table, writes no
-- temporary file, and its counts of what waits stop at 100. A file added after all the others ranks first by its words
-- when it matches them best, as on a project whose people upload files after a first import. A person with no grant
-- gets nothing from word_matches, though they name every version, and no hit from a search. run.sh runs it as
-- supabase_admin on its own copy of a new build. It ends in a PASS notice, and a failure is an error.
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
-- One file uploaded after the rest, whose one part matches the question's words best. Its rows are the table's last.
insert into storage.objects(id, bucket_id, name, metadata) values (gen_random_uuid(), 'search_a', 'files/newest.md', '{"eTag":"e"}');
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
 select id, 'e', bucket_id, name, 'extracted', now() from storage.objects where bucket_id='search_a' and name='files/newest.md';
insert into file_search.section(version_id, object_id, ordinal, place, body)
 select version_id, object_id, 0, 'Part 0', 'The newest brochure.' from file_search.file_version where name='files/newest.md';
insert into file_search.chunk(version_id, object_id, ordinal, place, body, section_ordinal, state, embedding, embedded_at)
 select version_id, object_id, 0, 'Part 0', 'Brochure: the brochure, a brochure for the brochure.', 0, 'embedded',
  (select array_agg((x+0.5)::real order by n) from search_check.topic t, unnest(t.v) with ordinality u(x, n) where t.t=150)::extensions.vector, now()
 from file_search.file_version where name='files/newest.md';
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
-- The pages of the parts table that hold a part whose words match the question.
create table search_check.word_pages as
 select count(distinct (ctid::text::point)[0])::bigint as pages from file_search.chunk
 where words @@ websearch_to_tsquery('english'::regconfig, 'brochure');
select pg_stat_force_next_flush();
create table search_check.io_before as
 select s.relid, s.heap_blks_read+s.heap_blks_hit as heap, c.relpages as pages
 from pg_statio_all_tables s join pg_class c on c.oid=s.relid
 where s.relid in ('file_search.chunk'::regclass, 'file_search.entity'::regclass, 'file_search.entity_source'::regclass,
  'file_search.relation_source'::regclass);
create table search_check.temp_before as select temp_bytes as temp from pg_stat_database where datname=current_database();
create table search_check.got as select clock_timestamp() as began, pg_temp.as_person('admin',
 format('select file_search.search(%L, %L::real[], null, 5)', 'brochure',
  (select array_agg(v[k] order by k) from search_check.topic, generate_series(1,384) k where t=7))) as got, clock_timestamp() as ended;
select pg_stat_force_next_flush();
do $t$
declare got jsonb; took interval; r record; temp bigint; word_pages bigint:=(select pages from search_check.word_pages);
begin
 select g.got, g.ended-g.began into got, took from search_check.got g;
 if jsonb_array_length(got->'hits')<>5 or (got->'stages'->>'words')::int<>50 or (got->'stages'->>'meaning')::int<>50
  or (got->'stages'->>'graph')::int=0 or jsonb_array_length(got->'stages'->'graph_seeds')<>10 then
  perform pg_temp.fail('the search did not find five hits by its words, its meaning and the graph', got->'stages'); end if;
 raise notice 'ok - one search over 45,000 parts finds % hits by its words, its meaning and the graph, in %', jsonb_array_length(got->'hits'), took;
 for r in select b.relid::regclass as rel, s.heap_blks_read+s.heap_blks_hit-b.heap as touched, b.pages
  from search_check.io_before b join pg_statio_all_tables s on s.relid=b.relid order by 1 loop
  -- The word search reads the pages that hold the 9,000 parts whose words match, each count reads at most 100 parts,
  -- and the rest reads a few hundred pages: never more than 2,500 other pages of a table, nor half of it. Each table
  -- holds at least 2,000 pages, so a search that read it whole would show.
  if r.pages<2000 or r.touched>least(2500, r.pages/2)+(case when r.rel='file_search.chunk'::regclass then word_pages else 0 end) then
   perform pg_temp.fail('one search read the backlog of '||r.rel, jsonb_build_object('pages', r.pages, 'touched', r.touched, 'word_pages', word_pages)); end if;
  if r.rel='file_search.chunk'::regclass then
   raise notice 'ok - one search touches % of the % pages of %, % of them holding a part whose words match', r.touched, r.pages, r.rel, word_pages;
  else raise notice 'ok - one search touches % of the % pages of %', r.touched, r.pages, r.rel; end if;
 end loop;
 select d.temp_bytes-b.temp into temp from pg_stat_database d, search_check.temp_before b where d.datname=current_database();
 if temp>0 then perform pg_temp.fail('one search wrote the parts it searched to a temporary file', temp); end if;
 raise notice 'ok - one search writes no temporary file';
 if (got->'stages'->>'awaiting_extraction')::int<>100 or not (got->'stages'->'at_least') ? 'awaiting_extraction' then
  perform pg_temp.fail('45,000 parts waiting for the graph did not count as at least 100', got->'stages'); end if;
 raise notice 'ok - 45,000 parts waiting for the graph count as at least 100';
end $t$;
-- The same question by its words alone: the file added last, whose part matches them best, is the first hit.
do $t$
declare got jsonb:=pg_temp.as_person('admin', format('select file_search.search(%L, null::real[], null, 5)', 'brochure'));
begin
 if got->'hits'->0->>'file' is distinct from 'files/newest.md' then
  perform pg_temp.fail('the file added last, which matches the words best, was not the first hit',
   jsonb_build_object('first', got->'hits'->0->>'file', 'words', got->'stages'->'words')); end if;
 raise notice 'ok - the file added after 45,000 parts, which matches the words best, is the first hit';
end $t$;
reset role;
-- word_matches reads the parts as file search's owner, so it checks who may read each version itself: a signed-in
-- person with no grant on the scope gets none of the 45,000 parts, even naming every version, and their search finds
-- nothing. Nor do they get the part of a file in a bucket that is no scope's, which someone else uploaded.
insert into storage.buckets(id, name, public) values ('search_outside', 'search_outside', false);
insert into storage.objects(id, bucket_id, name, metadata) values (gen_random_uuid(), 'search_outside', 'files/outside.md', '{"eTag":"e"}');
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
 select id, 'e', bucket_id, name, 'extracted', now() from storage.objects where bucket_id='search_outside';
insert into file_search.chunk(version_id, object_id, ordinal, place, body, state)
 select version_id, object_id, 0, 'Part 0', 'A property brochure kept outside every scope.', 'waiting'
 from file_search.file_version where bucket_id='search_outside';
insert into search_check.who values ('nobody', gen_random_uuid(), null);
set role postgres;
do $t$
declare got jsonb:=pg_temp.as_person('nobody', format('select jsonb_build_object(%L, (select count(*) from file_search.word_matches(%L::tsquery, %L::uuid[])),
 %L, jsonb_array_length(file_search.search(%L, null::real[], null, 5)->%L))',
 'matches', websearch_to_tsquery('english'::regconfig, 'property brochure'), (select array_agg(version_id) from file_search.file_version),
 'hits', 'property brochure', 'hits'));
begin
 if got<>'{"hits": 0, "matches": 0}'::jsonb then
  perform pg_temp.fail('a person with no grant was given parts of files they may not open', got); end if;
 raise notice 'ok - a person with no grant gets none of the parts from word_matches, naming every version, nor from a search';
end $t$;
reset role;
-- word_matches gives each person the matching parts storage lets them open, no more and no fewer: Pat, who may read
-- search_b alone, and the administrator, who may read search_a and search_b but not Pat's private scope search_p. Each
-- is checked against the same person's own read of the parts table, under its row rules.
do $f$
declare p uuid:=gen_random_uuid(); admin_id uuid:=(select actor from search_check.who where k='admin'); pat_id uuid; b_id uuid;
begin
 insert into auth.users(id) values (p);
 pat_id:=fabrik_private.provision_actor(admin_id, p, 'Pat Search', 'human', null, 'restricted', false);
 insert into search_check.who values ('pat', p, pat_id);
 insert into fabrik.scope(code, display_name, description, created_by) values ('search_b', 'Search B', 'Search check', admin_id) returning scope_id into b_id;
 insert into fabrik.scope(code, display_name, description, created_by, is_private, owner_actor_id)
  values ('search_p', 'Search P', 'Search check', admin_id, true, pat_id);
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), pat_id, b_id, array['evidence'], null::uuid, array['read'],
  null::timestamptz, 'Search check', false);
end $f$;
set session_replication_role=replica;
insert into storage.objects(id, bucket_id, name, metadata)
 select gen_random_uuid(), b, 'files/'||b||g||'.md', '{"eTag":"e"}' from unnest(array['search_b','search_p']) b, generate_series(1,3) g;
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
 select id, 'e', bucket_id, name, 'extracted', now() from storage.objects where bucket_id in ('search_b','search_p');
insert into file_search.chunk(version_id, object_id, ordinal, place, body, state)
 select version_id, object_id, 0, 'Part 0', 'A property brochure in '||bucket_id||'.', 'waiting'
 from file_search.file_version where bucket_id in ('search_b','search_p');
set session_replication_role=origin;
set role postgres;
do $t$
declare k text; got jsonb; mine jsonb;
begin
 foreach k in array array['pat','admin'] loop
  -- The helper is named every version, read here outside the row rules, and each version a part came from is counted
  -- by bucket here too, so a part the helper gave that storage hides is counted.
  mine:=pg_temp.as_person(k, format($q$select jsonb_build_object(
    'helper', (select coalesce(jsonb_agg(m.version_id), '[]') from file_search.word_matches(%1$L::tsquery, %2$L::uuid[]) m),
    'own', (select coalesce(jsonb_agg(c.version_id), '[]') from file_search.chunk c
      where c.words @@ %1$L::tsquery and not c.superseded and not c.withheld))$q$,
   websearch_to_tsquery('english'::regconfig, 'property brochure'), (select array_agg(version_id) from file_search.file_version)));
  select jsonb_object_agg(w, (select jsonb_object_agg(b, n) from (select v.bucket_id b, count(*) n
    from jsonb_array_elements_text(mine->w) x join file_search.file_version v on v.version_id=x::uuid group by 1) y))
   into got from unnest(array['helper','own']) w;
  if got->'helper' is distinct from got->'own'
   or (k='pat' and got->'own' is distinct from '{"search_b": 3}'::jsonb)
   or (k='admin' and (got->'own' ? 'search_p' or not got->'own' ? 'search_a' or not got->'own' ? 'search_b')) then
   perform pg_temp.fail(k||'''s matches from word_matches are not the ones storage lets them open', got); end if;
  raise notice 'ok - word_matches gives % the matching parts storage lets them open: %', k, got->'helper';
 end loop;
end $t$;
reset role;

-- nearest_parts, nearest_entities and waiting_entities read as file search's owner too, so each checks who may read
-- each version itself. Each person names every version, and the parts and entities they get are counted by bucket
-- here, outside the row rules, so one storage hides from them is counted: a person with no grant, and Pat, whose
-- search_b parts have no vector and name no entity, get none; the administrator gets search_a's alone.
set role postgres;
do $t$
declare who text; got jsonb; buckets jsonb;
 vec real[]:=(select array_agg(t.v[n] order by n) from search_check.topic t, generate_series(1,384) n where t.t=7);
 every uuid[]:=(select array_agg(version_id) from file_search.file_version);
begin
 foreach who in array array['nobody','pat','admin'] loop
  got:=pg_temp.as_person(who, format($q$select jsonb_build_object(
    'parts', (select coalesce(jsonb_agg(x.chunk_id), '[]') from file_search.nearest_parts(%1$L::real[]::extensions.vector, %2$L::uuid[], 50) x),
    'entities', (select coalesce(jsonb_agg(x.entity_id), '[]') from file_search.nearest_entities(%1$L::real[]::extensions.vector, %2$L::uuid[], 50) x),
    'waiting', (select to_jsonb(w) from file_search.waiting_entities(%2$L::uuid[], 100) w))$q$, vec, every));
  buckets:=jsonb_build_object(
   'parts', (select coalesce(jsonb_object_agg(b, n), '{}') from (select v.bucket_id b, count(*) n from jsonb_array_elements_text(got->'parts') x
     join file_search.chunk c on c.chunk_id=x::uuid join file_search.file_version v on v.version_id=c.version_id group by 1) y),
   'entities', (select coalesce(jsonb_object_agg(b, n), '{}') from (select v.bucket_id b, count(distinct x) n from jsonb_array_elements_text(got->'entities') x
     join file_search.entity_source s on s.entity_id=x::uuid join file_search.chunk c on c.chunk_id=s.chunk_id
     join file_search.file_version v on v.version_id=c.version_id group by 1) y),
   'waiting', got->'waiting'->'found');
  if (who in ('nobody','pat') and buckets<>'{"parts": {}, "entities": {}, "waiting": 0}'::jsonb)
   or (who='admin' and ((select array_agg(k order by k) from jsonb_object_keys(buckets->'parts') k) is distinct from array['search_a']
    or (select array_agg(k order by k) from jsonb_object_keys(buckets->'entities') k) is distinct from array['search_a'])) then
   perform pg_temp.fail(who||' was given parts or entities of files they may not open, naming every version', buckets); end if;
  raise notice 'ok - nearest_parts, nearest_entities and waiting_entities give %, naming every version, only what storage lets them open: %', who, buckets;
 end loop;
end $t$;
reset role;

-- A search of a bucket whose parts name nothing in the graph, as on a project whose graph was read from other files: the
-- walk for its seeds passes the entities of other files, and its nearest parts the parts of other files, each checked
-- in a hash without reading their parts or their files again.
set role postgres;
select pg_stat_force_next_flush();
create table search_check.io_b as select s.relid, s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read+s.idx_blks_hit, 0) as touched
 from pg_statio_all_tables s where s.relid in ('file_search.chunk'::regclass, 'storage.objects'::regclass);
create table search_check.got_b as select pg_temp.as_person('admin',
 format('select file_search.search(%L, %L::real[], %L, 5)', 'property brochure',
  (select array_agg(v[k] order by k) from search_check.topic, generate_series(1,384) k where t=7), 'search_b')) as got;
select pg_stat_force_next_flush();
do $t$ declare r record; got jsonb:=(select got from search_check.got_b); begin
 if jsonb_array_length(got->'stages'->'graph_seeds')<>0 or (got->'stages'->>'meaning')::int<>0 then
  perform pg_temp.fail('a search of search_b gave a seed or a part by meaning, though its parts have no vector and name no entity', got->'stages'); end if;
 for r in select b.relid::regclass as rel, s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read+s.idx_blks_hit, 0)-b.touched as touched
  from search_check.io_b b join pg_statio_all_tables s on s.relid=b.relid order by 1 loop
  if r.touched>1000 then
   perform pg_temp.fail('a search of a bucket whose parts name nothing in the graph read the parts or files of others', jsonb_build_object('table', r.rel, 'touched', r.touched)); end if;
  raise notice 'ok - a search of a bucket whose parts name nothing in the graph touches % pages of %', r.touched, r.rel;
 end loop;
end $t$;
reset role;

-- Upgrade 0024-waiting-entities-by-entity: a firm whose graph reader is off holds every entity waiting for a vector, and
-- the count of the entities waiting that a search gives read every part of the files searched once, since the function
-- is planned without knowing it stops at 100, and a search of a firm's bucket of 3,000 files ran past a minute. With
-- every entity of the graph waiting, the count reads the parts of the entities it counts, and stops at 100.
set role postgres;
update file_search.entity set state='waiting', embedding=null, embedded_at=null, last_attempt_at=now()-make_interval(secs => random()*86400);
vacuum analyze file_search.entity;
select pg_stat_force_next_flush();
create table search_check.io_w as select s.relid, s.heap_blks_read+s.heap_blks_hit as touched
 from pg_statio_all_tables s where s.relid in ('file_search.chunk'::regclass, 'file_search.entity_source'::regclass);
create table search_check.got_w as select pg_temp.as_person('admin', format(
 'select to_jsonb(w) from file_search.waiting_entities(%L::uuid[], 100) w',
 (select array_agg(version_id) from file_search.file_version where bucket_id='search_a'))) as got;
select pg_stat_force_next_flush();
do $t$ declare r record; got jsonb:=(select got from search_check.got_w); begin
 if got<>'{"found": 100, "stopped": true}'::jsonb then
  perform pg_temp.fail('9,000 entities waiting did not count as at least 100', got); end if;
 for r in select b.relid::regclass as rel, s.heap_blks_read+s.heap_blks_hit-b.touched as touched, c.relpages as pages
  from search_check.io_w b join pg_statio_all_tables s on s.relid=b.relid join pg_class c on c.oid=b.relid order by 1 loop
  if r.touched>1000 then
   perform pg_temp.fail('counting the entities waiting read the parts of the files searched', jsonb_build_object('table', r.rel, 'touched', r.touched, 'pages', r.pages)); end if;
  raise notice 'ok - counting 9,000 entities waiting as at least 100 touches % of the % pages of %', r.touched, r.pages, r.rel;
 end loop;
end $t$;
reset role;

-- With every entity waiting, each is named only by search_a's parts. A person with no grant, and Pat, who may open
-- search_b alone, each naming every version, count none of them, and stop short of nothing: the count checks each
-- entity's parts against the files the person may open, and reads no part of a file they may not: a few pages of the
-- 11,251 of file_search.chunk are touched by what else the statement reads.
set role postgres;
select pg_stat_force_next_flush();
create table search_check.io_p as select s.relid, s.heap_blks_read+s.heap_blks_hit as touched
 from pg_statio_all_tables s where s.relid='file_search.chunk'::regclass;
create table search_check.got_p as select k as who, pg_temp.as_person(k, format(
 'select to_jsonb(w) from file_search.waiting_entities(%L::uuid[], 100) w',
 (select array_agg(version_id) from file_search.file_version))) as got from unnest(array['nobody','pat']) k;
select pg_stat_force_next_flush();
do $t$ declare r record; touched bigint; begin
 for r in select * from search_check.got_p order by who loop
  if r.got<>'{"found": 0, "stopped": false}'::jsonb then
   perform pg_temp.fail(r.who||' counted entities waiting that only parts they may not open name', r.got); end if;
  raise notice 'ok - with 9,000 entities waiting, naming every version, % counts %', r.who, r.got;
 end loop;
 select s.heap_blks_read+s.heap_blks_hit-b.touched into touched from search_check.io_p b join pg_statio_all_tables s on s.relid=b.relid;
 if touched>100 then
  perform pg_temp.fail('counting the entities waiting for people who may open none of their parts read parts', touched); end if;
 raise notice 'ok - counting them for people who may open none of their parts touches % pages of file_search.chunk', touched;
end $t$;
reset role;
do $$ begin raise notice 'PASS: search backlog'; end $$;
