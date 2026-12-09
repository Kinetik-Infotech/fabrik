-- 0055-record-embeddings
-- base: 9576444
-- redeploy: none
-- fabrik_record_embeddings keeps up to 50 claimed parts' vectors, or the reasons they were not made, in one call, with
-- the person's scopes found once. A computer recorded each vector in a call of its own with fabrik_record_embedding,
-- which found the person's scopes again each time and wrote each vector in a statement of its own: while a business's
-- files were uploaded 4 at a time and embedded on the computer, the project's calls ran past their limit. The fabrik
-- command records each claim's vectors in one call once this is applied, and one at a time before. Each part it refuses
-- is logged as a refusal, as fabrik_record_embedding logs one. Needs file search's upgrade 0025-writes-in-batches. The same text is in setup.sql. Safe to run twice. Run as the postgres login.

-- Keeps up to 50 claimed parts' vectors, each 384 numbers as '[n,n,...]', or the reasons they were not made, in one
-- call: p_rows is [{kind, id, embedding}] or [{kind, id, error}], kind chunk or sentence, as the claim gave them. Gives
-- each row's outcome: kept; failed, for a vector not of unit length, kept as the reason it was refused; passed over,
-- for a part that no longer waits; or refused, with its problem, for a part fabrik_record_embedding refuses: one
-- another person claimed, whose claim is over 10 minutes old, or in a scope where the person may no longer open and
-- change files. Each refused part is logged as a refusal, as fabrik_record_embedding logs one. Rows not as described
-- are refused whole. Upgrade 0055-record-embeddings.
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
 -- A vector that fits the shape check but does not read, such as 1.2.3, is refused as fabrik_record_embedding refuses it.
 if sqlstate='22023' then raise; end if;
 raise exception 'Each embedding is 384 numbers, as ''[n,n,...]'': %', sqlerrm using errcode='22023';
end $$;
revoke all on function fabrik.fabrik_record_embeddings(jsonb) from public, anon;
grant execute on function fabrik.fabrik_record_embeddings(jsonb) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0055-record-embeddings') on conflict (id) do nothing;
