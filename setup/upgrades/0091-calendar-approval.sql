-- 0091-calendar-approval
-- base: 0a88032
-- redeploy: none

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
 if a.requires_human_approval then raise exception 'Every save by this actor needs a person''s approval. Show a person the preview, and they save it' using errcode='42501'; end if;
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
 if a.requires_human_approval then raise exception 'Every save by this actor needs a person''s approval. Show a person the preview, and they save it' using errcode='42501'; end if;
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

create or replace function fabrik.fabrik_events_import(p_calendar text, p_events jsonb, p_preview boolean default false, p_first boolean default false)
returns jsonb language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; cal fabrik.calendar; result jsonb; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 cal:=fabrik_private.calendar_named(p_calendar,true);
 if p_preview is not true and a.requires_human_approval then raise exception 'Every save by this actor needs a person''s approval. Show a person the preview, and they save it' using errcode='42501'; end if;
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
 if a.requires_human_approval then raise exception 'Every save by this actor needs a person''s approval. Show a person the preview, and they save it' using errcode='42501'; end if;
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
 if p_on and a.requires_human_approval then raise exception 'Every save by this actor needs a person''s approval. A person turns the feed on' using errcode='42501'; end if;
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
 from fabrik.calendar c join fabrik.actor b on b.actor_id=c.feed_by and b.enabled and not b.requires_human_approval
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

insert into fabrik_private.schema_upgrade(id) values ('0091-calendar-approval') on conflict (id) do nothing;
