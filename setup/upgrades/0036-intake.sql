-- 0036-intake
-- base: 54dc063
-- redeploy: fabrik-apps, source-pull, source-watch, graph-reader, file-search-worker


alter table fabrik_private.mailbox_watch add column if not exists sent_uidvalidity text check (length(sent_uidvalidity)<=40),
 add column if not exists sent_uidnext bigint check (sent_uidnext>=0),
 add column if not exists history_until bigint check (history_until>=0),
 add column if not exists sent_history_until bigint check (sent_history_until>=0);

create table if not exists fabrik_private.new_item (
 item_id uuid primary key default gen_random_uuid(),
 scope_id uuid not null references fabrik.scope(scope_id) on delete cascade,
 source text not null check (length(source) between 1 and 200),
 object text not null check (length(object) between 1 and 200),
 key text not null check (length(key) between 1 and 1000),
 object_id uuid,
 version_id uuid,
 item_date timestamptz,
 copied_at timestamptz not null default now(),
 text text,
 label jsonb not null default '{}'::jsonb check (jsonb_typeof(label)='object'),
 attachments jsonb not null default '[]'::jsonb check (jsonb_typeof(attachments)='array'),
 triage jsonb check (triage is null or jsonb_typeof(triage)='object'),
 history boolean not null default false,
 sent boolean not null default false,
 waiting_on integer not null default 0 check (waiting_on>=0),
 released_at timestamptz,
 triage_failed_at timestamptz,
 suspect jsonb check (suspect is null or jsonb_typeof(suspect)='array'),
 constraint new_item_file check ((object_id is null)=(version_id is null))
);
create unique index if not exists new_item_row on fabrik_private.new_item(scope_id, source, object, key) where object_id is null;
create unique index if not exists new_item_version on fabrik_private.new_item(object_id, version_id) where object_id is not null;
create index if not exists new_item_shown on fabrik_private.new_item(scope_id, copied_at) where triage is not null and not history;
create index if not exists new_item_waiting on fabrik_private.new_item(copied_at) where released_at is null;
create index if not exists new_item_files on fabrik_private.new_item(scope_id, copied_at) where object_id is not null;
revoke all on fabrik_private.new_item from public, anon, authenticated;

create table if not exists fabrik_private.item_notice (
 item_id uuid not null references fabrik_private.new_item(item_id) on delete cascade,
 actor_id uuid not null references fabrik.actor(actor_id),
 notified_at timestamptz not null default now(),
 primary key (item_id, actor_id)
);
revoke all on fabrik_private.item_notice from public, anon, authenticated;

create table if not exists fabrik_private.mail_known_domain (
 mailbox text not null references fabrik_private.mailbox(name) on delete cascade,
 domain text not null check (length(domain) between 1 and 253),
 first_seen timestamptz not null default now(),
 primary key (mailbox, domain)
);
revoke all on fabrik_private.mail_known_domain from public, anon, authenticated;

insert into fabrik_private.job_settings(kind, hosted_on, hosted_function) values ('triage', true, 'graph-reader'), ('index_copy', true, 'source-pull')
on conflict (kind) do nothing;

create or replace function fabrik_private.queue_triage(p_scope_id uuid, p_items uuid[]) returns uuid
language plpgsql volatile security definer set search_path=pg_catalog as $$
begin
 if coalesce(cardinality(p_items), 0)=0 then return null; end if;
 return fabrik_private.enqueue_job(case when fabrik_private.graph_reader_on() then 'hosted' else 'session' end, 'triage',
  (select s.code from fabrik.scope s where s.scope_id=p_scope_id), jsonb_build_object('items', to_jsonb(p_items)), 4);
end $$;

create or replace function fabrik_private.item_line(p_text text, p_max integer) returns text
language sql immutable set search_path=pg_catalog as $$
 select nullif(left(btrim(regexp_replace(coalesce(p_text, ''), '[[:cntrl:]]+', ' ', 'g')), p_max), '')
$$;
revoke all on function fabrik_private.item_line(text,integer) from public, anon, authenticated;

