-- 0087-calendar-fixes
-- base: 3de3ea5
-- redeploy: source-watch, fabrik-apps, calendar-feed, slack-events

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

create or replace function fabrik_private.event_from(p jsonb, cal fabrik.calendar, base fabrik.calendar_event, p_import boolean)
returns fabrik.calendar_event language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n fabrik.calendar_event; v text; x jsonb; moved boolean:=false; was_day boolean;
begin
 if base.event_id is not null then n:=base; else
  n.event_id:=gen_random_uuid(); n.calendar_id:=cal.calendar_id; n.sequence:=0; n.summary:=''; n.categories:='{}';
  n.tzid:=cal.tzid; n.all_day:=false; n.rdate:='{}'; n.exdate:='{}'; n.status:='confirmed'; n.transp:='busy';
  n.attendees:='[]'; n.alarms:='[]'; n.created:=clock_timestamp();
 end if;
 was_day:=n.all_day;
 if p ? 'tzid' then
  v:=btrim(coalesce(p->>'tzid',''));
  if not fabrik_private.known_zone(v) then raise exception 'tzid is a time zone''s name, such as Europe/London: % is not one',coalesce(nullif(v,''),'an empty value') using errcode='22023'; end if;
  n.tzid:=v;
 end if;
 if p ? 'all_day' then n.all_day:=coalesce((p->>'all_day')::boolean,false); end if;
 if p ? 'summary' then
  v:=btrim(coalesce(p->>'summary',''));
  if length(v)>1000 then raise exception 'A summary holds up to 1000 characters' using errcode='22023'; end if;
  n.summary:=v;
 end if;
 if p ? 'description' then n.description:=nullif(p->>'description',''); end if;
 if length(n.description)>65536 then raise exception 'A description holds up to 65,536 characters' using errcode='22023'; end if;
 if p ? 'location' then n.location:=nullif(btrim(coalesce(p->>'location','')),''); end if;
 if length(n.location)>1000 then raise exception 'A location holds up to 1000 characters' using errcode='22023'; end if;
 if p ? 'url' then
  n.url:=nullif(btrim(coalesce(p->>'url','')),'');
  if n.url !~ '^https?://[^[:space:]]+$' or length(n.url)>2000 then raise exception 'url is a web address that starts https://' using errcode='22023'; end if;
 end if;
 if p ? 'categories' then
  if jsonb_typeof(p->'categories')<>'array' then raise exception 'categories is a list of words' using errcode='22023'; end if;
  n.categories:=array(select btrim(c) from jsonb_array_elements_text(p->'categories') c where btrim(c)<>'');
  if cardinality(n.categories)>50 or exists(select 1 from unnest(n.categories) c where length(c)>100) then
   raise exception 'categories holds up to 50 words of up to 100 characters each' using errcode='22023'; end if;
 end if;
 if p ? 'dtstart' then
  n.dtstart:=fabrik_private.event_instant(p->>'dtstart',n.tzid,n.all_day,'dtstart');
  moved:=base.event_id is not null and n.dtstart is distinct from base.dtstart;
 elsif base.event_id is not null and n.all_day and not was_day then
  n.dtstart:=fabrik_private.event_instant(to_char(n.dtstart at time zone n.tzid,'YYYY-MM-DD'),n.tzid,true,'dtstart');
 elsif base.event_id is not null and n.all_day and n.tzid<>base.tzid then
  n.dtstart:=(base.dtstart at time zone base.tzid)::date::timestamp at time zone n.tzid; moved:=true;
 end if;
 if n.dtstart is null then raise exception 'An event needs dtstart, when it starts' using errcode='22023'; end if;
 if p ? 'duration' then
  v:=nullif(btrim(coalesce(p->>'duration','')),'');
  if v is null then n.duration:=null;
  elsif v !~ '^P(\d+W)?(\d+D)?(T(\d+H)?(\d+M)?(\d+S)?)?$' or v in ('P','PT') then
   raise exception 'duration is how long the event lasts, as RFC 5545 writes it, such as PT1H30M or P1D' using errcode='22023';
  else n.duration:=v::interval; n.dtend:=null; end if;
 end if;
 if p ? 'dtend' then
  n.dtend:=fabrik_private.event_instant(p->>'dtend',n.tzid,n.all_day,'dtend');
  if n.dtend is not null then n.duration:=null; end if;
  if n.all_day and n.dtend is not null and n.dtend<=n.dtstart then n.dtend:=n.dtstart+interval '1 day'; end if;
 elsif base.event_id is not null and n.all_day and (moved or not was_day) and n.dtend is not null then
  n.dtend:=((n.dtstart at time zone n.tzid)::date+greatest(1,((base.dtend-interval '1 second') at time zone base.tzid)::date
   -(base.dtstart at time zone base.tzid)::date+1))::timestamp at time zone n.tzid;
 elsif moved and base.dtend is not null then
  n.dtend:=n.dtstart+(base.dtend-base.dtstart);
 end if;
 if base.event_id is not null and n.all_day and not was_day and not p ? 'duration' and n.duration is not null then
  n.duration:=make_interval(days=>greatest(1,ceil(extract(epoch from n.duration)/86400)::integer));
 end if;
 if n.dtend is not null and n.dtend<n.dtstart then raise exception 'dtend comes after dtstart' using errcode='22023'; end if;
 if p ? 'rrule' then n.rrule:=fabrik_private.checked_rrule(p->>'rrule',not p_import); end if;
 if p ? 'rdate' then
  if jsonb_typeof(p->'rdate')<>'array' then raise exception 'rdate is a list of starts' using errcode='22023'; end if;
  n.rdate:=array(select fabrik_private.event_instant(d,n.tzid,n.all_day,'rdate') from jsonb_array_elements_text(p->'rdate') d order by 1);
 end if;
 if p ? 'exdate' then
  if jsonb_typeof(p->'exdate')<>'array' then raise exception 'exdate is a list of starts' using errcode='22023'; end if;
  n.exdate:=array(select distinct fabrik_private.event_instant(d,n.tzid,n.all_day,'exdate') from jsonb_array_elements_text(p->'exdate') d order by 1);
 end if;
 if p ? 'status' then
  v:=lower(btrim(coalesce(p->>'status','')));
  if v not in ('confirmed','tentative','cancelled') then raise exception 'status is confirmed, tentative or cancelled' using errcode='22023'; end if;
  n.status:=v;
 end if;
 if p ? 'transp' then
  v:=lower(btrim(coalesce(p->>'transp','')));
  n.transp:=case v when 'busy' then 'busy' when 'opaque' then 'busy' when 'free' then 'free' when 'transparent' then 'free' end;
  if n.transp is null then raise exception 'transp is busy or free' using errcode='22023'; end if;
 end if;
 if p ? 'organizer' then n.organizer:=fabrik_private.event_person(p->'organizer',false); end if;
 if p ? 'attendees' then
  if jsonb_typeof(p->'attendees')<>'array' then raise exception 'attendees is a list of { email, name, role, partstat, rsvp }' using errcode='22023'; end if;
  n.attendees:=coalesce((select jsonb_agg(fabrik_private.event_person(t.v,true) order by t.o) from jsonb_array_elements(p->'attendees') with ordinality t(v,o)),'[]');
  if jsonb_array_length(n.attendees)>200 then raise exception 'An event has up to 200 attendees' using errcode='22023'; end if;
 end if;
 if p ? 'alarms' then
  if jsonb_typeof(p->'alarms')<>'array' or jsonb_array_length(p->'alarms')>20 then raise exception 'alarms is a list of up to 20 { action, trigger }' using errcode='22023'; end if;
  n.alarms:='[]';
  for x in select value from jsonb_array_elements(p->'alarms') loop
   v:=upper(btrim(coalesce(x->>'trigger','')));
   if v !~ '^-?P(\d+W)?(\d+D)?(T(\d+H)?(\d+M)?(\d+S)?)?$' or v in ('P','PT','-P','-PT') then
    begin perform v::timestamptz; v:=to_char((x->>'trigger')::timestamptz at time zone 'UTC','YYYYMMDD"T"HH24MISS"Z"');
    exception when others then raise exception 'An alarm''s trigger is how long before the start, such as -PT15M, or a time' using errcode='22023'; end;
   end if;
   if upper(coalesce(x->>'action','DISPLAY')) not in ('DISPLAY','EMAIL','AUDIO') then raise exception 'An alarm''s action is DISPLAY, EMAIL or AUDIO' using errcode='22023'; end if;
   n.alarms:=n.alarms||jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('action',upper(coalesce(x->>'action','DISPLAY')),'trigger',v,
    'description',left(nullif(btrim(coalesce(x->>'description','')),''),1000))));
  end loop;
 end if;
 if p_import then
  if p ? 'sequence' then n.sequence:=greatest(0,coalesce((p->>'sequence')::integer,0)); end if;
  if p ? 'created' and nullif(p->>'created','') is not null then n.created:=(p->>'created')::timestamptz; end if;
  n.last_modified:=coalesce(nullif(p->>'last_modified','')::timestamptz,n.last_modified,clock_timestamp());
  if p ? 'imported_from' then n.imported_from:=left(nullif(btrim(coalesce(p->>'imported_from','')),''),500); end if;
 else
  n.last_modified:=clock_timestamp();
 end if;
 return n;
