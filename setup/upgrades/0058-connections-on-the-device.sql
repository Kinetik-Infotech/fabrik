-- 0058-connections-on-the-device
-- base: 23fe9c7
-- redeploy: none
-- A file's connections, the entities and relations read out of its parts, are read first on the computer of a person
-- signed in, with Claude Code under their own Claude sign-in, as its vectors are made there first. Each file whose text
-- file search has taken, in a scope the graph reader reads, gets a device connections job, falling back after
-- worker_wait() to a session while connections are off. While connections are on, the job stays in the device lane
-- until no part of its file waits: the graph reader reads each part that waited past worker_wait() with no computer
-- holding it, beside the computers. fabrik_claim_extraction claims up to 10 of a file's waiting parts for 10 minutes,
-- and fabrik_record_extractions keeps what the computer read of each, fitted to the glossary as the graph reader's reads
-- are. fabrik_work_status names the person's computer, or another, while one holds a claim of parts to read them for
-- connections. Needs file search's upgrade 0026-connections-on-the-device. The same text is in setup.sql. Safe to run
-- twice. Run as the postgres login.

-- The scopes whose parts a person's computer reads for connections: those the graph reader reads, where the person may
-- open files and add or change them, as for a vector. Upgrade 0058-connections-on-the-device.
create or replace function fabrik_private.connection_buckets() returns text[]
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce(array_agg(b order by b), '{}'::text[]) from unnest(fabrik_private.embedding_buckets()) b
 where b=any(fabrik_private.graph_reader_buckets())
$$;
revoke all on function fabrik_private.connection_buckets() from public, anon, authenticated;

-- Claims up to p_limit, 1 through 10, of the parts of the file p_file waiting to be read for connections, in place
-- order, for 10 minutes, in a scope the graph reader reads where the person may open files and add or change them.
-- Gives each part's id, the file's name, the part's place and text, and how many parts of those scopes still wait that
-- the person may claim, to 10,000. A part another call or computer holds is passed over. Upgrade
-- 0058-connections-on-the-device.
create or replace function fabrik.fabrik_claim_extraction(p_file uuid, p_limit integer default 10) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; claimed jsonb;
begin
 a:=fabrik_private.current_actor();
 if p_limit is null or p_limit not between 1 and 10 then raise exception 'p_limit is 1 through 10' using errcode='22023'; end if;
 if p_file is null then raise exception 'Name the file whose parts to claim, as its connections job gives it' using errcode='22023'; end if;
 if to_regprocedure('file_search.claim_graph_for_device(uuid,text[],uuid,integer)') is null then
  raise exception 'This project''s file search reads connections in a hosted function alone: ask the administrator to apply file search''s upgrade 0026-connections-on-the-device' using errcode='55000';
 end if;
 b:=fabrik_private.connection_buckets();
 select coalesce(jsonb_agg(jsonb_build_object('part_id',c.chunk_id,'file',c.object_id,'name',c.name,'place',c.place,'text',c.body)
   order by c.ordinal),'[]'::jsonb) into claimed
 from file_search.claim_graph_for_device(a.actor_id,b,p_file,p_limit) c;
 return jsonb_build_object('claimed',claimed,'claim_minutes',10,'waiting',file_search.graph_waiting_for_device(a.actor_id,b));
end $$;
revoke all on function fabrik.fabrik_claim_extraction(uuid,integer) from public, anon;
grant execute on function fabrik.fabrik_claim_extraction(uuid,integer) to authenticated;

