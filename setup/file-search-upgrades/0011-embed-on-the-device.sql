-- 0011-embed-on-the-device
-- base: 1ee7fe9
-- redeploy: file-search-worker
-- The fabrik command makes the vectors of files' chunks and sentences on the computer of the person signed in.
-- claim_for_device claims waiting chunks, then sentences, of the files in the buckets the caller names for one person,
-- for 10 minutes;
-- record_for_device keeps a row's vector or error only from the person who claimed it while the claim holds; and
-- waiting_for_device counts the rows still waiting. Each row keeps who made its vector in claimed_by and claimed_at, and
-- a vector the worker makes leaves them empty. The worker's embed job takes a chunk only once its file's text was taken
-- over worker_settings.worker_wait ago, an hour, and a sentence only once its chunk's vector was made that long ago, so
-- a computer has the hour first. claim_chunks walks the new index chunk_claim and stops at its limit, and the device's
-- sentence claim walks sentence_claim. The fabrik functions that call these are in fabrik's upgrade
-- 0030-embed-on-the-device. The same text is in file-search.sql. Safe to run twice. Run as postgres.
-- Building the two indexes blocks writes to file_search.chunk and file_search.chunk_sentence while they build.

alter table file_search.chunk add column if not exists claimed_by uuid, add column if not exists claimed_at timestamptz;
alter table file_search.chunk_sentence add column if not exists claimed_by uuid, add column if not exists claimed_at timestamptz;
create index if not exists chunk_claim on file_search.chunk(chunk_id) where state='waiting' and attempts<5;
create index if not exists sentence_claim on file_search.chunk_sentence(chunk_id, ordinal) where state='waiting' and attempts<5;

-- How long a chunk or sentence waits for a person's computer before the worker's embed job takes it.
create table if not exists file_search.worker_settings (
 only_row boolean primary key default true check (only_row),
 worker_wait interval not null default interval '1 hour' check (worker_wait>=interval '0')
);
insert into file_search.worker_settings default values on conflict (only_row) do nothing;
revoke all on file_search.worker_settings from public, anon, authenticated;
create or replace function file_search.worker_wait() returns interval
language sql stable set search_path=pg_catalog as $$
 select coalesce((select s.worker_wait from file_search.worker_settings s), interval '1 hour')
$$;
revoke all on function file_search.worker_wait() from public, anon, authenticated;

-- Whether a row a person's computer claimed is still theirs: a claim lasts 10 minutes.
create or replace function file_search.device_holds(p_claimed_at timestamptz) returns boolean
language sql volatile set search_path=pg_catalog as $$
 select p_claimed_at is not null and p_claimed_at>=clock_timestamp()-interval '10 minutes'
$$;
revoke all on function file_search.device_holds(timestamptz) from public, anon, authenticated;

-- The rows the worker's embed job may take now: as before, less those a computer holds, and only once they have waited
-- worker_wait, a chunk from when its file's text was taken and a sentence from when its chunk's vector was made.
create or replace view file_search.claimable_chunk with (security_invoker=true) as
 select w.* from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
 where w.state='waiting' and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait();
revoke all on file_search.claimable_chunk from public, anon, authenticated;
create or replace view file_search.claimable_sentence with (security_invoker=true) as
 select w.* from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
 join file_search.file_version v on v.version_id=c.version_id
 where w.state='waiting' and c.state='embedded' and v.state not in ('retired','purged') and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and coalesce(c.embedded_at, '-infinity')<clock_timestamp()-file_search.worker_wait();
revoke all on file_search.claimable_sentence from public, anon, authenticated;

