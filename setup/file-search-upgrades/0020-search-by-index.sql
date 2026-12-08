-- 0020-search-by-index
-- base: 293d045
-- redeploy: none
-- file_search.search reaches every part through an index. It held every part the user can open in one table of its
-- own and read that table whole at each step, and the graph's steps read it again for each entity and relation they
-- reached: on a project with 150,000 parts and a graph, one search ran past two minutes and failed. Its words now come
-- from chunk_words, its nearest parts and entities from the half-precision vector indexes chunk_meaning and
-- entity_meaning, and the graph by its keys, each part checked against the versions searched, held once in a hash.
-- Its word search ranks every part whose words match and reads no other part, through word_matches, and each count of
-- what waits reads an index that holds only what waits, and stops at 100, named in at_least. A part keeps graph_read, true once chunk_extraction
-- holds it, so the count of parts waiting for the graph reads only those. The same text is in file-search.sql. Safe to
-- run twice. Run as postgres.
-- Building chunk_meaning blocks writes to file_search.chunk while it builds: 14 seconds for 150,000 parts on the
-- stand-in, with the memory set below.

set local maintenance_work_mem='256MB';
set local max_parallel_maintenance_workers=2;
alter table file_search.chunk add column if not exists graph_read boolean not null default false;
update file_search.chunk c set graph_read=true
where not c.graph_read and exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id);
-- claimable_chunk names each of a chunk's columns, so it is made again to hold graph_read.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and not w.superseded and not w.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;
-- A part's graph_read follows chunk_extraction: true once its entities and relations are saved, false again while a
-- replacement takes them away.
create or replace function file_search.chunk_graph_read() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if tg_op='INSERT' then
  update file_search.chunk set graph_read=true where chunk_id=new.chunk_id and not graph_read;
 else
  update file_search.chunk set graph_read=false where chunk_id=old.chunk_id and graph_read;
 end if;
 return null;
end $$;
revoke all on function file_search.chunk_graph_read() from public, anon, authenticated;
drop trigger if exists chunk_graph_read on file_search.chunk_extraction;
create trigger chunk_graph_read after insert or delete on file_search.chunk_extraction
 for each row execute function file_search.chunk_graph_read();
-- Each part's and each entity's vector, in half precision, in an hnsw index, from which a search takes the nearest.
-- Half precision halves the index, so a project's index builds in memory.
create index if not exists chunk_meaning on file_search.chunk
 using hnsw ((embedding::extensions.halfvec(384)) extensions.halfvec_cosine_ops) where embedding is not null;
create index if not exists entity_meaning on file_search.entity
 using hnsw ((embedding::extensions.halfvec(384)) extensions.halfvec_cosine_ops) where embedding is not null;
-- The parts waiting for a vector or whose vector failed, by version, which a search counts for the files searched.
create index if not exists chunk_search_waiting on file_search.chunk(version_id, state)
 where state in ('waiting','failed') and not superseded and not withheld;
-- The parts not yet read for the graph, by version, which a search counts for the files searched.
create index if not exists chunk_graph_waiting on file_search.chunk(version_id) include (chunk_id)
 where not graph_read and not superseded and not withheld;
-- The parts whose read for the graph failed, which a search counts and lists.
create index if not exists chunk_extraction_failed on file_search.chunk_extraction_attempt(chunk_id) where state='failed';

-- The parts whose words match a question, in the versions named whose file or record the signed-in person may read,
-- each with its rank by those words. A search runs as the person, and a table's row rule is checked before any test
-- that could give a row away, as a question's words could, so chunk_words could serve no search and each read every
-- part. This reads chunk_words as file search's owner instead, and keeps only the versions whose file's bucket the
-- person may read, the rule by which storage gives them a file and so a part, and the versions of the records
-- readable_records gives them. A common word matches a part in five, and the planner would then read every part rather
-- than the pages that hold a match, so it may not.
create or replace function file_search.word_matches(p_query tsquery, p_versions uuid[])
returns table(chunk_id uuid, version_id uuid, score real)
language sql stable security definer set search_path=pg_catalog set enable_seqscan=off as $$
 with allowed as materialized (
  select v.version_id from file_search.file_version v join storage.objects o on o.id=v.object_id
  where v.version_id=any(p_versions) and o.bucket_id in (select fabrik_storage.usable_buckets('read'))
  union all
  select v.version_id from file_search.file_version v
  where v.version_id=any(p_versions) and v.record_id in (select file_search.readable_records()))
 select c.chunk_id, c.version_id, ts_rank_cd(c.words, p_query) from file_search.chunk c
 where c.words @@ p_query and not c.superseded and not c.withheld
  and (c.version_id in (select a.version_id from allowed a)) is true