-- Keeps what the person's computer read of up to 10 claimed parts. p_rows is [{part_id, entities, relations}] for a
-- read, [{part_id, error}] for a read that failed, and [{part_id, release: true}] to hand a part back unread, with no
-- attempt counted. A read is fitted to the glossary and trimmed as the graph reader's are, each finding that fits none
-- dropped and counted, and saved in the person's name. A failed read, or a save file search refuses, counts one failed
-- attempt, with its reason, and the third marks the part failed. A part whose read failed goes back at once, so the
-- computer reads it again before it ends the file's job, which would otherwise leave it unread while connections are
-- off. A part not claimed by the person in the last 10 minutes, or no longer in a scope where
-- they may open files and add or change them, is passed over. Gives each part's outcome: saved; not saved, with file
-- search's reason, such as a part saved before or withheld since; failed; released; or passed over. Upgrade
-- 0058-connections-on-the-device.
create or replace function fabrik.fabrik_record_extractions(p_rows jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; r jsonb; ch uuid; ok boolean; f jsonb; t jsonb; res jsonb; outcome text; reason text;
 dropped integer; out jsonb:='[]'::jsonb; seen uuid[]:='{}';
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.release_graph_claims(uuid,uuid[])') is null then
  raise exception 'This project''s file search reads connections in a hosted function alone: ask the administrator to apply file search''s upgrade 0026-connections-on-the-device' using errcode='55000';
 end if;
 if jsonb_typeof(coalesce(p_rows,'null'))<>'array' or jsonb_array_length(p_rows) not between 1 and 10 then
  raise exception 'p_rows is a list of 1 to 10 parts, each {part_id, entities, relations}, {part_id, error} or {part_id, release: true}' using errcode='22023';
 end if;
 if exists (select 1 from jsonb_array_elements(p_rows) x where jsonb_typeof(x)<>'object' or coalesce(x->>'part_id','') !~ '^[0-9a-f-]{36}$'
   or not (x ? 'entities' or x ? 'error' or x ? 'release')) then
  raise exception 'Each row names its part_id and holds entities and relations, an error, or release' using errcode='22023';
 end if;
 b:=fabrik_private.connection_buckets();
 for r in select x from jsonb_array_elements(p_rows) x loop
  ch:=(r->>'part_id')::uuid; dropped:=0; reason:=null;
  continue when ch=any(seen);
  seen:=seen||ch;
  select true into ok from file_search.chunk c join storage.objects o on o.id=c.object_id
  where c.chunk_id=ch and c.graph_claimed_by=a.actor_id and c.graph_claimed_at>=clock_timestamp()-interval '10 minutes'
   and not c.graph_read and o.bucket_id=any(b)
  for update of c;
  if ok is null then
   outcome:='passed over';
  elsif coalesce((r->>'release')::boolean,false) then
   perform file_search.release_graph_claims(a.actor_id,array[ch]);
   outcome:='released';
  elsif r ? 'error' then
   reason:=left(coalesce(nullif(btrim(r->>'error'),''),'No reason given'),2000);
   perform file_search.fail_extraction(ch,reason);
   perform file_search.release_graph_claims(a.actor_id,array[ch]);
   outcome:='failed';
  else
   begin
    f:=fabrik_private.fit_glossary(r->'entities',coalesce(r->'relations','[]'::jsonb));
    t:=file_search.trim_extraction(f->'entities',f->'relations');
    dropped:=coalesce(jsonb_array_length(f->'dropped'),0)+coalesce(jsonb_array_length(t->'dropped'),0);
    res:=file_search.save_extraction(ch,t->'entities',t->'relations',a.actor_id,a.display_name,false);
    outcome:=case when (res->>'saved')::boolean then 'saved' else 'not saved' end;
    if outcome='not saved' then reason:=res->>'reason'; end if;
   exception when others then
    reason:=left(sqlerrm,2000);
    perform file_search.fail_extraction(ch,reason);
    perform file_search.release_graph_claims(a.actor_id,array[ch]);
    outcome:='failed';
   end;
  end if;
  ok:=null;
  out:=out||jsonb_build_array(jsonb_build_object('part_id',ch,'outcome',outcome)
   ||case when reason is not null then jsonb_build_object('reason',reason) else '{}'::jsonb end
   ||case when outcome='saved' then jsonb_build_object('entities',res->'entities','relations',res->'relations','dropped',dropped) else '{}'::jsonb end);
 end loop;
 return jsonb_build_object('recorded',out);
end $$;
revoke all on function fabrik.fabrik_record_extractions(jsonb) from public, anon;
grant execute on function fabrik.fabrik_record_extractions(jsonb) to authenticated;

-- A file whose text file search has taken gets an embed job, for the computer of a person who may change files in its
-- scope, falling back to file search's worker after worker_wait, once file search makes vectors on the device. In a
-- scope the graph reader reads, it gets a connections job for such a computer too, falling back after the same wait to
-- a session while connections are off; while they are on, the job stays for the computers until no part of its file
-- waits. Before file search's 0026-connections-on-the-device, a connections job is a session's, and only while
-- connections are off. A job that cannot be added never stops file search: the file's parts wait as before, and a
-- warning names the reason. Upgrade 0058-connections-on-the-device.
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
  if new.bucket_id=any(fabrik_private.graph_reader_buckets()) then
   if to_regprocedure('file_search.claim_graph_for_device(uuid,text[],uuid,integer)') is not null then
    perform fabrik_private.enqueue_job('device', 'connections', new.bucket_id,
     jsonb_build_object('file', new.object_id, 'name', new.name, 'version', new.version_id), 6, 'connections:'||new.object_id, false,
     file_search.worker_wait());
   elsif not fabrik_private.graph_reader_on() then
    perform fabrik_private.enqueue_job('session', 'connections', new.bucket_id,
     jsonb_build_object('file', new.object_id, 'name', new.name, 'version', new.version_id), 5, 'connections:'||new.object_id);
   end if;
  end if;
 exception when others then
  raise warning 'fabrik added no job for the file %: %', new.name, sqlerrm;
 end;
 return new;
end $$;
revoke all on function fabrik_private.file_text_jobs() from public, anon, authenticated;

-- Closes each connections job no one holds once no part of its file waits to be read, in any lane. While connections
-- are on, it also closes each connections job in the hosted or session lane, since the graph reader reads what waits
-- once worker_wait() has passed; a device job stays, so the computers keep reading its file beside the graph reader
-- until no part of it waits. While connections are off, a connections job in the hosted lane moves to the session lane.
-- Checks at most 500 jobs a call for files with nothing left. Returns how many it closed. Upgrade
-- 0058-connections-on-the-device.
create or replace function fabrik_private.close_connections_jobs() returns integer
language plpgsql volatile security definer set search_path=pg_catalog set enable_seqscan to off as $$
declare n integer:=0; m integer;
begin
 if to_regclass('file_search.chunk_extraction') is null or to_regclass('file_search.chunk_extraction_attempt') is null then return 0; end if;
 if fabrik_private.graph_reader_on() then
  update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
   result=jsonb_build_object('closed_by', 'fabrik', 'reason', 'Connections are on, so the graph reader reads the file''s parts that wait')
  where j.kind='connections' and j.lane in ('hosted','session')
   and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)));
  get diagnostics n=row_count;
 else
  update fabrik_private.job j set lane='session', fallback_after=null, state='waiting'
  where j.kind='connections' and j.lane='hosted'
   and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)));
 end if;
 with batch as materialized (
  select j.job_id, (j.payload->>'file')::uuid as file from fabrik_private.job j
  where j.kind='connections' and j.state in ('waiting','claimed')
   and (j.state='waiting' or not fabrik_private.job_claim_holds(j.claimed_at))
  order by j.swept_at nulls first, j.created_at limit 500 for update skip locked),
 judged as materialized (
  select b.job_id, (select 1 from file_search.file_version v join file_search.chunk c on c.version_id=v.version_id
    where v.object_id=b.file and v.state='extracted'
     and not exists (select 1 from file_search.chunk_extraction x where x.chunk_id=c.chunk_id)
     and not exists (select 1 from file_search.chunk_extraction_attempt t where t.chunk_id=c.chunk_id and t.state='failed')
    limit 1) is null as finished
  from batch b),
 swept as (
  update fabrik_private.job j set swept_at=clock_timestamp(),
   state=case when g.finished then 'done' else j.state end,
   finished_at=case when g.finished then clock_timestamp() else j.finished_at end,
   result=case when g.finished then jsonb_build_object('closed_by', 'fabrik', 'reason', 'No part of the file waits to be read') else j.result end
  from judged g where j.job_id=g.job_id
  returning g.finished)
 select count(*) filter (where finished) into m from swept;
 return n+m;
