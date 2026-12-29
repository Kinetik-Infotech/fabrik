\set ON_ERROR_STOP on
create schema links authorization postgres;
set session_replication_role=replica;
insert into fabrik.glossary_term(term, kind, definition, from_class, to_class, record_id, version_id) values
 ('company', 'class', 'A business.', null, null, gen_random_uuid(), gen_random_uuid()),
 ('supplies', 'relationship', 'Sells to.', 'company', 'company', gen_random_uuid(), gen_random_uuid());
reset session_replication_role;
set role postgres;
create table links.person(auth uuid, actor uuid);
do $f$
declare h uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); admin_id uuid; person_id uuid; s uuid;
begin
 insert into auth.users(id) values (h), (p);
 admin_id:=fabrik_private.provision_first_administrator(h, 'Links check administrator');
 insert into fabrik.scope(code, display_name, description, created_by) values ('links', 'Links', 'Links check', admin_id) returning scope_id into s;
 person_id:=fabrik_private.provision_actor(admin_id, p, 'Pat Links', 'human', null, 'restricted', false);
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), person_id, s, array['evidence'], null::uuid,
  array['read','create','edit'], null::timestamptz, 'Links check', false);
 insert into links.person values (p, person_id);
end $f$;
set role postgres;

create function links.chunk_of(p_name text) returns uuid language sql volatile as $$
 select c.chunk_id from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id
 where v.bucket_id='links' and v.name=p_name||'.md' order by v.queued_at desc limit 1
$$;

create function links.read(p_name text, p_tag text) returns void language plpgsql volatile as $$
begin
 perform file_search.record_file_text(v.version_id, 'extracted', jsonb_build_array(jsonb_build_object('ordinal', 0, 'body', p_name||' '||p_tag, 'section', 0)),
  null, jsonb_build_array(jsonb_build_object('ordinal', 0, 'body', p_name||' '||p_tag)))
 from file_search.file_version v where v.bucket_id='links' and v.name=p_name||'.md' and v.content_tag=p_tag;
end $$;

create function links.save(p_name text, p_what text) returns void language plpgsql volatile as $$
declare r jsonb;
begin
 r:=file_search.save_extraction(links.chunk_of(p_name),
  '[{"name":"Oakfield Pottery","type":"company","description":"Makes bowls."},{"name":"Rowan Clay","type":"company","description":"Sells clay."}]',
  case p_what when 'both' then '[{"source":"Rowan Clay","target":"Oakfield Pottery","keywords":["supplies"],"description":"Supplies its clay."}]'::jsonb
   else '[]'::jsonb end,
  gen_random_uuid(), 'Made-up reader');
 if not (r->>'saved')::boolean then raise exception 'FAIL % was not saved: %', p_name, r; end if;
end $$;

create function links.save_named(p_name text, p_entity text) returns void language plpgsql volatile as $$
declare r jsonb;
begin
 r:=file_search.save_extraction(links.chunk_of(p_name), jsonb_build_array(jsonb_build_object('name', p_entity, 'type', 'company', 'description', 'Named here too.')),
  '[]', gen_random_uuid(), 'Made-up reader');
 if not (r->>'saved')::boolean then raise exception 'FAIL % was not saved: %', p_name, r; end if;
end $$;

create function links.name_at(p_place integer) returns text language sql volatile as $$
 select e.name from file_search.entity e order by e.entity_id offset p_place limit 1
$$;

create function links.make(p_what text) returns void language plpgsql volatile as $$
declare n text;
begin
 perform set_config('storage.allow_delete_query', 'true', true);
 delete from storage.objects where bucket_id='links';
 delete from file_search.chunk c using file_search.file_version v where v.version_id=c.version_id and v.bucket_id='links';
 delete from file_search.section c using file_search.file_version v where v.version_id=c.version_id and v.bucket_id='links';
 delete from file_search.file_version where bucket_id='links';
 delete from file_search.relation;
 delete from file_search.entity;
 foreach n in array array['kept','other','near','far','replaced'] loop
  insert into storage.objects(bucket_id, name, metadata) values ('links', n||'.md', '{"eTag":"e1"}');
  perform links.read(n, 'e1');
 end loop;
 perform links.save('replaced', p_what);
