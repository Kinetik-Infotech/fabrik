\set ON_ERROR_STOP on
create schema conn_check authorization postgres;
set role postgres;
create table conn_check.who (k text primary key, auth uuid, actor uuid);

do $f$
declare h uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); q uuid:=gen_random_uuid(); r uuid:=gen_random_uuid();
 admin_id uuid; a_id uuid;
begin
 insert into auth.users(id) values (h), (p), (q), (r);
 admin_id:=fabrik_private.provision_first_administrator(h, 'Connections check administrator');
 insert into fabrik.scope(code, display_name, description, created_by) values ('conn_a', 'Connections A', 'Connections check', admin_id) returning scope_id into a_id;
 insert into fabrik.scope(code, display_name, description, created_by) values ('conn_b', 'Connections B', 'Connections check', admin_id);
 insert into fabrik.scope(code, display_name, description, created_by) select 'reference', 'Reference', 'Connections check', admin_id
  where not exists (select 1 from fabrik.scope where code='reference');
 insert into conn_check.who values ('admin', h, admin_id),
  ('pat', p, fabrik_private.provision_actor(admin_id, p, 'Pat Connections', 'human', null, 'restricted', false)),
  ('quinn', q, fabrik_private.provision_actor(admin_id, q, 'Quinn Connections', 'human', null, 'restricted', false)),
  ('rory', r, fabrik_private.provision_actor(admin_id, r, 'Rory Connections', 'human', null, 'restricted', false));
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), (select actor from conn_check.who where k=w), a_id,
  array['evidence'], null::uuid, array['read','create','edit'], null::timestamptz, 'Connections check', false) from unnest(array['pat','quinn']) w;
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), (select actor from conn_check.who where k='rory'), a_id,
  array['evidence'], null::uuid, array['read'], null::timestamptz, 'Connections check', false);
end $f$;

create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from conn_check.who where k=p_who), 'role', 'authenticated')::text, true);
 execute 'set local role authenticated';
 execute p_sql into got;
 execute 'reset role';
 perform set_config('request.jwt.claims', '', true);
 return got;
end $$;
create function pg_temp.fail(p_what text, p_got anyelement) returns void language plpgsql as $$
begin raise exception 'FAIL: %: %', p_what, p_got; end $$;
create function pg_temp.upload(p_bucket text, p_name text, p_parts integer) returns uuid language plpgsql as $$
declare obj uuid; ver uuid;
begin
 insert into storage.objects(bucket_id, name, metadata) values (p_bucket, p_name, jsonb_build_object('eTag', gen_random_uuid())) returning id into obj;
 select version_id into ver from file_search.file_version where object_id=obj;
 perform file_search.record_file_text(ver, 'extracted',
  (select jsonb_agg(jsonb_build_object('ordinal', i, 'place', 'Part '||i, 'body', 'Ashby Print prints label '||i||' for Bramley Foods.', 'section', 0)) from generate_series(0, p_parts-1) i),
  null, '[{"ordinal":0,"place":"All","body":"Ashby Print prints the labels for Bramley Foods."}]');
 return obj;
end $$;
create function pg_temp.ids(p_claim jsonb) returns uuid[] language sql as $$
 select coalesce(array_agg((x->>'part_id')::uuid), '{}') from jsonb_array_elements(p_claim->'claimed') x
$$;
reset role;

do $t$
begin
 perform pg_temp.as_person('admin', format('select fabrik.fabrik_save_term(%L, %L, %L, %L, %L::text[], %L, %L)', t, k, 'The check''s '||t||'.', 'Connections check', '{}', f, o))
 from (values ('supplier', 'class', null, null), ('retailer', 'class', null, null), ('supplies', 'relationship', 'supplier', 'retailer')) x(t, k, f, o)
 where not exists (select 1 from fabrik.glossary_term g where lower(g.term)=x.t);
end $t$;
update file_search.worker_settings set worker_wait=interval '1 hour';
select vault.create_secret('https://stand-in.example', 'file_search_project_url');
select vault.create_secret('connections-check-secret', 'fabrik_jobs_secret');

