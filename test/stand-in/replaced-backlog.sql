-- File search's upgrade 0028-drop-replaced: the schedule deletes the text of versions replaced before the upgrade, 50
-- files or records a run. One run reads each table through its indexes however long the list is. Here 2,000 files hold
-- 5 read versions each, and 100 records 3 each. Each version has 2 parts with their sections, sentences and graph
-- sources.
--
-- The upgrade lists each file's and record's latest version, and one drop_replaced_backlog(50) deletes the older text of
-- 50 of them. Each file's count of parts in work_tally still matches its latest version's parts after the run. run.sh
-- runs it as supabase_admin on its own copy of a new build, with the upgrade's path as :upgrade and 0029's as :repair.
-- It ends in a PASS notice, and a failure is an error.
\set ON_ERROR_STOP on
create schema replaced_check authorization postgres;
create function pg_temp.fail(p_what text, p_got anyelement) returns void language plpgsql as $$
begin raise exception 'FAIL: %: %', p_what, p_got; end $$;

-- The backlog is written past the triggers, as a project's years of uploads left it. Each file's 5 contents were read
-- one after another. Each record's earlier versions were retired by queue_record, with their text kept. Each part names an entity
-- of its own version, and the file's first part in each version names the entity all its versions share.
set session_replication_role=replica;
insert into storage.buckets(id, name, public) values ('replaced_a', 'replaced_a', false);
insert into file_search.indexed_bucket(bucket_id) values ('replaced_a');
insert into storage.objects(id, bucket_id, name, metadata)
 select gen_random_uuid(), 'replaced_a', 'sessions/s'||g||'.md', '{"eTag":"e5"}' from generate_series(1,2000) g;
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at, queued_at)
 select o.id, 'e'||k, o.bucket_id, o.name, 'extracted', now(), now()-interval '1 day'+k*interval '1 minute'
 from storage.objects o cross join generate_series(1,5) k where o.bucket_id='replaced_a';
insert into file_search.file_version(record_id, record_version_id, version_number, content_tag, bucket_id, name, state, finished_at,
  queued_at, error)
 select r.id, gen_random_uuid(), k, 'version '||k, 'replaced_a', 'Record '||r.g, case when k<3 then 'retired' else 'extracted' end, now(),
  now()-interval '1 day'+k*interval '1 minute', case when k<3 then 'A newer version of the record replaced it' end
 from (select gen_random_uuid() as id, g from generate_series(1,100) g) r cross join generate_series(1,3) k;
insert into file_search.section(version_id, object_id, record_id, ordinal, place, body)
 select v.version_id, v.object_id, v.record_id, 0, 'A', 'Notes of '||v.name||', '||v.content_tag||'.' from file_search.file_version v
 where v.bucket_id='replaced_a';
insert into file_search.chunk(version_id, object_id, record_id, ordinal, place, body, state, embedded_at, section_ordinal)
 select v.version_id, v.object_id, v.record_id, i, 'A', 'Part '||i||' of '||v.name||', '||v.content_tag||'.', 'embedded', now(), 0
 from file_search.file_version v cross join generate_series(0,1) i where v.bucket_id='replaced_a';
insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body, state)
 select c.chunk_id, c.object_id, k, 'Sentence '||k||'.', 'embedded' from file_search.chunk c cross join generate_series(0,1) k
 where c.object_id is not null and c.body like '%sessions/s%';
insert into file_search.entity(entity_id, name, entity_type, name_key, type_key, state)
 select gen_random_uuid(), 'Topic of '||c.chunk_id, 'topic', 'topic of '||c.chunk_id, 'topic', 'waiting'
 from file_search.chunk c where c.object_id is not null and c.body like '%sessions/s%';
insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by)
 select e.entity_id, c.chunk_id, c.object_id, e.name, 'topic', 'A topic.', gen_random_uuid()
 from file_search.chunk c join file_search.entity e on e.name='Topic of '||c.chunk_id;
insert into file_search.entity(entity_id, name, entity_type, name_key, type_key, state)
 select gen_random_uuid(), 'Owner of '||o.name, 'person', 'owner of '||o.name, 'person', 'waiting'
 from storage.objects o where o.bucket_id='replaced_a';
insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by)
 select e.entity_id, c.chunk_id, c.object_id, e.name, 'person', 'The owner.', gen_random_uuid()
 from file_search.chunk c join storage.objects o on o.id=c.object_id join file_search.entity e on e.name='Owner of '||o.name
 where c.ordinal=0;