end $$;

create function links.read_again() returns void language plpgsql volatile as $$
begin
 update storage.objects set metadata='{"eTag":"e2"}' where bucket_id='links' and name='replaced.md';
 perform links.read('replaced', 'e2');
end $$;

create function links.save_again() returns void language plpgsql volatile as $$
begin
 perform file_search.save_extraction(links.chunk_of('replaced'), '[]', '[]', gen_random_uuid(), 'Made-up reader', true);
end $$;

create function links.left_of(p_what text) returns text language sql volatile as $$
 select format('kept %s entities %s relations, graph %s entities %s relations',
  (select count(*) from file_search.entity_source where chunk_id=links.chunk_of('kept')),
  (select count(*) from file_search.relation_source where chunk_id=links.chunk_of('kept')),
  (select count(*) from file_search.entity), (select count(*) from file_search.relation))
$$;

create function links.read_of(p_name text, variadic p_entities text[]) returns jsonb language sql volatile as $$
 select jsonb_build_object('chunk_id', links.chunk_of(p_name), 'part_id', links.chunk_of(p_name),
  'entities', (select jsonb_agg(jsonb_build_object('name', n, 'type', 'company', 'description', 'Named here too.') order by o) from unnest(p_entities) with ordinality u(n, o)),
  'relations', (select coalesce(jsonb_agg(jsonb_build_object('source', p_entities[i], 'target', p_entities[i+1], 'relationship', 'supplies', 'keywords', '["supplies"]'::jsonb,
   'description', 'Supplies it.') order by i), '[]') from generate_series(1, cardinality(p_entities)-1) i))
$$;

create function links.spelt(p_read jsonb) returns jsonb language sql immutable as $$
 select p_read||jsonb_build_object('chunk_id', regexp_replace(replace(p_read->>'chunk_id', '-', ''), '^(.{4})(.{4})(.{4})(.{4})', '\1-\2-\3-\4-'))
$$;

create function links.close_batch(variadic p_reads jsonb[]) returns jsonb language plpgsql volatile as $$
declare b uuid;
begin
 insert into file_search.graph_batch(chunks, sent_at) select array_agg((x->>'chunk_id')::uuid), clock_timestamp() from unnest(p_reads) x returning batch_id into b;
 return file_search.close_graph_batch(b, to_jsonb(p_reads), '{}', gen_random_uuid(), 'Made-up reader');
end $$;

create function links.claim(variadic p_names text[]) returns void language sql volatile as $$
 update file_search.chunk set graph_claimed_by=(select actor from links.person), graph_claimed_at=clock_timestamp()
 where chunk_id in (select links.chunk_of(n) from unnest(p_names) n)
$$;

create function links.record(variadic p_reads jsonb[]) returns jsonb language plpgsql volatile as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from links.person), 'role', 'authenticated')::text, true);
 set local role authenticated;
 got:=fabrik.fabrik_record_extractions(to_jsonb(p_reads));
 set local role postgres;
 return got;
end $$;

create function links.purge() returns void language plpgsql volatile as $$
declare o uuid;
begin
 select id into o from storage.objects where bucket_id='links' and name='replaced.md';
 perform set_config('storage.allow_delete_query', 'true', true);
 delete from storage.objects where id=o;
 perform file_search.purge(o);
end $$;

create function links.reads() returns text language sql volatile as $$
 select format('%s parts read, %s failed reads, graph %s entities %s relations%s',
  (select count(*) from file_search.chunk_extraction x where x.chunk_id in (select links.chunk_of(n) from unnest(array['kept','other','near','far']) n)),
  (select coalesce(sum(attempts), 0) from file_search.chunk_extraction_attempt),
  (select count(*) from file_search.entity), (select count(*) from file_search.relation),
  (select coalesce(': '||string_agg(distinct error, ', '), '') from file_search.chunk_extraction_attempt))
$$;

create function links.parts(p_what text) returns uuid[] language sql volatile as $$
 select case p_what when 'rising' then array_agg(c.chunk_id order by c.chunk_id) else array_agg(c.chunk_id order by c.chunk_id desc) end
 from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id where v.bucket_id='links' and v.name='two.md'
$$;

