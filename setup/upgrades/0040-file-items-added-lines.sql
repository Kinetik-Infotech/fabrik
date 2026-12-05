-- 0040-file-items-added-lines
-- base: 9be912d
-- redeploy: fabrik-apps, graph-reader
-- A later version of a file is a new item holding only the lines it added since the version before, in order, compared
-- by count, and marked added in its label; a later version that added no line is none. A later version of a WhatsApp
-- chat is titled by the chat's name and the count of its new messages, a message whose sender was named since is not
-- new, and a chat version with no new message is none. fabrik_get_new_items says which items are added. A file's first
-- version is unchanged. The same text is in setup.sql. Safe to run twice. Run as the postgres login.

-- A file whose text file search took is a new item. A file's first version holds its whole text. A later version holds
-- only the lines it added since the version before, in order, compared by count, and is marked added; a later version
-- that added no line is none. A later version of a WhatsApp chat is titled by the chat's name and the count of its added
-- messages; a message it held before, whose sender was named since, is not added, and a version with no new message is
-- none. These are history, shown to no one: a WhatsApp chat's first save; a file under
-- files/<label>/, a watched folder's, stored within 10 minutes of that folder's first file, as its first scan is; and
-- each file once its scope has taken 20 files' items in the last 10 minutes. A copy of a connected system, a Parquet
-- file under sources/, is noted by the intake, and the files of a sessions scope and of plugins, reference and guides
-- are not noted. A source's saved attachment, under sources/<source>/attachments/<key>/, is part of the email's item
-- whose attachments list it by that path: once file search has read it, or cannot, it is marked read there, the email
-- waits for those still unread, and goes to triage when none is left. When triage already found that email suspect,
-- the attachment's chunks are withheld from search. A second version of the same attachment changes
-- nothing. Nothing here ever stops file search: a problem is a warning.
create or replace function fabrik_private.file_new_items() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
declare sid uuid; is_first boolean; t text; i fabrik_private.new_item; r record; hist boolean; changed_at timestamptz; folder text; began timestamptz;
 prev uuid; added integer; chat text; item_label jsonb;