insert into file_search.relation(relation_id, source_id, target_id)
 select gen_random_uuid(), s.entity_id, t.entity_id from file_search.entity_source s join file_search.entity_source t on t.chunk_id=s.chunk_id
 where s.entity_type='person' and t.entity_type='topic';
insert into file_search.relation_source(relation_id, chunk_id, object_id, description, saved_by)
 select r.relation_id, t.chunk_id, t.object_id, 'The owner wrote it.', gen_random_uuid()
 from file_search.relation r join file_search.entity_source t on t.entity_id=r.target_id;
-- A copy of a connected system, taken twice, keeps both versions' text and is never listed.
insert into storage.objects(id, bucket_id, name, metadata) values (gen_random_uuid(), 'replaced_a', 'sources/shop/orders.parquet', '{"eTag":"c2"}');
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at, queued_at)
 select o.id, 'c'||k, o.bucket_id, o.name, 'extracted', now(), now()-interval '1 day'+k*interval '1 minute'
 from storage.objects o cross join generate_series(1,2) k where o.name='sources/shop/orders.parquet';
insert into file_search.chunk(version_id, object_id, ordinal, place, body, state, embedded_at, row_source, row_object, row_key)
 select v.version_id, v.object_id, 0, 'row 1', 'Order 1, '||v.content_tag||'.', 'embedded', now(), 'shop', 'orders', '1'
 from file_search.file_version v where v.name='sources/shop/orders.parquet';
set session_replication_role=origin;

-- Each file's running counts, as upgrade 0027-graph-tally left them, folded into work_tally as the schedule does.
create function pg_temp.settle() returns void language plpgsql as $$
begin
 update file_search.work_change set at=at-interval '2 minutes' where not settled;
 perform file_search.settle_work();
 if exists (select 1 from file_search.work_change where not settled) then
  perform pg_temp.fail('settle_work left changes unfolded', (select count(*) from file_search.work_change where not settled)); end if;
end $$;
select file_search.work_recount_graph(array(select id from storage.objects where bucket_id='replaced_a'));
select pg_temp.settle();

-- The upgrade lists each file's and record's latest version, once, run twice as an administrator may.
set role postgres;
\i :upgrade
\i :upgrade
reset role;
do $t$
begin
 if (select count(*) from file_search.replaced_backlog)<>2100
  or exists(select 1 from file_search.replaced_backlog b join file_search.file_version v on v.version_id=b.version_id
   where v.content_tag not in ('e5','version 3')) then
  perform pg_temp.fail('the upgrade did not list the latest version of each of the 2,000 files and 100 records',
   (select count(*) from file_search.replaced_backlog)); end if;
 raise notice 'ok - the upgrade lists the latest version of each of the 2,000 files and 100 records, and no copy of a connected system';
end $t$;
create table replaced_check.picked as select version_id from file_search.replaced_backlog order by version_id limit 50;

-- What one run reads of each of file search's tables: the pages of its heap and indexes, its sequential scans and the
-- rows it reads. The statistics are written when a statement ends, so the run is measured in
-- three: before, the run and after.
create function pg_temp.reads() returns table(rel text, pages bigint, scans bigint, rows bigint) language sql as $$
 select s.relid::regclass::text, s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read,0)+coalesce(s.idx_blks_hit,0),
  t.seq_scan, coalesce(t.seq_tup_read,0)+coalesce(t.idx_tup_fetch,0)
 from pg_statio_all_tables s join pg_stat_all_tables t on t.relid=s.relid where s.schemaname='file_search'
$$;
create table replaced_check.got (before jsonb, chunks integer, reads jsonb);
vacuum analyze file_search.chunk; vacuum analyze file_search.chunk_sentence; vacuum analyze file_search.section;
vacuum analyze file_search.file_version; vacuum analyze file_search.entity_source; vacuum analyze file_search.relation_source;
vacuum analyze file_search.entity; vacuum analyze file_search.relation; vacuum analyze file_search.replaced_backlog;
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
insert into replaced_check.got(before) select jsonb_object_agg(r.rel, jsonb_build_array(r.pages, r.scans, r.rows)) from pg_temp.reads() r;
update replaced_check.got set chunks=file_search.drop_replaced_backlog(50);
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
update replaced_check.got g set reads=(select jsonb_object_agg(r.rel, jsonb_build_object(
  'pages', r.pages-(g.before->r.rel->>0)::bigint, 'scans', r.scans-(g.before->r.rel->>1)::bigint,
  'rows', r.rows-(g.before->r.rel->>2)::bigint, 'of', c.reltuples::bigint))
 from pg_temp.reads() r join pg_class c on c.oid=r.rel::regclass);