create table conn_check.f (k text primary key, v uuid);
do $t$
declare fa uuid; fb uuid; pat jsonb; quinn jsonb; again jsonb; other jsonb; rory jsonb;
begin
 fa:=pg_temp.upload('conn_a', 'files/labels.md', 12);
 fb:=pg_temp.upload('conn_b', 'files/hidden.md', 3);
 insert into conn_check.f values ('a', fa), ('b', fb);
 pat:=pg_temp.as_person('pat', format('select fabrik.fabrik_claim_extraction(%L)', fa));
 quinn:=pg_temp.as_person('quinn', format('select fabrik.fabrik_claim_extraction(%L)', fa));
 if jsonb_array_length(pat->'claimed')<>10 or jsonb_array_length(quinn->'claimed')<>2 then
  perform pg_temp.fail('Pat should claim 10 of the file''s 12 parts and Quinn the other 2', jsonb_build_object('pat', pat, 'quinn', quinn)); end if;
 if pg_temp.ids(pat) && pg_temp.ids(quinn) then perform pg_temp.fail('Pat and Quinn claimed the same part', jsonb_build_object('pat', pat, 'quinn', quinn)); end if;
 if pat->'claimed'->0->>'name'<>'files/labels.md' or pat->'claimed'->0->>'text' not like 'Ashby Print prints label 0%' then
  perform pg_temp.fail('a claimed part does not give its file and text', pat->'claimed'->0); end if;
 raise notice 'ok - Pat claims 10 of a file''s 12 parts and Quinn the other 2, none of them twice';
 again:=pg_temp.as_person('pat', format('select fabrik.fabrik_claim_extraction(%L)', fa));
 if jsonb_array_length(again->'claimed')<>0 then perform pg_temp.fail('Pat claimed again parts already held', again); end if;
 other:=pg_temp.as_person('pat', format('select fabrik.fabrik_claim_extraction(%L)', fb));
 rory:=pg_temp.as_person('rory', format('select fabrik.fabrik_claim_extraction(%L)', fa));
 if jsonb_array_length(other->'claimed')<>0 or jsonb_array_length(rory->'claimed')<>0 then
  perform pg_temp.fail('a part was claimed outside the person''s scopes', jsonb_build_object('pat_in_conn_b', other, 'rory', rory)); end if;
 raise notice 'ok - nobody claims a part held, Pat claims nothing in conn_b, and Rory, who only reads conn_a, claims nothing there';
 insert into conn_check.f select 'pat'||n, x from unnest(pg_temp.ids(pat)) with ordinality u(x, n);
 insert into conn_check.f select 'quinn'||n, x from unnest(pg_temp.ids(quinn)) with ordinality u(x, n);
end $t$;

do $t$
declare got jsonb; p1 uuid:=(select v from conn_check.f where k='pat1'); p2 uuid:=(select v from conn_check.f where k='pat2');
 p3 uuid:=(select v from conn_check.f where k='pat3'); q1 uuid:=(select v from conn_check.f where k='quinn1'); back jsonb; out jsonb;
