-- 0023-search-as-owner
-- base: new
-- redeploy: none

select '[1]'::extensions.vector;

set check_function_bodies=off;
create or replace function file_search.readable_versions(p_versions uuid[]) returns setof uuid
language sql stable security definer set search_path=pg_catalog as $$
 select v.version_id from file_search.file_version v join storage.objects o on o.id=v.object_id
 where v.version_id=any(p_versions)
  and (o.bucket_id in (select fabrik_storage.usable_buckets('read'))
   or (o.owner_id=auth.uid()::text and not exists (select 1 from fabrik.scope s where s.code=o.bucket_id)))
 union all
 select v.version_id from file_search.file_version v
 where v.version_id=any(p_versions) and v.record_id in (select file_search.readable_records())
$$;
revoke all on function file_search.readable_versions(uuid[]) from public, anon, authenticated;

create or replace function file_search.word_matches(p_query tsquery, p_versions uuid[])
returns table(chunk_id uuid, version_id uuid, score real)
language plpgsql stable security definer set search_path=pg_catalog set enable_seqscan=off as $$
declare allowed uuid[]; n integer;
begin
 allowed:=array(select file_search.readable_versions(p_versions));
 if cardinality(allowed)=0 then return; end if;
 select count(*) into n from (select 1 from file_search.chunk c where c.version_id=any(allowed) limit 5001) x;
 if n<=5000 then
  return query select c.chunk_id, c.version_id, ts_rank_cd(c.words, p_query) from file_search.chunk c
   where c.version_id=any(allowed) and c.words @@ p_query and not c.superseded and not c.withheld;
 else
  return query select c.chunk_id, c.version_id, ts_rank_cd(c.words, p_query) from file_search.chunk c
   where c.words @@ p_query and not c.superseded and not c.withheld
    and (c.version_id in (select unnest(allowed))) is true;
 end if;
end $$;
revoke all on function file_search.word_matches(tsquery,uuid[]) from public, anon;
grant execute on function file_search.word_matches(tsquery,uuid[]) to authenticated;

create or replace function file_search.nearest_parts(p_vector extensions.vector, p_versions uuid[], p_limit integer)
returns table(chunk_id uuid, distance double precision)
rows 50 language plpgsql stable security definer set search_path=pg_catalog
 set hnsw.ef_search=100 set hnsw.iterative_scan=relaxed_order set hnsw.max_scan_tuples=20000 as $$
declare allowed uuid[]; n integer;
begin
 if p_vector is null then return; end if;
 allowed:=array(select file_search.readable_versions(p_versions));
 if cardinality(allowed)=0 then return; end if;
 select count(*) into n from (select 1 from file_search.chunk c where c.version_id=any(allowed) limit 5001) x;
 if n<=5000 then
  return query select c.chunk_id, c.embedding operator(extensions.<=>) p_vector from file_search.chunk c
   where c.version_id=any(allowed) and c.embedding is not null and not c.superseded and not c.withheld
   order by c.embedding operator(extensions.<=>) p_vector, c.chunk_id limit p_limit;
 else
  return query select c.chunk_id, c.embedding operator(extensions.<=>) p_vector from file_search.chunk c
   where c.embedding is not null and not c.superseded and not c.withheld
    and (c.version_id in (select unnest(allowed))) is true
   order by (c.embedding::extensions.halfvec(384)) operator(extensions.<=>) (p_vector::extensions.halfvec(384)) limit p_limit;
 end if;
end $$;
revoke all on function file_search.nearest_parts(extensions.vector,uuid[],integer) from public, anon;
grant execute on function file_search.nearest_parts(extensions.vector,uuid[],integer) to authenticated;

create or replace function file_search.nearest_entities(p_vector extensions.vector, p_versions uuid[], p_limit integer)
returns table(entity_id uuid, distance double precision)
rows 10 language plpgsql stable security definer set search_path=pg_catalog
 set hnsw.ef_search=100 set hnsw.iterative_scan=relaxed_order set hnsw.max_scan_tuples=5000 as $$
declare allowed uuid[]; objects uuid[]; n integer;
begin
 if p_vector is null then return; end if;
 allowed:=array(select file_search.readable_versions(p_versions));
 if cardinality(allowed)=0 then return; end if;
 select count(*) into n from (select 1 from file_search.chunk c where c.version_id=any(allowed) limit 5001) x;
 if n<=5000 then
  return query select e.entity_id, e.embedding operator(extensions.<=>) p_vector from file_search.entity e
   where e.embedding is not null and e.entity_id in (select s.entity_id from file_search.chunk c
    join file_search.entity_source s on s.chunk_id=c.chunk_id
    where c.version_id=any(allowed) and not c.superseded and not c.withheld)
   order by e.embedding operator(extensions.<=>) p_vector, e.entity_id limit p_limit;
 else
  objects:=array(select v.object_id from file_search.file_version v where v.version_id=any(allowed));
  return query select e.entity_id, e.embedding operator(extensions.<=>) p_vector from file_search.entity e
   where e.embedding is not null
    and (exists (select 1 from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
     where s.entity_id=e.entity_id and (s.object_id in (select unnest(objects))) is true and not c.superseded and not c.withheld
      and (c.version_id in (select unnest(allowed))) is true offset 0)) is true
   order by (e.embedding::extensions.halfvec(384)) operator(extensions.<=>) (p_vector::extensions.halfvec(384)) limit p_limit;
 end if;