exception when invalid_text_representation or datetime_field_overflow or invalid_datetime_format or numeric_value_out_of_range then
 raise exception 'An event''s value isn''t of its kind: %',sqlerrm using errcode='22023';
end $$;

create or replace function fabrik_private.week_of(p_rule text, p date) returns date
language sql immutable set search_path=pg_catalog as $$
 select p-mod(extract(isodow from p)::integer-coalesce(array_position(array['MO','TU','WE','TH','FR','SA','SU'],substring(p_rule from '(?:^|;)WKST=([A-Z]{2})')),1)+7,7)
$$;

create or replace function fabrik_private.rule_dates(e fabrik.calendar_event, p date) returns date[]
language plpgsql stable set search_path=pg_catalog as $$
declare f text:=substring(e.rrule from '(?:^|;)FREQ=([A-Z]+)'); by_day text:=substring(e.rrule from '(?:^|;)BYDAY=([^;]+)'); by_date text:=substring(e.rrule from '(?:^|;)BYMONTHDAY=([^;]+)');
 by_month text:=substring(e.rrule from '(?:^|;)BYMONTH=([^;]+)'); by_pos text:=substring(e.rrule from '(?:^|;)BYSETPOS=([^;]+)');
 names text[]:=array['MO','TU','WE','TH','FR','SA','SU']; s date:=e.dtstart at time zone e.tzid; a date; last integer; months integer[]; numbers integer[]; got date[];
