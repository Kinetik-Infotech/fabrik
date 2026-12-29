-- 0083-record-names-in-order
-- base: 70e0645
-- redeploy: none

create or replace function fabrik.fabrik_record_extractions(p_rows jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; b text[]; held record; r jsonb; ch uuid; ok boolean; f jsonb; t jsonb; res jsonb; outcome text; reason text;
 dropped integer; out jsonb:='[]'::jsonb; seen uuid[]:='{}'; mine uuid[];
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.release_graph_claims(uuid,uuid[])') is null then
  raise exception 'This project''s file search reads connections in a hosted function alone: ask the administrator to apply file search''s upgrade 0026-connections-on-the-device' using errcode='55000';
 end if;
 if jsonb_typeof(coalesce(p_rows,'null'))<>'array' or jsonb_array_length(p_rows) not between 1 and 10 then
  raise exception 'p_rows is a list of 1 to 10 parts, each {part_id, entities, relations}, {part_id, error} or {part_id, release: true}' using errcode='22023';
 end if;
 if exists (select 1 from jsonb_array_elements(p_rows) x where jsonb_typeof(x)<>'object' or coalesce(x->>'part_id','') !~ '^[0-9a-f-]{36}$'
   or not (x ? 'entities' or x ? 'error' or x ? 'release')) then
  raise exception 'Each row names its part_id and holds entities and relations, an error, or release' using errcode='22023';
 end if;
 b:=fabrik_private.connection_buckets();
 if to_regprocedure('file_search.hold_names(jsonb)') is not null then
  mine:=array(select c.chunk_id from file_search.chunk c join storage.objects o on o.id=c.object_id
   where c.chunk_id=any(array(select (x->>'part_id')::uuid from jsonb_array_elements(p_rows) x))
    and c.graph_claimed_by=a.actor_id and c.graph_claimed_at>=clock_timestamp()-interval '10 minutes'
    and not c.graph_read and o.bucket_id=any(b)
   order by c.chunk_id for update of c);
  select * into held from file_search.hold_names((select jsonb_agg(file_search.trim_extraction(g.v->'entities',g.v->'relations') order by y.place)
   from (select distinct on ((x.v->>'part_id')::uuid) x.v,x.place from jsonb_array_elements(p_rows) with ordinality x(v,place)
    where (x.v->>'part_id')::uuid=any(mine) order by (x.v->>'part_id')::uuid,x.place) y
   cross join lateral fabrik_private.fit_glossary(y.v->'entities',coalesce(y.v->'relations','[]'::jsonb)) g(v)
   where y.v ? 'entities' and not (y.v ? 'error' or coalesce((y.v->>'release')::boolean,false))));
 end if;
 for r in select x from jsonb_array_elements(p_rows) x loop
  ch:=(r->>'part_id')::uuid; dropped:=0; reason:=null;
  continue when ch=any(seen);
  seen:=seen||ch;
  select true into ok from file_search.chunk c join storage.objects o on o.id=c.object_id
  where c.chunk_id=ch and (mine is null or ch=any(mine)) and c.graph_claimed_by=a.actor_id and c.graph_claimed_at>=clock_timestamp()-interval '10 minutes'
   and not c.graph_read and o.bucket_id=any(b)
  for update of c;
  if ok is null then
   outcome:='passed over';
  elsif coalesce((r->>'release')::boolean,false) then
   perform file_search.release_graph_claims(a.actor_id,array[ch]);
   outcome:='released';
  elsif r ? 'error' then
   reason:=left(coalesce(nullif(btrim(r->>'error'),''),'No reason given'),2000);
   perform file_search.fail_extraction(ch,reason);
   perform file_search.release_graph_claims(a.actor_id,array[ch]);
   outcome:='failed';
  else
   begin
    f:=fabrik_private.fit_glossary(r->'entities',coalesce(r->'relations','[]'::jsonb));
    t:=file_search.trim_extraction(f->'entities',f->'relations');
    dropped:=coalesce(jsonb_array_length(f->'dropped'),0)+coalesce(jsonb_array_length(t->'dropped'),0);
    res:=file_search.save_extraction(ch,t->'entities',t->'relations',a.actor_id,a.display_name,false);
    outcome:=case when (res->>'saved')::boolean then 'saved' else 'not saved' end;
    if outcome='not saved' then reason:=res->>'reason'; end if;
   exception when others then
    reason:=left(sqlerrm,2000);
    perform file_search.fail_extraction(ch,reason);
    perform file_search.release_graph_claims(a.actor_id,array[ch]);
    outcome:='failed';
   end;
  end if;
  ok:=null;
  out:=out||jsonb_build_array(jsonb_build_object('part_id',ch,'outcome',outcome)
   ||case when reason is not null then jsonb_build_object('reason',reason) else '{}'::jsonb end
   ||case when outcome='saved' then jsonb_build_object('entities',res->'entities','relations',res->'relations','dropped',dropped) else '{}'::jsonb end);
 end loop;
 if to_regprocedure('file_search.hold_names(jsonb)') is not null then
  perform file_search.delete_unsupported_of(held.entities,held.relations);
 end if;
 return jsonb_build_object('recorded',out);
end $$;
revoke all on function fabrik.fabrik_record_extractions(jsonb) from public, anon;
grant execute on function fabrik.fabrik_record_extractions(jsonb) to authenticated;

insert into fabrik_private.schema_upgrade(id) values ('0083-record-names-in-order') on conflict (id) do nothing;
