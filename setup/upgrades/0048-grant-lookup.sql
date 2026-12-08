-- 0048-grant-lookup
-- base: 293d045
-- redeploy: none
-- A save's grant check read every grant and approval the person had ever held, a page at a time, and copied the list
-- again with each page, so its time grew with the square of their count. fabrik_task.standing_grant now finds the grant in one
-- read through authorisation_standing_idx, and fabrik_task.grant_for calls it, with the same rules, order and refusals. The
-- scope list, a scope's activities and a title's matches join their pages once, so each grows in step with its rows.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
-- The items of each page, in the pages' order, joined once: each page is copied once, however many there are.
create or replace function fabrik_task.joined(p_pages jsonb[]) returns jsonb
language sql immutable set search_path=pg_catalog as $$
 select coalesce(jsonb_agg(x order by p.n,e.m),'[]'::jsonb)
 from unnest(p_pages) with ordinality p(items,n) cross join lateral jsonb_array_elements(p.items) with ordinality e(x,m)
$$;
revoke all on function fabrik_task.joined(jsonb[]) from public, anon;
grant execute on function fabrik_task.joined(jsonb[]) to authenticated;

create or replace function fabrik_task.scopes() returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare page jsonb; cur uuid; pages jsonb[]:='{}';
begin
 loop
  page:=fabrik.fabrik_get_scopes(cur,100);
  pages:=array_append(pages,page->'items');
  cur:=(page->>'next_cursor')::uuid;
  exit when cur is null;
 end loop;
 return fabrik_task.joined(pages);
end $$;

-- The activities in a scope, from fabrik_get_progress.
create or replace function fabrik_task.activities(p_scope_id uuid) returns jsonb
language plpgsql stable set search_path=pg_catalog as $$
declare page jsonb; cut bigint; obs timestamptz; cur uuid; pages jsonb[]:='{}';
begin
 loop
  page:=fabrik.fabrik_get_progress(cut,obs,cur,100,p_scope_id);
  cut:=(page->>'cutoff')::bigint; obs:=(page->>'observed_at')::timestamptz;
  pages:=array_append(pages,page->'items');
  cur:=(page->>'next_cursor')::uuid;
  exit when cur is null;
 end loop;
 return fabrik_task.joined(pages);
end $$;
reset role;

set role fabrik_owner;
grant create on schema fabrik_task to fabrik_reader;
reset role;
set role fabrik_reader;
-- The caller's live standing grant in the scope that covers the kind, the record and every action: one not limited to
-- the caller's own records first, then the soonest expiry. One read through authorisation_standing_idx, however many
-- grants and approvals the caller has ever held.
create or replace function fabrik_task.standing_grant(p_scope uuid, p_kind text, p_record uuid, p_actions text[]) returns uuid
language sql stable security definer set search_path=pg_catalog as $$
 select z.authorisation_id from fabrik.authorisation z
 where z.executor_actor_id=(fabrik_private.read_actor()).actor_id and z.scope_id=p_scope
  and z.mode='standing_permission' and z.revoked_at is null
  and (z.expires_at is null or z.expires_at>clock_timestamp())
  and p_kind=any(z.record_kinds)
  and (z.record_id is null or z.record_id=p_record)
  and z.allowed_actions@>coalesce(p_actions,'{}'::text[])
 order by z.own_records,z.expires_at nulls last,z.authorisation_id limit 1
$$;
revoke all on function fabrik_task.standing_grant(uuid,text,uuid,text[]) from public, anon;
grant execute on function fabrik_task.standing_grant(uuid,text,uuid,text[]) to authenticated;
reset role;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_reader;

-- The grant to save a request with: none for a person who is an administrator, outside a private
-- scope, or for an actor whose every save needs an approval; otherwise the caller's live standing
-- grant in the request's scope that covers its kind, its record and every action, soonest expiry first.
create or replace function fabrik_task.grant_for(p_request jsonb, p_actions text[]) returns uuid
language plpgsql stable set search_path=pg_catalog as $$
declare me jsonb:=fabrik.fabrik_get_actor(); g uuid; private boolean;
begin
 if (me->>'requires_human_approval')::boolean then return null; end if;
 if me->>'actor_kind'='human' and me->>'authority_class'='administrator' then
  private:=coalesce((select (x->>'is_private')::boolean from jsonb_array_elements(fabrik_task.scopes()) x where x->>'scope_id'=p_request->>'scope_id'),false);
  if not private then return null; end if;
 end if;
 g:=fabrik_task.standing_grant((p_request->>'scope_id')::uuid,p_request->>'kind',(p_request->>'record_id')::uuid,p_actions);
 if g is null then
  private:=coalesce(private,(select (x->>'is_private')::boolean from jsonb_array_elements(fabrik_task.scopes()) x where x->>'scope_id'=p_request->>'scope_id'),false);
  raise exception 'No grant of yours covers % on % records in %. %',
   array_to_string(p_actions,', '),p_request->>'kind',fabrik_task.scope_name((p_request->>'scope_id')::uuid),
   case when private then 'Its owner can grant it, or approve this exact change' else 'An administrator can grant it, or approve this exact change' end using errcode='42501';
 end if;
 return g;
end $$;

create or replace function fabrik_task.record_id(p_record text, p_scope uuid) returns uuid
language plpgsql stable set search_path=pg_catalog as $$
declare t text:=btrim(coalesce(p_record,'')); page jsonb; cut bigint; cur bigint; pages jsonb[]:='{}'; hits jsonb; live jsonb;
begin
 if t='' then raise exception 'Name a record by its id or its title' using errcode='22023'; end if;
 if t ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return t::uuid; end if;
 loop
  page:=fabrik.fabrik_find_records(null,p_scope,t,cut,cur,100);
  cut:=(page->>'cutoff')::bigint;
  pages:=array_append(pages,coalesce((select jsonb_agg(x) from jsonb_array_elements(page->'items') x where lower(btrim(x->>'title'))=lower(t)),'[]'::jsonb));
  cur:=(page->>'next_cursor')::bigint;
  exit when cur is null;
 end loop;
 hits:=fabrik_task.joined(pages);
 if jsonb_array_length(hits)=1 then return (hits->0->>'record_id')::uuid; end if;
 if jsonb_array_length(hits)=0 then raise exception 'Record unavailable: no record you can read has the title "%"',t using errcode='42501'; end if;
 -- Only where more than one has the title is each read for whether it is trashed.
 select jsonb_agg(x||jsonb_build_object('deleted',
  fabrik.fabrik_get_record((x->>'record_id')::uuid)->'version'->'payload'->'properties'->'trashed_at' is not null)) into hits
 from jsonb_array_elements(hits) x;
 select coalesce(jsonb_agg(x),'[]'::jsonb) into live from jsonb_array_elements(hits) x where not (x->>'deleted')::boolean;
 if jsonb_array_length(live)=1 then return (live->0->>'record_id')::uuid; end if;
 raise exception 'More than one record has the title "%": %',t,
  (select string_agg(format('%s (%s, saved %s%s, id %s)',x->>'title',fabrik_task.scope_name((x->>'scope_id')::uuid),x->>'saved_at',
    case when (x->>'deleted')::boolean then ', deleted' else '' end,x->>'record_id'),'; ')
   from jsonb_array_elements(hits) x) using errcode='22023';
end $$;
reset role;

insert into fabrik_private.schema_upgrade(id) values ('0048-grant-lookup') on conflict (id) do nothing;