-- A run that read the backlog whole would scan the parts, their sentences, sections and graph sources, or read most of
-- their rows. One run deletes the older parts of 50 files or records, at most 400 of the backlog's 16,400. It reads each
-- table through its indexes, with no sequential scan, and reads at most a quarter of its rows.
do $t$
declare g replaced_check.got; t text; r jsonb;
begin
 select * into g from replaced_check.got;
 if g.chunks<1 or g.chunks>400 then perform pg_temp.fail('one run did not delete the older parts of 50 files or records', g.chunks); end if;
 foreach t in array array['file_search.chunk','file_search.chunk_sentence','file_search.section','file_search.entity_source',
  'file_search.relation_source','file_search.entity','file_search.relation','file_search.file_version'] loop
  r:=g.reads->t;
  if (r->>'scans')::bigint>0 or (r->>'rows')::bigint>(r->>'of')::bigint/4 then
   perform pg_temp.fail('one run read '||t||' whole', g.reads); end if;
 end loop;
 raise notice 'ok - one run deleted % older parts through the indexes: %', g.chunks,
  (select jsonb_object_agg(k, v) from jsonb_each(g.reads) e(k, v) where (v->>'pages')::bigint>0);
end $t$;

-- The 50 versions left the list. Their files' and records' older versions hold no parts, sections, sentences or graph
-- sources, and are retired with the reason. Their latest versions keep theirs. Every other file keeps its older text.
do $t$
declare n bigint;
begin
 if (select count(*) from file_search.replaced_backlog)<>2050
  or exists(select 1 from file_search.replaced_backlog b join replaced_check.picked p using (version_id)) then
  perform pg_temp.fail('the run did not take its 50 versions from the list', (select count(*) from file_search.replaced_backlog)); end if;
 create temp table older on commit drop as
  select o.version_id, o.object_id, o.record_id, o.state, o.error from replaced_check.picked p
  join file_search.file_version l on l.version_id=p.version_id
  join file_search.file_version o on (o.object_id=l.object_id or o.record_id=l.record_id) and o.queued_at<l.queued_at;
 if (select count(*) from older)<>(select 4*count(*) filter (where l.object_id is not null)+2*count(*) filter (where l.record_id is not null)
   from replaced_check.picked p join file_search.file_version l using (version_id)) then
  perform pg_temp.fail('the older versions of the 50 were not all found', (select count(*) from older)); end if;
 if exists(select 1 from older o join file_search.chunk c on c.version_id=o.version_id)
  or exists(select 1 from older o join file_search.section s on s.version_id=o.version_id)
  or exists(select 1 from older o join file_search.chunk_sentence s on s.object_id=o.object_id
   join file_search.chunk c on c.chunk_id=s.chunk_id where c.version_id=o.version_id) then
  perform pg_temp.fail('an older version of the 50 kept its text', (select count(*) from older)); end if;
 if exists(select 1 from older where state<>'retired' or error not in ('A newer content replaced it', 'A newer version of the record replaced it')) then
  perform pg_temp.fail('an older version of the 50 was not retired with its reason', (select jsonb_agg(distinct state||':'||coalesce(error,'')) from older)); end if;
 if exists(select 1 from replaced_check.picked p where (select count(*) from file_search.chunk c where c.version_id=p.version_id)<>2
   or (select count(*) from file_search.section s where s.version_id=p.version_id)<>1) then
  perform pg_temp.fail('a latest version of the 50 lost its text', 0); end if;
 if (select chunks from replaced_check.got)<>(select count(*) from older)*2 then
  perform pg_temp.fail('the run did not count the older parts it deleted', (select chunks from replaced_check.got)); end if;
 select count(*) into n from file_search.chunk c join file_search.file_version v using (version_id) where v.bucket_id='replaced_a';
 if n<>20602-(select chunks from replaced_check.got) then perform pg_temp.fail('the files and records not yet run lost older text', n); end if;
 if (select count(*) from file_search.chunk where row_source='shop')<>2 then
  perform pg_temp.fail('a copy of a connected system lost a version''s text', (select count(*) from file_search.chunk where row_source='shop')); end if;
 raise notice 'ok - the 50 left the list, their older versions hold no text and are retired, and the rest and the copy keep theirs';
