-- 0017-intake
-- base: 54dc063
-- A copy of a connected system is searched by its rows. The intake, which writes each Parquet copy under sources/,
-- gives take_rows the copy's text as sections and chunks, one section per row, and each chunk names its row's source,
-- object and key, and the SHA-256 of its text. take_rows records them as the copy's extracted version, so the worker
-- never reads the copy. Only the newest copy of a row is searched: the chunks of the same key in the same bucket from
-- an older copy are superseded, and a chunk whose text matches an embedded chunk of the same key takes its vectors.
-- Deleting a copy brings back the newest earlier copy of each key it held. A search's hit names its row. A superseded
-- chunk and its sentences wait for no vector and no graph: the claims, the worker's views and the counts leave them out.
-- So does a withheld chunk, a saved attachment's of an email triage found suspect, and a search leaves it out.
-- The same text is in file-search.sql. Safe to run twice. Run as postgres.

-- ===================================================================
-- The rows of connected systems' copies, from upgrade 0017-intake.
-- ===================================================================
-- A row's chunks name its source, object and key, and the SHA-256 of their text. A row's older chunks are superseded,
-- and a search leaves them out. A withheld chunk is a saved attachment's, of an email triage found suspect: it stays,
-- and is never searched, embedded or read for the graph.
alter table file_search.chunk add column if not exists row_source text, add column if not exists row_object text,
 add column if not exists row_key text, add column if not exists body_hash text,
 add column if not exists superseded boolean not null default false,
 add column if not exists withheld boolean not null default false;
create index if not exists chunk_row on file_search.chunk(row_source, row_object, row_key) where row_key is not null;

-- Marks superseded every chunk of each row a stored file's chunks hold, in the bucket p_bucket, except the chunks of the
-- newest copy still stored: the one stored last, then the one taken last. Returns how many chunks changed.
create or replace function file_search.settle_rows(p_bucket text, p_object_id uuid) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer;
begin
 with keys as (
  select distinct c.row_source, c.row_object, c.row_key from file_search.file_version f
  join file_search.chunk c on c.version_id=f.version_id
  where f.object_id=p_object_id and c.row_key is not null),
 held as (
  select c.chunk_id, c.row_source, c.row_object, c.row_key, c.version_id, o.created_at, f.queued_at
  from keys k join file_search.chunk c on c.row_source=k.row_source and c.row_object=k.row_object and c.row_key=k.row_key
  join file_search.file_version f on f.version_id=c.version_id and f.bucket_id=p_bucket
  left join storage.objects o on o.id=f.object_id and f.state not in ('retired','purged')),
 newest as (
  select distinct on (h.row_source, h.row_object, h.row_key) h.row_source, h.row_object, h.row_key, h.version_id
  from held h where h.created_at is not null
  order by h.row_source, h.row_object, h.row_key, h.created_at desc, h.queued_at desc, h.version_id),
 settled as (
  select h.chunk_id, n.version_id is distinct from h.version_id as superseded from held h
  left join newest n on n.row_source=h.row_source and n.row_object=h.row_object and n.row_key=h.row_key)
 update file_search.chunk c set superseded=s.superseded from settled s
 where c.chunk_id=s.chunk_id and c.superseded is distinct from s.superseded;
 get diagnostics n=row_count;
 return n;
end $$;