$$;
revoke all on function file_search.word_matches(tsquery,uuid[]) from public, anon;
grant execute on function file_search.word_matches(tsquery,uuid[]) to authenticated;

-- An entity or a relation is seen through a file the user can open, checked for each one by its own sources: offset 0
-- keeps the planner from checking them all at once, which reads the sources of every file the user can open each time
-- a search takes a few entities from entity_meaning.
drop policy if exists "File search: through files the user can open" on file_search.entity;
create policy "File search: through files the user can open" on file_search.entity for select to authenticated
 using (exists (select 1 from file_search.entity_source s join storage.objects o on o.id=s.object_id where s.entity_id=entity.entity_id offset 0));
drop policy if exists "File search: through files the user can open" on file_search.relation;
create policy "File search: through files the user can open" on file_search.relation for select to authenticated
 using (exists (select 1 from file_search.relation_source s join storage.objects o on o.id=s.object_id where s.relation_id=relation.relation_id offset 0));

-- Search, run as the signed-in user, so Storage's rules decide which files it covers. The
-- lexical half is PostgreSQL full-text search; the semantic half compares the question's
-- vector, made by the file-search hosted function, with each chunk's by cosine similarity. The
-- graph half finds the entities closest to the question's vector, walks their relations two steps
-- either way, and ranks the chunks behind the entities and relations it reached, each weighed by
-- its seed's similarity over one more than its steps. It sees an entity or a relation only through
-- a chunk the user can open, of the files searched. Reciprocal rank fusion merges the three. The
-- floor for weak semantic matches is off until it is measured on the project's own files.
-- A search across every bucket leaves out the buckets not searched by default, and runs the three
-- rankings and their fusion twice: once over the buckets ranked apart, returned as reference_hits,
-- and once over the rest, returned as hits. Each run keeps its own pool and its own limit.
-- Each hit gives its rank in each way that found it, its similarity where the meaning search found
-- it, and its graph weight where the graph found it. stages gives the graph walk as edges, each from
-- the entity it was walked from. An explained search also gives where each hit's chunk falls in its
-- section's text, and each hit's sentences placed there, with their similarity to the question from
-- the vectors the embed job stored. Its sections give their text again as marked, each of the
-- question's words between U+E000 and U+E001.
-- A record's latest version is searched beside the files, in its scope's bucket, when readable_records
-- gives the record. Its hit names the version's title as its file, with its record_id and version_number.
-- A row of a connected system's copy is searched in its newest copy alone, and its hit names the row as row: its
-- source, object and key.
drop function if exists file_search.search(text,real[],text,integer);
create or replace function file_search.search(p_query text, p_embedding real[] default null,
 p_bucket text default null, p_limit integer default 10, p_explain boolean default false) returns jsonb
language plpgsql stable security invoker set search_path=pg_catalog
 set hnsw.ef_search=100 set hnsw.iterative_scan=relaxed_order as $$
declare q tsquery; word text; wq tsquery; v extensions.vector; vh extensions.halfvec; result jsonb; e_started timestamptz; e_list text; e_at integer; e_hit jsonb; e_text text;
 e_pos integer; e_upto integer; e_a integer; e_b integer; e_sentences jsonb; e_row record; e_found jsonb; e_waiting bigint;
 fusion_k constant integer:=60; pool constant integer:=50; meaning_floor constant double precision:=0;
 section_cap constant integer:=8000; seeds constant integer:=10; steps constant integer:=2;
 -- Where each count of what waits stops, given then in at_least.
 count_cap constant integer:=100;