begin
 got:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_record_extractions(%L::jsonb)$q$, jsonb_build_array(
  jsonb_build_object('part_id', p1, 'entities', jsonb_build_array(
    jsonb_build_object('name', 'Ashby Print', 'type', 'Supplier', 'description', 'Prints the labels.'),
    jsonb_build_object('name', 'Bramley Foods', 'type', 'retailer', 'description', 'Buys the labels.'),
    jsonb_build_object('name', 'Label 0', 'type', 'artwork', 'description', 'A label.')),
   'relations', jsonb_build_array(jsonb_build_object('source', 'Ashby Print', 'target', 'Bramley Foods', 'relationship', 'supplies',
    'keywords', jsonb_build_array('labels'), 'description', 'Ashby Print prints labels for Bramley Foods.'))),
  jsonb_build_object('part_id', p2, 'error', 'Claude''s answer is not JSON'),
  jsonb_build_object('part_id', p3, 'release', true),
  jsonb_build_object('part_id', q1, 'entities', '[]'::jsonb, 'relations', '[]'::jsonb))));
 select jsonb_object_agg(x->>'part_id', x) into out from jsonb_array_elements(got->'recorded') x;
 if out->p1::text->>'outcome'<>'saved' or (out->p1::text->>'entities')::int<>2 or (out->p1::text->>'relations')::int<>1 or (out->p1::text->>'dropped')::int<>1
  or out->p2::text->>'outcome'<>'failed' or out->p3::text->>'outcome'<>'released' or out->q1::text->>'outcome'<>'passed over' then
  perform pg_temp.fail('Pat''s record gave the wrong outcomes', got); end if;
 if (select saved_by from file_search.chunk_extraction where chunk_id=p1)<>(select actor from conn_check.who where k='pat')
  or not (select graph_read from file_search.chunk where chunk_id=p1)
  or (select attempts from file_search.chunk_extraction_attempt where chunk_id=p2)<>1
  or (select graph_claimed_by from file_search.chunk where chunk_id=p3) is not null
  or exists (select 1 from file_search.chunk_extraction where chunk_id=q1) then
  perform pg_temp.fail('the parts do not hold what Pat recorded', got); end if;
 raise notice 'ok - Pat''s read is saved in Pat''s name, fitted to the glossary with one finding dropped; a failed read counts an attempt; a part handed back is free; Quinn''s part is passed over: %', got;
 if (select graph_claimed_by from file_search.chunk where chunk_id=p2) is not null then
  perform pg_temp.fail('a part whose read failed is still held, so the computer could end the file''s job with it unread', p2); end if;
 back:=pg_temp.as_person('quinn', format('select fabrik.fabrik_claim_extraction(%L)', (select v from conn_check.f where k='a')));
 if not p3=any(pg_temp.ids(back)) or not p2=any(pg_temp.ids(back)) then
  perform pg_temp.fail('Quinn should claim the part Pat handed back and the part whose read failed', back); end if;
 raise notice 'ok - Quinn then claims the part Pat handed back and the one whose read failed, which went back at once';
end $t$;
begin;
create function pg_temp.added() returns bigint language sql volatile as $$
 select pg_stat_get_xact_tuples_inserted('file_search.entity'::regclass)+pg_stat_get_xact_tuples_inserted('file_search.relation'::regclass)
$$;
create function pg_temp.names(p_prefix text, p_type text, p_count integer) returns jsonb language sql as $$
 select jsonb_agg(jsonb_build_object('name', p_prefix||' '||i, 'type', p_type, 'description', 'Made up for the check.')) from generate_series(1, p_count) i
$$;
create function pg_temp.adds_nothing(p_what text, p_part uuid, p_outcome text, p_rows jsonb) returns void language plpgsql as $$
declare n bigint:=pg_temp.added(); got jsonb;
begin
 got:=pg_temp.as_person('pat', format('select fabrik.fabrik_record_extractions(%L::jsonb)', p_rows));
 if jsonb_array_length(got->'recorded')<>1 or got->'recorded'->0->>'part_id'<>p_part::text or got->'recorded'->0->>'outcome'<>p_outcome then
  perform pg_temp.fail(p_what||' should be '||p_outcome, got); end if;
 if pg_temp.added()<>n then perform pg_temp.fail(p_what||' added names to the graph', pg_temp.added()-n); end if;
 raise notice 'ok - % is % and adds no name to the graph', p_what, p_outcome;