-- Records the text of a copy of a connected system, a Parquet file under sources/ in an indexed bucket, as the intake
-- made it: p_sections is [{ordinal, place, body}], one per row, and p_chunks [{ordinal, place, body, section, row_key,
-- body_hash}]. The copy's current content gets an extracted version, read by the chunker the worker has now, and its
-- sentences wait for their vectors. A chunk whose body_hash matches an embedded chunk of the same row in the same bucket
-- takes that chunk's vector, and each of its sentences the vector of the same sentence there. The older chunks of each
-- row are then superseded. Taking the same content twice gives the version the first made. Only the intake calls it,
-- connected as postgres. Returns the version, how many chunks it holds, and how many took an earlier vector.
create or replace function file_search.take_rows(p_bucket text, p_name text, p_source text, p_object text, p_sections jsonb, p_chunks jsonb)
returns jsonb language plpgsql volatile set search_path=pg_catalog as $$
declare obj uuid; tag text; v file_search.file_version; n integer; reused integer;
begin
 if coalesce(btrim(p_source), '')='' or coalesce(btrim(p_object), '')='' then
  raise exception 'A copy''s rows name their source and object' using errcode='22023'; end if;
 if not (starts_with(coalesce(p_name, ''), 'sources/') and lower(p_name) like '%.parquet') then
  raise exception 'take_rows records a copy of a connected system, a Parquet file under sources/' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_sections, 'null'))<>'array' or jsonb_typeof(coalesce(p_chunks, 'null'))<>'array' then
  raise exception 'A copy''s sections and chunks are lists' using errcode='22023'; end if;
 if not exists (select 1 from file_search.indexed_bucket b where b.bucket_id=p_bucket) then
  raise exception 'The bucket % is not indexed', p_bucket using errcode='22023'; end if;
 select o.id, coalesce(o.metadata->>'eTag', o.updated_at::text) into obj, tag from storage.objects o
 where o.bucket_id=p_bucket and o.name=p_name order by o.created_at desc limit 1;
 if obj is null then raise exception 'No file "%" in the bucket %', p_name, p_bucket using errcode='22023'; end if;
 select * into v from file_search.file_version f where f.object_id=obj and f.content_tag=tag for update;
 if v.version_id is not null then
  if v.state='purged' or not exists (select 1 from file_search.chunk c where c.version_id=v.version_id) then
   raise exception 'This copy''s text was recorded before and is gone: store the copy again' using errcode='55000'; end if;
  if v.state<>'extracted' then
   update file_search.file_version set state='extracted', error=null, finished_at=clock_timestamp() where version_id=v.version_id;
   perform file_search.settle_rows(p_bucket, obj);
  end if;
  return jsonb_build_object('version_id', v.version_id, 'chunks', (select count(*) from file_search.chunk c where c.version_id=v.version_id),
   'reused', 0, 'taken_before', true);
 end if;
 insert into file_search.file_version(object_id, content_tag, bucket_id, name, state, finished_at, chunker)
 values (obj, tag, p_bucket, p_name, 'extracted', clock_timestamp(), file_search.current_chunker()) returning * into v;
 insert into file_search.section(version_id, object_id, ordinal, place, body)
 select v.version_id, obj, (x->>'ordinal')::integer, x->>'place', x->>'body' from jsonb_array_elements(p_sections) x;
 insert into file_search.chunk(version_id, object_id, ordinal, place, body, section_ordinal, row_source, row_object, row_key, body_hash)
 select v.version_id, obj, (x->>'ordinal')::integer, x->>'place', x->>'body', (x->>'section')::integer, p_source, p_object,
  nullif(x->>'row_key', ''), coalesce(nullif(x->>'body_hash', ''), encode(sha256(convert_to(x->>'body', 'UTF8')), 'hex'))
 from jsonb_array_elements(p_chunks) x;
 get diagnostics n=row_count;
 -- The same text of the same row, already embedded, gives its vector.
 update file_search.chunk c set embedding=o.embedding, state='embedded', embedded_at=clock_timestamp(), error=null
 from file_search.chunk o join file_search.file_version f on f.version_id=o.version_id and f.bucket_id=p_bucket
 where c.version_id=v.version_id and c.row_key is not null and o.row_source=c.row_source and o.row_object=c.row_object
  and o.row_key=c.row_key and o.body_hash=c.body_hash and o.version_id<>v.version_id and o.state='embedded' and o.embedding is not null;
 get diagnostics reused=row_count;
 perform file_search.split_sentences(v.version_id);
 update file_search.chunk_sentence s set embedding=e.embedding, state='embedded', embedded_at=clock_timestamp(), error=null
 from file_search.chunk c, file_search.chunk o, file_search.file_version f, file_search.chunk_sentence e
 where c.version_id=v.version_id and s.chunk_id=c.chunk_id and s.state='waiting' and c.state='embedded'
  and o.row_source=c.row_source and o.row_object=c.row_object and o.row_key=c.row_key and o.body_hash=c.body_hash
  and o.version_id<>v.version_id and f.version_id=o.version_id and f.bucket_id=p_bucket
  and e.chunk_id=o.chunk_id and e.body=s.body and e.state='embedded' and e.embedding is not null;
 perform file_search.settle_rows(p_bucket, obj);
 return jsonb_build_object('version_id', v.version_id, 'chunks', n, 'reused', reused);