begin
 if auth.uid() is null then raise exception 'Sign in to search files' using errcode='42501'; end if;
 if p_query is null or length(btrim(p_query)) not between 1 and 1000 then raise exception 'The question must be 1 through 1000 characters' using errcode='22023'; end if;
 if p_limit is null or p_limit not between 1 and 50 then raise exception 'Limit must be 1 through 50' using errcode='22023'; end if;
 if p_embedding is not null and cardinality(p_embedding)<>384 then raise exception 'A question vector has 384 numbers' using errcode='22023'; end if;
 -- The word half finds a part that holds any of the question's words. A word joined by a hyphen,
 -- such as e-mail, is one word, so its parts are found only together. A question with a quoted
 -- phrase, or a word marked with a leading - before a letter, is read as a web search. The phrase
 -- and the exclusion then hold, and a negative number such as -10 stays a word.
 if p_query ~ '"' or p_query ~ '(^|[[:space:]])-[[:alpha:]]' then q:=websearch_to_tsquery('english'::regconfig, p_query);
 else
  for word in select t from regexp_split_to_table(btrim(p_query), '[[:space:]]+') t loop
   -- A stop word such as "the" holds no lexeme, and is passed over without a notice.
   continue when length(to_tsvector('english'::regconfig, word))=0;
   wq:=plainto_tsquery('english'::regconfig, word);
   q:=case when q is null then wq else q || wq end;
  end loop;
  if q is null then q:=plainto_tsquery('english'::regconfig, p_query); end if;
 end if;
 if p_embedding is not null then v:=p_embedding::extensions.vector; vh:=v::extensions.halfvec(384); end if;
 -- Every part is reached through an index: its words through chunk_words, its vector through chunk_meaning, the graph's
 -- entities through entity_meaning and their relations and sources by their keys. A part is searched when its file's
 -- or record's version is in ready, which is read once and held in a hash, so no step reads every part the user can
 -- open. Upgrade 0020-search-by-index.
 with recursive visible as materialized (
  -- Each file the user can open in the buckets searched, at its latest version not retired, and each record's latest
  -- version. apart marks a file or a record in a bucket ranked apart, in a search across every bucket. A file's bucket
  -- and name are read live from Storage; a record's are its scope's and its version's title.
  select l.version_id, l.state, o.bucket_id, o.name, null::uuid as record_id, null::integer as version_number,
   coalesce(b.ranked_apart, false) as apart
  from storage.objects o left join file_search.indexed_bucket b on b.bucket_id=o.bucket_id
  cross join lateral (select f.version_id, f.state from file_search.file_version f
   where f.object_id=o.id and f.state not in ('retired','purged') order by f.queued_at desc limit 1) l
  where p_bucket is null and coalesce(b.searched_by_default, true)
  union all
  select l.version_id, l.state, o.bucket_id, o.name, null::uuid, null::integer, false
  from storage.objects o
  cross join lateral (select f.version_id, f.state from file_search.file_version f
   where f.object_id=o.id and f.state not in ('retired','purged') order by f.queued_at desc limit 1) l
  where o.bucket_id=p_bucket
  union all
  select r.version_id, r.state, r.bucket_id, r.name, r.record_id, r.version_number, p_bucket is null and coalesce(b.ranked_apart, false)
  from (select distinct on (f.record_id) f.version_id, f.state, f.bucket_id, f.name, f.record_id, f.version_number
   from file_search.file_version f where f.record_id is not null and f.state not in ('retired','purged')
   order by f.record_id, f.queued_at desc) r
  left join file_search.indexed_bucket b on b.bucket_id=r.bucket_id
  where case when p_bucket is null then coalesce(b.searched_by_default, true) else r.bucket_id=p_bucket end),
 -- The versions whose parts each run searches, and the files' among them, whose parts are read for the graph.
 ready as materialized (select version_id, apart, record_id is null as is_file from visible where state='extracted'),
 ready_main as materialized (select version_id from ready where not apart),
 ready_apart as materialized (select version_id from ready where apart),
 -- The parts whose words match, from chunk_words through word_matches, every one of them ranked, as a newer file
 -- ranks as an older one does: no part beyond those is read.
 by_words as (
  select w.chunk_id, w.apart, w.rank from (
   select m.chunk_id, m.apart, row_number() over (partition by m.apart order by m.score desc, m.chunk_id) as rank
   from (select x.chunk_id, x.score, (x.version_id in (select version_id from ready_apart)) is true as apart
    from file_search.word_matches(q, array(select version_id from ready)) x) m) w
  where w.rank<=pool),
 -- The nearest parts by the half-precision vectors chunk_meaning holds, walked on past the parts not searched; each
 -- part's similarity from its own vector. is true keeps each check a filter on the index's walk, which the planner would
 -- otherwise make a join that reads every part of the files searched.
 near as (
  (select c.chunk_id, false as apart, 1-(c.embedding operator(extensions.<=>) v) as similarity
   from file_search.chunk c where vh is not null and c.embedding is not null and not c.superseded and not c.withheld
    and (c.version_id in (select version_id from ready_main)) is true
   order by (c.embedding::extensions.halfvec(384)) operator(extensions.<=>) vh limit pool)
  union all
  (select c.chunk_id, true, 1-(c.embedding operator(extensions.<=>) v) as similarity
   from file_search.chunk c where vh is not null and c.embedding is not null and not c.superseded and not c.withheld
    and (c.version_id in (select version_id from ready_apart)) is true and exists (select 1 from ready_apart)
   order by (c.embedding::extensions.halfvec(384)) operator(extensions.<=>) vh limit pool)),
 by_meaning as (
  select n.chunk_id, n.apart, n.similarity, row_number() over (partition by n.apart order by n.similarity desc, n.chunk_id) as rank
  from near n where n.similarity>=meaning_floor),
 -- The graph, as far as it rests on the chunks searched, walked once for each run. Its seeds are the entities nearest
 -- the question by entity_meaning that a part searched in the run names, each checked by its own sources: offset 0
 -- keeps the planner from checking them all at once, which reads every part of the files searched.
 seed as (
  (select e.entity_id, false as apart, 1-(e.embedding operator(extensions.<=>) v) as similarity
   from file_search.entity e where vh is not null and e.embedding is not null
    and (exists (select 1 from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
     where s.entity_id=e.entity_id and not c.superseded and not c.withheld and c.version_id in (select version_id from ready_main) offset 0)) is true
   order by (e.embedding::extensions.halfvec(384)) operator(extensions.<=>) vh limit seeds)
  union all
  (select e.entity_id, true, 1-(e.embedding operator(extensions.<=>) v) as similarity
   from file_search.entity e where vh is not null and e.embedding is not null
    and (exists (select 1 from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
     where s.entity_id=e.entity_id and not c.superseded and not c.withheld and c.version_id in (select version_id from ready_apart) offset 0)) is true
    and exists (select 1 from ready_apart)
   order by (e.embedding::extensions.halfvec(384)) operator(extensions.<=>) vh limit seeds)),
 -- Each step follows the relations of the entities reached so far, either way, through their
 -- indexes, that rest on a chunk searched in the same run.
 walk(entity_id, from_id, relation_id, similarity, step, apart) as (
  select entity_id, null::uuid, null::uuid, similarity, 0, apart from seed
  union all
  select g.to_id, w.entity_id, g.relation_id, w.similarity, w.step+1, w.apart from walk w
  cross join lateral (
   select r.relation_id, r.target_id as to_id from file_search.relation r where r.source_id=w.entity_id
   union all
   select r.relation_id, r.source_id from file_search.relation r where r.target_id=w.entity_id) g
  where w.step<steps
   and exists (select 1 from file_search.relation_source s join file_search.chunk c on c.chunk_id=s.chunk_id
    where s.relation_id=g.relation_id and not c.superseded and not c.withheld
     and case when w.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end)),
 -- Each entity and relation at the step of its strongest path, in each run.
 reached as (
  select distinct on (w.apart, w.entity_id) w.entity_id, w.apart, w.step, w.similarity/(w.step+1) as weight from walk w
  order by w.apart, w.entity_id, w.similarity/(w.step+1) desc, w.step),
 walked as (
  select distinct on (w.apart, w.relation_id) w.relation_id, w.from_id, w.entity_id as to_id, w.apart, w.step, w.similarity/w.step as weight from walk w where w.relation_id is not null
  order by w.apart, w.relation_id, w.similarity/w.step desc, w.step),
 graph_chunks as (
  select x.chunk_id, x.apart, sum(x.weight) as weight from (
   select s.chunk_id, r.apart, r.weight from reached r join file_search.entity_source s on s.entity_id=r.entity_id
   union all
   select s.chunk_id, w.apart, w.weight from walked w join file_search.relation_source s on s.relation_id=w.relation_id) x
  join file_search.chunk c on c.chunk_id=x.chunk_id and not c.superseded and not c.withheld
     and case when x.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end
  group by x.chunk_id, x.apart having sum(x.weight)>0),
 by_graph as (
  select g.chunk_id, g.apart, g.weight, g.rank from (
   select g.chunk_id, g.apart, g.weight, row_number() over (partition by g.apart order by g.weight desc, g.chunk_id) as rank
   from graph_chunks g) g
  where g.rank<=pool),
 fused as (
  select x.chunk_id, x.apart, sum(1.0/(fusion_k+x.rank)) as score, array_agg(x.half order by x.half desc) as found,
   jsonb_build_object('words', max(x.rank) filter (where x.half='words'), 'meaning', max(x.rank) filter (where x.half='meaning'),
    'graph', max(x.rank) filter (where x.half='graph')) as ranks,
   max(x.measure) filter (where x.half='meaning') as similarity, max(x.measure) filter (where x.half='graph') as graph_weight
  from (select chunk_id, apart, rank, 'words' as half, null::double precision as measure from by_words
        union all select chunk_id, apart, rank, 'meaning', similarity from by_meaning
        union all select chunk_id, apart, rank, 'graph', weight from by_graph) x
  group by x.chunk_id, x.apart),
 top as (
  select t.* from (
   select f.chunk_id, f.apart, f.score, f.found, f.ranks, f.similarity, f.graph_weight, c.version_id, c.section_ordinal, s.bucket_id, s.name, c.place, c.body,
    s.record_id, s.version_number, c.row_source, c.row_object, c.row_key,
    row_number() over (partition by f.apart order by f.score desc, f.chunk_id) as pos
   from fused f join file_search.chunk c on c.chunk_id=f.chunk_id join visible s on s.version_id=c.version_id) t
  where t.pos<=p_limit),
 -- Each section a hit falls in, once, in the order of its best hit, the reference hits' first.
 hit_sections as (
  select x.version_id, x.ordinal, x.place, x.body, t.bucket_id, t.name, t.record_id, t.version_number, t.apart, min(t.pos) as best,
   array_agg(t.body order by t.pos) as hit_bodies
  from top t join file_search.section x on x.version_id=t.version_id and x.ordinal=t.section_ordinal
  group by x.version_id, x.ordinal, x.place, x.body, t.bucket_id, t.name, t.record_id, t.version_number, t.apart),
 numbered as (select h.*, (row_number() over (order by h.apart desc, h.best) - 1)::integer as idx from hit_sections h),
 -- Each section's part as returned, and its text again with the question's words marked.
 parts as (
  select n.*, x.part, case when p_explain and numnode(q)>0 then ts_headline('english'::regconfig, x.part->>'text', q,
    'HighlightAll=true, StartSel='||chr(57344)||', StopSel='||chr(57345)) end as marked
  from numbered n cross join lateral (select file_search.section_part(n.body, n.place, n.hit_bodies, section_cap) as part) x),
 hit as (
  select t.chunk_id, t.apart, t.score, jsonb_build_object(
     'bucket', t.bucket_id, 'file', t.name, 'place', t.place,
     'snippet', case when 'words'=any(t.found) then ts_headline('english'::regconfig, t.body, q, 'MaxFragments=1,MaxWords=40,MinWords=15') else left(t.body, 300) end,
     'found', to_jsonb(t.found), 'fusion_score', round(t.score::numeric, 6), 'ranks', t.ranks, 'chunk_id', t.chunk_id,
     'similarity', round(t.similarity::numeric, 4), 'graph_weight', round(t.graph_weight::numeric, 4),
     'section', p.idx)
     -- A record's hit names the record and the version found.
     || case when t.record_id is not null then jsonb_build_object('record_id', t.record_id, 'version_number', t.version_number) else '{}'::jsonb end
     -- A row's hit names the row.
     || case when t.row_key is not null then jsonb_build_object('row', jsonb_build_object('source', t.row_source, 'object', t.row_object,
      'key', t.row_key)) else '{}'::jsonb end
     -- An explained search gives where the hit's chunk falls in its section's text, in characters
     -- from 0, its spaces matched as any run of spaces; null where the section's part leaves it out.
     || case when p_explain then jsonb_build_object('chunk', case when c.at>0 then jsonb_build_object('start', c.at-1, 'end', c.upto-1) end) else '{}'::jsonb end
     -- A hit the graph found names the entities and relations behind it that its run's walk reached.
     || case when 'graph'=any(t.found) then jsonb_build_object(
      -- Each name and type as the hit's own chunk spells it.
      'entities', coalesce((select jsonb_agg(jsonb_build_object('entity_id', s.entity_id, 'name', s.name, 'type', s.entity_type, 'steps', r.step, 'description', s.description)
        order by r.step, s.name) from reached r
        join file_search.entity_source s on s.entity_id=r.entity_id and s.chunk_id=t.chunk_id where r.apart=t.apart), '[]'::jsonb),
      'relations', coalesce((select jsonb_agg(jsonb_build_object('source', a.name, 'target', b.name, 'keywords', to_jsonb(s.keywords),
         'steps', w.step, 'description', s.description) order by w.step, a.name, b.name)
        from walked w join file_search.relation l on l.relation_id=w.relation_id
        join file_search.relation_source s on s.relation_id=w.relation_id and s.chunk_id=t.chunk_id
        join file_search.entity_source a on a.entity_id=l.source_id and a.chunk_id=t.chunk_id
        join file_search.entity_source b on b.entity_id=l.target_id and b.chunk_id=t.chunk_id
        where w.apart=t.apart), '[]'::jsonb))
      else '{}'::jsonb end as body
  from top t left join parts p on p.version_id=t.version_id and p.ordinal=t.section_ordinal
  cross join lateral (select case when p_explain then regexp_replace(regexp_replace(t.body, '([^[:alnum:][:space:]])', '\\\1', 'g'), '[[:space:]]+', '[[:space:]]+', 'g') end as pattern) r
  cross join lateral (select regexp_instr(p.part->>'text', r.pattern) as at, regexp_instr(p.part->>'text', r.pattern, 1, 1, 1) as upto) c)
 select jsonb_build_object(
  'hits', coalesce((select jsonb_agg(h.body order by h.score desc, h.chunk_id) from hit h where not h.apart), '[]'::jsonb),
  'reference_hits', coalesce((select jsonb_agg(h.body order by h.score desc, h.chunk_id) from hit h where h.apart), '[]'::jsonb),
  'sections', coalesce((select jsonb_agg(jsonb_build_object(
     'bucket', p.bucket_id, 'file', p.name, 'place', p.place)
     || case when p.record_id is not null then jsonb_build_object('record_id', p.record_id, 'version_number', p.version_number) else '{}'::jsonb end
     || p.part || case when p_explain then jsonb_build_object('marked', p.marked) else '{}'::jsonb end
     order by p.idx) from parts p), '[]'::jsonb),
  'stages', jsonb_build_object(
     'words', (select count(*) from by_words),
     'meaning', (select count(*) from by_meaning),
     'graph', (select count(*) from by_graph),
     -- Each seed's name and type as the earliest chunk its run searched spells it, the reference
     -- run's first.
     'graph_seeds', coalesce((select jsonb_agg(jsonb_build_object('entity_id', x.entity_id, 'name', n.name, 'type', n.entity_type, 'similarity', round(x.similarity::numeric, 4))
        order by x.apart desc, x.similarity desc, n.name) from seed x
        cross join lateral (select s.name, s.entity_type from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
         where s.entity_id=x.entity_id and not c.superseded and not c.withheld
          and case when x.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end
         order by s.saved_at, s.chunk_id limit 1) n), '[]'::jsonb),
     -- Each relation the walk took, from the entity it was walked from to the one it reached, at the
     -- step of its strongest path, the reference run's first. Its names and keywords are as the
     -- earliest chunk its run searched that holds the relation spells them.
     'graph_walk', coalesce((select jsonb_agg(jsonb_build_object('from', w.from_id, 'from_name', n.from_name, 'relation', w.relation_id,
        'keywords', to_jsonb(n.keywords), 'to', w.to_id, 'to_name', n.to_name, 'step', w.step, 'weight', round(w.weight::numeric, 4))
        order by w.apart desc, w.step, w.weight desc, n.from_name, n.to_name) from walked w
        cross join lateral (select a.name as from_name, b.name as to_name, s.keywords from file_search.relation_source s
         join file_search.chunk c on c.chunk_id=s.chunk_id and not c.superseded and not c.withheld
          and case when w.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end
         join file_search.entity_source a on a.entity_id=w.from_id and a.chunk_id=s.chunk_id
         join file_search.entity_source b on b.entity_id=w.to_id and b.chunk_id=s.chunk_id
         where s.relation_id=w.relation_id order by s.saved_at, s.chunk_id limit 1) n), '[]'::jsonb),
     'suppressed', (select count(*) from near where similarity<meaning_floor),
     'fused', (select count(*) from fused),
     'returned', (select count(*) from top),
     'floor', case when meaning_floor>0 then meaning_floor end,
     'awaiting_text', (select count(*) from visible where state='waiting'),
     'failed_text', (select count(*) from visible where state='failed'),
     'unsupported', (select count(*) from visible where state='unsupported'),
     'no_text', (select count(*) from visible where state='no_text'),
     -- The files this user can open that search cannot read, newest first, each with its reason.
     'unreadable', coalesce((select jsonb_agg(jsonb_build_object('bucket', u.bucket_id, 'file', u.name, 'state', u.state, 'error', u.error)
        order by u.finished_at desc nulls last, u.name)
       from (select s.bucket_id, s.name, s.state, f.error, f.finished_at from visible s
        join file_search.file_version f on f.version_id=s.version_id
        where s.state in ('unsupported','no_text','failed')
        order by f.finished_at desc nulls last, s.name limit 20) u), '[]'::jsonb),
     -- Each count of what waits reads only what waits, through an index that holds nothing else, and stops at
     -- count_cap; at_least names the counts that stopped.
     'awaiting_vector', (select count(*) from (select 1 from ready r cross join lateral (select 1 from file_search.chunk c
       where c.version_id=r.version_id and c.state='waiting' and not c.superseded and not c.withheld) c limit count_cap) x),
     'failed_vector', (select count(*) from (select 1 from ready r cross join lateral (select 1 from file_search.chunk c
       where c.version_id=r.version_id and c.state='failed' and not c.superseded and not c.withheld) c limit count_cap) x),
     -- Files' chunks not yet read for the graph, without those an open batch holds or whose read failed 3
     -- times, then those failed, with their reasons, and entities still waiting for a vector.
     'awaiting_extraction', (select count(*) from (select 1 from ready r cross join lateral (select c.chunk_id from file_search.chunk c
       where c.version_id=r.version_id and not c.graph_read and not c.superseded and not c.withheld) c
       where r.is_file and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
        and c.chunk_id not in (select file_search.graph_held_chunks()) limit count_cap) x),
     'failed_extraction', (select count(*) from (select 1 from file_search.chunk_extraction_attempt t join file_search.chunk c on c.chunk_id=t.chunk_id
       where t.state='failed' and not c.graph_read and c.version_id in (select version_id from ready) and not c.superseded and not c.withheld
       limit count_cap) x),
     'failed_extraction_parts', coalesce((select jsonb_agg(jsonb_build_object('bucket', u.bucket_id, 'file', u.name, 'place', u.place, 'error', u.error)
        order by u.bucket_id, u.name, u.place)
       from (select s.bucket_id, s.name, c.place, t.error from file_search.chunk_extraction_attempt t join file_search.chunk c on c.chunk_id=t.chunk_id
        join visible s on s.version_id=c.version_id and s.state='extracted'
        where t.state='failed' and not c.graph_read and not c.superseded and not c.withheld
        order by s.bucket_id, s.name, c.place limit 20) u), '[]'::jsonb),
     'awaiting_entity_vector', (select count(*) from (select 1 from file_search.entity e where e.state='waiting'
       and exists (select 1 from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
        where s.entity_id=e.entity_id and not c.superseded and not c.withheld and c.version_id in (select version_id from ready))
       limit count_cap) x),
     'failed_worker_runs', file_search.failed_worker_runs(),
     -- The newest 5 runs that went wrong, with the files each claimed that this user can open.
     -- in_flight marks a file with a claim and no outcome: the run stopped while it was at that file.
     'worker_problems', coalesce((select jsonb_agg(jsonb_build_object(
        'job', p.job, 'called_at', p.called_at, 'answered_at', p.answered_at, 'status', p.status, 'problem', p.problem,
        'files', coalesce((select jsonb_agg(jsonb_build_object('bucket', f.bucket_id, 'file', f.name, 'in_flight', f.in_flight)
           order by f.bucket_id, f.name)
          from (select o.bucket_id, o.name, bool_or(k.recorded_at is null) as in_flight
           from file_search.worker_claim k join storage.objects o on o.id=k.object_id
           where k.call_id=p.call_id and (p_bucket is null or o.bucket_id=p_bucket)
           group by o.bucket_id, o.name) f), '[]'::jsonb))
        order by p.answered_at desc, p.call_id desc)
       from (select * from file_search.worker_problems() w order by w.answered_at desc, w.call_id desc limit 5) p), '[]'::jsonb)),
  'degraded', case when v is null then 'The semantic search did not run: no question vector was given.' end)
 into result;
 result:=jsonb_set(result, '{stages,at_least}', coalesce((select jsonb_agg(e.k order by e.k) from jsonb_each(result->'stages') e(k, n)
  where e.k in ('awaiting_vector','failed_vector','awaiting_extraction','failed_extraction','awaiting_entity_vector') and e.n=to_jsonb(count_cap)), '[]'::jsonb));
 if p_explain then
  e_started:=clock_timestamp();
  -- Every hit's sentences in one read, since each read checks again which files the user may open.
  select coalesce(jsonb_object_agg(x.chunk_id, x.found), '{}'), coalesce(sum(x.waiting), 0) into e_found, e_waiting from (
   select s.chunk_id, count(*) filter (where s.state='waiting') as waiting,
    coalesce(jsonb_agg(jsonb_build_object(
      'pattern', regexp_replace(regexp_replace(s.body, '([^[:alnum:][:space:]])', '\\\1', 'g'), '[[:space:]]+', '[[:space:]]+', 'g'),
      'similarity', round(greatest(0, least(1, 1-(s.embedding operator(extensions.<=>) v)))::numeric, 4)) order by s.ordinal)
     filter (where s.state='embedded' and v is not null), '[]') as found
   from file_search.chunk_sentence s
   where s.chunk_id=any(array(select (h->>'chunk_id')::uuid from jsonb_array_elements((result->'hits')||(result->'reference_hits')) h))
   group by s.chunk_id) x;
  foreach e_list in array array['hits','reference_hits'] loop
   for e_at in 0..jsonb_array_length(result->e_list)-1 loop
    e_hit:=result->e_list->e_at;
    continue when jsonb_typeof(e_hit->'chunk')<>'object';
    -- Each sentence placed in order from the chunk's start, its spaces matched as any run of spaces.
    e_text:=result->'sections'->((e_hit->>'section')::integer)->>'text';
    e_pos:=(e_hit->'chunk'->>'start')::integer+1; e_upto:=(e_hit->'chunk'->>'end')::integer+1; e_sentences:='[]';
    for e_row in select x->>'pattern' as pattern, x->'similarity' as similarity from jsonb_array_elements(coalesce(e_found->(e_hit->>'chunk_id'), '[]')) x loop
     e_a:=regexp_instr(e_text, e_row.pattern, e_pos);
     continue when e_a=0 or e_a>=e_upto;
     e_b:=regexp_instr(e_text, e_row.pattern, e_pos, 1, 1);
     e_sentences:=e_sentences||jsonb_build_object('start', e_a-1, 'end', e_b-1, 'similarity', e_row.similarity);
     e_pos:=e_b;
    end loop;
    result:=jsonb_set(result, array[e_list, e_at::text, 'sentences'], e_sentences);
   end loop;
  end loop;
  result:=jsonb_set(result, '{stages,awaiting_sentence_vector}', to_jsonb(e_waiting))
   || jsonb_build_object('explain_ms', round(extract(epoch from clock_timestamp()-e_started)*1000));
 end if;
 return jsonb_set(jsonb_set(result, '{hits}', coalesce((select jsonb_agg(h - 'chunk_id' order by n) from jsonb_array_elements(result->'hits') with ordinality e(h, n)), '[]'::jsonb)),
  '{reference_hits}', coalesce((select jsonb_agg(h - 'chunk_id' order by n) from jsonb_array_elements(result->'reference_hits') with ordinality e(h, n)), '[]'::jsonb));
end $$;
revoke all on function file_search.search(text,real[],text,integer,boolean) from public, anon;
grant execute on function file_search.search(text,real[],text,integer,boolean) to authenticated;

insert into file_search.schema_upgrade(id) values ('0020-search-by-index') on conflict (id) do nothing;
