-- 0018-text-on-the-device
-- base: 122c5bd
-- redeploy: file-search-worker

alter table file_search.file_version
 add column if not exists claimed_by uuid,
 add column if not exists claimed_at timestamptz,
 add column if not exists read_by text check (read_by in ('device','worker')),
 add column if not exists device_claims smallint not null default 0;
create index if not exists file_version_claim on file_search.file_version(queued_at, version_id) where state='waiting' and attempts<5;

create or replace view file_search.claimable_file with (security_invoker=true) as
 select w.* from file_search.file_version w
 where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at)
  and not file_search.device_holds(w.claimed_at)
  and (w.object_id is null or w.queued_at<clock_timestamp()-file_search.worker_wait());
revoke all on file_search.claimable_file from public, anon, authenticated;

create or replace function file_search.retire_unreadable() returns void
language sql volatile set search_path=pg_catalog as $$
 update file_search.file_version v set state='retired', finished_at=clock_timestamp(), error='The file is no longer in storage'
 where v.state='waiting' and v.object_id is not null and not exists(select 1 from storage.objects o where o.id=v.object_id);
 update file_search.file_version v set state='retired', finished_at=clock_timestamp(), error='A newer content replaced it'
 where v.state='waiting' and exists(select 1 from file_search.file_version n
  where n.object_id=v.object_id and n.queued_at>v.queued_at and n.state not in ('retired','purged'));
$$;

create or replace function file_search.claim_files(p_limit integer, p_call bigint default null)
returns table(version_id uuid, bucket_id text, name text, record_text text)
language plpgsql volatile set search_path=pg_catalog as $$
#variable_conflict use_column
begin
 perform file_search.retire_unreadable();
 return query
 with picked as materialized (
  select w.version_id from file_search.file_version w
  where w.state='waiting' and file_search.may_try(w.attempts, w.last_attempt_at)
   and not file_search.device_holds(w.claimed_at)
   and (w.object_id is null or w.queued_at<clock_timestamp()-file_search.worker_wait())
  order by w.queued_at limit greatest(1, least(p_limit, 20)) for update skip locked),
 claimed as (
  update file_search.file_version f set attempts=f.attempts+1, last_attempt_at=clock_timestamp()
  from picked p
  where f.version_id=p.version_id and (f.object_id is null or exists(select 1 from storage.objects o where o.id=f.object_id))
  returning f.version_id, f.object_id, f.record_id, f.bucket_id, f.name, f.body),
 noted as (
  insert into file_search.worker_claim(call_id, version_id, object_id, record_id)
  select p_call, c.version_id, c.object_id, c.record_id from claimed c where p_call is not null)
 select c.version_id, coalesce(o.bucket_id, c.bucket_id), coalesce(o.name, c.name), case when c.record_id is not null then coalesce(c.body, '') end
 from claimed c left join storage.objects o on o.id=c.object_id;
end $$;

create or replace function file_search.claim_text_for_device(p_claimant uuid, p_buckets text[], p_limit integer, p_object uuid default null)
returns table(version_id uuid, object_id uuid, bucket_id text, name text, size bigint, mimetype text)
language plpgsql volatile set search_path=pg_catalog as $$
#variable_conflict use_column
declare n integer:=greatest(0, least(coalesce(p_limit, 5), 20));
begin
 if p_claimant is null then raise exception 'A claim names who claims it' using errcode='22023'; end if;
 if n=0 or coalesce(cardinality(p_buckets), 0)=0 then return; end if;
 perform file_search.retire_unreadable();
 return query
 with picked as materialized (
  select w.version_id from file_search.file_version w
  where w.state='waiting' and w.attempts<5 and not file_search.device_holds(w.claimed_at) and w.device_claims<3
   and (p_object is null or w.object_id=p_object)
   and exists (select 1 from storage.objects o where o.id=w.object_id and o.bucket_id=any(p_buckets)
    and coalesce((o.metadata->>'size')::bigint, 0)<=52428800)
  order by w.queued_at, w.version_id limit n for update of w skip locked),
 claimed as (
  update file_search.file_version f set claimed_by=p_claimant, claimed_at=clock_timestamp(), device_claims=f.device_claims+1
  from picked p where f.version_id=p.version_id
  returning f.version_id, f.object_id)
 select c.version_id, c.object_id, o.bucket_id, o.name, (o.metadata->>'size')::bigint, o.metadata->>'mimetype'
 from claimed c join storage.objects o on o.id=c.object_id;
end $$;

