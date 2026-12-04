-- 0034-matches-and-renames
-- base: 6329b23
-- redeploy: fabrik-apps
-- Fixes to matches and renames, from the second live check of connected systems. Deleting a source record ends its own
-- keys' matches every time, even when another source of its name is left, so a new source of that name never takes
-- them over. A key left alone in its entity by that carries the reason ended, "Its match's source was deleted". Once,
-- this upgrade ends every live match whose source has no live record, as deleting it would have, and says how many it
-- ended. A glossary term saved under a new name keeps its old name among its other names, so the data dictionary names
-- it by the new one. A match job a person queues with no objects compares the objects a match job fabrik queues would.
-- The connector tells Claude to look in fabrik first for a customer, supplier or person the person names.
-- The same text is in setup.sql.
-- Safe to run twice. Run as the postgres login.

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
-- A save request as its payload is stored: an activity's owner_label set to the owner's name, and a glossary term
-- saved under a new name with its old name added to its other names, unless it's there already. A rename that would
-- give a term more than 20 other names is refused. A save hashes the request as sent, and stores this payload.
create or replace function fabrik_private.with_owner_label(p jsonb) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare old text; t text; names jsonb;
begin
 if p->>'kind'='model' and p->'payload'->>'source_version'='fabrik_save_term'
    and jsonb_typeof(p->'payload'->'graph'->'nodes'->0->'attributes') is not distinct from 'object' then
  t:=p->'payload'->'graph'->'nodes'->0->'attributes'->>'term';
  select v.payload->'graph'->'nodes'->0->'attributes'->>'term' into old from fabrik.record_version v
  where v.record_id=(p->>'record_id')::uuid and v.payload->>'source_version'='fabrik_save_term' order by v.change_no desc limit 1;
  names:=case when jsonb_typeof(p->'payload'->'graph'->'nodes'->0->'attributes'->'other_names')='array'
   then p->'payload'->'graph'->'nodes'->0->'attributes'->'other_names' else '[]'::jsonb end;
  if nullif(btrim(old),'') is not null and lower(btrim(old)) is distinct from lower(btrim(coalesce(t,'')))
     and not exists (select 1 from jsonb_array_elements_text(names) o where lower(btrim(o))=lower(btrim(old))) then
   if jsonb_array_length(names)>=20 then
    raise exception '"%" keeps its old name "%" among its other names, and a term has at most 20. Take one out first', btrim(t), btrim(old)
     using errcode='22023';
   end if;
   p:=jsonb_set(p,'{payload,graph,nodes,0,attributes,other_names}',names||to_jsonb(btrim(old)));
  end if;
  return p;
 end if;
 if p->>'kind' is distinct from 'activity' or jsonb_typeof(p->'payload') is distinct from 'object' then
  return p;
 end if;
 if coalesce(p->'payload'->>'owner_actor_id','') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
  p:=jsonb_set(p,'{payload,owner_label}',to_jsonb(fabrik_private.actor_name((p->'payload'->>'owner_actor_id')::uuid)));
 end if;
 return p;
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_identity;

