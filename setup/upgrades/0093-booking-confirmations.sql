-- 0093-booking-confirmations
-- base: 9d08a29
-- redeploy: booking, fabrik-apps, send-later

set role fabrik_owner;
alter table fabrik_private.booking_page add column if not exists confirm_from text check (confirm_from ~ '^[a-z0-9][a-z0-9_-]{0,39}$');
alter table fabrik_private.booking_page add column if not exists video_link text check (video_link ~ '^https://[^[:space:][:cntrl:]<>"]+$' and length(video_link)<=2000);
alter table fabrik_private.booking_page drop constraint if exists booking_page_video_link_sent;
alter table fabrik_private.booking_page add constraint booking_page_video_link_sent check (video_link is null or confirm_from is not null);
alter table fabrik_private.booking add column if not exists event_uid text check (length(event_uid) between 1 and 1000);
alter table fabrik_private.send_later add column if not exists booking_key uuid;
alter table fabrik_private.send_later add column if not exists booking_to text check (booking_to in ('visitor','owner'));
alter table fabrik_private.send_later drop constraint if exists send_later_booking_whole;
alter table fabrik_private.send_later add constraint send_later_booking_whole check ((booking_key is null)=(booking_to is null));
create unique index if not exists send_later_booking on fabrik_private.send_later(booking_key, booking_to) where booking_key is not null;
create index if not exists send_later_booking_finished on fabrik_private.send_later(finished_at) where booking_key is not null;
reset role;

create or replace function fabrik_private.booking_page_json(p fabrik_private.booking_page, p_readable uuid[]) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('page_id',p.page_id,'slug',p.slug,'title',p.title,'intro',p.intro,'location',p.location,
  'calendar',case when p.calendar_id=any(p_readable) then (select c.name from fabrik.calendar c where c.calendar_id=p.calendar_id) end,
  'calendar_id',p.calendar_id,
  'busy_calendars',coalesce((select jsonb_agg(jsonb_build_object('calendar_id',b.id,'name',case when b.id=any(p_readable) then c.name end) order by b.n)
   from unnest(p.busy_calendars) with ordinality b(id,n) left join fabrik.calendar c on c.calendar_id=b.id),'[]'::jsonb),
  'hours',p.hours,'minutes',p.minutes,'buffer_minutes',p.buffer_minutes,'notice_hours',p.notice_hours,'days_ahead',p.days_ahead,
  'tzid',p.tzid,'on',p.is_on,'kept_by',fabrik_private.actor_name(p.kept_by),'address',p.address,'confirm_from',p.confirm_from,'video_link',p.video_link,'updated_at',p.updated_at)
$$;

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
  'tzid',p.tzid,'user',who)
  ||case when p_lock and p.confirm_from is not null then jsonb_build_object('kept_by',p.kept_by,'video_link',p.video_link,
   'confirm',(select jsonb_build_object('mailbox',p.confirm_from,'from',m.address,'signature',m.signature,'signature_html',m.signature_html)
    from (select 1) one left join fabrik_private.mailbox m on m.name=p.confirm_from)) else '{}'::jsonb end;
end $$;

create or replace function fabrik_private.send_later_wake() returns boolean
language plpgsql volatile set search_path=pg_catalog as $$
declare address text; secret text; called boolean:=false;
begin
 select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
 select decrypted_secret into secret from vault.decrypted_secrets where name='fabrik_jobs_secret';
 if address is null or secret is null then
  raise warning 'The project address or the jobs secret is missing from Vault: run schedule.sql';
 else
  perform net.http_post(url:=address||'/functions/v1/send-later', body:='{}'::jsonb,
   headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret), timeout_milliseconds:=150000);
  called:=true;
 end if;
 return called;
end $$;