begin
 if f='WEEKLY' then
  a:=fabrik_private.week_of(e.rrule,p);
  return array(select a+i from generate_series(0,6) i where case when by_day is null then extract(isodow from a+i)=extract(isodow from s)
   else strpos(by_day,names[extract(isodow from a+i)::integer])>0 end order by 1);
 end if;
 if f is null or f not in ('MONTHLY','YEARLY') then return '{}'; end if;
 months:=case when by_month is not null then array(select m[1]::integer from regexp_matches(by_month,'(\d{1,2})','g') m) when f='YEARLY' then array[extract(month from s)::integer] end;
 if months is not null and not extract(month from p)::integer=any(months) then return '{}'; end if;
 a:=date_trunc('month',p::timestamp)::date; last:=extract(day from a+interval '1 month'-interval '1 day')::integer;
 if by_day is null and by_date is null then got:=array[a+least(extract(day from s)::integer,last)-1];
 else
  numbers:=array(select m[1]::integer from regexp_matches(coalesce(by_date,''),'([+-]?\d{1,2})','g') m);
  got:=array(select a+i-1 from generate_series(1,last) i where (by_date is null or i=any(numbers) or i-last-1=any(numbers))
   and (by_day is null or exists(select 1 from regexp_matches(by_day,'([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)','g') m where m[2]=names[extract(isodow from a+i-1)::integer]
    and (m[1] is null or m[1]::integer in ((i-1)/7+1,-((last-i)/7+1))))) order by 1);
 end if;
 return fabrik_private.rule_picks(got,by_pos);
end $$;

create or replace function fabrik_private.rule_picks(p_dates date[], p_pos text) returns date[]
language sql immutable set search_path=pg_catalog as $$
 select case when p_pos is null then p_dates else array(select distinct p_dates[x.k] from (select case when m[1]::integer>0 then m[1]::integer else cardinality(p_dates)+m[1]::integer+1 end as k
  from regexp_matches(p_pos,'([+-]?\d{1,3})','g') m) x where x.k between 1 and cardinality(p_dates) order by 1) end
$$;

create or replace function fabrik_private.moved_day(p date, was fabrik.calendar_event, now fabrik.calendar_event) returns date
language plpgsql stable set search_path=pg_catalog as $$
declare a date:=was.dtstart at time zone was.tzid; b date:=now.dtstart at time zone now.tzid; d integer; f text; every integer; same boolean;
 apart integer; whole integer; shift integer; step integer; reached date; o date[]; n date[]; k integer;
begin
 d:=b-a; f:=substring(now.rrule from '(?:^|;)FREQ=([A-Z]+)');
 if d=0 then return p; end if;
 if was.dtstart=now.dtstart and coalesce(f,'') not in ('MONTHLY','YEARLY') then return p+d; end if;
 if f is null then return case when p=a then b else p end; end if;
 every:=greatest(1,coalesce(substring(now.rrule from '(?:^|;)INTERVAL=([0-9]{1,4})')::integer,1));
 same:=fabrik_private.rule_dates(was,b)=fabrik_private.rule_dates(now,b);
 if f='WEEKLY' then
  apart:=(fabrik_private.week_of(now.rrule,b)-fabrik_private.week_of(now.rrule,a))/7;
  shift:=case when same then mod(apart,every) else apart-every*(d/(7*every)) end;
  o:=fabrik_private.rule_dates(was,p); n:=fabrik_private.rule_dates(now,p+7*shift); k:=array_position(o,p);
  if k is not null and cardinality(o)=cardinality(n) then return n[k]; end if;
  return p+case when same then 7*shift else mod(d,7*every) end;
 elsif f in ('MONTHLY','YEARLY') then
  step:=every*case f when 'YEARLY' then 12 else 1 end;
  apart:=((extract(year from b)-extract(year from a))*12+extract(month from b)-extract(month from a))::integer;
  reached:=(a+make_interval(months=>apart))::date;
  whole:=apart-case when apart>0 and reached>b then 1 when apart<0 and reached<b then -1 else 0 end;
  shift:=case when same then mod(apart,step) else apart-step*(whole/step) end;
  o:=fabrik_private.rule_dates(was,p); n:=fabrik_private.rule_dates(now,(date_trunc('month',p::timestamp)+make_interval(months=>shift))::date); k:=array_position(o,p);
  if k is not null and cardinality(o)=cardinality(n) then return n[k]; end if;
  return (p+make_interval(months=>shift))::date+case when same then 0 else b-reached end;
 end if;
 return p+mod(d,every);
end $$;

create or replace function fabrik_private.moved_start(p timestamptz, was fabrik.calendar_event, now fabrik.calendar_event) returns timestamptz
language sql stable set search_path=pg_catalog as $$
 select (case when (now).all_day then date_trunc('day',c.v) else c.v end) at time zone (now).tzid
 from (select l.at+make_interval(days=>fabrik_private.moved_day(l.at::date,was,now)-l.at::date)
  +(((now).dtstart at time zone (now).tzid)::time-g.own) as v
  from (select p at time zone (was).tzid as at, ((was).dtstart at time zone (was).tzid)::time as own) g,
   lateral (select case when (g.at::date+g.own) at time zone (was).tzid=p then g.at::date+g.own else g.at end as at) l) c
$$;

create or replace function fabrik_private.moved_until(p_rule text, was fabrik.calendar_event, now fabrik.calendar_event) returns text
language plpgsql stable set search_path=pg_catalog as $$
declare u text:=substring(p_rule from '(?:^|;)UNTIL=([^;]+)'); f text:=substring(was.rrule from '(?:^|;)FREQ=([A-Z]+)'); l timestamp; d date; n text;
 a date:=was.dtstart at time zone was.tzid; at date; last date; every integer; apart integer;
