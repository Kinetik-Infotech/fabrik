-- 0052-record-embeddings
-- base: da19273
-- redeploy: none
-- fabrik_record_embeddings keeps up to 50 claimed parts' vectors, or the reasons they were not made, in one call, with
-- the person's scopes found once. A computer recorded each vector in a call of its own with fabrik_record_embedding,
-- which found the person's scopes again each time and wrote each vector in a statement of its own: while a business's
-- files were uploaded 4 at a time and embedded on the computer, the project's calls ran past their limit. The fabrik
-- command records each claim's vectors in one call once this is applied, and one at a time before. Needs file search's
-- upgrade 0022-writes-in-batches. The same text is in setup.sql. Safe to run twice. Run as the postgres login.

-- Keeps up to 50 claimed parts' vectors, each 384 numbers as '[n,n,...]', or the reasons they were not made, in one
-- call: p_rows is [{kind, id, embedding}] or [{kind, id, error}], kind chunk or sentence, as the claim gave them. Gives
-- each row's outcome: kept, failed, or passed over for a part another person claimed, whose claim is over 10 minutes
-- old, in a scope where the person may no longer open and change files, or that no longer waits. A vector not of unit
-- length is kept as the reason it was refused. Rows not as described are refused whole. Upgrade 0052-record-embeddings.
create or replace function fabrik.fabrik_record_embeddings(p_rows jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.current_actor();
 if to_regprocedure('file_search.record_batch_for_device(uuid,text[],jsonb)') is null then
  raise exception 'This project''s file search records each vector on its own: ask the administrator to apply file search''s upgrade 0022-writes-in-batches' using errcode='55000';
 end if;
 return jsonb_build_object('recorded', coalesce((select jsonb_agg(jsonb_build_object('kind', r.kind, 'id', r.id, 'outcome', r.outcome))
  from file_search.record_batch_for_device(a.actor_id, fabrik_private.embedding_buckets(), p_rows) r), '[]'::jsonb));
end $$;
revoke all on function fabrik.fabrik_record_embeddings(jsonb) from public, anon;
grant execute on function fabrik.fabrik_record_embeddings(jsonb) to authenticated;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0052-record-embeddings') on conflict (id) do nothing;
