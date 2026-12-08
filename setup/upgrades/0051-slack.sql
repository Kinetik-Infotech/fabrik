-- 0051-slack
-- base: da19273
-- redeploy: fabrik-apps, slack-events
-- Ask in Slack: the tie between a Slack user and an actor, the Slack events already answered, and the check of an
-- actor that the slack-events hosted function reads its questions as. The same text is in setup.sql. Safe to run twice.
-- Run as the postgres login.

-- Ask in Slack, as upgrade 0051 adds it. slack_person ties a Slack user, in one workspace, to one actor. Only the
-- slack-events function's Sign in with Slack callback writes a row, once the person's own Slack sign-in gives the email
-- they sign in to fabrik with. Their Disconnect deletes it, and no administrator and no tool writes one. slack_event_seen
-- keeps each Slack event's id, and each Slack sign-in's state once it is used, for an hour, so a retried event is
-- answered once and a sign-in link works once. Neither holds a question or an answer. Only the slack-events function
-- reads or changes them.
set role fabrik_owner;
create table if not exists fabrik_private.slack_person (
 team_id text not null check (team_id ~ '^[TE][A-Z0-9]{2,30}$'),
 slack_user text not null check (slack_user ~ '^[UW][A-Z0-9]{2,30}$'),
 actor_id uuid not null,
 at timestamptz not null default now(),
 primary key (team_id, slack_user)
);
create index if not exists slack_person_actor on fabrik_private.slack_person (actor_id);
create table if not exists fabrik_private.slack_event_seen (
 event_id text primary key check (length(event_id) between 1 and 200),
 at timestamptz not null default now()
);
create index if not exists slack_event_seen_at on fabrik_private.slack_event_seen (at);
alter table fabrik_private.slack_person enable row level security;
alter table fabrik_private.slack_event_seen enable row level security;
revoke all on fabrik_private.slack_person, fabrik_private.slack_event_seen from public, anon, authenticated;
reset role;

-- The Auth user an actor's Slack questions are read as, or null: the actor has a sign-in, and it and the person
-- accountable for it are enabled. The slack-events function calls it, as the postgres login, before it ties a Slack user
-- to the actor and before each answer.
create or replace function fabrik_private.slack_actor_ok(p_actor uuid) returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select a.auth_user_id from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
 where a.actor_id=p_actor and a.enabled and h.enabled and a.auth_user_id is not null
$$;
revoke all on function fabrik_private.slack_actor_ok(uuid) from public, anon, authenticated, service_role;

insert into fabrik_private.schema_upgrade(id) values ('0051-slack') on conflict (id) do nothing;
