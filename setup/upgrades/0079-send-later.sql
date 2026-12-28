-- 0079-send-later
-- base: 63dbbfd
-- redeploy: fabrik-apps, send-later

set role fabrik_owner;
create table if not exists fabrik_private.send_later (
 send_id uuid primary key default gen_random_uuid(),
 kind text not null constraint send_later_kind check (kind in ('email')),
 approved_by uuid not null references fabrik.actor(actor_id),
 approved_at timestamptz,
 run_at timestamptz not null,
 repeat text not null default 'once' check (repeat in ('once','daily','weekly','monthly')),
 month_day integer check (month_day between 1 and 31),
 content jsonb not null check (jsonb_typeof(content)='object'),
 content_sha256 text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
 state text not null check (state in ('to_approve','waiting','sending','sent','failed','cancelled')),
 outcome text,
 problem text,
 started_at timestamptz,
 finished_at timestamptz,
 task_id uuid,
 constraint send_later_approved check (approved_at is not null or state in ('to_approve','cancelled'))
);
create index if not exists send_later_due on fabrik_private.send_later(run_at) where state='waiting';
create index if not exists send_later_started on fabrik_private.send_later(started_at) where state='sending';
create index if not exists send_later_open on fabrik_private.send_later(approved_by, run_at) where state in ('to_approve','waiting','sending');
create index if not exists send_later_failed on fabrik_private.send_later(approved_by, finished_at) where state='failed';
create unique index if not exists send_later_once on fabrik_private.send_later(approved_by, run_at, repeat, content_sha256) where state='waiting';
alter table fabrik_private.send_later enable row level security;
revoke all on fabrik_private.send_later from public, anon, authenticated;
grant select on fabrik_private.send_later to fabrik_reader;
grant select, insert, update on fabrik_private.send_later to fabrik_writer;
drop policy if exists send_later_reader on fabrik_private.send_later;
create policy send_later_reader on fabrik_private.send_later for select to fabrik_reader using (true);
drop policy if exists send_later_writer on fabrik_private.send_later;
create policy send_later_writer on fabrik_private.send_later for all to fabrik_writer using (true) with check (true);

create or replace function fabrik_private.send_later_sha256(p_content jsonb) returns text
language sql stable set search_path=pg_catalog as $$
 select encode(sha256(convert_to(p_content::text,'UTF8')),'hex')
$$;

create or replace function fabrik_private.send_later_when(p_run_at timestamptz, p_zone text) returns text
language sql stable set search_path=pg_catalog as $$
 select to_char(p_run_at at time zone p_zone,'FMDay FMDD FMMonth YYYY, HH24:MI')||' ('||p_zone||')'
