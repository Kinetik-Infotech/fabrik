-- 0081-constitution-principles
-- base: 13e4eeb
-- redeploy: fabrik-apps

grant create on schema fabrik_private to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik_private.constitution_shape(p jsonb) returns void
language plpgsql immutable set search_path=pg_catalog as $$
declare b jsonb:=p->'payload'; c jsonb:=p->'payload'->'properties'->'constitution'; x jsonb; k text;
 actions constant text[]:=array['create_task','send','pay','book','buy','accept_terms','delete'];
begin
 if p->>'title' !~ '^Constitution: \S' then raise exception 'A constitution''s title starts "Constitution: "' using errcode='22023'; end if;
 if length(btrim(b->>'decision'))=0 then raise exception 'A constitution states the purpose' using errcode='22023'; end if;
 perform fabrik_private.require_object(c,array['version','boundaries','risk','capital','autonomy','review'],array['principles']);
 if c->'version'<>'1'::jsonb then raise exception 'A constitution''s version is 1' using errcode='22023'; end if;
 perform fabrik_private.require_array(c,'boundaries',20);
 for x in select value from jsonb_array_elements(c->'boundaries') loop
  perform fabrik_private.require_object(x,array['id','text']);
  perform fabrik_private.require_text(x,'id',false,40,true);
  perform fabrik_private.require_text(x,'text',false,500,true);
  if (x->>'id') !~ '^[a-z0-9][a-z0-9_-]*$' then raise exception 'A boundary''s id holds lower-case letters, digits, - and _' using errcode='22023'; end if;
 end loop;
 if (select count(distinct y->>'id') from jsonb_array_elements(c->'boundaries') y)<>jsonb_array_length(c->'boundaries') then
  raise exception 'Each boundary has its own id' using errcode='22023';
 end if;
 if c ? 'principles' then
  perform fabrik_private.require_array(c,'principles',7);
  for x in select value from jsonb_array_elements(c->'principles') loop
   perform fabrik_private.require_object(x,array['id','title','text']);
   perform fabrik_private.require_text(x,'id',false,40,true);
   perform fabrik_private.require_text(x,'title',false,60,true);
   perform fabrik_private.require_text(x,'text',false,600,true);
   if (x->>'id') !~ '^[a-z0-9][a-z0-9_-]*$' then raise exception 'A principle''s id holds lower-case letters, digits, - and _' using errcode='22023'; end if;
  end loop;
  if (select count(distinct y->>'id') from jsonb_array_elements(c->'principles') y)<>jsonb_array_length(c->'principles') then
   raise exception 'Each principle has its own id' using errcode='22023';
  end if;
 end if;
 perform fabrik_private.require_text(c,'risk',false,2000);
 if c->'capital'<>'null'::jsonb then
  perform fabrik_private.require_object(c->'capital',array['amount','currency','period']);
  if jsonb_typeof(c->'capital'->'amount') is distinct from 'number' or (c->'capital'->>'amount')::numeric<0 then
   raise exception 'Capital has an amount of 0 or more' using errcode='22023';
  end if;
  if jsonb_typeof(c->'capital'->'currency') is distinct from 'string' or (c->'capital'->>'currency') !~ '^[A-Z]{3}$' then
   raise exception 'Capital has a currency of three capital letters' using errcode='22023';
  end if;
  if coalesce(c->'capital'->>'period','') not in ('month','quarter','year','total') or jsonb_typeof(c->'capital'->'period') is distinct from 'string' then
   raise exception 'Capital''s period is month, quarter, year or total' using errcode='22023';
  end if;
 end if;
 perform fabrik_private.require_object(c->'autonomy',actions);
 foreach k in array actions loop
  if jsonb_typeof(c->'autonomy'->k) is distinct from 'string' or c->'autonomy'->>k not in ('ask','allowed') then
   raise exception 'What fabrik may do without asking is ask or allowed: %',k using errcode='22023';
  end if;
  if k<>'create_task' and c->'autonomy'->>k<>'ask' then
   raise exception 'fabrik always asks before this action: %',k using errcode='22023';
  end if;
 end loop;
 perform fabrik_private.require_object(c->'review',array['proposals_per_objective','open_proposals']);
 if jsonb_typeof(c->'review'->'proposals_per_objective') is distinct from 'number' or (c->'review'->>'proposals_per_objective') !~ '^[1-3]$' then
  raise exception 'Proposals for each objective are 1 to 3' using errcode='22023';
 end if;
 if jsonb_typeof(c->'review'->'open_proposals') is distinct from 'number' or (c->'review'->>'open_proposals') !~ '^([1-9]|[1-4][0-9]|50)$' then
  raise exception 'Open proposals are 1 to 50' using errcode='22023';
 end if;
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_writer;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_constitution() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; v fabrik.record_version;
begin
 a:=fabrik_private.read_actor();
 v:=fabrik_private.constitution_latest();
 if v.version_id is null or v.payload->'properties'->>'trashed_at' is not null then return null; end if;
 return jsonb_build_object('record_id',v.record_id,'version_id',v.version_id,'version_number',v.version_number,'title',v.title,
  'purpose',v.payload->>'decision','principles',coalesce(v.payload->'properties'->'constitution'->'principles','[]'::jsonb),
  'boundaries',v.payload->'properties'->'constitution'->'boundaries',
  'autonomy',v.payload->'properties'->'constitution'->'autonomy','saved_at',v.recorded_at,
  'owner_actor_id',fabrik_private.current_owner(),'owner_name',fabrik_private.actor_name(fabrik_private.current_owner()),
  'you_own',fabrik_private.current_owner() is not distinct from a.actor_id);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;

insert into fabrik_private.schema_upgrade(id) values ('0081-constitution-principles') on conflict (id) do nothing;
