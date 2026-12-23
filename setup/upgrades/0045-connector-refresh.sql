-- 0045-connector-refresh
-- base: 6be8d65
-- redeploy: fabrik-apps

create or replace function fabrik_private.copy_time(p text) returns timestamptz
language plpgsql stable set search_path=pg_catalog set timezone='UTC' set datestyle='ISO,YMD' as $$
declare t timestamptz;
begin
 if p is null or p !~ '^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}(:?\d{2})?)?$' then return null; end if;
 t:=p::timestamptz;
 return case when isfinite(t) then t end;
exception when others then return null;
end $$;
revoke all on function fabrik_private.copy_time(text) from public, anon, authenticated;

create index if not exists job_finished_dedupe on fabrik_private.job(dedupe_key, finished_at)
 where dedupe_key is not null and state in ('done','failed');

create or replace function fabrik.fabrik_queue_due_pulls(p_limit integer default 20) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; editable text[]; d record; n integer:=0;
begin
 perform fabrik_private.lock_writes();
 a:=fabrik_private.current_actor();
 editable:=fabrik_private.embedding_buckets();
 for d in
  select x.source, x.scope, o->>'name' as object, fabrik_private.copy_time(o->>'last_copy') as copied
  from fabrik_private.sources() x
  cross join lateral jsonb_array_elements(fabrik_private.source_json(x.source, x.scope, x.record_id, x.detail)->'objects') o
  where x.scope=any(editable)
   and jsonb_typeof(o)='object'
   and o->>'name' ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
   and o->'history_done'='true'::jsonb
   and fabrik_private.copy_time(o->>'last_copy')<clock_timestamp()-interval '15 minutes'
   and not exists (select 1 from fabrik_private.job j where j.dedupe_key='pull:'||x.source||':'||(o->>'name')
    and j.state in ('done','failed') and j.finished_at>=clock_timestamp()-interval '15 minutes')
   and not coalesce((select h.hosted from fabrik_private.source_hosted h where h.source=x.source), false)
   and not exists (select 1 from fabrik_private.mailbox m where 'mail_'||replace(m.name, '-', '_')=x.source)
   and not exists (select 1 from fabrik_private.calendar_feed f where f.source=x.source)
  order by 4, 1, 3
  limit greatest(1, least(coalesce(p_limit, 20), 100))
 loop
  perform fabrik_private.enqueue_job('session', 'pull', d.scope, jsonb_build_object('source', d.source, 'object', d.object), 5,
   'pull:'||d.source||':'||d.object);
  n:=n+1;
 end loop;
 return jsonb_build_object('due', n, 'waiting', (select count(*) from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id
  where j.lane='session' and j.kind='pull' and j.attempts<5 and s.code=any(editable)
   and (not j.admin_only or a.authority_class='administrator')
   and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)))));
end $$;
revoke all on function fabrik.fabrik_queue_due_pulls(integer) from public, anon;
grant execute on function fabrik.fabrik_queue_due_pulls(integer) to authenticated;

insert into fabrik_private.schema_upgrade(id) values ('0045-connector-refresh') on conflict (id) do nothing;
