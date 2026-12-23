\set ON_ERROR_STOP on
create schema claim_check authorization postgres;
set role postgres;
create table claim_check.who (k text primary key, auth uuid, actor uuid);
do $f$
declare h uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); admin_id uuid; person_id uuid; a uuid; b uuid;
begin
 insert into auth.users(id) values (h), (p);
 admin_id:=fabrik_private.provision_first_administrator(h, 'Claim check administrator');
 person_id:=fabrik_private.provision_actor(admin_id, p, 'Claim check person', 'human', null, 'restricted', false);
 insert into fabrik.scope(code, display_name, description, created_by) values ('claim_a', 'Claim A', 'Claim check', admin_id) returning scope_id into a;
 insert into fabrik.scope(code, display_name, description, created_by) values ('claim_b', 'Claim B', 'Claim check', admin_id) returning scope_id into b;
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), person_id, a, array['evidence'], null::uuid, array['read'],
  null::timestamptz, 'Claim check read grant', false);
 perform fabrik_private.provision_grant(admin_id, gen_random_uuid(), person_id, b, array['evidence'], null::uuid,
  array['read','create','edit'], null::timestamptz, 'Claim check change grant', false);
 insert into claim_check.who values ('admin', h, admin_id), ('person', p, person_id);
end $f$;

create function pg_temp.as_person(p_who text, p_sql text) returns jsonb language plpgsql as $$
declare got jsonb;
begin
 perform set_config('request.jwt.claims', jsonb_build_object('sub', (select auth from claim_check.who where k=p_who), 'role', 'authenticated')::text, true);
 execute 'set local role authenticated';
 execute p_sql into got;
 execute 'reset role';
 perform set_config('request.jwt.claims', '', true);
 return got;
end $$;
create function pg_temp.fail(p_what text, p_got anyelement) returns void language plpgsql as $$
begin raise exception 'FAIL: %: %', p_what, p_got; end $$;
reset role;

set session_replication_role=replica;
insert into storage.objects(id, bucket_id, name, metadata)
 select gen_random_uuid(), 'claim_a', 'files/f'||g||'.md', '{"eTag":"e"}' from generate_series(1,10000) g;
insert into storage.objects(id, bucket_id, name, metadata) values (gen_random_uuid(), 'claim_b', 'files/small.md', '{"eTag":"e"}');
insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at)
 select id, 'e', bucket_id, name, 'extracted', now() from storage.objects where bucket_id in ('claim_a','claim_b');
insert into file_search.chunk(version_id, object_id, ordinal, place, body, state, embedded_at)
 select v.version_id, v.object_id, i, 'Part '||i, 'Part '||i||' of '||v.name||'.',
  case when i<6 and v.bucket_id='claim_a' then 'embedded' else 'waiting' end, now()
 from file_search.file_version v cross join generate_series(0,9) i where v.bucket_id='claim_a' or (v.bucket_id='claim_b' and i<5);
insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body)
 select c.chunk_id, c.object_id, k, 'Sentence '||k||'.' from file_search.chunk c cross join generate_series(0,2) k
 where c.state='embedded';
set session_replication_role=origin;
vacuum analyze file_search.chunk; vacuum analyze file_search.chunk_sentence;
vacuum analyze file_search.file_version; vacuum analyze storage.objects;

create function pg_temp.pages() returns table(rel regclass, pages bigint) language sql as $$
 select s.relid::regclass, s.heap_blks_read+s.heap_blks_hit+coalesce(s.idx_blks_read,0)+coalesce(s.idx_blks_hit,0)
 from pg_statio_all_tables s
 where s.relid in ('file_search.chunk'::regclass, 'file_search.chunk_sentence'::regclass, 'storage.objects'::regclass,
  'file_search.file_version'::regclass)
$$;
create table claim_check.got (step text primary key, got jsonb, before jsonb, pages jsonb);
create function pg_temp.before(p_step text) returns void language sql as $$
 insert into claim_check.got(step, before) select p_step, jsonb_object_agg(rel::text, pages) from pg_temp.pages()
$$;
create function pg_temp.call(p_step text, p_who text, p_sql text) returns void language plpgsql as $$
begin update claim_check.got set got=pg_temp.as_person(p_who, p_sql) where step=p_step; end $$;
create function pg_temp.after(p_step text) returns void language sql as $$
 update claim_check.got g set pages=(select jsonb_object_agg(p.rel::text, p.pages-(g.before->>(p.rel::text))::bigint) from pg_temp.pages() p)
 where g.step=p_step