create or replace function fabrik_private.note_new_items(p_scope text, p_source text, p_object text, p_items jsonb, p_history boolean)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare sid uuid; noted integer; old integer; ready uuid[]; job uuid;
begin
 select s.scope_id into sid from fabrik.scope s where s.code=p_scope;
 if sid is null then raise exception 'No scope has the code %', p_scope using errcode='22023'; end if;
 if coalesce(btrim(p_source), '')='' or coalesce(btrim(p_object), '')='' then
  raise exception 'New items name their source and object' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_items, 'null'))<>'array' then raise exception 'New items are a list' using errcode='22023'; end if;
 if exists (select 1 from jsonb_array_elements(p_items) x where jsonb_typeof(x)<>'object' or coalesce(btrim(x->>'key'), '')=''
   or (x ? 'attachments' and jsonb_typeof(x->'attachments') not in ('array','null'))) then
  raise exception 'Each new item names its key, and its attachments are a list' using errcode='22023'; end if;
 with given as (
  select distinct on (x->>'key') x->>'key' as key, (x->>'date')::timestamptz as item_date, x->>'text' as text,
   jsonb_strip_nulls(jsonb_build_object('from', fabrik_private.item_line(x->>'from', 200), 'title', fabrik_private.item_line(x->>'title', 200))) as label,
   coalesce(nullif(x->'attachments', 'null'::jsonb), '[]'::jsonb) as attachments, coalesce(x->'sent'='true'::jsonb, false) as sent,
   (select jsonb_agg(jsonb_build_object('check', left(e->>'check', 40), 'why', fabrik_private.item_line(e->>'why', 240)) order by r.at)
    from jsonb_array_elements(case when jsonb_typeof(x->'suspect')='array' then x->'suspect' else '[]'::jsonb end) with ordinality r(e, at)
    where jsonb_typeof(e)='object') as suspect,
   coalesce(x->'spam'='true'::jsonb, false) as spam
  from jsonb_array_elements(p_items) x),
 checked as (
  select g.key, g.item_date, g.text, g.label, g.sent, g.suspect, g.spam,
   coalesce((select jsonb_agg(case when jsonb_typeof(e)='object' and e ? 'path' and exists (select 1 from file_search.file_version v
      where v.bucket_id=p_scope and v.name=e->>'path' and v.state in ('extracted','no_text','unsupported','failed'))
     then e||'{"read": true}'::jsonb else e end order by a.at) from jsonb_array_elements(g.attachments) with ordinality a(e, at)), '[]'::jsonb) as attachments
  from given g),
 marked as (
  select c.*, (select count(*) from jsonb_array_elements(c.attachments) e where jsonb_typeof(e)='object' and e ? 'path'
    and not coalesce(e->'read'='true'::jsonb, false))::integer as waiting_on,
   coalesce(p_history, false) or coalesce(c.item_date<now()-interval '7 days', false) as history from checked c),
 added as (
  insert into fabrik_private.new_item(scope_id, source, object, key, item_date, label, text, attachments, history, sent, waiting_on, released_at,
   suspect, triage)
  select sid, lower(btrim(p_source)), btrim(p_object), m.key, m.item_date, m.label, case when not m.history and not m.spam then m.text end, m.attachments,
   m.history, m.sent, m.waiting_on, case when m.waiting_on=0 or m.spam then now() end, m.suspect,
   case when m.spam then jsonb_build_object('class', 'noise', 'summary', 'The mail server marked it as spam.', 'why', null, 'due', null,
    'related', '[]'::jsonb, 'triaged_at', now(), 'by', 'server') end
  from marked m
  on conflict (scope_id, source, object, key) where object_id is null do nothing
  returning item_id, history, released_at, triage)
 select count(*), count(*) filter (where a.history),
  coalesce(array_agg(a.item_id order by a.item_id) filter (where not a.history and a.released_at is not null and a.triage is null), '{}')
 into noted, old, ready from added a;
 job:=fabrik_private.queue_triage(sid, ready);
 return jsonb_build_object('noted', noted, 'history', old, 'queued', cardinality(ready), 'job_id', job);
end $$;

