-- 0048-work-status
-- base: 293d045
-- redeploy: fabrik-apps

create index if not exists job_finished on fabrik_private.job(finished_at) include (kind, scope_id) where state='done';

create or replace function fabrik_private.work_now(p_you boolean, p_other boolean, p_database boolean, p_session boolean) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 select to_jsonb(array_remove(array[case when p_you then 'you' end, case when p_other then 'other' end,
  case when p_database then 'database' end, case when p_session then 'session' end], null))
$$;
revoke all on function fabrik_private.work_now(boolean,boolean,boolean,boolean) from public, anon, authenticated;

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
  foreach k in array array['text','parts','sentences'] loop
   c:=fs->k;
   work:=work||jsonb_build_array(jsonb_build_object('kind',k,
    'label',case k when 'text' then 'Reading files'' text' when 'parts' then 'Parts'' vectors' else 'Sentences'' vectors' end,
    'unit',case k when 'text' then 'files' when 'parts' then 'parts' else 'sentences' end,
    'waiting',c->'waiting','files',c->'files','done_last_hour',c->'done_last_hour','at_least',c->'at_least',
    'now',fabrik_private.work_now((c->>'claimed_by_you')::boolean,(c->>'claimed_by_others')::boolean,
     (fs->'hosted'->>case k when 'text' then 'extract' else 'embed' end)::boolean and (c->>'waiting')::bigint>0,false)));
  end loop;
  c:=fs->'connections';
  j:=(select x from jsonb_array_elements(jobs) x where x->>'kind'='connections');
  work:=work||jsonb_build_array(jsonb_build_object('kind','connections','label','Connections','unit','parts',
   'waiting',c->'waiting','files',c->'files','done_last_hour',c->'done_last_hour','at_least',c->'at_least',
   'now',fabrik_private.work_now(false,false,reader and (c->>'waiting')::bigint>0,coalesce(j->'now' ? 'session',false))));
 end if;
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

insert into fabrik_private.schema_upgrade(id) values ('0048-work-status') on conflict (id) do nothing;