begin
 if u is null or u !~ '^[0-9]{8}(T[0-9]{6}Z?)?$' then return p_rule; end if;
 if u ~ 'T' then
  l:=to_date(left(u,8),'YYYYMMDD')+to_timestamp(substring(u from 'T([0-9]{6})'),'HH24MISS')::time;
  if u ~ 'Z$' then l:=(l at time zone 'UTC') at time zone was.tzid; end if;
  d:=l::date-case when l::time<(was.dtstart at time zone was.tzid)::time then 1 else 0 end;
 else d:=to_date(u,'YYYYMMDD'); end if;
 if f in ('WEEKLY','MONTHLY','YEARLY') then
  at:=d; every:=greatest(1,coalesce(substring(was.rrule from '(?:^|;)INTERVAL=([0-9]{1,4})')::integer,1))*case f when 'YEARLY' then 12 else 1 end;
  for i in 1..1200 loop
   exit when at<a;
   apart:=case f when 'WEEKLY' then (fabrik_private.week_of(was.rrule,at)-fabrik_private.week_of(was.rrule,a))/7
    else (extract(year from at)-extract(year from a))*12+extract(month from at)-extract(month from a) end;
   if mod(apart,every)=0 then
    select max(x) into last from unnest(fabrik_private.rule_dates(was,at)) x where x<=d;
    exit when last is not null;
   end if;
   at:=case f when 'WEEKLY' then fabrik_private.week_of(was.rrule,at) else date_trunc('month',at::timestamp)::date end-1;
  end loop;
 end if;
 d:=fabrik_private.moved_day(coalesce(last,d),was,now);
 n:=case when now.all_day then to_char(d,'YYYYMMDD')
  else to_char(((d+(now.dtstart at time zone now.tzid)::time) at time zone now.tzid) at time zone 'UTC','YYYYMMDD"T"HH24MISS"Z"') end;
 return regexp_replace(p_rule,'(^|;)UNTIL=[^;]+','\1UNTIL='||n);
end $$;

create or replace function fabrik_private.ends_after(p_start timestamptz, p_tzid text, p_like fabrik.calendar_event) returns timestamptz
language sql stable set search_path=pg_catalog as $$
 select case when (p_like).dtend is null then null
  when (p_like).all_day then ((p_start at time zone p_tzid)::date
   +(((p_like).dtend at time zone (p_like).tzid)::date-((p_like).dtstart at time zone (p_like).tzid)::date))::timestamp at time zone p_tzid
  else p_start+((p_like).dtend-(p_like).dtstart) end
$$;

create or replace function fabrik_private.moved_occurrence(was fabrik.calendar_event, series fabrik.calendar_event, n fabrik.calendar_event)
returns fabrik.calendar_event language plpgsql volatile set search_path=pg_catalog as $$
declare o fabrik.calendar_event:=was;
begin
 o.recurrence_id:=fabrik_private.moved_start(was.recurrence_id,series,n);
 o.tzid:=n.tzid; o.all_day:=n.all_day;
 if was.dtstart=was.recurrence_id then o.dtstart:=o.recurrence_id;
 elsif n.all_day then o.dtstart:=(was.dtstart at time zone was.tzid)::date::timestamp at time zone n.tzid;
 elsif was.all_day then o.dtstart:=((was.dtstart at time zone was.tzid)::date+(n.dtstart at time zone n.tzid)::time) at time zone n.tzid;
 end if;
 if was.all_day<>n.all_day then o.dtend:=fabrik_private.ends_after(o.dtstart,n.tzid,n); o.duration:=n.duration;
 else o.dtend:=fabrik_private.ends_after(o.dtstart,n.tzid,was); end if;
 o.sequence:=was.sequence+1; o.last_modified:=clock_timestamp();
 return o;
end $$;

create or replace function fabrik_private.person_changed(p_event uuid) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select coalesce((select v.actor_id is not null from fabrik_private.calendar_event_version v
  where v.event_id=p_event and v.change<>'replied' and (v.actor_id is not null or v.change<>'changed') order by v.version_id desc limit 1),false)
$$;

create or replace function fabrik_private.rule_gives(e fabrik.calendar_event, p date) returns boolean
language plpgsql stable set search_path=pg_catalog as $$
declare f text:=substring(e.rrule from '(?:^|;)FREQ=([A-Z]+)'); s date:=e.dtstart at time zone e.tzid; by_day text:=substring(e.rrule from '(?:^|;)BYDAY=([^;]+)');
 by_date text:=substring(e.rrule from '(?:^|;)BYMONTHDAY=([^;]+)'); by_month text:=substring(e.rrule from '(?:^|;)BYMONTH=([^;]+)'); by_pos text:=substring(e.rrule from '(?:^|;)BYSETPOS=([^;]+)');
 every integer:=greatest(1,coalesce(substring(e.rrule from '(?:^|;)INTERVAL=([0-9]{1,4})')::integer,1)); months integer[]; got date[]; plain fabrik.calendar_event:=e;
 dom integer:=extract(day from p)::integer; last integer:=extract(day from date_trunc('month',p::timestamp)+interval '1 month'-interval '1 day')::integer;
