-- 0039-triage-by-job-holder
-- base: ebdfce3
-- redeploy: none
-- Only the person holding an item's triage job saves its triage. fabrik.fabrik_save_triage now saves only for an item
-- with no triage yet, named in a triage job claimed by the calling person, while that claim holds. Anything else is
-- refused and logged. fabrik_private.save_triage, which the hosted lane uses, is unchanged. The same text is in
-- setup.sql. Safe to run twice. Run as the postgres login.

-- Keeps what triage says of one item, as fabrik_private.save_triage does, for the person holding the item's triage job:
-- the item is in a scope where they may read and change files, it has no triage yet, and a triage job that names it is
-- claimed by them, with its claim still holding. A refusal is logged.
create or replace function fabrik.fabrik_save_triage(p_item_id uuid, p_triage jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; code text; untriaged boolean; held uuid;
begin
 perform fabrik_private.lock_writes();
 a:=fabrik_private.current_actor();
 -- The job is held before the item, in the order fabrik_finish_job takes them when a failed job marks its items.
 select j.job_id into held from fabrik_private.job j
 where j.kind='triage' and j.state='claimed' and j.claimed_by=a.actor_id and fabrik_private.job_claim_holds(j.claimed_at)
  and j.payload->'items' ? p_item_id::text
 limit 1 for share;
 select s.code, i.triage is null into code, untriaged from fabrik_private.new_item i join fabrik.scope s on s.scope_id=i.scope_id
 where i.item_id=p_item_id for update of i;
 if code is null or not (code=any(array(select fabrik_storage.usable_buckets('read'))))
  or not (code=any(array(select fabrik_storage.usable_buckets('edit')))) then
  return fabrik_private.log_refusal('fabrik_save_triage', 'Refused: no new item by that id is in a scope where you may change files', code, null, null);
 end if;
 if not untriaged or held is null then
  return fabrik_private.log_refusal('fabrik_save_triage', 'Refused: triage is saved by the person holding the item''s triage job', code, null, null);
 end if;
 return fabrik_private.save_triage(p_item_id, p_triage);
end $$;

insert into fabrik_private.schema_upgrade(id) values ('0039-triage-by-job-holder') on conflict (id) do nothing;
