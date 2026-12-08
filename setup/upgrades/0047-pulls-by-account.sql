-- 0047-pulls-by-account
-- base: ba1dbc8
-- redeploy: none
-- A connector source named no account, so a session signed in to one Google account fetched another account's calendar
-- into its copy. fabrik_queue_due_pulls now queues a pull only for a connector source whose properties name its account,
-- the address its connector is signed in to, and the pull runs only through a connector signed in to that account. The
-- same text is in setup.sql. Safe to run twice. Run as the postgres login.

-- A source as fabrik_list_sources and fabrik_query_scope give it, now with its account.
create or replace function fabrik_private.source_json(p_source text, p_scope text, p_record uuid, p_detail jsonb) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('source', p_source, 'system', coalesce(p_detail->>'system', p_source), 'via', p_detail->>'via',
  'account', nullif(btrim(p_detail->>'account'), ''), 'scope', p_scope, 'bucket', p_scope, 'folder', 'sources/'||p_source||'/', 'record_id', p_record,
  'ringfenced', p_scope<>'systems', 'hosted', coalesce((select h.hosted from fabrik_private.source_hosted h where h.source=p_source), false),
  'objects', case when jsonb_typeof(p_detail->'objects')='array' then (select coalesce(jsonb_agg(case when jsonb_typeof(o)='object'
     and o->>'name'=any(coalesce((select h.history_done from fabrik_private.source_hosted h where h.source=p_source), '{}'))
    then o||'{"history_done": true}'::jsonb else o end order by n), '[]'::jsonb) from jsonb_array_elements(p_detail->'objects') with ordinality x(o, n))
   else coalesce(p_detail->'objects', '[]'::jsonb) end,
  'last_copy', (select max(o->>'last_copy') from jsonb_array_elements(case when jsonb_typeof(p_detail->'objects')='array' then p_detail->'objects' else '[]'::jsonb end) o))
$$;
revoke all on function fabrik_private.source_json(text,text,uuid,jsonb) from public, anon, authenticated;

-- Queues a session pull for each object of a source copied through a Claude connector, its via connector, that names
-- its account, the address the connector is signed in to, and whose last
-- copy is over 15 minutes old, once its history is in, in the scopes where the person may change files: at most p_limit, 1 to 100, the
-- oldest copy first. A mailbox's source, a calendar feed's and a source whose hosted pulls are on are left out, since
-- fabrik copies them itself, and so is an object still loading its history, which the nightly task carries on. A pull
-- that waits or is claimed is not queued twice, and an object whose last pull ended, done or failed, in the last 15
-- minutes waits for the next, so a pull that finds nothing new or fails is not run every turn. Answers how many objects
-- are due, and how many session pulls the person may claim now. The changes hook calls it each turn while the person's
-- watch setting is on.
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
   and x.detail->>'via'='connector'
   and coalesce(btrim(x.detail->>'account'), '')<>''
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

insert into fabrik_private.schema_upgrade(id) values ('0047-pulls-by-account') on conflict (id) do nothing;
