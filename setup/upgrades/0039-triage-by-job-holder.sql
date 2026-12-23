-- 0039-triage-by-job-holder
-- base: ebdfce3
-- redeploy: none

create or replace function fabrik.fabrik_save_triage(p_item_id uuid, p_triage jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; code text; untriaged boolean; held uuid;
begin
 perform fabrik_private.lock_writes();
 a:=fabrik_private.current_actor();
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
