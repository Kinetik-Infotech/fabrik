-- 0085-alerts
-- base: 9bc4085
-- redeploy: fabrik-apps

set role fabrik_owner;
create table if not exists fabrik_private.alert_destination (
 destination_id uuid primary key default gen_random_uuid(),
 actor_id uuid not null references fabrik.actor(actor_id),
 kind text not null constraint alert_destination_kind check (kind in ('slack_me','slack_channel')),
 address text not null default '',
 name text not null check (name=btrim(name) and length(name) between 1 and 60 and name !~ '[[:cntrl:]]'),
 approved_at timestamptz not null default clock_timestamp(),
 removed_at timestamptz,
 constraint alert_destination_address check (case kind when 'slack_me' then address='' else address ~ '^[CG][A-Z0-9]{2,30}$' end)
);
create unique index if not exists alert_destination_name on fabrik_private.alert_destination(actor_id, lower(name)) where removed_at is null;
create unique index if not exists alert_destination_place on fabrik_private.alert_destination(actor_id, kind, address) where removed_at is null;
create table if not exists fabrik_private.alert_sent (
 alert_id uuid primary key default gen_random_uuid(),
 destination_id uuid not null references fabrik_private.alert_destination(destination_id),
 sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
 at timestamptz not null default clock_timestamp(),
 state text not null default 'sending' check (state in ('sending','sent','failed','unsure')),
 problem text check (length(problem)<=300)
);
create index if not exists alert_sent_at on fabrik_private.alert_sent(destination_id, at);
alter table fabrik_private.alert_destination enable row level security;
alter table fabrik_private.alert_sent enable row level security;
revoke all on fabrik_private.alert_destination, fabrik_private.alert_sent from public, anon, authenticated;
grant select on fabrik_private.alert_destination to fabrik_reader;
grant select, insert, update on fabrik_private.alert_destination to fabrik_writer;
grant select, insert, update, delete on fabrik_private.alert_sent to fabrik_writer;
drop policy if exists alert_destination_reader on fabrik_private.alert_destination;
create policy alert_destination_reader on fabrik_private.alert_destination for select to fabrik_reader using (true);
drop policy if exists alert_destination_writer on fabrik_private.alert_destination;
create policy alert_destination_writer on fabrik_private.alert_destination for all to fabrik_writer using (true) with check (true);
drop policy if exists alert_sent_writer on fabrik_private.alert_sent;
create policy alert_sent_writer on fabrik_private.alert_sent for all to fabrik_writer using (true) with check (true);
reset role;

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.alert_destination_save(p_kind text, p_address text, p_name text, p_check boolean) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; d fabrik_private.alert_destination; m text; c text;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' then raise exception 'Only a person approves where alerts go' using errcode='42501'; end if;
 if coalesce(p_kind,'') not in ('slack_me','slack_channel') then raise exception 'An alert goes to slack_me or slack_channel, as p_kind' using errcode='22023'; end if;
 if p_kind<>'slack_me' and a.authority_class<>'administrator' then raise exception 'Only an administrator approves a channel for alerts' using errcode='42501'; end if;
 if p_name is null or p_name<>btrim(p_name) or length(p_name) not between 1 and 60 or p_name ~ '[[:cntrl:]]' then
  raise exception 'Give the destination a name of 1 to 60 characters, on one line' using errcode='22023'; end if;
 if p_address is null or (p_kind='slack_me' and p_address<>'') or (p_kind='slack_channel' and p_address !~ '^[CG][A-Z0-9]{2,30}$') then
  raise exception 'Give the channel''s id, such as C0123456789' using errcode='22023'; end if;
 perform pg_advisory_xact_lock(hashtextextended('alert_destination:'||a.actor_id::text,0));
 select * into d from fabrik_private.alert_destination where actor_id=a.actor_id and kind=p_kind and address=p_address and removed_at is null;
 if d.destination_id is not null and lower(d.name)=lower(p_name) then
  return jsonb_build_object('destination_id',d.destination_id,'kind',d.kind,'name',d.name,'kept',true);
 end if;
 if d.destination_id is not null then raise exception 'Your alerts already go there, as "%". Remove it first to give it another name',d.name using errcode='22023'; end if;
 if exists(select 1 from fabrik_private.alert_destination where actor_id=a.actor_id and lower(name)=lower(p_name) and removed_at is null) then
  raise exception 'You already have a destination named "%". Choose another name, or remove that one first',p_name using errcode='22023'; end if;
 if (select count(*) from fabrik_private.alert_destination where actor_id=a.actor_id and removed_at is null)>=20 then
  raise exception 'You have 20 destinations already. Remove one first' using errcode='22023'; end if;
 if p_check then return jsonb_build_object('kept',false); end if;
 insert into fabrik_private.alert_destination(actor_id,kind,address,name) values(a.actor_id,p_kind,p_address,p_name) returning * into d;
 return jsonb_build_object('destination_id',d.destination_id,'kind',d.kind,'name',d.name,'kept',true);
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_private.log_refusal('alert_destination_save',m,null,null,null);
end $$;