end $$;
revoke all on function fabrik_private.close_connections_jobs() from public, anon, authenticated;

-- Called every minute by the schedule schedule.sql sets up. Moves each device job past its fallback_after to the hosted
-- lane, and a connections job to the session lane while connections are off; while they are on, a connections job
-- stays in the device lane, and the graph reader reads its file's parts that waited beside the computers. It fails
-- each job whose fifth claim ran out, closes the extract, embed and connections jobs with nothing left to do, ends each
-- claim that ran out, releases each new item that waited 30 minutes for its attachments, and calls the hosted function
-- of each kind job_settings switches on while one of its jobs waits in the hosted lane. Returns how many functions it
-- called. Upgrade 0058-connections-on-the-device.
create or replace function fabrik_private.jobs_dispatch() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare address text; secret text; k record; called integer:=0; reader boolean:=fabrik_private.graph_reader_on();
begin
 update fabrik_private.job set lane=case when kind='connections' then 'session' else 'hosted' end,
  fallback_after=case when kind='connections' then null else fallback_after end, state='waiting'
 where lane='device' and fallback_after is not null and created_at+fallback_after<clock_timestamp() and attempts<5
  and not (kind='connections' and reader)
  and (state='waiting' or (state='claimed' and not fabrik_private.job_claim_holds(claimed_at)));
 update fabrik_private.job set state='failed', finished_at=clock_timestamp(), error=coalesce(error, 'No answer after five attempts')
 where state='claimed' and attempts>=5 and not fabrik_private.job_claim_holds(claimed_at);
 perform fabrik_private.close_extract_jobs();
 perform fabrik_private.close_embed_jobs();
 perform fabrik_private.close_connections_jobs();
 perform fabrik_private.end_lapsed_claims();
 perform fabrik_private.release_items();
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