create or replace function fabrik_private.send_later_dispatch() returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare i uuid; late integer:=0; stopped integer:=0; called boolean:=false; t timestamptz:=clock_timestamp();
begin
 for i in select send_id from fabrik_private.send_later where state='waiting' and run_at<=t-interval '1 hour' order by run_at limit 200 for update skip locked loop
  perform fabrik_private.send_later_close(i,'late','fabrik did not send it within an hour of its time.');
  late:=late+1;
 end loop;
 for i in select send_id from fabrik_private.send_later where state='sending' and started_at<=t-interval '10 minutes' order by started_at limit 200 for update skip locked loop
  perform fabrik_private.send_later_close(i,'stopped','fabrik stopped while it was sending it.');
  stopped:=stopped+1;
 end loop;
 if exists(select 1 from fabrik_private.send_later where state='waiting' and run_at<=t and run_at>t-interval '1 hour') then
  called:=fabrik_private.send_later_wake();
 end if;
 delete from fabrik_private.send_later where send_id in (select o.send_id from fabrik_private.send_later o
  where o.booking_key is not null and o.finished_at<t-interval '30 days' order by o.finished_at limit 200 for update skip locked);
 return jsonb_build_object('late',late,'stopped',stopped,'called',called);
end $$;

create or replace function fabrik_private.booking_queue(p_page uuid, p_key uuid, p_emails jsonb) returns integer
language plpgsql volatile set search_path=pg_catalog as $$
declare p fabrik_private.booking_page; k text; e jsonb; bad text; n integer:=0; added integer;
begin
 select * into p from fabrik_private.booking_page where page_id=p_page;
 if p.confirm_from is null then raise exception 'The booking page sends no email' using errcode='22023'; end if;
 foreach k in array array['visitor','owner'] loop
  e:=p_emails->k;
  bad:=case when e->>'mailbox' is distinct from p.confirm_from then 'The email is not from the page''s mailbox' else fabrik_private.send_later_refusal(e) end;
  if bad is not null then raise exception '%',bad using errcode='22023'; end if;
  insert into fabrik_private.send_later(kind,approved_by,approved_at,run_at,content,content_sha256,state,booking_key,booking_to)
  values('email',p.kept_by,clock_timestamp(),clock_timestamp(),e,fabrik_private.send_later_sha256(e),'waiting',p_key,k)
  on conflict (booking_key,booking_to) where booking_key is not null do nothing;
  get diagnostics added=row_count; n:=n+added;
 end loop;
 begin
  if n>0 then perform fabrik_private.send_later_wake(); end if;
 exception when others then raise warning 'fabrik could not start sending at once, so the schedule sends it: %',sqlerrm;
 end;
 return n;
end $$;

create or replace function fabrik_private.send_later_task(s fabrik_private.send_later) returns uuid
language plpgsql volatile set search_path=pg_catalog as $$
declare who fabrik.actor; saved jsonb; claims text:=current_setting('request.jwt.claims',true); post boolean:=s.kind='post'; booking boolean:=s.booking_key is not null; subject text; what text; told text; checks boolean;
begin
 if not fabrik_private.watch_administrator(s.approved_by) then return null; end if;
 select * into who from fabrik.actor where actor_id=s.approved_by;
 subject:=case when post then coalesce(nullif(btrim(left(regexp_replace(s.content->>'caption','\s+',' ','g'),80)),''),'no caption')
  else coalesce(nullif(btrim(left(s.content->>'subject',200)),''),'no subject') end;
 checks:=s.outcome in ('uncertain','stopped');
 what:=case when post then format('The post "%s" to %s was approved for %s.',subject,s.content->>'account_name',fabrik_private.send_later_when(s.run_at,s.content->>'zone'))
  when booking then format(case s.booking_to when 'visitor' then 'The email "%s" from the mailbox %s confirms a booking for %s to the visitor who made it.'
    else 'The email "%s" from the mailbox %s tells you of a booking for %s.' end||' The booking is in the calendar, with the visitor''s name and address.',
   subject,s.content->>'mailbox',fabrik_private.send_later_when((s.content->>'starts')::timestamptz,s.content->>'zone'))
  else format('The email "%s" from the mailbox %s was approved for %s.',subject,s.content->>'mailbox',fabrik_private.send_later_when(s.run_at,s.content->>'zone')) end;
 told:=case when s.outcome='partly' then 'It went, but not to everyone.'
  when checks and post then 'It may be out. Check the account first, before you post it again.'
  when checks then 'It may have gone. Check Sent first, before you send it again.'
  when post then 'It is not out. You need not check the account first.'
  else 'It did not go. You need not check Sent first.' end;
 perform set_config('request.jwt.claims',jsonb_build_object('sub',who.auth_user_id,'role','authenticated','aal','aal2')::text,true);
 execute 'set local role authenticated';
 begin
  saved:=fabrik.fabrik_add_record('administration','activity',
   (case when post and checks then 'Post may not be out: ' when post then 'Post not sent: '
    when s.outcome='partly' then 'Email not sent to everyone: ' when checks then 'Email may not have gone: ' else 'Email not sent: ' end)||subject,
   case when booking then 'An email about a booking did not go as it should.' else 'Something approved to go later did not go as approved.' end,
   jsonb_build_object('type','Task','assignee_actor_id',s.approved_by,'description',concat_ws(' ',what,told,left(s.problem,1000)),
    'completion_requirements',case when post then 'The post is out, or the person has decided it is not needed.'
     when s.booking_to='visitor' then 'The visitor has the details of their booking, or the person has decided they need no email.'
     when booking then 'The person has read the booking in the calendar.'
     else 'The email has reached its recipients, or the person has decided it is not needed.' end));
 exception when others then saved:=jsonb_build_object('refused',true,'problem',sqlerrm);
 end;
 execute 'reset role';
 perform set_config('request.jwt.claims',coalesce(claims,''),true);
 if saved->>'record_id' is null then raise warning 'fabrik could not raise the task of what was to go later: %',coalesce(saved->>'problem','no record'); end if;
 return (saved->>'record_id')::uuid;