end $$;
do $t$
declare part jsonb:=(select jsonb_object_agg(k, v) from conn_check.f); b uuid; n bigint; got jsonb; many jsonb;
begin
 perform pg_temp.adds_nothing('a read of a part someone else holds', (part->>'quinn1')::uuid, 'passed over', jsonb_build_array(
  jsonb_build_object('part_id', part->'quinn1', 'entities', pg_temp.names('Unheld', 'supplier', 3), 'relations', '[]'::jsonb)));
 perform pg_temp.adds_nothing('a read of a part in a scope the person cannot open', (part->>'b')::uuid, 'passed over', jsonb_build_array(
  jsonb_build_object('part_id', part->'b', 'entities', pg_temp.names('Hidden', 'supplier', 3), 'relations', '[]'::jsonb)));
 perform pg_temp.adds_nothing('a read of 101 entities', (part->>'pat5')::uuid, 'failed', jsonb_build_array(
  jsonb_build_object('part_id', part->'pat5', 'entities', pg_temp.names('Crowded', 'supplier', 101), 'relations', '[]'::jsonb)));
 select jsonb_agg(jsonb_build_object('source', 'Maker '||s, 'target', 'Shop '||t, 'relationship', 'supplies', 'description', 'Made up for the check.'))
 into many from generate_series(1, 3) s, generate_series(1, 67) t;
 perform pg_temp.adds_nothing('a read of 201 relations', (part->>'pat6')::uuid, 'failed', jsonb_build_array(
  jsonb_build_object('part_id', part->'pat6', 'entities', pg_temp.names('Maker', 'supplier', 3)||pg_temp.names('Shop', 'retailer', 67), 'relations', many)));
 perform pg_temp.adds_nothing('a part''s second read in one call', (part->>'pat7')::uuid, 'saved', jsonb_build_array(
  jsonb_build_object('part_id', part->'pat7', 'entities', '[{"name":"Ashby Print","type":"supplier","description":"Prints the labels."}]'::jsonb, 'relations', '[]'::jsonb),
  jsonb_build_object('part_id', part->'pat7', 'entities', pg_temp.names('Second', 'supplier', 3), 'relations', '[]'::jsonb),
  jsonb_build_object('part_id', regexp_replace(replace(part->>'pat7', '-', ''), '^(.{4})(.{4})(.{4})(.{4})', '\1-\2-\3-\4-'),
   'entities', pg_temp.names('Respelt', 'supplier', 3), 'relations', '[]'::jsonb)));
 insert into file_search.graph_batch(chunks, sent_at) values (array[(part->>'pat8')::uuid, (part->>'pat9')::uuid], clock_timestamp()) returning batch_id into b;
 n:=pg_temp.added();
 got:=file_search.close_graph_batch(b, jsonb_build_array(
  jsonb_build_object('chunk_id', part->'quinn1', 'entities', pg_temp.names('Unsent', 'supplier', 3), 'relations', '[]'::jsonb),
  jsonb_build_object('chunk_id', part->'pat8', 'entities', pg_temp.names('Crowded', 'supplier', 101), 'relations', '[]'::jsonb),
  jsonb_build_object('chunk_id', part->'pat9', 'entities', '[]'::jsonb, 'relations', '[]'::jsonb),
  jsonb_build_object('chunk_id', part->'pat9', 'entities', pg_temp.names('Second', 'supplier', 3), 'relations', '[]'::jsonb)), '{}', gen_random_uuid(), 'Made-up reader');
 if (got->>'saved')::int<>1 or (got->>'failed')::int<>1 then perform pg_temp.fail('the graph reader''s batch should save one part and fail one', got); end if;
 if pg_temp.added()<>n then perform pg_temp.fail('a graph reader''s batch added names no part of it may save', pg_temp.added()-n); end if;
 raise notice 'ok - a graph reader''s batch adds no name of a part it did not send, a part over the limits or a part''s second read: %', got;
end $t$;
rollback;

do $t$
declare fa uuid:=(select v from conn_check.f where k='a'); waiting uuid[]; held uuid[]; free_parts uuid[];
begin
 perform pg_temp.as_person('pat', format($q$select fabrik.fabrik_record_extractions(%L::jsonb)$q$,
  jsonb_build_array(jsonb_build_object('part_id', (select v from conn_check.f where k='pat4'), 'release', true))));
 waiting:=array(select w.chunk_id from file_search.graph_waiting(array['conn_a']) w);
 if cardinality(waiting)<>0 then perform pg_temp.fail('the graph reader may take parts of a file whose text was taken a moment ago', waiting); end if;
 update file_search.file_version set finished_at=clock_timestamp()-interval '2 hours' where object_id=fa;
 held:=array(select chunk_id from file_search.chunk where object_id=fa and graph_claimed_at>=clock_timestamp()-interval '10 minutes' and not graph_read);
 free_parts:=array(select chunk_id from file_search.chunk where object_id=fa and not graph_read
  and (graph_claimed_at is null or graph_claimed_at<clock_timestamp()-interval '10 minutes'));
 waiting:=array(select w.chunk_id from file_search.graph_waiting(array['conn_a']) w);
 if waiting && held or not waiting @> free_parts or cardinality(held)=0 then
  perform pg_temp.fail('once the wait is over, the graph reader should take every part no computer holds, and none held',
   jsonb_build_object('waiting', waiting, 'held', held, 'free', free_parts)); end if;
 raise notice 'ok - the graph reader takes none of a file whose text is younger than worker_wait(), then only the % parts no computer holds of %',
  cardinality(waiting), cardinality(waiting)+cardinality(held);
 update file_search.chunk set graph_claimed_at=clock_timestamp()-interval '11 minutes' where chunk_id=any(held);
 if not (select array_agg(w.chunk_id) from file_search.graph_waiting(array['conn_a']) w) @> held then
  perform pg_temp.fail('a computer''s claim over 10 minutes old still holds a part from the graph reader', held); end if;
 raise notice 'ok - a computer''s claim over 10 minutes old no longer holds a part from the graph reader';
