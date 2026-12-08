-- 0052-slack-approvals
-- base: 1cb5d58
-- redeploy: fabrik-apps, slack-events
-- Approvals sent to Slack: a change that needs another person's approval is sent to their direct message from the
-- business's own Slack app, with Approve and Reject. The click records the decision as that person, through
-- fabrik_approve_change, and the change still runs only through the requester's own save, once, as approved. The same
-- text is in setup.sql. Safe to run twice. Run as the postgres login.

-- Approvals sent to Slack, as upgrade 0052 adds them. slack_approval keeps each change sent to a person's Slack for
-- their approval: who asked, who approves, the exact request, why, when it expires, and where in Slack it went. A click
-- of Approve gives the approver's own approval of the exact request, with fabrik_approve_change, and keeps its id here.
-- Only the slack-events function reads or changes it.
set role fabrik_owner;
create table if not exists fabrik_private.slack_approval (
 approval_id uuid primary key,
 requester_actor_id uuid not null,
 approver_actor_id uuid not null,
 request jsonb not null,
 reason text not null check (length(reason) between 1 and 2000),
 requested_at timestamptz not null default now(),
 expires_at timestamptz not null,
 state text not null default 'pending' check (state in ('pending', 'approved', 'rejected')),
 decided_at timestamptz,
 authorisation_id uuid,
 team_id text not null check (team_id ~ '^[TE][A-Z0-9]{2,30}$'),
 slack_user text not null check (slack_user ~ '^[UW][A-Z0-9]{2,30}$'),
 channel text check (channel ~ '^D[A-Z0-9]{2,30}$'),
 ts text check (ts ~ '^[0-9]{1,12}\.[0-9]{1,10}$')
);
create index if not exists slack_approval_requested on fabrik_private.slack_approval (requested_at);
alter table fabrik_private.slack_approval enable row level security;
revoke all on fabrik_private.slack_approval from public, anon, authenticated;
reset role;

