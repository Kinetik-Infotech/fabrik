-- 0031-job-queue
-- base: 6db2dbf
-- redeploy: fabrik-apps


create table if not exists fabrik_private.job (
 job_id uuid primary key default gen_random_uuid(),
 lane text not null check (lane in ('hosted','device','session')),
 kind text not null check (kind ~ '^[a-z][a-z0-9_-]{0,62}$'),
 scope_id uuid not null references fabrik.scope(scope_id) on delete cascade,
 priority integer not null default 5 check (priority between 0 and 9),
 dedupe_key text check (length(dedupe_key) between 1 and 500),
 payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload)='object'),
 admin_only boolean not null default false,
 fallback_after interval check (fallback_after>=interval '0'),
 state text not null default 'waiting' check (state in ('waiting','claimed','done','failed')),
 attempts integer not null default 0 check (attempts>=0),
 claimed_by uuid,
 claimed_at timestamptz,
 result jsonb,
 error text,
 created_at timestamptz not null default clock_timestamp(),
 finished_at timestamptz,
 constraint job_fallback_lane check (fallback_after is null or lane in ('device','hosted'))
);
create index if not exists job_waiting on fabrik_private.job(lane, priority, created_at) where state='waiting';
create index if not exists job_claimed on fabrik_private.job(claimed_at) where state='claimed';
create unique index if not exists job_open_dedupe on fabrik_private.job(dedupe_key)
 where dedupe_key is not null and state in ('waiting','claimed');
revoke all on fabrik_private.job from public, anon, authenticated;

create table if not exists fabrik_private.job_claim (
 claim_id uuid primary key default gen_random_uuid(),
 job_id uuid not null references fabrik_private.job(job_id) on delete cascade,
 claimed_by uuid not null,
 claimed_at timestamptz not null default clock_timestamp(),
 ended_at timestamptz,
 outcome text check (outcome in ('done','error','released')),
 error text
);
create index if not exists job_claim_job on fabrik_private.job_claim(job_id, claimed_at);
create index if not exists job_claim_at on fabrik_private.job_claim(claimed_at);
create index if not exists job_claim_ended on fabrik_private.job_claim(ended_at) where ended_at is not null;
create index if not exists job_claim_open on fabrik_private.job_claim(job_id) where ended_at is null;
revoke all on fabrik_private.job_claim from public, anon, authenticated;

create table if not exists fabrik_private.job_settings (
 kind text primary key check (kind ~ '^[a-z][a-z0-9_-]{0,62}$'),
 hosted_on boolean not null default false,
 hosted_function text check (hosted_function ~ '^[a-z][a-z0-9-]{0,62}$'),
 changed_at timestamptz not null default clock_timestamp()
);
insert into fabrik_private.job_settings(kind) values ('embed'), ('connections') on conflict (kind) do nothing;
revoke all on fabrik_private.job_settings from public, anon, authenticated;

create or replace function fabrik_private.enqueue_job(p_lane text, p_kind text, p_scope text, p_payload jsonb default '{}'::jsonb,
 p_priority integer default 5, p_dedupe_key text default null, p_admin_only boolean default false, p_fallback_after interval default null)
returns uuid language plpgsql volatile security definer set search_path=pg_catalog as $$
declare sid uuid; id uuid;
begin
 select s.scope_id into sid from fabrik.scope s where s.code=p_scope;
 if sid is null then raise exception 'No scope has the code %', p_scope using errcode='22023'; end if;
 if p_fallback_after is not null and p_lane<>'device' then
  raise exception 'Only a device job falls back to the hosted lane' using errcode='22023'; end if;
 loop
  insert into fabrik_private.job(lane, kind, scope_id, payload, priority, dedupe_key, admin_only, fallback_after)
  values (p_lane, p_kind, sid, coalesce(p_payload, '{}'::jsonb), coalesce(p_priority, 5), p_dedupe_key, coalesce(p_admin_only, false), p_fallback_after)
  on conflict (dedupe_key) where dedupe_key is not null and state in ('waiting','claimed') do nothing
  returning job_id into id;
  if id is not null then return id; end if;
  select j.job_id into id from fabrik_private.job j where j.dedupe_key=p_dedupe_key and j.state in ('waiting','claimed');
  if id is not null then return id; end if;
 end loop;