-- Where each kind of the business's own work stands, in the scopes the person reads: what waits, what was done in the
-- last hour, and who does it now, as fabrik_private.work_now names them. The kinds are reading files' text, parts'
-- vectors, sentences' vectors and connections, counted from file search's running counts, then triage and each other
-- kind of job in the job queue. Each count stops at 100,000, with at_least true when it stopped there. A count is a
-- number alone, never a file's name. The job queue's extract, embed and connections jobs are counted in their kinds'
-- parts, not again. jobs gives the queue's own counts by kind and lane. Needs file search's upgrade 0020-work-tally for
-- the file counts; without it, only the queue's jobs are counted. Upgrade 0048-work-status. Connections name the
-- person's computer, or another person's, while one holds a claim of a file's parts to read them for connections, from
-- file search's 0026-connections-on-the-device; the graph reader while connections are on; and a session that claimed
-- a connections job. Upgrade 0058-connections-on-the-device.
create or replace function fabrik.fabrik_work_status() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cap constant integer:=100000; readable text[]; fs jsonb; reader boolean:=fabrik_private.graph_reader_on();
 since timestamptz:=clock_timestamp()-interval '1 hour'; jobs jsonb; work jsonb:='[]'::jsonb; k text; c jsonb; j jsonb;
begin
 a:=fabrik_private.read_actor();
 readable:=array(select fabrik_storage.usable_buckets('read'));
 if to_regprocedure('file_search.work_counts(text[],text[],uuid)') is not null then
  fs:=file_search.work_counts(readable,
   array(select x from unnest(fabrik_private.graph_reader_buckets()) x where x=any(readable)), a.actor_id);
 end if;
 -- The job queue's open jobs in the scopes the person reads, to 100,000 in all, and those done in the last hour.
 with open as materialized (
  select o.kind, o.lane, o.state='claimed' and fabrik_private.job_claim_holds(o.claimed_at) as held, o.claimed_by
  from fabrik_private.job o join fabrik.scope s on s.scope_id=o.scope_id
  where o.state in ('waiting','claimed') and o.attempts<5 and s.code=any(readable) limit cap+1),
 done as (
  select d.kind, count(*) as n from (select f.kind from fabrik_private.job f join fabrik.scope s on s.scope_id=f.scope_id
   where f.state='done' and f.finished_at>=since and s.code=any(readable) limit cap+1) d group by d.kind),
 kinds as (select o.kind from open o union select d.kind from done d union select 'triage')
 select coalesce(jsonb_agg(jsonb_build_object('kind',kk.kind,
   'waiting',(select count(*) from open o where o.kind=kk.kind),
   'lanes',(select coalesce(jsonb_object_agg(l.lane,l.n),'{}'::jsonb) from (select o.lane, count(*) n from open o where o.kind=kk.kind group by o.lane) l),
   'done_last_hour',coalesce((select d.n from done d where d.kind=kk.kind),0),
   'now',fabrik_private.work_now(
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='device' and o.claimed_by=a.actor_id),
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='device' and o.claimed_by<>a.actor_id),
    exists(select 1 from open o where o.kind=kk.kind and o.lane='hosted')
     and coalesce((select st.hosted_on from fabrik_private.job_settings st where st.kind=kk.kind),false),
    exists(select 1 from open o where o.kind=kk.kind and o.held and o.lane='session')),
   'at_least',(select count(*) from open)>cap) order by kk.kind),'[]'::jsonb) into jobs
 from kinds kk;

 if fs is not null then
  -- Files' text and vectors: a computer that claimed some, and file search's hosted worker, which takes what waited.
  foreach k in array array['text','parts','sentences'] loop
   c:=fs->k;
   work:=work||jsonb_build_array(jsonb_build_object('kind',k,
    'label',case k when 'text' then 'Reading files'' text' when 'parts' then 'Parts'' vectors' else 'Sentences'' vectors' end,
    'unit',case k when 'text' then 'files' when 'parts' then 'parts' else 'sentences' end,
    'waiting',c->'waiting','files',c->'files','done_last_hour',c->'done_last_hour','at_least',c->'at_least',
    'now',fabrik_private.work_now((c->>'claimed_by_you')::boolean,(c->>'claimed_by_others')::boolean,
     (fs->'hosted'->>case k when 'text' then 'extract' else 'embed' end)::boolean and (c->>'waiting')::bigint>0,false)));
  end loop;
  -- Connections: a computer that claimed parts to read them for connections, the graph reader in the business's project
  -- while connections are on, and a session that claimed a connections job.
  c:=fs->'connections';
  j:=(select x from jsonb_array_elements(jobs) x where x->>'kind'='connections');
  work:=work||jsonb_build_array(jsonb_build_object('kind','connections','label','Connections','unit','parts',
   'waiting',c->'waiting','files',c->'files','done_last_hour',c->'done_last_hour','at_least',c->'at_least',
   'now',fabrik_private.work_now(coalesce((c->>'claimed_by_you')::boolean,false),coalesce((c->>'claimed_by_others')::boolean,false),
    reader and (c->>'waiting')::bigint>0,coalesce(j->'now' ? 'session',false))));
 end if;
 -- Triage and each other kind of job, counted by jobs.
 work:=work||coalesce((select jsonb_agg(jsonb_build_object('kind',x->>'kind',
   'label',case x->>'kind' when 'triage' then 'Triage' else initcap(replace(x->>'kind','_',' ')) end,'unit','jobs',
   'waiting',x->'waiting','done_last_hour',x->'done_last_hour','at_least',x->'at_least','now',x->'now') order by x->>'kind')
  from jsonb_array_elements(jobs) x
  where fs is null or x->>'kind' not in ('extract','embed','connections')),'[]'::jsonb);
 return jsonb_build_object('work',work,'jobs',jobs,'reader',jsonb_build_object('on',reader),
  'hosted',coalesce(fs->'hosted','{}'::jsonb),'checked_at',clock_timestamp());
end $$;
revoke all on function fabrik.fabrik_work_status() from public, anon;
grant execute on function fabrik.fabrik_work_status() to authenticated;

-- Each file whose parts already wait to be read for connections, in a scope the graph reader reads, gets its device
-- connections job, waiting worker_wait() from now, and each session's connections job no one holds becomes one.
do $$
begin
 if to_regprocedure('file_search.claim_graph_for_device(uuid,text[],uuid,integer)') is not null then
  update fabrik_private.job j set lane='device', priority=6, fallback_after=(clock_timestamp()-j.created_at)+file_search.worker_wait()
  where j.kind='connections' and j.lane='session'
   and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)));
  perform fabrik_private.enqueue_job('device', 'connections', o.bucket_id,
   jsonb_build_object('file', o.id, 'name', o.name), 6, 'connections:'||o.id, false, file_search.worker_wait())
  from file_search.work_tally w join storage.objects o on o.id=w.object_id
  where w.kind='connections' and w.waiting>0 and o.bucket_id=any(fabrik_private.graph_reader_buckets());
 end if;
end $$;

insert into fabrik_private.schema_upgrade(id) values ('0058-connections-on-the-device') on conflict (id) do nothing;
