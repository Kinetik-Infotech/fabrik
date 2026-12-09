-- 0060-slack-channel-scopes
-- base: 6cd5a2d
-- redeploy: fabrik-apps, slack-events
-- Answers in a Slack channel. A mention of the business's Slack app in a channel is answered in a thread under the
-- question, where everyone in the channel reads it, so it reads only the scopes an administrator opens to channels, and
-- only what the asker may read in them. fabrik_private.slack_channel_scope holds those scopes, General at first. A
-- private scope is never one. The same text is in setup.sql. Safe to run twice. Run as the postgres login.

-- ---- The channel scopes ----
set role fabrik_owner;
-- Each scope open to Slack channels: a channel answer reads only these. Deleting a scope takes it off. Each change to
-- the list is a row of slack_channel_scope_change, which the audit log reads.
create table if not exists fabrik_private.slack_channel_scope (
 scope_id uuid primary key references fabrik.scope(scope_id) on delete cascade,
 added_by uuid,
 added_at timestamptz not null default clock_timestamp()
);
create table if not exists fabrik_private.slack_channel_scope_change (
 change_id bigint generated always as identity primary key,
 at timestamptz not null default clock_timestamp(),
 actor_id uuid not null,
 added uuid[] not null default '{}',
 removed uuid[] not null default '{}'
);
create index if not exists slack_channel_scope_change_at on fabrik_private.slack_channel_scope_change (at);
alter table fabrik_private.slack_channel_scope enable row level security;
alter table fabrik_private.slack_channel_scope_change enable row level security;
revoke all on fabrik_private.slack_channel_scope, fabrik_private.slack_channel_scope_change from public, anon, authenticated;
grant select on fabrik_private.slack_channel_scope, fabrik_private.slack_channel_scope_change to fabrik_reader;
grant select, insert, delete on fabrik_private.slack_channel_scope to fabrik_writer;
grant insert on fabrik_private.slack_channel_scope_change to fabrik_writer;
-- The reader's and the writer's functions check who reads and changes the list themselves.
drop policy if exists slack_channel_scope_reader_read on fabrik_private.slack_channel_scope;
create policy slack_channel_scope_reader_read on fabrik_private.slack_channel_scope for select to fabrik_reader using (true);
drop policy if exists slack_channel_scope_change_reader_read on fabrik_private.slack_channel_scope_change;
create policy slack_channel_scope_change_reader_read on fabrik_private.slack_channel_scope_change for select to fabrik_reader using (true);
drop policy if exists slack_channel_scope_writer_all on fabrik_private.slack_channel_scope;
create policy slack_channel_scope_writer_all on fabrik_private.slack_channel_scope for all to fabrik_writer using (true) with check (true);
drop policy if exists slack_channel_scope_change_writer_insert on fabrik_private.slack_channel_scope_change;
create policy slack_channel_scope_change_writer_insert on fabrik_private.slack_channel_scope_change for insert to fabrik_writer with check (true);
-- General is open to channels at first. A new project's General is made after this file, by first-administrator.sql or
-- bootstrap.sql, which open it there.
insert into fabrik_private.slack_channel_scope(scope_id)
select scope_id from fabrik.scope where code='general' and not is_private on conflict (scope_id) do nothing;
reset role;

-- The scopes open to Slack channels, each with its id, code and name, for any signed-in person. slack-events reads them
-- as the asker before a channel answer.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_slack_channel_scopes() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 perform fabrik_private.read_actor();
 return jsonb_build_object('scopes',coalesce((select jsonb_agg(jsonb_build_object('scope_id',s.scope_id,'code',s.code,'name',s.display_name)
  order by lower(s.display_name),s.scope_id) from fabrik_private.slack_channel_scope c join fabrik.scope s on s.scope_id=c.scope_id
  where not s.is_private),'[]'::jsonb));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;