-- Queues a job for a source: pull, propose_terms, match_judge, review and query in a session; profile, match and drift
-- on a person's computer. Only a person who may open and change files in the source's scope queues one. A pull,
-- profile, propose_terms or drift job for an object that already waits is not queued twice. A pull is always a
-- session's: only the schedule queues a hosted pull, for a source whose hosted pulls are on.
create or replace function fabrik.fabrik_add_source_job(p_source text, p_kind text, p_payload jsonb default '{}'::jsonb, p_object text default null) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare s jsonb; lane text:=fabrik_private.source_job_lane(p_kind); id uuid; dedupe text; field text; kept jsonb; dropped integer:=0;
begin
 perform fabrik_private.current_actor();
 if lane is null then raise exception 'A source''s job is pull, profile, propose_terms, match, match_judge, review, drift or query' using errcode='22023'; end if;
 if p_payload is not null and jsonb_typeof(p_payload)<>'object' then raise exception 'A job''s payload is a JSON object' using errcode='22023'; end if;
 if pg_column_size(p_payload)>262144 then raise exception 'A job''s payload is 256 KB at most' using errcode='22023'; end if;
 s:=fabrik_private.source_of(p_source);
 if s is null or not ((s->>'scope')=any(fabrik_private.embedding_buckets())) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: no source by that name is in a scope where you may change files', s->>'scope', 'model', null);
 end if;
 -- A match job queued with no objects compares those a match job queued by itself would: each object in the source's
 -- scope with a field for a name, an email address or a phone number.
 if p_kind='match' and not coalesce(p_payload ? 'objects', false) then
  kept:=fabrik_private.match_objects((s->>'scope_id')::uuid);
  if jsonb_array_length(kept)<2 then
   raise exception 'Nothing in % to match yet. A match needs two objects with a field for a name, an email address or a phone number', s->>'scope'
    using errcode='22023';
  end if;
  p_payload:=coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('objects', kept);
  kept:=null;
 end if;
 -- A match job's objects and a match_judge job's pairs may name other sources: each must be in a scope where the person
 -- may change files too, so nobody queues work that reads, or carries rows from, a scope that isn't theirs.
 if exists (select 1 from (
   select o->>'source' as n from jsonb_array_elements(case when jsonb_typeof(p_payload->'objects')='array' then p_payload->'objects' else '[]'::jsonb end) o
   union all
   select p->side->>'source' from jsonb_array_elements(case when jsonb_typeof(p_payload->'pairs')='array' then p_payload->'pairs' else '[]'::jsonb end) p
    cross join (values ('a'), ('b')) v(side)) x
  where not coalesce((fabrik_private.source_of(x.n)->>'scope')=any(fabrik_private.embedding_buckets()), false)) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: the job names a source in a scope where you may not change files', s->>'scope', 'model', null);
 end if;
 -- A match_judge or review job carries the rows of the records it names, and anyone who may change files in its scope
 -- may claim it. So each record it names is in a source of the job's own scope, and no row of a ringfenced scope goes
 -- into a job in a wider one.
 field:=case p_kind when 'match_judge' then 'pairs' when 'review' then 'items' end;
 if field is not null and exists (select 1 from jsonb_array_elements(case when jsonb_typeof(p_payload->field)='array' then p_payload->field else '[]'::jsonb end) p
   cross join (values ('a'), ('b')) v(side)
  where jsonb_typeof(p->side)='object' and (fabrik_private.source_of(p->side->>'source')->>'scope') is distinct from (s->>'scope')) then
  return fabrik_private.log_refusal('fabrik_add_source_job', 'Refused: a match_judge or review job names only records of sources in its own scope', s->>'scope', 'model', null);
 end if;
 -- A pair a person split, or one already joined, goes to no match_judge or review job, so no later run asks about it again.
 if field is not null and jsonb_typeof(p_payload->field)='array' then
  select coalesce(jsonb_agg(p.value order by p.n) filter (where not fabrik_private.pair_settled(p.value)), '[]'::jsonb),
   count(*) filter (where fabrik_private.pair_settled(p.value))
  into kept, dropped from jsonb_array_elements(p_payload->field) with ordinality p(value, n);
  if dropped>0 then
   if jsonb_array_length(kept)=0 then
    return jsonb_build_object('job_id', null, 'lane', lane, 'kind', p_kind, 'scope', s->>'scope', 'dropped', dropped);
   end if;
   p_payload:=p_payload||jsonb_build_object(field, kept);
  end if;
 end if;
 if p_kind in ('pull','profile','propose_terms','drift') then
  dedupe:=p_kind||':'||(s->>'source')||':'||coalesce(nullif(btrim(p_object),''),'*');
 end if;
 id:=fabrik_private.enqueue_job(lane, p_kind, s->>'scope',
  coalesce(p_payload,'{}'::jsonb)||jsonb_build_object('source', s->>'source')||case when nullif(btrim(p_object),'') is not null then jsonb_build_object('object', btrim(p_object)) else '{}'::jsonb end,
  case p_kind when 'pull' then 5 when 'review' then 3 when 'query' then 2 else 6 end, dedupe);
 return jsonb_build_object('job_id', id, 'lane', lane, 'kind', p_kind, 'scope', s->>'scope')||case when dropped>0 then jsonb_build_object('dropped', dropped) else '{}'::jsonb end;