$$;
reset role;
revoke all on function fabrik_private.send_later_sha256(jsonb), fabrik_private.send_later_when(timestamptz,text) from public, anon, authenticated;
grant execute on function fabrik_private.send_later_sha256(jsonb), fabrik_private.send_later_when(timestamptz,text) to fabrik_writer;

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.send_later_refusal(p_content jsonb) returns text
language plpgsql stable set search_path=pg_catalog as $$
declare m fabrik_private.mailbox; n integer:=0; k text; x text;
begin
 if jsonb_typeof(p_content) is distinct from 'object' or p_content->>'kind' is distinct from 'email' then return 'Give what to send as an email, in p_content'; end if;
 select * into m from fabrik_private.mailbox where name=p_content->>'mailbox';
 if m.name is null then return format('No mailbox is named "%s"',left(coalesce(p_content->>'mailbox',''),40)); end if;
 if m.smtp_host is null then return format('The mailbox %s has no SMTP host, so it does not send',m.name); end if;
 if lower(coalesce(m.address,'')) is distinct from lower(coalesce(p_content->>'from','')) then
  return format('The mailbox %s no longer sends from %s',m.name,left(coalesce(p_content->>'from',''),320));
 end if;
 foreach k in array array['to','cc','bcc'] loop
  if jsonb_typeof(p_content->k) is distinct from 'array' then return format('Give the recipients as a list, in %s',k); end if;
  for x in select e from jsonb_array_elements_text(p_content->k) e loop
   n:=n+1;
   if length(x)>600 or x !~ '^([^\r\n<>,;"]{0,200}<[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+>|[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+)$' then
    return format('%s is not one email address',left(x,80));
   end if;
  end loop;
 end loop;
 if n<1 or n>50 then return 'An email goes to 1 to 50 recipients'; end if;
 if jsonb_typeof(p_content->'subject') is distinct from 'string' or length(p_content->>'subject')>998 or p_content->>'subject' ~ '[[:cntrl:]]' then
  return 'Give the subject as one line of at most 998 characters'; end if;
 if jsonb_typeof(p_content->'text') is distinct from 'string' or length(p_content->>'text')>200000 then return 'Give the text, at most 200,000 characters'; end if;
 if length(p_content->>'signature')>2000 or length(p_content->>'signature_html')>50000 then return 'The signature is too long'; end if;
 return null;
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.send_later_refusal(jsonb) from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_send_later(p_content jsonb, p_run_at timestamptz, p_repeat text default 'once', p_replaces uuid default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; s fabrik_private.send_later; sha text; bad text; m text; c text; d integer;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then raise exception 'Only an administrator sends something later' using errcode='42501'; end if;
 if coalesce(p_repeat,'') not in ('once','daily','weekly','monthly') then raise exception 'It goes once, daily, weekly or monthly, as p_repeat' using errcode='22023'; end if;
 if p_run_at is null or p_run_at<=clock_timestamp() then raise exception 'That time has passed. Choose a later one' using errcode='22023'; end if;
 if p_run_at>clock_timestamp()+interval '60 days' then raise exception 'The time is at most 60 days ahead' using errcode='22023'; end if;
 bad:=fabrik_private.send_later_refusal(p_content);
 if bad is not null then raise exception '%',bad using errcode='22023'; end if;
 begin
  if nullif(p_content->>'zone','') is null then raise exception 'none' using errcode='22023'; end if;
  perform now() at time zone (p_content->>'zone');
 exception when others then raise exception 'Give the time zone, such as Europe/London' using errcode='22023';
 end;
 sha:=fabrik_private.send_later_sha256(p_content);
 if p_replaces is not null then
  select * into s from fabrik_private.send_later where send_id=p_replaces and approved_by=a.actor_id for update;
  if s.send_id is null then raise exception 'You have nothing waiting to go with that id' using errcode='22023'; end if;
  if s.state in ('sending','sent') then raise exception 'It has already gone, so it is not changed' using errcode='22023'; end if;
  if s.repeat='monthly' and p_repeat='monthly' and s.run_at=p_run_at then d:=s.month_day; end if;
  if s.state in ('to_approve','waiting') then
   update fabrik_private.send_later set state='cancelled',outcome='replaced',finished_at=clock_timestamp() where send_id=s.send_id;
  end if;
 end if;
 insert into fabrik_private.send_later(kind,approved_by,approved_at,run_at,repeat,month_day,content,content_sha256,state)
 values(p_content->>'kind',a.actor_id,clock_timestamp(),p_run_at,p_repeat,d,p_content,sha,'waiting')
 on conflict (approved_by,run_at,repeat,content_sha256) where state='waiting' do nothing;
 select * into strict s from fabrik_private.send_later where approved_by=a.actor_id and run_at=p_run_at and repeat=p_repeat and content_sha256=sha and state='waiting';
 return jsonb_build_object('send_id',s.send_id,'state',s.state,'run_at',s.run_at,'repeat',s.repeat);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_send_later',m,null,null,null);
end $$;

create or replace function fabrik.fabrik_send_later_cancel(p_send_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; s fabrik_private.send_later; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then raise exception 'Only an administrator cancels something waiting to go' using errcode='42501'; end if;
 select * into s from fabrik_private.send_later where send_id=p_send_id and approved_by=a.actor_id for update;
 if s.send_id is null then raise exception 'You have nothing waiting to go with that id' using errcode='22023'; end if;
 if s.state='sending' then raise exception 'It is being sent now, so it is not cancelled' using errcode='22023'; end if;
 if s.state='sent' then raise exception 'It has already gone, so it is not cancelled' using errcode='22023'; end if;
 if s.state in ('to_approve','waiting') then
  update fabrik_private.send_later set state='cancelled',outcome='cancelled',finished_at=clock_timestamp() where send_id=s.send_id returning * into s;
 end if;
 return jsonb_build_object('send_id',s.send_id,'state',s.state);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_send_later_cancel',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_send_later(jsonb,timestamptz,text,uuid), fabrik.fabrik_send_later_cancel(uuid) from public, anon, authenticated;
grant execute on function fabrik.fabrik_send_later(jsonb,timestamptz,text,uuid) to postgres;
grant execute on function fabrik.fabrik_send_later_cancel(uuid) to authenticated;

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
   'approved_at',x.approved_at,'outcome',x.outcome,'problem',x.problem,'finished_at',x.finished_at,'task_id',x.task_id))
   ||case when p_send_id is null then x.content-array['text','signature','signature_html'] else x.content end order by x.n) filter (where x.n<=20),'[]'::jsonb), count(*)>20
  into items, more from numbered x;
 return jsonb_build_object('items',items,'more',more);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_send_later_list(uuid) from public, anon;