end $t$;

-- The entities and relations only the older parts supported are deleted, and the one each file's versions share stays.
do $t$
begin
 if exists(select 1 from file_search.entity e where e.entity_type='topic' and not exists(select 1 from file_search.entity_source s where s.entity_id=e.entity_id))
  or exists(select 1 from file_search.relation r where not exists(select 1 from file_search.relation_source s where s.relation_id=r.relation_id)) then
  perform pg_temp.fail('an entity or relation no part supports was kept', 0); end if;
 if (select count(*) from file_search.entity where entity_type='person')<>2000 then
  perform pg_temp.fail('an entity a file''s latest version still names was deleted', (select count(*) from file_search.entity where entity_type='person')); end if;
 raise notice 'ok - the entities and relations only older parts supported are deleted, and the shared ones stay';
end $t$;

-- Each file's count of parts is still its latest version's parts.
select pg_temp.settle();
do $t$
declare bad bigint;
begin
 select count(*) into bad from storage.objects o
 where o.bucket_id='replaced_a'
  and coalesce((select w.waiting from file_search.work_tally w where w.object_id=o.id and w.kind='chunks'), 0)
   <>(select count(*) from file_search.chunk c where c.version_id=file_search.latest_version(o.id));
 if bad<>0 then perform pg_temp.fail('files whose count of parts is not their latest version''s parts', bad); end if;
 raise notice 'ok - each file''s count of parts is its latest version''s parts';
end $t$;

-- File search's upgrade 0029-current-content-first: files whose current content sits below a stale version, as 0028
-- left them. The earlier list is set aside, since the checks above are done with it. In each of 40 files the content
-- went back to its first one, which was read, after the second was read too. Each holds both versions' text. In 5 more
-- the current content was read and had no text, and in 5 it waits to be read. 10 files are in order, and so is a copy
-- of a connected system whose older copy is its current content.
delete from file_search.replaced_backlog;
set session_replication_role=replica;
insert into storage.buckets(id, name, public) values ('replaced_b', 'replaced_b', false);
insert into file_search.indexed_bucket(bucket_id) values ('replaced_b');
insert into storage.objects(id, bucket_id, name, metadata)
 select gen_random_uuid(), 'replaced_b', 'chats/c'||g||'.md', '{"eTag":"a"}'::jsonb from generate_series(1,40) g
 union all select gen_random_uuid(), 'replaced_b', 'scans/s'||g||'.md', '{"eTag":"a"}' from generate_series(1,5) g
 union all select gen_random_uuid(), 'replaced_b', 'drafts/d'||g||'.md', '{"eTag":"a"}' from generate_series(1,5) g
 union all select gen_random_uuid(), 'replaced_b', 'notes/n'||g||'.md', '{"eTag":"b"}' from generate_series(1,10) g
 union all select gen_random_uuid(), 'replaced_b', 'sources/shop/stock.parquet', '{"eTag":"a"}';
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at, queued_at)
 select o.id, t.tag, o.bucket_id, o.name,
  case when t.tag='a' and o.name like 'scans/%' then 'no_text' when t.tag='a' and o.name like 'drafts/%' then 'waiting' else 'extracted' end,
  case when not (t.tag='a' and o.name like 'drafts/%') then now() end, now()-interval '1 day'+t.k*interval '1 minute'
 from storage.objects o cross join (values ('a', 1), ('b', 2)) t(tag, k) where o.bucket_id='replaced_b';
insert into file_search.section(version_id, object_id, ordinal, place, body)
 select v.version_id, v.object_id, 0, 'A', 'Notes of '||v.name||', '||v.content_tag||'.' from file_search.file_version v
 where v.bucket_id='replaced_b' and v.state='extracted';
insert into file_search.chunk(version_id, object_id, ordinal, place, body, state, embedded_at, section_ordinal)
 select v.version_id, v.object_id, i, 'A', 'Part '||i||' of '||v.name||', '||v.content_tag||'.', 'embedded', now(), 0
 from file_search.file_version v cross join generate_series(0,1) i where v.bucket_id='replaced_b' and v.state='extracted';
set session_replication_role=origin;
create table replaced_check.before_repair as
 select v.version_id, v.queued_at from file_search.file_version v where v.bucket_id='replaced_b';

