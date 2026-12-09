-- 0021-claims-by-index
-- base: 1cb5d58
-- redeploy: none
-- fabrik_claim_embedding counts what waits for the person each time it is called, with p_limit 0 too. The count read
-- every waiting part and sentence of the person's scopes, with their versions. The claim walked every waiting part and
-- sentence of the project in order until it found rows in the person's scopes. On a large project both read their
-- tables whole and ran past the statement timeout, so no computer could make a vector. Now the person's files are
-- found once, by their versions. Each count and each claim walks chunk_device_waiting or sentence_device_waiting, the
-- indexes of what waits by file, for those files alone. A claim looks at 1,000 rows at most and checks each again
-- before it takes it. A count stops at 10,000, and its at_least is then true. The same text is in file-search.sql.
-- Safe to run twice.

-- Each bucket's files, as their versions name them.
create index if not exists file_version_bucket_file on file_search.file_version(bucket_id, object_id) where object_id is not null;
-- The parts and sentences waiting for their vector, by file, with what a claim checks first.
create index if not exists chunk_device_waiting on file_search.chunk(object_id) include (chunk_id, claimed_at, last_attempt_at)
 where state='waiting' and attempts<5 and not superseded and not withheld;
create index if not exists sentence_device_waiting on file_search.chunk_sentence(object_id) include (sentence_id, claimed_at, last_attempt_at)
 where state='waiting' and attempts<5 and not held;

-- Claims up to p_limit rows waiting for their vector in the buckets p_buckets names. Parts come first, then the
-- sentences of parts that have their vector. With p_object, it claims that file's rows alone. It finds the buckets'
-- files once, by their versions. For each kind it walks chunk_device_waiting or sentence_device_waiting for those
-- files. It looks at 1,000 rows at most, leaving out rows tried in the last 5 minutes or claimed in the last 10. It
-- checks each row again in that order and takes the first it may, file by file. So a claim reads a bounded number of
-- pages however much waits. Upgrade 0021-claims-by-index.
create or replace function file_search.claim_for_device(p_claimant uuid, p_buckets text[], p_limit integer, p_object uuid default null)
returns table(kind text, id uuid, body text)
language plpgsql volatile set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare n integer:=greatest(0, least(coalesce(p_limit, 50), 50)); got integer; look constant integer:=1000;
 tried_by timestamptz:=clock_timestamp()-interval '5 minutes'; claimed_by_then timestamptz:=clock_timestamp()-interval '10 minutes';
 files uuid[];
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 files:=array(select distinct v.object_id from file_search.file_version v
  where v.bucket_id=any(p_buckets) and v.object_id is not null and (p_object is null or v.object_id=p_object));
 if cardinality(files)=0 then return; end if;
 return query
 with looked as (
  select w.chunk_id from file_search.chunk w
  where w.object_id=any(files) and w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld
   and (w.last_attempt_at is null or w.last_attempt_at<tried_by) and (w.claimed_at is null or w.claimed_at<claimed_by_then)
  order by w.object_id limit look),
 picked as materialized (
  select w.chunk_id from file_search.chunk w join looked l on l.chunk_id=w.chunk_id
  where w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at)
   and exists (select 1 from file_search.file_version v
    where v.version_id=w.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  limit n for update of w skip locked),
 claimed as (
  update file_search.chunk c set attempts=c.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where c.chunk_id=p.chunk_id
  returning c.chunk_id, c.body)
 select 'chunk'::text, c.chunk_id, c.body from claimed c;
 get diagnostics got=row_count;
 n:=n-got;
 if n=0 then return; end if;
 return query
 with looked as (
  select w.sentence_id from file_search.chunk_sentence w
  where w.object_id=any(files) and w.state='waiting' and w.attempts<5 and not w.held
   and (w.last_attempt_at is null or w.last_attempt_at<tried_by) and (w.claimed_at is null or w.claimed_at<claimed_by_then)
  order by w.object_id limit look),
 picked as materialized (
  select w.sentence_id from file_search.chunk_sentence w join looked l on l.sentence_id=w.sentence_id
  join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and w.attempts<5 and c.state='embedded' and not c.superseded and not c.withheld
   and file_search.may_try(w.attempts, w.last_attempt_at) and not file_search.device_holds(w.claimed_at)
   and exists (select 1 from file_search.file_version v
    where v.version_id=c.version_id and v.state not in ('retired','purged') and v.bucket_id=any(p_buckets))
  limit n for update of w skip locked),
 claimed as (
  update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp(), claimed_by=p_claimant, claimed_at=clock_timestamp()
  from picked p where s.sentence_id=p.sentence_id
  returning s.sentence_id, s.body)
 select 'sentence'::text, c.sentence_id, c.body from claimed c;
end $$;

-- How many parts and sentences of the buckets' files wait for their vector, claimed or not. A part counts unless it
-- is superseded or withheld. A sentence counts unless it is held, so its part waits or has its vector. A retired
-- version's waiting parts and sentences are retired with it, so the count reads no version. Each count walks
-- chunk_device_waiting or sentence_device_waiting for the buckets' files. It stops at 10,000, and at_least is then
-- true. Upgrade 0021-claims-by-index.
create or replace function file_search.waiting_for_device(p_buckets text[]) returns jsonb
language plpgsql stable set search_path=pg_catalog set enable_seqscan=off set enable_bitmapscan=off as $$
declare cap constant integer:=10000; files uuid[]; ch bigint; se bigint;
begin
 files:=array(select distinct v.object_id from file_search.file_version v
  where v.bucket_id=any(coalesce(p_buckets, '{}')) and v.object_id is not null);
 select count(*) into ch from (select 1 from file_search.chunk w
  where w.object_id=any(files) and w.state='waiting' and w.attempts<5 and not w.superseded and not w.withheld limit cap+1) x;
 select count(*) into se from (select 1 from file_search.chunk_sentence w
  where w.object_id=any(files) and w.state='waiting' and w.attempts<5 and not w.held limit cap+1) x;
 return jsonb_build_object('chunks', least(ch, cap), 'sentences', least(se, cap), 'at_least', ch>cap or se>cap);
end $$;
revoke all on function file_search.claim_for_device(uuid,text[],integer,uuid), file_search.waiting_for_device(text[])
 from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0021-claims-by-index') on conflict (id) do nothing;