create or replace function fabrik_private.save_triage(p_item_id uuid, p_triage jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare i fabrik_private.new_item; t jsonb; due date; cls text:=p_triage->>'class'; withheld integer:=0;
begin
 if jsonb_typeof(coalesce(p_triage, 'null'))<>'object' then raise exception 'Triage is a JSON object' using errcode='22023'; end if;
 select * into i from fabrik_private.new_item where item_id=p_item_id for update;
 if i.item_id is null then raise exception 'No new item has the id %', p_item_id using errcode='22023'; end if;
 if i.sent and coalesce(cls, '') not in ('promise','noise') then
  raise exception 'A sent email''s class is promise or noise' using errcode='22023'; end if;
 if not i.sent and coalesce(cls, '') not in ('action','know','noise','suspect') then
  raise exception 'Triage''s class is action, know, noise or suspect, and promise only for an email the person sent' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_triage->'summary', '""'::jsonb))<>'string' or jsonb_typeof(coalesce(p_triage->'why', 'null'::jsonb)) not in ('string','null')
  or jsonb_typeof(coalesce(p_triage->'related', '[]'::jsonb))<>'array' then
  raise exception 'Triage''s summary and why are text, and related is a list' using errcode='22023'; end if;
 begin due:=nullif(p_triage->>'due', '')::date;
 exception when others then raise exception 'Triage''s due is a date, as YYYY-MM-DD' using errcode='22023';
 end;
 if cls='promise' and due is null then raise exception 'A promise names its due date' using errcode='22023'; end if;
 t:=jsonb_build_object('class', cls, 'summary', coalesce(fabrik_private.item_line(p_triage->>'summary', 160), ''),
  'why', fabrik_private.item_line(p_triage->>'why', 240), 'due', due, 'related', coalesce(p_triage->'related', '[]'::jsonb), 'triaged_at', now());
 update fabrik_private.new_item set triage=t, text=null, released_at=coalesce(released_at, now()), triage_failed_at=null,
  history=history or (sent and cls='noise')
 where item_id=p_item_id returning * into i;
 if cls='suspect' and i.object_id is null then
  update file_search.chunk c set withheld=true
  from file_search.file_version v, fabrik.scope s
  where s.scope_id=i.scope_id and v.bucket_id=s.code and c.version_id=v.version_id and not c.withheld
   and starts_with(v.name, fabrik.fabrik_attachment_folder(i.source, i.key));
  get diagnostics withheld=row_count;
  delete from file_search.entity_source x using file_search.chunk c, file_search.file_version v, fabrik.scope s
  where x.chunk_id=c.chunk_id and c.withheld and v.version_id=c.version_id and s.scope_id=i.scope_id and v.bucket_id=s.code
   and starts_with(v.name, fabrik.fabrik_attachment_folder(i.source, i.key));
  delete from file_search.relation_source x using file_search.chunk c, file_search.file_version v, fabrik.scope s
  where x.chunk_id=c.chunk_id and c.withheld and v.version_id=c.version_id and s.scope_id=i.scope_id and v.bucket_id=s.code
   and starts_with(v.name, fabrik.fabrik_attachment_folder(i.source, i.key));
  perform file_search.delete_unsupported();
  update fabrik_private.job j set state='done', finished_at=clock_timestamp(),
   result=jsonb_build_object('closed_by', 'fabrik', 'reason', 'The file is withheld: triage found its email suspect')
  where j.kind in ('embed','connections') and (j.state='waiting' or (j.state='claimed' and not fabrik_private.job_claim_holds(j.claimed_at)))
   and j.payload->>'file' in (select v.object_id::text from file_search.file_version v join fabrik.scope s on s.code=v.bucket_id
    where s.scope_id=i.scope_id and v.object_id is not null and starts_with(v.name, fabrik.fabrik_attachment_folder(i.source, i.key)));
 end if;
 return jsonb_build_object('item_id', i.item_id, 'class', t->>'class', 'history', i.history, 'withheld', withheld);
end $$;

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
 update fabrik_private.job set lane=want where kind='triage' and state='waiting' and lane<>want;
 return n;
end $$;
revoke all on function fabrik_private.queue_triage(uuid,uuid[]), fabrik_private.note_new_items(text,text,text,jsonb,boolean),
 fabrik_private.save_triage(uuid,jsonb), fabrik_private.release_items() from public, anon, authenticated;

create or replace function fabrik_private.triage_failed() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 update fabrik_private.new_item set triage_failed_at=now()
 where triage is null and triage_failed_at is null and item_id::text in
  (select jsonb_array_elements_text(case when jsonb_typeof(new.payload->'items')='array' then new.payload->'items' else '[]'::jsonb end));
 return new;
end $$;
revoke all on function fabrik_private.triage_failed() from public, anon, authenticated;
create or replace trigger triage_failed after update of state on fabrik_private.job
 for each row when (new.kind='triage' and new.state='failed' and old.state<>'failed') execute function fabrik_private.triage_failed();