-- The repair, run twice as an administrator may, puts each current content on top and lists each that was read.
set role postgres;
\i :repair
create table replaced_check.after_once as select v.version_id, v.queued_at from file_search.file_version v where v.bucket_id='replaced_b';
\i :repair
reset role;
do $t$
declare bad bigint;
begin
 select count(*) into bad from storage.objects o
 where o.bucket_id='replaced_b' and (select v.content_tag from file_search.file_version v where v.object_id=o.id order by v.queued_at desc limit 1)
  <>o.metadata->>'eTag' and o.name not like 'sources/%';
 if bad<>0 then perform pg_temp.fail('files whose current content is not their newest version', bad); end if;
 if (select count(*) from file_search.replaced_backlog)<>45
  or exists(select 1 from file_search.replaced_backlog b join file_search.file_version v on v.version_id=b.version_id
   where v.content_tag<>'a' or v.name not similar to '(chats|scans)/%') then
  perform pg_temp.fail('the repair did not list the 45 current contents that were read', (select count(*) from file_search.replaced_backlog)); end if;
 if exists(select 1 from replaced_check.before_repair b join file_search.file_version v using (version_id)
   where v.queued_at<>b.queued_at and (v.name like 'notes/%' or v.name like 'sources/%' or v.content_tag='b')) then
  perform pg_temp.fail('the repair moved a version that was in order, or a copy of a connected system', 0); end if;
 if exists(select 1 from replaced_check.after_once a join file_search.file_version v using (version_id) where v.queued_at<>a.queued_at) then
  perform pg_temp.fail('the repair run again moved a version', 0); end if;
 raise notice 'ok - the repair puts each current content on top, lists the 45 that were read, and moves nothing else, run twice';
end $t$;

-- One run of the schedule leaves each listed file's text in its current content alone, and retires the other content.
do $t$
declare n integer;
begin
 n:=file_search.drop_replaced_backlog(50);
 if n<>90 or exists(select 1 from file_search.replaced_backlog) then
  perform pg_temp.fail('one run did not delete the 45 files'' stale parts', n); end if;
 if exists(select 1 from storage.objects o join file_search.file_version v on v.object_id=o.id
   where o.name similar to '(chats|scans)/%' and v.content_tag<>o.metadata->>'eTag'
    and (v.state<>'retired' or exists(select 1 from file_search.chunk c where c.version_id=v.version_id)
     or exists(select 1 from file_search.section s where s.version_id=v.version_id))) then
  perform pg_temp.fail('a stale version of a listed file kept its text or was not retired', 0); end if;
 if exists(select 1 from storage.objects o join file_search.file_version v on v.object_id=o.id and v.content_tag=o.metadata->>'eTag'
   where o.name like 'chats/%' and (select count(*) from file_search.chunk c where c.version_id=v.version_id)<>2) then
  perform pg_temp.fail('a current content lost its parts', 0); end if;
 if (select count(*) from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id
   where v.bucket_id='replaced_b' and v.content_tag='b' and (v.name like 'notes/%' or v.name like 'drafts/%' or v.name like 'sources/%'))<>32 then
  perform pg_temp.fail('a file not listed lost a version''s text', 0); end if;
 raise notice 'ok - one run deletes the stale text of the 45 listed files, retires those versions, and leaves the rest';
end $t$;

-- A current content that waits deletes the stale content's text once it is read.
do $t$
declare v record;
begin
 for v in select f.version_id from file_search.file_version f where f.name like 'drafts/%' and f.content_tag='a' loop
  perform file_search.record_file_text(v.version_id, 'extracted',
   '[{"ordinal":0,"place":"A","body":"Draft, read again.","section":0}]', null, '[{"ordinal":0,"place":"A","body":"Draft, read again."}]');
 end loop;
 if exists(select 1 from file_search.chunk c join file_search.file_version f on f.version_id=c.version_id
   where f.name like 'drafts/%' and f.content_tag='b')
  or (select count(*) from file_search.chunk c join file_search.file_version f on f.version_id=c.version_id
   where f.name like 'drafts/%' and f.content_tag='a')<>5 then
  perform pg_temp.fail('a waiting current content, once read, left the stale content''s text', 0); end if;
 raise notice 'ok - a waiting current content, once read, deletes the stale content''s text';
end $t$;

do $$ begin raise notice 'PASS: replaced backlog'; end $$;
