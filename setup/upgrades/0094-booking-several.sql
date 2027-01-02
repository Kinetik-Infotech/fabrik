-- 0094-booking-several
-- base: 42f5317
-- redeploy: booking, fabrik-apps, send-later

set role fabrik_owner;
alter table fabrik_private.booking drop constraint if exists booking_pkey;
alter table fabrik_private.booking add constraint booking_pkey primary key (booking_key, starts);
reset role;

create or replace function fabrik_private.booking_claim(p_page uuid, p_key uuid, p_starts timestamptz[], p_email_sha256 text) returns text
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare wanted timestamptz[]; held timestamptz[]; same boolean; here integer; theirs integer;
begin
 wanted:=array(select distinct x from unnest(p_starts) x where x is not null order by x);
 if cardinality(wanted) not between 1 and 10 or cardinality(wanted)<>cardinality(p_starts) then return 'refused'; end if;
 select array_agg(b.starts order by b.starts),bool_and(b.page_id=p_page and b.email_sha256=p_email_sha256) into held,same
  from fabrik_private.booking b where b.booking_key=p_key;
 if held is not null then return case when same and held=wanted then 'kept' else 'refused' end; end if;
 delete from fabrik_private.booking where (booking_key,starts) in (select o.booking_key,o.starts from fabrik_private.booking o
  where o.page_id=p_page and o.at<clock_timestamp()-interval '30 days' order by o.at limit 100);
 select count(*),count(*) filter (where o.email_sha256=p_email_sha256) into here,theirs
  from fabrik_private.booking o where o.page_id=p_page and o.at>clock_timestamp()-interval '24 hours';
 if here+cardinality(wanted)>50 then return 'full'; end if;
 if theirs+cardinality(wanted)>10 then return 'enough'; end if;
 insert into fabrik_private.booking(booking_key,page_id,starts,email_sha256) select p_key,p_page,x,p_email_sha256 from unnest(wanted) x;
 return 'claimed';
end $$;

create or replace function fabrik_private.booking_claim(p_page uuid, p_key uuid, p_start timestamptz, p_email_sha256 text) returns text
language sql volatile security definer set search_path=pg_catalog as $$
 select case c when 'enough' then 'full' else c end from fabrik_private.booking_claim(p_page,p_key,array[p_start],p_email_sha256) c
$$;

create or replace function fabrik_private.send_later_task(s fabrik_private.send_later) returns uuid
language plpgsql volatile set search_path=pg_catalog as $$
declare who fabrik.actor; saved jsonb; claims text:=current_setting('request.jwt.claims',true); post boolean:=s.kind='post'; booking boolean:=s.booking_key is not null; subject text; what text; told text; checks boolean; several integer:=coalesce((s.content->>'times')::integer,1);
begin
 if not fabrik_private.watch_administrator(s.approved_by) then return null; end if;
 select * into who from fabrik.actor where actor_id=s.approved_by;
 subject:=case when post then coalesce(nullif(btrim(left(regexp_replace(s.content->>'caption','\s+',' ','g'),80)),''),'no caption')
  else coalesce(nullif(btrim(left(s.content->>'subject',200)),''),'no subject') end;
 checks:=s.outcome in ('uncertain','stopped');
 what:=case when post then format('The post "%s" to %s was approved for %s.',subject,s.content->>'account_name',fabrik_private.send_later_when(s.run_at,s.content->>'zone'))
  when booking then format(case s.booking_to when 'visitor' then 'The email "%s" from the mailbox %s confirms a booking for %s to the visitor who made it.'
    else 'The email "%s" from the mailbox %s tells you of a booking for %s.' end||case when several>1 then ' Its times are' else ' The booking is' end||' in the calendar, with the visitor''s name and address.',
   subject,s.content->>'mailbox',case when several>1 then format('%s times, the first on ',several) else '' end||fabrik_private.send_later_when((s.content->>'starts')::timestamptz,s.content->>'zone'))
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
revoke all on function fabrik_private.booking_claim(uuid,uuid,timestamptz[],text), fabrik_private.booking_claim(uuid,uuid,timestamptz,text),
 fabrik_private.send_later_task(fabrik_private.send_later) from public, anon, authenticated, service_role;

insert into fabrik_private.schema_upgrade(id) values ('0094-booking-several') on conflict (id) do nothing;