create function links.read_two(p_tag text) returns void language sql volatile as $$
 select file_search.record_file_text(v.version_id, 'extracted',
  '[{"ordinal":0,"body":"First part <!-- wa:1 -->","section":0},{"ordinal":1,"body":"Second part <!-- wa:2 -->","section":0}]',
  null, '[{"ordinal":0,"body":"Both parts"}]')
 from file_search.file_version v where v.bucket_id='links' and v.name='two.md' and v.content_tag=p_tag
$$;

create function links.two(p_what text, p_state text) returns void language plpgsql volatile as $$
declare p uuid[];
begin
 perform links.make('entities');
 perform links.purge();
 loop
  insert into storage.objects(bucket_id, name, metadata) values ('links', 'two.md', '{"eTag":"e1"}');
  perform links.read_two('e1');
  p:=links.parts(p_what);
  exit when (select b.ctid<a.ctid from file_search.chunk a, file_search.chunk b where a.chunk_id=p[1] and b.chunk_id=p[2]);
  perform links.purge_two();
 end loop;
 update file_search.file_version set chunker=1 where bucket_id='links' and name='two.md' and state<>'purged';
 update file_search.chunk set state=p_state, graph_claimed_by=(select actor from links.person), graph_claimed_at=clock_timestamp() where chunk_id=any(p);
end $$;

create function links.reads_of(p_parts uuid[]) returns jsonb[] language sql volatile as $$
 select array_agg(links.read_of('kept', 'Alder Kiln')||jsonb_build_object('chunk_id', c, 'part_id', c) order by o) from unnest(p_parts) with ordinality u(c, o)
$$;

create function links.read_two_again() returns void language plpgsql volatile as $$
begin
 update storage.objects set metadata='{"eTag":"e2"}' where bucket_id='links' and name='two.md';
 perform links.read_two('e2');
end $$;

create function links.remove_two() returns void language plpgsql volatile as $$
begin
 perform set_config('storage.allow_delete_query', 'true', true);
 delete from storage.objects where bucket_id='links' and name='two.md';
end $$;

create function links.delete_beside(p_entity text, p_relation uuid) returns void language plpgsql volatile as $$
declare t timestamptz:=clock_timestamp();
begin
 delete from file_search.entity_source where name=p_entity;
 perform 1 from file_search.entity where name=p_entity for update;
 perform 1 from file_search.relation where relation_id=p_relation for update;
 perform set_config('application_name', 'links-deleting', false);
 while not exists(select 1 from pg_stat_activity a where pg_backend_pid()=any(pg_blocking_pids(a.pid))) loop
  if clock_timestamp()-t>interval '20 s' then raise exception 'FAIL no save waited for the deletion'; end if;
  perform pg_sleep(0.02);
  perform pg_stat_clear_snapshot();
 end loop;
 perform file_search.delete_unsupported();
end $$;

create function links.three() returns void language plpgsql volatile as $$
begin
 perform links.make('entities');
 perform links.purge();
 insert into file_search.entity(entity_id, name, name_key, entity_type, type_key) values
  ('00000000-0000-4000-8000-000000000001', 'Oakfield Pottery', 'oakfield pottery', 'company', 'company'),
  ('00000000-0000-4000-8000-000000000002', 'Rowan Clay', 'rowan clay', 'company', 'company'),
  ('00000000-0000-4000-8000-000000000003', 'Cedar Tools', 'cedar tools', 'company', 'company');
 insert into file_search.relation(relation_id, source_id, target_id) values
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'),
  ('00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003');
end $$;

create function links.purge_two() returns void language plpgsql volatile as $$
declare o uuid;
begin
 select id into o from storage.objects where bucket_id='links' and name='two.md';
 perform set_config('storage.allow_delete_query', 'true', true);
 delete from storage.objects where id=o;
 perform file_search.purge(o);
end $$;

create table links.administrator(auth uuid, actor uuid);
create table links.note(record_id uuid);
do $f$
declare a uuid;
begin
 select actor_id into a from fabrik.actor where display_name='Links check administrator';
 perform fabrik_private.provision_grant(a, gen_random_uuid(), a, (select scope_id from fabrik.scope where code='links'), array['evidence'], null::uuid,
  array['read','delete'], null::timestamptz, 'Links check', false);
 insert into links.administrator select auth_user_id, a from fabrik.actor where actor_id=a;