-- The worker's claim of chunks walks chunk_claim in its order and stops at its limit, locking each chunk's version as
-- it goes, so a version retired during the claim is read as retired.
create or replace function file_search.claim_chunks(p_limit integer, p_call bigint default null)
returns table(chunk_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with picked as materialized (
  select w.chunk_id from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
  where w.state='waiting' and w.attempts<5 and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at) and v.state not in ('retired','purged')
   and coalesce(v.finished_at, '-infinity')<clock_timestamp()-file_search.worker_wait()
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
  where w.state='waiting' and c.state='embedded' and file_search.may_try(w.attempts, w.last_attempt_at)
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

-- A vector the worker makes leaves claimed_by and claimed_at empty, so they name only a person's computer.
create or replace function file_search.record_chunk_vector(p_chunk_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
begin
 update file_search.worker_claim set recorded_at=clock_timestamp()
 where claim_id=(select k.claim_id from file_search.worker_claim k
  where k.chunk_id=p_chunk_id and k.recorded_at is null order by k.claimed_at desc limit 1);
 if p_embedding is not null then
  update file_search.chunk set embedding=p_embedding::extensions.vector, state='embedded', embedded_at=clock_timestamp(), error=null,
   claimed_by=null, claimed_at=null
  where chunk_id=p_chunk_id and state='waiting';
 else
  update file_search.chunk set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end
  where chunk_id=p_chunk_id and state='waiting';
 end if;
 return found;
end $$;
revoke all on function file_search.record_chunk_vector(uuid,text,text) from public, anon, authenticated;
create or replace function file_search.record_sentence_vector(p_sentence_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
begin
 if p_embedding is not null then
  update file_search.chunk_sentence set embedding=p_embedding::extensions.vector, state='embedded', embedded_at=clock_timestamp(), error=null,
   claimed_by=null, claimed_at=null
  where sentence_id=p_sentence_id and state='waiting';
 else
  update file_search.chunk_sentence set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end
  where sentence_id=p_sentence_id and state='waiting';
 end if;
 return found;
end $$;
revoke all on function file_search.record_sentence_vector(uuid,text,text) from public, anon, authenticated;

-- A chunk or sentence a person's computer holds keeps its claim's 10 minutes before it fails for good.
create or replace function file_search.expire_exhausted() returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare files integer; chunks integer; entities integer; sentences integer;
begin
 update file_search.file_version set state='failed', finished_at=clock_timestamp(),
  error=coalesce(error, 'No answer after five attempts'||file_search.last_problem(version_id, null))
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes';
 get diagnostics files=row_count;
 update file_search.chunk set state='failed', error=coalesce(error, 'No answer after five attempts'||file_search.last_problem(version_id, chunk_id))
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes' and not file_search.device_holds(claimed_at);
 get diagnostics chunks=row_count;
 update file_search.entity set state='failed', error=coalesce(error, 'No answer after five attempts')
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes';
 get diagnostics entities=row_count;
 update file_search.chunk_sentence set state='failed', error=coalesce(error, 'No answer after five attempts')
 where state='waiting' and attempts>=5 and last_attempt_at<clock_timestamp()-interval '5 minutes' and not file_search.device_holds(claimed_at);
 get diagnostics sentences=row_count;
 return files+chunks+entities+sentences;
end $$;

-- A person's computer makes the vectors of the chunks and sentences waiting in the buckets p_buckets names: the
-- project's own functions name the buckets the person may open and change files in. A claim takes up to p_limit, at most
-- 50, for that person, for 10 minutes: the chunks of each file's or record's current content, then the sentences of
-- chunks that have their vector. With p_object, a stored file's id, it takes only that file's. Each claim counts an
-- attempt, and a row tried five times fails. A row whose claim is older than 10 minutes waits again for anyone. Only a
-- file's parts are claimed: a record's text is read under the record's own grants, which a bucket does not follow, so
-- the worker makes a record's vectors.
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
  where w.state='waiting' and w.attempts<5 and file_search.may_try(w.attempts, w.last_attempt_at)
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
  where w.state='waiting' and w.attempts<5 and c.state='embedded' and file_search.may_try(w.attempts, w.last_attempt_at)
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

-- One claimed row's vector, as '[n,n,...]', or its error, kept only from the person who claimed it, while the claim
-- holds and while its bucket is still one p_buckets names. Any other person's, one whose claim is older than 10
-- minutes, a record's, and one outside those buckets, are refused, and so is a vector that is not 384 numbers of length 1, within
-- 0.001, as gte-small's normalised vectors are. The row keeps who made its vector in claimed_by and claimed_at, so a
-- wrong one can be traced and made again. Returns false for a claimed row that no longer waits, such as one whose file
-- was replaced. An error leaves the row claimed, so it waits 10 minutes before anyone tries it again, and fails it on
-- its fifth attempt.
create or replace function file_search.record_for_device(p_claimant uuid, p_buckets text[], p_kind text, p_id uuid, p_embedding text, p_error text)
returns boolean language plpgsql volatile set search_path=pg_catalog as $$
declare who uuid; at timestamptz; st text; b text; obj uuid; v extensions.vector;
begin
 if p_kind is null or p_kind not in ('chunk','sentence') then
  raise exception 'The kind is chunk or sentence, as the claim gave it' using errcode='22023'; end if;
 if (p_embedding is null)=(p_error is null) then
  raise exception 'Give the vector or the error, not both' using errcode='22023'; end if;
 if p_kind='chunk' then
  select c.claimed_by, c.claimed_at, c.state, f.bucket_id, c.object_id into who, at, st, b, obj
  from file_search.chunk c join file_search.file_version f on f.version_id=c.version_id where c.chunk_id=p_id for update of c;
 else
  select s.claimed_by, s.claimed_at, s.state, f.bucket_id, s.object_id into who, at, st, b, obj
  from file_search.chunk_sentence s join file_search.chunk c on c.chunk_id=s.chunk_id
  join file_search.file_version f on f.version_id=c.version_id where s.sentence_id=p_id for update of s;
 end if;
 if who is distinct from p_claimant or not file_search.device_holds(at) then
  raise exception 'Refused: this % is not claimed by you, or its claim is over 10 minutes old. Claim it again', p_kind using errcode='42501'; end if;
 if obj is null or not (b=any(coalesce(p_buckets, '{}'))) then
  raise exception 'Refused: you may no longer make vectors for the scope this % is in', p_kind using errcode='42501'; end if;
 if st<>'waiting' then return false; end if;
 if p_embedding is not null then
  begin
   v:=p_embedding::extensions.vector;
  exception when others then
   raise exception 'A vector is 384 numbers, as ''[n,n,...]''' using errcode='22023';
  end;
  if extensions.vector_dims(v)<>384 then
   raise exception 'A vector is 384 numbers, and this one has %', extensions.vector_dims(v) using errcode='22023'; end if;
  if abs(extensions.vector_norm(v)-1)>0.001 then
   raise exception 'A vector''s length is 1, within 0.001, as gte-small makes it, and this one''s is %', round(extensions.vector_norm(v)::numeric, 4) using errcode='22023'; end if;
 end if;
 if p_kind='chunk' then
  if v is not null then
   update file_search.chunk set embedding=v, state='embedded', embedded_at=clock_timestamp(), error=null where chunk_id=p_id;
  else
   update file_search.chunk set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end where chunk_id=p_id;
  end if;
 else
  if v is not null then
   update file_search.chunk_sentence set embedding=v, state='embedded', embedded_at=clock_timestamp(), error=null where sentence_id=p_id;
  else
   update file_search.chunk_sentence set error=left(p_error, 2000), state=case when attempts>=5 then 'failed' else 'waiting' end where sentence_id=p_id;
  end if;
 end if;
 return true;
end $$;

-- How many chunks and sentences of the buckets' files wait for their vector, claimed or not: sentences of chunks that
-- wait or have their vector, since a failed chunk's sentences are never claimed. A record's wait for the worker.
create or replace function file_search.waiting_for_device(p_buckets text[]) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object(
  'chunks', (select count(*) from file_search.chunk w join file_search.file_version v on v.version_id=w.version_id
   where w.state='waiting' and w.attempts<5 and w.object_id is not null and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets)),
  'sentences', (select count(*) from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
   join file_search.file_version v on v.version_id=c.version_id
   where w.state='waiting' and w.attempts<5 and c.state in ('waiting','embedded') and v.state not in ('retired','purged')
    and v.bucket_id=any(p_buckets)))
$$;
revoke all on function file_search.claim_for_device(uuid,text[],integer,uuid),
 file_search.record_for_device(uuid,text[],text,uuid,text,text), file_search.waiting_for_device(text[]) from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0011-embed-on-the-device') on conflict (id) do nothing;