-- The approval of a change, kept for the slack-events function to send to the approver's Slack. It runs as the
-- requester, whose sign-in the function has set in request.jwt.claims, and checks the request's shape, that the record
-- and every link's target are ones the requester reads in the request's scope, that the approver is the person who
-- approves changes there (its owner in a private scope, else an administrator), that the approver is not the
-- requester, and that the approver's Slack account is connected. One refusal covers every way the approver fails, so
-- it tells nobody who is an administrator or who has connected Slack. It answers what the direct message shows: the
-- change whole, each link with its relation and the title of the version it points at. The approval is good for 72 hours. Approvals more than 30 days past their time are deleted, at most
-- 100 a call.
create or replace function fabrik_private.slack_approval_ask(p_approver_email text, p_request jsonb, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare r fabrik.actor; p fabrik.actor; own uuid; s fabrik.scope; rec fabrik.record; latest text; team text; slack_user text; links jsonb:='[]'; linked boolean; id uuid:=gen_random_uuid();
 why text:=btrim(coalesce(p_reason,'')); exp timestamptz:=clock_timestamp()+interval '72 hours';
begin
 r:=fabrik_private.current_actor();
 if jsonb_typeof(p_request)<>'object' then raise exception 'Give the change as the request its preview gave' using errcode='22023'; end if;
 if why='' or length(why)>2000 then raise exception 'Say why the change is asked for, in at most 2000 characters' using errcode='22023'; end if;
 if p_request ? 'operation' then perform fabrik_private.validate_deletion(p_request);
 else perform fabrik_private.validate_shape(p_request); end if;
 select * into s from fabrik.scope where scope_id=(p_request->>'scope_id')::uuid and enabled;
 if not found then raise exception 'Scope or record unavailable' using errcode='42501'; end if;
 select * into rec from fabrik.record where record_id=(p_request->>'record_id')::uuid;
 if found then
  if rec.scope_id<>s.scope_id or rec.kind<>p_request->>'kind' or rec.deleted_at is not null
   or not fabrik_private.scope_read_for(r.actor_id, s.scope_id, rec.kind, rec.record_id) then
   raise exception 'Scope or record unavailable' using errcode='42501';
  end if;
  select v.title into latest from fabrik.record_version v where v.record_id=rec.record_id order by v.version_number desc limit 1;
 end if;
 if not p_request ? 'operation' then
  select coalesce(jsonb_agg(jsonb_build_object('relation', l->>'relation', 'to', v.title, 'note', l->>'note', 'locator', l->>'locator')
   order by n), '[]'), bool_and(t.record_id is not null and t.scope_id=s.scope_id and t.deleted_at is null
   and fabrik_private.scope_read_for(r.actor_id, s.scope_id, t.kind, t.record_id))
  into links, linked from jsonb_array_elements(coalesce(p_request->'links', '[]')) with ordinality as e(l, n)
  left join fabrik.record_version v on v.version_id=(l->>'target_version_id')::uuid
  left join fabrik.record t on t.record_id=v.record_id;
  if linked is false then raise exception 'Link target unavailable' using errcode='42501'; end if;
 end if;
 own:=fabrik_private.scope_owner(s.scope_id);
 select x.* into p from fabrik.actor x join auth.users u on u.id=x.auth_user_id
 where lower(u.email)=lower(btrim(coalesce(p_approver_email,''))) and x.actor_kind='human' and fabrik_private.slack_actor_ok(x.actor_id) is not null;
 if found and p.actor_id=r.actor_id then raise exception 'Approve your own change in Claude, not in Slack' using errcode='22023'; end if;
 select t.team_id, t.slack_user into team, slack_user from fabrik_private.slack_person t where t.actor_id=p.actor_id order by t.at desc limit 1;
 if p.actor_id is null or slack_user is null or (own is not null and p.actor_id<>own) or (own is null and p.authority_class<>'administrator') then
  raise exception 'That person can''t approve this change in Slack. The approver is an administrator, or a private scope''s owner, who has connected their Slack account on the Slack card' using errcode='42501';
 end if;
 delete from fabrik_private.slack_approval where approval_id in (select approval_id from fabrik_private.slack_approval
  where requested_at < now() - interval '33 days' and expires_at < now() - interval '30 days' order by requested_at limit 100);
 insert into fabrik_private.slack_approval(approval_id, requester_actor_id, approver_actor_id, request, reason, expires_at, team_id, slack_user)
 values (id, r.actor_id, p.actor_id, p_request, why, exp, team, slack_user);
 return jsonb_build_object('approval_id', id, 'state', 'pending', 'requester_name', r.display_name, 'approver_name', p.display_name,
  'scope', s.display_name, 'kind', p_request->>'kind', 'record_title', coalesce(latest, p_request->>'title'),
  'change', case when p_request ? 'operation' then 'deletion' when latest is null then 'new record' else 'new version' end,
  'title', p_request->>'title', 'change_reason', p_request->>'reason', 'payload', p_request->'payload',
  'links', links, 'dependents', jsonb_array_length(coalesce(p_request->'dependents', '[]'::jsonb)),
  'reason', why, 'requested_at', now(), 'expires_at', exp, 'team_id', team, 'slack_user', slack_user);
end $$;

-- Where in Slack an approval went, once its direct message is posted.
create or replace function fabrik_private.slack_approval_sent(p_approval uuid, p_channel text, p_ts text) returns void
language sql volatile security definer set search_path=pg_catalog as $$
 update fabrik_private.slack_approval set channel=p_channel, ts=p_ts where approval_id=p_approval and state='pending'
$$;

-- One click of Approve or Reject. It counts only from the Slack user and workspace the approval was sent to, while that
-- Slack user is still tied to the approver and the approver is enabled, while the approval waits and is in time. Approve
-- gives the approver's own approval of the exact request with fabrik_approve_change, as the approver at aal1, so fabrik's
-- own checks decide it, its expiry the approval's own; Reject records the decision alone. A second click changes
-- nothing. It answers the approval as it now stands, with already true after a second click.
create or replace function fabrik_private.slack_approval_decide(p_approval uuid, p_team text, p_slack_user text, p_decision text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare x fabrik_private.slack_approval; uid uuid; got jsonb; already boolean:=false;
begin
 if p_decision not in ('approved', 'rejected') then raise exception 'The decision is approved or rejected' using errcode='22023'; end if;
 select * into x from fabrik_private.slack_approval where approval_id=p_approval for update;
 if not found then raise exception 'fabrik has no such approval' using errcode='22023'; end if;
 if x.team_id<>p_team or x.slack_user<>p_slack_user
  or not exists(select 1 from fabrik_private.slack_person t where t.team_id=p_team and t.slack_user=p_slack_user and t.actor_id=x.approver_actor_id) then
  raise exception 'This approval was sent to someone else' using errcode='42501';
 end if;
 uid:=fabrik_private.slack_actor_ok(x.approver_actor_id);
 if uid is null then raise exception 'Your fabrik account isn''t enabled' using errcode='42501'; end if;
 if x.state<>'pending' then already:=true;
 elsif x.expires_at<=clock_timestamp() then raise exception 'This approval expired' using errcode='22023';
 elsif p_decision='rejected' then
  update fabrik_private.slack_approval set state='rejected', decided_at=now() where approval_id=p_approval returning * into x;
 else
  if fabrik_private.second_factor_missing(uid, 'aal1') then
   raise exception 'Your business asks administrators for a code from their authenticator app, which Slack can''t give. Approve it in Claude instead' using errcode='42501';
  end if;
  perform set_config('request.jwt.claims', jsonb_build_object('sub', uid, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  got:=fabrik.fabrik_approve_change(x.approval_id, x.requester_actor_id, x.request, x.expires_at, x.reason);
  perform set_config('request.jwt.claims', '', true);
  if got ? 'refused' then raise exception '%', got->>'problem' using errcode='42501'; end if;
  update fabrik_private.slack_approval set state='approved', decided_at=now(), authorisation_id=(got->>'authorisation_id')::uuid
  where approval_id=p_approval returning * into x;
 end if;
 return jsonb_build_object('approval_id', x.approval_id, 'state', x.state, 'decided_at', x.decided_at, 'already', already,
  'authorisation_id', x.authorisation_id, 'channel', x.channel, 'ts', x.ts, 'expires_at', x.expires_at,
  'approver_name', fabrik_private.actor_name(x.approver_actor_id), 'requester_name', fabrik_private.actor_name(x.requester_actor_id));
end $$;

-- An approval sent to Slack, for its requester or its approver: where it stands, and once approved, the id the
-- requester's save passes as its p_authorisation_id.
create or replace function fabrik_private.slack_approval_status(p_actor uuid, p_approval uuid) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 select jsonb_build_object('approval_id', x.approval_id, 'state', case when x.state='pending' and x.expires_at<=now() then 'expired' else x.state end,
  'requested_at', x.requested_at, 'expires_at', x.expires_at, 'decided_at', x.decided_at, 'authorisation_id', x.authorisation_id,
  'request_id', x.request->>'request_id', 'approver_name', fabrik_private.actor_name(x.approver_actor_id),
  'requester_name', fabrik_private.actor_name(x.requester_actor_id))
 from fabrik_private.slack_approval x where x.approval_id=p_approval and p_actor in (x.requester_actor_id, x.approver_actor_id)
$$;
revoke all on function fabrik_private.slack_approval_ask(text,jsonb,text), fabrik_private.slack_approval_sent(uuid,text,text),
 fabrik_private.slack_approval_decide(uuid,text,text,text), fabrik_private.slack_approval_status(uuid,uuid)
 from public, anon, authenticated, service_role;

insert into fabrik_private.schema_upgrade(id) values ('0052-slack-approvals') on conflict (id) do nothing;
