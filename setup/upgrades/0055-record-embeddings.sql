-- 0055-record-embeddings
-- base: 9576444
-- redeploy: none

create or replace function fabrik.fabrik_record_embeddings(p_rows jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; r record; out jsonb:='[]'::jsonb;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.record_batch_for_device(uuid,text[],jsonb)') is null then
  raise exception 'This project''s file search records each vector on its own: ask the administrator to apply file search''s upgrade 0025-writes-in-batches' using errcode='55000';
 end if;
 for r in select * from file_search.record_batch_for_device(a.actor_id, fabrik_private.embedding_buckets(), p_rows) loop
  if r.outcome='refused' then perform fabrik_private.log_refusal('fabrik_record_embeddings', r.problem, r.bucket, null, null); end if;
  out:=out||jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('kind', r.kind, 'id', r.id, 'outcome', r.outcome, 'problem', r.problem)));
 end loop;
 return jsonb_build_object('recorded', out);
exception when data_exception then
 if sqlstate='22023' then raise; end if;
 raise exception 'Each embedding is 384 numbers, as ''[n,n,...]'': %', sqlerrm using errcode='22023';
end $$;
revoke all on function fabrik.fabrik_record_embeddings(jsonb) from public, anon;
grant execute on function fabrik.fabrik_record_embeddings(jsonb) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0055-record-embeddings') on conflict (id) do nothing;
