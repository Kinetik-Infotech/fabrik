-- 0087-calendar-fixes
-- base: 3de3ea5
-- redeploy: source-watch, fabrik-apps

set role fabrik_owner;
create or replace function fabrik_private.changeable_calendars() returns setof uuid
language plpgsql stable security definer set search_path=pg_catalog rows 20 as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 return query
 select c.calendar_id from fabrik.calendar c where c.scope_id is null and c.owner_actor_id=a.actor_id
 union all
 select c.calendar_id from fabrik.calendar c join fabrik.scope s on s.scope_id=c.scope_id and s.enabled
 where (a.authority_class='administrator' and not s.is_private)
  or (exists(select 1 from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=s.scope_id
   and z.mode='standing_permission' and z.revoked_at is null and z.record_id is null and not z.own_records
   and z.allowed_actions && array['create','edit'] and fabrik_private.authority_live(z.authorisation_id))
   and s.scope_id in (select g.scope_id from fabrik_private.read_grants() g where g.record_id is null and not g.own_records));
end $$;

create or replace function fabrik_private.changes_calendars_in(p_scope uuid) returns boolean
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 return exists(select 1 from fabrik.scope s where s.scope_id=p_scope and s.enabled and (
  (a.authority_class='administrator' and not s.is_private)
  or (exists(select 1 from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=s.scope_id
   and z.mode='standing_permission' and z.revoked_at is null and z.record_id is null and not z.own_records
   and z.allowed_actions && array['create','edit'] and fabrik_private.authority_live(z.authorisation_id))
   and s.scope_id in (select g.scope_id from fabrik_private.read_grants() g where g.record_id is null and not g.own_records))));
end $$;

create or replace function fabrik_private.import_events(cal fabrik.calendar, p_events jsonb, p_preview boolean, p_actor uuid, p_by text)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare x jsonb; o fabrik.calendar_event; n fabrik.calendar_event; rid timestamptz; tz text; day boolean;
 added integer:=0; replaced integer:=0; kept integer:=0; refused jsonb:='[]'; zones text[]:='{}';
begin
 if p_events is null or jsonb_typeof(p_events)<>'array' then raise exception 'Give the events as a list' using errcode='22023'; end if;
 if jsonb_array_length(p_events)>2000 then raise exception 'Import up to 2000 events at a time' using errcode='22023'; end if;
 for x in select value from jsonb_array_elements(p_events) loop
  begin
   if jsonb_typeof(x)<>'object' or nullif(btrim(coalesce(x->>'uid','')),'') is null then raise exception 'An event needs its uid' using errcode='22023'; end if;
   tz:=coalesce(nullif(btrim(coalesce(x->>'tzid','')),''),cal.tzid);
   if not tz=any(zones) then
    if not fabrik_private.known_zone(tz) then raise exception 'its zone % isn''t one fabrik knows',tz using errcode='22023'; end if;
    zones:=zones||tz;
   end if;
   day:=coalesce((x->>'all_day')::boolean,false);
   rid:=fabrik_private.event_instant(x->>'recurrence_id',tz,day,'recurrence_id');
   select * into o from fabrik.calendar_event e where e.calendar_id=cal.calendar_id and e.uid=btrim(x->>'uid') and e.recurrence_id is not distinct from rid;
   if o.event_id is not null and o.deleted_at is null and not (coalesce((x->>'sequence')::integer,0)>o.sequence
     or (coalesce((x->>'sequence')::integer,0)=o.sequence and nullif(x->>'last_modified','')::timestamptz>o.last_modified)) then
    kept:=kept+1;
   else
    n:=fabrik_private.event_from((x-'event_id'-'calendar_id')||jsonb_build_object('tzid',tz),cal,case when o.event_id is not null then o end,true);
    n.uid:=btrim(x->>'uid'); n.recurrence_id:=rid; n.deleted_at:=null;
    if rid is not null then n.rrule:=null; n.rdate:='{}'; end if;
    if o.event_id is null then added:=added+1; else replaced:=replaced+1; end if;
    if not p_preview then perform fabrik_private.store_event(n,'imported',o,p_actor,p_by,null); end if;
   end if;
  exception when data_exception or integrity_constraint_violation then
   refused:=refused||jsonb_build_array(jsonb_build_object('uid',left(x->>'uid',500),'summary',left(x->>'summary',200),'problem',sqlerrm));
  end;
  o:=null;
 end loop;
 return jsonb_build_object('calendar_id',cal.calendar_id,'calendar',cal.name,'added',added,'replaced',replaced,'kept',kept,
  'refused',refused,'preview',p_preview);