-- Replaces the scopes open to Slack channels with p_scopes, for an administrator alone. It refuses an unknown scope or a
-- private one, naming it, and changes nothing then. Each change is written to the audit log as slack_channel_scopes_set.
grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_set_slack_channel_scopes(p_scopes uuid[]) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; wanted uuid[]:=array(select distinct x from unnest(coalesce(p_scopes,'{}'::uuid[])) x where x is not null);
 bad text; plus uuid[]; minus uuid[];
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only an administrator chooses the scopes open to Slack channels' using errcode='42501';
 end if;
 if cardinality(wanted)>200 then raise exception 'Choose at most 200 scopes' using errcode='22023'; end if;
 select x::text into bad from unnest(wanted) x where not exists(select 1 from fabrik.scope s where s.scope_id=x) limit 1;
 if bad is not null then raise exception 'There is no scope %',bad using errcode='22023'; end if;
 select s.display_name into bad from fabrik.scope s where s.scope_id=any(wanted) and s.is_private order by lower(s.display_name) limit 1;
 if bad is not null then raise exception 'The scope % is private, so it can''t be open to Slack channels',bad using errcode='22023'; end if;
 plus:=array(select x from unnest(wanted) x where not exists(select 1 from fabrik_private.slack_channel_scope c where c.scope_id=x));
 minus:=array(select c.scope_id from fabrik_private.slack_channel_scope c where not c.scope_id=any(wanted));
 delete from fabrik_private.slack_channel_scope where scope_id=any(minus);
 insert into fabrik_private.slack_channel_scope(scope_id,added_by) select x,a.actor_id from unnest(plus) x;
 if cardinality(plus)>0 or cardinality(minus)>0 then
  insert into fabrik_private.slack_channel_scope_change(actor_id,added,removed) values(a.actor_id,plus,minus);
 end if;
 return jsonb_build_object('scopes',coalesce((select jsonb_agg(jsonb_build_object('scope_id',s.scope_id,'code',s.code,'name',s.display_name)
  order by lower(s.display_name),s.scope_id) from fabrik.scope s where s.scope_id=any(wanted)),'[]'::jsonb),
  'added',to_jsonb(plus),'removed',to_jsonb(minus));
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_slack_channel_scopes(), fabrik.fabrik_set_slack_channel_scopes(uuid[]) from public, anon;
grant execute on function fabrik.fabrik_slack_channel_scopes(), fabrik.fabrik_set_slack_channel_scopes(uuid[]) to authenticated;

-- ---- The audit log ----

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- What happened from p_from until p_to, newest first, as far as the caller may read. Each item
-- names its time, event, scope, actor and subject, with the ids that lead to the full entry. A
-- private scope's handing on is scope_handed_on, and an administrator sees no description of a
-- deleted private scope, nor its grants, unless they deleted it. A refused change is change_refused,
-- for the refused actor, an administrator, and a private scope's owner, with the scope only for a
-- reader who can see it. A change to an access template is access_template_changed. A scope's making
-- is scope_created, with the reason it was added. A change of the second factor is second_factor_set,
-- for administrators. Each batch graph-reader sent and closed is graph_batch_sent and graph_batch_saved, for
-- administrators. Each add, change, removal and opening of a shared login is login_added, login_changed,
-- login_removed or login_opened, without the password, for an administrator and for each person who opens the logins
-- of its scope. Each claim of a job and its end is job_claimed, and job_done, job_released or job_failed, for
-- administrators and for the person who claimed it. Each change to a calendar's event is calendar_event_created,
-- calendar_event_changed, calendar_event_cancelled, calendar_event_imported or calendar_event_replied, and each change
-- to a calendar is calendar_created, calendar_changed, calendar_feed_on or calendar_feed_off, for whoever reads the
-- calendar. Each change to the scopes open to Slack channels is slack_channel_scopes_set, for administrators.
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
  from fabrik_private.job_events(p_from,p_to) je where a.authority_class='administrator' or je.actor_id=a.actor_id
  union all
  select cv.at,'w:'||lpad(cv.version_id::text,19,'0'),'calendar_event_'||cv.change,cl.scope_id,cv.actor_id,cv.summary,cv.reason,
   jsonb_build_object('calendar_id',cv.calendar_id,'calendar_name',cl.name,'event_id',cv.event_id,'uid',cv.uid,'by',cv.by_whom)
  from fabrik_private.calendar_event_version cv join fabrik.calendar cl on cl.calendar_id=cv.calendar_id
  where cv.at>=p_from and cv.at<p_to
  union all
  select cc.at,'y:'||lpad(cc.change_id::text,19,'0'),case cc.change when 'created' then 'calendar_created' when 'changed' then 'calendar_changed'
    else 'calendar_'||cc.change end,cl.scope_id,cc.actor_id,cl.name,cc.reason,
   jsonb_build_object('calendar_id',cc.calendar_id,'calendar_name',cl.name)
  from fabrik_private.calendar_change cc join fabrik.calendar cl on cl.calendar_id=cc.calendar_id
  where cc.at>=p_from and cc.at<p_to
  union all
  select sc.at,'l:'||lpad(sc.change_id::text,19,'0'),'slack_channel_scopes_set',null::uuid,sc.actor_id,'Scopes open to Slack channels',null::text,
   jsonb_build_object('added',(select coalesce(jsonb_agg(jsonb_build_object('scope_id',x,'scope_name',fabrik_private.scope_name(x))),'[]'::jsonb) from unnest(sc.added) x),
    'removed',(select coalesce(jsonb_agg(jsonb_build_object('scope_id',x,'scope_name',fabrik_private.scope_name(x))),'[]'::jsonb) from unnest(sc.removed) x))
  from fabrik_private.slack_channel_scope_change sc where sc.at>=p_from and sc.at<p_to and a.authority_class='administrator'),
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

insert into fabrik_private.schema_upgrade(id) values ('0060-slack-channel-scopes') on conflict (id) do nothing;
