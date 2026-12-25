-- 0075-constitution-register
-- base: f534599


set role fabrik_owner;
delete from fabrik_private.constitution c
 where not exists(select 1 from fabrik.record r join fabrik.record_version v on v.record_id=r.record_id
  where r.record_id=c.record_id and r.kind='decision' and r.deleted_at is null and v.version_number=1 and v.payload->>'type'='constitution');
do $$
begin
 if not exists(select 1 from pg_constraint where conname='constitution_record_fk' and conrelid='fabrik_private.constitution'::regclass) then
  alter table fabrik_private.constitution add constraint constitution_record_fk foreign key (record_id) references fabrik.record(record_id);
 end if;
end $$;

create or replace function fabrik_private.register_constitution() returns trigger
language plpgsql security definer set search_path=pg_catalog as $$
begin
 if new.version_number=1 and fabrik_private.constitution_record() is null
   and exists(select 1 from fabrik.record r where r.record_id=new.record_id and r.kind='decision') then
  perform fabrik_private.keep_constitution(new.record_id);
 end if;
 return null;
end $$;
drop trigger if exists constitution_registered on fabrik.record_version;
create trigger constitution_registered after insert on fabrik.record_version
 for each row when (new.payload->>'type'='constitution') execute function fabrik_private.register_constitution();
reset role;
revoke all on function fabrik_private.register_constitution() from public, anon, authenticated;
revoke execute on function fabrik_private.keep_constitution(uuid) from fabrik_identity;

grant create on schema fabrik_private to fabrik_identity;
set role fabrik_identity;
create or replace function fabrik_private.constitution_guard(p jsonb, p_has_old boolean) returns void
language plpgsql set search_path=pg_catalog as $$
declare rid uuid:=(p->>'record_id')::uuid; own uuid:=fabrik_private.current_owner(); held uuid; named boolean:=p->'payload'->>'type' is not distinct from 'constitution';
begin
 if fabrik_private.is_constitution(rid) then
  if not named then raise exception 'A constitution stays a constitution, and no other record becomes one' using errcode='23514'; end if;
 elsif not named then
  return;
 elsif p_has_old then
  raise exception 'A constitution stays a constitution, and no other record becomes one' using errcode='23514';
 end if;
 if (select s.code from fabrik.scope s where s.scope_id=(p->>'scope_id')::uuid) is distinct from 'general' then
  raise exception 'The constitution is kept in General' using errcode='23514';
 end if;
 if own is null then
  raise exception 'fabrik has no owner here yet. An administrator names one with fabrik_name_owner.' using errcode='42501';
 end if;
 if (fabrik_private.current_actor()).actor_id<>own then
  raise exception 'Only the owner, %, changes the constitution',fabrik_private.actor_name(own) using errcode='42501';
 end if;
 perform pg_advisory_xact_lock(19483,31074);
 held:=fabrik_private.constitution_record();
 if held is not null and held<>rid then
  raise exception 'This project already has a constitution. Change that record, or delete it for good first.' using errcode='23514';
 end if;
end $$;
reset role;
revoke create on schema fabrik_private from fabrik_identity;
revoke all on function fabrik_private.constitution_guard(jsonb,boolean) from public, anon, authenticated;

insert into fabrik_private.schema_upgrade(id) values ('0075-constitution-register') on conflict (id) do nothing;
