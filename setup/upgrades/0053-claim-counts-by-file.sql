-- 0053-claim-counts-by-file
-- base: 1cb5d58
-- redeploy: none
-- fabrik_claim_embedding and fabrik_waiting_embedding count the parts waiting in the scopes the person only reads on
-- their own, as waiting_for_others. They no longer count every scope the person reads and subtract. Each count passes
-- on its at_least. With file search's upgrade 0023-claims-by-index each count stops at 10,000, so a subtraction of two
-- stopped counts would give 0. It works with file search before that upgrade too. The same text is in setup.sql. Safe
-- to run twice. Run as the postgres login.

-- How many parts wait for their vector that the person's computer may make, claimed or not, as waiting. Also how many
-- more wait in the scopes they only read, as waiting_for_others: someone who may add or change files there makes
-- those. Each is counted on its own. With file search's upgrade 0023-claims-by-index each count stops at 10,000, so a
-- subtraction of two stopped counts would give 0. at_least is true when a count stopped. Upgrade
-- 0053-claim-counts-by-file.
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

insert into fabrik_private.schema_upgrade(id) values ('0053-claim-counts-by-file') on conflict (id) do nothing;