end $$;
revoke all on function fabrik_private.booking_page_json(fabrik_private.booking_page,uuid[]), fabrik_private.booking_page_open(text,boolean),
 fabrik_private.booking_queue(uuid,uuid,jsonb), fabrik_private.send_later_wake(), fabrik_private.send_later_dispatch(),
 fabrik_private.send_later_task(fabrik_private.send_later) from public, anon, authenticated, service_role;
grant execute on function fabrik_private.booking_page_json(fabrik_private.booking_page,uuid[]) to fabrik_reader, fabrik_writer;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_send_later_list(p_send_id uuid default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; items jsonb; more boolean;
begin
 a:=fabrik_private.read_actor();
 if a.actor_kind is distinct from 'human' or a.authority_class is distinct from 'administrator' then
  raise exception 'Only an administrator lists what waits to go' using errcode='42501'; end if;
 with mine as (
  (select s.*,1 as part,s.run_at as at from fabrik_private.send_later s
    where p_send_id is null and s.approved_by=a.actor_id and s.state in ('to_approve','waiting','sending') order by s.run_at limit 21)
  union all
  (select s.*,2,s.finished_at from fabrik_private.send_later s
    where p_send_id is null and s.approved_by=a.actor_id and s.state='failed' and s.finished_at>now()-interval '7 days' order by s.finished_at desc limit 21)
  union all
  (select s.*,1,s.run_at from fabrik_private.send_later s where s.send_id=p_send_id and s.approved_by=a.actor_id)),
 numbered as (select m.*,row_number() over (order by m.part,m.at) as n from mine m)
 select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('send_id',x.send_id,'state',x.state,'run_at',x.run_at,'repeat',x.repeat,
   'approved_at',x.approved_at,'outcome',x.outcome,'problem',x.problem,'finished_at',x.finished_at,'task_id',x.task_id,'booking',x.booking_to))
   ||case when p_send_id is null then x.content-array['text','signature','signature_html','card','params','invitation']
    ||case when x.kind='post' then jsonb_build_object('caption',left(x.content->>'caption',200)) else '{}'::jsonb end else x.content end order by x.n) filter (where x.n<=20),'[]'::jsonb), count(*)>20
  into items, more from numbered x;
 return jsonb_build_object('items',items,'more',more);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_booking_page_save(p_page jsonb, p_preview boolean default false) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; old fabrik_private.booking_page; n fabrik_private.booking_page; cal fabrik.calendar; v text; k text; x jsonb; readable uuid[]; only_off boolean; box fabrik_private.mailbox; shown jsonb; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.authority_class<>'administrator' then raise exception 'Only an administrator sets up a booking page' using errcode='42501'; end if;
 if p_page is null or jsonb_typeof(p_page)<>'object' then raise exception 'Give the booking page as an object' using errcode='22023'; end if;
 select string_agg(o.key,', ') into v from jsonb_object_keys(p_page) o(key)
  where o.key not in ('page','slug','title','intro','location','calendar','busy_calendars','hours','minutes','buffer_minutes','notice_hours','days_ahead','tzid','on','confirm_from','video_link','reason');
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
 if p_page ? 'confirm_from' then
  n.confirm_from:=nullif(lower(btrim(coalesce(p_page->>'confirm_from',''))),'');
  if n.confirm_from is not null then
   select * into box from fabrik_private.mailbox where name=n.confirm_from;
   if box.name is null then raise exception 'No mailbox is named "%"',left(n.confirm_from,40) using errcode='22023'; end if;
   if box.smtp_host is null or box.address is null then
    raise exception 'The mailbox % has no sending set up, so it can''t send confirmations. Set up sending on the mail setup card first',box.name using errcode='22023'; end if;
  end if;
 end if;
 if p_page ? 'video_link' then
  n.video_link:=nullif(btrim(coalesce(p_page->>'video_link','')),'');
  if n.video_link !~ '^https://[^[:space:][:cntrl:]<>"]+$' or length(n.video_link)>2000 then
   raise exception 'video_link is a web address that starts https://' using errcode='22023'; end if;
 end if;
 if n.video_link is not null and n.confirm_from is null then
  raise exception 'A video link reaches visitors only in the confirmation email. Give confirm_from too, or clear video_link' using errcode='22023'; end if;
 if p_page ? 'on' then
  if jsonb_typeof(p_page->'on')<>'boolean' then raise exception 'on is true or false' using errcode='22023'; end if;
  n.is_on:=(p_page->>'on')::boolean;
 end if;
 if not only_off then
  if not n.calendar_id in (select fabrik_private.changeable_calendars()) then raise exception 'You don''t change the calendar this page books into, so you can only turn the page off' using errcode='42501'; end if;
  if not n.busy_calendars<@readable then raise exception 'The page checks a calendar you don''t read. Give busy_calendars again with calendars you read' using errcode='42501'; end if;
  if n.confirm_from is not null and a.actor_kind<>'human' then
   raise exception 'This page emails visitors in the name of the person who last saved it, so a person saves it' using errcode='42501'; end if;
  n.kept_by:=a.actor_id;
 end if;
 if p_preview then
  shown:=jsonb_build_object('preview',true,'before',case when old.page_id is not null then fabrik_private.booking_page_json(old,readable) end,
   'after',fabrik_private.booking_page_json(n,readable));
  if n.confirm_from is not null then
   shown:=shown||jsonb_build_object('emails',format('While this page is on, it emails anyone who books from the mailbox %s, and tells that mailbox of each booking. Nobody approves each email.',n.confirm_from)); end if;
  return shown;
 end if;
 if a.requires_human_approval then raise exception 'Every save by this actor needs a person''s approval. Show a person the preview, and they save it' using errcode='42501'; end if;
 n.updated_at:=clock_timestamp();
 insert into fabrik_private.booking_page select (n).* on conflict (page_id) do update set slug=excluded.slug,title=excluded.title,intro=excluded.intro,
  location=excluded.location,calendar_id=excluded.calendar_id,busy_calendars=excluded.busy_calendars,hours=excluded.hours,minutes=excluded.minutes,
  buffer_minutes=excluded.buffer_minutes,notice_hours=excluded.notice_hours,days_ahead=excluded.days_ahead,tzid=excluded.tzid,is_on=excluded.is_on,
  kept_by=excluded.kept_by,address=excluded.address,confirm_from=excluded.confirm_from,video_link=excluded.video_link,updated_at=excluded.updated_at;
 insert into fabrik_private.booking_page_change(page_id,earlier,actor_id,reason)
  values(n.page_id,case when old.page_id is not null then to_jsonb(old) end,a.actor_id,left(nullif(btrim(coalesce(p_page->>'reason','')),''),4000));
 return jsonb_build_object('saved',true,'page',fabrik_private.booking_page_json(n,readable));
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_booking_page_save',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_send_later_list(uuid), fabrik.fabrik_booking_page_save(jsonb,boolean) from public, anon;
grant execute on function fabrik.fabrik_send_later_list(uuid), fabrik.fabrik_booking_page_save(jsonb,boolean) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0093-booking-confirmations') on conflict (id) do nothing;
