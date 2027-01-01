-- 0092-booking-page
-- base: 1cc5098
-- redeploy: booking, fabrik-apps

set role fabrik_owner;
create table if not exists fabrik_private.booking_page (
 page_id uuid primary key default gen_random_uuid(),
 slug text not null constraint booking_page_slug unique check (slug ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'),
 title text not null check (title=btrim(title) and length(title) between 1 and 120 and title !~ '[[:cntrl:]]'),
 intro text check (length(intro) between 1 and 1000),
 location text check (length(location) between 1 and 500),
 calendar_id uuid not null references fabrik.calendar(calendar_id) on delete cascade,
 busy_calendars uuid[] not null default '{}' check (cardinality(busy_calendars)<=20),
 hours jsonb not null check (jsonb_typeof(hours)='array'),
 minutes integer not null default 30 check (minutes between 10 and 480),
 buffer_minutes integer not null default 0 check (buffer_minutes between 0 and 240),
 notice_hours integer not null default 24 check (notice_hours between 0 and 720),
 days_ahead integer not null default 28 check (days_ahead between 1 and 90),
 tzid text not null check (length(tzid) between 1 and 64),
 is_on boolean not null default false,
 kept_by uuid not null references fabrik.actor(actor_id),
 address text check (address ~ '^https://[a-z0-9.-]+(/[a-z0-9-]+)*/?$' and length(address)<=300),
 updated_at timestamptz not null default clock_timestamp()
);
create index if not exists booking_page_calendar on fabrik_private.booking_page(calendar_id);
create index if not exists booking_page_kept_by on fabrik_private.booking_page(kept_by);
create table if not exists fabrik_private.booking_page_change (
 change_id bigint generated always as identity primary key,
 page_id uuid not null references fabrik_private.booking_page(page_id) on delete cascade,
 earlier jsonb,
 actor_id uuid not null references fabrik.actor(actor_id),
 reason text check (length(reason)<=4000),
 at timestamptz not null default clock_timestamp()
);
create index if not exists booking_page_change_page on fabrik_private.booking_page_change(page_id);
create index if not exists booking_page_change_actor on fabrik_private.booking_page_change(actor_id);
create table if not exists fabrik_private.booking (
 booking_key uuid primary key,
 page_id uuid not null references fabrik_private.booking_page(page_id) on delete cascade,
 starts timestamptz not null,
 email_sha256 text not null check (email_sha256 ~ '^[0-9a-f]{64}$'),
 at timestamptz not null default clock_timestamp()
);
create index if not exists booking_page_at on fabrik_private.booking(page_id, at);
alter table fabrik_private.booking_page enable row level security;
alter table fabrik_private.booking_page_change enable row level security;
alter table fabrik_private.booking enable row level security;
revoke all on fabrik_private.booking_page, fabrik_private.booking_page_change, fabrik_private.booking from public, anon, authenticated;
grant select on fabrik_private.booking_page to fabrik_reader;
grant select, insert, update on fabrik_private.booking_page to fabrik_writer;
grant insert on fabrik_private.booking_page_change to fabrik_writer;
drop policy if exists booking_page_reader on fabrik_private.booking_page;
create policy booking_page_reader on fabrik_private.booking_page for select to fabrik_reader using (true);
drop policy if exists booking_page_writer on fabrik_private.booking_page;
create policy booking_page_writer on fabrik_private.booking_page for all to fabrik_writer using (true) with check (true);
drop policy if exists booking_page_change_writer on fabrik_private.booking_page_change;
create policy booking_page_change_writer on fabrik_private.booking_page_change for insert to fabrik_writer with check (true);
reset role;

create or replace function fabrik_private.booking_page_json(p fabrik_private.booking_page, p_readable uuid[]) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('page_id',p.page_id,'slug',p.slug,'title',p.title,'intro',p.intro,'location',p.location,
  'calendar',case when p.calendar_id=any(p_readable) then (select c.name from fabrik.calendar c where c.calendar_id=p.calendar_id) end,
  'calendar_id',p.calendar_id,
  'busy_calendars',coalesce((select jsonb_agg(jsonb_build_object('calendar_id',b.id,'name',case when b.id=any(p_readable) then c.name end) order by b.n)
   from unnest(p.busy_calendars) with ordinality b(id,n) left join fabrik.calendar c on c.calendar_id=b.id),'[]'::jsonb),
  'hours',p.hours,'minutes',p.minutes,'buffer_minutes',p.buffer_minutes,'notice_hours',p.notice_hours,'days_ahead',p.days_ahead,
  'tzid',p.tzid,'on',p.is_on,'kept_by',fabrik_private.actor_name(p.kept_by),'address',p.address,'updated_at',p.updated_at)
$$;

create or replace function fabrik_private.booking_hours(p jsonb) returns jsonb
language plpgsql immutable set search_path=pg_catalog as $$
declare h jsonb; kept jsonb:='[]'; days jsonb;
begin
 if p is null or jsonb_typeof(p)<>'array' or jsonb_array_length(p) not between 1 and 21 then
  raise exception 'hours is a list of 1 to 21 entries, such as [{"days":["MO","TU"],"from":"09:00","to":"17:00"}]' using errcode='22023'; end if;
 for h in select value from jsonb_array_elements(p) loop
  if jsonb_typeof(h)<>'object' or jsonb_typeof(h->'days') is distinct from 'array' or jsonb_array_length(h->'days')=0
   or exists(select 1 from jsonb_array_elements(h->'days') d where d#>>'{}' is null or d#>>'{}' not in ('MO','TU','WE','TH','FR','SA','SU')) then
   raise exception 'Each entry of hours names its days as MO, TU, WE, TH, FR, SA or SU' using errcode='22023'; end if;
  if coalesce(h->>'from','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' or coalesce(h->>'to','') !~ '^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$' or (h->>'from') collate "C">=(h->>'to') collate "C" then
   raise exception 'Each entry of hours has from and to as HH:MM, with from before to' using errcode='22023'; end if;
  select jsonb_agg(distinct d) into days from jsonb_array_elements(h->'days') d;
  kept:=kept||jsonb_build_array(jsonb_build_object('days',days,'from',h->>'from','to',h->>'to'));
 end loop;
 return kept;
end $$;

create or replace function fabrik_private.booking_page_open(p_slug text, p_lock boolean) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare p fabrik_private.booking_page; who uuid; ids uuid[];
begin
 select * into p from fabrik_private.booking_page where slug=p_slug and is_on;
 if p.page_id is null then return null; end if;
 ids:=array(select distinct x from unnest(p.busy_calendars||p.calendar_id) x);
 if p_lock then
  perform 1 from fabrik.calendar where calendar_id=any(ids) order by calendar_id for update;
  select * into p from fabrik_private.booking_page where page_id=p.page_id and is_on and slug=p_slug and updated_at=p.updated_at;
  if p.page_id is null then return null; end if;
 end if;
 select a.auth_user_id into who from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id and h.enabled and h.actor_kind='human'
  where a.actor_id=p.kept_by and a.enabled and not a.requires_human_approval and a.authority_class='administrator';
 if who is null then return null; end if;
 return jsonb_build_object('page_id',p.page_id,'slug',p.slug,'title',p.title,'intro',p.intro,'location',p.location,'calendar_id',p.calendar_id,
  'calendars',to_jsonb(ids),'hours',p.hours,'minutes',p.minutes,'buffer_minutes',p.buffer_minutes,'notice_hours',p.notice_hours,'days_ahead',p.days_ahead,
  'tzid',p.tzid,'user',who);
end $$;

create or replace function fabrik_private.booking_claim(p_page uuid, p_key uuid, p_start timestamptz, p_email_sha256 text) returns text
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare b fabrik_private.booking;
begin
 select * into b from fabrik_private.booking where booking_key=p_key;
 if b.booking_key is not null then
  return case when b.page_id=p_page and b.starts=p_start and b.email_sha256=p_email_sha256 then 'kept' else 'refused' end;
 end if;
 delete from fabrik_private.booking where booking_key in (select o.booking_key from fabrik_private.booking o
  where o.page_id=p_page and o.at<clock_timestamp()-interval '30 days' order by o.at limit 100);
 if (select count(*) from fabrik_private.booking o where o.page_id=p_page and o.at>clock_timestamp()-interval '24 hours')>=50
  or (select count(*) from fabrik_private.booking o where o.page_id=p_page and o.at>clock_timestamp()-interval '24 hours' and o.email_sha256=p_email_sha256)>=3 then
  return 'full'; end if;
 insert into fabrik_private.booking(booking_key,page_id,starts,email_sha256) values(p_key,p_page,p_start,p_email_sha256);
 return 'claimed';
end $$;
revoke all on function fabrik_private.booking_page_json(fabrik_private.booking_page,uuid[]), fabrik_private.booking_hours(jsonb),
 fabrik_private.booking_page_open(text,boolean), fabrik_private.booking_claim(uuid,uuid,timestamptz,text) from public, anon, authenticated, service_role;
grant execute on function fabrik_private.booking_page_json(fabrik_private.booking_page,uuid[]) to fabrik_reader, fabrik_writer;
grant execute on function fabrik_private.booking_hours(jsonb) to fabrik_writer;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_booking_pages() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; readable uuid[];
begin
 a:=fabrik_private.read_actor();
 if a.authority_class<>'administrator' then raise exception 'Only an administrator reads the booking pages' using errcode='42501'; end if;
 readable:=array(select fabrik_private.readable_calendars());
 return jsonb_build_object('items',coalesce((select jsonb_agg(fabrik_private.booking_page_json(p,readable) order by p.slug) from fabrik_private.booking_page p),'[]'::jsonb));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_booking_page_save(p_page jsonb, p_preview boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; old fabrik_private.booking_page; n fabrik_private.booking_page; cal fabrik.calendar; v text; k text; x jsonb; readable uuid[]; only_off boolean; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.authority_class<>'administrator' then raise exception 'Only an administrator sets up a booking page' using errcode='42501'; end if;
 if p_page is null or jsonb_typeof(p_page)<>'object' then raise exception 'Give the booking page as an object' using errcode='22023'; end if;
 select string_agg(o.key,', ') into v from jsonb_object_keys(p_page) o(key)
  where o.key not in ('page','slug','title','intro','location','calendar','busy_calendars','hours','minutes','buffer_minutes','notice_hours','days_ahead','tzid','on','reason');
 if v is not null then raise exception 'A booking page has no %',v using errcode='22023'; end if;
 readable:=array(select fabrik_private.readable_calendars());
 if p_page ? 'page' then
  select * into old from fabrik_private.booking_page where slug=lower(btrim(p_page->>'page')) or page_id::text=lower(btrim(p_page->>'page')) for update;
  if old.page_id is null then raise exception 'No booking page is called "%"',left(coalesce(p_page->>'page',''),60) using errcode='22023'; end if;
  n:=old;
 else
  n.page_id:=gen_random_uuid(); n.minutes:=30; n.buffer_minutes:=0; n.notice_hours:=24; n.days_ahead:=28; n.is_on:=false; n.busy_calendars:='{}';
  n.hours:='[{"days":["MO","TU","WE","TH","FR"],"from":"09:00","to":"17:00"}]';
  if not (p_page ? 'slug' and p_page ? 'title') then raise exception 'A new booking page needs its slug and its title' using errcode='22023'; end if;
 end if;
 only_off:=old.page_id is not null and p_page->'on'='false'::jsonb and p_page-'page'-'on'-'reason'='{}'::jsonb;
 if p_page ? 'slug' then
  n.slug:=lower(btrim(coalesce(p_page->>'slug','')));
  if n.slug !~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$' then raise exception 'A slug holds up to 40 lower-case letters, digits and hyphens, such as intro-call' using errcode='22023'; end if;
  if exists(select 1 from fabrik_private.booking_page o where o.slug=n.slug and o.page_id<>n.page_id) then
   raise exception 'Another booking page is called "%" already',n.slug using errcode='22023'; end if;
  if n.slug is distinct from old.slug then n.address:=null; end if;
 end if;
 if p_page ? 'title' then
  n.title:=btrim(coalesce(p_page->>'title',''));
  if length(n.title) not between 1 and 120 or n.title ~ '[[:cntrl:]]' then raise exception 'A title holds 1 to 120 characters, on one line' using errcode='22023'; end if;
 end if;
 if p_page ? 'intro' then
  n.intro:=nullif(btrim(coalesce(p_page->>'intro','')),'');
  if length(n.intro)>1000 then raise exception 'The introduction holds up to 1000 characters' using errcode='22023'; end if;
 end if;
 if p_page ? 'location' then
  n.location:=nullif(btrim(coalesce(p_page->>'location','')),'');
  if length(n.location)>500 then raise exception 'The location holds up to 500 characters' using errcode='22023'; end if;
 end if;
 if p_page ? 'calendar' or old.page_id is null then
  cal:=fabrik_private.calendar_named(p_page->>'calendar',true); n.calendar_id:=cal.calendar_id;
  if old.page_id is null then n.tzid:=cal.tzid; end if;
 end if;
 if p_page ? 'busy_calendars' then
  if jsonb_typeof(p_page->'busy_calendars')<>'array' or jsonb_array_length(p_page->'busy_calendars')>20 then
   raise exception 'busy_calendars is a list of up to 20 calendars, by name or calendar_id' using errcode='22023'; end if;
  n.busy_calendars:='{}';
  for v in select e#>>'{}' from jsonb_array_elements(p_page->'busy_calendars') e loop
   if nullif(btrim(coalesce(v,'')),'') is null then raise exception 'busy_calendars names each calendar' using errcode='22023'; end if;
   cal:=fabrik_private.calendar_named(v,false);
   if not cal.calendar_id=any(n.busy_calendars) then n.busy_calendars:=n.busy_calendars||cal.calendar_id; end if;
  end loop;
 end if;
 if p_page ? 'hours' then n.hours:=fabrik_private.booking_hours(p_page->'hours'); end if;
 foreach k in array array['minutes','buffer_minutes','notice_hours','days_ahead'] loop
  if p_page ? k then
   x:=p_page->k;
   if jsonb_typeof(x)<>'number' or x::text !~ '^[0-9]{1,4}$' or not (case k when 'minutes' then x::text::integer between 10 and 480
     when 'buffer_minutes' then x::text::integer between 0 and 240 when 'notice_hours' then x::text::integer between 0 and 720 else x::text::integer between 1 and 90 end) then
    raise exception '% is a whole number from %',k,case k when 'minutes' then '10 to 480' when 'buffer_minutes' then '0 to 240' when 'notice_hours' then '0 to 720' else '1 to 90' end using errcode='22023';
   end if;
   case k when 'minutes' then n.minutes:=x::text::integer; when 'buffer_minutes' then n.buffer_minutes:=x::text::integer;
    when 'notice_hours' then n.notice_hours:=x::text::integer; else n.days_ahead:=x::text::integer; end case;
  end if;
 end loop;
 if p_page ? 'tzid' then
  n.tzid:=btrim(coalesce(p_page->>'tzid',''));
  if not fabrik_private.known_zone(n.tzid) then raise exception 'tzid is a time zone''s name, such as Europe/London' using errcode='22023'; end if;
 end if;
 if p_page ? 'on' then
  if jsonb_typeof(p_page->'on')<>'boolean' then raise exception 'on is true or false' using errcode='22023'; end if;
  n.is_on:=(p_page->>'on')::boolean;
 end if;
 if not only_off then
  if not n.calendar_id in (select fabrik_private.changeable_calendars()) then raise exception 'You don''t change the calendar this page books into, so you can only turn the page off' using errcode='42501'; end if;
  if not n.busy_calendars<@readable then raise exception 'The page checks a calendar you don''t read. Give busy_calendars again with calendars you read' using errcode='42501'; end if;
  n.kept_by:=a.actor_id;
 end if;
 if p_preview then
  return jsonb_build_object('preview',true,'before',case when old.page_id is not null then fabrik_private.booking_page_json(old,readable) end,
   'after',fabrik_private.booking_page_json(n,readable));
 end if;
 if a.requires_human_approval then raise exception 'Every save by this actor needs a person''s approval. Show a person the preview, and they save it' using errcode='42501'; end if;
 n.updated_at:=clock_timestamp();
 insert into fabrik_private.booking_page select (n).* on conflict (page_id) do update set slug=excluded.slug,title=excluded.title,intro=excluded.intro,
  location=excluded.location,calendar_id=excluded.calendar_id,busy_calendars=excluded.busy_calendars,hours=excluded.hours,minutes=excluded.minutes,
  buffer_minutes=excluded.buffer_minutes,notice_hours=excluded.notice_hours,days_ahead=excluded.days_ahead,tzid=excluded.tzid,is_on=excluded.is_on,
  kept_by=excluded.kept_by,address=excluded.address,updated_at=excluded.updated_at;
 insert into fabrik_private.booking_page_change(page_id,earlier,actor_id,reason)
  values(n.page_id,case when old.page_id is not null then to_jsonb(old) end,a.actor_id,left(nullif(btrim(coalesce(p_page->>'reason','')),''),4000));
 return jsonb_build_object('saved',true,'page',fabrik_private.booking_page_json(n,readable));
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_booking_page_save',m,null,null,null);
end $$;

create or replace function fabrik.fabrik_booking_page_address(p_slug text, p_address text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.authority_class<>'administrator' or a.requires_human_approval then raise exception 'Only an administrator sets a booking page''s address' using errcode='42501'; end if;
 if p_address is null or p_address !~ '^https://[a-z0-9.-]+(/[a-z0-9-]+)*/?$' or length(p_address)>300 then
  raise exception 'The address is the page''s own, such as https://book.example.com/intro-call/' using errcode='22023'; end if;
 update fabrik_private.booking_page set address=p_address where slug=p_slug;
 if not found then raise exception 'No booking page is called "%"',left(coalesce(p_slug,''),60) using errcode='22023'; end if;
 return jsonb_build_object('saved',true,'slug',p_slug,'address',p_address);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_booking_pages(), fabrik.fabrik_booking_page_save(jsonb,boolean), fabrik.fabrik_booking_page_address(text,text) from public, anon, authenticated;
grant execute on function fabrik.fabrik_booking_pages(), fabrik.fabrik_booking_page_save(jsonb,boolean), fabrik.fabrik_booking_page_address(text,text) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0092-booking-page') on conflict (id) do nothing;