end $$;
revoke all on function fabrik_private.enqueue_job(text,text,text,jsonb,integer,text,boolean,interval) from public, anon, authenticated;

create or replace function fabrik_private.job_claim_holds(p_claimed_at timestamptz) returns boolean
language sql volatile set search_path=pg_catalog as $$
 select p_claimed_at is not null and p_claimed_at>=clock_timestamp()-interval '10 minutes'
$$;
revoke all on function fabrik_private.job_claim_holds(timestamptz) from public, anon, authenticated;

create or replace function fabrik_private.end_lapsed_claims(p_job uuid default null) returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer;
begin
 update fabrik_private.job_claim c set ended_at=least(clock_timestamp(), c.claimed_at+interval '10 minutes'), outcome='error',
  error='The claim ran out after 10 minutes, unfinished'
 from fabrik_private.job j
 where j.job_id=c.job_id and c.ended_at is null and (p_job is null or c.job_id=p_job)
  and not (j.state='claimed' and j.claimed_by=c.claimed_by and j.claimed_at=c.claimed_at and fabrik_private.job_claim_holds(j.claimed_at));
 get diagnostics n=row_count;
 return n;
end $$;
revoke all on function fabrik_private.end_lapsed_claims(uuid) from public, anon, authenticated;

create or replace function fabrik_private.job_json(p_job fabrik_private.job) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('job_id', p_job.job_id, 'lane', p_job.lane, 'kind', p_job.kind,
  'scope', (select s.code from fabrik.scope s where s.scope_id=p_job.scope_id), 'payload', p_job.payload,
  'priority', p_job.priority, 'attempt', p_job.attempts, 'state', p_job.state, 'claimed_at', p_job.claimed_at,
  'finished_at', p_job.finished_at, 'result', p_job.result, 'error', p_job.error)
$$;
revoke all on function fabrik_private.job_json(fabrik_private.job) from public, anon, authenticated;

create or replace function fabrik_private.jobs_waiting(p_actor fabrik.actor) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 with b as (select fabrik_private.embedding_buckets() as mine, array(select fabrik_storage.usable_buckets('read')) as readable),
 open as (
  select j.lane, j.kind, j.lane in ('device','session') and s.code=any(b.mine)
    and (not j.admin_only or p_actor.authority_class='administrator') as claimable
  from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id cross join b
  where j.state in ('waiting','claimed') and j.attempts<5 and s.code=any(b.readable)),
 counted as (select o.claimable, o.lane, o.kind, count(*) as n from open o group by 1, 2, 3)
 select jsonb_build_object(
  'waiting', coalesce((select jsonb_agg(jsonb_build_object('lane', c.lane, 'kind', c.kind, 'jobs', c.n) order by c.lane, c.kind)
   from counted c where c.claimable), '[]'::jsonb),
  'waiting_for_others', coalesce((select jsonb_agg(jsonb_build_object('lane', c.lane, 'kind', c.kind, 'jobs', c.n) order by c.lane, c.kind)
   from counted c where not c.claimable), '[]'::jsonb))
  ||case when p_actor.authority_class='administrator' then jsonb_build_object('failed', coalesce((select jsonb_agg(
   fabrik_private.job_json(j) order by j.finished_at desc) from (select f.* from fabrik_private.job f
   join fabrik.scope s on s.scope_id=f.scope_id cross join b where f.state='failed' and s.code=any(b.readable)
   order by f.finished_at desc limit 50) j), '[]'::jsonb)) else '{}'::jsonb end
$$;
revoke all on function fabrik_private.jobs_waiting(fabrik.actor) from public, anon, authenticated;