create or replace function fabrik_private.alert_destination_remove(p_destination_id uuid) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; d fabrik_private.alert_destination;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 update fabrik_private.alert_destination set removed_at=clock_timestamp()
  where destination_id=p_destination_id and actor_id=a.actor_id and removed_at is null returning * into d;
 if d.destination_id is null then raise exception 'You have no destination with that id' using errcode='22023'; end if;
 delete from fabrik_private.alert_sent where destination_id=d.destination_id;
 return jsonb_build_object('destination_id',d.destination_id,'name',d.name,'removed',true);
end $$;

create or replace function fabrik_private.alert_claim(p_name text, p_sha256 text) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; d fabrik_private.alert_destination; e fabrik_private.alert_sent; id uuid;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 select * into d from fabrik_private.alert_destination where actor_id=a.actor_id and lower(name)=lower(btrim(p_name)) and removed_at is null for update;
 if d.destination_id is null then raise exception 'You have approved no destination named "%"',left(coalesce(p_name,''),60) using errcode='22023'; end if;
 if d.kind<>'slack_me' and a.authority_class<>'administrator' then raise exception 'Only an administrator sends alerts to a channel' using errcode='22023'; end if;
 delete from fabrik_private.alert_sent where alert_id in (select s.alert_id from fabrik_private.alert_sent s
  where s.destination_id=d.destination_id and s.at<clock_timestamp()-interval '30 days' order by s.at limit 100);
 select * into e from fabrik_private.alert_sent s where s.destination_id=d.destination_id and s.at>clock_timestamp()-interval '1 hour'
   and s.sha256=p_sha256 and s.state<>'failed' order by s.at desc limit 1;
 if e.alert_id is not null then
  return jsonb_build_object('claimed',false,'name',d.name,'unsure',e.state='unsure' or (e.state='sending' and e.at<clock_timestamp()-interval '1 minute'));
 end if;
 if (select count(*) from fabrik_private.alert_sent s where s.destination_id=d.destination_id and s.at>clock_timestamp()-interval '24 hours' and s.state<>'failed')>=30 then
  raise exception '30 alerts went to "%" in the last 24 hours, which is the limit',d.name using errcode='22023'; end if;
 insert into fabrik_private.alert_sent(destination_id,sha256) values(d.destination_id,p_sha256) returning alert_id into id;
 return jsonb_build_object('claimed',true,'alert_id',id,'kind',d.kind,'address',d.address,'name',d.name);
end $$;

create or replace function fabrik_private.alert_finish(p_alert_id uuid, p_state text, p_problem text) returns void
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
begin
 if coalesce(p_state,'') not in ('sent','failed','unsure') then raise exception 'An alert ends as sent, failed or unsure' using errcode='22023'; end if;
 update fabrik_private.alert_sent set state=p_state,problem=left(p_problem,300) where alert_id=p_alert_id and state='sending';
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;
revoke all on function fabrik_private.alert_destination_save(text,text,text,boolean), fabrik_private.alert_destination_remove(uuid),
 fabrik_private.alert_claim(text,text), fabrik_private.alert_finish(uuid,text,text) from public, anon, authenticated;
grant execute on function fabrik_private.alert_destination_save(text,text,text,boolean), fabrik_private.alert_destination_remove(uuid),
 fabrik_private.alert_claim(text,text), fabrik_private.alert_finish(uuid,text,text) to postgres;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_alert_destinations() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 return jsonb_build_object('items',coalesce((select jsonb_agg(jsonb_build_object('destination_id',d.destination_id,'kind',d.kind,'channel',nullif(d.address,''),
  'name',d.name,'approved_at',d.approved_at) order by lower(d.name)) from fabrik_private.alert_destination d where d.actor_id=a.actor_id and d.removed_at is null),'[]'::jsonb));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_alert_destinations() from public, anon, authenticated;
grant execute on function fabrik.fabrik_alert_destinations() to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0085-alerts') on conflict (id) do nothing;