$$;
create function pg_temp.bounded(p_step text, p_most bigint) returns jsonb language plpgsql as $$
declare g claim_check.got; total bigint;
begin
 select * into g from claim_check.got where step=p_step;
 select sum(value::bigint) into total from jsonb_each_text(g.pages);
 if total>p_most then perform pg_temp.fail(p_step||' read '||total||' pages, more than '||p_most, g.pages); end if;
 raise notice 'ok - % read % pages: %', p_step, total, g.pages;
 return g.got;
end $$;

vacuum file_search.chunk; vacuum file_search.chunk_sentence;
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.before('the count');
select pg_temp.call('the count', 'admin', 'select fabrik.fabrik_claim_embedding(0)');
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.after('the count');
do $t$
declare got jsonb:=pg_temp.bounded('the count', 8000);
begin
 if (got->'waiting'->>'chunks')::int<>10000 or (got->'waiting'->>'sentences')::int<>10000
  or not coalesce((got->'waiting'->>'at_least')::boolean, false) or jsonb_array_length(got->'claimed')<>0 then
  perform pg_temp.fail('the count did not give at least 10,000 parts and 10,000 sentences waiting, claiming none', got); end if;
 raise notice 'ok - the count gives at least 10,000 parts and 10,000 sentences waiting, and claims none';
end $t$;

vacuum file_search.chunk; vacuum file_search.chunk_sentence;
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.before('a narrow count');
select pg_temp.call('a narrow count', 'person', 'select fabrik.fabrik_claim_embedding(0)');
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.after('a narrow count');
do $t$
declare got jsonb:=pg_temp.bounded('a narrow count', 8000);
begin
 if (got->'waiting'->>'chunks')::int<>5 or (got->'waiting'->>'sentences')::int<>0 or (got->'waiting'->>'at_least')::boolean then
  perform pg_temp.fail('the person''s own count did not give their 5 parts', got->'waiting'); end if;
 if (got->'waiting_for_others'->>'chunks')::int<>10000 or (got->'waiting_for_others'->>'sentences')::int<>10000
  or not coalesce((got->'waiting_for_others'->>'at_least')::boolean, false) then
  perform pg_temp.fail('the person''s count of the scope they only read did not give at least 10,000 parts and sentences', got->'waiting_for_others'); end if;
 raise notice 'ok - a person who changes one small scope counts its 5 parts, and at least 10,000 in the scope they only read';
end $t$;

vacuum file_search.chunk; vacuum file_search.chunk_sentence;
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.before('a claim of parts');
select pg_temp.call('a claim of parts', 'admin', 'select fabrik.fabrik_claim_embedding(50)');
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.after('a claim of parts');
do $t$
declare got jsonb:=pg_temp.bounded('a claim of parts', 8000);
begin
 if jsonb_array_length(got->'claimed')<>50 or exists(select 1 from jsonb_array_elements(got->'claimed') x where x->>'kind'<>'chunk') then
  perform pg_temp.fail('a claim of 50 did not take 50 parts', got->'claimed'); end if;
 raise notice 'ok - a claim of 50 takes 50 waiting parts';
end $t$;

vacuum file_search.chunk; vacuum file_search.chunk_sentence;
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.before('a claim in one file');
select pg_temp.call('a claim in one file', 'person', 'select fabrik.fabrik_claim_embedding(50)');
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.after('a claim in one file');
do $t$
declare got jsonb:=pg_temp.bounded('a claim in one file', 8000);
begin
 if jsonb_array_length(got->'claimed')<>5 then perform pg_temp.fail('a claim in a scope of one file did not take its 5 parts', got->'claimed'); end if;
 raise notice 'ok - a claim in a scope of one file takes its 5 parts';
end $t$;

set session_replication_role=replica;
update file_search.chunk set state='embedded', claimed_by=null, claimed_at=null where state='waiting';
set session_replication_role=origin;
vacuum analyze file_search.chunk;
vacuum file_search.chunk; vacuum file_search.chunk_sentence;
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.before('a claim of sentences');
select pg_temp.call('a claim of sentences', 'admin', 'select fabrik.fabrik_claim_embedding(50)');
select pg_stat_force_next_flush();
select pg_stat_clear_snapshot();
select pg_temp.after('a claim of sentences');
do $t$
declare got jsonb:=pg_temp.bounded('a claim of sentences', 8000);
begin
 if jsonb_array_length(got->'claimed')<>50 or exists(select 1 from jsonb_array_elements(got->'claimed') x where x->>'kind'<>'sentence') then
  perform pg_temp.fail('a claim of 50 with only sentences waiting did not take 50 sentences', got->'claimed'); end if;
 if (got->'waiting'->>'chunks')::int<>0 then
  perform pg_temp.fail('the count after every part had its vector still gave parts waiting', got->'waiting'); end if;
 raise notice 'ok - with only sentences waiting, a claim of 50 takes 50 sentences';
end $t$;

do $t$ begin raise notice 'PASS: claim backlog'; end $t$;
