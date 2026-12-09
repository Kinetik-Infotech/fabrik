-- 0057-calendar
-- base: fbe022b
-- redeploy: fabrik-apps, slack-events, source-watch, calendar-feed
-- fabrik keeps a calendar of its own. fabrik.calendar holds each calendar: a person's own, which only they read and
-- change, made for each person, and a shared one, which belongs to a scope whose grants decide who reads and changes
-- it. fabrik.calendar_event holds each event with RFC 5545's fields, a repeating event as its rule, and a change to one
-- occurrence as a row of its own, with the series' uid and the occurrence's recurrence_id. Every change keeps the
-- event's earlier version in fabrik_private.calendar_event_version, which the audit log reads. A calendar can publish
-- one private feed address, kept as its SHA-256. The same text is in setup.sql. Safe to run twice. Run as the postgres
-- login.

-- ---- The tables ----
set role fabrik_owner;
-- Each calendar. One with no scope is its owner's own: only they read and change it. One in a scope is read by whoever
-- reads the scope as a whole, and changed by whoever holds create or edit on the whole scope, or administers it.
-- imported_from names the source a feed's calendar copies, and copies_imported_at when its owner's calendar copies were
-- first imported into it. feed_token_hash is the SHA-256 of its feed's address, or null while the feed is off, and
-- feed_by who turned it on: the address works only while they may still change the calendar.
create table if not exists fabrik.calendar (
 calendar_id uuid primary key default gen_random_uuid(),
 scope_id uuid references fabrik.scope(scope_id),
 owner_actor_id uuid references fabrik.actor(actor_id),
 name text not null check (length(btrim(name)) between 1 and 200),
 colour text check (colour ~ '^#[0-9a-f]{6}$'),
 tzid text not null default 'UTC' check (length(tzid) between 1 and 64),
 feed_token_hash text unique check (feed_token_hash ~ '^[0-9a-f]{64}$'),
 feed_by uuid references fabrik.actor(actor_id),
 imported_from text check (length(imported_from) between 1 and 200),
 copies_imported_at timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 created_by uuid references fabrik.actor(actor_id),
 check (scope_id is not null or owner_actor_id is not null)
);
create unique index if not exists calendar_own_idx on fabrik.calendar(owner_actor_id) where scope_id is null;
create unique index if not exists calendar_source_idx on fabrik.calendar(imported_from) where imported_from is not null;
create index if not exists calendar_scope_idx on fabrik.calendar(scope_id);
create index if not exists calendar_creator_idx on fabrik.calendar(created_by);
create index if not exists calendar_feed_by_idx on fabrik.calendar(feed_by);

-- Each event, as RFC 5545's VEVENT holds it. A repeating event is its rule, rrule, with rdate's extra occurrences and
-- exdate's removed ones, each the occurrence's start. A change to one occurrence is a row with the series' uid and that
-- occurrence's start as recurrence_id. Times are instants; tzid is the zone the event's wall clock is in, and an all-day
-- event's start and end are midnight there, its end the day after its last.
create table if not exists fabrik.calendar_event (
 event_id uuid primary key default gen_random_uuid(),
 calendar_id uuid not null references fabrik.calendar(calendar_id),
 uid text not null check (length(uid) between 1 and 500),
 recurrence_id timestamptz,
 sequence integer not null default 0 check (sequence>=0),
 summary text not null default '' check (length(summary)<=1000),
 description text check (length(description)<=65536),
 location text check (length(location)<=1000),
 url text check (url ~ '^https?://[^[:space:]]+$' and length(url)<=2000),
 categories text[] not null default '{}' check (cardinality(categories)<=50),
 dtstart timestamptz not null,
 dtend timestamptz,
 duration interval,
 tzid text not null check (length(tzid) between 1 and 64),
 all_day boolean not null default false,
 rrule text check (length(rrule) between 1 and 1000),
 rdate timestamptz[] not null default '{}' check (cardinality(rdate)<=1000),
 exdate timestamptz[] not null default '{}' check (cardinality(exdate)<=1000),
 status text not null default 'confirmed' check (status in ('confirmed','tentative','cancelled')),
 transp text not null default 'busy' check (transp in ('busy','free')),
 organizer jsonb check (organizer is null or jsonb_typeof(organizer)='object'),
 attendees jsonb not null default '[]' check (jsonb_typeof(attendees)='array' and jsonb_array_length(attendees)<=200),
 alarms jsonb not null default '[]' check (jsonb_typeof(alarms)='array' and jsonb_array_length(alarms)<=20),
 created timestamptz not null default clock_timestamp(),
 last_modified timestamptz not null default clock_timestamp(),
 imported_from text check (length(imported_from) between 1 and 500),
 deleted_at timestamptz,
 check (dtend is null or dtend>=dtstart),
 check (dtend is null or duration is null),
 check (recurrence_id is null or (rrule is null and cardinality(rdate)=0))
);
create unique index if not exists calendar_event_uid_idx on fabrik.calendar_event(calendar_id,uid,recurrence_id) nulls not distinct;
create index if not exists calendar_event_start_idx on fabrik.calendar_event(calendar_id,dtstart);
create index if not exists calendar_event_series_idx on fabrik.calendar_event(calendar_id) where rrule is not null or cardinality(rdate)>0;
create index if not exists calendar_event_by_uid_idx on fabrik.calendar_event(uid);

-- Each change to an event: the event as it was before, null for a new one, who changed it, or the email of the attendee
-- whose reply changed it, or the source a feed's import came from, and why.
create table if not exists fabrik_private.calendar_event_version (
 version_id bigint generated always as identity primary key,
 event_id uuid not null references fabrik.calendar_event(event_id),
 calendar_id uuid not null references fabrik.calendar(calendar_id),
 uid text not null,
 summary text not null,
 change text not null check (change in ('created','changed','cancelled','imported','replied')),
 earlier jsonb,
 at timestamptz not null default clock_timestamp(),
 actor_id uuid references fabrik.actor(actor_id),
 by_whom text check (length(by_whom) between 1 and 500),
 reason text check (length(reason)<=4000),
 check (actor_id is not null or by_whom is not null)
);
create index if not exists calendar_event_version_event_idx on fabrik_private.calendar_event_version(event_id);
create index if not exists calendar_event_version_calendar_idx on fabrik_private.calendar_event_version(calendar_id);
create index if not exists calendar_event_version_at_idx on fabrik_private.calendar_event_version(at);
create index if not exists calendar_event_version_actor_idx on fabrik_private.calendar_event_version(actor_id);