begin
 if e.rrule is null or p<s then return false; end if;
 if f is null or f not in ('DAILY','WEEKLY','MONTHLY','YEARLY') or e.rrule ~ '(^|;)BY(HOUR|MINUTE|SECOND|YEARDAY|WEEKNO)=' then return null; end if;
 months:=case when by_month is not null then array(select distinct m[1]::integer from regexp_matches(by_month,'(\d{1,2})','g') m) end;
 if f='DAILY' then
  return mod(p-s,every)=0 and (months is null or extract(month from p)::integer=any(months))
   and (by_day is null or strpos(by_day,(array['MO','TU','WE','TH','FR','SA','SU'])[extract(isodow from p)::integer])>0)
   and (by_date is null or exists(select 1 from regexp_matches(by_date,'([+-]?\d{1,2})','g') m where m[1]::integer in (dom,dom-last-1)))
   and (by_pos is null or exists(select 1 from regexp_matches(by_pos,'([+-]?\d{1,3})','g') m where m[1]::integer in (1,-1)));
 end if;
 if f='WEEKLY' then
  if mod((fabrik_private.week_of(e.rrule,p)-fabrik_private.week_of(e.rrule,s))/7,every)<>0 then return false; end if;
  got:=array(select x from unnest(fabrik_private.rule_dates(e,p)) x where months is null or extract(month from x)::integer=any(months) order by 1);
  return p=any(fabrik_private.rule_picks(got,by_pos));
 end if;
 if f='MONTHLY' then
  return mod(((extract(year from p)-extract(year from s))*12+extract(month from p)-extract(month from s))::integer,every)=0 and p=any(fabrik_private.rule_dates(e,p));
 end if;
 if mod((extract(year from p)-extract(year from s))::integer,every)<>0 then return false; end if;
 if by_pos is null then return p=any(fabrik_private.rule_dates(e,p)); end if;
 plain.rrule:=regexp_replace(e.rrule,'(^|;)BYSETPOS=[^;]*','');
 got:=array(select distinct x from unnest(coalesce(months,array[extract(month from s)::integer])) m
  cross join lateral unnest(fabrik_private.rule_dates(plain,make_date(extract(year from p)::integer,m,1))) x order by 1);
 return p=any(fabrik_private.rule_picks(got,by_pos));
end $$;

create or replace function fabrik_private.rule_ends(e fabrik.calendar_event) returns timestamptz
language plpgsql stable set search_path=pg_catalog as $$
declare u text:=substring(e.rrule from '(?:^|;)UNTIL=([^;]+)'); left_over integer:=substring(e.rrule from '(?:^|;)COUNT=([0-9]{1,9})(?:;|$)')::integer;
 d date:=e.dtstart at time zone e.tzid; given boolean;
begin
 if u ~ '^[0-9]{8}(T[0-9]{6}Z?)?$' then
  return (to_date(left(u,8),'YYYYMMDD')+coalesce(to_timestamp(substring(u from 'T([0-9]{6})'),'HH24MISS')::time,case when e.all_day then time '00:00' else time '23:59:59' end))
   at time zone case when u ~ 'Z$' then 'UTC' else e.tzid end;
 end if;
 if left_over is null or left_over<1 then return null; end if;
 for i in 1..4000 loop
  given:=fabrik_private.rule_gives(e,d);
  if given is null then return null; end if;
  if given then
   left_over:=left_over-1;
   if left_over=0 then return ((d+1)::timestamp at time zone e.tzid)-interval '1 microsecond'; end if;
  end if;
  d:=d+1;
 end loop;
 return null;
exception when data_exception then return null;
end $$;