end $f$;

create function links.as_person(p_auth uuid, p_sql text) returns jsonb language plpgsql volatile as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', p_auth, 'role', 'authenticated')::text, true);
 set local role authenticated;
 execute p_sql into got;
 set local role postgres;
 return got;
end $$;

create function links.save_note(p_text text) returns void language plpgsql volatile as $$
declare got jsonb;
begin
 got:=links.as_person((select auth from links.person), format('select fabrik.fabrik_add_record(''Links'', ''evidence'', ''Kiln note'', ''Links check'', %L)',
  jsonb_build_object('summary', p_text, 'source_reference', 'Links check', 'source_date', '2026-01-05', 'standing', 'stated', 'limitations', 'Made up')));
 delete from links.note;
 insert into links.note values ((got->>'record_id')::uuid);
end $$;

create function links.change_note(p_text text) returns void language plpgsql volatile as $$
begin
 perform links.as_person((select auth from links.person), format('select fabrik.fabrik_change_record(%L, ''Links check'', %L)',
  (select record_id from links.note), jsonb_build_object('summary', p_text)));
end $$;

create function links.read_note() returns void language plpgsql volatile as $$
begin
 perform file_search.record_file_text(v.version_id, 'extracted', '[{"ordinal":0,"body":"The note","section":0}]', null, '[{"ordinal":0,"body":"The note"}]')
 from file_search.file_version v where v.record_id=(select record_id from links.note) and v.state='waiting';
end $$;

create function links.delete_note() returns void language plpgsql volatile as $$
declare h uuid; a uuid; req jsonb; appr jsonb;
begin
 select auth, actor into h, a from links.administrator;
 req:=jsonb_set(links.as_person(h, format('select fabrik.fabrik_preview_deletion(%L::uuid)', (select record_id from links.note)))->'request', '{reason}', '"Links check"');
 appr:=links.as_person(h, format('select fabrik.fabrik_approve_change(gen_random_uuid(), %L::uuid, %L::jsonb, clock_timestamp()+interval ''1 hour'', ''Links check'')', a, req));
 perform links.as_person(h, format('select fabrik.fabrik_delete_record(%L::jsonb, %L::uuid)', req, appr->>'authorisation_id'));
end $$;

create function links.note_left() returns text language sql volatile as $$
 select format('%s, %s parts, %s sections', (select string_agg(distinct v.state, ', ') from file_search.file_version v where v.record_id=n.record_id),
  (select count(*) from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id where v.record_id=n.record_id),
  (select count(*) from file_search.section s join file_search.file_version v on v.version_id=s.version_id where v.record_id=n.record_id)) from links.note n
$$;

create function links.joined(variadic p_pairs text[]) returns jsonb language sql immutable as $$
 select jsonb_agg(jsonb_build_object('source', split_part(n, ' to ', 1), 'target', split_part(n, ' to ', 2), 'relationship', 'supplies', 'keywords', '["supplies"]'::jsonb,
  'description', 'Supplies it.') order by o) from unnest(p_pairs) with ordinality u(n, o)
$$;

create function links.add_to(p_name text, p_entities jsonb, p_relations jsonb) returns jsonb language sql volatile as $$
 select links.as_person((select auth from links.person), format('select fabrik.fabrik_add_extraction(%L, %L, %L)', links.chunk_of(p_name), p_entities, p_relations))
$$;

create function links.pair(p_place integer) returns text language sql volatile as $$
 select a.name||' to '||b.name from file_search.entity a, file_search.entity b
 where (a.name, b.name) in (('Alder Kiln', 'Beech Glaze'), ('Cedar Tools', 'Walnut Glaze'), ('Alder Kiln', 'Cedar Tools'))
 order by least(a.entity_id, b.entity_id), greatest(a.entity_id, b.entity_id) offset p_place-1 limit 1
$$;

create function links.join_pair(p_pair text) returns void language sql volatile as $$
 insert into file_search.relation(source_id, target_id) select a.entity_id, b.entity_id from file_search.entity a, file_search.entity b
 where a.name=split_part(p_pair, ' to ', 1) and b.name=split_part(p_pair, ' to ', 2)
$$;