-- Each change to a calendar: its making, a new name, colour or zone, and its feed turned on or off.
create table if not exists fabrik_private.calendar_change (
 change_id bigint generated always as identity primary key,
 calendar_id uuid not null references fabrik.calendar(calendar_id),
 change text not null check (change in ('created','changed','feed_on','feed_off')),
 earlier jsonb,
 at timestamptz not null default clock_timestamp(),
 actor_id uuid not null references fabrik.actor(actor_id),
 reason text check (length(reason)<=4000)
);
create index if not exists calendar_change_calendar_idx on fabrik_private.calendar_change(calendar_id);
create index if not exists calendar_change_at_idx on fabrik_private.calendar_change(at);
create index if not exists calendar_change_actor_idx on fabrik_private.calendar_change(actor_id);

alter table fabrik.calendar enable row level security;
alter table fabrik.calendar_event enable row level security;
alter table fabrik_private.calendar_event_version enable row level security;
alter table fabrik_private.calendar_change enable row level security;
revoke all on fabrik.calendar, fabrik.calendar_event, fabrik_private.calendar_event_version, fabrik_private.calendar_change from public, anon, authenticated;
grant select on fabrik.calendar, fabrik.calendar_event, fabrik_private.calendar_event_version, fabrik_private.calendar_change to fabrik_reader;
grant select, insert, update on fabrik.calendar to fabrik_writer;
grant select on fabrik.calendar_event to fabrik_writer;
grant insert on fabrik_private.calendar_change to fabrik_writer;

-- ---- Who reads and changes a calendar ----

-- The calendars the signed-in actor reads: their own, and each calendar of a scope they read as a whole.
create or replace function fabrik_private.readable_calendars() returns setof uuid
language plpgsql stable security definer set search_path=pg_catalog rows 20 as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 return query
 select c.calendar_id from fabrik.calendar c where c.scope_id is null and c.owner_actor_id=a.actor_id
 union all
 select c.calendar_id from fabrik.calendar c
 where c.scope_id in (select g.scope_id from fabrik_private.read_grants() g where g.record_id is null and not g.own_records);
end $$;

-- The calendars the signed-in actor changes: their own; in a scope that isn't private, every calendar for an
-- administrator; and each calendar of a scope where they hold a live grant on the whole scope with read and create or edit.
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
  or exists(select 1 from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=s.scope_id
   and z.mode='standing_permission' and z.revoked_at is null and z.record_id is null and not z.own_records
   and 'read'=any(z.allowed_actions) and z.allowed_actions && array['create','edit']
   and fabrik_private.authority_live(z.authorisation_id));
end $$;

-- Whether the signed-in actor adds and changes calendars in a scope, as changeable_calendars says.
create or replace function fabrik_private.changes_calendars_in(p_scope uuid) returns boolean
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 return exists(select 1 from fabrik.scope s where s.scope_id=p_scope and s.enabled and (
  (a.authority_class='administrator' and not s.is_private)
  or exists(select 1 from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=s.scope_id
   and z.mode='standing_permission' and z.revoked_at is null and z.record_id is null and not z.own_records
   and 'read'=any(z.allowed_actions) and z.allowed_actions && array['create','edit']
   and fabrik_private.authority_live(z.authorisation_id))));
end $$;

-- ---- An event's values ----

-- Whether a zone is one fabrik keeps an event in: an IANA name such as Europe/London that PostgreSQL knows, or UTC.
create or replace function fabrik_private.known_zone(p text) returns boolean
language plpgsql stable set search_path=pg_catalog as $$
begin
 if p is null or length(p)>64 or not (p in ('UTC','GMT') or p ~ '^[A-Z][A-Za-z_-]*(/[A-Za-z0-9_+-]+){1,2}$') then return false; end if;
 perform now() at time zone p;
 return true;
exception when others then return false;
end $$;

-- A date or time as an instant: one with Z or an offset as it is, one with none read in p_tz, and for an all-day event,
-- a date, as midnight in p_tz. null for an empty value.
create or replace function fabrik_private.event_instant(p_value text, p_tz text, p_day boolean, p_field text) returns timestamptz
language plpgsql stable set search_path=pg_catalog as $$
declare v text:=btrim(coalesce(p_value,'')); m text[];
begin
 if v='' then return null; end if;
 if p_day then
  m:=regexp_match(v,'^(\d{4})-?(\d{2})-?(\d{2})(?:T00:?00(?::?00)?)?$');
  if m is null then raise exception '% of an all-day event is a date, such as 2026-12-25',p_field using errcode='22023'; end if;
  return (format('%s-%s-%s',m[1],m[2],m[3])::date)::timestamp at time zone p_tz;
 end if;
 m:=regexp_match(v,'^(\d{4})-?(\d{2})-?(\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2})(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$');
 if m is null then raise exception '% is a date and time, such as 2026-12-11T10:00',p_field using errcode='22023'; end if;
 v:=format('%s-%s-%s %s:%s:%s',m[1],m[2],m[3],coalesce(m[4],'00'),coalesce(m[5],'00'),coalesce(m[6],'00'));
 if m[7] is not null then return (v||case when m[7]='Z' then '+00' else m[7] end)::timestamptz; end if;
 return v::timestamp at time zone p_tz;
exception when datetime_field_overflow or invalid_datetime_format then
 raise exception '% is not a real date and time',p_field using errcode='22023';
end $$;