end $$;

-- Ends the live matches of the source p_source in the scope p_scope, and of each source with no live record, in p_scope
-- or, when p_scope is null, anywhere. Each is kept as an ended row, ended by p_by. A key left alone in its entity by
-- them carries the ended reason in place of the match it lost. Returns how many matches it ended.
create or replace function fabrik_private.end_matches(p_scope uuid, p_source text, p_by uuid) returns integer
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare n integer; ents uuid[]; r fabrik_private.same_as;
begin
 with ended as (update fabrik_private.same_as m set ended_at=clock_timestamp(), ended_by=p_by
  where m.ended_at is null and (p_scope is null or m.scope_id=p_scope)
   and ((p_source is not null and m.source=p_source) or not exists (select 1 from fabrik.scope s
    join fabrik.record x on x.scope_id=s.scope_id and x.kind='model' and x.deleted_at is null
    cross join lateral (select v.title, v.payload from fabrik.record_version v where v.record_id=x.record_id order by v.change_no desc limit 1) l
    where (s.code='systems' or s.code like 'systems\_%') and l.title like 'Source: %'
     and coalesce(nullif(lower(btrim(l.payload->'properties'->>'name')),''), lower(btrim(substr(l.title, 9))))=m.source))
  returning m.entity_id)
 select count(*), array_agg(distinct entity_id) into n, ents from ended;
 for r in select k.* from fabrik_private.same_as k where k.ended_at is null and k.entity_id=any(coalesce(ents, '{}'))
   and k.reason->>'rule' is distinct from 'ended'
   and (select count(*) from fabrik_private.same_as o where o.entity_id=k.entity_id and o.ended_at is null)=1 loop
  update fabrik_private.same_as set ended_at=clock_timestamp(), ended_by=p_by where same_as_id=r.same_as_id;
  insert into fabrik_private.same_as(scope_id, source, object, key, entity_id, label, match_values, confidence, reason, saved_by, confirmed_by)
  values (r.scope_id, r.source, r.object, r.key, r.entity_id, r.label, r.match_values, r.confidence,
   '{"rule": "ended", "text": "Its match''s source was deleted"}'::jsonb, coalesce(p_by, r.saved_by), r.confirmed_by);
 end loop;
 return n;
end $$;

-- A source record deleted ends the matches of its own keys, kept as ended rows, even when another source of its name is
-- left, so a new source of that name never takes them over. Matches of sources with no record in its scope end too. It
-- runs as the deletion empties the record's latest version, while that version's old title and payload still give the
-- source's name.
create or replace function fabrik_private.end_source_matches() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare who uuid; sid uuid;
begin
 if exists (select 1 from fabrik.record_version v where v.record_id=old.record_id and v.change_no>old.change_no) then return null; end if;
 select r.scope_id into sid from fabrik.record r join fabrik.scope s on s.scope_id=r.scope_id
 where r.record_id=old.record_id and r.kind='model' and (s.code='systems' or s.code like 'systems\_%');
 if sid is null then return null; end if;
 begin who:=(fabrik_private.current_actor()).actor_id; exception when others then who:=null; end;
 perform fabrik_private.end_matches(sid, coalesce(nullif(lower(btrim(old.payload->'properties'->>'name')),''), lower(btrim(substr(old.title, 9)))), who);
 return null;
end $$;
revoke all on function fabrik_private.key_label(jsonb), fabrik_private.end_matches(uuid,text,uuid), fabrik_private.end_source_matches() from public, anon, authenticated;
grant execute on function fabrik_private.end_source_matches() to fabrik_owner;
set role fabrik_owner;
drop trigger if exists source_matches_deleted on fabrik.record;
create or replace trigger source_matches_erased after update of title on fabrik.record_version
 for each row when (old.title like 'Source: %' and new.title='Deleted') execute function fabrik_private.end_source_matches();
reset role;

-- Once: the matches left by sources deleted before deleting one ended them.
do $$
declare n integer;
begin
 n:=fabrik_private.end_matches(null, null, null);
 raise notice 'Upgrade 0034 ended % matches whose source has no live record', n;
end $$;

notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0034-matches-and-renames') on conflict (id) do nothing;
