-- 0025-writes-in-batches
-- base: 9576444
-- redeploy: none

create or replace function file_search.split_sentences(p_version_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 insert into file_search.chunk_sentence(chunk_id, object_id, ordinal, body, held)
 select c.chunk_id, c.object_id, x.ordinal, x.body, (c.superseded or c.withheld or c.state='failed') from file_search.chunk c
 join storage.objects o on o.id=c.object_id left join file_search.indexed_bucket b on b.bucket_id=o.bucket_id
 cross join lateral file_search.sentences_of(c.body) x
 where c.version_id=p_version_id and coalesce(b.searched_by_default, true) on conflict (chunk_id, ordinal) do nothing;
 get diagnostics n=row_count;
 return n;
end $$;
drop trigger if exists sentence_held_at_insert on file_search.chunk_sentence;
drop function if exists file_search.sentence_held_at_insert();

create or replace function file_search.sentences_held_at_insert() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if exists(select 1 from new_rows n join file_search.chunk c on c.chunk_id=n.chunk_id
   where n.held is distinct from (c.superseded or c.withheld or c.state='failed')) then
  update file_search.chunk_sentence s set held=(c.superseded or c.withheld or c.state='failed')
   from new_rows n join file_search.chunk c on c.chunk_id=n.chunk_id
   where s.sentence_id=n.sentence_id and n.held is distinct from (c.superseded or c.withheld or c.state='failed');
 end if;
 return null;
end $$;
drop trigger if exists sentences_held_at_insert on file_search.chunk_sentence;
create trigger sentences_held_at_insert after insert on file_search.chunk_sentence
 referencing new table as new_rows for each statement execute function file_search.sentences_held_at_insert();
revoke all on function file_search.sentences_held_at_insert() from public, anon, authenticated;

create or replace function file_search.record_batch_for_device(p_claimant uuid, p_buckets text[], p_rows jsonb)
returns table(kind text, id uuid, outcome text, problem text, bucket text)
language plpgsql volatile set search_path=pg_catalog as $$
#variable_conflict use_column
declare
 shape constant text:='^\[[-+0-9.eE]+(,[-+0-9.eE]+)*\]$';
 uuid_shape constant text:='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
 too_long constant text:='fabrik refused the vector made on this computer: it is not of unit length, as gte-small makes it with normalising';
begin
 if p_claimant is null then raise exception 'A record names who claimed the rows' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_rows, 'null'))<>'array' or jsonb_array_length(p_rows) not between 1 and 50 then
  raise exception 'Give 1 to 50 rows, as a list' using errcode='22023'; end if;
 if exists(select 1 from jsonb_array_elements(p_rows) x
   where jsonb_typeof(x)<>'object' or coalesce(x->>'kind', '') not in ('chunk','sentence')
    or coalesce(x->>'id', '') !~ uuid_shape
    or (coalesce(jsonb_typeof(x->'embedding'), '')='string')=(coalesce(jsonb_typeof(x->'error'), '')='string')
    or (jsonb_typeof(x->'embedding')='string' and (replace(x->>'embedding', ' ', '') !~ shape
     or length(x->>'embedding')-length(replace(x->>'embedding', ',', ''))<>383)))
  or (select count(*) from jsonb_array_elements(p_rows))<>(select count(distinct (x->>'kind', x->>'id')) from jsonb_array_elements(p_rows) x) then
  raise exception 'Each row is {kind, id, embedding} or {kind, id, error}, once: kind chunk or sentence, and the embedding 384 numbers as ''[n,n,...]''' using errcode='22023';
 end if;

 return query
 with r as (select (x->>'id')::uuid as id, replace(x->>'embedding', ' ', '') as emb, x->>'error' as err from jsonb_array_elements(p_rows) x where x->>'kind'='chunk'),
 l as materialized (select c.chunk_id, c.claimed_by, c.claimed_at, c.state, c.object_id, f.bucket_id
  from file_search.chunk c join file_search.file_version f on f.version_id=c.version_id
  where c.chunk_id in (select r.id from r) order by c.chunk_id for update of c),
 d as materialized (select r.id, r.emb, l.bucket_id, case
   when l.chunk_id is null or l.claimed_by is distinct from p_claimant or not file_search.device_holds(l.claimed_at) then 'claim'
   when l.object_id is null or not coalesce(l.bucket_id=any(coalesce(p_buckets, '{}')), false) then 'scope'
   when l.state<>'waiting' then 'passed over'
   when r.emb is not null and abs(extensions.vector_norm(r.emb::extensions.vector)-1)<=0.001 then 'kept' else 'failed' end as outcome,
   coalesce(r.err, too_long) as err from r left join l on l.chunk_id=r.id),
 u as (update file_search.chunk c set
   embedding=case when d.outcome='kept' then d.emb::extensions.vector else c.embedding end,
   state=case when d.outcome='kept' then 'embedded' when c.attempts>=5 then 'failed' else 'waiting' end,
   embedded_at=case when d.outcome='kept' then clock_timestamp() else c.embedded_at end,
   error=case when d.outcome='kept' then null else left(d.err, 2000) end
  from d where c.chunk_id=d.id and d.outcome in ('kept','failed') returning 1)
 select 'chunk'::text, d.id, case when d.outcome in ('claim','scope') then 'refused' else d.outcome end,
  case d.outcome when 'claim' then 'Refused: this chunk is not claimed by you, or its claim is over 10 minutes old. Claim it again'
   when 'scope' then 'Refused: you may no longer make vectors for the scope this chunk is in' end,
  d.bucket_id from d;

 return query
 with r as (select (x->>'id')::uuid as id, replace(x->>'embedding', ' ', '') as emb, x->>'error' as err from jsonb_array_elements(p_rows) x where x->>'kind'='sentence'),
 l as materialized (select s.sentence_id, s.claimed_by, s.claimed_at, s.state, s.object_id, f.bucket_id
  from file_search.chunk_sentence s join file_search.chunk c on c.chunk_id=s.chunk_id
  join file_search.file_version f on f.version_id=c.version_id
  where s.sentence_id in (select r.id from r) order by s.sentence_id for update of s),
 d as materialized (select r.id, r.emb, l.bucket_id, case
   when l.sentence_id is null or l.claimed_by is distinct from p_claimant or not file_search.device_holds(l.claimed_at) then 'claim'
   when l.object_id is null or not coalesce(l.bucket_id=any(coalesce(p_buckets, '{}')), false) then 'scope'
   when l.state<>'waiting' then 'passed over'
   when r.emb is not null and abs(extensions.vector_norm(r.emb::extensions.vector)-1)<=0.001 then 'kept' else 'failed' end as outcome,
   coalesce(r.err, too_long) as err from r left join l on l.sentence_id=r.id),
 u as (update file_search.chunk_sentence s set
   embedding=case when d.outcome='kept' then d.emb::extensions.vector else s.embedding end,
   state=case when d.outcome='kept' then 'embedded' when s.attempts>=5 then 'failed' else 'waiting' end,
   embedded_at=case when d.outcome='kept' then clock_timestamp() else s.embedded_at end,
   error=case when d.outcome='kept' then null else left(d.err, 2000) end
  from d where s.sentence_id=d.id and d.outcome in ('kept','failed') returning 1)
 select 'sentence'::text, d.id, case when d.outcome in ('claim','scope') then 'refused' else d.outcome end,
  case d.outcome when 'claim' then 'Refused: this sentence is not claimed by you, or its claim is over 10 minutes old. Claim it again'
   when 'scope' then 'Refused: you may no longer make vectors for the scope this sentence is in' end,
  d.bucket_id from d;
end $$;
revoke all on function file_search.record_batch_for_device(uuid,text[],jsonb) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0025-writes-in-batches') on conflict (id) do nothing;