-- An instant as RFC 5545 writes it in a zone's wall clock: YYYYMMDDTHHMMSS, or YYYYMMDD for an all-day event.
create or replace function fabrik_private.ical_local(p timestamptz, p_tz text, p_day boolean) returns text
language sql stable set search_path=pg_catalog as $$
 select case when p is null then null when p_day then to_char(p at time zone p_tz,'YYYYMMDD')
  else to_char(p at time zone p_tz,'YYYYMMDD"T"HH24MISS') end
$$;

-- A repeat rule, checked: FREQ and the parts fabrik expands. p_strict false keeps any rule an import brings, which the
-- reader then names when it can't expand it.
create or replace function fabrik_private.checked_rrule(p_rule text, p_strict boolean) returns text
language plpgsql immutable set search_path=pg_catalog as $$
declare r text:=upper(regexp_replace(btrim(coalesce(p_rule,'')),'^RRULE:','','i')); part text; k text;
begin
 if r='' then return null; end if;
 if length(r)>1000 then raise exception 'A repeat rule holds up to 1000 characters' using errcode='22023'; end if;
 if not p_strict then return r; end if;
 if r !~ '(^|;)FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;|$)' then
  raise exception 'A repeat rule needs FREQ=DAILY, WEEKLY, MONTHLY or YEARLY, such as FREQ=WEEKLY;BYDAY=MO' using errcode='22023';
 end if;
 foreach part in array string_to_array(r,';') loop
  k:=split_part(part,'=',1);
  if k not in ('FREQ','INTERVAL','COUNT','UNTIL','BYDAY','BYMONTHDAY','BYMONTH','BYSETPOS','WKST') or split_part(part,'=',2)='' then
   raise exception 'A repeat rule''s parts are FREQ, INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, BYMONTH, BYSETPOS and WKST, each with a value: % is not one',part using errcode='22023';
  end if;
 end loop;
 return r;
end $$;

