-- 0043-extract-jobs
-- base: 73d5b17
-- redeploy: none

insert into fabrik_private.job_settings(kind) values ('extract') on conflict (kind) do nothing;

create or replace function fabrik_private.file_read_jobs() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if tg_op='UPDATE' and old.state='waiting' then return new; end if;
 if new.object_id is null or not exists (select 1 from fabrik.scope s where s.code=new.bucket_id)
  or to_regprocedure('file_search.claim_text_for_device(uuid,text[],integer,uuid)') is null then return new; end if;
 begin
  perform fabrik_private.enqueue_job('device', 'extract', new.bucket_id,
   jsonb_build_object('file', new.object_id, 'name', new.name, 'version', new.version_id), 4, 'extract:'||new.object_id, false,
   file_search.worker_wait());
 exception when others then
  raise warning 'fabrik added no extract job for the file %: %', new.name, sqlerrm;
 end;
 return new;
end $$;
revoke all on function fabrik_private.file_read_jobs() from public, anon, authenticated;
do $$
begin
 if to_regclass('file_search.file_version') is not null then
  create or replace trigger file_read_jobs after insert or update of state on file_search.file_version
   for each row when (new.state='waiting') execute function fabrik_private.file_read_jobs();
 end if;
end $$;

create or replace function fabrik_private.close_extract_jobs() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer;
begin
 if to_regclass('file_search.file_version') is null then return 0; end if;
 update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
  result=jsonb_build_object('closed_by', 'fabrik', 'reason', case when j.lane='hosted' then 'File search''s hosted worker reads the file'
   else 'The file no longer waits for its text' end)
 where j.kind='extract' and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)))
  and (j.lane='hosted' or not exists (select 1 from file_search.file_version v
   where v.object_id=(j.payload->>'file')::uuid and v.state='waiting' and v.attempts<5));
 get diagnostics n=row_count;
 return n;
end $$;
revoke all on function fabrik_private.close_extract_jobs() from public, anon, authenticated;

create or replace function fabrik_private.jobs_dispatch() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare address text; secret text; k record; called integer:=0;
begin
 update fabrik_private.job set lane='hosted', state='waiting'
 where lane='device' and fallback_after is not null and created_at+fallback_after<clock_timestamp() and attempts<5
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

do $$
begin
 if to_regclass('file_search.file_version') is not null
  and to_regprocedure('file_search.claim_text_for_device(uuid,text[],integer,uuid)') is not null then
  perform fabrik_private.enqueue_job('device', 'extract', v.bucket_id,
   jsonb_build_object('file', v.object_id, 'name', v.name, 'version', v.version_id), 4, 'extract:'||v.object_id, false,
   file_search.worker_wait())
  from file_search.file_version v
  where v.state='waiting' and v.attempts<5 and v.object_id is not null and exists (select 1 from fabrik.scope s where s.code=v.bucket_id);
 end if;
end $$;

insert into fabrik_private.schema_upgrade(id) values ('0043-extract-jobs') on conflict (id) do nothing;