end $$;
revoke all on function file_search.nearest_entities(extensions.vector,uuid[],integer) from public, anon;
grant execute on function file_search.nearest_entities(extensions.vector,uuid[],integer) to authenticated;

create or replace function file_search.waiting_entities(p_versions uuid[], p_cap integer)
returns table(found integer, stopped boolean)
rows 1 language sql stable security definer set search_path=pg_catalog as $$
 with allowed as materialized (select v.version_id, v.object_id from file_search.file_version v
  where v.version_id in (select file_search.readable_versions(p_versions))),
 looked as (select e.entity_id from file_search.entity e where e.state='waiting' and exists (select 1 from allowed)
  order by e.last_attempt_at limit 10000),
 hit as (select 1 from looked e where exists (select 1 from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
   where s.entity_id=e.entity_id and (s.object_id in (select a.object_id from allowed a)) is true and not c.superseded and not c.withheld
    and (c.version_id in (select a.version_id from allowed a)) is true)
  limit p_cap)
 select (select count(*) from hit)::integer, (select count(*) from hit)>=p_cap or (select count(*) from looked)>=10000
$$;
revoke all on function file_search.waiting_entities(uuid[],integer) from public, anon;
grant execute on function file_search.waiting_entities(uuid[],integer) to authenticated;
reset check_function_bodies;

create or replace function file_search.search(p_query text, p_embedding real[] default null,
 p_bucket text default null, p_limit integer default 10, p_explain boolean default false) returns jsonb
language plpgsql stable security invoker set search_path=pg_catalog
 set hnsw.ef_search=100 set hnsw.iterative_scan=relaxed_order as $$
declare q tsquery; word text; wq tsquery; v extensions.vector; vh extensions.halfvec; result jsonb; e_started timestamptz; e_list text; e_at integer; e_hit jsonb; e_text text;
 e_pos integer; e_upto integer; e_a integer; e_b integer; e_sentences jsonb; e_row record; e_found jsonb; e_waiting bigint; waiting_e jsonb;
 fusion_k constant integer:=60; pool constant integer:=50; meaning_floor constant double precision:=0;
 section_cap constant integer:=8000; seeds constant integer:=10; steps constant integer:=2;
 count_cap constant integer:=100;