grant execute on function fabrik.fabrik_send_later_list(uuid) to authenticated;

create or replace function fabrik_private.send_later_task(s fabrik_private.send_later) returns uuid
language plpgsql volatile set search_path=pg_catalog as $$
declare who fabrik.actor; saved jsonb; claims text:=current_setting('request.jwt.claims',true); subject text; what text; told text; checks boolean;
begin
 if not fabrik_private.watch_administrator(s.approved_by) then return null; end if;
 select * into who from fabrik.actor where actor_id=s.approved_by;
 subject:=coalesce(nullif(btrim(left(s.content->>'subject',200)),''),'no subject');
 checks:=s.outcome in ('uncertain','stopped');
 what:=format('The email "%s" from the mailbox %s was approved for %s.',subject,s.content->>'mailbox',
  fabrik_private.send_later_when(s.run_at,s.content->>'zone'));
 told:=case when s.outcome='partly' then 'It went, but not to everyone.' when checks then 'It may have gone. Check Sent first, before you send it again.'
  else 'It did not go. You need not check Sent first.' end;
 perform set_config('request.jwt.claims',jsonb_build_object('sub',who.auth_user_id,'role','authenticated','aal','aal2')::text,true);
 execute 'set local role authenticated';
 begin
  saved:=fabrik.fabrik_add_record('administration','activity',
   (case when s.outcome='partly' then 'Email not sent to everyone: ' when checks then 'Email may not have gone: ' else 'Email not sent: ' end)||subject,
   'Something approved to go later did not go as approved.',
   jsonb_build_object('type','Task','assignee_actor_id',s.approved_by,'description',concat_ws(' ',what,told,left(s.problem,1000)),
    'completion_requirements','The email has reached its recipients, or the person has decided it is not needed.'));
 exception when others then saved:=jsonb_build_object('refused',true,'problem',sqlerrm);
 end;
 execute 'reset role';
 perform set_config('request.jwt.claims',coalesce(claims,''),true);
 if saved->>'record_id' is null then raise warning 'fabrik could not raise the task of what was to go later: %',coalesce(saved->>'problem','no record'); end if;
 return (saved->>'record_id')::uuid;
end $$;

create or replace function fabrik_private.send_later_close(p_send_id uuid, p_outcome text, p_problem text) returns boolean
language plpgsql volatile set search_path=pg_catalog as $$
declare s fabrik_private.send_later; every interval; n integer:=0; nxt timestamptz; own timestamp; d integer;
begin
 update fabrik_private.send_later set state=case when p_outcome in ('sent','partly') then 'sent' else 'failed' end, outcome=p_outcome,
  problem=nullif(left(btrim(coalesce(p_problem,'')),2000),''), finished_at=clock_timestamp()
 where send_id=p_send_id and state in ('waiting','sending') returning * into s;
 if s.send_id is null then return false; end if;
 if s.outcome<>'sent' then
  update fabrik_private.send_later set task_id=fabrik_private.send_later_task(s) where send_id=s.send_id;
 end if;
 if s.repeat<>'once' and fabrik_private.watch_administrator(s.approved_by) then
  every:=case s.repeat when 'daily' then interval '1 day' when 'weekly' then interval '7 days' else interval '1 month' end;
  own:=s.run_at at time zone (s.content->>'zone');
  if s.repeat='monthly' then d:=coalesce(s.month_day,extract(day from own)::integer); end if;
  loop
   n:=n+1;
   nxt:=(case when d is null then own+n*every
    else date_trunc('month',own)+n*every+(least(d,extract(day from date_trunc('month',own)+(n+1)*every-interval '1 day')::integer)-1)*interval '1 day'+(own-date_trunc('day',own)) end)
    at time zone (s.content->>'zone');
   exit when nxt>clock_timestamp() or n>=1000;
  end loop;
  insert into fabrik_private.send_later(kind,approved_by,run_at,repeat,month_day,content,content_sha256,state)
  values(s.kind,s.approved_by,nxt,s.repeat,d,s.content,s.content_sha256,'to_approve');
 end if;
 return true;