end $t$;

do $t$
declare off_file uuid; on_file uuid; young uuid; j fabrik_private.job;
begin
 delete from fabrik_private.job;
 off_file:=pg_temp.upload('conn_a', 'files/off.md', 2);
 select * into j from fabrik_private.job where kind='connections' and payload->>'file'=off_file::text;
 if j.lane<>'device' or j.fallback_after<>file_search.worker_wait() or j.priority<>6 or j.dedupe_key<>'connections:'||off_file then
  perform pg_temp.fail('the file''s connections job is not a device job waiting worker_wait()', to_jsonb(j)); end if;
 raise notice 'ok - a file whose text is taken gets a device connections job, priority 6, falling back after %', j.fallback_after;
 update fabrik_private.job set created_at=clock_timestamp()-interval '2 hours' where job_id=j.job_id;
 perform fabrik_private.jobs_dispatch();
 select * into j from fabrik_private.job where job_id=j.job_id;
 if j.lane<>'session' or j.state<>'waiting' then perform pg_temp.fail('with the graph reader off, a job past its wait did not go to a session', to_jsonb(j)); end if;
 raise notice 'ok - with the graph reader off, the job goes to a session once its wait is over';
 on_file:=pg_temp.upload('conn_a', 'files/on.md', 4);
 young:=pg_temp.upload('conn_a', 'files/young.md', 2);
 update fabrik_private.job set created_at=clock_timestamp()-interval '2 hours' where kind='connections' and payload->>'file'=on_file::text;
 update file_search.file_version set finished_at=clock_timestamp()-interval '2 hours' where object_id=on_file;
 perform vault.create_secret('sk-ant-connections-check', 'anthropic_api_key');
 perform fabrik_private.jobs_dispatch();
 select * into j from fabrik_private.job where kind='connections' and payload->>'file'=on_file::text;
 if j.lane<>'device' or j.state<>'waiting' then
  perform pg_temp.fail('with the graph reader on, a job past its wait left the computers while its parts wait', to_jsonb(j)); end if;
 select * into j from fabrik_private.job where kind='connections' and payload->>'file'=young::text;
 if j.lane<>'device' or j.state<>'waiting' then perform pg_temp.fail('with the graph reader on, a device job within its wait was closed or moved', to_jsonb(j)); end if;
 select * into j from fabrik_private.job where kind='connections' and payload->>'file'=off_file::text;
 if j.lane<>'device' or j.state<>'waiting' or j.fallback_after is distinct from file_search.worker_wait() then
  perform pg_temp.fail('with the graph reader on, the session''s connections job did not go back to the computers while its parts wait', to_jsonb(j)); end if;
 if not (pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_jobs()')->'waiting') @> '[{"lane":"device","kind":"connections","jobs":3}]' then
  perform pg_temp.fail('with the graph reader on, Pat''s computer does not count the 3 files'' connections jobs', pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_jobs()')); end if;
 raise notice 'ok - with the graph reader on, a job past its wait stays with the computers, a device job within its wait stays, and the session''s goes back to them';
end $t$;

do $t$
declare on_file uuid:=(select (payload->>'file')::uuid from fabrik_private.job where kind='connections' and payload->>'name'='files/on.md');
 claim jsonb; mine uuid[]; reader uuid[]; j fabrik_private.job;
begin
 claim:=pg_temp.as_person('pat', format('select fabrik.fabrik_claim_extraction(%L, 2)', on_file));
 mine:=pg_temp.ids(claim);
 if cardinality(mine)<>2 then perform pg_temp.fail('past the wait, with the graph reader on, Pat''s computer did not claim 2 of the file''s parts', claim); end if;
 reader:=array(select w.chunk_id from file_search.graph_waiting(array['conn_a']) w join file_search.chunk c on c.chunk_id=w.chunk_id where c.object_id=on_file);
 if cardinality(reader)<>2 or reader && mine then
  perform pg_temp.fail('the graph reader should take the 2 parts Pat''s computer does not hold, and neither it holds', jsonb_build_object('reader', reader, 'pat', mine)); end if;
 raise notice 'ok - past the wait, Pat''s computer claims 2 parts and the graph reader takes the other 2, none of Pat''s';
 perform file_search.save_extraction(x, '[]', '[]', (select actor from conn_check.who where k='admin'), 'Graph reader') from unnest(reader) x;
 perform fabrik_private.jobs_dispatch();
 select * into j from fabrik_private.job where kind='connections' and payload->>'file'=on_file::text;
 if j.state<>'waiting' or j.lane<>'device' then perform pg_temp.fail('the job closed while Pat''s computer holds parts that wait', to_jsonb(j)); end if;
 claim:=pg_temp.as_person('pat', format($q$select fabrik.fabrik_record_extractions(%L::jsonb)$q$,
  (select jsonb_agg(jsonb_build_object('part_id', x, 'entities', '[]'::jsonb, 'relations', '[]'::jsonb)) from unnest(mine) x)));
 if exists (select 1 from jsonb_array_elements(claim->'recorded') r where r->>'outcome'<>'saved') then
  perform pg_temp.fail('Pat''s computer could not save its parts past the wait', claim); end if;
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where job_id=j.job_id)<>'done' then
  perform pg_temp.fail('the job still waits once the computer and the graph reader read every part', (select to_jsonb(x) from fabrik_private.job x where x.job_id=j.job_id)); end if;
 delete from vault.secrets where name='anthropic_api_key';
 raise notice 'ok - the job waits while Pat''s computer holds parts, and closes once Pat''s computer and the graph reader have read every part';
end $t$;

do $t$
declare young uuid:=(select (payload->>'file')::uuid from fabrik_private.job where kind='connections' and payload->>'name'='files/young.md');
begin
 insert into file_search.chunk_extraction(chunk_id, object_id, entities, relations, saved_by)
  select c.chunk_id, c.object_id, 0, 0, (select actor from conn_check.who where k='pat') from file_search.chunk c where c.object_id=young;
 perform fabrik_private.jobs_dispatch();
 if (select state from fabrik_private.job where kind='connections' and payload->>'file'=young::text)<>'done' then
  perform pg_temp.fail('a device connections job still waits once every part of its file is read', young); end if;
 raise notice 'ok - once every part of its file is read, a device connections job closes';
end $t$;

create table conn_check.restore (k text primary key, file uuid);
do $t$
declare lost uuid:=pg_temp.upload('conn_a', 'files/lost.md', 3); read_all uuid:=pg_temp.upload('conn_a', 'files/read.md', 2);
 open_file uuid:=pg_temp.upload('conn_a', 'files/open.md', 2); held uuid:=pg_temp.upload('conn_a', 'files/held.md', 2);
begin
 update fabrik_private.job set lane='session', fallback_after=null, state='done', finished_at=clock_timestamp(),
  result=jsonb_build_object('closed_by', 'fabrik', 'reason', 'Connections are on, so the graph reader reads the file''s parts that wait')
 where kind='connections' and payload->>'file' in (lost::text, read_all::text, held::text);
 insert into file_search.chunk_extraction(chunk_id, object_id, entities, relations, saved_by)
  select c.chunk_id, c.object_id, 0, 0, (select actor from conn_check.who where k='pat') from file_search.chunk c where c.object_id=read_all;
 update file_search.chunk set withheld=true where object_id=held;
 insert into conn_check.restore values ('lost', lost), ('read', read_all), ('open', open_file), ('held', held);
end $t$;
\i :jobs_upgrade
\i :jobs_upgrade
do $t$
declare lost uuid:=(select file from conn_check.restore where k='lost'); read_all uuid:=(select file from conn_check.restore where k='read');
 open_file uuid:=(select file from conn_check.restore where k='open'); j fabrik_private.job;
begin
 select * into j from fabrik_private.job where kind='connections' and payload->>'file'=lost::text and state='waiting';
 if j.job_id is null or j.lane<>'device' or j.priority<>6 or j.fallback_after is distinct from file_search.worker_wait() then
  perform pg_temp.fail('the upgrade gave the file whose parts wait no device connections job', to_jsonb(j)); end if;
 if exists (select 1 from fabrik_private.job where kind='connections' and payload->>'file'=read_all::text and state='waiting') then
  perform pg_temp.fail('the upgrade gave a job to a file whose parts are all read', read_all); end if;
 if exists (select 1 from fabrik_private.job where kind='connections' and payload->>'file'=(select file::text from conn_check.restore where k='held') and state='waiting') then
  perform pg_temp.fail('the upgrade gave a job to a file whose unread parts are all withheld', (select file from conn_check.restore where k='held')); end if;
 if (select count(*) from fabrik_private.job where kind='connections' and payload->>'file'=open_file::text)<>1 then
  perform pg_temp.fail('the upgrade gave a second job to a file whose job is still open', open_file); end if;
 raise notice 'ok - upgrade 0064, run twice, gives a device connections job back to a file whose parts wait, and none to a file read, withheld or with an open job';
end $t$;

do $t$
declare fe uuid:=pg_temp.upload('conn_a', 'files/embed.md', 2); j fabrik_private.job; got jsonb; waiting jsonb;
begin
 update fabrik_private.job set state='done' where state in ('waiting','claimed') and not (kind='embed' and payload->>'file'=fe::text);
 update fabrik_private.job set created_at=clock_timestamp()-interval '2 hours' where kind='embed' and payload->>'file'=fe::text;
 perform fabrik_private.jobs_dispatch();
 select * into j from fabrik_private.job where kind='embed' and payload->>'file'=fe::text;
 if j.lane<>'hosted' or j.state<>'waiting' then perform pg_temp.fail('the embed job did not fall back to the hosted lane', to_jsonb(j)); end if;
 waiting:=pg_temp.as_person('pat', 'select fabrik.fabrik_waiting_jobs()');
 if not (waiting->'waiting') @> '[{"lane":"hosted","kind":"embed","jobs":1}]' then
  perform pg_temp.fail('Pat''s waiting jobs do not count the embed job in the hosted lane', waiting); end if;
 if (pg_temp.as_person('rory', 'select fabrik.fabrik_claim_job(''device'', array[''embed''])')->'job') <> 'null'::jsonb then
  perform pg_temp.fail('Rory, who only reads conn_a, claimed an embed job there', j.job_id); end if;
 got:=pg_temp.as_person('pat', 'select fabrik.fabrik_claim_job(''device'', array[''embed''])');
 if (got->'job'->>'job_id')::uuid is distinct from j.job_id then
  perform pg_temp.fail('Pat''s computer did not claim the embed job in the hosted lane', got); end if;
 raise notice 'ok - a computer claims, and counts, an embed job in the hosted lane, and a person who only reads the scope claims none';
end $t$;

do $t$
declare fa uuid:=pg_temp.upload('conn_a', 'files/status.md', 3); claim jsonb; mine jsonb; theirs jsonb;
begin
 claim:=pg_temp.as_person('pat', format('select fabrik.fabrik_claim_extraction(%L)', fa));
 if jsonb_array_length(claim->'claimed')<>3 then perform pg_temp.fail('Pat did not claim the new file''s 3 parts', claim); end if;
 update file_search.work_change set at=at-interval '2 minutes' where not settled;
 perform file_search.settle_work();
 select x into mine from jsonb_array_elements(pg_temp.as_person('pat', 'select fabrik.fabrik_work_status()')->'work') x where x->>'kind'='connections';
 select x into theirs from jsonb_array_elements(pg_temp.as_person('quinn', 'select fabrik.fabrik_work_status()')->'work') x where x->>'kind'='connections';
 if not (mine->'now') ? 'you' or not (theirs->'now') ? 'other' then
  perform pg_temp.fail('fabrik_work_status does not name the computer that holds parts for their connections', jsonb_build_object('pat', mine, 'quinn', theirs)); end if;
 raise notice 'ok - fabrik_work_status gives connections as % for Pat and % for Quinn while Pat''s computer holds parts', mine->'now', theirs->'now';
end $t$;

set session_replication_role=replica;
insert into storage.objects(id, bucket_id, name, metadata)
 select gen_random_uuid(), 'conn_a', 'backlog/f'||g||'.md', '{"eTag":"e"}' from generate_series(1,5000) g;
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
 select id, 'e', bucket_id, name, 'extracted', now() from storage.objects where bucket_id='conn_a' and name like 'backlog/%';
insert into file_search.chunk(version_id, object_id, ordinal, place, body, state, embedded_at)
 select v.version_id, v.object_id, i, 'Part '||i, 'Part '||i||' of '||v.name||'.', 'embedded', now()
 from file_search.file_version v cross join generate_series(0,9) i where v.bucket_id='conn_a' and v.name like 'backlog/%';
set session_replication_role=origin;
vacuum analyze file_search.chunk; vacuum analyze file_search.file_version; vacuum analyze storage.objects;
vacuum analyze file_search.chunk_extraction_attempt; vacuum analyze file_search.chunk_extraction;
insert into conn_check.f select 'backlog', id from storage.objects where bucket_id='conn_a' and name='backlog/f2500.md';

create function pg_temp.pages() returns table(rel regclass, pages bigint) language sql as $$
 select s.relid::regclass, s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read,0)+coalesce(s.idx_blks_hit,0)
 from pg_statio_all_tables s
 where s.relid in ('file_search.chunk'::regclass, 'file_search.file_version'::regclass, 'storage.objects'::regclass,
  'file_search.chunk_extraction_attempt'::regclass, 'file_search.graph_batch'::regclass)