begin
 if auth.uid() is null then raise exception 'Sign in to search files' using errcode='42501'; end if;
 if p_query is null or length(btrim(p_query)) not between 1 and 1000 then raise exception 'The question must be 1 through 1000 characters' using errcode='22023'; end if;
 if p_limit is null or p_limit not between 1 and 50 then raise exception 'Limit must be 1 through 50' using errcode='22023'; end if;
 if p_embedding is not null and cardinality(p_embedding)<>384 then raise exception 'A question vector has 384 numbers' using errcode='22023'; end if;
 if p_query ~ '"' or p_query ~ '(^|[[:space:]])-[[:alpha:]]' then q:=websearch_to_tsquery('english'::regconfig, p_query);
 else
  for word in select t from regexp_split_to_table(btrim(p_query), '[[:space:]]+') t loop
   continue when length(to_tsvector('english'::regconfig, word))=0;
   wq:=plainto_tsquery('english'::regconfig, word);
   q:=case when q is null then wq else q || wq end;
  end loop;
  if q is null then q:=plainto_tsquery('english'::regconfig, p_query); end if;
 end if;
 if p_embedding is not null then v:=p_embedding::extensions.vector; vh:=v::extensions.halfvec(384); end if;
 with recursive visible as materialized (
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
 ready as materialized (select version_id, apart, record_id is null as is_file from visible where state='extracted'),
 ready_main as materialized (select version_id from ready where not apart),
 ready_apart as materialized (select version_id from ready where apart),
 by_words as (
  select w.chunk_id, w.apart, w.rank from (
   select m.chunk_id, m.apart, row_number() over (partition by m.apart order by m.score desc, m.chunk_id) as rank
   from (select x.chunk_id, x.score, (x.version_id in (select version_id from ready_apart)) is true as apart
    from file_search.word_matches(q, array(select version_id from ready)) x) m) w
  where w.rank<=pool),
 near as (
  select x.chunk_id, false as apart, 1-x.distance as similarity from file_search.nearest_parts(v, array(select version_id from ready_main), pool) x
  union all
  select x.chunk_id, true, 1-x.distance from file_search.nearest_parts(v, array(select version_id from ready_apart), pool) x),
 by_meaning as (
  select n.chunk_id, n.apart, n.similarity, row_number() over (partition by n.apart order by n.similarity desc, n.chunk_id) as rank
  from near n where n.similarity>=meaning_floor),
 seed as (
  select x.entity_id, false as apart, 1-x.distance as similarity from file_search.nearest_entities(v, array(select version_id from ready_main), seeds) x
  union all
  select x.entity_id, true, 1-x.distance from file_search.nearest_entities(v, array(select version_id from ready_apart), seeds) x),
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
 hit_sections as (
  select x.version_id, x.ordinal, x.place, x.body, t.bucket_id, t.name, t.record_id, t.version_number, t.apart, min(t.pos) as best,
   array_agg(t.body order by t.pos) as hit_bodies
  from top t join file_search.section x on x.version_id=t.version_id and x.ordinal=t.section_ordinal
  group by x.version_id, x.ordinal, x.place, x.body, t.bucket_id, t.name, t.record_id, t.version_number, t.apart),
 numbered as (select h.*, (row_number() over (order by h.apart desc, h.best) - 1)::integer as idx from hit_sections h),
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
     || case when t.record_id is not null then jsonb_build_object('record_id', t.record_id, 'version_number', t.version_number) else '{}'::jsonb end
     || case when t.row_key is not null then jsonb_build_object('row', jsonb_build_object('source', t.row_source, 'object', t.row_object,
      'key', t.row_key)) else '{}'::jsonb end
     || case when p_explain then jsonb_build_object('chunk', case when c.at>0 then jsonb_build_object('start', c.at-1, 'end', c.upto-1) end) else '{}'::jsonb end
     || case when 'graph'=any(t.found) then jsonb_build_object(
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
     'graph_seeds', coalesce((select jsonb_agg(jsonb_build_object('entity_id', x.entity_id, 'name', n.name, 'type', n.entity_type, 'similarity', round(x.similarity::numeric, 4))
        order by x.apart desc, x.similarity desc, n.name) from seed x
        cross join lateral (select s.name, s.entity_type from file_search.entity_source s join file_search.chunk c on c.chunk_id=s.chunk_id
         where s.entity_id=x.entity_id and not c.superseded and not c.withheld
          and case when x.apart then c.version_id in (select version_id from ready_apart) else c.version_id in (select version_id from ready_main) end
         order by s.saved_at, s.chunk_id limit 1) n), '[]'::jsonb),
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
     'unreadable', coalesce((select jsonb_agg(jsonb_build_object('bucket', u.bucket_id, 'file', u.name, 'state', u.state, 'error', u.error)
        order by u.finished_at desc nulls last, u.name)
       from (select s.bucket_id, s.name, s.state, f.error, f.finished_at from visible s
        join file_search.file_version f on f.version_id=s.version_id
        where s.state in ('unsupported','no_text','failed')
        order by f.finished_at desc nulls last, s.name limit 20) u), '[]'::jsonb),
     'awaiting_vector', (select count(*) from (select 1 from ready r cross join lateral (select 1 from file_search.chunk c
       where c.version_id=r.version_id and c.state='waiting' and not c.superseded and not c.withheld) c limit count_cap) x),
     'failed_vector', (select count(*) from (select 1 from ready r cross join lateral (select 1 from file_search.chunk c
       where c.version_id=r.version_id and c.state='failed' and not c.superseded and not c.withheld) c limit count_cap) x),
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
     'awaiting_entity_vector', (select to_jsonb(w) from file_search.waiting_entities(array(select version_id from ready), count_cap) w),
     'failed_worker_runs', file_search.failed_worker_runs(),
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
 waiting_e:=result->'stages'->'awaiting_entity_vector';
 result:=jsonb_set(result, '{stages,awaiting_entity_vector}', waiting_e->'found');
 result:=jsonb_set(result, '{stages,at_least}', coalesce((select jsonb_agg(e.k order by e.k) from jsonb_each(result->'stages') e(k, n)
  where (e.k in ('awaiting_vector','failed_vector','awaiting_extraction','failed_extraction') and e.n=to_jsonb(count_cap))
   or (e.k='awaiting_entity_vector' and (waiting_e->>'stopped')::boolean)), '[]'::jsonb));
 if p_explain then
  e_started:=clock_timestamp();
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

insert into file_search.schema_upgrade(id) values ('0023-search-as-owner') on conflict (id) do nothing;
