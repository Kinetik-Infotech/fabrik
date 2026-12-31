-- 0088-repeat-only
-- base: 92c3671
-- redeploy: source-watch, source-pull, fabrik-apps

set role fabrik_owner;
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
reset role;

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
reset role;
revoke create on schema fabrik from fabrik_writer;

insert into fabrik_private.schema_upgrade(id) values ('0088-repeat-only') on conflict (id) do nothing;
