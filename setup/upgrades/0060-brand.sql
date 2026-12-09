-- 0060-brand
-- base: 6cd5a2d
-- redeploy: fabrik-apps
-- Each fabrik project has one brand: fabrik, for a business, or Beagle, for one person's own life. It decides what a
-- person sees: the product's name, its mark, its colours and its type. fabrik_private.project_brand holds it, fabrik
-- until an administrator changes it. fabrik_brand() reads it for any signed-in person. fabrik_set_brand(p_brand) changes
-- it for an administrator alone, and saves the open task "Publish the sign-in page again" for them. The same text is in
-- setup.sql. Safe to run twice. Run as the postgres login.

-- One setting: fabrik or beagle. It decides what a person sees: the product's name, its mark, its colours and its type,
-- on the cards, the sign-in page, the desktop app and the printed pages. A project that never set it is fabrik. Any
-- signed-in person reads it with fabrik_brand(). Only a person who is an administrator changes it, with
-- fabrik_set_brand(p_brand), which also saves the open task "Publish the sign-in page again", assigned to them, in
-- Administration.
set role fabrik_owner;
create table if not exists fabrik_private.project_brand (
 only_row boolean primary key default true check (only_row),
 brand text not null default 'fabrik' check (brand in ('fabrik','beagle')),
 changed_at timestamptz not null default clock_timestamp(),
 changed_by_actor_id uuid references fabrik.actor(actor_id)
);
insert into fabrik_private.project_brand(brand) values('fabrik') on conflict (only_row) do nothing;
revoke all on fabrik_private.project_brand from public, anon, authenticated;
grant select, update on fabrik_private.project_brand to fabrik_writer;
grant select on fabrik_private.project_brand to fabrik_reader;
grant create on schema fabrik_task to fabrik_writer;
reset role;

-- Sets the brand for an administrator, and gives it, the one before, whether it changed and who changed it.
set role fabrik_writer;
create or replace function fabrik_task.set_brand(p_brand text) returns jsonb
language plpgsql security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; was text; at_ timestamptz:=clock_timestamp();
begin
 a:=fabrik_private.current_actor();
 if a.actor_kind<>'human' or a.authority_class<>'administrator' then
  raise exception 'Only a person who is an administrator sets the brand' using errcode='42501';
 end if;
 if p_brand is null or p_brand not in ('fabrik','beagle') then
  raise exception 'The brand is fabrik or beagle, as p_brand' using errcode='22023';
 end if;
 select b.brand into was from fabrik_private.project_brand b for update;
 if was is null then
  insert into fabrik_private.project_brand(brand,changed_at,changed_by_actor_id) values(p_brand,at_,a.actor_id);
 elsif was=p_brand then
  return jsonb_build_object('brand',p_brand,'was',was,'changed',false);
 else
  update fabrik_private.project_brand set brand=p_brand, changed_at=at_, changed_by_actor_id=a.actor_id;
 end if;
 return jsonb_build_object('brand',p_brand,'was',coalesce(was,'fabrik'),'changed',true,'changed_at',at_,'actor_id',a.actor_id);
end $$;
reset role;
set role fabrik_owner;
revoke create on schema fabrik_task from fabrik_writer;
reset role;
revoke all on function fabrik_task.set_brand(text) from public, anon;
grant execute on function fabrik_task.set_brand(text) to authenticated;

-- The brand, for any signed-in person: {"brand": "fabrik"} or {"brand": "beagle"}.
grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_brand() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 return jsonb_build_object('brand',coalesce((select b.brand from fabrik_private.project_brand b),'fabrik'));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_brand() from public, anon;
grant execute on function fabrik.fabrik_brand() to authenticated;

-- Changes the brand, as the signed-in administrator, and saves the open task "Publish the sign-in page again" for them,
-- since the sign-in page shows the brand it was put up with. Setting the brand it already has changes nothing.
grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_set_brand(p_brand text) returns jsonb
language plpgsql set search_path=pg_catalog as $$
declare m text; c text; r jsonb; task jsonb; product text;
begin
 r:=fabrik_task.set_brand(p_brand);
 if (r->>'changed')::boolean then
  product:=case p_brand when 'beagle' then 'Beagle' else 'fabrik' end;
  task:=fabrik_task.add_record('administration','activity','Publish the sign-in page again',
   'The brand changed to '||product||'.',
   jsonb_build_object('type','Task','assignee_actor_id',(r->>'actor_id')::uuid,
    'description','The sign-in page still shows the brand it was put up with. Run fabrik setup --owner again in the owner''s folder. '
     ||'It puts the sign-in page up again with '||product||'''s name, mark and colours.',
    'completion_requirements','The sign-in page shows '||product||'''s name and mark.'));
  r:=r||jsonb_build_object('task_id',task->'record_id');
 end if;
 return r-'actor_id';
exception when insufficient_privilege then
 get stacked diagnostics m=message_text, c=pg_exception_context;
 if split_part(c,E'\n',1) not like '%at RAISE' then raise; end if;
 return fabrik_task.refused('fabrik_set_brand',m,null,null,null);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_set_brand(text) from public, anon;
grant execute on function fabrik.fabrik_set_brand(text) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0060-brand') on conflict (id) do nothing;