create or replace function fabrik.fabrik_claim_job(p_lane text, p_kinds text[] default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; j fabrik_private.job;
begin
 a:=fabrik_private.current_actor();
 if p_lane is null or p_lane not in ('device','session') then
  raise exception 'A person claims a device or a session job: p_lane is device or session' using errcode='22023'; end if;
 b:=fabrik_private.embedding_buckets();
 with picked as materialized (
  select w.job_id from fabrik_private.job w join fabrik.scope s on s.scope_id=w.scope_id
  where w.lane=p_lane and (p_kinds is null or w.kind=any(p_kinds)) and s.code=any(b)
   and (not w.admin_only or a.authority_class='administrator') and w.attempts<5
   and (w.state='waiting' or (w.state='claimed' and not fabrik_private.job_claim_holds(w.claimed_at)))
  order by w.priority, w.created_at limit 1 for update of w skip locked)
 update fabrik_private.job u set state='claimed', attempts=u.attempts+1, claimed_by=a.actor_id, claimed_at=clock_timestamp()
 from picked p where u.job_id=p.job_id
 returning u.* into j;
 if j.job_id is null then
  return jsonb_build_object('job', null)||fabrik_private.jobs_waiting(a);
 end if;
 perform fabrik_private.end_lapsed_claims(j.job_id);
 insert into fabrik_private.job_claim(job_id, claimed_by, claimed_at) values (j.job_id, a.actor_id, j.claimed_at);
 return jsonb_build_object('job', fabrik_private.job_json(j), 'claim_minutes', 10);
end $$;

create or replace function fabrik.fabrik_finish_job(p_job uuid, p_result jsonb default null, p_error text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; j fabrik_private.job; code text;
begin
 a:=fabrik_private.current_actor();
 if p_job is null then raise exception 'Name the job, as its claim gave it' using errcode='22023'; end if;
 if p_result is not null and jsonb_typeof(p_result)<>'object' then raise exception 'A job''s result is a JSON object' using errcode='22023'; end if;
 select * into j from fabrik_private.job where job_id=p_job for update;
 select s.code into code from fabrik.scope s where s.scope_id=j.scope_id;
 if j.job_id is null or j.state<>'claimed' or j.claimed_by is distinct from a.actor_id or not fabrik_private.job_claim_holds(j.claimed_at) then
  return fabrik_private.log_refusal('fabrik_finish_job',
   'Refused: this job is not claimed by you, or its claim is over 10 minutes old. Claim it again', code, null, null);
 end if;
 if not (code=any(fabrik_private.embedding_buckets())) then
  return fabrik_private.log_refusal('fabrik_finish_job', 'Refused: you may no longer run jobs in the scope this job is in', code, null, null);
 end if;
 if p_error is null then
  update fabrik_private.job set state='done', result=coalesce(p_result, '{}'::jsonb), error=null, finished_at=clock_timestamp()
  where job_id=p_job returning * into j;
 else
  update fabrik_private.job set result=p_result, error=left(p_error, 2000),
   state=case when attempts>=5 then 'failed' else 'claimed' end, finished_at=case when attempts>=5 then clock_timestamp() end
  where job_id=p_job returning * into j;
 end if;
 update fabrik_private.job_claim set ended_at=clock_timestamp(), outcome=case when p_error is null then 'done' else 'error' end,
  error=left(p_error, 2000)
 where claim_id=(select c.claim_id from fabrik_private.job_claim c where c.job_id=p_job and c.claimed_by=a.actor_id and c.ended_at is null
  order by c.claimed_at desc limit 1);
 return jsonb_build_object('job', fabrik_private.job_json(j));
end $$;

create or replace function fabrik.fabrik_release_job(p_job uuid, p_progress jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; j fabrik_private.job; code text; claim uuid;
begin
 a:=fabrik_private.current_actor();
 if p_job is null then raise exception 'Name the job, as its claim gave it' using errcode='22023'; end if;
 if p_progress is not null and jsonb_typeof(p_progress)<>'object' then raise exception 'A job''s progress is a JSON object' using errcode='22023'; end if;
 if pg_column_size(p_progress)>65536 then raise exception 'A job''s progress is 64 KB at most' using errcode='22023'; end if;
 select * into j from fabrik_private.job where job_id=p_job for update;
 select s.code into code from fabrik.scope s where s.scope_id=j.scope_id;
 select c.claim_id into claim from fabrik_private.job_claim c
 where c.job_id=p_job and c.claimed_by=a.actor_id and c.claimed_at=j.claimed_at and c.ended_at is null;
 if j.job_id is null or j.state<>'claimed' or j.claimed_by is distinct from a.actor_id or not fabrik_private.job_claim_holds(j.claimed_at)
    or claim is null then
  return fabrik_private.log_refusal('fabrik_release_job',
   'Refused: this job is not claimed by you, its claim is over 10 minutes old, or you have already ended it', code, null, null);
 end if;
 if not (code=any(fabrik_private.embedding_buckets())) then
  return fabrik_private.log_refusal('fabrik_release_job', 'Refused: you may no longer run jobs in the scope this job is in', code, null, null);
 end if;
 update fabrik_private.job set state='waiting', attempts=greatest(attempts-1, 0), claimed_by=null, claimed_at=null,
  result=coalesce(p_progress, result)
 where job_id=p_job returning * into j;
 update fabrik_private.job_claim set ended_at=clock_timestamp(), outcome='released', error=null where claim_id=claim;
 return jsonb_build_object('job', fabrik_private.job_json(j));
end $$;

create or replace function fabrik.fabrik_waiting_jobs() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 return fabrik_private.jobs_waiting(fabrik_private.read_actor());
end $$;
revoke all on function fabrik.fabrik_claim_job(text,text[]), fabrik.fabrik_finish_job(uuid,jsonb,text),
 fabrik.fabrik_release_job(uuid,jsonb), fabrik.fabrik_waiting_jobs() from public, anon;
grant execute on function fabrik.fabrik_claim_job(text,text[]), fabrik.fabrik_finish_job(uuid,jsonb,text),
 fabrik.fabrik_release_job(uuid,jsonb), fabrik.fabrik_waiting_jobs() to authenticated;

create or replace function fabrik_private.job_events(p_from timestamptz, p_to timestamptz)
returns table(at timestamptz, k text, event text, scope_id uuid, actor_id uuid, subject text, details jsonb)
language sql stable security definer set search_path=pg_catalog as $$
 select c.claimed_at, 'j:'||c.claim_id::text, 'job_claimed', j.scope_id, c.claimed_by, j.kind||' job',
  jsonb_build_object('job_id', j.job_id, 'lane', j.lane, 'kind', j.kind, 'claim_id', c.claim_id)
 from fabrik_private.job_claim c join fabrik_private.job j on j.job_id=c.job_id where c.claimed_at>=p_from and c.claimed_at<p_to
 union all
 select c.ended_at, 'k:'||c.claim_id::text, case c.outcome when 'done' then 'job_done' when 'released' then 'job_released' else 'job_failed' end, j.scope_id, c.claimed_by,
  j.kind||' job', jsonb_build_object('job_id', j.job_id, 'lane', j.lane, 'kind', j.kind, 'claim_id', c.claim_id, 'error', c.error)
 from fabrik_private.job_claim c join fabrik_private.job j on j.job_id=c.job_id where c.ended_at>=p_from and c.ended_at<p_to
$$;
revoke all on function fabrik_private.job_events(timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function fabrik_private.job_events(timestamptz,timestamptz) to fabrik_reader;

create or replace function fabrik_private.close_embed_jobs() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer;
begin
 if to_regclass('file_search.chunk_sentence') is null then return 0; end if;
 update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
  result=jsonb_build_object('closed_by', 'fabrik', 'reason', 'Nothing of the file waits for a vector')
 where j.kind='embed' and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)))
  and not exists (select 1 from file_search.chunk c join file_search.file_version v on v.version_id=c.version_id
   where c.object_id=(j.payload->>'file')::uuid and c.state='waiting' and c.attempts<5 and v.state not in ('retired','purged'))
  and not exists (select 1 from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
   join file_search.file_version v on v.version_id=c.version_id
   where w.object_id=(j.payload->>'file')::uuid and w.state='waiting' and w.attempts<5 and c.state in ('waiting','embedded')
    and v.state not in ('retired','purged'));
 get diagnostics n=row_count;
 return n;
end $$;
revoke all on function fabrik_private.close_embed_jobs() from public, anon, authenticated;

create or replace function fabrik_private.close_connections_jobs() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer; reader_on boolean;
begin
 if to_regclass('file_search.chunk_extraction') is null or to_regclass('file_search.chunk_extraction_attempt') is null then return 0; end if;
 reader_on:=fabrik_private.graph_reader_on();
 update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
  result=jsonb_build_object('closed_by', 'fabrik', 'reason', case when reader_on then 'Connections are on, so fabrik reads the file itself'
   else 'No part of the file waits to be read' end)
 where j.kind='connections' and j.lane='session'
  and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)))
  and (reader_on or not exists (select 1 from file_search.file_version v join file_search.chunk c on c.version_id=v.version_id
   where v.object_id=(j.payload->>'file')::uuid and v.state='extracted'
    and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
    and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')));
 get diagnostics n=row_count;
 return n;
end $$;
revoke all on function fabrik_private.close_connections_jobs() from public, anon, authenticated;

create or replace function fabrik_private.jobs_dispatch() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare address text; secret text; k record; called integer:=0;
begin
 update fabrik_private.job set lane='hosted', state='waiting'
 where lane='device' and fallback_after is not null and created_at+fallback_after<clock_timestamp() and attempts<5
  and (state='waiting' or (state='claimed' and not fabrik_private.job_claim_holds(claimed_at)));
 update fabrik_private.job set state='failed', finished_at=clock_timestamp(), error=coalesce(error, 'No answer after five attempts')
 where state='claimed' and attempts>=5 and not fabrik_private.job_claim_holds(claimed_at);
 perform fabrik_private.close_embed_jobs();
 perform fabrik_private.close_connections_jobs();
 perform fabrik_private.end_lapsed_claims();
 for k in select s.kind, s.hosted_function from fabrik_private.job_settings s
  where s.hosted_on and s.hosted_function is not null
   and exists (select 1 from fabrik_private.job j where j.lane='hosted' and j.kind=s.kind and j.state='waiting')
  order by s.kind loop
  if address is null then
   select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
   select decrypted_secret into secret from vault.decrypted_secrets where name='fabrik_jobs_secret';
   if address is null or secret is null then
    raise exception 'The project address or the jobs secret is missing from Vault: run schedule.sql' using errcode='55000';
   end if;
  end if;
  perform net.http_post(url:=address||'/functions/v1/'||k.hosted_function, body:=jsonb_build_object('kind', k.kind),
   headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret), timeout_milliseconds:=150000);
  called:=called+1;
 end loop;
 return called;
end $$;
revoke all on function fabrik_private.jobs_dispatch() from public, anon, authenticated;

create or replace function fabrik_private.file_text_jobs() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if new.object_id is null or not exists (select 1 from fabrik.scope s where s.code=new.bucket_id) then return new; end if;
 begin
  if to_regprocedure('file_search.worker_wait()') is not null then
   perform fabrik_private.enqueue_job('device', 'embed', new.bucket_id,
    jsonb_build_object('file', new.object_id, 'name', new.name, 'version', new.version_id), 5, 'embed:'||new.object_id, false,
    file_search.worker_wait());
  end if;
  if not fabrik_private.graph_reader_on() and new.bucket_id=any(fabrik_private.graph_reader_buckets()) then
   perform fabrik_private.enqueue_job('session', 'connections', new.bucket_id,
    jsonb_build_object('file', new.object_id, 'name', new.name, 'version', new.version_id), 5, 'connections:'||new.object_id);
  end if;
 exception when others then
  raise warning 'fabrik added no job for the file %: %', new.name, sqlerrm;
 end;
 return new;
end $$;
revoke all on function fabrik_private.file_text_jobs() from public, anon, authenticated;
do $$
begin
 if to_regclass('file_search.file_version') is not null then
  create or replace trigger file_text_jobs after update of state on file_search.file_version
   for each row when (new.state='extracted' and old.state is distinct from 'extracted') execute function fabrik_private.file_text_jobs();
 end if;
end $$;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_get_audit(p_from timestamptz, p_to timestamptz, p_cursor text default null, p_limit integer default 100)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; c_at bigint; c_key text; result jsonb;
begin
 a:=fabrik_private.read_actor();
 if p_limit is null or p_limit not between 1 and 100 then raise exception 'Limit must be 1 through 100' using errcode='22023'; end if;
 if p_from is null or p_to is null or p_from>=p_to then raise exception 'A period needs a start before its end' using errcode='22023'; end if;
 if p_cursor is not null then
  if p_cursor !~ '^[0-9]+/[a-z]:[0-9a-f-]+$' then raise exception 'Invalid audit cursor' using errcode='22023'; end if;
  c_at:=split_part(p_cursor,'/',1)::bigint; c_key:=split_part(p_cursor,'/',2);
 end if;
 with events as (
  select v.recorded_at at,'v:'||v.version_id::text k,'record_saved' event,r.scope_id,v.executor_actor_id actor_id,v.title subject,v.change_reason reason,
   jsonb_build_object('record_id',v.record_id,'kind',r.kind,'version_id',v.version_id,'version_number',v.version_number,
    'authorisation_id',v.authorisation_id,'accountable_human_id',v.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(v.accountable_human_id)) details
  from fabrik_private.audit_versions(p_from,p_to) v cross join lateral (select v.kind,v.scope_id) r
  union all
  select d.deleted_at,'d:'||d.deletion_id::text,'record_deleted',d.scope_id,d.executor_actor_id,d.kind,d.reason,
   jsonb_build_object('record_id',d.record_id,'kind',d.kind,'deletion_id',d.deletion_id,'authorisation_id',d.authorisation_id,
    'accountable_human_id',d.accountable_human_id,'accountable_human_name',fabrik_private.actor_name(d.accountable_human_id),
    'approved_by_actor_id',z.issued_by_actor_id,'approved_by_name',fabrik_private.actor_name(z.issued_by_actor_id),'content_sha256',d.content_sha256)
  from fabrik.record_deletion d left join fabrik.authorisation z on z.authorisation_id=d.authorisation_id
  where d.deleted_at>=p_from and d.deleted_at<p_to
  union all
  select m.moved_at,'m:'||m.move_id::text,'record_moved',m.to_scope_id,m.executor_actor_id,
   coalesce(case when fabrik_private.can_read_record(m.record_id) then
    (select v.title from fabrik.record_version v where v.record_id=m.record_id order by v.change_no desc limit 1) end,m.kind),m.reason,
   jsonb_build_object('record_id',m.record_id,'kind',m.kind,'move_id',m.move_id,'request_id',m.request_id,
    'from_scope_id',m.from_scope_id,'from_scope_name',fabrik_private.scope_name(m.from_scope_id),
    'to_scope_id',m.to_scope_id,'to_scope_name',fabrik_private.scope_name(m.to_scope_id))
   ||case when a.authority_class='administrator' then jsonb_build_object('losing_access',m.losing_access,'gaining_access',m.gaining_access) else '{}'::jsonb end
  from fabrik.record_move m where m.moved_at>=p_from and m.moved_at<p_to
  union all
  select c.at,'c:'||lpad(c.event_id::text,19,'0'),case c.field when 'owner_actor_id' then 'scope_handed_on'
    when 'is_private' then case when c.new_value='true' then 'sessions_made_private' else 'sessions_made_ordinary' end else 'scope_renamed' end,c.scope_id,c.changed_by_actor_id,
   case c.field when 'owner_actor_id' then fabrik_private.actor_name(c.new_value::uuid) when 'is_private' then fabrik_private.scope_name(c.scope_id) else c.new_value end,c.reason,
   jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value)
   ||case when c.field='owner_actor_id' then jsonb_build_object('old_owner_name',fabrik_private.actor_name(c.old_value::uuid),
    'new_owner_name',fabrik_private.actor_name(c.new_value::uuid)) else '{}'::jsonb end
  from fabrik.scope_change c where c.at>=p_from and c.at<p_to
  union all
  select s.created_at,'o:'||s.scope_id::text,'scope_created',s.scope_id,s.created_by,s.display_name,coalesce(s.created_reason,'Made at setup'),
   jsonb_build_object('code',s.code,'description',s.description,'is_private',s.is_private,'owner_name',fabrik_private.actor_name(s.owner_actor_id))
  from fabrik.scope s where s.created_at>=p_from and s.created_at<p_to
  union all
  select x.at,'x:'||lpad(x.event_id::text,19,'0'),'scope_deleted',null::uuid,x.deleted_by_actor_id,x.display_name,x.reason,
   jsonb_build_object('deleted_scope_id',x.scope_id,'code',x.code,'is_private',x.is_private,
    'description',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.description end,
    'grants_removed',case when x.is_private and x.deleted_by_actor_id<>a.actor_id then null else x.grants_removed end)
  from fabrik.scope_deletion x where x.at>=p_from and x.at<p_to
  union all
  select z.issued_at,'g:'||z.authorisation_id::text,case when z.mode='explicit_approval' then 'approval_given' else 'grant_issued' end,z.scope_id,z.issued_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,
    'record_kinds',z.record_kinds,'record_id',z.record_id,'own_records',z.own_records,'expires_at',z.expires_at)
  from fabrik.authorisation z where z.issued_at>=p_from and z.issued_at<p_to
  union all
  select z.revoked_at,'r:'||z.authorisation_id::text,'grant_revoked',z.scope_id,z.revoked_by_actor_id,
   fabrik_private.actor_name(z.executor_actor_id),z.revocation_reason,
   jsonb_build_object('authorisation_id',z.authorisation_id,'executor_actor_id',z.executor_actor_id,'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds)
  from fabrik.authorisation z where z.revoked_at>=p_from and z.revoked_at<p_to
  union all
  select c.changed_at,'a:'||c.change_id::text,case when c.old_value is null then 'actor_created' else 'actor_changed' end,null::uuid,c.changed_by_actor_id,
   fabrik_private.actor_name(c.actor_id),null::text,
   jsonb_build_object('changed_actor_id',c.actor_id)||case when c.old_value is null then '{}'::jsonb
    else jsonb_build_object('field',c.field,'old_value',c.old_value,'new_value',c.new_value) end
  from fabrik.actor_change c where c.changed_at>=p_from and c.changed_at<p_to and (c.old_value is not null or c.field='actor_id')
  union all
  select f.at,'f:'||lpad(f.event_id::text,19,'0'),'file_'||f.event,f.scope_id,f.actor_id,f.name,null::text,
   jsonb_build_object('object_id',f.object_id,'previous_name',f.previous_name,'attributed_by',f.attributed_by,'login',f.login)
  from fabrik.file_event f where f.at>=p_from and f.at<p_to
  union all
  select s.at,'s:'||lpad(s.event_id::text,19,'0'),s.event,null::uuid,s.actor_id,fabrik_private.actor_name(s.actor_id),null::text,
   jsonb_build_object('session_id',s.session_id,'auth_user_id',s.auth_user_id,'user_agent',s.user_agent,'ip',s.ip)
  from fabrik.sign_in_event s where s.at>=p_from and s.at<p_to
  union all
  select n.at,'n:'||lpad(n.event_id::text,19,'0'),'change_refused',
   case when a.authority_class='administrator' or fabrik_private.can_see_scope(n.scope_id) or fabrik_private.scope_owner(n.scope_id)=a.actor_id then n.scope_id end,
   n.actor_id,n.problem,null::text,
   jsonb_build_object('function',n.function_name,'kind',n.kind,'record_id',n.record_id,'problem',n.problem,'auth_user_id',n.auth_user_id)
  from fabrik.refusal_event n where n.at>=p_from and n.at<p_to
  union all
  select t.at,'t:'||lpad(t.event_id::text,19,'0'),'access_template_changed',null::uuid,t.changed_by_actor_id,t.code,t.reason,
   jsonb_build_object('code',t.code,'old_grants',t.old_value->'grants','new_grants',t.new_value->'grants',
    'old_description',t.old_value->>'description','new_description',t.new_value->>'description',
    'old_authority_class',t.old_value->>'authority_class','new_authority_class',t.new_value->>'authority_class')
  from fabrik.access_template_change t where t.at>=p_from and t.at<p_to
  union all
  select q2.at,'h:'||lpad(q2.event_id::text,19,'0'),'second_factor_set',null::uuid,q2.changed_by_actor_id,q2.new_value,q2.reason,
   jsonb_build_object('old_value',q2.old_value,'new_value',q2.new_value)
  from fabrik.sign_in_setting_change q2 where q2.at>=p_from and q2.at<p_to and a.authority_class='administrator'
  union all
  select g.at,g.k,g.event,null::uuid,g.actor_id,g.subject,null::text,g.details
  from fabrik_private.graph_batch_events(p_from,p_to) g where a.authority_class='administrator'
  union all
  select sl.at,'i:'||lpad(sl.event_id::text,19,'0'),sl.event,sl.scope_id,sl.actor_id,sl.service,null::text,
   jsonb_build_object('login_id',sl.login_id,'service',sl.service,'username',sl.username,'fields',to_jsonb(sl.fields))
  from fabrik_private.shared_login_event sl where sl.at>=p_from and sl.at<p_to
   and (a.authority_class='administrator' or fabrik_private.opens_logins(sl.scope_id))
  union all
  select je.at,je.k,je.event,je.scope_id,je.actor_id,je.subject,null::text,je.details
  from fabrik_private.job_events(p_from,p_to) je where a.authority_class='administrator' or je.actor_id=a.actor_id),
 keyed as (select e.*,(extract(epoch from e.at)*1000000)::bigint micros from events e),
 page as (select * from keyed where p_cursor is null or (micros,k)<(c_at,c_key) order by micros desc,k desc limit p_limit)
 select jsonb_build_object(
  'items',coalesce(jsonb_agg(jsonb_build_object('at',p.at,'event',p.event,'scope_id',p.scope_id,'scope_name',fabrik_private.scope_name(p.scope_id),
    'actor_id',p.actor_id,'actor_name',fabrik_private.actor_name(p.actor_id),'subject',p.subject,'reason',p.reason)||p.details order by p.micros desc,p.k desc),'[]'::jsonb),
  'next_cursor',case when count(*)=p_limit then (array_agg(p.micros::text||'/'||p.k order by p.micros,p.k))[1] end) into result
 from page p;
 return result;
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'fabrik_jobs_secret',
 'Shared secret the schedule sends to the hosted functions that run jobs')
where not exists (select 1 from vault.decrypted_secrets where name = 'fabrik_jobs_secret');
select cron.schedule('fabrik-jobs', '* * * * *', 'select fabrik_private.jobs_dispatch()');

insert into fabrik_private.schema_upgrade(id) values ('0031-job-queue') on conflict (id) do nothing;
