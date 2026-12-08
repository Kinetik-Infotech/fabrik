-- 0049-read-grants-plan
-- base: af7cc94
-- redeploy: none
-- read_grants was a SQL function, so PostgreSQL planned its query again at every call. Row-level security and the
-- permission checks call it many times in one save: a save of a task with six links called it 62 times, and planning
-- it took most of the save's time. It is now PL/pgSQL, which keeps the query's plan for the session. The query and who
-- may read what are unchanged. The same text is in setup.sql. Safe to run twice. Run as the postgres login.

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
-- The actor's live read grants: each scope, with its record kinds and record, or null for every
-- one, and whether the grant is limited to the actor's own records. An administrator has every
-- scope that is not private. In a private scope, every actor has only the grants its owner gave.
-- An actor that is not enabled, or answers to no enabled person, has none.
-- PL/pgSQL keeps the query's plan for the session. Row-level security and the permission checks call this many times
-- in one save, and as SQL the query was planned again at each call, which took most of a save's time.
create or replace function fabrik_private.read_grants(p_actor uuid)
returns table(actor_id uuid, scope_id uuid, record_kinds text[], record_id uuid, own_records boolean)
language plpgsql stable security definer set search_path=pg_catalog rows 20 as $$
#variable_conflict use_column
begin
 return query
 select a.actor_id,s.scope_id,null::text[],null::uuid,false
 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id cross join fabrik.scope s
 where a.actor_id=p_actor and a.enabled and h.enabled and h.actor_kind='human' and a.authority_class='administrator' and not s.is_private
 union all
 select a.actor_id,z.scope_id,z.record_kinds,z.record_id,z.own_records
 from fabrik.actor a join fabrik.actor h on h.actor_id=a.accountable_human_id
 join fabrik.authorisation z on z.executor_actor_id=a.actor_id and z.accountable_human_id=h.actor_id
  and z.mode='standing_permission' and z.revoked_at is null and 'read'=any(z.allowed_actions)
  and (z.expires_at is null or z.expires_at>clock_timestamp())
 join fabrik.scope s on s.scope_id=z.scope_id and s.enabled
 join fabrik.actor i on i.actor_id=z.issued_by_actor_id and i.enabled
  and case when s.is_private then i.actor_id=s.owner_actor_id else i.authority_class='administrator' end
 join fabrik.actor ih on ih.actor_id=i.accountable_human_id and ih.enabled and ih.actor_kind='human'
 where a.actor_id=p_actor and a.enabled and h.enabled and h.actor_kind='human' and (a.authority_class<>'administrator' or s.is_private);
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_identity;

insert into fabrik_private.schema_upgrade(id) values ('0049-read-grants-plan') on conflict (id) do nothing;
