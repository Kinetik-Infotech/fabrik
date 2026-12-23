-- 0072-poker-betting-kept-first
-- base: e12ebb4
-- redeploy: fabrik-apps

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_poker_play(p_record uuid, p_before jsonb, p_after jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; h fabrik_private.poker_hidden;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 perform fabrik_private.poker_game_of(a.actor_id,p_record);
 if jsonb_typeof(p_after) is distinct from 'object' or jsonb_typeof(p_after->'seats') is distinct from 'array'
  or coalesce(jsonb_typeof(p_after->'hand'),'missing') not in ('object','null') then
  raise exception 'Give the betting as seats and a hand' using errcode='22023';
 end if;
 select * into h from fabrik_private.poker_hidden where record_id=p_record for update;
 if not found then raise exception 'The game has no hand dealt' using errcode='22023'; end if;
 if jsonb_typeof(p_after->'hand')='object' and (p_after#>>'{hand,number}')::integer is distinct from h.hand then
  raise exception 'Hand % is not the one dealt',p_after#>>'{hand,number}' using errcode='22023';
 end if;
 if h.play is not null and h.play is distinct from p_before then
  raise exception 'The game''s record was changed outside the poker tools' using errcode='40001';
 end if;
 if h.play is null and p_before->'hand' is distinct from 'null'::jsonb then
  raise exception 'The game began before its betting was kept' using errcode='40001';
 end if;
 update fabrik_private.poker_hidden set play=p_after, updated_at=clock_timestamp() where record_id=p_record;
 return jsonb_build_object('hand',h.hand);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;
revoke all on function fabrik.fabrik_poker_play(uuid,jsonb,jsonb) from public, anon, authenticated, service_role;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0072-poker-betting-kept-first') on conflict (id) do nothing;
