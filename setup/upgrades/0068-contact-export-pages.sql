-- 0068-contact-export-pages
-- base: 992ffef
-- redeploy: fabrik-apps
-- contact_export read every record linked with a contact in full. A contact linked with hundreds of posts gave a slow
-- and large answer. fabrik_linked_page gives one page of such a list, at most 200 records, each
-- with a short summary and no payload. Its count stops at 1000. fabrik_private.linked_rows reaches the records that
-- link to the contact through link_target_relation_idx, a new index of version_link, and stops at the page's end.
-- The same text is in setup.sql. Safe to run twice. Run as the postgres login.

set role fabrik_owner;
create index if not exists link_target_relation_idx on fabrik.version_link(target_version_id,relation,source_version_id);
reset role;

-- The records linked with p_rid, as fabrik.fabrik_linked_page pages them. It gives at most p_limit, after p_after, in
-- the order of key. key is the id of each one's latest version. A record whose latest version links to a version of
-- p_rid by a relation in p_in is reached through link_target_relation_idx. One scan runs for each version and relation,
-- and each stops at p_limit records. The smallest p_limit keys of all the scans are then the smallest of the whole list.
-- A record that p_rid's latest version links to by a relation in p_out is reached through those links, at most 200.
-- Each record comes once, readable, not deleted and not trashed, and a link out of p_rid comes before a link into it.
set role fabrik_owner;
create or replace function fabrik_private.linked_rows(p_rid uuid, p_in text[], p_out text[], p_after uuid, p_limit integer)
returns table(key uuid, record_id uuid, relation text, direction text, note text)
language sql stable set search_path=pg_catalog as $$
 with found as (
  select i.* from fabrik.record_version cv cross join unnest(p_in) rel(code)
  cross join lateral (
   select l.source_version_id as key, sv.record_id, l.relation, 'in'::text as direction, l.note
   from fabrik.version_link l join fabrik.record_version sv on sv.version_id=l.source_version_id
   join fabrik.record r on r.record_id=sv.record_id
   where l.target_version_id=cv.version_id and l.relation=rel.code and (p_after is null or l.source_version_id>p_after)
    -- A version that links to cv at several places counts once. Each test reads its one row through an index. The
    -- planner turns a not exists into a join that reads every link.
    and l.link_id=(select d.link_id from fabrik.version_link d where d.source_version_id=l.source_version_id
     and d.target_version_id=l.target_version_id and d.relation=l.relation order by d.link_id limit 1)
    and sv.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=sv.record_id)
    and r.deleted_at is null and sv.payload->'properties'->'trashed_at' is null and fabrik_private.can_read_record(r.record_id)
   order by l.source_version_id limit p_limit) i
  where cv.record_id=p_rid
  union all
  select tl.version_id, tl.record_id, l.relation, 'out', l.note
  from fabrik.record_version cv join fabrik.version_link l on l.source_version_id=cv.version_id
  join fabrik.record_version tv on tv.version_id=l.target_version_id
  cross join lateral (select v.version_id, v.record_id, v.payload from fabrik.record_version v
   where v.record_id=tv.record_id order by v.change_no desc limit 1) tl
  join fabrik.record r on r.record_id=tl.record_id
  where cv.record_id=p_rid and cv.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=p_rid)
   and l.relation=any(p_out) and (p_after is null or tl.version_id>p_after)
   and r.deleted_at is null and tl.payload->'properties'->'trashed_at' is null and fabrik_private.can_read_record(r.record_id))
 select distinct on (f.key) f.key, f.record_id, f.relation, f.direction, f.note from found f
 order by f.key, f.direction desc
 limit p_limit;
$$;
reset role;
revoke all on function fabrik_private.linked_rows(uuid,text[],text[],uuid,integer) from public, anon, authenticated;
grant execute on function fabrik_private.linked_rows(uuid,text[],text[],uuid,integer) to fabrik_reader;

-- One page of the records linked with p_record, for a list that may be long. They are the records whose latest version
-- links to any version of p_record by a relation in p_in. They are also those p_record's latest version links to by a
-- relation in p_out.
-- items holds at most p_limit of them, 50 when it is not given and never more than 200, after p_after. Each item has
-- record_id, kind, type, title, the first 300 characters of its summary, description or question, relation and note.
-- next is the p_after that gives the next page, null on the last. count stops at 1000, and at_least is true when it
-- stopped there. The order is that of each record's latest version id, which says nothing about time. A record saved
-- again between two pages takes a new place in it, so the pages can miss it or give it twice.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_linked_page(p_record text, p_in text[], p_out text[], p_limit integer default 50,
 p_after uuid default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare rid uuid; n integer:=least(greatest(coalesce(p_limit,50),1),200); cap constant integer:=1000; total integer; got integer;
 items jsonb; last uuid;
begin
 perform fabrik_private.read_actor();
 rid:=fabrik_private.readable_record_id(p_record);
 select count(*) into total from fabrik_private.linked_rows(rid,p_in,p_out,null,cap+1);
 select coalesce(jsonb_agg(x.item order by x.key) filter (where x.i<=n),'[]'::jsonb), count(*), max(x.key::text) filter (where x.i=n)
 into items, got, last
 from (select p.key, row_number() over (order by p.key) as i, jsonb_build_object('record_id',p.record_id,'kind',r.kind,
   'type',v.payload->'type','title',v.title,'relation',p.relation,'note',p.note,
   'summary',left(coalesce(v.payload->>'summary',v.payload->>'description',v.payload->>'question',''),300)) as item
  from fabrik_private.linked_rows(rid,p_in,p_out,p_after,n+1) p join fabrik.record r on r.record_id=p.record_id
  join fabrik.record_version v on v.version_id=p.key) x;
 return jsonb_build_object('items',items,'next',case when got>n then last end,'count',least(total,cap),'at_least',total>cap);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_linked_page(text,text[],text[],integer,uuid) from public, anon;
grant execute on function fabrik.fabrik_linked_page(text,text[],text[],integer,uuid) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0068-contact-export-pages') on conflict (id) do nothing;