create or replace function fabrik_private.file_new_items() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare sid uuid; is_first boolean; t text; i fabrik_private.new_item; r record; hist boolean; changed_at timestamptz; folder text; began timestamptz;
begin
 if new.object_id is null then return new; end if;
 select s.scope_id into sid from fabrik.scope s where s.code=new.bucket_id and s.code not like 'sessions\_%' and s.code not in ('plugins','reference','guides');
 if sid is null then return new; end if;
 begin
  if new.name ~ '^sources/[^/]+/attachments/[^/]+/' then
   if exists (select 1 from fabrik_private.new_item x where x.scope_id=sid and x.object_id is null and x.source=split_part(new.name, '/', 2)
     and x.triage->>'class'='suspect' and starts_with(new.name, fabrik.fabrik_attachment_folder(x.source, x.key))) then
    update file_search.chunk set withheld=true where version_id=new.version_id and not withheld;
   end if;
   for r in update fabrik_private.new_item n set attachments=m.attachments, waiting_on=m.waiting,
     released_at=case when m.waiting=0 then coalesce(n.released_at, now()) else n.released_at end
    from (select x.item_id, x.released_at is not null as was_released, a.attachments,
      (select count(*) from jsonb_array_elements(a.attachments) e where jsonb_typeof(e)='object' and e ? 'path'
       and not coalesce(e->'read'='true'::jsonb, false))::integer as waiting
     from fabrik_private.new_item x
     cross join lateral (select jsonb_agg(case when jsonb_typeof(e)='object' and e->>'path'=new.name then e||'{"read": true}'::jsonb else e end
       order by y.at) as attachments from jsonb_array_elements(x.attachments) with ordinality y(e, at)) a
     where x.scope_id=sid and x.object_id is null and x.source=split_part(new.name, '/', 2)
      and x.attachments @> jsonb_build_array(jsonb_build_object('path', new.name))
      and not x.attachments @> jsonb_build_array(jsonb_build_object('path', new.name, 'read', true))) m
    where n.item_id=m.item_id
    returning n.item_id, n.waiting_on, n.history, n.triage is null as untriaged, m.was_released loop
    if r.waiting_on=0 and not r.was_released and not r.history and r.untriaged then
     perform fabrik_private.queue_triage(sid, array[r.item_id]);
    end if;
   end loop;
   return new;
  end if;
  if new.state<>'extracted' or (starts_with(new.name, 'sources/') and lower(new.name) like '%.parquet') then return new; end if;
  is_first:=not exists (select 1 from file_search.file_version v where v.object_id=new.object_id and v.version_id<>new.version_id
   and v.queued_at<new.queued_at);
  select left(string_agg(x.body, E'\n\n' order by x.ordinal), 100000) into t from file_search.section x
  where x.version_id=new.version_id and md5(x.body) not in (select md5(p.body) from file_search.section p
   where p.version_id=(select v.version_id from file_search.file_version v where v.object_id=new.object_id and v.version_id<>new.version_id
    and v.queued_at<new.queued_at and exists (select 1 from file_search.section y where y.version_id=v.version_id)
    order by v.queued_at desc limit 1));
  if coalesce(btrim(t), '')='' then return new; end if;
  hist:=is_first and starts_with(new.name, 'whatsapp/');
  folder:=substring(new.name from '^files/[^/]+/');
  if not hist and folder is not null then
   select coalesce(o.updated_at, o.created_at) into changed_at from storage.objects o where o.id=new.object_id;
   select min(o.created_at) into began from storage.objects o
   where o.bucket_id=new.bucket_id and o.name like replace(replace(replace(folder, '\', '\\'), '%', '\%'), '_', '\_')||'%';
   hist:=coalesce(changed_at<began+interval '10 minutes', false);
  end if;
  if not hist then
   hist:=(select count(*) from fabrik_private.new_item n where n.scope_id=sid and n.object_id is not null
    and n.copied_at>now()-interval '10 minutes')>=20;
  end if;
  insert into fabrik_private.new_item(scope_id, source, object, key, object_id, version_id, item_date, label, text, history, released_at)
  values (sid, 'files', new.bucket_id, new.name, new.object_id, new.version_id, now(),
   jsonb_build_object('title', fabrik_private.item_line(regexp_replace(new.name, '^.*/', ''), 200)), case when not hist then t end, hist, now())
  on conflict (object_id, version_id) where object_id is not null do nothing
  returning * into i;
  if i.item_id is not null and not i.history then perform fabrik_private.queue_triage(sid, array[i.item_id]); end if;
 exception when others then
  raise warning 'fabrik noted no new item for the file %: %', new.name, sqlerrm;
 end;
 return new;
end $$;
revoke all on function fabrik_private.file_new_items() from public, anon, authenticated;
do $$
begin
 if to_regclass('file_search.file_version') is not null then
  create or replace trigger file_new_items after update of state on file_search.file_version
   for each row when (old.state='waiting' and new.state in ('extracted','no_text','unsupported','failed')) execute function fabrik_private.file_new_items();
 end if;
end $$;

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

alter table fabrik_private.source_hosted add column if not exists history_done text[] not null default '{}';

create or replace function fabrik_private.source_json(p_source text, p_scope text, p_record uuid, p_detail jsonb) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('source', p_source, 'system', coalesce(p_detail->>'system', p_source), 'via', p_detail->>'via',
  'scope', p_scope, 'bucket', p_scope, 'folder', 'sources/'||p_source||'/', 'record_id', p_record,
  'ringfenced', p_scope<>'systems', 'hosted', coalesce((select h.hosted from fabrik_private.source_hosted h where h.source=p_source), false),
  'objects', case when jsonb_typeof(p_detail->'objects')='array' then (select coalesce(jsonb_agg(case when jsonb_typeof(o)='object'
     and o->>'name'=any(coalesce((select h.history_done from fabrik_private.source_hosted h where h.source=p_source), '{}'))
    then o||'{"history_done": true}'::jsonb else o end order by n), '[]'::jsonb) from jsonb_array_elements(p_detail->'objects') with ordinality x(o, n))
   else coalesce(p_detail->'objects', '[]'::jsonb) end,
  'last_copy', (select max(o->>'last_copy') from jsonb_array_elements(case when jsonb_typeof(p_detail->'objects')='array' then p_detail->'objects' else '[]'::jsonb end) o))
$$;

create or replace function fabrik_private.hosted_source(p_source text, p_object text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('source', h.source, 'scope', x.scope, 'system', coalesce(x.detail->>'system', h.source), 'api', h.api->p_object,
  'date', l.o->>'date', 'key', l.o->>'key',
  'history_done', coalesce(l.o->'history_done'='true'::jsonb, false) or p_object=any(h.history_done))
 from fabrik_private.source_hosted h join fabrik_private.sources() x on x.record_id=h.record_id
 left join lateral (select value as o from jsonb_array_elements(case when jsonb_typeof(x.detail->'objects')='array' then x.detail->'objects' else '[]'::jsonb end)
  where value->>'name'=p_object limit 1) l on true
 where h.source=p_source and h.hosted and h.api ? p_object
$$;

create or replace function fabrik_private.finish_hosted_job(p_job uuid, p_result jsonb, p_error text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare j fabrik_private.job; dm uuid:=fabrik_private.data_mapper_ready();
begin
 select * into j from fabrik_private.job where job_id=p_job and lane='hosted' and state='claimed' and claimed_by=dm for update;
 if j.job_id is null then raise exception 'That hosted job is not claimed' using errcode='55000'; end if;
 if p_error is null then
  update fabrik_private.job set state='done', result=coalesce(p_result,'{}'::jsonb), error=null, finished_at=clock_timestamp() where job_id=p_job returning * into j;
  if j.kind='pull' and p_result ? 'cursor' then
   update fabrik_private.source_hosted set cursors=cursors||jsonb_build_object(j.payload->>'object', p_result->'cursor') where source=j.payload->>'source';
  end if;
  if j.kind='pull' and p_result->'done'='true'::jsonb then
   update fabrik_private.source_hosted set history_done=history_done||(j.payload->>'object')
   where source=j.payload->>'source' and not ((j.payload->>'object')=any(history_done));
  end if;
 else
  update fabrik_private.job set result=p_result, error=left(p_error, 2000),
   state=case when attempts>=5 then 'failed' else 'claimed' end, finished_at=case when attempts>=5 then clock_timestamp() end
  where job_id=p_job returning * into j;
 end if;
 update fabrik_private.job_claim set ended_at=clock_timestamp(), outcome=case when p_error is null then 'done' else 'error' end, error=left(p_error, 2000)
 where claim_id=(select c.claim_id from fabrik_private.job_claim c where c.job_id=p_job and c.claimed_by=dm and c.ended_at is null order by c.claimed_at desc limit 1);
 return jsonb_build_object('job', fabrik_private.job_json(j));
end $$;

create or replace function fabrik_private.source_job_lane(p_kind text) returns text
language sql immutable set search_path=pg_catalog as $$
 select case when p_kind in ('pull','propose_terms','match_judge','review','query','attachments') then 'session'
  when p_kind in ('profile','match','drift') then 'device' when p_kind='index_copy' then 'hosted' end
$$;

create or replace function fabrik.fabrik_add_source_job(p_source text, p_kind text, p_payload jsonb default '{}'::jsonb, p_object text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s jsonb; lane text:=fabrik_private.source_job_lane(p_kind); id uuid; dedupe text; field text; kept jsonb; dropped integer:=0;
begin
 perform fabrik_private.current_actor();
 if lane is null then
  raise exception 'A source''s job is pull, profile, propose_terms, match, match_judge, review, drift, query, index_copy or attachments' using errcode='22023';
 end if;
 if p_payload is not null and jsonb_typeof(p_payload)<>'object' then raise exception 'A job''s payload is a JSON object' using errcode='22023'; end if;
 if pg_column_size(p_payload)>262144 then raise exception 'A job''s payload is 256 KB at most' using errcode='22023'; end if;
 s:=fabrik_private.source_of(p_source);
 if s is null or not ((s->>'scope')=any(fabrik_private.embedding_buckets())) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: no source by that name is in a scope where you may change files', s->>'scope', 'model', null);
 end if;
 if p_kind='match' and not coalesce(p_payload ? 'objects', false) then
  kept:=fabrik_private.match_objects((s->>'scope_id')::uuid);
  if jsonb_array_length(kept)<2 then
   raise exception 'Nothing in % to match yet. A match needs two objects with a field for a name, an email address or a phone number', s->>'scope'
    using errcode='22023';
  end if;
  p_payload:=coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('objects', kept);
  kept:=null;
 end if;
 if exists (select 1 from (
   select o->>'source' as n from jsonb_array_elements(case when jsonb_typeof(p_payload->'objects')='array' then p_payload->'objects' else '[]'::jsonb end) o
   union all
   select p->side->>'source' from jsonb_array_elements(case when jsonb_typeof(p_payload->'pairs')='array' then p_payload->'pairs' else '[]'::jsonb end) p
    cross join (values ('a'), ('b')) v(side)) x
  where not coalesce((fabrik_private.source_of(x.n)->>'scope')=any(fabrik_private.embedding_buckets()), false)) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: the job names a source in a scope where you may not change files', s->>'scope', 'model', null);
 end if;
 field:=case p_kind when 'match_judge' then 'pairs' when 'review' then 'items' end;
 if field is not null and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p_payload->field)='array' then p_payload->field else '[]'::jsonb end) p
   cross join (values ('a'), ('b')) v(side)
  where jsonb_typeof(p->side)='object' and (fabrik_private.source_of(p->side->>'source')->>'scope') is distinct from (s->>'scope')) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: a match_judge or review job names only records of sources in its own scope', s->>'scope', 'model', null);
 end if;
 if field is not null and jsonb_typeof(p_payload->field)='array' then
  select coalesce(jsonb_agg(p.value order by p.n) filter (where not fabrik_private.pair_settled(p.value)), '[]'::jsonb),
   count(*) filter (where fabrik_private.pair_settled(p.value))
  into kept, dropped from jsonb_array_elements(p_payload->field) with ordinality p(value, n);
  if dropped>0 then
   if jsonb_array_length(kept)=0 then
    return jsonb_build_object('job_id', null, 'lane', lane, 'kind', p_kind, 'scope', s->>'scope', 'dropped', dropped);
   end if;
   p_payload:=p_payload||jsonb_build_object(field, kept);
  end if;
 end if;
 if p_kind in ('pull','profile','propose_terms','drift') then
  dedupe:=p_kind||':'||(s->>'source')||':'||coalesce(nullif(btrim(p_object),''),'*');
 end if;
 if p_kind='index_copy' then
  field:=coalesce(p_payload->>'name', '');
  if field !~ ('^sources/'||(s->>'source')||'/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}/[^[:cntrl:]]+\.[Pp][Aa][Rr][Qq][Uu][Ee][Tt]$')
   or field ~ '(^|/)\.\.?(/|$)' or split_part(field, '/', 3)='attachments' then
   raise exception 'An index_copy job names a Parquet copy of %, under sources/%/<object>/', s->>'source', s->>'source' using errcode='22023';
  end if;
  if jsonb_typeof(coalesce(p_payload->'history', 'true'::jsonb))<>'boolean' then raise exception 'An index_copy job''s history is true or false' using errcode='22023'; end if;
  if nullif(btrim(p_object),'') is not null and btrim(p_object)<>split_part(field, '/', 3) then
   raise exception 'An index_copy job''s object is the folder its copy is in' using errcode='22023';
  end if;
  select o.id::text into dedupe from storage.objects o where o.bucket_id=s->>'scope' and o.name=field;
  if dedupe is null then raise exception 'No copy is stored at % in %', field, s->>'scope' using errcode='22023'; end if;
  dedupe:='index_copy:'||dedupe;
  p_object:=split_part(field, '/', 3);
  p_payload:=jsonb_build_object('bucket', s->>'scope', 'name', field, 'history', coalesce(p_payload->'history', 'true'::jsonb));
 end if;
 if p_kind='attachments' then
  if (case coalesce(jsonb_typeof(p_payload->'days'), 'null') when 'null' then false
    when 'number' then (p_payload->>'days')::numeric not between 1 and 365 or (p_payload->>'days')::numeric<>trunc((p_payload->>'days')::numeric)
    else true end) then
   raise exception 'An attachments job''s days is a whole number from 1 to 365' using errcode='22023';
  end if;
  dedupe:='attachments:'||(s->>'source');
  p_object:=null;
  p_payload:=jsonb_build_object('days', coalesce((p_payload->>'days')::integer, 90));
 end if;
 id:=fabrik_private.enqueue_job(lane, p_kind, s->>'scope',
  coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('source', s->>'source')||case when nullif(btrim(p_object),'') is not null then jsonb_build_object('object', btrim(p_object)) else '{}'::jsonb end,
  case p_kind when 'pull' then 5 when 'review' then 3 when 'query' then 2 else 6 end, dedupe);
 return jsonb_build_object('job_id', id, 'lane', lane, 'kind', p_kind, 'scope', s->>'scope')||case when dropped>0 then jsonb_build_object('dropped', dropped) else '{}'::jsonb end;
end $$;


create or replace function fabrik.fabrik_note_new_items(p_source text, p_object text, p_items jsonb, p_history boolean default false)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s jsonb;
begin
 perform fabrik_private.lock_writes();
 perform fabrik_private.current_actor();
 s:=fabrik_private.source_of(p_source);
 if s is null or not ((s->>'scope')=any(array(select fabrik_storage.usable_buckets('read'))))
  or not ((s->>'scope')=any(array(select fabrik_storage.usable_buckets('edit')))) then
  return fabrik_private.log_refusal('fabrik_note_new_items', 'Refused: no source by that name is in a scope where you may change files', s->>'scope', 'model', null);
 end if;
 return fabrik_private.note_new_items(s->>'scope', s->>'source', p_object, p_items, p_history);
end $$;

create or replace function fabrik.fabrik_waiting_items(p_limit integer default 20) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 return (with readable as (
   select s.scope_id, s.code, case when a.authority_class='administrator' then '-infinity'::timestamptz
    else coalesce((select min(z.issued_at) from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=s.scope_id
     and z.mode='standing_permission' and z.record_id is null and not z.own_records and 'read'=any(z.allowed_actions)
     and fabrik_private.authority_live(z.authorisation_id)), 'infinity'::timestamptz) end as since
   from fabrik.scope s where s.code in (select fabrik_storage.usable_buckets('read'))),
  unseen as (
   select n.*, r.code from fabrik_private.new_item n join readable r on r.scope_id=n.scope_id and n.copied_at>=r.since
   where not n.history and not exists (select 1 from fabrik_private.item_notice x where x.item_id=n.item_id and x.actor_id=a.actor_id)),
  shown as (
   select u.*, case u.triage->>'class' when 'suspect' then 0 when 'action' then 1 when 'promise' then 1 else 2 end as rank from unseen u
   where u.triage is not null and u.triage->>'class'<>'noise'
   order by rank, coalesce(u.item_date, u.copied_at) desc, u.item_id limit greatest(1, least(coalesce(p_limit, 20), 50))),
  noise as (select u.item_id, u.copied_at from unseen u where u.triage->>'class'='noise'),
  in_session as (
   select distinct e.v from fabrik_private.job j
   cross join lateral jsonb_array_elements_text(case when jsonb_typeof(j.payload->'items')='array' then j.payload->'items' else '[]'::jsonb end) e(v)
   where j.kind='triage' and j.lane='session' and j.state='waiting' and j.scope_id in (select s.scope_id from fabrik.scope s where s.code=any(fabrik_private.embedding_buckets())))
  select jsonb_build_object(
   'items', coalesce((select jsonb_agg(jsonb_build_object('item_id', i.item_id, 'scope', i.code, 'source', i.source, 'object', i.object,
     'key', i.key, 'from', i.label->>'from', 'title', i.label->>'title', 'item_date', coalesce(i.item_date, i.copied_at),
     'attachments', i.attachments, 'triage', i.triage, 'suspect', i.suspect) order by i.rank, coalesce(i.item_date, i.copied_at) desc, i.item_id) from shown i), '[]'::jsonb),
   'noise', (select count(*) from noise),
   'noise_ids', coalesce((select jsonb_agg(z.item_id order by z.copied_at desc, z.item_id)
     from (select * from noise order by copied_at desc, item_id limit 200) z), '[]'::jsonb),
   'untriaged', (select count(*) from unseen u where u.triage is null and u.triage_failed_at is null and u.item_id::text in (select v from in_session))));
end $$;

create or replace function fabrik.fabrik_mark_notified(p_item_ids uuid[]) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; readable uuid[]; marked integer;
begin
 perform fabrik_private.lock_writes();
 a:=fabrik_private.current_actor();
 readable:=array(select s.scope_id from fabrik.scope s where s.code in (select fabrik_storage.usable_buckets('read')));
 insert into fabrik_private.item_notice(item_id, actor_id)
 select n.item_id, a.actor_id from fabrik_private.new_item n where n.item_id=any(coalesce(p_item_ids, '{}')) and n.scope_id=any(readable)
 on conflict (item_id, actor_id) do nothing;
 get diagnostics marked=row_count;
 return jsonb_build_object('marked', marked);
end $$;

create or replace function fabrik.fabrik_save_triage(p_item_id uuid, p_triage jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare code text;
begin
 perform fabrik_private.lock_writes();
 perform fabrik_private.current_actor();
 select s.code into code from fabrik_private.new_item i join fabrik.scope s on s.scope_id=i.scope_id where i.item_id=p_item_id;
 if code is null or not (code=any(array(select fabrik_storage.usable_buckets('read'))))
  or not (code=any(array(select fabrik_storage.usable_buckets('edit')))) then
  return fabrik_private.log_refusal('fabrik_save_triage', 'Refused: no new item by that id is in a scope where you may change files', code, null, null);
 end if;
 return fabrik_private.save_triage(p_item_id, p_triage);
end $$;

create or replace function fabrik.fabrik_get_new_items(p_item_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare b text[];
begin
 perform fabrik_private.read_actor();
 b:=array(select fabrik_storage.usable_buckets('read') intersect select fabrik_storage.usable_buckets('edit'));
 return jsonb_build_object('items', coalesce((select jsonb_agg(jsonb_build_object('item_id', n.item_id, 'scope', s.code, 'source', n.source,
   'object', n.object, 'key', n.key, 'from', n.label->>'from', 'title', n.label->>'title', 'item_date', coalesce(n.item_date, n.copied_at),
   'sent', n.sent, 'text', n.text, 'attachments', n.attachments, 'suspect', n.suspect) order by n.copied_at, n.item_id)
  from fabrik_private.new_item n join fabrik.scope s on s.scope_id=n.scope_id
  where n.item_id=any(coalesce(p_item_ids, '{}')) and n.triage is null and not n.history and s.code=any(b)), '[]'::jsonb));
end $$;
create or replace function fabrik.fabrik_attachment_folder(p_source text, p_key text) returns text
language sql stable set search_path=pg_catalog as $$
 select 'sources/'||p_source||'/attachments/'||case when k.c=p_key and length(p_key) between 1 and 200 and p_key !~ '^\.+$' then p_key
  else left(k.c, 190)||'-'||left(encode(sha256(convert_to(coalesce(p_key, ''), 'UTF8')), 'hex'), 8) end||'/'
 from (select regexp_replace(coalesce(p_key, ''), '[^A-Za-z0-9_.-]', '_', 'g') as c) k
 where p_source ~ '^[a-z][a-z0-9_]{0,62}$'
$$;
revoke all on function fabrik.fabrik_note_new_items(text,text,jsonb,boolean), fabrik.fabrik_waiting_items(integer),
 fabrik.fabrik_mark_notified(uuid[]), fabrik.fabrik_save_triage(uuid,jsonb), fabrik.fabrik_get_new_items(uuid[]),
 fabrik.fabrik_attachment_folder(text,text) from public, anon;
grant execute on function fabrik.fabrik_note_new_items(text,text,jsonb,boolean), fabrik.fabrik_waiting_items(integer),
 fabrik.fabrik_mark_notified(uuid[]), fabrik.fabrik_save_triage(uuid,jsonb), fabrik.fabrik_get_new_items(uuid[]),
 fabrik.fabrik_attachment_folder(text,text) to authenticated;
notify pgrst, 'reload schema';

do $$
declare o record; s record;
begin
 if exists (select 1 from fabrik_private.schema_upgrade where id='0036-intake') then return; end if;
 for o in select x.id, x.bucket_id, x.name from storage.objects x join fabrik.scope c on c.code=x.bucket_id
  where starts_with(x.name, 'sources/') and lower(x.name) like '%.parquet' and x.name !~ '^sources/[^/]+/attachments/' order by x.bucket_id, x.name loop
  perform fabrik_private.enqueue_job('hosted', 'index_copy', o.bucket_id, jsonb_build_object('bucket', o.bucket_id, 'name', o.name,
   'source', split_part(o.name, '/', 2), 'object', split_part(o.name, '/', 3), 'history', true), 6, 'index_copy:'||o.id);
 end loop;
 for s in select x.source, x.scope from fabrik_private.sources() x
  where x.source like 'mail\_%' or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(x.detail->'objects')='array' then x.detail->'objects' else '[]'::jsonb end) b
   where b->>'name'='messages' and b::text like '%"attachments"%') loop
  perform fabrik_private.enqueue_job('session', 'attachments', s.scope, jsonb_build_object('source', s.source, 'days', 90), 6, 'attachments:'||s.source);
 end loop;
end $$;

insert into fabrik_private.schema_upgrade(id) values ('0036-intake') on conflict (id) do nothing;
