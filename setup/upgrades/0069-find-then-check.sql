-- 0069-find-then-check
-- base: 5c4aa4d

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_find_by_name(p_name text, p_type text default null, p_trashed boolean default false) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare result jsonb;
begin
 perform fabrik_private.read_actor();
 with named as materialized (select r.record_id,r.kind,r.scope_id,v.title,v.payload,v.recorded_at,v.change_no
  from fabrik.record_version v join fabrik.record r using(record_id)
  where lower(btrim(v.title))=lower(btrim(coalesce(p_name,'')))
   and (p_type is null or v.payload->>'type'=p_type)
   and (coalesce(p_trashed,false) or v.payload->'properties'->'trashed_at' is null)
   and r.deleted_at is null
   and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id))
 select coalesce(jsonb_agg(jsonb_build_object('record_id',x.record_id,'kind',x.kind,'type',x.payload->'type','title',x.title,
  'scope_id',x.scope_id,'saved_at',x.recorded_at,'deleted',x.payload->'properties'->'trashed_at' is not null) order by x.change_no desc),'[]'::jsonb) into result
 from (select * from named where fabrik_private.can_read_record(named.record_id) order by named.change_no desc limit 50) x;
 return result;
end $$;

create or replace function fabrik.fabrik_find_typed(p_type text, p_match jsonb default '{}', p_words text default null,
 p_trashed boolean default false, p_limit integer default 100, p_own boolean default false, p_records uuid[] default null) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare n integer:=coalesce(p_limit,100); words text[]; result jsonb; me fabrik.actor;
begin
 me:=fabrik_private.read_actor();
 if n<1 or n>500 then raise exception 'The limit is 1 to 500' using errcode='22023'; end if;
 if jsonb_typeof(coalesce(p_match,'{}'::jsonb))<>'object' then raise exception 'The match is a JSON object' using errcode='22023'; end if;
 words:=array(select w from regexp_split_to_table(lower(btrim(coalesce(p_words,''))),'\s+') w where w<>'');
 select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object('record_id',x.record_id,'kind',x.kind,'scope_id',x.scope_id,'title',x.title,
  'version_id',x.version_id,'saved_at',x.recorded_at,'payload',x.payload,'latest_own',x.accountable_human_id=me.accountable_human_id)
  order by x.change_no desc) filter (where x.rn<=n),'[]'::jsonb),
  'more',count(*)>n) into result
 from (with typed as materialized (select r.record_id,r.kind,r.scope_id,v.title,v.version_id,v.recorded_at,v.payload,v.change_no,v.accountable_human_id
   from fabrik.record_version v join fabrik.record r using(record_id)
   where v.payload->>'type'=p_type
    and (p_records is null or v.record_id=any(p_records))
    and v.payload@>coalesce(p_match,'{}'::jsonb)
    and (select bool_and(strpos(lower(coalesce(v.title,'')),w)>0) from unnest(words) w) is not false
    and (v.payload->'properties'->'trashed_at' is not null)=coalesce(p_trashed,false)
    and (not coalesce(p_own,false) or exists(select 1 from fabrik.record_version f where f.record_id=v.record_id and f.version_number=1
     and f.accountable_human_id=me.accountable_human_id))
    and r.deleted_at is null
    and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id))
  select t.*, row_number() over (order by t.change_no desc) rn
  from typed t where fabrik_private.can_read_record(t.record_id)
  order by t.change_no desc limit n+1) x;
 return result;
end $$;

create or replace function fabrik.fabrik_find_contacts(p_key text, p_value text, p_limit integer default 10) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare n integer:=coalesce(p_limit,10); want text; result jsonb; me fabrik.actor;
begin
 me:=fabrik_private.read_actor();
 if n<1 or n>500 then raise exception 'The limit is 1 to 500' using errcode='22023'; end if;
 if coalesce(p_key,'') not in ('email','telephone') then raise exception 'The key is email or telephone' using errcode='22023'; end if;
 want:=case when p_key='email' then lower(btrim(coalesce(p_value,''))) else regexp_replace(coalesce(p_value,''),'[^0-9+]','','g') end;
 if want in ('','+') then raise exception 'Give the % to find',p_key using errcode='22023'; end if;
 select jsonb_build_object('items',coalesce(jsonb_agg(jsonb_build_object('record_id',x.record_id,'kind',x.kind,'scope_id',x.scope_id,'title',x.title,
  'version_id',x.version_id,'saved_at',x.recorded_at,'payload',x.payload,'latest_own',x.accountable_human_id=me.accountable_human_id)
  order by x.change_no desc) filter (where x.rn<=n),'[]'::jsonb),
  'more',count(*)>n) into result
 from (with contacts as materialized (select r.record_id,r.kind,r.scope_id,v.title,v.version_id,v.recorded_at,v.payload,v.change_no,v.accountable_human_id
   from fabrik.record_version v join fabrik.record r using(record_id)
   where v.payload->>'type' in ('Person','Organization')
    and case when p_key='email' then lower(btrim(v.payload->'properties'->>'email'))
     else regexp_replace(v.payload->'properties'->>'telephone','[^0-9+]','','g') end=want
    and v.payload->'properties'->'trashed_at' is null
    and r.deleted_at is null
    and v.change_no=(select max(c.change_no) from fabrik.record_version c where c.record_id=v.record_id))
  select t.*, row_number() over (order by t.change_no desc) rn
  from contacts t where fabrik_private.can_read_record(t.record_id)
  order by t.change_no desc limit n+1) x;
 return result;
end $$;

reset role;
revoke create on schema fabrik from fabrik_reader;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0069-find-then-check') on conflict (id) do nothing;