begin
 if new.object_id is null then return new; end if;
 select s.scope_id into sid from fabrik.scope s where s.code=new.bucket_id and s.code not like 'sessions\_%' and s.code not in ('plugins','reference','guides');
 if sid is null then return new; end if;
 begin
  if new.name ~ '^sources/[^/]+/attachments/[^/]+/' then
   -- An attachment of an email triage already found suspect is withheld from search as it is read.
   if exists (select 1 from fabrik_private.new_item x where x.scope_id=sid and x.object_id is null and x.source=split_part(new.name, '/', 2)
     and x.triage->>'class'='suspect' and starts_with(new.name, fabrik.fabrik_attachment_folder(x.source, x.key))) then
    update file_search.chunk set withheld=true where version_id=new.version_id and not withheld;
   end if;
   for r in update fabrik_private.new_item n set attachments=m.attachments, waiting_on=m.waiting,
     released_at=case when m.waiting=0 then coalesce(n.released_at, now()) else n.released_at end
    from (select x.item_id, x.released_at is not null as was_released, a.attachments,
      (select count(*) from jsonb_array_elements(a.attachments) e where jsonb_typeof(e)='object' and e ? 'path'
       and not coalesce(e->'read'='true'::jsonb, false))::integer as waiting
     from fabrik_private.new_item x
     cross join lateral (select jsonb_agg(case when jsonb_typeof(e)='object' and e->>'path'=new.name then e||'{"read": true}'::jsonb else e end
       order by y.at) as attachments from jsonb_array_elements(x.attachments) with ordinality y(e, at)) a
     where x.scope_id=sid and x.object_id is null and x.source=split_part(new.name, '/', 2)
      and x.attachments @> jsonb_build_array(jsonb_build_object('path', new.name))
      and not x.attachments @> jsonb_build_array(jsonb_build_object('path', new.name, 'read', true))) m
    where n.item_id=m.item_id
    returning n.item_id, n.waiting_on, n.history, n.triage is null as untriaged, m.was_released loop
    if r.waiting_on=0 and not r.was_released and not r.history and r.untriaged then
     perform fabrik_private.queue_triage(sid, array[r.item_id]);
    end if;
   end loop;
   return new;
  end if;
  if new.state<>'extracted' or (starts_with(new.name, 'sources/') and lower(new.name) like '%.parquet') then return new; end if;
  is_first:=not exists (select 1 from file_search.file_version v where v.object_id=new.object_id and v.version_id<>new.version_id
   and v.queued_at<new.queued_at);
  select v.version_id into prev from file_search.file_version v where v.object_id=new.object_id and v.version_id<>new.version_id
   and v.queued_at<new.queued_at and exists (select 1 from file_search.section y where y.version_id=v.version_id)
  order by v.queued_at desc limit 1;
  item_label:=jsonb_build_object('title', fabrik_private.item_line(regexp_replace(new.name, '^.*/', ''), 200));
  if prev is null then
   select left(string_agg(x.body, E'\n\n' order by x.ordinal), 100000) into t from file_search.section x where x.version_id=new.version_id;
  else
   -- Each line the version before lacks: a line it held n times is passed over the first n times it comes here. In a
   -- WhatsApp chat, a message line whose id the version before held is an old message whose sender was named since.
   with now_lines as (select z.l, x.ordinal, z.n, row_number() over (partition by z.l order by x.ordinal, z.n) as k
     from file_search.section x cross join lateral regexp_split_to_table(x.body, E'\n') with ordinality z(l, n)
     where x.version_id=new.version_id and btrim(z.l)<>''),
    before as (select z.l, count(*) as c from file_search.section x cross join lateral regexp_split_to_table(x.body, E'\n') z(l)
     where x.version_id=prev and btrim(z.l)<>'' group by z.l),
    seen as (select m[1] as id from file_search.section x cross join lateral regexp_matches(x.body, '<!-- wa:([A-Za-z0-9_.-]+) -->$', 'gn') m
     where x.version_id=prev and starts_with(new.name, 'whatsapp/'))
   select left(string_agg(a.l, E'\n' order by a.ordinal, a.n), 100000), count(*) filter (where a.l ~ '^- ')
   into t, added
   from now_lines a left join before b on b.l=a.l where a.k>coalesce(b.c, 0)
    and not exists (select 1 from seen e where e.id=substring(a.l from '<!-- wa:([A-Za-z0-9_.-]+) -->$'));
   item_label:=item_label||'{"added": true}'::jsonb;
   if starts_with(new.name, 'whatsapp/') then
    if added=0 then return new; end if;
    select substring(x.body from '^#[ ]+([^\n]*)') into chat from file_search.section x
    where x.version_id=new.version_id and x.body ~ '^#[ ]' order by x.ordinal limit 1;
    item_label:=item_label||jsonb_build_object('title', fabrik_private.item_line(added||case when added=1 then ' new message in ' else ' new messages in ' end
     ||coalesce(nullif(btrim(chat), ''), regexp_replace(new.name, '^.*/', '')), 200));
   end if;
  end if;
  if coalesce(btrim(t), '')='' then return new; end if;
  hist:=is_first and starts_with(new.name, 'whatsapp/');
  folder:=substring(new.name from '^files/[^/]+/');
  if not hist and folder is not null then
   select coalesce(o.updated_at, o.created_at) into changed_at from storage.objects o where o.id=new.object_id;
   select min(o.created_at) into began from storage.objects o
   where o.bucket_id=new.bucket_id and o.name like replace(replace(replace(folder, '\', '\\'), '%', '\%'), '_', '\_')||'%';
   hist:=coalesce(changed_at<began+interval '10 minutes', false);
  end if;
  if not hist then
   hist:=(select count(*) from fabrik_private.new_item n where n.scope_id=sid and n.object_id is not null
    and n.copied_at>now()-interval '10 minutes')>=20;
  end if;
  insert into fabrik_private.new_item(scope_id, source, object, key, object_id, version_id, item_date, label, text, history, released_at)
  values (sid, 'files', new.bucket_id, new.name, new.object_id, new.version_id, now(),
   item_label, case when not hist then t end, hist, now())
  on conflict (object_id, version_id) where object_id is not null do nothing
  returning * into i;
  if i.item_id is not null and not i.history then perform fabrik_private.queue_triage(sid, array[i.item_id]); end if;
 exception when others then
  raise warning 'fabrik noted no new item for the file %: %', new.name, sqlerrm;
 end;
 return new;
end $$;
revoke all on function fabrik_private.file_new_items() from public, anon, authenticated;

-- The untriaged items of p_item_ids, as a session's triage reads them, in scopes where the person may read and change
-- files: each one's scope, source, object, key, who it is from, its title, date, whether the person sent it, whether its
-- text is only the lines a file added, its text, attachments, and the reasons a mailbox's check found it suspect, or null. An item that is
-- triaged, history, or in another scope is left out.
create or replace function fabrik.fabrik_get_new_items(p_item_ids uuid[]) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare b text[];
begin
 perform fabrik_private.read_actor();
 b:=array(select fabrik_storage.usable_buckets('read') intersect select fabrik_storage.usable_buckets('edit'));
 return jsonb_build_object('items', coalesce((select jsonb_agg(jsonb_build_object('item_id', n.item_id, 'scope', s.code, 'source', n.source,
   'object', n.object, 'key', n.key, 'from', n.label->>'from', 'title', n.label->>'title', 'item_date', coalesce(n.item_date, n.copied_at),
   'sent', n.sent, 'added', coalesce(n.label->'added'='true'::jsonb, false), 'text', n.text, 'attachments', n.attachments, 'suspect', n.suspect)
   order by n.copied_at, n.item_id)
  from fabrik_private.new_item n join fabrik.scope s on s.scope_id=n.scope_id
  where n.item_id=any(coalesce(p_item_ids, '{}')) and n.triage is null and not n.history and s.code=any(b)), '[]'::jsonb));
end $$;

insert into fabrik_private.schema_upgrade(id) values ('0040-file-items-added-lines') on conflict (id) do nothing;