$$;
create table conn_check.got (got jsonb, before jsonb, pages jsonb);
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
insert into conn_check.got(before) select jsonb_object_agg(rel::text, pages) from pg_temp.pages();
update conn_check.got set got=pg_temp.as_person('pat', format('select fabrik.fabrik_claim_extraction(%L)', (select v from conn_check.f where k='backlog')));
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
update conn_check.got g set pages=(select jsonb_object_agg(p.rel::text, p.pages-(g.before->>(p.rel::text))::bigint) from pg_temp.pages() p);
do $t$
declare g conn_check.got; total bigint;
begin
 select * into g from conn_check.got;
 select sum(value::bigint) into total from jsonb_each_text(g.pages);
 if jsonb_array_length(g.got->'claimed')<>10 or (g.got->'waiting'->>'parts')::int<>10000 or not (g.got->'waiting'->>'at_least')::boolean then
  perform pg_temp.fail('the claim over the backlog did not take 10 parts and count at least 10,000 waiting', g.got); end if;
 if total>4000 then perform pg_temp.fail('one claim over 50,000 waiting parts read '||total||' pages, more than 4,000', g.pages); end if;
 raise notice 'ok - one claim over 50,000 waiting parts takes 10, counts at least 10,000 and reads % pages: %', total, g.pages;
