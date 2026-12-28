-- 0080-social-posts
-- base: dd98bec
-- redeploy: fabrik-apps, send-later

set role fabrik_owner;
alter table fabrik_private.send_later drop constraint if exists send_later_kind;
alter table fabrik_private.send_later add constraint send_later_kind check (kind in ('email','post'));
create index if not exists send_later_due_kind on fabrik_private.send_later(kind, run_at) where state='waiting';
create unique index if not exists send_later_card on fabrik_private.send_later(approved_by, (content->>'card')) where content->>'card' is not null;

create table if not exists fabrik_private.social_post (
 post_id uuid primary key default gen_random_uuid(),
 network text not null check (length(network)<=40),
 account text not null check (length(account)<=200),
 at timestamptz not null default clock_timestamp()
);
create index if not exists social_post_account on fabrik_private.social_post(network, account, at);
create index if not exists social_post_at on fabrik_private.social_post(at);
alter table fabrik_private.social_post enable row level security;
revoke all on fabrik_private.social_post from public, anon, authenticated;
reset role;

create or replace function fabrik_private.social_post_count(p_network text, p_account text) returns uuid
language plpgsql volatile set search_path=pg_catalog as $$
declare most integer:=case p_network when 'instagram' then 50 when 'facebook_organic' then 30 end; i uuid; t timestamptz:=clock_timestamp();
begin
 delete from fabrik_private.social_post where post_id in (select post_id from fabrik_private.social_post where at<=t-interval '1 day' order by at limit 200);
 perform pg_advisory_xact_lock(hashtextextended('fabrik social post '||p_network||' '||p_account,0));
 if most is not null and (select count(*) from (select 1 from fabrik_private.social_post where network=p_network and account=p_account and at>t-interval '1 day' limit most) x)>=most then
  return null; end if;
 insert into fabrik_private.social_post(network,account,at) values(p_network,p_account,t) returning post_id into i;
 return i;
end $$;

create or replace function fabrik_private.social_post_uncount(p_post_id uuid) returns void
language sql volatile set search_path=pg_catalog as $$
 delete from fabrik_private.social_post where post_id=p_post_id
$$;
revoke all on function fabrik_private.social_post_count(text,text), fabrik_private.social_post_uncount(uuid) from public, anon, authenticated, service_role;

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.send_later_post_refusal(p_content jsonb) returns text
language plpgsql stable set search_path=pg_catalog as $$
declare k text; f jsonb;
begin
 foreach k in array array['network','account','account_name','action','card'] loop
  if jsonb_typeof(p_content->k) is distinct from 'string' or p_content->>k='' or length(p_content->>k)>200 then return format('Give the post''s %s',k); end if;
 end loop;
 if p_content->>'network' not in ('instagram','facebook_organic','linkedin_organic','tiktok_organic','threads') then return 'fabrik does not post to that network'; end if;
 if jsonb_typeof(p_content->'caption') is distinct from 'string' or length(p_content->>'caption')>65000 then return 'Give the caption, at most 65,000 characters'; end if;
 if jsonb_typeof(p_content->'params') is distinct from 'object' or length(p_content->>'params')>20000 then return 'Give the post''s other settings as an object'; end if;
 if jsonb_typeof(p_content->'files') is distinct from 'array' or jsonb_array_length(p_content->'files')>21 then return 'Give the post''s files as a list of at most 21'; end if;
 for f in select e from jsonb_array_elements((p_content->'files')||coalesce(nullif(p_content->'cover','null'::jsonb),'[]'::jsonb)) e loop
  if jsonb_typeof(f) is distinct from 'object' or coalesce(f->>'scope','')='' or coalesce(f->>'path','')='' or coalesce(f->>'version','')='' then
   return 'Give each file by its scope, path and version'; end if;
 end loop;
 return null;
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.send_later_post_refusal(jsonb) from public, anon, authenticated;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_send_later(p_content jsonb, p_run_at timestamptz, p_repeat text default 'once', p_replaces uuid default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; s fabrik_private.send_later; sha text; bad text; m text; c text; t timestamptz:=p_run_at; d integer;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then raise exception 'Only an administrator sends something later' using errcode='42501'; end if;
 if p_content->>'kind'='post' and nullif(p_content->>'card','') is not null then
  select * into s from fabrik_private.send_later where approved_by=a.actor_id and content->>'card'=p_content->>'card';
  if s.send_id is not null then
   if s.state='cancelled' then raise exception 'It was cancelled. Show the card again' using errcode='22023'; end if;
   return jsonb_build_object('send_id',s.send_id,'state',s.state,'run_at',s.run_at,'repeat',s.repeat);
  end if;
  if t is null then t:=clock_timestamp(); end if;
 end if;
 if coalesce(p_repeat,'') not in ('once','daily','weekly','monthly') then raise exception 'It goes once, daily, weekly or monthly, as p_repeat' using errcode='22023'; end if;
 if t is null or (p_run_at is not null and t<=clock_timestamp()) then raise exception 'That time has passed. Choose a later one' using errcode='22023'; end if;
 if t>clock_timestamp()+interval '60 days' then raise exception 'The time is at most 60 days ahead' using errcode='22023'; end if;
 bad:=case when p_content->>'kind'='post' then fabrik_private.send_later_post_refusal(p_content) else fabrik_private.send_later_refusal(p_content) end;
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
  if s.repeat='monthly' and p_repeat='monthly' and s.run_at=t then d:=s.month_day; end if;
  if s.state in ('to_approve','waiting') then
   update fabrik_private.send_later set state='cancelled',outcome='replaced',finished_at=clock_timestamp() where send_id=s.send_id;
  end if;
 end if;
 insert into fabrik_private.send_later(kind,approved_by,approved_at,run_at,repeat,month_day,content,content_sha256,state)
 values(p_content->>'kind',a.actor_id,clock_timestamp(),t,p_repeat,d,p_content,sha,'waiting')
 on conflict (approved_by,run_at,repeat,content_sha256) where state='waiting' do nothing;
 select * into strict s from fabrik_private.send_later where approved_by=a.actor_id and run_at=t and repeat=p_repeat and content_sha256=sha and state='waiting';
 return jsonb_build_object('send_id',s.send_id,'state',s.state,'run_at',s.run_at,'repeat',s.repeat);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('fabrik_send_later',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_send_later(jsonb,timestamptz,text,uuid) from public, anon, authenticated;
grant execute on function fabrik.fabrik_send_later(jsonb,timestamptz,text,uuid) to postgres;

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
   ||case when p_send_id is null then x.content-array['text','signature','signature_html','card','params']
    ||case when x.kind='post' then jsonb_build_object('caption',left(x.content->>'caption',200)) else '{}'::jsonb end else x.content end order by x.n) filter (where x.n<=20),'[]'::jsonb), count(*)>20
  into items, more from numbered x;
 return jsonb_build_object('items',items,'more',more);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_send_later_list(uuid) from public, anon;
