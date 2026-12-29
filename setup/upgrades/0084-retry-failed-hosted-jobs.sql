-- 0084-retry-failed-hosted-jobs
-- base: 616c20c
-- redeploy: none

create or replace function fabrik_private.release_items() returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer; ready jsonb; s record; want text:=case when fabrik_private.graph_reader_on() then 'hosted' else 'session' end;
begin
 with released as (
  update fabrik_private.new_item i set released_at=now(),
   attachments=coalesce((select jsonb_agg(case when e ? 'path' and not exists (select 1 from file_search.file_version v
     where v.bucket_id=c.code and v.name=e->>'path' and v.state in ('extracted','no_text','unsupported','failed'))
    then (e-'path')||jsonb_build_object('skipped', 'reading') else e end order by x.at)
    from jsonb_array_elements(i.attachments) with ordinality x(e, at)), '[]'::jsonb)
  from fabrik.scope c where c.scope_id=i.scope_id and i.released_at is null and i.copied_at<now()-interval '30 minutes'
  returning i.item_id, i.scope_id, i.history, i.triage),
 counted as (select count(*) as n from released),
 by_scope as (select r.scope_id, jsonb_agg(r.item_id order by r.item_id) as items from released r
  where not r.history and r.triage is null group by r.scope_id)
 select c.n, coalesce((select jsonb_object_agg(b.scope_id, b.items) from by_scope b), '{}'::jsonb) into n, ready from counted c;
 for s in select key, value from jsonb_each(ready) loop
  perform fabrik_private.queue_triage(s.key::uuid, array(select jsonb_array_elements_text(s.value)::uuid));
 end loop;
 update fabrik_private.job set lane=want, state='waiting' where kind='triage' and lane<>want and attempts<5
  and (state='waiting' or (state='claimed' and not fabrik_private.job_claim_holds(claimed_at)));
 return n;
end $$;
revoke all on function fabrik_private.release_items() from public, anon, authenticated;
create or replace function fabrik_private.hosted_job_waits(p_kind text) returns boolean
language sql volatile set search_path=pg_catalog as $$
 select exists (select 1 from fabrik_private.job w where w.lane='hosted' and w.kind=p_kind and w.state='waiting' and w.attempts<5
   and (w.kind<>'pull' or exists (select 1 from fabrik_private.source_hosted h where h.source=w.payload->>'source' and h.hosted)))
  or exists (select 1 from fabrik_private.job w where w.lane='hosted' and w.kind=p_kind and w.state='claimed' and w.attempts<5
   and not fabrik_private.job_claim_holds(w.claimed_at)
   and (w.kind<>'pull' or exists (select 1 from fabrik_private.source_hosted h where h.source=w.payload->>'source' and h.hosted)))
$$;
revoke all on function fabrik_private.hosted_job_waits(text) from public, anon, authenticated;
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
   and fabrik_private.hosted_job_waits(s.kind)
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

insert into fabrik_private.schema_upgrade(id) values ('0084-retry-failed-hosted-jobs') on conflict (id) do nothing;
