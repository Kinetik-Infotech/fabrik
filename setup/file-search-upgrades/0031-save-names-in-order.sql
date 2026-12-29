-- 0031-save-names-in-order
-- base: 70e0645
-- redeploy: none

create or replace function file_search.hold_names(p_reads jsonb, out entities uuid[], out relations uuid[])
language plpgsql volatile set search_path=pg_catalog as $$
declare names text[]; name_keys text[]; types text[]; type_keys text[]; sources uuid[]; targets uuid[]; held integer;
begin
 p_reads:=(select jsonb_agg(r.v order by r.place) from jsonb_array_elements(coalesce(p_reads, '[]')) with ordinality r(v, place)
  where case when jsonb_typeof(r.v->'entities')='array' and jsonb_typeof(r.v->'relations')='array'
   then jsonb_array_length(r.v->'entities')<=100 and jsonb_array_length(r.v->'relations')<=200 else false end);
 select array_agg(n.name order by n.name_key, n.type_key), array_agg(n.name_key order by n.name_key, n.type_key),
  array_agg(n.type order by n.name_key, n.type_key), array_agg(n.type_key order by n.name_key, n.type_key)
 into names, name_keys, types, type_keys
 from (select btrim(min(x->>'name')) as name, file_search.graph_key(x->>'name') as name_key,
   btrim(min(x->>'type')) as type, file_search.graph_key(x->>'type') as type_key
  from jsonb_array_elements(coalesce(p_reads, '[]')) r
  cross join lateral jsonb_array_elements(case jsonb_typeof(r->'entities') when 'array' then r->'entities' else '[]' end) x group by 2, 4) n
 where length(n.name) between 1 and 200 and length(n.type) between 1 and 100 and n.name_key<>'' and n.type_key<>'';
 loop
  begin
   with added as (
    insert into file_search.entity(name, name_key, entity_type, type_key)
    select n.name, n.name_key, n.type, n.type_key
    from unnest(names, name_keys, types, type_keys) with ordinality n(name, name_key, type, type_key, place) order by n.place
    on conflict (name_key, type_key) do nothing returning entity_id)
   select coalesce(array_agg(a.entity_id), '{}') into entities from added a;
   perform 1 from file_search.entity e where (e.name_key, e.type_key) in (select n.name_key, n.type_key from unnest(name_keys, type_keys) n(name_key, type_key))
   order by e.entity_id for key share of e;
   get diagnostics held=row_count;
   exit when held=coalesce(cardinality(names), 0);
   raise exception 'A deletion took a name before it was held' using errcode='FS001';
  exception when sqlstate 'FS001' then null;
  end;
 end loop;
 with named as materialized (
  select distinct r.place, file_search.graph_key(x->>'name') as name_key, e.entity_id
  from jsonb_array_elements(coalesce(p_reads, '[]')) with ordinality r(v, place)
  cross join lateral jsonb_array_elements(case jsonb_typeof(r.v->'entities') when 'array' then r.v->'entities' else '[]' end) x
  join file_search.entity e on e.name_key=file_search.graph_key(x->>'name') and e.type_key=file_search.graph_key(x->>'type')),
 pairs as (
  select distinct on (least(a.entity_id, b.entity_id), greatest(a.entity_id, b.entity_id)) a.entity_id as source_id, b.entity_id as target_id
  from jsonb_array_elements(coalesce(p_reads, '[]')) with ordinality r(v, place)
  cross join lateral jsonb_array_elements(case jsonb_typeof(r.v->'relations') when 'array' then r.v->'relations' else '[]' end) with ordinality x(v, place)
  join named a on a.place=r.place and a.name_key=file_search.graph_key(x.v->>'source')
  join named b on b.place=r.place and b.name_key=file_search.graph_key(x.v->>'target')
  where a.entity_id<>b.entity_id
  order by least(a.entity_id, b.entity_id), greatest(a.entity_id, b.entity_id), r.place, x.place)
 select array_agg(p.source_id order by least(p.source_id, p.target_id), greatest(p.source_id, p.target_id)),
  array_agg(p.target_id order by least(p.source_id, p.target_id), greatest(p.source_id, p.target_id)) into sources, targets from pairs p;
 loop
  begin
   with added as (
    insert into file_search.relation(source_id, target_id)
    select p.source_id, p.target_id from unnest(sources, targets) with ordinality p(source_id, target_id, place) order by p.place
    on conflict (least(source_id, target_id), greatest(source_id, target_id)) do nothing returning relation_id)
   select coalesce(array_agg(a.relation_id), '{}') into relations from added a;
   perform 1 from file_search.relation g where (least(g.source_id, g.target_id), greatest(g.source_id, g.target_id)) in (
    select least(p.source_id, p.target_id), greatest(p.source_id, p.target_id) from unnest(sources, targets) p(source_id, target_id))
   order by g.relation_id for key share of g;
   get diagnostics held=row_count;
   exit when held=coalesce(cardinality(sources), 0);
   raise exception 'A deletion took a relation before it was held' using errcode='FS001';
  exception when sqlstate 'FS001' then null;
  end;
 end loop;
