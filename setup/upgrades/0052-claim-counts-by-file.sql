-- 0052-claim-counts-by-file
-- base: 1cb5d58
-- redeploy: none

create or replace function fabrik_private.embedding_waiting(p_buckets text[]) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare w jsonb:=file_search.waiting_for_device(p_buckets);
 r jsonb:=file_search.waiting_for_device(array(select x from fabrik_storage.usable_buckets('read') x
  where not x=any(coalesce(p_buckets, '{}'))));
begin
 return jsonb_build_object('waiting', w, 'waiting_for_others', jsonb_build_object(
   'chunks', (r->>'chunks')::bigint, 'sentences', (r->>'sentences')::bigint,
   'at_least', coalesce((r->>'at_least')::boolean, false)));
end $$;
revoke all on function fabrik_private.embedding_waiting(text[]) from public, anon, authenticated;

insert into fabrik_private.schema_upgrade(id) values ('0052-claim-counts-by-file') on conflict (id) do nothing;