end $t$;

create table conn_check.hw (before jsonb, pages jsonb, got boolean);
update file_search.file_version set finished_at=clock_timestamp() where bucket_id='conn_a';
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
insert into conn_check.hw(before) select jsonb_object_agg(rel::text, pages) from pg_temp.pages();
update conn_check.hw set got=exists(select 1 from file_search.graph_waiting(array['conn_a']));
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
update conn_check.hw g set pages=(select jsonb_object_agg(p.rel::text, p.pages-(g.before->>(p.rel::text))::bigint) from pg_temp.pages() p);
do $t$
declare g conn_check.hw; total bigint;
begin
 select * into g from conn_check.hw;
 select sum(value::bigint) into total from jsonb_each_text(g.pages);
 if g.got then perform pg_temp.fail('the graph reader finds a part to take while every file''s text is younger than worker_wait()', g.pages); end if;
 if (g.pages->>'file_search.chunk')::bigint>50 or total>1000 then
  perform pg_temp.fail('the graph reader''s check over 50,000 young parts read '||total||' pages', g.pages); end if;
 raise notice 'ok - the graph reader''s check over 50,000 parts younger than worker_wait() finds none and reads % pages: %', total, g.pages;
end $t$;

do $$ begin raise notice 'PASS: connections on the device'; end $$;