-- A person on an event, checked: email, lowercased; name; and, for an attendee, role, partstat and rsvp, as RFC 5545
-- writes them.
create or replace function fabrik_private.event_person(p jsonb, p_attendee boolean) returns jsonb
language plpgsql immutable set search_path=pg_catalog as $$
declare e text; n text; r text; s text;
begin
 if p is null or jsonb_typeof(p)='null' then return null; end if;
 if jsonb_typeof(p)='string' then p:=jsonb_build_object('email',p#>>'{}'); end if;
 if jsonb_typeof(p)<>'object' then raise exception 'A person on an event is { email, name }' using errcode='22023'; end if;
 e:=lower(btrim(regexp_replace(coalesce(p->>'email',''),'^mailto:','','i')));
 n:=nullif(btrim(coalesce(p->>'name','')),'');
 if e !~ '^[^@[:space:]<>,;"]+@[^@[:space:]<>,;"]+\.[^@[:space:]<>,;"]+$' or length(e)>320 then
  raise exception 'A person on an event needs their email address: % is not one',coalesce(nullif(e,''),'an empty value') using errcode='22023';
 end if;
 if length(n)>200 then raise exception 'A name on an event holds up to 200 characters' using errcode='22023'; end if;
 if not p_attendee then return jsonb_strip_nulls(jsonb_build_object('email',e,'name',n)); end if;
 r:=upper(coalesce(nullif(btrim(p->>'role'),''),'REQ-PARTICIPANT'));
 s:=upper(coalesce(nullif(btrim(p->>'partstat'),''),'NEEDS-ACTION'));
 if r not in ('CHAIR','REQ-PARTICIPANT','OPT-PARTICIPANT','NON-PARTICIPANT') then
  raise exception 'An attendee''s role is CHAIR, REQ-PARTICIPANT, OPT-PARTICIPANT or NON-PARTICIPANT' using errcode='22023'; end if;
 if s not in ('NEEDS-ACTION','ACCEPTED','DECLINED','TENTATIVE','DELEGATED') then
  raise exception 'An attendee''s partstat is NEEDS-ACTION, ACCEPTED, DECLINED, TENTATIVE or DELEGATED' using errcode='22023'; end if;
 return jsonb_strip_nulls(jsonb_build_object('email',e,'name',n,'role',r,'partstat',s,
  'rsvp',coalesce((p->>'rsvp')::boolean,s='NEEDS-ACTION')));
end $$;

-- An event's values from p over base, an event as it stands, or a new one in cal when base is null. Only the fields
-- p holds change. p_import also takes the sequence, times and source an import brings, and keeps a rule as it is.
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
  -- An all-day event's end is the day after its last: an end on its first day is the day after.
  if n.all_day and n.dtend is not null and n.dtend<=n.dtstart then n.dtend:=n.dtstart+interval '1 day'; end if;
 elsif moved and base.dtend is not null then
  n.dtend:=n.dtstart+(base.dtend-base.dtstart);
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

-- An event as fabrik gives it: each time as an instant, and as RFC 5545 writes it in the event's zone, as *_local.
create or replace function fabrik_private.event_json(e fabrik.calendar_event) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select jsonb_build_object('event_id',e.event_id,'calendar_id',e.calendar_id,'uid',e.uid,
  'recurrence_id',e.recurrence_id,'recurrence_local',fabrik_private.ical_local(e.recurrence_id,e.tzid,e.all_day),
  'sequence',e.sequence,'summary',e.summary,'description',e.description,'location',e.location,'url',e.url,'categories',to_jsonb(e.categories),
  'dtstart',e.dtstart,'dtstart_local',fabrik_private.ical_local(e.dtstart,e.tzid,e.all_day),
  'dtend',e.dtend,'dtend_local',fabrik_private.ical_local(e.dtend,e.tzid,e.all_day),
  'duration_seconds',extract(epoch from e.duration)::bigint,'tzid',e.tzid,'all_day',e.all_day,'rrule',e.rrule,
  'rdate',to_jsonb(e.rdate),'rdate_local',(select coalesce(jsonb_agg(fabrik_private.ical_local(d,e.tzid,e.all_day) order by d),'[]'::jsonb) from unnest(e.rdate) d),
  'exdate',to_jsonb(e.exdate),'exdate_local',(select coalesce(jsonb_agg(fabrik_private.ical_local(d,e.tzid,e.all_day) order by d),'[]'::jsonb) from unnest(e.exdate) d),
  'status',e.status,'transp',e.transp,'organizer',e.organizer,'attendees',e.attendees,'alarms',e.alarms,
  'created',e.created,'last_modified',e.last_modified,'imported_from',e.imported_from)
$$;

-- A calendar as fabrik gives it. changes says whether the signed-in actor changes it.
create or replace function fabrik_private.calendar_json(c fabrik.calendar, p_changes boolean) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('calendar_id',c.calendar_id,'name',c.name,'colour',c.colour,'tzid',c.tzid,
  'scope_id',c.scope_id,'scope_name',case when c.scope_id is not null then fabrik_private.scope_name(c.scope_id) end,
  'own',c.scope_id is null,'owner_name',case when c.scope_id is null then fabrik_private.actor_name(c.owner_actor_id) end,
  'feed_on',c.feed_token_hash is not null,'imported_from',c.imported_from,'copies_imported_at',c.copies_imported_at,'changes',p_changes)
$$;

-- The calendar p_name names, by its id or its name in any case, among the calendars the signed-in actor reads, or
-- changes when p_change. No name is the actor's own calendar.
create or replace function fabrik_private.calendar_named(p_name text, p_change boolean) returns fabrik.calendar
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; t text:=btrim(coalesce(p_name,'')); c fabrik.calendar; n integer; readable uuid[];
begin
 a:=fabrik_private.current_actor();
 if t='' then
  select * into c from fabrik.calendar x where x.scope_id is null and x.owner_actor_id=a.actor_id;
  if not found then raise exception 'You have no calendar of your own. Name a calendar' using errcode='42501'; end if;
  return c;
 end if;
 readable:=array(select fabrik_private.readable_calendars());
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
  select * into c from fabrik.calendar x where x.calendar_id=t::uuid and x.calendar_id=any(readable);
 else
  select count(*) into n from fabrik.calendar x where lower(btrim(x.name))=lower(t) and x.calendar_id=any(readable);
  if n>1 then
   raise exception 'More than one calendar you read is called "%": %. Name it by its calendar_id',t,(select string_agg(format('%s (%s, id %s)',x.name,
    coalesce(fabrik_private.scope_name(x.scope_id),'your own'),x.calendar_id),'; ' order by x.calendar_id) from fabrik.calendar x
    where lower(btrim(x.name))=lower(t) and x.calendar_id=any(readable)) using errcode='22023';
  end if;
  select * into c from fabrik.calendar x where lower(btrim(x.name))=lower(t) and x.calendar_id=any(readable);
 end if;
 if c.calendar_id is null then raise exception 'No calendar you read has the id or name "%"',t using errcode='42501'; end if;
 if p_change and not c.calendar_id in (select fabrik_private.changeable_calendars()) then
  raise exception 'You read the calendar "%" but don''t change it',c.name using errcode='42501';
 end if;
 return c;
end $$;

-- The event p_uid names, the series or single event and not one occurrence, in a calendar the signed-in actor reads, or
-- changes when p_change: in p_calendar when it is given, or in the one calendar that holds it.
create or replace function fabrik_private.event_named(p_uid text, p_calendar text, p_change boolean) returns fabrik.calendar_event
language plpgsql stable security definer set search_path=pg_catalog as $$
declare u text:=btrim(coalesce(p_uid,'')); e fabrik.calendar_event; c fabrik.calendar; n integer;
begin
 if u='' then raise exception 'Name the event by its uid' using errcode='22023'; end if;
 if nullif(btrim(coalesce(p_calendar,'')),'') is not null then
  c:=fabrik_private.calendar_named(p_calendar,p_change);
  select * into e from fabrik.calendar_event x where x.calendar_id=c.calendar_id and x.uid=u and x.recurrence_id is null and x.deleted_at is null;
 else
  select count(*) into n from fabrik.calendar_event x where x.uid=u and x.recurrence_id is null and x.deleted_at is null
   and x.calendar_id in (select fabrik_private.readable_calendars());
  if n>1 then raise exception 'More than one of your calendars holds the event %. Name its calendar',u using errcode='22023'; end if;
  select * into e from fabrik.calendar_event x where x.uid=u and x.recurrence_id is null and x.deleted_at is null
   and x.calendar_id in (select fabrik_private.readable_calendars());
  if e.event_id is not null and p_change and not e.calendar_id in (select fabrik_private.changeable_calendars()) then
   raise exception 'You read that event''s calendar but don''t change it' using errcode='42501';
  end if;
 end if;
 if e.event_id is null then raise exception 'No event you read has the uid %',u using errcode='42501'; end if;
 return e;
end $$;

-- Saves n over the event of its id, or as a new one, and keeps the version before it, with who changed it and why.
create or replace function fabrik_private.store_event(n fabrik.calendar_event, p_change text, p_earlier fabrik.calendar_event,
 p_actor uuid, p_by text, p_reason text) returns void
language plpgsql volatile security definer set search_path=pg_catalog as $$
begin
 insert into fabrik.calendar_event select (n).* on conflict (event_id) do update set
  calendar_id=excluded.calendar_id, uid=excluded.uid, recurrence_id=excluded.recurrence_id, sequence=excluded.sequence,
  summary=excluded.summary, description=excluded.description, location=excluded.location, url=excluded.url,
  categories=excluded.categories, dtstart=excluded.dtstart, dtend=excluded.dtend, duration=excluded.duration,
  tzid=excluded.tzid, all_day=excluded.all_day, rrule=excluded.rrule, rdate=excluded.rdate, exdate=excluded.exdate,
  status=excluded.status, transp=excluded.transp, organizer=excluded.organizer, attendees=excluded.attendees,
  alarms=excluded.alarms, created=excluded.created, last_modified=excluded.last_modified,
  imported_from=excluded.imported_from, deleted_at=excluded.deleted_at;
 insert into fabrik_private.calendar_event_version(event_id,calendar_id,uid,summary,change,earlier,actor_id,by_whom,reason)
 values(n.event_id,n.calendar_id,n.uid,n.summary,p_change,case when p_earlier.event_id is not null then to_jsonb(p_earlier) end,
  p_actor,p_by,left(nullif(btrim(coalesce(p_reason,'')),''),4000));
exception when unique_violation then
 raise exception 'That calendar holds the event % already',n.uid using errcode='23505';
end $$;

-- Imports a list of events into cal, each matched by its uid and recurrence_id: a new one is added, and one there is
-- replaced by a higher sequence, or by a later last_modified at the same sequence, and kept otherwise. Up to 2000
-- events. Gives the counts, and each event refused with why.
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
   if o.event_id is not null and not (coalesce((x->>'sequence')::integer,0)>o.sequence
     or (coalesce((x->>'sequence')::integer,0)=o.sequence and nullif(x->>'last_modified','')::timestamptz>o.last_modified)) then
    kept:=kept+1;
   else
    n:=fabrik_private.event_from((x-'event_id'-'calendar_id')||jsonb_build_object('tzid',tz),cal,case when o.event_id is not null then o end,true);
    n.uid:=btrim(x->>'uid'); n.recurrence_id:=rid;
    if rid is not null then n.rrule:=null; n.rdate:='{}'; end if;
    if o.event_id is null then added:=added+1; else replaced:=replaced+1; end if;
    if not p_preview then perform fabrik_private.store_event(n,'imported',o,p_actor,p_by,null); end if;
   end if;
  -- Any value not of its kind, or any rule an event breaks, refuses that event alone.
  exception when data_exception or integrity_constraint_violation then
   refused:=refused||jsonb_build_array(jsonb_build_object('uid',left(x->>'uid',500),'summary',left(x->>'summary',200),'problem',sqlerrm));
  end;
  o:=null;
 end loop;
 return jsonb_build_object('calendar_id',cal.calendar_id,'calendar',cal.name,'added',added,'replaced',replaced,'kept',kept,
  'refused',refused,'preview',p_preview);
end $$;

-- A person's own calendar, made with their actor.
create or replace function fabrik_private.actor_calendar() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if new.actor_kind='human' then
  insert into fabrik.calendar(owner_actor_id,name,created_by) values(new.actor_id,'My calendar',new.actor_id)
  on conflict (owner_actor_id) where scope_id is null do nothing;
 end if;
 return null;
end $$;
drop trigger if exists actor_calendar on fabrik.actor;
create trigger actor_calendar after insert on fabrik.actor for each row execute function fabrik_private.actor_calendar();

-- Each person made before this upgrade gets their own calendar.
insert into fabrik.calendar(owner_actor_id,name,created_by)
select a.actor_id,'My calendar',a.actor_id from fabrik.actor a where a.actor_kind='human'
on conflict (owner_actor_id) where scope_id is null do nothing;
reset role;
revoke all on function fabrik_private.readable_calendars(), fabrik_private.changeable_calendars(), fabrik_private.changes_calendars_in(uuid),
 fabrik_private.known_zone(text), fabrik_private.event_instant(text,text,boolean,text), fabrik_private.ical_local(timestamptz,text,boolean),
 fabrik_private.checked_rrule(text,boolean), fabrik_private.event_person(jsonb,boolean),
 fabrik_private.event_from(jsonb,fabrik.calendar,fabrik.calendar_event,boolean), fabrik_private.event_json(fabrik.calendar_event),
 fabrik_private.calendar_json(fabrik.calendar,boolean), fabrik_private.calendar_named(text,boolean), fabrik_private.event_named(text,text,boolean),
 fabrik_private.store_event(fabrik.calendar_event,text,fabrik.calendar_event,uuid,text,text),
 fabrik_private.import_events(fabrik.calendar,jsonb,boolean,uuid,text), fabrik_private.actor_calendar() from public, anon, authenticated;
grant execute on function fabrik_private.readable_calendars(), fabrik_private.changeable_calendars(), fabrik_private.changes_calendars_in(uuid),
 fabrik_private.known_zone(text), fabrik_private.event_instant(text,text,boolean,text), fabrik_private.ical_local(timestamptz,text,boolean),
 fabrik_private.checked_rrule(text,boolean), fabrik_private.event_person(jsonb,boolean),
 fabrik_private.event_from(jsonb,fabrik.calendar,fabrik.calendar_event,boolean), fabrik_private.event_json(fabrik.calendar_event),
 fabrik_private.calendar_json(fabrik.calendar,boolean), fabrik_private.calendar_named(text,boolean), fabrik_private.event_named(text,text,boolean)
 to fabrik_reader, fabrik_writer;
grant execute on function fabrik_private.store_event(fabrik.calendar_event,text,fabrik.calendar_event,uuid,text,text),
 fabrik_private.import_events(fabrik.calendar,jsonb,boolean,uuid,text) to fabrik_writer;

-- Row-level security: a reader sees the calendars they read and their events and changes.
drop policy if exists calendar_reader_read on fabrik.calendar;
create policy calendar_reader_read on fabrik.calendar for select to fabrik_reader
 using (calendar_id in (select fabrik_private.readable_calendars()));
drop policy if exists calendar_event_reader_read on fabrik.calendar_event;
create policy calendar_event_reader_read on fabrik.calendar_event for select to fabrik_reader
 using (calendar_id in (select fabrik_private.readable_calendars()));
drop policy if exists calendar_event_version_reader_read on fabrik_private.calendar_event_version;
create policy calendar_event_version_reader_read on fabrik_private.calendar_event_version for select to fabrik_reader
 using (calendar_id in (select fabrik_private.readable_calendars()));
drop policy if exists calendar_change_reader_read on fabrik_private.calendar_change;
create policy calendar_change_reader_read on fabrik_private.calendar_change for select to fabrik_reader
 using (calendar_id in (select fabrik_private.readable_calendars()));
-- A writer's functions check who changes what themselves.
drop policy if exists calendar_writer_all on fabrik.calendar;
create policy calendar_writer_all on fabrik.calendar for all to fabrik_writer using (true) with check (true);
drop policy if exists calendar_event_writer_read on fabrik.calendar_event;
create policy calendar_event_writer_read on fabrik.calendar_event for select to fabrik_writer using (true);
drop policy if exists calendar_change_writer_insert on fabrik_private.calendar_change;
create policy calendar_change_writer_insert on fabrik_private.calendar_change for insert to fabrik_writer with check (true);

-- ---- The person's functions ----

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
-- The calendars the signed-in person reads, their own first, each saying whether they change it.
create or replace function fabrik.fabrik_calendars() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare changeable uuid[];
begin
 perform fabrik_private.read_actor();
 changeable:=array(select fabrik_private.changeable_calendars());
 return jsonb_build_object('calendars',coalesce((select jsonb_agg(fabrik_private.calendar_json(c,c.calendar_id=any(changeable))
  order by c.scope_id is not null, lower(c.name), c.calendar_id) from fabrik.calendar c where c.calendar_id in (select fabrik_private.readable_calendars())),'[]'::jsonb));
end $$;

-- The events of the calendars the person reads, or of those in p_calendars, that may fall from p_from until p_to: each
-- single event that starts in the window or up to 35 days before it and is still on in it, and each repeating event
-- that starts before the window ends, with every change to one of its occurrences. The reader expands each repeating
-- event within the window. p_words keeps the events whose summary, place, description or people hold every word.
-- At most 400 days, and 5000 single events.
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
   and (e.rrule is not null or cardinality(e.rdate)>0) and e.dtstart<p_to
   and not exists(select 1 from unnest(words) w where strpos(lower(concat_ws(' ',e.summary,e.location,e.description,e.attendees::text,e.organizer::text)),w)=0)
  union all
  select o.* from fabrik.calendar_event o where o.calendar_id=any(cals) and o.deleted_at is null and o.recurrence_id is not null
   and exists(select 1 from fabrik.calendar_event s where s.calendar_id=o.calendar_id and s.uid=o.uid and s.recurrence_id is null and s.deleted_at is null
    and (s.rrule is not null or cardinality(s.rdate)>0) and s.dtstart<p_to
    and not exists(select 1 from unnest(words) w where strpos(lower(concat_ws(' ',s.summary,s.location,s.description,s.attendees::text,s.organizer::text)),w)=0))
  limit 5000) e;
 return jsonb_build_object('from',p_from,'to',p_to,
  'calendars',coalesce((select jsonb_agg(fabrik_private.calendar_json(c,c.calendar_id=any(changeable)) order by c.scope_id is not null,lower(c.name))
   from fabrik.calendar c where c.calendar_id=any(cals)),'[]'::jsonb),
  'events',singles||series,'truncated',jsonb_array_length(singles)>=5000);