end $$;

create or replace function file_search.save_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb,
 p_saved_by uuid, p_saved_by_name text, p_replace boolean default false) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare c record; e jsonb; r jsonb; ents jsonb:=coalesce(p_entities, '[]'::jsonb); rels jsonb:=coalesce(p_relations, '[]'::jsonb);
 eid uuid; rid uuid; a uuid; b uuid; kw text[]; n_e integer:=0; n_r integer:=0; k text; keys jsonb:='{}'::jsonb; replaced boolean:=false;
begin
 if p_saved_by is null then raise exception 'Name who saved the extraction' using errcode='22023'; end if;
 if jsonb_typeof(ents)<>'array' or jsonb_typeof(rels)<>'array' then raise exception 'Entities and relations are each a list' using errcode='22023'; end if;
 if jsonb_array_length(ents)>100 or jsonb_array_length(rels)>200 then
  raise exception 'A chunk takes at most 100 entities and 200 relations' using errcode='22023'; end if;
 select k.chunk_id, k.object_id, k.withheld, v.state as version_state into c from file_search.chunk k join file_search.file_version v on v.version_id=k.version_id
  where k.chunk_id=p_chunk for update of k;
 if c.chunk_id is null or c.object_id is null or c.version_state in ('retired','purged') then raise exception 'No such chunk' using errcode='22023'; end if;
 if c.withheld then return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk is withheld from the graph'); end if;
 if exists (select 1 from file_search.chunk_extraction where chunk_id=p_chunk) then
  if not coalesce(p_replace, false) then
   return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk''s extraction was saved before');
  end if;
  delete from file_search.entity_source where chunk_id=p_chunk;
  delete from file_search.relation_source where chunk_id=p_chunk;
  delete from file_search.chunk_extraction where chunk_id=p_chunk;
  replaced:=true;
 end if;
 perform file_search.hold_names(jsonb_build_array(jsonb_build_object('entities', ents, 'relations', rels)));
 for e in select jsonb_build_object('name', min(x->>'name'), 'type', min(x->>'type'),
   'description', string_agg(btrim(x->>'description'), ' ' order by o))
  from jsonb_array_elements(ents) with ordinality t(x, o)
  group by file_search.graph_key(x->>'name'), file_search.graph_key(x->>'type') loop
  if length(btrim(coalesce(e->>'name', ''))) not between 1 and 200 or length(btrim(coalesce(e->>'type', ''))) not between 1 and 100
   or file_search.graph_key(e->>'name')='' or file_search.graph_key(e->>'type')='' then
   raise exception 'Each entity has a name of 1 to 200 characters and a type of 1 to 100' using errcode='22023'; end if;
  if length(btrim(coalesce(e->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each entity has a description of 1 to 2,000 characters: %', e->>'name' using errcode='22023'; end if;
  loop
   insert into file_search.entity(name, name_key, entity_type, type_key)
   values (btrim(e->>'name'), file_search.graph_key(e->>'name'), btrim(e->>'type'), file_search.graph_key(e->>'type'))
   on conflict (name_key, type_key) do nothing returning entity_id into eid;
   exit when eid is not null;
   select entity_id into eid from file_search.entity
   where name_key=file_search.graph_key(e->>'name') and type_key=file_search.graph_key(e->>'type') for key share;
   exit when eid is not null;
  end loop;
  insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by, saved_by_name)
  values (eid, p_chunk, c.object_id, btrim(e->>'name'), btrim(e->>'type'), btrim(e->>'description'), p_saved_by, p_saved_by_name);
  k:=file_search.graph_key(e->>'name');
  if keys ? k then raise exception 'Two entities in this chunk share the name "%": give each a different name', e->>'name' using errcode='22023'; end if;
  keys:=keys||jsonb_build_object(k, eid);
  n_e:=n_e+1;
 end loop;
 for r in select x from jsonb_array_elements(rels) x loop
  a:=(keys->>file_search.graph_key(r->>'source'))::uuid;
  b:=(keys->>file_search.graph_key(r->>'target'))::uuid;
  if a is null or b is null then
   raise exception 'A relation names an entity this chunk does not: % to %', r->>'source', r->>'target' using errcode='22023'; end if;
  if a=b then raise exception 'A relation joins two different entities: %', r->>'source' using errcode='22023'; end if;
  if length(btrim(coalesce(r->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each relation has a description of 1 to 2,000 characters: % to %', r->>'source', r->>'target' using errcode='22023'; end if;
  select coalesce(array_agg(distinct lower(btrim(w))) filter (where btrim(w)<>''), '{}') into kw
  from jsonb_array_elements_text(case jsonb_typeof(r->'keywords') when 'array' then r->'keywords'
   when 'string' then to_jsonb(string_to_array(r->>'keywords', ',')) else '[]'::jsonb end) w;
  loop
   select relation_id into rid from file_search.relation
   where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b) for key share;
   exit when rid is not null;
   insert into file_search.relation(source_id, target_id) values (a, b)
   on conflict (least(source_id, target_id), greatest(source_id, target_id)) do nothing returning relation_id into rid;
   exit when rid is not null;
  end loop;
  insert into file_search.relation_source(relation_id, chunk_id, object_id, keywords, description, saved_by, saved_by_name)
  values (rid, p_chunk, c.object_id, kw, btrim(r->>'description'), p_saved_by, p_saved_by_name)
  on conflict (relation_id, chunk_id) do update set keywords=(select array_agg(distinct w order by w) from unnest(relation_source.keywords||excluded.keywords) w),
   description=left(relation_source.description||' '||excluded.description, 2000);
  n_r:=n_r+1;
 end loop;
 insert into file_search.chunk_extraction(chunk_id, object_id, entities, relations, saved_by, saved_by_name)
 values (p_chunk, c.object_id, n_e, n_r, p_saved_by, p_saved_by_name);
 if replaced then perform file_search.delete_unsupported(); end if;
 return jsonb_build_object('chunk_id', p_chunk, 'saved', true, 'entities', n_e, 'relations', n_r,
  'replaced', coalesce(p_replace, false));
end $$;

create or replace function file_search.add_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb,
 p_saved_by uuid, p_saved_by_name text) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare c record; e jsonb; r jsonb; ents jsonb:=coalesce(p_entities, '[]'::jsonb); rels jsonb:=coalesce(p_relations, '[]'::jsonb);
 eid uuid; rid uuid; a uuid; b uuid; kw text[]; n_e integer:=0; n_r integer:=0; k text; keys jsonb:='{}'::jsonb; given jsonb:='{}'::jsonb;
 n integer; held_e integer; held_r integer;
begin
 if p_saved_by is null then raise exception 'Name who saved the extraction' using errcode='22023'; end if;
 if jsonb_typeof(ents)<>'array' or jsonb_typeof(rels)<>'array' then raise exception 'Entities and relations are each a list' using errcode='22023'; end if;
 if jsonb_array_length(ents)>100 or jsonb_array_length(rels)>200 then
  raise exception 'A chunk takes at most 100 entities and 200 relations' using errcode='22023'; end if;
 select k.chunk_id, k.object_id, k.withheld, v.state as version_state into c from file_search.chunk k join file_search.file_version v on v.version_id=k.version_id
  where k.chunk_id=p_chunk for update of k;
 if c.chunk_id is null or c.object_id is null or c.version_state in ('retired','purged') then raise exception 'No such chunk' using errcode='22023'; end if;
 if c.withheld then return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk is withheld from the graph'); end if;
 if not exists (select 1 from file_search.chunk_extraction where chunk_id=p_chunk) then
  raise exception 'This chunk is not read yet: save its extraction first' using errcode='22023'; end if;
 select coalesce(jsonb_object_agg(x.k, x.entity_id), '{}'::jsonb) into keys from (
  select distinct on (file_search.graph_key(s.name)) file_search.graph_key(s.name) as k, s.entity_id
  from file_search.entity_source s where s.chunk_id=p_chunk order by file_search.graph_key(s.name), s.saved_at, s.entity_id) x;
 perform file_search.hold_names(jsonb_build_array(jsonb_build_object('relations', rels, 'entities', ents||(
  select coalesce(jsonb_agg(jsonb_build_object('name', n.name, 'type', n.entity_type)), '[]'::jsonb)
  from jsonb_each_text(keys) h join file_search.entity n on n.entity_id=h.value::uuid
  where h.key in (select file_search.graph_key(x->>w) from jsonb_array_elements(rels) x, unnest(array['source','target']) w)
   and h.key not in (select file_search.graph_key(x->>'name') from jsonb_array_elements(ents) x)))));
 for e in select jsonb_build_object('name', min(x->>'name'), 'type', min(x->>'type'),
   'description', string_agg(btrim(x->>'description'), ' ' order by o))
  from jsonb_array_elements(ents) with ordinality t(x, o)
  group by file_search.graph_key(x->>'name'), file_search.graph_key(x->>'type') loop
  if length(btrim(coalesce(e->>'name', ''))) not between 1 and 200 or length(btrim(coalesce(e->>'type', ''))) not between 1 and 100
   or file_search.graph_key(e->>'name')='' or file_search.graph_key(e->>'type')='' then
   raise exception 'Each entity has a name of 1 to 200 characters and a type of 1 to 100' using errcode='22023'; end if;
  if length(btrim(coalesce(e->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each entity has a description of 1 to 2,000 characters: %', e->>'name' using errcode='22023'; end if;
  k:=file_search.graph_key(e->>'name');
  if given ? k then raise exception 'Two entities in this chunk share the name "%": give each a different name', e->>'name' using errcode='22023'; end if;
  loop
   insert into file_search.entity(name, name_key, entity_type, type_key)
   values (btrim(e->>'name'), k, btrim(e->>'type'), file_search.graph_key(e->>'type'))
   on conflict (name_key, type_key) do nothing returning entity_id into eid;
   exit when eid is not null;
   select entity_id into eid from file_search.entity where name_key=k and type_key=file_search.graph_key(e->>'type') for key share;
   exit when eid is not null;
  end loop;
  insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by, saved_by_name)
  values (eid, p_chunk, c.object_id, btrim(e->>'name'), btrim(e->>'type'), btrim(e->>'description'), p_saved_by, p_saved_by_name)
  on conflict (entity_id, chunk_id) do nothing;
  get diagnostics n=row_count;
  n_e:=n_e+n;
  given:=given||jsonb_build_object(k, eid);
 end loop;
 keys:=keys||given;
 for r in select x from jsonb_array_elements(rels) x loop
  a:=(keys->>file_search.graph_key(r->>'source'))::uuid;
  b:=(keys->>file_search.graph_key(r->>'target'))::uuid;
  if a is null or b is null then
   raise exception 'A relation names an entity this chunk does not: % to %', r->>'source', r->>'target' using errcode='22023'; end if;
  if a=b then raise exception 'A relation joins two different entities: %', r->>'source' using errcode='22023'; end if;
  if length(btrim(coalesce(r->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each relation has a description of 1 to 2,000 characters: % to %', r->>'source', r->>'target' using errcode='22023'; end if;
  select coalesce(array_agg(distinct lower(btrim(w))) filter (where btrim(w)<>''), '{}') into kw
  from jsonb_array_elements_text(case jsonb_typeof(r->'keywords') when 'array' then r->'keywords'
   when 'string' then to_jsonb(string_to_array(r->>'keywords', ',')) else '[]'::jsonb end) w;
  loop
   select relation_id into rid from file_search.relation
   where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b) for key share;
   exit when rid is not null;
   insert into file_search.relation(source_id, target_id) values (a, b)
   on conflict (least(source_id, target_id), greatest(source_id, target_id)) do nothing returning relation_id into rid;
   exit when rid is not null;
  end loop;
  insert into file_search.relation_source(relation_id, chunk_id, object_id, keywords, description, saved_by, saved_by_name)
  values (rid, p_chunk, c.object_id, kw, btrim(r->>'description'), p_saved_by, p_saved_by_name)
  on conflict (relation_id, chunk_id) do nothing;
  get diagnostics n=row_count;
  n_r:=n_r+n;
 end loop;
 select count(*) into held_e from file_search.entity_source where chunk_id=p_chunk;
 select count(*) into held_r from file_search.relation_source where chunk_id=p_chunk;
 update file_search.chunk_extraction set entities=held_e, relations=held_r where chunk_id=p_chunk;
 return jsonb_build_object('chunk_id', p_chunk, 'saved', true, 'added_entities', n_e, 'added_relations', n_r,
  'entities', held_e, 'relations', held_r);
end $$;

create or replace function file_search.delete_unsupported_of(p_entities uuid[], p_relations uuid[]) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer; m integer; ents uuid[]; rels uuid[];
begin
 ents:=array(select e.entity_id from file_search.entity e where e.entity_id=any(p_entities)
  and not exists (select 1 from file_search.entity_source s where s.entity_id=e.entity_id) order by e.entity_id for update skip locked);
 rels:=array(select r.relation_id from file_search.relation r where r.relation_id=any(p_relations)
  and not exists (select 1 from file_search.relation_source s where s.relation_id=r.relation_id) order by r.relation_id for update skip locked);
 delete from file_search.relation r where r.relation_id=any(rels)
  and not exists (select 1 from file_search.relation_source s where s.relation_id=r.relation_id);
 get diagnostics n=row_count;
 delete from file_search.entity e where e.entity_id=any(ents)
  and not exists (select 1 from file_search.entity_source s where s.entity_id=e.entity_id)
  and not exists (select 1 from file_search.relation r where r.source_id=e.entity_id)
  and not exists (select 1 from file_search.relation r where r.target_id=e.entity_id);
 get diagnostics m=row_count;
 return n+m;
end $$;

create or replace function file_search.delete_unsupported() returns integer
language plpgsql volatile set search_path=pg_catalog as $$
begin
 return file_search.delete_unsupported_of(
  array(select e.entity_id from file_search.entity e where not exists (select 1 from file_search.entity_source s where s.entity_id=e.entity_id)),
  array(select r.relation_id from file_search.relation r where not exists (select 1 from file_search.relation_source s where s.relation_id=r.relation_id)));
end $$;

create or replace function file_search.purge(p_object_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 if exists(select 1 from storage.objects where id=p_object_id) then
  raise exception 'Delete the file from its bucket first' using errcode='55000';
 end if;
 perform 1 from file_search.chunk c where c.object_id=p_object_id order by c.chunk_id for update;
 delete from file_search.chunk where object_id=p_object_id;
 get diagnostics n=row_count;
 perform file_search.delete_unsupported();
 delete from file_search.section where object_id=p_object_id;
 update file_search.file_version set state='purged', finished_at=clock_timestamp(),
  error='Its text and embeddings were deleted on request'
 where object_id=p_object_id and state<>'purged';
 return n;
end $$;

create or replace function file_search.purge_record(p_record_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 perform 1 from file_search.file_version v where v.record_id=p_record_id
 order by v.queued_at<(select max(n.queued_at) from file_search.file_version n where n.record_id=p_record_id), v.version_id for update;
 perform 1 from file_search.chunk c where c.record_id=p_record_id order by c.chunk_id for update;
 delete from file_search.chunk where record_id=p_record_id;
 get diagnostics n=row_count;
 perform file_search.delete_unsupported();
 delete from file_search.section where record_id=p_record_id;
 update file_search.file_version set state='purged', finished_at=clock_timestamp(), body=null, name='Deleted',
  error='The record was deleted, with its text and embeddings'
 where record_id=p_record_id;
 return n;
end $$;

create or replace function file_search.requeue_stale(p_chunker smallint) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare cur smallint:=file_search.current_chunker(); v uuid[];
begin
 if p_chunker is null or p_chunker<cur or not pg_try_advisory_xact_lock(hashtext('file_search.requeue_stale')) then return 0; end if;
 select coalesce(array_agg(f.version_id), '{}') into v from file_search.file_version f
 join storage.objects o on o.id=f.object_id and f.content_tag=coalesce(o.metadata->>'eTag', o.updated_at::text)
 where f.state='extracted' and f.chunker<cur
  and (exists(select 1 from file_search.chunk c where c.version_id=f.version_id and c.body like '%<!-- wa:%')
   or exists(select 1 from file_search.section s where s.version_id=f.version_id
    and s.body ~ '(^|\n)## \d{4}-\d{2}-\d{2}[ \t]*\n.*\n## \d{4}-\d{2}-\d{2}[ \t]*(\n|$)'));
 v:=array(select f.version_id from file_search.file_version f where f.version_id=any(v) and f.state='extracted' order by f.version_id for update);
 perform 1 from file_search.chunk c where c.version_id=any(v) order by c.chunk_id for update;
 delete from file_search.chunk where version_id=any(v);
 delete from file_search.section where version_id=any(v);
 if cardinality(v)>0 then perform file_search.delete_unsupported(); end if;
 update file_search.file_version set state='waiting', chunker=cur, attempts=0, last_attempt_at=null, error=null, finished_at=null
 where version_id=any(v);
 update file_search.file_version set chunker=cur where state='extracted' and chunker<cur;
 return cardinality(v);
end $$;

create or replace function file_search.retire_chunks(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 perform 1 from file_search.chunk c where c.version_id=p_version_id and c.state='waiting' order by c.chunk_id for update;
 update file_search.chunk_sentence s set state='retired' from file_search.chunk c
 where c.version_id=p_version_id and s.chunk_id=c.chunk_id and s.state='waiting';
 update file_search.chunk set state='retired' where version_id=p_version_id and state='waiting';
 get diagnostics n=row_count;
 return n;
end $$;

create or replace function file_search.chunks_follow_content(p_object_id uuid, p_content_tag text) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 perform 1 from file_search.chunk c where c.version_id in (select v.version_id from file_search.file_version v where v.object_id=p_object_id)
  and c.state in ('waiting','retired') order by c.chunk_id for update;
 update file_search.chunk_sentence s set state='retired' from file_search.chunk c, file_search.file_version v
 where v.object_id=p_object_id and v.content_tag<>p_content_tag and c.version_id=v.version_id and s.chunk_id=c.chunk_id
  and s.state='waiting';
 update file_search.chunk c set state='retired' from file_search.file_version v
 where v.object_id=p_object_id and v.content_tag<>p_content_tag and c.version_id=v.version_id and c.state='waiting';
 get diagnostics n=row_count;
 update file_search.chunk c set state='waiting' from file_search.file_version v
 where v.object_id=p_object_id and v.content_tag=p_content_tag and v.state not in ('retired','purged')
  and c.version_id=v.version_id and c.state='retired';
 update file_search.chunk_sentence s set state='waiting' from file_search.chunk c, file_search.file_version v
 where v.object_id=p_object_id and v.content_tag=p_content_tag and v.state not in ('retired','purged')
  and c.version_id=v.version_id and s.chunk_id=c.chunk_id and s.state='retired';
 return n;
end $$;

create or replace function file_search.drop_replaced(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; older uuid[]; ents uuid[]; rels uuid[]; n integer;
begin
 select * into f from file_search.file_version where version_id=p_version_id;
 if f.version_id is null or f.state not in ('extracted','no_text','unsupported') then return 0; end if;
 if f.object_id is not null and starts_with(f.name, 'sources/') and lower(f.name) like '%.parquet' then return 0; end if;
 if f.object_id is not null and not exists(select 1 from storage.objects o
  where o.id=f.object_id and coalesce(o.metadata->>'eTag', o.updated_at::text)=f.content_tag) then return 0; end if;
 if f.state='extracted' and not exists(select 1 from file_search.chunk c where c.version_id=f.version_id) then
  delete from file_search.section where version_id=f.version_id;
  update file_search.file_version set state='waiting', attempts=0, last_attempt_at=null, error=null, finished_at=null
  where version_id=f.version_id and state='extracted';
  return 0;
 end if;
 if f.object_id is not null then
  older:=array(select v.version_id from file_search.file_version v
   where v.object_id=f.object_id and v.queued_at<f.queued_at and v.state<>'purged' order by v.version_id for update);
 else
  older:=array(select v.version_id from file_search.file_version v
   where v.record_id=f.record_id and v.queued_at<f.queued_at and v.state<>'purged' order by v.version_id for update);
 end if;
 if cardinality(older)=0 then return 0; end if;
 perform 1 from file_search.chunk c where c.version_id=any(older) order by c.chunk_id for update;
 ents:=array(select distinct s.entity_id from file_search.chunk c join file_search.entity_source s on s.chunk_id=c.chunk_id
  where c.version_id=any(older));
 rels:=array(select distinct s.relation_id from file_search.chunk c join file_search.relation_source s on s.chunk_id=c.chunk_id
  where c.version_id=any(older));
 delete from file_search.chunk where version_id=any(older);
 get diagnostics n=row_count;
 perform file_search.delete_unsupported_of(ents, rels);
 delete from file_search.section where version_id=any(older);
 update file_search.file_version set state='retired', finished_at=clock_timestamp(), body=null,
  error=case when f.object_id is not null then 'A newer content replaced it' else 'A newer version of the record replaced it' end
 where version_id=any(older) and state<>'retired' and queued_at<f.queued_at;
 return n;
end $$;

create or replace function file_search.close_graph_batch(p_batch uuid, p_results jsonb, p_usage jsonb,
 p_saved_by uuid, p_saved_by_name text) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare b file_search.graph_batch; held record; r jsonb; ch uuid; res jsonb; t jsonb; n_saved integer:=0; n_failed integer:=0; n_skipped integer:=0; n_retried integer:=0; n_dropped integer:=0; seen uuid[]:='{}';
begin
 if p_saved_by is null then raise exception 'Name who saved the extraction' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_results, 'null'))<>'array' then raise exception 'The results are a list' using errcode='22023'; end if;
 select * into b from file_search.graph_batch where batch_id=p_batch for update;
 if b.batch_id is null or b.sent_at is null then raise exception 'No such sent batch' using errcode='22023'; end if;
 if b.closed_at is not null then return jsonb_build_object('batch_id', p_batch, 'closed', false, 'reason', 'The batch was closed before'); end if;
 perform 1 from file_search.chunk c where c.chunk_id=any(b.chunks) order by c.chunk_id for update;
 select * into held from file_search.hold_names((select jsonb_agg(file_search.trim_extraction(y.v->'entities', y.v->'relations') order by y.place)
  from (select distinct on (x.part) x.v, x.place
   from (select r.v, r.place, case when (r.v->>'chunk_id') ~ '^[0-9a-f-]{36}$' then (r.v->>'chunk_id')::uuid end as part
    from jsonb_array_elements(p_results) with ordinality r(v, place)) x
   where x.part=any(b.chunks) order by x.part, x.place) y
  where not (y.v ? 'retry' or y.v ? 'error')));
 for r in select x from jsonb_array_elements(p_results) x loop
  ch:=case when (r->>'chunk_id') ~ '^[0-9a-f-]{36}$' then (r->>'chunk_id')::uuid end;
  continue when ch is null or not ch=any(b.chunks) or ch=any(seen);
  seen:=seen||ch;
  if r ? 'retry' then
   n_retried:=n_retried+1;
   continue;
  end if;
  if r ? 'error' then
   perform file_search.fail_extraction(ch, r->>'error');
   n_failed:=n_failed+1;
   continue;
  end if;
  begin
   t:=file_search.trim_extraction(r->'entities', r->'relations');
   t:=jsonb_set(t, '{dropped}', coalesce(case when jsonb_typeof(r->'dropped')='array' then r->'dropped' end, '[]'::jsonb)||(t->'dropped'));
   res:=file_search.save_extraction(ch, t->'entities', t->'relations', p_saved_by, p_saved_by_name, false);
   if (res->>'saved')::boolean then
    n_saved:=n_saved+1;
    insert into file_search.graph_drop(batch_id, chunk_id, reason, item)
    select p_batch, ch, d->>'reason', d->'item' from jsonb_array_elements(t->'dropped') d;
    n_dropped:=n_dropped+jsonb_array_length(t->'dropped');
   else n_skipped:=n_skipped+1; end if;
  exception when others then
   perform file_search.fail_extraction(ch, sqlerrm);
   n_failed:=n_failed+1;
  end;
 end loop;
 for ch in select x from unnest(b.chunks) x where not x=any(seen) loop
  perform file_search.fail_extraction(ch, 'No result came back for this part');
  n_failed:=n_failed+1;
 end loop;
 perform file_search.delete_unsupported_of(held.entities, held.relations);
 update file_search.graph_batch set closed_at=clock_timestamp(), saved=n_saved, failed=n_failed, retried=n_retried, dropped=n_dropped,
  ended_at=coalesce((p_usage->>'ended_at')::timestamptz, clock_timestamp()),
  input_tokens=coalesce((p_usage->>'input_tokens')::bigint, 0), cache_write_tokens=coalesce((p_usage->>'cache_write_tokens')::bigint, 0),
  cache_read_tokens=coalesce((p_usage->>'cache_read_tokens')::bigint, 0), output_tokens=coalesce((p_usage->>'output_tokens')::bigint, 0),
  cost_usd=coalesce((p_usage->>'cost_usd')::numeric, 0), problem=coalesce(p_usage->>'problem', problem)
 where batch_id=p_batch;
 return jsonb_build_object('batch_id', p_batch, 'closed', true, 'saved', n_saved, 'failed', n_failed, 'retried', n_retried, 'dropped', n_dropped, 'saved_before', n_skipped);
end $$;

revoke all on function file_search.hold_names(jsonb), file_search.save_extraction(uuid,jsonb,jsonb,uuid,text,boolean),
 file_search.add_extraction(uuid,jsonb,jsonb,uuid,text),
 file_search.delete_unsupported_of(uuid[],uuid[]), file_search.delete_unsupported(), file_search.purge(uuid), file_search.purge_record(uuid),
 file_search.requeue_stale(smallint), file_search.retire_chunks(uuid), file_search.chunks_follow_content(uuid,text),
 file_search.drop_replaced(uuid), file_search.close_graph_batch(uuid,jsonb,jsonb,uuid,text) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0031-save-names-in-order') on conflict (id) do nothing;
