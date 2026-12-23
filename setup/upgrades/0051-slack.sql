-- 0051-slack
-- base: da19273
-- redeploy: fabrik-apps, slack-events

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

create or replace function fabrik_private.slack_actor_ok(p_actor uuid) returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select a.auth_user_id from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
 where a.actor_id=p_actor and a.enabled and h.enabled and a.auth_user_id is not null
$$;
revoke all on function fabrik_private.slack_actor_ok(uuid) from public, anon, authenticated, service_role;

insert into fabrik_private.schema_upgrade(id) values ('0051-slack') on conflict (id) do nothing;