end $$;
reset role;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_calendar_events(p_from timestamptz, p_to timestamptz, p_calendars uuid[] default null, p_words text default null)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare cals uuid[]; words text[]; singles jsonb; series jsonb; changeable uuid[];
begin
 perform fabrik_private.read_actor();
 if p_from is null or p_to is null or p_to<=p_from then raise exception 'A window needs a start before its end' using errcode='22023'; end if;
 if p_to-p_from>interval '400 days' then raise exception 'Ask for 400 days at most' using errcode='22023'; end if;
 cals:=array(select r from fabrik_private.readable_calendars() r where p_calendars is null or r=any(p_calendars));
 changeable:=array(select fabrik_private.changeable_calendars());
 words:=array(select lower(w) from regexp_split_to_table(btrim(coalesce(p_words,'')),'\s+') w where w<>'');
 select coalesce(jsonb_agg(fabrik_private.event_json(e) order by e.dtstart),'[]'::jsonb) into singles from (
  select e.* from fabrik.calendar_event e where e.calendar_id=any(cals) and e.deleted_at is null and e.recurrence_id is null
   and e.rrule is null and cardinality(e.rdate)=0 and e.dtstart>=p_from-interval '35 days' and e.dtstart<p_to
   and coalesce(e.dtend,e.dtstart+coalesce(e.duration,case when e.all_day then interval '1 day' else interval '0' end))>=p_from
   and not exists(select 1 from unnest(words) w where strpos(lower(concat_ws(' ',e.summary,e.location,e.description,e.attendees::text,e.organizer::text)),w)=0)
  order by e.dtstart limit 5000) e;
 select coalesce(jsonb_agg(fabrik_private.event_json(e) order by e.dtstart,e.recurrence_id nulls first),'[]'::jsonb) into series from (
  select e.* from fabrik.calendar_event e where e.calendar_id=any(cals) and e.deleted_at is null and e.recurrence_id is null
   and (e.rrule is not null or cardinality(e.rdate)>0) and (e.dtstart<p_to or exists(select 1 from fabrik.calendar_event m where m.calendar_id=e.calendar_id
    and m.uid=e.uid and m.recurrence_id is not null and m.deleted_at is null and m.dtstart<p_to))
   and not exists(select 1 from unnest(words) w where strpos(lower(concat_ws(' ',e.summary,e.location,e.description,e.attendees::text,e.organizer::text)),w)=0)
  union all
  select o.* from fabrik.calendar_event o where o.calendar_id=any(cals) and o.deleted_at is null and o.recurrence_id is not null
   and exists(select 1 from fabrik.calendar_event s where s.calendar_id=o.calendar_id and s.uid=o.uid and s.recurrence_id is null and s.deleted_at is null
    and (s.rrule is not null or cardinality(s.rdate)>0) and (s.dtstart<p_to or exists(select 1 from fabrik.calendar_event m where m.calendar_id=s.calendar_id
    and m.uid=s.uid and m.recurrence_id is not null and m.deleted_at is null and m.dtstart<p_to))
    and not exists(select 1 from unnest(words) w where strpos(lower(concat_ws(' ',s.summary,s.location,s.description,s.attendees::text,s.organizer::text)),w)=0))
  limit 5000) e;
 return jsonb_build_object('from',p_from,'to',p_to,
  'calendars',coalesce((select jsonb_agg(fabrik_private.calendar_json(c,c.calendar_id=any(changeable)) order by c.scope_id is not null,lower(c.name))
   from fabrik.calendar c where c.calendar_id=any(cals)),'[]'::jsonb),
  'events',singles||series,'truncated',jsonb_array_length(singles)>=5000);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;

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
 early as (
  select e.* from fabrik.calendar_event e join (select distinct o.calendar_id,o.uid from changed o where o.dtstart>=lo and o.dtstart<hi) o
   on e.calendar_id=o.calendar_id and e.uid=o.uid
  where e.recurrence_id is null and e.deleted_at is null and (e.rrule is not null or cardinality(e.rdate)>0)
   and not e.all_day and e.status<>'cancelled' and e.dtstart>=hi),
 kept as ((select r.* from repeating r order by r.dtstart desc, r.event_id limit 1000) union all select y.* from early y),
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

create or replace function fabrik_private.calendar_feed_read(p_hash text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('calendar',jsonb_build_object('calendar_id',c.calendar_id,'name',c.name,'tzid',c.tzid),
  'events',coalesce((select jsonb_agg(fabrik_private.event_json(e) order by e.dtstart,e.recurrence_id nulls first) from (
   select * from fabrik.calendar_event e where e.calendar_id=c.calendar_id and e.deleted_at is null
    and (e.rrule is not null or cardinality(e.rdate)>0 or e.recurrence_id is not null or e.dtstart>=now()-interval '400 days')
   order by e.dtstart desc limit 5000) e),'[]'::jsonb))
 from fabrik.calendar c
 where p_hash ~ '^[0-9a-f]{64}$' and c.feed_token_hash=p_hash
  and case when c.scope_id is null then exists(select 1 from fabrik.actor o where o.actor_id=c.owner_actor_id and o.enabled)
   else exists(select 1 from fabrik.scope s join fabrik.actor b on b.actor_id=c.feed_by and b.enabled
    where s.scope_id=c.scope_id and s.enabled
     and ((b.authority_class='administrator' and not s.is_private)
      or (exists(select 1 from fabrik.authorisation z where z.executor_actor_id=b.actor_id and z.scope_id=s.scope_id
       and z.mode='standing_permission' and z.revoked_at is null and z.record_id is null and not z.own_records
       and z.allowed_actions && array['create','edit'] and fabrik_private.authority_live(z.authorisation_id))
       and s.scope_id in (select g.scope_id from fabrik_private.read_grants(b.actor_id) g where g.record_id is null and not g.own_records)))) end
$$;

insert into fabrik_private.schema_upgrade(id) values ('0087-calendar-fixes') on conflict (id) do nothing;
