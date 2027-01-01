-- 0090-repeat-only
-- base: 79dac8b
-- redeploy: source-watch, source-pull, fabrik-apps, calendar-feed, slack-events

create or replace function fabrik_private.feed_kept(p_source text) returns boolean
language sql stable security definer set search_path=pg_catalog as $$
 select p_source is not null and exists(select 1 from fabrik_private.calendar_feed f where f.source=p_source)
$$;

set role fabrik_owner;

create or replace function fabrik_private.delete_scope(p_scope uuid, p_executor uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s fabrik.scope; n bigint; k bigint; g jsonb; logins text; calendars text;
begin
 select * into s from fabrik.scope where scope_id=p_scope for update;
 select count(*), count(*) filter (where deleted_at is not null) into n, k from fabrik.record where scope_id=p_scope;
 if n>0 then
  raise exception 'The scope % holds % records, % of them deleted; a scope is deleted only when it holds none',s.display_name,n,k using errcode='23503';
 end if;
 select string_agg(l.service||' ('||l.username||')',', ' order by lower(l.service),lower(l.username)) into logins
  from fabrik_private.shared_login l where l.scope_id=p_scope;
 if logins is not null then
  raise exception 'The scope % holds the shared logins %; an administrator removes them on the Login card before the scope is deleted',s.display_name,logins using errcode='23503';
 end if;
 select string_agg(c.name,', ' order by lower(c.name)) into calendars from fabrik.calendar c
 where c.scope_id=p_scope and exists(select 1 from fabrik.calendar_event e where e.calendar_id=c.calendar_id);
 if calendars is not null then
  raise exception 'The scope % holds the calendar %, which has events; a scope is deleted only when it holds none',s.display_name,calendars using errcode='23503';
 end if;
 select coalesce(jsonb_agg(jsonb_build_object('authorisation_id',z.authorisation_id,'mode',z.mode,
   'executor',fabrik_private.actor_name(z.executor_actor_id),'accountable_human',fabrik_private.actor_name(z.accountable_human_id),
   'allowed_actions',z.allowed_actions,'record_kinds',z.record_kinds,'issued_at',z.issued_at,'revoked_at',z.revoked_at) order by z.issued_at,z.authorisation_id),'[]'::jsonb)
  into g from fabrik.authorisation z where z.scope_id=p_scope;
 perform set_config('fabrik.deleting_scope',p_scope::text,true);
 insert into fabrik.scope_deletion(scope_id,code,display_name,description,grants_removed,deleted_by_actor_id,reason,is_private)
 values (s.scope_id,s.code,s.display_name,s.description,g,p_executor,p_reason,s.is_private);
 delete from fabrik_private.calendar_change h using fabrik.calendar c where c.calendar_id=h.calendar_id and c.scope_id=p_scope;
 delete from fabrik.calendar where scope_id=p_scope;
 delete from fabrik.authorisation where scope_id=p_scope;
 perform fabrik_storage.delete_scope_bucket(s.code);
 delete from fabrik.scope where scope_id=p_scope;
 perform set_config('fabrik.deleting_scope','',true);
 return jsonb_build_object('scope_id',s.scope_id,'code',s.code,'name',s.display_name,'description',s.description,
  'grants_removed',jsonb_array_length(g),'deleted_at',clock_timestamp(),
  'deleted_by',fabrik_private.actor_name(p_executor),'reason',p_reason);
end $$;
create or replace function fabrik_private.changeable_calendars() returns setof uuid
language plpgsql stable security definer set search_path=pg_catalog rows 20 as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 return query
 select c.calendar_id from fabrik.calendar c where c.scope_id is null and c.owner_actor_id=a.actor_id
 union all
 select c.calendar_id from fabrik.calendar c join fabrik.scope s on s.scope_id=c.scope_id and s.enabled
 where not fabrik_private.feed_kept(c.imported_from) and ((a.authority_class='administrator' and not s.is_private)
  or (exists(select 1 from fabrik.authorisation z where z.executor_actor_id=a.actor_id and z.scope_id=s.scope_id
   and z.mode='standing_permission' and z.revoked_at is null and z.record_id is null and not z.own_records
   and z.allowed_actions && array['create','edit'] and fabrik_private.authority_live(z.authorisation_id))
   and s.scope_id in (select g.scope_id from fabrik_private.read_grants() g where g.record_id is null and not g.own_records)));
end $$;

create or replace function fabrik_private.known_zone(p text) returns boolean
language plpgsql stable set search_path=pg_catalog as $$
begin
 if p is null or length(p)>64 or not (p in ('UTC','GMT') or p ~ '^([A-Z][A-Za-z_-]*(/[A-Za-z_-]+){1,2}|Etc/GMT([+]([0-9]|1[0-2])|-([0-9]|1[0-4])))$') then return false; end if;
 perform now() at time zone p;
 return true;
exception when others then return false;
end $$;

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
 o.attendees:=fabrik_private.answers_kept(o,was,null);
 o.sequence:=was.sequence+1; o.last_modified:=clock_timestamp();
 return o;
end $$;

create or replace function fabrik_private.move_occurrences(series fabrik.calendar_event, n fabrik.calendar_event, p_actor uuid, p_by text, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare r record; was fabrik.calendar_event; o fabrik.calendar_event; live boolean; off boolean; moved integer:=0; dropped integer:=0;
 ends timestamptz; asked boolean:=false; gone fabrik.calendar_event; given boolean;
begin
 for r in select x.event_id from (select q.event_id,q.recurrence_id as old_id,fabrik_private.moved_start(q.recurrence_id,series,n) as new_id from fabrik.calendar_event q
   where q.calendar_id=series.calendar_id and q.uid=series.uid and q.recurrence_id is not null and (p_by is null or fabrik_private.person_changed(q.event_id))) x
  order by x.new_id>x.old_id desc,extract(epoch from x.old_id)*case when x.new_id>x.old_id then -1 else 1 end loop
  if not asked then ends:=fabrik_private.rule_ends(n); asked:=true; end if;
  select * into was from fabrik.calendar_event q where q.event_id=r.event_id;
  o:=fabrik_private.moved_occurrence(was,series,n);
  live:=was.deleted_at is null;
  given:=fabrik_private.rule_gives(n,(o.recurrence_id at time zone n.tzid)::date);
  off:=(n.rrule is null and cardinality(n.rdate)=0) or o.recurrence_id=any(n.exdate) or (not o.recurrence_id=n.dtstart and not o.recurrence_id=any(n.rdate) and (o.recurrence_id<n.dtstart
   or coalesce(o.recurrence_id>ends,false) or not coalesce(given,true)
   or (given is not null and not ((o.recurrence_id at time zone n.tzid)::time=(n.dtstart at time zone n.tzid)::time
    or ((o.recurrence_id at time zone n.tzid)::date+(n.dtstart at time zone n.tzid)::time) at time zone n.tzid=o.recurrence_id))));
  if (not off or not live) and o.recurrence_id=was.recurrence_id and (n.dtstart,n.tzid,n.all_day) is not distinct from (series.dtstart,series.tzid,series.all_day) then continue; end if;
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

create or replace function fabrik_private.event_holds(e fabrik.calendar_event, p_words text[]) returns boolean
language sql immutable set search_path=pg_catalog as $$
 select not exists(select 1 from unnest(p_words) w
  where strpos(lower(concat_ws(' ',(e).summary,(e).location,(e).description,(e).attendees::text,(e).organizer::text)),w)=0)
$$;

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
  n.dtstart:=fabrik_private.event_instant(to_char(base.dtstart at time zone base.tzid,'YYYY-MM-DD'),n.tzid,true,'dtstart');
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
  if n.all_day and n.dtend is not null and n.dtend<=n.dtstart then
   n.dtend:=((n.dtstart at time zone n.tzid)::date+1)::timestamp at time zone n.tzid; end if;
 elsif base.dtend is not null and n.dtend is not null then
  if n.all_day and not was_day then
   n.dtend:=((n.dtstart at time zone n.tzid)::date+greatest(1,((base.dtend at time zone n.tzid)-interval '1 second')::date-(base.dtstart at time zone n.tzid)::date+1))::timestamp at time zone n.tzid;
  elsif n.all_day then
   n.dtend:=((n.dtstart at time zone n.tzid)::date+((base.dtend at time zone base.tzid)::date-(base.dtstart at time zone base.tzid)::date))::timestamp at time zone n.tzid;
  elsif was_day and p ? 'dtstart' then n.dtend:=null;
  elsif moved then n.dtend:=n.dtstart+(base.dtend-base.dtstart); end if;
 end if;
 if base.event_id is not null and n.all_day and not was_day and not p ? 'duration' and n.duration is not null then
  n.duration:=make_interval(days=>greatest(1,((base.dtstart+n.duration-interval '1 second') at time zone n.tzid)::date-(base.dtstart at time zone n.tzid)::date+1));
 elsif was_day and not n.all_day and p ? 'dtstart' and not p ? 'duration' then n.duration:=null;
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

create or replace function fabrik_private.calendar_json(c fabrik.calendar, p_changes boolean) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('calendar_id',c.calendar_id,'name',c.name,'colour',c.colour,'tzid',c.tzid,
  'scope_id',c.scope_id,'scope_name',case when c.scope_id is not null then fabrik_private.scope_name(c.scope_id) end,
  'own',c.scope_id is null,'owner_name',case when c.scope_id is null then fabrik_private.actor_name(c.owner_actor_id) end,
  'imported_from',c.imported_from,'copies_imported_at',c.copies_imported_at,'feed',fabrik_private.feed_kept(c.imported_from),'changes',p_changes,'feed_on',c.feed_token_hash is not null,
  'empty',(select e.dtstart from fabrik.calendar_event e where e.calendar_id=c.calendar_id and e.deleted_at is null order by e.dtstart limit 1) is null)
$$;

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
 if p_change and fabrik_private.feed_kept(c.imported_from) then
  raise exception 'The calendar "%" is a copy of a calendar feed, so it is changed where the feed comes from',c.name using errcode='42501';
 end if;
 if p_change and not c.calendar_id in (select fabrik_private.changeable_calendars()) then
  raise exception 'You read the calendar "%" but don''t change it',c.name using errcode='42501';
 end if;
 return c;
end $$;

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
  if e.event_id is not null and p_change and exists(select 1 from fabrik.calendar x where x.calendar_id=e.calendar_id and fabrik_private.feed_kept(x.imported_from)) then
   raise exception 'That event is in a copy of a calendar feed, so it is changed where the feed comes from' using errcode='42501';
  end if;
  if e.event_id is not null and p_change and not e.calendar_id in (select fabrik_private.changeable_calendars()) then
   raise exception 'You read that event''s calendar but don''t change it' using errcode='42501';
  end if;
 end if;
 if e.event_id is null then raise exception 'No event you read has the uid %',u using errcode='42501'; end if;
 return e;
end $$;

create or replace function fabrik_private.import_events(cal fabrik.calendar, p_events jsonb, p_preview boolean, p_actor uuid, p_by text)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare x jsonb; o fabrik.calendar_event; n fabrik.calendar_event; rid timestamptz; tz text; u text; series text[];
 added integer:=0; replaced integer:=0; kept integer:=0; refused jsonb:='[]'; zones text[]:='{}'; feed boolean:=p_by is not null; held uuid[]:='{}'; whole text[]:='{}';
begin
 if p_events is null or jsonb_typeof(p_events)<>'array' then raise exception 'Give the events as a list' using errcode='22023'; end if;
 if jsonb_array_length(p_events)>2000 then raise exception 'Import up to 2000 events at a time' using errcode='22023'; end if;
 series:=array(select btrim(e->>'uid') from jsonb_array_elements(p_events) e where nullif(e->>'recurrence_id','') is null and e->>'uid' is not null);
 for x in select value from jsonb_array_elements(p_events) loop
  begin
   if jsonb_typeof(x)<>'object' or nullif(btrim(coalesce(x->>'uid','')),'') is null then raise exception 'An event needs its uid' using errcode='22023'; end if;
   tz:=coalesce(nullif(btrim(coalesce(x->>'tzid','')),''),cal.tzid);
   if not tz=any(zones) then
    if not fabrik_private.known_zone(tz) then raise exception 'its zone % isn''t one fabrik knows',tz using errcode='22023'; end if;
    zones:=zones||tz;
   end if;
   rid:=fabrik_private.event_instant(x->>'recurrence_id',tz,false,'recurrence_id'); u:=btrim(x->>'uid');
   if rid is not null and not u=any(series) and not exists(select 1 from fabrik.calendar_event e where e.calendar_id=cal.calendar_id and e.uid=u
     and e.recurrence_id is null and e.deleted_at is null and not feed) then
    u:=u||to_char(rid at time zone 'UTC','"#"YYYYMMDD"T"HH24MISS"Z"'); rid:=null;
   end if;
   select * into o from fabrik.calendar_event e where e.calendar_id=cal.calendar_id and e.uid=u and e.recurrence_id is not distinct from rid;
   if not feed and o.event_id is not null and o.deleted_at is null and not (coalesce((x->>'sequence')::integer,0)>o.sequence
     or (coalesce((x->>'sequence')::integer,0)=o.sequence and nullif(x->>'last_modified','')::timestamptz>o.last_modified)) then
    kept:=kept+1;
   else
    n:=fabrik_private.event_from((x-'event_id'-'calendar_id')||jsonb_build_object('tzid',tz),cal,null,true);
    n.uid:=u; n.recurrence_id:=rid;
    if rid is not null then n.rrule:=null; n.rdate:='{}'; end if;
    if o.event_id is not null then
     n.event_id:=o.event_id;
     if nullif(x->>'created','') is null then n.created:=o.created; end if;
    end if;
    if feed then held:=held||n.event_id; end if;
    if feed and to_jsonb(n)-'last_modified'=to_jsonb(o)-'last_modified' then
     kept:=kept+1;
    else
     if o.event_id is null then added:=added+1; else replaced:=replaced+1; end if;
     if not p_preview then perform fabrik_private.store_event(n,'imported',o,p_actor,p_by,null); end if;
    end if;
   end if;
  exception when data_exception or integrity_constraint_violation then
   if feed and o.event_id is not null then held:=held||o.event_id; end if;
   if feed and jsonb_typeof(x)='object' and nullif(btrim(coalesce(x->>'recurrence_id','')),'') is not null and not btrim(x->>'uid')=any(whole) then
    whole:=whole||btrim(x->>'uid');
    held:=held||array(select e.event_id from fabrik.calendar_event e where e.calendar_id=cal.calendar_id
     and regexp_replace(e.uid,'#[0-9]{8}T[0-9]{6}Z$','')=btrim(x->>'uid') and (e.recurrence_id is not null or e.uid ~ '#[0-9]{8}T[0-9]{6}Z$'));
   end if;
   refused:=refused||jsonb_build_array(jsonb_build_object('uid',left(x->>'uid',500),'summary',left(x->>'summary',200),'problem',sqlerrm));
  end;
  o:=null;
 end loop;
 return jsonb_build_object('calendar_id',cal.calendar_id,'calendar',cal.name,'added',added,'replaced',replaced,'kept',kept,
  'refused',refused,'preview',p_preview)||case when feed then jsonb_build_object('held',to_jsonb(held)) else '{}'::jsonb end;
end $$;

reset role;
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_calendar_events(p_from timestamptz, p_to timestamptz, p_calendars uuid[] default null, p_words text default null)
returns jsonb language plpgsql stable security definer set search_path=pg_catalog as $$
declare cals uuid[]; words text[]; singles jsonb; series jsonb; changeable uuid[]; singles_cut boolean; series_cut boolean; most constant integer:=4000000;
begin
 perform fabrik_private.read_actor();
 if p_from is null or p_to is null or p_to<=p_from then raise exception 'A window needs a start before its end' using errcode='22023'; end if;
 if p_to-p_from>interval '400 days' then raise exception 'Ask for 400 days at most' using errcode='22023'; end if;
 cals:=array(select r from fabrik_private.readable_calendars() r where p_calendars is null or r=any(p_calendars));
 changeable:=array(select fabrik_private.changeable_calendars());
 words:=array(select lower(w) from regexp_split_to_table(btrim(coalesce(p_words,'')),'\s+') w where w<>'');
 select coalesce(jsonb_agg(fabrik_private.event_json(x.e) order by (x.e).dtstart) filter (where not x.past),'[]'::jsonb), coalesce(bool_or(x.past),false) or count(*)>=5000
  into singles, singles_cut from (select y.e, sum(octet_length((y.e)::text)) over (order by (y.e).dtstart,(y.e).event_id)>most as past from (
  select o.e from unnest(cals) c(id) cross join lateral (
   (select e from fabrik.calendar_event e where e.calendar_id=c.id and e.deleted_at is null and e.recurrence_id is null
     and e.rrule is null and cardinality(e.rdate)=0 and e.dtstart>=p_from-interval '35 days' and e.dtstart<p_to
     and coalesce(e.dtend,e.dtstart+coalesce(e.duration,interval '0')+case when e.all_day then interval '26 hours' else interval '0' end)>=p_from
     and (cardinality(words)=0 or fabrik_private.event_holds(e,words))
    order by e.dtstart limit 5000)
   union all
   (select e from fabrik.calendar_event e where e.calendar_id=c.id and e.deleted_at is null and e.recurrence_id is null
     and e.rrule is null and cardinality(e.rdate)=0 and coalesce(e.dtend-e.dtstart,e.duration)>interval '35 days'
     and e.dtstart<p_from-interval '35 days' and coalesce(e.dtend,e.dtstart+e.duration)>=p_from
     and (cardinality(words)=0 or fabrik_private.event_holds(e,words))
    order by e.dtstart limit 5000)) o
  order by (o.e).dtstart limit 5000) y) x;
 select coalesce(jsonb_agg(fabrik_private.event_json(x.e) order by (x.e).dtstart,(x.e).recurrence_id nulls first) filter (where not x.past),'[]'::jsonb), coalesce(bool_or(x.past),false) or count(*)>=5000
  into series, series_cut from (select y.e, sum(octet_length((y.e)::text)) over (order by (y.e).calendar_id,(y.e).uid,(y.e).recurrence_id nulls first)>most as past from (
  select o.e from unnest(cals) c(id) cross join lateral (
   select e from fabrik.calendar_event e where e.calendar_id=c.id and e.deleted_at is null and e.recurrence_id is null
    and (e.rrule is not null or cardinality(e.rdate)>0) and (e.dtstart<p_to or exists(select 1 from fabrik.calendar_event m where m.calendar_id=e.calendar_id
     and m.uid=e.uid and m.recurrence_id is not null and m.deleted_at is null and m.dtstart<p_to))
    and (cardinality(words)=0 or fabrik_private.event_holds(e,words) or exists(select 1 from fabrik.calendar_event v where v.calendar_id=e.calendar_id
     and v.uid=e.uid and v.recurrence_id is not null and v.deleted_at is null and fabrik_private.event_holds(v,words)))
   union all
   select v from fabrik.calendar_event s join fabrik.calendar_event v on v.calendar_id=s.calendar_id and v.uid=s.uid
    and v.recurrence_id is not null and v.deleted_at is null
   where s.calendar_id=c.id and s.recurrence_id is null and s.deleted_at is null
    and (s.rrule is not null or cardinality(s.rdate)>0) and (s.dtstart<p_to or exists(select 1 from fabrik.calendar_event m where m.calendar_id=s.calendar_id
     and m.uid=s.uid and m.recurrence_id is not null and m.deleted_at is null and m.dtstart<p_to))
    and (cardinality(words)=0 or fabrik_private.event_holds(s,words) or exists(select 1 from fabrik.calendar_event q where q.calendar_id=s.calendar_id
     and q.uid=s.uid and q.recurrence_id is not null and q.deleted_at is null and fabrik_private.event_holds(q,words)))) o
  limit 5000) y) x;
 return jsonb_build_object('from',p_from,'to',p_to,
  'calendars',coalesce((select jsonb_agg(fabrik_private.calendar_json(c,c.calendar_id=any(changeable)) order by c.scope_id is not null,lower(c.name))
   from fabrik.calendar c where c.calendar_id=any(cals)),'[]'::jsonb),
  'events',singles||series,'truncated',singles_cut or series_cut);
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
    base:=series; base.event_id:=coalesce(old.event_id,gen_random_uuid()); base.sequence:=greatest(series.sequence,coalesce(old.sequence,0));
    base.recurrence_id:=rid; base.rrule:=null; base.rdate:='{}'; base.exdate:='{}';
    base.dtstart:=rid; base.dtend:=fabrik_private.ends_after(rid,series.tzid,series);
    base.created:=clock_timestamp();
   end if;
  else
   old:=series; base:=series;
  end if;
  n:=fabrik_private.event_from(fields,cal,base,false);
  n.sequence:=base.sequence+case when old.event_id is not null or (n.dtstart,n.dtend,n.duration,n.all_day) is distinct from (base.dtstart,base.dtend,base.duration,base.all_day) then 1 else 0 end;
  if rid is not null and (n.rrule is not null or cardinality(n.rdate)>0 or cardinality(n.exdate)>0) then
   raise exception 'One occurrence doesn''t repeat: change how the event repeats, its skipped starts and its extra ones without recurrence_id' using errcode='22023';
  end if;
  if rid is null and (series.rrule is not null or cardinality(series.rdate)>0) then
   if (n.dtstart,n.tzid,n.all_day) is distinct from (series.dtstart,series.tzid,series.all_day) then
    if n.rrule is not null or cardinality(n.rdate)>0 then
     if not fields ? 'exdate' then n.exdate:=array(select fabrik_private.moved_start(d,series,n) from unnest(series.exdate) d order by 1); end if;
     if not fields ? 'rdate' then n.rdate:=array(select fabrik_private.moved_start(d,series,n) from unnest(series.rdate) d order by 1); end if;
     if not fields ? 'rrule' then n.rrule:=fabrik_private.moved_until(n.rrule,series,n); end if;
    end if;
    moving:=true;
   else
    moving:=(n.rrule,n.rdate,n.exdate) is distinct from (series.rrule,series.rdate,series.exdate);
   end if;
  end if;
  n.attendees:=fabrik_private.answers_kept(n,base,fields->'attendees');
 end if;
 if rid is null and n.rrule is null and cardinality(n.rdate)=0 then n.exdate:='{}'; end if;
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
   'before',case when old.event_id is not null and old.deleted_at is null then fabrik_private.event_json(old) end,'after',fabrik_private.event_json(n),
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
   n:=series; n.event_id:=coalesce(old.event_id,gen_random_uuid()); n.sequence:=greatest(series.sequence,old.sequence+1);
   n.recurrence_id:=rid; n.rrule:=null; n.rdate:='{}'; n.exdate:='{}';
   n.dtstart:=rid; n.dtend:=fabrik_private.ends_after(rid,series.tzid,series); n.created:=clock_timestamp();
  end if;
 else
  old:=series; n:=series; n.sequence:=series.sequence+1;
  select count(*) into others from fabrik.calendar_event x where x.calendar_id=cal.calendar_id and x.uid=series.uid
   and x.recurrence_id is not null and x.deleted_at is null and x.status<>'cancelled';
 end if;
 if old.status='cancelled' and old.deleted_at is null then raise exception 'That event is cancelled already' using errcode='22023'; end if;
 n.status:='cancelled'; n.last_modified:=clock_timestamp();
 if p_preview then
  return jsonb_build_object('preview',true,'calendar',fabrik_private.calendar_json(cal,true),
   'before',case when old.event_id is not null and old.deleted_at is null then fabrik_private.event_json(old) else fabrik_private.event_json(series) end,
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

create or replace function fabrik.fabrik_calendar_save(p_calendar jsonb, p_preview boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; old fabrik.calendar; sc fabrik.scope; v text; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if p_calendar is null or jsonb_typeof(p_calendar)<>'object' then raise exception 'Give the calendar as an object' using errcode='22023'; end if;
 if nullif(btrim(coalesce(p_calendar->>'calendar','')),'') is not null or (p_calendar ? 'calendar' and not p_calendar ? 'scope') then
  old:=fabrik_private.calendar_named(p_calendar->>'calendar',true); cal:=old;
  if nullif(btrim(coalesce(p_calendar->>'scope','')),'') is not null then
   raise exception 'A calendar stays in its scope. Give scope for a new calendar alone, without calendar' using errcode='22023'; end if;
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

create or replace function fabrik.fabrik_calendar_feed(p_calendar text, p_on boolean) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; token text; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if p_on is null then raise exception 'Say whether the feed is on or off' using errcode='22023'; end if;
 if nullif(btrim(coalesce(p_calendar,'')),'') is null then raise exception 'Name the calendar whose feed this is' using errcode='22023'; end if;
 if not p_on then
  cal:=fabrik_private.calendar_named(p_calendar,false);
  if fabrik_private.feed_kept(cal.imported_from) then
   if cal.feed_token_hash is null then
    return jsonb_build_object('calendar_id',cal.calendar_id,'name',cal.name,'feed_on',false,'token',null);
   end if;
   if a.authority_class<>'administrator' and cal.feed_by is distinct from a.actor_id then
    raise exception 'The calendar "%" is a copy of a calendar feed, so an administrator or the person who turned its own feed on turns it off',cal.name using errcode='42501';
   end if;
   update fabrik.calendar set feed_token_hash=null,feed_by=null where calendar_id=cal.calendar_id;
   insert into fabrik_private.calendar_change(calendar_id,change,actor_id) values(cal.calendar_id,'feed_off',a.actor_id);
   return jsonb_build_object('calendar_id',cal.calendar_id,'name',cal.name,'feed_on',false,'token',null);
  end if;
 end if;
 cal:=fabrik_private.calendar_named(p_calendar,true);
 if p_on then
  token:=replace(gen_random_uuid()::text,'-','')||replace(gen_random_uuid()::text,'-','');
  update fabrik.calendar set feed_token_hash=encode(sha256(convert_to(token,'UTF8')),'hex'),feed_by=a.actor_id where calendar_id=cal.calendar_id;
 elsif cal.feed_token_hash is null then
  return jsonb_build_object('calendar_id',cal.calendar_id,'name',cal.name,'feed_on',false,'token',null);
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
 elsif cal.scope_id is distinct from sc.scope_id then
  update fabrik.calendar set imported_from=null where calendar_id=cal.calendar_id;
  insert into fabrik.calendar(scope_id,name,imported_from) values(sc.scope_id,left(coalesce(nullif(btrim(p_name),''),p_source),200),p_source)
  returning * into cal;
 end if;
 got:=fabrik_private.import_events(cal,p_events,false,null,p_source);
 with removed as (
  update fabrik.calendar_event e set deleted_at=clock_timestamp() where e.calendar_id=cal.calendar_id and e.deleted_at is null
   and (e.recurrence_id is not null or e.uid ~ '#[0-9]{8}T[0-9]{6}Z$'
    or not e.uid=any(array(select btrim(x->>'uid') from jsonb_array_elements(p_events) x where nullif(x->>'recurrence_id','') is null)))
   and regexp_replace(e.uid,'#[0-9]{8}T[0-9]{6}Z$','')=any(array(select btrim(x->>'uid') from jsonb_array_elements(p_events) x))
   and not e.event_id=any(array(select h::uuid from jsonb_array_elements_text(got->'held') h)) returning e.*)
 insert into fabrik_private.calendar_event_version(event_id,calendar_id,uid,summary,change,earlier,by_whom)
 select r.event_id,r.calendar_id,r.uid,r.summary,'cancelled',to_jsonb(r)-'deleted_at',p_source from removed r;
 get diagnostics gone=row_count;
 if p_keep is not null then
  with removed as (
   update fabrik.calendar_event e set deleted_at=clock_timestamp() where e.calendar_id=cal.calendar_id and e.deleted_at is null
    and not e.uid=any(p_keep) and not regexp_replace(e.uid,'#[0-9]{8}T[0-9]{6}Z$','')=any(p_keep) returning e.*)
  insert into fabrik_private.calendar_event_version(event_id,calendar_id,uid,summary,change,earlier,by_whom)
  select r.event_id,r.calendar_id,r.uid,r.summary,'cancelled',to_jsonb(r)-'deleted_at',p_source from removed r;
  get diagnostics n=row_count;
  gone:=gone+n;
 end if;
 return (got-'held')||jsonb_build_object('removed',gone);
end $$;

create or replace function fabrik_private.feed_takes_calendar() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 with off as (update fabrik.calendar set feed_token_hash=null,feed_by=null where imported_from=new.source and feed_token_hash is not null returning calendar_id)
 insert into fabrik_private.calendar_change(calendar_id,change,actor_id) select calendar_id,'feed_off',new.changed_by from off;
 return new;
end $$;

create or replace function fabrik_private.calendar_feed_read(p_hash text) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('calendar',jsonb_build_object('calendar_id',c.calendar_id,'name',c.name,'tzid',c.tzid),
  'events',coalesce((select jsonb_agg(fabrik_private.event_json(x.e) order by (x.e).dtstart,(x.e).recurrence_id nulls first) from (
   select w.e, sum(w.size) over (order by w.single,w.away,w.whole,(w.e).uid) as total from (
    select l.e, l.size, l.single, min(l.away) over same_event as away, sum(l.size) over same_event as whole, count(*) over same_event as held from (
     select e, octet_length(e::text) as size, e.rrule is null and cardinality(e.rdate)=0 and e.recurrence_id is null as single, abs(extract(epoch from e.dtstart-now())) as away
     from fabrik.calendar_event e where e.calendar_id=c.calendar_id and e.deleted_at is null
      and (e.rrule is not null or cardinality(e.rdate)>0 or e.recurrence_id is not null or e.dtstart>=now()-interval '400 days')
     order by (e.rrule is not null or cardinality(e.rdate)>0) desc,(e.recurrence_id is not null) desc,abs(extract(epoch from e.dtstart-now())) limit 5000) l
    window same_event as (partition by (l.e).uid)) w
   where w.whole<=4000000 and w.held=(select count(*) from fabrik.calendar_event o where o.calendar_id=c.calendar_id and o.uid=(w.e).uid and o.deleted_at is null)) x where x.total<=4000000),'[]'::jsonb))
 from fabrik.calendar c join fabrik.actor b on b.actor_id=c.feed_by and b.enabled
  join fabrik.actor h on h.actor_id=b.accountable_human_id and h.enabled and h.actor_kind='human'
 where p_hash ~ '^[0-9a-f]{64}$' and c.feed_token_hash=p_hash and not fabrik_private.feed_kept(c.imported_from)
  and case when c.scope_id is null then c.owner_actor_id=b.actor_id
   else exists(select 1 from fabrik.scope s where s.scope_id=c.scope_id and s.enabled
    and ((b.authority_class='administrator' and not s.is_private)
     or (exists(select 1 from fabrik.authorisation z where z.executor_actor_id=b.actor_id and z.scope_id=s.scope_id
      and z.mode='standing_permission' and z.revoked_at is null and z.record_id is null and not z.own_records
      and z.allowed_actions && array['create','edit'] and fabrik_private.authority_live(z.authorisation_id))
      and s.scope_id in (select g.scope_id from fabrik_private.read_grants(b.actor_id) g where g.record_id is null and not g.own_records)))) end
$$;

create or replace function fabrik_private.answers_kept(n fabrik.calendar_event, was fabrik.calendar_event, p_given jsonb) returns jsonb
language sql stable set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(case
   when h.v is null or (g.partstat is not null and g.partstat is distinct from upper(h.v->>'partstat')) then t.v
   when m.moved and lower(t.v->>'email') is distinct from lower((n).organizer->>'email') then
    (t.v-'answers'-'replied_at')||jsonb_build_object('partstat','NEEDS-ACTION','rsvp',true)
   else t.v||jsonb_strip_nulls(jsonb_build_object('partstat',h.v->'partstat','replied_at',h.v->'replied_at','answers',h.v->'answers','rsvp',case when not coalesce(g.rsvp,false) then h.v->'rsvp' end)) end order by t.o),'[]'::jsonb)
 from (select ((n).dtstart,(n).dtend,(n).duration,(n).all_day,(n).rrule) is distinct from ((was).dtstart,(was).dtend,(was).duration,(was).all_day,(was).rrule) as moved) m
  cross join jsonb_array_elements((n).attendees) with ordinality t(v,o)
  left join lateral (select case when (n).recurrence_id is null then w.v else (w.v-'answers')||coalesce(w.v->'answers'->to_char((n).recurrence_id at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'{}'::jsonb) end as v
   from jsonb_array_elements((was).attendees) w(v) where lower(w.v->>'email')=lower(t.v->>'email') limit 1) h on true
  left join lateral (select upper(nullif(btrim(x.v->>'partstat'),'')) as partstat,x.v ? 'rsvp' as rsvp
   from jsonb_array_elements(case when jsonb_typeof(p_given)='array' then p_given else '[]'::jsonb end) with ordinality x(v,o) where x.o=t.o and jsonb_typeof(x.v)='object') g on true
$$;

create or replace function fabrik_private.answer_sequence(e fabrik.calendar_event) returns integer
language plpgsql stable security definer set search_path=pg_catalog as $$
declare s fabrik.calendar_event; r integer;
begin
 if e.recurrence_id is not null then
  select * into s from fabrik.calendar_event x where x.calendar_id=e.calendar_id and x.uid=e.uid and x.recurrence_id is null and x.deleted_at is null;
  if s.event_id is not null and (e.dtstart,e.dtend,e.duration,e.all_day) is not distinct from (e.recurrence_id,fabrik_private.ends_after(e.recurrence_id,s.tzid,s),s.duration,s.all_day) then
   return fabrik_private.answer_sequence(s); end if;
 end if;
 select coalesce(max(w.sequence) filter (where (w.dtstart,w.dtend,w.duration,w.all_day,w.rrule) is distinct from (e.dtstart,e.dtend,e.duration,e.all_day,e.rrule))+1,min(w.sequence),e.sequence)
 into r from fabrik_private.calendar_event_version v cross join lateral jsonb_populate_record(null::fabrik.calendar_event,v.earlier) w
 where v.event_id=e.event_id and v.earlier is not null and v.change<>'replied';
 return least(r,e.sequence);
end $$;

create or replace function fabrik_private.calendar_reply(p_uid text, p_recurrence_id timestamptz, p_email text, p_partstat text,
 p_mailbox text, p_sequence integer, p_stamp timestamptz) returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare e fabrik.calendar_event; n fabrik.calendar_event; who text:=lower(btrim(coalesce(p_email,''))); s text:=upper(btrim(coalesce(p_partstat,'')));
 done integer:=0; stamp timestamptz:=least(coalesce(p_stamp,clock_timestamp()),clock_timestamp()); one text; lone boolean; was jsonb; had jsonb; t jsonb; people jsonb; rid timestamptz;
begin
 if s not in ('ACCEPTED','DECLINED','TENTATIVE','DELEGATED','NEEDS-ACTION') or who='' then return 0; end if;
 for e in select x.* from fabrik.calendar_event x join fabrik.calendar c on c.calendar_id=x.calendar_id
  left join fabrik.calendar_event q on q.calendar_id=x.calendar_id and q.uid=x.uid and q.recurrence_id is null and q.deleted_at is null
  cross join lateral (select case when coalesce(q.all_day,x.all_day) then ((p_recurrence_id at time zone 'UTC')::date)::timestamp at time zone coalesce(q.tzid,x.tzid) else p_recurrence_id end as at) o
  where x.uid=btrim(p_uid) and x.deleted_at is null and not fabrik_private.feed_kept(c.imported_from)
   and lower(x.organizer->>'email')=lower(btrim(coalesce(p_mailbox,''))) and coalesce(p_sequence,0)>=fabrik_private.answer_sequence(x)
   and (x.recurrence_id is not distinct from o.at
    or (p_recurrence_id is null and x.status<>'cancelled')
    or (x.recurrence_id is null and (x.rrule is not null or cardinality(x.rdate)>0)
     and not exists(select 1 from fabrik.calendar_event y where y.calendar_id=x.calendar_id and y.uid=x.uid and y.recurrence_id=o.at and y.deleted_at is null)))
  order by x.event_id for update of x loop
  rid:=case when e.all_day then ((p_recurrence_id at time zone 'UTC')::date)::timestamp at time zone e.tzid else p_recurrence_id end;
  one:=to_char(rid at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"');
  lone:=p_recurrence_id is not null and e.recurrence_id is null;
  select p.v into t from jsonb_array_elements(e.attendees) p(v) where lower(p.v->>'email')=who limit 1;
  if t is null then continue; end if;
  was:=t;
  had:=case when lone then t->'answers'->one else t end;
  if (had->>'replied_at')::timestamptz>=stamp
   or (lone and (t->>'replied_at')::timestamptz>=stamp) then continue; end if;
  if lone then
   people:=coalesce(t->'answers','{}'::jsonb)||jsonb_build_object(one,jsonb_build_object('partstat',s,'replied_at',stamp));
   people:=(select jsonb_object_agg(k,v) from (select k,v from jsonb_each(people) q(k,v) order by k desc limit 100) q);
   t:=t||jsonb_build_object('answers',people);
  else
   people:=(select jsonb_object_agg(k,v) from jsonb_each(coalesce(t->'answers','{}'::jsonb)) q(k,v) where (v->>'replied_at')::timestamptz>stamp);
   t:=(t-'answers')||jsonb_build_object('partstat',s,'rsvp',false,'replied_at',stamp)||case when people is not null then jsonb_build_object('answers',people) else '{}'::jsonb end;
  end if;
  if t=was then continue; end if;
  n:=e;
  n.attendees:=(select jsonb_agg(case when lower(p.v->>'email')=who then t else p.v end order by p.o) from jsonb_array_elements(e.attendees) with ordinality p(v,o));
  if had ? 'replied_at' and had-'replied_at'=(case when lone then t->'answers'->one else t end)-'replied_at' then
   update fabrik.calendar_event set attendees=n.attendees where event_id=e.event_id;
  else
   perform fabrik_private.store_event(n,'replied',e,null,left(who,500),null);
  end if;
  done:=done+1;
 end loop;
 return done;
end $$;

create or replace function fabrik.fabrik_coming_events() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set enable_seqscan to off set enable_bitmapscan to off set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; lo timestamptz:=now(); hi timestamptz:=now()+interval '60 minutes'; cals uuid[]; changeable uuid[];
 singles jsonb; series jsonb; cut boolean; singles_cut boolean; past text;
begin
 a:=fabrik_private.read_actor();
 cals:=array(select fabrik_private.readable_calendars());
 changeable:=array(select fabrik_private.changeable_calendars());
 past:=to_char(lo-interval '2 days','YYYYMMDD');
 select coalesce(jsonb_agg(fabrik_private.event_json(y.e)-'description'-'alarms' order by (y.e).dtstart) filter (where y.size<=2000000),'[]'::jsonb), coalesce(bool_or(y.size>2000000),false) or count(*)>=200
  into singles, singles_cut from (select row(e.*)::fabrik.calendar_event as e, sum(octet_length(e::text)) over (order by e.dtstart,e.event_id) as size from (
  select e.* from unnest(cals) c cross join lateral (select x.* from fabrik.calendar_event x where x.calendar_id=c and x.dtstart>=lo and x.dtstart<hi
    and x.deleted_at is null and x.recurrence_id is null and x.rrule is null and cardinality(x.rdate)=0 and not x.all_day and x.status<>'cancelled'
   order by x.dtstart limit 200) e order by e.dtstart limit 200) e) y;
 with changed as materialized (
  select o.* from unnest(cals) c cross join lateral (select x.* from fabrik.calendar_event x where x.calendar_id=c and x.recurrence_id is not null
    and x.recurrence_id>=lo-interval '1 day' and x.recurrence_id<hi+interval '1 day' and x.deleted_at is null order by x.recurrence_id limit 2000) o
  union all
  select o.* from unnest(cals) c cross join lateral (select x.* from fabrik.calendar_event x where x.calendar_id=c and x.dtstart>=lo and x.dtstart<hi
    and x.recurrence_id is not null and x.deleted_at is null and (x.recurrence_id<lo-interval '1 day' or x.recurrence_id>=hi+interval '1 day') order by x.dtstart limit 2000) o),
 weighed as (select o.calendar_id, o.uid, sum(octet_length(o::text)) as size from changed o group by o.calendar_id, o.uid),
 repeating as (
  select e, (e.calendar_id,e.uid) in (select o.calendar_id,o.uid from changed o where o.dtstart>=lo and o.dtstart<hi) as moved
  from fabrik.calendar_event e where e.calendar_id=any(cals) and e.deleted_at is null and e.recurrence_id is null
   and (e.rrule is not null or cardinality(e.rdate)>0) and e.status<>'cancelled'
   and ((e.calendar_id,e.uid) in (select o.calendar_id,o.uid from changed o where o.dtstart>=lo and o.dtstart<hi)
    or (not e.all_day and e.dtstart<hi and (coalesce(substring(upper(e.rrule) from 'UNTIL=([0-9]{8})')>=past,true) or cardinality(e.rdate)>0)))
  order by moved desc, e.dtstart desc, e.event_id limit 1001),
 near as (
  select r.moved, case when cardinality((r.e).exdate)+cardinality((r.e).rdate)<=20 then r.e else jsonb_populate_record(r.e,jsonb_build_object(
   'exdate',array(select d from unnest((r.e).exdate) d where d>=lo-interval '2 days' and d<hi+interval '2 days'),
   'rdate',coalesce(nullif(array(select d from unnest((r.e).rdate) d where d>=lo-interval '2 days' and d<hi+interval '2 days'),'{}'),(r.e).rdate[1:1]))) end as e from repeating r),
 sized as (select n.e, row_number() over w as place, sum(octet_length((n.e)::text)+coalesce(g.size,0)) over w as size from near n
  left join weighed g on g.calendar_id=(n.e).calendar_id and g.uid=(n.e).uid
  window w as (order by n.moved desc, (n.e).dtstart desc, (n.e).event_id)),
 kept as (select s.e from sized s where s.place<=1000 and s.size<=2000000),
 dates as (
  select k.e from kept k
  union all
  select row(o.*)::fabrik.calendar_event from changed o where (o.calendar_id,o.uid) in (select (k.e).calendar_id,(k.e).uid from kept k))
 select (select count(*) from repeating)>(select count(*) from kept) or (select count(*) from changed)>=2000,
  coalesce((select jsonb_agg(fabrik_private.event_json(d.e)-'description'-'alarms') from dates d),'[]'::jsonb)
  into cut, series;
 return jsonb_build_object('from',lo,'to',hi,'events',singles||series,'truncated',cut or singles_cut,
  'calendars',coalesce((select jsonb_agg(fabrik_private.calendar_json(c,c.calendar_id=any(changeable)) order by c.scope_id is not null,lower(c.name))
   from fabrik.calendar c where c.calendar_id=any(cals)),'[]'::jsonb),
  'shown',coalesce((select jsonb_agg(jsonb_build_object('calendar_id',n.calendar_id,'uid',n.uid,'starts_at',n.starts_at))
   from fabrik_private.event_notice n where n.actor_id=a.actor_id and n.starts_at>=lo and n.starts_at<hi),'[]'::jsonb),
  'email',(select lower(u.email::text) from auth.users u where u.id=a.auth_user_id),
  'mailboxes',coalesce((select jsonb_agg(distinct lower(m.address)) from fabrik_private.mailbox m join fabrik_private.sources() s on s.source='mail_'||replace(m.name,'-','_')
    where s.scope in (select fabrik_storage.usable_buckets('read'))),'[]'::jsonb));
end $$;


create index if not exists calendar_event_long_idx on fabrik.calendar_event(calendar_id)
 where recurrence_id is null and rrule is null and coalesce(dtend-dtstart,duration)>interval '35 days';
create index if not exists calendar_event_changed_idx on fabrik.calendar_event(calendar_id,uid) where recurrence_id is not null;
grant execute on function fabrik_private.feed_kept(text) to fabrik_owner;
revoke all on function fabrik_private.feed_kept(text), fabrik_private.readable_calendars(), fabrik_private.changeable_calendars(), fabrik_private.changes_calendars_in(uuid),
 fabrik_private.known_zone(text), fabrik_private.event_instant(text,text,boolean,text), fabrik_private.ical_local(timestamptz,text,boolean),
 fabrik_private.ends_after(timestamptz,text,fabrik.calendar_event), fabrik_private.week_of(text,date), fabrik_private.rule_dates(fabrik.calendar_event,date),
 fabrik_private.rule_picks(date[],text), fabrik_private.rule_gives(fabrik.calendar_event,date), fabrik_private.rule_ends(fabrik.calendar_event), fabrik_private.moved_day(date,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.moved_start(timestamptz,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.moved_until(text,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.moved_occurrence(fabrik.calendar_event,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.move_occurrences(fabrik.calendar_event,fabrik.calendar_event,uuid,text,text),
 fabrik_private.person_changed(uuid),
 fabrik_private.event_holds(fabrik.calendar_event,text[]), fabrik_private.checked_rrule(text,boolean), fabrik_private.event_person(jsonb,boolean),
 fabrik_private.event_from(jsonb,fabrik.calendar,fabrik.calendar_event,boolean), fabrik_private.event_json(fabrik.calendar_event),
 fabrik_private.calendar_json(fabrik.calendar,boolean), fabrik_private.calendar_named(text,boolean), fabrik_private.event_named(text,text,boolean),
 fabrik_private.store_event(fabrik.calendar_event,text,fabrik.calendar_event,uuid,text,text),
 fabrik_private.import_events(fabrik.calendar,jsonb,boolean,uuid,text), fabrik_private.actor_calendar() from public, anon, authenticated;
revoke execute on function fabrik_private.feed_kept(text), fabrik_private.readable_calendars(), fabrik_private.changeable_calendars(), fabrik_private.changes_calendars_in(uuid),
 fabrik_private.known_zone(text), fabrik_private.event_instant(text,text,boolean,text), fabrik_private.ical_local(timestamptz,text,boolean),
 fabrik_private.ends_after(timestamptz,text,fabrik.calendar_event), fabrik_private.week_of(text,date), fabrik_private.rule_dates(fabrik.calendar_event,date),
 fabrik_private.rule_picks(date[],text), fabrik_private.rule_gives(fabrik.calendar_event,date), fabrik_private.rule_ends(fabrik.calendar_event), fabrik_private.moved_day(date,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.moved_start(timestamptz,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.moved_until(text,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.moved_occurrence(fabrik.calendar_event,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.person_changed(uuid),
 fabrik_private.event_holds(fabrik.calendar_event,text[]), fabrik_private.checked_rrule(text,boolean), fabrik_private.event_person(jsonb,boolean),
 fabrik_private.event_from(jsonb,fabrik.calendar,fabrik.calendar_event,boolean), fabrik_private.event_json(fabrik.calendar_event),
 fabrik_private.calendar_json(fabrik.calendar,boolean), fabrik_private.calendar_named(text,boolean), fabrik_private.event_named(text,text,boolean)
 from fabrik_reader, fabrik_writer;
grant execute on function fabrik_private.feed_kept(text), fabrik_private.readable_calendars(), fabrik_private.changeable_calendars(), fabrik_private.changes_calendars_in(uuid),
 fabrik_private.known_zone(text), fabrik_private.event_instant(text,text,boolean,text), fabrik_private.ical_local(timestamptz,text,boolean),
 fabrik_private.ends_after(timestamptz,text,fabrik.calendar_event), fabrik_private.week_of(text,date), fabrik_private.rule_dates(fabrik.calendar_event,date),
 fabrik_private.rule_picks(date[],text), fabrik_private.rule_gives(fabrik.calendar_event,date), fabrik_private.rule_ends(fabrik.calendar_event), fabrik_private.moved_day(date,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.moved_start(timestamptz,fabrik.calendar_event,fabrik.calendar_event), fabrik_private.moved_until(text,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.moved_occurrence(fabrik.calendar_event,fabrik.calendar_event,fabrik.calendar_event),
 fabrik_private.person_changed(uuid),
 fabrik_private.event_holds(fabrik.calendar_event,text[]), fabrik_private.checked_rrule(text,boolean), fabrik_private.event_person(jsonb,boolean),
 fabrik_private.event_from(jsonb,fabrik.calendar,fabrik.calendar_event,boolean), fabrik_private.event_json(fabrik.calendar_event),
 fabrik_private.calendar_json(fabrik.calendar,boolean), fabrik_private.calendar_named(text,boolean), fabrik_private.event_named(text,text,boolean)
 to fabrik_reader, fabrik_writer;
grant execute on function fabrik_private.move_occurrences(fabrik.calendar_event,fabrik.calendar_event,uuid,text,text) to fabrik_writer;
revoke all on function fabrik_private.calendar_feed_import(text,text,text,jsonb,text[]) from public, anon, authenticated, service_role;
revoke all on function fabrik_private.feed_takes_calendar() from public, anon, authenticated, service_role;
drop trigger if exists feed_takes_calendar on fabrik_private.calendar_feed;
create trigger feed_takes_calendar after insert or update of source on fabrik_private.calendar_feed
 for each row execute function fabrik_private.feed_takes_calendar();
update fabrik.calendar c set feed_token_hash=null,feed_by=null where c.feed_token_hash is not null and fabrik_private.feed_kept(c.imported_from);
update fabrik_private.calendar_feed set etag=null,last_modified=null,sha256=null;
revoke all on function fabrik_private.answers_kept(fabrik.calendar_event,fabrik.calendar_event,jsonb), fabrik_private.answer_sequence(fabrik.calendar_event),
 fabrik_private.calendar_feed_read(text),
 fabrik_private.calendar_reply(text,timestamptz,text,text,text,integer,timestamptz) from public, anon, authenticated, service_role;
grant execute on function fabrik_private.answers_kept(fabrik.calendar_event,fabrik.calendar_event,jsonb) to fabrik_writer, fabrik_owner;

create or replace function fabrik_private.keep_calendar_feed(p_label text, p_address text, p_scope text, p_by uuid) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare l text:=lower(btrim(coalesce(p_label,''))); id uuid;
begin
 if not fabrik_private.watch_administrator(p_by) then raise exception 'Only an administrator keeps a calendar feed' using errcode='42501'; end if;
 if l !~ '^[a-z][a-z0-9_]{0,39}$' then
  raise exception 'A feed''s label is lowercase letters, digits and _, at most 40, starting with a letter' using errcode='22023';
 end if;
 if coalesce(p_address,'') !~ '^https://[^[:space:]]+$' or length(p_address)>2000 then
  raise exception 'A calendar''s address starts with https://' using errcode='22023';
 end if;
 if not exists (select 1 from fabrik.scope s where s.code=p_scope and s.enabled and (s.code='systems' or s.code like 'systems\_%')) then
  raise exception 'A feed''s copies go to the systems scope or a systems_<name> scope fabrik holds, and none has the code %', p_scope using errcode='22023';
 end if;
 if exists (select 1 from fabrik_private.sources() x where x.source='calendar_'||l and x.scope<>p_scope) then
  raise exception 'The source calendar_% is in another scope: keep its feed in that scope', l using errcode='22023';
 end if;
 id:=fabrik_private.keep_watch_secret('calendar_feed_'||l, p_address, 'The private address of the calendar feed '||l||', kept from the sources card');
 insert into fabrik_private.calendar_feed(label, source, scope, secret_id, changed_by) values (l, 'calendar_'||l, p_scope, id, p_by)
 on conflict (label) do update set scope=excluded.scope, secret_id=excluded.secret_id, etag=null, last_modified=null, sha256=null,
  last_error=null, changed_by=excluded.changed_by, changed_at=clock_timestamp();
 return jsonb_build_object('label', l, 'source', 'calendar_'||l, 'scope', p_scope);
end $$;

alter table fabrik_private.event_notice drop constraint if exists event_notice_calendar_id_fkey;
alter table fabrik_private.event_notice add constraint event_notice_calendar_id_fkey
 foreign key (calendar_id) references fabrik.calendar(calendar_id) on delete cascade;

insert into fabrik_private.schema_upgrade(id) values ('0090-repeat-only') on conflict (id) do nothing;