end $$;
revoke all on function file_search.settle_rows(text,uuid), file_search.take_rows(text,text,text,text,jsonb,jsonb) from public, anon, authenticated;

-- A superseded chunk, an older copy's of a row, and a withheld one, a suspect email's attachment's, are never searched,
-- so neither they nor their sentences wait for a vector or a graph: the claims, the worker's views and the counts of
-- what waits leave them out.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and not w.superseded and not w.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_chunk from public, anon, authenticated;

create or replace view file_search.claimable_sentence with (security_invoker=true) as
 select w.* from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
 join file_search.file_version v on v.version_id=c.version_id
 where w.state='waiting' and c.state='embedded' and not c.superseded and not c.withheld and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait();
revoke all on file_search.claimable_sentence from public, anon, authenticated;

create or replace function file_search.claim_chunks(p_limit integer, p_call bigint default null)
returns table(chunk_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with picked as materialized (
  select w.chunk_id from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
  where w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and v.state not in ('retired','purged')
   and (w.object_id is null or coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait())
  order by w.chunk_id limit greatest(1, least(p_limit, 50)) for update of w skip locked for share of v skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.version_id, c.object_id, c.record_id, c.body),
 noted as (
  insert into file_search.worker_claim(call_id, version_id, chunk_id, object_id, record_id)
  select p_call, c.version_id, c.chunk_id, c.object_id, c.record_id from claimed c where p_call is not null)
 select c.chunk_id, c.body from claimed c
$$;
revoke all on function file_search.claim_chunks(integer,bigint) from public, anon, authenticated;

create or replace function file_search.claim_sentences(p_limit integer, p_chars integer)
returns table(sentence_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with locked as materialized (
  select w.sentence_id, w.body, w.last_attempt_at, w.chunk_id, w.ordinal
  from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and c.state='embedded' and not c.superseded and not c.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at)
   and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait()
  order by w.last_attempt_at nulls first, w.chunk_id, w.ordinal limit greatest(1, least(p_limit, 50))
  for update of w skip locked),
 picked as materialized (
  select l.sentence_id from (select l.sentence_id, row_number() over k as n, sum(length(l.body)) over k as total
   from locked l
   window k as (order by l.last_attempt_at nulls first, l.chunk_id, l.ordinal rows between unbounded preceding and current row)) l
  where l.n=1 or l.total<=p_chars)
 update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp()
 from picked p where s.sentence_id=p.sentence_id
 returning s.sentence_id, s.body
$$;
revoke all on function file_search.claim_sentences(integer,integer) from public, anon, authenticated;

create or replace function file_search.claim_for_device(p_claimant uuid, p_buckets text[], p_limit integer, p_object uuid default null)
returns table(kind text, id uuid, body text)
language plpgsql volatile set search_path=pg_catalog as $$
declare n integer:=greatest(0, least(coalesce(p_limit, 50), 50)); got integer;
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 return query
 with picked as materialized (
  select w.chunk_id from file_search.chunk w
  where w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and w.object_id is not null and (p_object is null or w.object_id=p_object)
   and exists (select 1 from file_search.file_version v
    where v.version_id=w.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  order by w.chunk_id limit n for update of w skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.body)
 select 'chunk'::text, c.chunk_id, c.body from claimed c;
 get diagnostics got=row_count;
 n:=n-got;
 if n=0 then return; end if;
 return query
 with picked as materialized (
  select w.sentence_id from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and w.attempts<5 and c.state='embedded' and not c.superseded and not c.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and (p_object is null or w.object_id=p_object)
   and exists (select 1 from file_search.file_version v
    where v.version_id=c.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  order by w.chunk_id, w.ordinal limit n for update of w skip locked),
 claimed as (
  update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where s.sentence_id=p.sentence_id
  returning s.sentence_id, s.body)
 select 'sentence'::text, c.sentence_id, c.body from claimed c;
end $$;

create or replace function file_search.waiting_for_device(p_buckets text[]) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object(
  'chunks', (select count(*) from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
   where w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld and w.object_id is not null and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets)),
  'sentences', (select count(*) from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
   join file_search.file_version v on v.version_id=c.version_id
   where w.state='waiting' and w.attempts<5 and c.state in ('waiting','embedded') and not c.superseded and not c.withheld and v.state not in ('retired','purged')
    and v.bucket_id=any(p_buckets)))
$$;

create or replace function file_search.graph_waiting(p_buckets text[]) returns table(chunk_id uuid, bucket_id text, name text, ordinal integer)
language sql stable set search_path=pg_catalog as $$
 with held as (select unnest(b.chunks) as chunk_id from file_search.graph_batch b where b.closed_at is null),
 latest as (
  select distinct on (f.object_id) f.version_id, f.object_id, f.state
  from file_search.file_version f where f.state not in ('retired','purged')
  order by f.object_id, f.queued_at desc)
 select c.chunk_id, o.bucket_id, o.name, c.ordinal
 from latest l join storage.objects o on o.id=l.object_id and o.bucket_id=any(p_buckets)
 join file_search.chunk c on c.version_id=l.version_id and not c.superseded and not c.withheld
 where l.state='extracted'
  and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
  and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
  and not exists (select 1 from held h where h.chunk_id=c.chunk_id)
$$;

create or replace function file_search.unextracted(p_bucket text, p_limit integer) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare result jsonb;
begin
 if p_limit is null or p_limit not between 1 and 50 then raise exception 'Limit must be 1 through 50' using errcode='22023'; end if;
 with latest as (
  select distinct on (f.object_id) f.version_id, f.object_id, f.state
  from file_search.file_version f where f.state not in ('retired','purged')
  order by f.object_id, f.queued_at desc),
 files as (
  select l.version_id, l.state, o.name from latest l join storage.objects o on o.id=l.object_id where o.bucket_id=p_bucket),
 unread as (
  select c.chunk_id, c.ordinal, c.place, c.body, f.name, t.state as attempt_state, t.error,
   c.chunk_id in (select file_search.graph_held_chunks()) as held
  from file_search.chunk c join files f on f.version_id=c.version_id and f.state='extracted'
  left join file_search.chunk_extraction_attempt t on t.chunk_id=c.chunk_id
  where not c.superseded and not c.withheld and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)),
 waiting as (select * from unread where not held and attempt_state is distinct from 'failed'),
 page as (select * from waiting order by name, ordinal limit p_limit),
 failed as (select * from unread where attempt_state='failed' order by name, ordinal limit p_limit)
 select jsonb_build_object(
  'chunks', coalesce((select jsonb_agg(jsonb_build_object('chunk_id', p.chunk_id, 'file', p.name, 'place', p.place, 'text', p.body)
    order by p.name, p.ordinal) from page p), '[]'::jsonb),
  'waiting', (select count(*) from waiting),
  'in_batch', (select count(*) from unread where held),
  'failed', (select count(*) from unread where attempt_state='failed'),
  'failed_chunks', coalesce((select jsonb_agg(jsonb_build_object('chunk_id', x.chunk_id, 'file', x.name, 'place', x.place, 'text', x.body, 'error', x.error)
    order by x.name, x.ordinal) from failed x), '[]'::jsonb),
  'awaiting_text', (select count(*) from files where state='waiting'))
 into result;
 return result;
end $$;
revoke all on function file_search.claim_for_device(uuid,text[],integer,uuid), file_search.waiting_for_device(text[]),
 file_search.graph_waiting(text[]), file_search.unextracted(text,integer) from public, anon, authenticated;

-- A file in an indexed bucket is queued once its content has landed, once per content.
-- A move keeps the file's id and content, so it is not queued again; search reads its name live.
-- A copy of a connected system, a Parquet file under sources/, is not queued: the intake records its rows with take_rows.
-- A deleted file, or one moved out of the indexed buckets, has its versions retired, and so has a copy's content that
-- changed or that the intake never recorded. Deleting a copy brings back the newest earlier copy of each row it held. A
-- retired or failed version whose content comes back is restored: extracted if its chunks remain, else
-- waiting, with its attempts reset. Only the file's current content's chunks wait for their vectors.
create or replace function file_search.queue_object() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='UPDATE' then
  update file_search.file_version set bucket_id=new.bucket_id, name=new.name
  where object_id=new.id and (bucket_id is distinct from new.bucket_id or name is distinct from new.name);
 end if;
 if tg_op='DELETE' then
  update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='The file was deleted'
  where object_id=old.id and state not in ('retired','purged');
  if starts_with(old.name, 'sources/') and lower(old.name) like '%.parquet' then
   perform file_search.settle_rows(old.bucket_id, old.id);
  end if;
  return old;
 end if;
 if not exists(select 1 from file_search.indexed_bucket where bucket_id=new.bucket_id) then
  if tg_op='UPDATE' then
   update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='The file left the indexed buckets'
   where object_id=new.id and state not in ('retired','purged');
  end if;
  return new;
 end if;
 if starts_with(new.name, 'sources/') and lower(new.name) like '%.parquet' then
  if tg_op='UPDATE' then
   update file_search.file_version set state='retired', finished_at=clock_timestamp(), error='A copy of a connected system is read by its rows'
   where object_id=new.id and state not in ('retired','purged')
    and (content_tag<>coalesce(new.metadata->>'eTag', new.updated_at::text)
     or not exists (select 1 from file_search.chunk c where c.version_id=file_version.version_id and c.row_key is not null));
   if found then perform file_search.settle_rows(new.bucket_id, new.id); end if;
  end if;
  return new;
 end if;
 if new.metadata is null then return new; end if;
 insert into file_search.file_version(object_id, content_tag, bucket_id, name)
 values (new.id, coalesce(new.metadata->>'eTag', new.updated_at::text), new.bucket_id, new.name)
 on conflict (object_id, content_tag) do update set
  state=case when exists(select 1 from file_search.chunk c where c.version_id=file_version.version_id) then 'extracted' else 'waiting' end,
  attempts=0, error=null, finished_at=null
 where file_version.state in ('retired','failed');
 perform file_search.chunks_follow_content(new.id, coalesce(new.metadata->>'eTag', new.updated_at::text));
 return new;
end $$;
revoke all on function file_search.queue_object() from public, anon, authenticated;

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
language plpgsql stable security invoker set search_path=pg_catalog as $$
declare q tsquery; word text; wq tsquery; v extensions.vector; result jsonb; e_started timestamptz; e_list text; e_at integer; e_hit jsonb; e_text text;
 e_pos integer; e_upto integer; e_a integer; e_b integer; e_sentences jsonb; e_row record; e_found jsonb; e_waiting bigint;
 fusion_k constant integer:=60; pool constant integer:=50; meaning_floor constant double precision:=0;
 section_cap constant integer:=8000; seeds constant integer:=10; steps constant integer:=2;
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
 if p_embedding is not null then v:=p_embedding::extensions.vector; end if;
 with recursive latest as (
  select distinct on (coalesce(f.object_id, f.record_id)) f.version_id, f.object_id, f.record_id, f.version_number, f.bucket_id, f.name, f.state
  from file_search.file_version f where f.state not in ('retired','purged')
  order by coalesce(f.object_id, f.record_id), f.queued_at desc),
 -- apart marks a file or a record in a bucket ranked apart, in a search across every bucket. A file's
 -- bucket and name are read live from Storage; a record's are its scope's and its version's title.
 placed as (
  select l.version_id, l.state, o.bucket_id, o.name, null::uuid as record_id, null::integer as version_number
  from latest l join storage.objects o on o.id=l.object_id
  union all
  select l.version_id, l.state, l.bucket_id, l.name, l.record_id, l.version_number from latest l where l.record_id is not null),
 visible as (
  select l.version_id, l.state, l.bucket_id, l.name, l.record_id, l.version_number, p_bucket is null and coalesce(b.ranked_apart, false) as apart
  from placed l
  left join file_search.indexed_bucket b on b.bucket_id=l.bucket_id
  where case when p_bucket is null then coalesce(b.searched_by_default, true) else l.bucket_id=p_bucket end),
 current_chunks as (
  select c.chunk_id, c.version_id, c.section_ordinal, c.place, c.body, c.words, c.embedding, c.state, s.bucket_id, s.name, s.apart,
   s.record_id, s.version_number, c.row_source, c.row_object, c.row_key
  from file_search.chunk c join visible s on s.version_id=c.version_id and s.state='extracted' and not c.superseded and not c.withheld),
 by_words as (
  select w.chunk_id, w.apart, w.rank from (
   select c.chunk_id, c.apart, row_number() over (partition by c.apart order by ts_rank_cd(c.words, q) desc, c.chunk_id) as rank
   from current_chunks c where c.words @@ q) w
  where w.rank<=pool),
 near as (
  (select c.chunk_id, c.apart, 1-(c.embedding operator(extensions.<=>) v) as similarity
   from current_chunks c where v is not null and c.embedding is not null and not c.apart
   order by c.embedding operator(extensions.<=>) v limit pool)
  union all
  (select c.chunk_id, c.apart, 1-(c.embedding operator(extensions.<=>) v) as similarity
   from current_chunks c where v is not null and c.embedding is not null and c.apart
   order by c.embedding operator(extensions.<=>) v limit pool)),
 by_meaning as (
  select n.chunk_id, n.apart, n.similarity, row_number() over (partition by n.apart order by n.similarity desc, n.chunk_id) as rank
  from near n where n.similarity>=meaning_floor),
 -- The graph, as far as it rests on the chunks searched, walked once for each run.
 entity_seen as (
  select distinct s.entity_id, c.apart from file_search.entity_source s join current_chunks c on c.chunk_id=s.chunk_id),
 seed as (
  select x.entity_id, x.apart, x.similarity from (
   select e.entity_id, s.apart, 1-(e.embedding operator(extensions.<=>) v) as similarity,
    row_number() over (partition by s.apart order by e.embedding operator(extensions.<=>) v, e.entity_id) as n
   from file_search.entity e join entity_seen s on s.entity_id=e.entity_id
   where v is not null and e.embedding is not null) x
  where x.n<=seeds),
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
   and exists (select 1 from file_search.relation_source s join current_chunks c on c.chunk_id=s.chunk_id
    where s.relation_id=g.relation_id and c.apart=w.apart)),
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
  join current_chunks c on c.chunk_id=x.chunk_id and c.apart=x.apart group by x.chunk_id, x.apart having sum(x.weight)>0),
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
   select f.chunk_id, f.apart, f.score, f.found, f.ranks, f.similarity, f.graph_weight, c.version_id, c.section_ordinal, c.bucket_id, c.name, c.place, c.body,
    c.record_id, c.version_number, c.row_source, c.row_object, c.row_key,
    row_number() over (partition by f.apart order by f.score desc, f.chunk_id) as pos
   from fused f join current_chunks c on c.chunk_id=f.chunk_id) t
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
        cross join lateral (select s.name, s.entity_type from file_search.entity_source s join current_chunks c on c.chunk_id=s.chunk_id
         where s.entity_id=x.entity_id and c.apart=x.apart order by s.saved_at, s.chunk_id limit 1) n), '[]'::jsonb),
     -- Each relation the walk took, from the entity it was walked from to the one it reached, at the
     -- step of its strongest path, the reference run's first. Its names and keywords are as the
     -- earliest chunk its run searched that holds the relation spells them.
     'graph_walk', coalesce((select jsonb_agg(jsonb_build_object('from', w.from_id, 'from_name', n.from_name, 'relation', w.relation_id,
        'keywords', to_jsonb(n.keywords), 'to', w.to_id, 'to_name', n.to_name, 'step', w.step, 'weight', round(w.weight::numeric, 4))
        order by w.apart desc, w.step, w.weight desc, n.from_name, n.to_name) from walked w
        cross join lateral (select a.name as from_name, b.name as to_name, s.keywords from file_search.relation_source s
         join current_chunks c on c.chunk_id=s.chunk_id and c.apart=w.apart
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
     'awaiting_vector', (select count(*) from current_chunks where state='waiting'),
     'failed_vector', (select count(*) from current_chunks where state='failed'),
     -- Chunks not yet read for the graph, without those an open batch holds or whose read failed 3
     -- times, then those failed, with their reasons, and entities still waiting for a vector.
     'awaiting_extraction', (select count(*) from current_chunks c
       where c.record_id is null and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
        and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
        and c.chunk_id not in (select file_search.graph_held_chunks())),
     'failed_extraction', (select count(*) from current_chunks c join file_search.chunk_extraction_attempt t on t.chunk_id=c.chunk_id
       where t.state='failed' and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)),
     'failed_extraction_parts', coalesce((select jsonb_agg(jsonb_build_object('bucket', u.bucket_id, 'file', u.name, 'place', u.place, 'error', u.error)
        order by u.bucket_id, u.name, u.place)
       from (select c.bucket_id, c.name, c.place, t.error from current_chunks c join file_search.chunk_extraction_attempt t on t.chunk_id=c.chunk_id
        where t.state='failed' and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
        order by c.bucket_id, c.name, c.place limit 20) u), '[]'::jsonb),
     'awaiting_entity_vector', (select count(*) from file_search.entity e join entity_seen x on x.entity_id=e.entity_id where e.state='waiting'),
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

-- A graph reading claimed before triage withheld its chunk saves nothing.
create or replace function file_search.save_extraction(p_chunk uuid, p_entities jsonb, p_relations jsonb,
 p_saved_by uuid, p_saved_by_name text, p_replace boolean default false) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare c record; e jsonb; r jsonb; ents jsonb:=coalesce(p_entities, '[]'::jsonb); rels jsonb:=coalesce(p_relations, '[]'::jsonb);
 eid uuid; rid uuid; a uuid; b uuid; kw text[]; n_e integer:=0; n_r integer:=0; k text; keys jsonb:='{}'::jsonb;
begin
 if p_saved_by is null then raise exception 'Name who saved the extraction' using errcode='22023'; end if;
 if jsonb_typeof(ents)<>'array' or jsonb_typeof(rels)<>'array' then raise exception 'Entities and relations are each a list' using errcode='22023'; end if;
 if jsonb_array_length(ents)>100 or jsonb_array_length(rels)>200 then
  raise exception 'A chunk takes at most 100 entities and 200 relations' using errcode='22023'; end if;
 select k.chunk_id, k.object_id, k.withheld, v.state as version_state into c from file_search.chunk k join file_search.file_version v on v.version_id=k.version_id
  where k.chunk_id=p_chunk for update of k;
 if c.chunk_id is null or c.object_id is null or c.version_state in ('retired','purged') then raise exception 'No such chunk' using errcode='22023'; end if;
 -- A chunk withheld since it was claimed, as an attachment of an email triage found suspect, takes no extraction.
 if c.withheld then return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk is withheld from the graph'); end if;
 if exists (select 1 from file_search.chunk_extraction where chunk_id=p_chunk) then
  if not coalesce(p_replace, false) then
   return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk''s extraction was saved before');
  end if;
  delete from file_search.entity_source where chunk_id=p_chunk;
  delete from file_search.relation_source where chunk_id=p_chunk;
  delete from file_search.chunk_extraction where chunk_id=p_chunk;
  perform file_search.delete_unsupported();
 end if;
 -- Each entity once, its descriptions in this chunk joined.
 for e in select jsonb_build_object('name', min(x->>'name'), 'type', min(x->>'type'),
   'description', string_agg(btrim(x->>'description'), ' ' order by o))
  from jsonb_array_elements(ents) with ordinality t(x, o)
  group by file_search.graph_key(x->>'name'), file_search.graph_key(x->>'type') loop
  if length(btrim(coalesce(e->>'name', ''))) not between 1 and 200 or length(btrim(coalesce(e->>'type', ''))) not between 1 and 100
   or file_search.graph_key(e->>'name')='' or file_search.graph_key(e->>'type')='' then
   raise exception 'Each entity has a name of 1 to 200 characters and a type of 1 to 100' using errcode='22023'; end if;
  if length(btrim(coalesce(e->>'description', ''))) not between 1 and 2000 then
   raise exception 'Each entity has a description of 1 to 2,000 characters: %', e->>'name' using errcode='22023'; end if;
  insert into file_search.entity(name, name_key, entity_type, type_key)
  values (btrim(e->>'name'), file_search.graph_key(e->>'name'), btrim(e->>'type'), file_search.graph_key(e->>'type'))
  on conflict (name_key, type_key) do nothing returning entity_id into eid;
  if eid is null then
   select entity_id into eid from file_search.entity where name_key=file_search.graph_key(e->>'name') and type_key=file_search.graph_key(e->>'type');
  end if;
  insert into file_search.entity_source(entity_id, chunk_id, object_id, name, entity_type, description, saved_by, saved_by_name)
  values (eid, p_chunk, c.object_id, btrim(e->>'name'), btrim(e->>'type'), btrim(e->>'description'), p_saved_by, p_saved_by_name);
  k:=file_search.graph_key(e->>'name');
  if keys ? k then raise exception 'Two entities in this chunk share the name "%": give each a different name', e->>'name' using errcode='22023'; end if;
  keys:=keys||jsonb_build_object(k, eid);
  n_e:=n_e+1;
 end loop;
 -- Each relation once, between two entities of this chunk, named by name.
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
  select relation_id into rid from file_search.relation
  where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b);
  if rid is null then
   insert into file_search.relation(source_id, target_id) values (a, b)
   on conflict (least(source_id, target_id), greatest(source_id, target_id)) do nothing returning relation_id into rid;
   if rid is null then
    select relation_id into rid from file_search.relation
    where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b);
   end if;
  end if;
  insert into file_search.relation_source(relation_id, chunk_id, object_id, keywords, description, saved_by, saved_by_name)
  values (rid, p_chunk, c.object_id, kw, btrim(r->>'description'), p_saved_by, p_saved_by_name)
  on conflict (relation_id, chunk_id) do update set keywords=(select array_agg(distinct w order by w) from unnest(relation_source.keywords||excluded.keywords) w),
   description=left(relation_source.description||' '||excluded.description, 2000);
  n_r:=n_r+1;
 end loop;
 insert into file_search.chunk_extraction(chunk_id, object_id, entities, relations, saved_by, saved_by_name)
 values (p_chunk, c.object_id, n_e, n_r, p_saved_by, p_saved_by_name);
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
 -- A chunk withheld since it was claimed, as an attachment of an email triage found suspect, takes no extraction.
 if c.withheld then return jsonb_build_object('chunk_id', p_chunk, 'saved', false, 'reason', 'This chunk is withheld from the graph'); end if;
 if not exists (select 1 from file_search.chunk_extraction where chunk_id=p_chunk) then
  raise exception 'This chunk is not read yet: save its extraction first' using errcode='22023'; end if;
 -- The entities the chunk holds, by name, which this call's own entities then take the place of.
 select coalesce(jsonb_object_agg(x.k, x.entity_id), '{}'::jsonb) into keys from (
  select distinct on (file_search.graph_key(s.name)) file_search.graph_key(s.name) as k, s.entity_id
  from file_search.entity_source s where s.chunk_id=p_chunk order by file_search.graph_key(s.name), s.saved_at, s.entity_id) x;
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
  insert into file_search.entity(name, name_key, entity_type, type_key)
  values (btrim(e->>'name'), k, btrim(e->>'type'), file_search.graph_key(e->>'type'))
  on conflict (name_key, type_key) do nothing returning entity_id into eid;
  if eid is null then
   select entity_id into eid from file_search.entity where name_key=k and type_key=file_search.graph_key(e->>'type');
  end if;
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
  select relation_id into rid from file_search.relation
  where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b);
  if rid is null then
   insert into file_search.relation(source_id, target_id) values (a, b)
   on conflict (least(source_id, target_id), greatest(source_id, target_id)) do nothing returning relation_id into rid;
   if rid is null then
    select relation_id into rid from file_search.relation
    where least(source_id, target_id)=least(a, b) and greatest(source_id, target_id)=greatest(a, b);
   end if;
  end if;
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

insert into file_search.schema_upgrade(id) values ('0017-intake') on conflict (id) do nothing;