grant execute on function fabrik.fabrik_send_later_list(uuid) to authenticated;

create or replace function fabrik_private.send_later_task(s fabrik_private.send_later) returns uuid
language plpgsql volatile set search_path=pg_catalog as $$
declare who fabrik.actor; saved jsonb; claims text:=current_setting('request.jwt.claims',true); post boolean:=s.kind='post'; subject text; what text; told text; checks boolean;
begin
 if not fabrik_private.watch_administrator(s.approved_by) then return null; end if;
 select * into who from fabrik.actor where actor_id=s.approved_by;
 subject:=case when post then coalesce(nullif(btrim(left(regexp_replace(s.content->>'caption','\s+',' ','g'),80)),''),'no caption')
  else coalesce(nullif(btrim(left(s.content->>'subject',200)),''),'no subject') end;
 checks:=s.outcome in ('uncertain','stopped');
 what:=case when post then format('The post "%s" to %s was approved for %s.',subject,s.content->>'account_name',fabrik_private.send_later_when(s.run_at,s.content->>'zone'))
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
   'Something approved to go later did not go as approved.',
   jsonb_build_object('type','Task','assignee_actor_id',s.approved_by,'description',concat_ws(' ',what,told,left(s.problem,1000)),
    'completion_requirements',case when post then 'The post is out, or the person has decided it is not needed.'
     else 'The email has reached its recipients, or the person has decided it is not needed.' end));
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
  values(s.kind,s.approved_by,nxt,s.repeat,d,s.content-'card',fabrik_private.send_later_sha256(s.content-'card'),'to_approve');
 end if;
 return true;
end $$;

drop function if exists fabrik_private.send_later_take(integer);
create or replace function fabrik_private.send_later_take(p_limit integer default 20, p_kind text default 'email') returns jsonb
language plpgsql volatile set search_path=pg_catalog as $$
declare s fabrik_private.send_later; taken jsonb:='[]'::jsonb; most integer:=least(greatest(coalesce(p_limit,20),1),20); looked integer:=0; t timestamptz:=clock_timestamp();
begin
 while jsonb_array_length(taken)<most and looked<200 loop
  looked:=looked+1;
  select * into s from fabrik_private.send_later w where w.state='waiting' and w.kind=p_kind and w.run_at<=t and w.run_at>t-interval '1 hour'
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
revoke all on function fabrik_private.send_later_task(fabrik_private.send_later), fabrik_private.send_later_close(uuid,text,text),
 fabrik_private.send_later_take(integer,text) from public, anon, authenticated, service_role;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0080-social-posts') on conflict (id) do nothing;