end $$;

create or replace function fabrik_private.send_later_take(p_limit integer default 20) returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare s fabrik_private.send_later; taken jsonb:='[]'::jsonb; most integer:=least(greatest(coalesce(p_limit,20),1),20); looked integer:=0; t timestamptz:=clock_timestamp();
begin
 while jsonb_array_length(taken)<most and looked<200 loop
  looked:=looked+1;
  select * into s from fabrik_private.send_later w where w.state='waiting' and w.run_at<=t and w.run_at>t-interval '1 hour'
   order by w.run_at limit 1 for update skip locked;
  exit when s.send_id is null;
  if not fabrik_private.watch_administrator(s.approved_by) then
   perform fabrik_private.send_later_close(s.send_id,'failed','The person who approved it is no longer an enabled administrator.');
  elsif s.content_sha256 is distinct from fabrik_private.send_later_sha256(s.content) then
   perform fabrik_private.send_later_close(s.send_id,'failed','What was to go is not what was approved.');
  else
   update fabrik_private.send_later set state='sending',started_at=clock_timestamp() where send_id=s.send_id;
   taken:=taken||jsonb_build_object('send_id',s.send_id,'kind',s.kind,'run_at',s.run_at,'content',s.content,
    'person',(select x.auth_user_id from fabrik.actor x where x.actor_id=s.approved_by));
  end if;
 end loop;
 return taken;
end $$;

create or replace function fabrik_private.send_later_finish(p_send_id uuid, p_outcome text, p_problem text default null) returns boolean
language plpgsql volatile set search_path=pg_catalog as $$
begin
 if coalesce(p_outcome,'') not in ('sent','partly','failed','uncertain') then raise exception 'It was sent, partly sent, failed or uncertain, as p_outcome' using errcode='22023'; end if;
 perform 1 from fabrik_private.send_later where send_id=p_send_id and state='sending' for update;
 if not found then return false; end if;
 return fabrik_private.send_later_close(p_send_id,p_outcome,p_problem);
end $$;

create or replace function fabrik_private.send_later_dispatch() returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare i uuid; late integer:=0; stopped integer:=0; called boolean:=false; address text; secret text; t timestamptz:=clock_timestamp();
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
  select decrypted_secret into address from vault.decrypted_secrets where name='file_search_project_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name='fabrik_jobs_secret';
  if address is null or secret is null then
   raise warning 'The project address or the jobs secret is missing from Vault: run schedule.sql';
  else
   perform net.http_post(url:=address||'/functions/v1/send-later', body:='{}'::jsonb,
    headers:=jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||secret), timeout_milliseconds:=150000);
   called:=true;
  end if;
 end if;
 return jsonb_build_object('late',late,'stopped',stopped,'called',called);
end $$;
revoke all on function fabrik_private.send_later_task(fabrik_private.send_later), fabrik_private.send_later_close(uuid,text,text),
 fabrik_private.send_later_take(integer), fabrik_private.send_later_finish(uuid,text,text), fabrik_private.send_later_dispatch() from public, anon, authenticated, service_role;
notify pgrst, 'reload schema';

select cron.schedule('fabrik-send-later', '* * * * *', 'select fabrik_private.send_later_dispatch()');

insert into fabrik_private.schema_upgrade(id) values ('0079-send-later') on conflict (id) do nothing;