create or replace function fabrik_private.move_occurrences(series fabrik.calendar_event, n fabrik.calendar_event, p_actor uuid, p_by text, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare r record; was fabrik.calendar_event; o fabrik.calendar_event; live boolean; off boolean; moved integer:=0; dropped integer:=0;
 ends timestamptz; asked boolean:=false; gone fabrik.calendar_event;
begin
 for r in select x.event_id from (select q.event_id,q.recurrence_id as old_id,fabrik_private.moved_start(q.recurrence_id,series,n) as new_id from fabrik.calendar_event q
   where q.calendar_id=series.calendar_id and q.uid=series.uid and q.recurrence_id is not null and (p_by is null or fabrik_private.person_changed(q.event_id))) x
  order by x.new_id>x.old_id desc,extract(epoch from x.old_id)*case when x.new_id>x.old_id then -1 else 1 end loop
  if not asked then ends:=fabrik_private.rule_ends(n); asked:=true; end if;
  select * into was from fabrik.calendar_event q where q.event_id=r.event_id;
  o:=fabrik_private.moved_occurrence(was,series,n);
  live:=was.deleted_at is null;
  off:=not o.recurrence_id=n.dtstart and not o.recurrence_id=any(n.rdate) and (o.recurrence_id<n.dtstart
   or coalesce(o.recurrence_id>ends,false) or not coalesce(fabrik_private.rule_gives(n,(o.recurrence_id at time zone n.tzid)::date),true));
  if live and off then o.deleted_at:=clock_timestamp(); end if;
  begin
   perform fabrik_private.store_event(o,case when live and off then 'cancelled' else 'changed' end,was,p_actor,p_by,p_reason);
  exception when unique_violation then
   if p_by is not null or not live then continue; end if;
   select * into gone from fabrik.calendar_event q where q.calendar_id=o.calendar_id and q.uid=o.uid and q.recurrence_id=o.recurrence_id and q.deleted_at is not null;
   if gone.event_id is not null and not off then
    update fabrik.calendar_event q set recurrence_id='-infinity' where q.event_id=gone.event_id;
    perform fabrik_private.store_event(o,'changed',was,p_actor,p_by,p_reason);
    o:=gone; o.recurrence_id:=was.recurrence_id;
    perform fabrik_private.store_event(o,'changed',gone,p_actor,p_by,p_reason);
   else
    off:=true; o:=was; o.deleted_at:=clock_timestamp(); o.sequence:=was.sequence+1; o.last_modified:=clock_timestamp();
    perform fabrik_private.store_event(o,'cancelled',was,p_actor,p_by,p_reason);
   end if;
  end;
  if live and not off then moved:=moved+1; elsif live and was.status<>'cancelled' then dropped:=dropped+1; end if;
 end loop;
 return jsonb_build_object('moved',moved,'dropped',dropped);
end $$;

create or replace function fabrik_private.import_events(cal fabrik.calendar, p_events jsonb, p_preview boolean, p_actor uuid, p_by text)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare x jsonb; o fabrik.calendar_event; n fabrik.calendar_event; rid timestamptz; tz text; day boolean;
 added integer:=0; replaced integer:=0; kept integer:=0; refused jsonb:='[]'; zones text[]:='{}'; held uuid[]:='{}';
 given jsonb:='{}'; theirs fabrik.calendar_event; mine fabrik.calendar_event; shifts boolean; whole text[]:='{}';
begin
 if p_events is null or jsonb_typeof(p_events)<>'array' then raise exception 'Give the events as a list' using errcode='22023'; end if;
 if jsonb_array_length(p_events)>2000 then raise exception 'Import up to 2000 events at a time' using errcode='22023'; end if;
 for x in select t.value from jsonb_array_elements(p_events) with ordinality t(value,place) order by nullif(t.value->>'recurrence_id','') is not null,t.place loop
  begin
   if jsonb_typeof(x)<>'object' or nullif(btrim(coalesce(x->>'uid','')),'') is null then raise exception 'An event needs its uid' using errcode='22023'; end if;
   tz:=coalesce(nullif(btrim(coalesce(x->>'tzid','')),''),cal.tzid);
   if not tz=any(zones) then
    if not fabrik_private.known_zone(tz) then raise exception 'its zone % isn''t one fabrik knows',tz using errcode='22023'; end if;
    zones:=zones||tz;
   end if;
   day:=coalesce((x->>'all_day')::boolean,false);
   rid:=fabrik_private.event_instant(x->>'recurrence_id',tz,day,'recurrence_id'); shifts:=rid is not null and given ? btrim(x->>'uid');
   if shifts then
    select * into mine from fabrik.calendar_event e where e.calendar_id=cal.calendar_id and e.uid=btrim(x->>'uid') and e.recurrence_id is null;
    theirs:=fabrik_private.event_from(given->btrim(x->>'uid'),cal,null,true);
    rid:=fabrik_private.moved_start(rid,theirs,mine);
   end if;
   select * into o from fabrik.calendar_event e where e.calendar_id=cal.calendar_id and e.uid=btrim(x->>'uid') and e.recurrence_id is not distinct from rid;
   if o.event_id is not null and o.deleted_at is null and not (coalesce((x->>'sequence')::integer,0)>o.sequence
     or (coalesce((x->>'sequence')::integer,0)=o.sequence and nullif(x->>'last_modified','')::timestamptz>o.last_modified)) then
    kept:=kept+1; held:=held||o.event_id;
    if p_by is not null and rid is null and o.rrule is not null and nullif(x->>'rrule','') is not null and fabrik_private.person_changed(o.event_id) then
     theirs:=fabrik_private.event_from((x-'event_id'-'calendar_id')||jsonb_build_object('tzid',tz),cal,null,true);
     if (theirs.dtstart,theirs.tzid,theirs.all_day) is distinct from (o.dtstart,o.tzid,o.all_day) then
      given:=given||jsonb_build_object(btrim(x->>'uid'),(x-'event_id'-'calendar_id')||jsonb_build_object('tzid',tz));
     end if;
    end if;
   else
    n:=fabrik_private.event_from((x-'event_id'-'calendar_id')||jsonb_build_object('tzid',tz),cal,case when o.event_id is not null then o end,true);
    n.uid:=btrim(x->>'uid'); n.recurrence_id:=rid; n.deleted_at:=null; held:=held||n.event_id;
    if shifts then
     n.recurrence_id:=fabrik_private.event_instant(x->>'recurrence_id',tz,day,'recurrence_id');
     n:=fabrik_private.moved_occurrence(n,theirs,mine); n.sequence:=greatest(0,coalesce((x->>'sequence')::integer,0));
     n.last_modified:=coalesce(nullif(x->>'last_modified','')::timestamptz,n.last_modified);
    end if;
    if rid is not null then n.rrule:=null; n.rdate:='{}'; end if;
    if o.event_id is null then added:=added+1; else replaced:=replaced+1; end if;
    if not p_preview then
     perform fabrik_private.store_event(n,'imported',o,p_actor,p_by,null);
     if p_by is not null and rid is null and o.deleted_at is null and o.rrule is not null and n.rrule is not null
       and (n.dtstart,n.tzid,n.all_day) is distinct from (o.dtstart,o.tzid,o.all_day) then
      perform fabrik_private.move_occurrences(o,n,null,p_by,null);
     end if;
    end if;
   end if;
  exception when data_exception or integrity_constraint_violation then
   if o.event_id is not null then held:=held||o.event_id; end if;
   if jsonb_typeof(x)='object' and nullif(btrim(coalesce(x->>'recurrence_id','')),'') is not null and not btrim(x->>'uid')=any(whole) then
    whole:=whole||btrim(x->>'uid');
    held:=held||array(select e.event_id from fabrik.calendar_event e where e.calendar_id=cal.calendar_id and e.uid=btrim(x->>'uid') and e.recurrence_id is not null);
   end if;
   refused:=refused||jsonb_build_array(jsonb_build_object('uid',left(x->>'uid',500),'summary',left(x->>'summary',200),'problem',sqlerrm));
  end;
  o:=null;
 end loop;
 return jsonb_build_object('calendar_id',cal.calendar_id,'calendar',cal.name,'added',added,'replaced',replaced,'kept',kept,
  'refused',refused,'preview',p_preview)||case when p_by is not null then jsonb_build_object('held',to_jsonb(held)) else '{}'::jsonb end;
end $$;
reset role;
revoke all on function fabrik_private.week_of(text,date), fabrik_private.rule_dates(fabrik.calendar_event,date), fabrik_private.rule_picks(date[],text), fabrik_private.rule_gives(fabrik.calendar_event,date), fabrik_private.rule_ends(fabrik.calendar_event), fabrik_private.moved_day(date,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.moved_start(timestamptz,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.moved_until(text,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.ends_after(timestamptz,text,fabrik.calendar_event),
 fabrik_private.moved_occurrence(fabrik.calendar_event,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.move_occurrences(fabrik.calendar_event,fabrik.calendar_event,uuid,text,text),
 fabrik_private.person_changed(uuid) from public, anon, authenticated;
grant execute on function fabrik_private.week_of(text,date), fabrik_private.rule_dates(fabrik.calendar_event,date), fabrik_private.rule_picks(date[],text), fabrik_private.rule_gives(fabrik.calendar_event,date), fabrik_private.rule_ends(fabrik.calendar_event), fabrik_private.moved_day(date,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.moved_start(timestamptz,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.moved_until(text,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.ends_after(timestamptz,text,fabrik.calendar_event),
 fabrik_private.moved_occurrence(fabrik.calendar_event,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.move_occurrences(fabrik.calendar_event,fabrik.calendar_event,uuid,text,text) to fabrik_writer;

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

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_event_save(p_event jsonb, p_preview boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; series fabrik.calendar_event; old fabrik.calendar_event; base fabrik.calendar_event;
 n fabrik.calendar_event; rid timestamptz; m text; c text; fields jsonb; moving boolean:=false; counts jsonb:='{"moved":0,"dropped":0}';
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if p_event is null or jsonb_typeof(p_event)<>'object' then raise exception 'Give the event as an object' using errcode='22023'; end if;
 fields:=p_event-'calendar'-'uid'-'recurrence_id'-'reason'-'event_id'-'calendar_id'-'sequence'-'created'-'last_modified'-'imported_from';
 if nullif(btrim(coalesce(p_event->>'uid','')),'') is null then
  if p_event ? 'recurrence_id' then raise exception 'A new event has no recurrence_id: give the uid of the event whose occurrence it changes' using errcode='22023'; end if;
  cal:=fabrik_private.calendar_named(p_event->>'calendar',true);
  n:=fabrik_private.event_from(fields,cal,null,false);
  n.uid:=gen_random_uuid()::text||'@fabrik';
 else
  series:=fabrik_private.event_named(p_event->>'uid',p_event->>'calendar',true);
  select * into cal from fabrik.calendar where calendar_id=series.calendar_id;
  if nullif(btrim(coalesce(p_event->>'recurrence_id','')),'') is not null then
   if series.rrule is null and cardinality(series.rdate)=0 then raise exception 'That event doesn''t repeat, so it has no occurrences to change one of' using errcode='22023'; end if;
   rid:=fabrik_private.event_instant(p_event->>'recurrence_id',series.tzid,series.all_day,'recurrence_id');
   if rid<series.dtstart then raise exception 'recurrence_id is the start of one of the event''s occurrences' using errcode='22023'; end if;
   select * into old from fabrik.calendar_event x where x.calendar_id=cal.calendar_id and x.uid=series.uid and x.recurrence_id=rid;
   if old.event_id is not null and old.deleted_at is null then base:=old; else
    base:=series; base.event_id:=coalesce(old.event_id,gen_random_uuid()); base.recurrence_id:=rid; base.rrule:=null; base.rdate:='{}'; base.exdate:='{}';
    base.dtstart:=rid; base.dtend:=fabrik_private.ends_after(rid,series.tzid,series);
    base.created:=clock_timestamp(); base.sequence:=greatest(series.sequence,old.sequence+1); old:=null;
   end if;
  else
   old:=series; base:=series;
  end if;
  n:=fabrik_private.event_from(fields,cal,base,false);
  n.sequence:=base.sequence+case when old.event_id is not null then 1 else 0 end;
  if rid is null and (series.rrule is not null or cardinality(series.rdate)>0) and (n.rrule is not null or cardinality(n.rdate)>0)
    and (n.dtstart,n.tzid,n.all_day) is distinct from (series.dtstart,series.tzid,series.all_day) then
   if not fields ? 'exdate' then n.exdate:=array(select fabrik_private.moved_start(d,series,n) from unnest(series.exdate) d order by 1); end if;
   if not fields ? 'rdate' then n.rdate:=array(select fabrik_private.moved_start(d,series,n) from unnest(series.rdate) d order by 1); end if;
   if not fields ? 'rrule' then n.rrule:=fabrik_private.moved_until(n.rrule,series,n); end if;
   moving:=true;
  end if;
 end if;
 if p_preview then
  if moving then
   begin
    perform fabrik_private.store_event(n,'changed',old,a.actor_id,null,p_event->>'reason');
    counts:=fabrik_private.move_occurrences(series,n,a.actor_id,null,p_event->>'reason');
    raise exception using errcode='FB087', message=counts::text;
   exception when sqlstate 'FB087' then counts:=sqlerrm::jsonb;
   end;
  end if;
  return jsonb_build_object('preview',true,'calendar',fabrik_private.calendar_json(cal,true),
   'before',case when old.event_id is not null then fabrik_private.event_json(old) end,'after',fabrik_private.event_json(n),
   'changed_occurrences_moved',counts->'moved','changed_occurrences_dropped',counts->'dropped');
 end if;
 perform fabrik_private.store_event(n,case when old.event_id is null then 'created' else 'changed' end,old,a.actor_id,null,p_event->>'reason');
 if moving then counts:=fabrik_private.move_occurrences(series,n,a.actor_id,null,p_event->>'reason'); end if;
 return jsonb_build_object('saved',true,'calendar',fabrik_private.calendar_json(cal,true),'event',fabrik_private.event_json(n),
  'changed_occurrences_moved',counts->'moved','changed_occurrences_dropped',counts->'dropped');
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_event_save',m,null,null,null);
end $$;

create or replace function fabrik.fabrik_event_cancel(p_uid text, p_recurrence_id text default null, p_preview boolean default false,
 p_calendar text default null, p_reason text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; series fabrik.calendar_event; old fabrik.calendar_event; n fabrik.calendar_event;
 rid timestamptz; m text; c text; others integer:=0;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 series:=fabrik_private.event_named(p_uid,p_calendar,true);
 select * into cal from fabrik.calendar where calendar_id=series.calendar_id;
 if nullif(btrim(coalesce(p_recurrence_id,'')),'') is not null then
  if series.rrule is null and cardinality(series.rdate)=0 then raise exception 'That event doesn''t repeat: cancel it without recurrence_id' using errcode='22023'; end if;
  rid:=fabrik_private.event_instant(p_recurrence_id,series.tzid,series.all_day,'recurrence_id');
  select * into old from fabrik.calendar_event x where x.calendar_id=cal.calendar_id and x.uid=series.uid and x.recurrence_id=rid;
  if old.event_id is not null and old.deleted_at is null then n:=old; n.sequence:=old.sequence+1; else
   n:=series; n.event_id:=coalesce(old.event_id,gen_random_uuid()); n.recurrence_id:=rid; n.rrule:=null; n.rdate:='{}'; n.exdate:='{}';
   n.dtstart:=rid; n.dtend:=fabrik_private.ends_after(rid,series.tzid,series); n.created:=clock_timestamp();
   n.sequence:=greatest(series.sequence,old.sequence+1); old:=null;
  end if;
 else
  old:=series; n:=series; n.sequence:=series.sequence+1;
  select count(*) into others from fabrik.calendar_event x where x.calendar_id=cal.calendar_id and x.uid=series.uid
   and x.recurrence_id is not null and x.deleted_at is null and x.status<>'cancelled';
 end if;
 if old.status='cancelled' then raise exception 'That event is cancelled already' using errcode='22023'; end if;
 n.status:='cancelled'; n.last_modified:=clock_timestamp();
 if p_preview then
  return jsonb_build_object('preview',true,'calendar',fabrik_private.calendar_json(cal,true),
   'before',case when old.event_id is not null then fabrik_private.event_json(old) else fabrik_private.event_json(series) end,
   'after',fabrik_private.event_json(n),'changed_occurrences_cancelled',others);
 end if;
 perform fabrik_private.store_event(n,'cancelled',old,a.actor_id,null,p_reason);
 if rid is null then
  for old in select * from fabrik.calendar_event x where x.calendar_id=cal.calendar_id and x.uid=series.uid
   and x.recurrence_id is not null and x.deleted_at is null and x.status<>'cancelled' loop
   n:=old; n.status:='cancelled'; n.sequence:=old.sequence+1; n.last_modified:=clock_timestamp();
   perform fabrik_private.store_event(n,'cancelled',old,a.actor_id,null,p_reason);
  end loop;
 end if;
 return jsonb_build_object('cancelled',true,'calendar',fabrik_private.calendar_json(cal,true),'event',fabrik_private.event_json(n),
  'changed_occurrences_cancelled',others);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_event_cancel',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;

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

create or replace function fabrik_private.calendar_feed_import(p_source text, p_scope text, p_name text, p_events jsonb, p_keep text[] default null)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare cal fabrik.calendar; sc fabrik.scope; got jsonb; gone integer; n integer;
begin
 if p_source !~ '^calendar_[a-z][a-z0-9_]{0,39}$' then raise exception 'A feed''s source is calendar_<label>' using errcode='22023'; end if;
 select * into sc from fabrik.scope where code=p_scope and enabled;
 if not found then raise exception 'The feed''s scope % is gone or turned off',p_scope using errcode='22023'; end if;
 select * into cal from fabrik.calendar where imported_from=p_source;
 if not found then
  insert into fabrik.calendar(scope_id,name,imported_from) values(sc.scope_id,left(coalesce(nullif(btrim(p_name),''),p_source),200),p_source)
  returning * into cal;
 end if;
 got:=fabrik_private.import_events(cal,p_events,false,null,p_source);
 with removed as (
  update fabrik.calendar_event e set deleted_at=clock_timestamp() where e.calendar_id=cal.calendar_id and e.deleted_at is null and e.recurrence_id is not null
   and e.uid=any(array(select btrim(x->>'uid') from jsonb_array_elements(p_events) x))
   and not e.event_id=any(array(select h::uuid from jsonb_array_elements_text(got->'held') h)) and not fabrik_private.person_changed(e.event_id) returning e.*)
 insert into fabrik_private.calendar_event_version(event_id,calendar_id,uid,summary,change,earlier,by_whom)
 select r.event_id,r.calendar_id,r.uid,r.summary,'cancelled',to_jsonb(r)-'deleted_at',p_source from removed r;
 get diagnostics gone=row_count;
 if p_keep is not null then
  with removed as (
   update fabrik.calendar_event e set deleted_at=clock_timestamp() where e.calendar_id=cal.calendar_id and e.deleted_at is null
    and not e.uid=any(p_keep) returning e.*)
  insert into fabrik_private.calendar_event_version(event_id,calendar_id,uid,summary,change,earlier,by_whom)
  select r.event_id,r.calendar_id,r.uid,r.summary,'cancelled',to_jsonb(r)-'deleted_at',p_source from removed r;
  get diagnostics n=row_count;
  gone:=gone+n;
 end if;
 return (got-'held')||jsonb_build_object('removed',gone);
end $$;

insert into fabrik_private.schema_upgrade(id) values ('0087-calendar-fixes') on conflict (id) do nothing;