end $$;

-- One event, its series and each change to one of its occurrences, in a calendar the person reads.
create or replace function fabrik.fabrik_calendar_event(p_uid text, p_calendar text default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare e fabrik.calendar_event; c fabrik.calendar;
begin
 perform fabrik_private.read_actor();
 e:=fabrik_private.event_named(p_uid,p_calendar,false);
 select * into c from fabrik.calendar where calendar_id=e.calendar_id;
 return jsonb_build_object('calendar',fabrik_private.calendar_json(c,c.calendar_id in (select fabrik_private.changeable_calendars())),
  'events',(select jsonb_agg(fabrik_private.event_json(x) order by x.recurrence_id nulls first) from fabrik.calendar_event x
   where x.calendar_id=e.calendar_id and x.uid=e.uid and x.deleted_at is null));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
-- Creates an event, or changes one, or one occurrence of a repeating one, as the signed-in person. p_event holds
-- calendar (its id or name; the person's own when left out), uid to change an event, recurrence_id to change one
-- occurrence (its start), reason, and the fields to set: summary, description, location, url, categories, dtstart,
-- dtend or duration, tzid, all_day, rrule, rdate, exdate, status, transp, organizer, attendees and alarms. With
-- p_preview it saves nothing and gives the event as it stands and as it would be.
create or replace function fabrik.fabrik_event_save(p_event jsonb, p_preview boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; series fabrik.calendar_event; old fabrik.calendar_event; base fabrik.calendar_event;
 n fabrik.calendar_event; rid timestamptz; m text; c text; fields jsonb;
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
   if old.event_id is not null then base:=old; else
    base:=series; base.event_id:=gen_random_uuid(); base.recurrence_id:=rid; base.rrule:=null; base.rdate:='{}'; base.exdate:='{}';
    base.dtstart:=rid; base.dtend:=case when series.dtend is not null then rid+(series.dtend-series.dtstart) end;
    base.created:=clock_timestamp();
   end if;
  else
   old:=series; base:=series;
  end if;
  n:=fabrik_private.event_from(fields,cal,base,false);
  n.sequence:=base.sequence+case when old.event_id is not null then 1 else 0 end;
 end if;
 if p_preview then
  return jsonb_build_object('preview',true,'calendar',fabrik_private.calendar_json(cal,true),
   'before',case when old.event_id is not null then fabrik_private.event_json(old) end,'after',fabrik_private.event_json(n));
 end if;
 perform fabrik_private.store_event(n,case when old.event_id is null then 'created' else 'changed' end,old,a.actor_id,null,p_event->>'reason');
 return jsonb_build_object('saved',true,'calendar',fabrik_private.calendar_json(cal,true),'event',fabrik_private.event_json(n));
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_event_save',m,null,null,null);
end $$;

-- Cancels an event, with every change to one of its occurrences, or one occurrence, named by its start: the event stays,
-- marked cancelled, so a calendar that reads the feed takes it away. With p_preview it saves nothing.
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
  if old.event_id is not null then n:=old; n.sequence:=old.sequence+1; else
   n:=series; n.event_id:=gen_random_uuid(); n.recurrence_id:=rid; n.rrule:=null; n.rdate:='{}'; n.exdate:='{}';
   n.dtstart:=rid; n.dtend:=case when series.dtend is not null then rid+(series.dtend-series.dtstart) end; n.created:=clock_timestamp();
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

-- Imports a list of events into a calendar the person changes, their own when p_calendar is empty, each matched by its
-- uid and recurrence_id: a new one is added, and one there is replaced by a higher sequence, or by a later
-- last_modified at the same sequence. Each holds the fields fabrik_event_save takes, with uid, recurrence_id, sequence,
-- created, last_modified and imported_from. Up to 2000 at a time. p_first marks the person's calendar copies as
-- imported into the calendar, which the connector does once. With p_preview it saves nothing and gives the counts.
create or replace function fabrik.fabrik_events_import(p_calendar text, p_events jsonb, p_preview boolean default false, p_first boolean default false)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; result jsonb; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 cal:=fabrik_private.calendar_named(p_calendar,true);
 result:=fabrik_private.import_events(cal,p_events,p_preview,a.actor_id,null);
 if p_first and not p_preview then
  update fabrik.calendar set copies_imported_at=clock_timestamp() where calendar_id=cal.calendar_id and copies_imported_at is null;
 end if;
 return result;
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_events_import',m,null,null,null);
end $$;

-- Creates a calendar in a scope, or changes one's name, colour or zone. p_calendar holds calendar, to change one; scope,
-- by its id, code or name, for a new one; name, colour (#rrggbb), tzid and reason. With p_preview it saves nothing.
create or replace function fabrik.fabrik_calendar_save(p_calendar jsonb, p_preview boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; old fabrik.calendar; sc fabrik.scope; v text; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if p_calendar is null or jsonb_typeof(p_calendar)<>'object' then raise exception 'Give the calendar as an object' using errcode='22023'; end if;
 if nullif(btrim(coalesce(p_calendar->>'calendar','')),'') is not null or (p_calendar ? 'calendar' and not p_calendar ? 'scope') then
  old:=fabrik_private.calendar_named(p_calendar->>'calendar',true); cal:=old;
 else
  if nullif(btrim(coalesce(p_calendar->>'scope','')),'') is null then raise exception 'A new calendar needs its scope, whose grants decide who reads and changes it' using errcode='22023'; end if;
  sc:=fabrik_private.named_scope(p_calendar->>'scope');
  if not fabrik_private.changes_calendars_in(sc.scope_id) then
   raise exception 'You don''t add calendars in the scope %: that needs a grant there with create or edit',sc.display_name using errcode='42501'; end if;
  cal.calendar_id:=gen_random_uuid(); cal.scope_id:=sc.scope_id; cal.tzid:='UTC'; cal.created_at:=clock_timestamp(); cal.created_by:=a.actor_id;
  if not p_calendar ? 'name' then raise exception 'A new calendar needs its name' using errcode='22023'; end if;
 end if;
 if p_calendar ? 'name' then
  v:=btrim(coalesce(p_calendar->>'name',''));
  if length(v) not between 1 and 200 then raise exception 'A calendar''s name holds 1 to 200 characters' using errcode='22023'; end if;
  cal.name:=v;
 end if;
 if p_calendar ? 'colour' then
  v:=lower(nullif(btrim(coalesce(p_calendar->>'colour','')),''));
  if v !~ '^#[0-9a-f]{6}$' then raise exception 'A calendar''s colour is written #rrggbb, such as #1f6feb' using errcode='22023'; end if;
  cal.colour:=v;
 end if;
 if p_calendar ? 'tzid' then
  v:=btrim(coalesce(p_calendar->>'tzid',''));
  if not fabrik_private.known_zone(v) then raise exception 'tzid is a time zone''s name, such as Europe/London' using errcode='22023'; end if;
  cal.tzid:=v;
 end if;
 if p_preview then
  return jsonb_build_object('preview',true,'before',case when old.calendar_id is not null then fabrik_private.calendar_json(old,true) end,
   'after',fabrik_private.calendar_json(cal,true)||jsonb_build_object('scope_name',coalesce(sc.display_name,fabrik_private.scope_name(cal.scope_id))));
 end if;
 if old.calendar_id is null then
  insert into fabrik.calendar(calendar_id,scope_id,name,colour,tzid,created_at,created_by)
  values(cal.calendar_id,cal.scope_id,cal.name,cal.colour,cal.tzid,cal.created_at,cal.created_by);
 else
  update fabrik.calendar set name=cal.name,colour=cal.colour,tzid=cal.tzid where calendar_id=cal.calendar_id;
 end if;
 insert into fabrik_private.calendar_change(calendar_id,change,earlier,actor_id,reason)
 values(cal.calendar_id,case when old.calendar_id is null then 'created' else 'changed' end,
  case when old.calendar_id is not null then to_jsonb(old)-'feed_token_hash' end,a.actor_id,left(nullif(btrim(coalesce(p_calendar->>'reason','')),''),4000));
 return jsonb_build_object('saved',true,'calendar',fabrik_private.calendar_json(cal,true));
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_calendar_save',m,null,null,null);
end $$;

-- Turns a calendar's feed on, with a new address whose token is given once and kept only as its SHA-256, or off,
-- which ends the address. Only someone who changes the calendar does either.
create or replace function fabrik.fabrik_calendar_feed(p_calendar text, p_on boolean) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; token text; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if p_on is null then raise exception 'Say whether the feed is on or off' using errcode='22023'; end if;
 cal:=fabrik_private.calendar_named(p_calendar,true);
 if p_on then
  token:=replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
  update fabrik.calendar set feed_token_hash=encode(sha256(convert_to(token,'UTF8')),'hex'),feed_by=a.actor_id where calendar_id=cal.calendar_id;
 else
  update fabrik.calendar set feed_token_hash=null,feed_by=null where calendar_id=cal.calendar_id;
 end if;
 insert into fabrik_private.calendar_change(calendar_id,change,actor_id) values(cal.calendar_id,case when p_on then 'feed_on' else 'feed_off' end,a.actor_id);
 return jsonb_build_object('calendar_id',cal.calendar_id,'name',cal.name,'feed_on',p_on,'token',token);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_calendar_feed',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_calendars(), fabrik.fabrik_calendar_events(timestamptz,timestamptz,uuid[],text), fabrik.fabrik_calendar_event(text,text),
 fabrik.fabrik_event_save(jsonb,boolean), fabrik.fabrik_event_cancel(text,text,boolean,text,text), fabrik.fabrik_events_import(text,jsonb,boolean,boolean),
 fabrik.fabrik_calendar_save(jsonb,boolean), fabrik.fabrik_calendar_feed(text,boolean) from public, anon;
grant execute on function fabrik.fabrik_calendars(), fabrik.fabrik_calendar_events(timestamptz,timestamptz,uuid[],text), fabrik.fabrik_calendar_event(text,text),
 fabrik.fabrik_event_save(jsonb,boolean), fabrik.fabrik_event_cancel(text,text,boolean,text,text), fabrik.fabrik_events_import(text,jsonb,boolean,boolean),
 fabrik.fabrik_calendar_save(jsonb,boolean), fabrik.fabrik_calendar_feed(text,boolean) to authenticated;

-- ---- The hosted functions' calls, as the postgres login ----

-- A calendar's feed, found by its address's SHA-256: the calendar's name and zone, and its events, each series and each
-- event of the last 400 days or later, 5000 at most. Nothing for a feed that is off, a calendar whose scope is turned off,
-- or a person's own calendar whose person is turned off. A shared calendar's feed works only while the person who turned
-- it on is enabled and may still change the calendar, as changeable_calendars decides. calendar-feed calls it.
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
      or exists(select 1 from fabrik.authorisation z where z.executor_actor_id=b.actor_id and z.scope_id=s.scope_id
       and z.mode='standing_permission' and z.revoked_at is null and z.record_id is null and not z.own_records
       and 'read'=any(z.allowed_actions) and z.allowed_actions && array['create','edit']
       and fabrik_private.authority_live(z.authorisation_id)))) end
$$;

-- Imports a calendar feed's events into its own calendar, in the scope its source was saved in, made the first time and
-- named after the feed. source-watch calls it after each copy that changed, 2000 events at a time. On the last call
-- p_keep holds the uid of every event the feed still has, and each event of the calendar it no longer has is removed,
-- its last version kept, as the feed took it away.
create or replace function fabrik_private.calendar_feed_import(p_source text, p_scope text, p_name text, p_events jsonb, p_keep text[] default null)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare cal fabrik.calendar; sc fabrik.scope; got jsonb; gone integer:=0;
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
 if p_keep is not null then
  with removed as (
   update fabrik.calendar_event e set deleted_at=clock_timestamp() where e.calendar_id=cal.calendar_id and e.deleted_at is null
    and not e.uid=any(p_keep) returning e.*)
  insert into fabrik_private.calendar_event_version(event_id,calendar_id,uid,summary,change,earlier,by_whom)
  select r.event_id,r.calendar_id,r.uid,r.summary,'cancelled',to_jsonb(r)-'deleted_at',p_source from removed r;
  get diagnostics gone=row_count;
 end if;
 return got||jsonb_build_object('removed',gone);
end $$;

-- An attendee's reply to an invitation sent from the mailbox p_mailbox: their partstat on the event p_uid, or on its one
-- occurrence p_recurrence_id, in each calendar that holds it with that mailbox as its organiser. As RFC 5546 says, a
-- reply to an earlier version of the event, with a lower sequence, changes nothing, and nor does a reply stamped
-- before the attendee's last. Gives how many events changed. source-watch calls it for a reply that reaches the mailbox.
create or replace function fabrik_private.calendar_reply(p_uid text, p_recurrence_id timestamptz, p_email text, p_partstat text,
 p_mailbox text, p_sequence integer, p_stamp timestamptz) returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare e fabrik.calendar_event; n fabrik.calendar_event; who text:=lower(btrim(coalesce(p_email,''))); s text:=upper(btrim(coalesce(p_partstat,'')));
 done integer:=0; stamp timestamptz:=coalesce(p_stamp,clock_timestamp());
begin
 if s not in ('ACCEPTED','DECLINED','TENTATIVE','DELEGATED','NEEDS-ACTION') or who='' then return 0; end if;
 for e in select x.* from fabrik.calendar_event x where x.uid=btrim(p_uid) and x.deleted_at is null
  and lower(x.organizer->>'email')=lower(btrim(coalesce(p_mailbox,'')))
  and coalesce(p_sequence,0)>=x.sequence
  and x.recurrence_id is not distinct from (case when p_recurrence_id is not null and exists(select 1 from fabrik.calendar_event y
   where y.calendar_id=x.calendar_id and y.uid=x.uid and y.recurrence_id=p_recurrence_id and y.deleted_at is null) then p_recurrence_id end)
  and exists(select 1 from jsonb_array_elements(x.attendees) t where t->>'email'=who
   and (t->>'partstat' is distinct from s) and (t->>'replied_at' is null or (t->>'replied_at')::timestamptz<stamp)) loop
  n:=e;
  n.attendees:=(select jsonb_agg(case when t->>'email'=who then t||jsonb_build_object('partstat',s,'rsvp',false,'replied_at',stamp) else t end order by o)
   from jsonb_array_elements(e.attendees) with ordinality a(t,o));
  perform fabrik_private.store_event(n,'replied',e,null,left(who,500),null);
  done:=done+1;
 end loop;
 return done;
end $$;
revoke all on function fabrik_private.calendar_feed_read(text), fabrik_private.calendar_feed_import(text,text,text,jsonb,text[]),
 fabrik_private.calendar_reply(text,timestamptz,text,text,text,integer,timestamptz) from public, anon, authenticated, service_role;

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
-- calendar.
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
  where cc.at>=p_from and cc.at<p_to),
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

insert into fabrik_private.schema_upgrade(id) values ('0057-calendar') on conflict (id) do nothing;
