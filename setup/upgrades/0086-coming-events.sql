-- 0086-coming-events
-- base: 7bd14cc
-- redeploy: slack-events, source-watch, calendar-feed, fabrik-apps

create table if not exists fabrik_private.event_notice (
 actor_id uuid not null references fabrik.actor(actor_id),
 calendar_id uuid not null references fabrik.calendar(calendar_id),
 uid text not null,
 starts_at timestamptz not null,
 notified_at timestamptz not null default now(),
 primary key (actor_id, calendar_id, uid, starts_at)
);
create index if not exists event_notice_starts_idx on fabrik_private.event_notice(actor_id, starts_at);
create index if not exists event_notice_calendar_idx on fabrik_private.event_notice(calendar_id);
alter table fabrik_private.event_notice enable row level security;
revoke all on fabrik_private.event_notice from public, anon, authenticated;

create index if not exists calendar_event_change_idx on fabrik.calendar_event(calendar_id,recurrence_id) where recurrence_id is not null;

create or replace function fabrik.fabrik_coming_events() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set enable_seqscan to off set enable_bitmapscan to off set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; lo timestamptz:=now(); hi timestamptz:=now()+interval '60 minutes'; cals uuid[]; changeable uuid[];
 singles jsonb; series jsonb; found_series integer; past text;
begin
 a:=fabrik_private.read_actor();
 cals:=array(select fabrik_private.readable_calendars());
 changeable:=array(select fabrik_private.changeable_calendars());
 past:=to_char(lo-interval '2 days','YYYYMMDD');
 select coalesce(jsonb_agg(fabrik_private.event_json(e)-'description'-'alarms' order by e.dtstart),'[]'::jsonb) into singles from (
  select e.* from unnest(cals) c cross join lateral (select x.* from fabrik.calendar_event x where x.calendar_id=c and x.dtstart>=lo and x.dtstart<hi
    and x.deleted_at is null and x.recurrence_id is null and x.rrule is null and cardinality(x.rdate)=0 and not x.all_day and x.status<>'cancelled'
   order by x.dtstart limit 200) e order by e.dtstart limit 200) e;
 with changed as materialized (
  select o.* from unnest(cals) c cross join lateral (select x.* from fabrik.calendar_event x where x.calendar_id=c and x.recurrence_id is not null
    and x.recurrence_id>=lo-interval '1 day' and x.recurrence_id<hi+interval '1 day' and x.deleted_at is null offset 0) o
  union all
  select o.* from unnest(cals) c cross join lateral (select x.* from fabrik.calendar_event x where x.calendar_id=c and x.dtstart>=lo and x.dtstart<hi
    and x.recurrence_id is not null and x.deleted_at is null and (x.recurrence_id<lo-interval '1 day' or x.recurrence_id>=hi+interval '1 day') offset 0) o),
 repeating as (
  select e.* from fabrik.calendar_event e where e.calendar_id=any(cals) and e.deleted_at is null and e.recurrence_id is null
   and (e.rrule is not null or cardinality(e.rdate)>0) and not e.all_day and e.status<>'cancelled' and e.dtstart<hi
   and (coalesce(substring(upper(e.rrule) from 'UNTIL=([0-9]{8})')>=past,true) or cardinality(e.rdate)>0
    or exists(select 1 from changed o where o.calendar_id=e.calendar_id and o.uid=e.uid and o.dtstart>=lo and o.dtstart<hi))
  order by e.dtstart desc, e.event_id limit 1001),
 kept as (select r.* from repeating r order by r.dtstart desc, r.event_id limit 1000),
 dates as (
  select k.* from kept k
  union all
  select o.* from changed o where (o.calendar_id,o.uid) in (select k.calendar_id,k.uid from kept k))
 select (select count(*) from repeating), coalesce((select jsonb_agg(fabrik_private.event_json(row(d.*)::fabrik.calendar_event)-'description'-'alarms') from dates d),'[]'::jsonb)
  into found_series, series;
 return jsonb_build_object('from',lo,'to',hi,'events',singles||series,'truncated',found_series>1000,
  'calendars',coalesce((select jsonb_agg(fabrik_private.calendar_json(c,c.calendar_id=any(changeable)) order by c.scope_id is not null,lower(c.name))
   from fabrik.calendar c where c.calendar_id=any(cals)),'[]'::jsonb),
  'shown',coalesce((select jsonb_agg(jsonb_build_object('calendar_id',n.calendar_id,'uid',n.uid,'starts_at',n.starts_at))
   from fabrik_private.event_notice n where n.actor_id=a.actor_id and n.starts_at>=lo and n.starts_at<hi),'[]'::jsonb),
  'emails',coalesce((select jsonb_agg(distinct x.email) from (
    select lower(u.email::text) as email from auth.users u where u.id=a.auth_user_id
    union all
    select lower(m.address) from fabrik_private.mailbox m join fabrik_private.sources() s on s.source='mail_'||replace(m.name,'-','_')
    where s.scope in (select fabrik_storage.usable_buckets('read'))) x where x.email<>''),'[]'::jsonb));
end $$;

create or replace function fabrik.fabrik_mark_events_shown(p_events jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; marked integer;
begin
 perform fabrik_private.lock_writes();
 a:=fabrik_private.current_actor();
 if jsonb_typeof(p_events) is distinct from 'array' or jsonb_array_length(p_events)>50 then
  raise exception 'Give a list of up to 50 events, each with event_id and starts_at' using errcode='22023';
 end if;
 insert into fabrik_private.event_notice(actor_id, calendar_id, uid, starts_at)
 select distinct a.actor_id, e.calendar_id, e.uid, x.starts_at
 from jsonb_to_recordset(p_events) x(event_id uuid, starts_at timestamptz)
 join fabrik.calendar_event e on e.event_id=x.event_id and e.deleted_at is null
 where x.starts_at is not null and e.calendar_id in (select fabrik_private.readable_calendars())
 on conflict do nothing;
 get diagnostics marked=row_count;
 delete from fabrik_private.event_notice n where n.actor_id=a.actor_id and n.starts_at in (
  select o.starts_at from fabrik_private.event_notice o where o.actor_id=a.actor_id and o.starts_at<now()-interval '7 days' order by o.starts_at limit 100);
 return jsonb_build_object('marked', marked);
end $$;
revoke all on function fabrik.fabrik_coming_events(), fabrik.fabrik_mark_events_shown(jsonb) from public, anon, authenticated;
grant execute on function fabrik.fabrik_coming_events(), fabrik.fabrik_mark_events_shown(jsonb) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0086-coming-events') on conflict (id) do nothing;