create or replace function file_search.record_text_for_device(p_claimant uuid, p_buckets text[], p_version_id uuid, p_outcome text,
 p_chunks jsonb, p_error text, p_sections jsonb, p_chunker smallint)
returns integer language plpgsql volatile set search_path=pg_catalog as $$
declare f file_search.file_version; n integer;
begin
 if p_chunker is distinct from file_search.current_chunker() then
  raise exception 'The text was cut by chunker %, and file search reads with chunker %: update the fabrik plugin', p_chunker, file_search.current_chunker() using errcode='22023'; end if;
 if p_outcome='extracted' and (jsonb_typeof(coalesce(p_chunks, 'null'))<>'array' or jsonb_typeof(coalesce(p_sections, 'null'))<>'array') then
  raise exception 'Extracted text gives its chunks and sections as lists' using errcode='22023'; end if;
 if octet_length(coalesce(p_chunks::text, ''))+octet_length(coalesce(p_sections::text, ''))>104857600
  or jsonb_array_length(coalesce(case when jsonb_typeof(p_chunks)='array' then p_chunks end, '[]'))>50000
  or jsonb_array_length(coalesce(case when jsonb_typeof(p_sections)='array' then p_sections end, '[]'))>50000
  or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(p_sections)='array' then p_sections else '[]' end) x
   where length(coalesce(x->>'place', ''))>500 or jsonb_typeof(x->'ordinal')<>'number')
  or exists(select 1 from jsonb_array_elements(case when jsonb_typeof(p_chunks)='array' then p_chunks else '[]' end) x
   where length(coalesce(x->>'body', ''))>2000 or length(coalesce(x->>'place', ''))>500 or jsonb_typeof(x->'ordinal')<>'number' or jsonb_typeof(x->'section')<>'number') then
  raise exception 'This is not text the reader gives: at most 100 MB, 50,000 chunks and 50,000 sections, each chunk at most 2,000 characters, each place at most 500, with a number for each ordinal and a chunk''s section' using errcode='22023'; end if;
 select * into f from file_search.file_version where version_id=p_version_id for update;
 if f.version_id is null or f.claimed_by is distinct from p_claimant or not file_search.device_holds(f.claimed_at) then
  raise exception 'Refused: this file is not claimed by you, or its claim is over 10 minutes old. Claim it again' using errcode='42501'; end if;
 if not exists(select 1 from storage.objects o where o.id=f.object_id and o.bucket_id=any(coalesce(p_buckets, '{}'))) then
  raise exception 'Refused: you may no longer read this file for search' using errcode='42501'; end if;
 if f.state<>'waiting' then return 0; end if;
 if p_outcome='failed' then update file_search.file_version set attempts=attempts+1, last_attempt_at=clock_timestamp() where version_id=p_version_id; end if;
 n:=file_search.record_file_text(p_version_id, p_outcome, p_chunks, p_error, p_sections, p_chunker);
 update file_search.file_version set read_by='device' where version_id=p_version_id and state<>'waiting';
 return n;
end $$;

create or replace function file_search.waiting_text_for_device(p_buckets text[]) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare cap constant integer:=10000; n integer;
begin
 select count(*) into n from (select 1 from file_search.file_version w join storage.objects o on o.id=w.object_id
  where w.state='waiting' and w.attempts<5 and w.device_claims<3 and o.bucket_id=any(coalesce(p_buckets, '{}')) limit cap+1) x;
 return jsonb_build_object('files', least(n, cap), 'at_least', n>cap);
end $$;

create or replace function file_search.mark_worker_read() returns trigger
language plpgsql set search_path=pg_catalog as $$
begin
 if new.state<>'waiting' and old.state='waiting' and new.read_by is null and new.state not in ('retired','purged') then new.read_by:='worker'; end if;
 if new.state='waiting' and old.state<>'waiting' then new.read_by:=null; new.claimed_by:=null; new.claimed_at:=null; new.device_claims:=0; end if;
 return new;
end $$;
drop trigger if exists file_version_read_by on file_search.file_version;
create trigger file_version_read_by before update of state on file_search.file_version
 for each row execute function file_search.mark_worker_read();

revoke all on function file_search.retire_unreadable(), file_search.claim_files(integer,bigint),
 file_search.claim_text_for_device(uuid,text[],integer,uuid),
 file_search.record_text_for_device(uuid,text[],uuid,text,jsonb,text,jsonb,smallint),
 file_search.waiting_text_for_device(text[]), file_search.mark_worker_read() from public, anon, authenticated;

insert into file_search.schema_upgrade(id) values ('0018-text-on-the-device') on conflict (id) do nothing;
