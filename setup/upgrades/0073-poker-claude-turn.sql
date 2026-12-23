-- 0073-poker-claude-turn
-- base: 0dbe461
-- redeploy: fabrik-apps

set role fabrik_owner;
alter table fabrik_private.poker_hidden add column if not exists claude_turn jsonb check (claude_turn is null or jsonb_typeof(claude_turn)='object');
alter table fabrik_private.poker_hidden add column if not exists claude_play jsonb not null default '[]'::jsonb check (jsonb_typeof(claude_play)='array');
reset role;

grant create on schema fabrik to fabrik_writer;
set role fabrik_writer;
create or replace function fabrik.fabrik_poker_deal(p_record uuid, p_hand integer, p_cards jsonb, p_deck jsonb, p_people jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 perform fabrik_private.poker_game_of(a.actor_id,p_record);
 if p_hand is null or p_hand<1 then raise exception 'A hand''s number is 1 or more' using errcode='22023'; end if;
 if jsonb_typeof(p_cards) is distinct from 'object' or jsonb_typeof(p_deck) is distinct from 'array' or jsonb_array_length(p_deck)>52 then
  raise exception 'Give the cards by seat and the deck as a list' using errcode='22023';
 end if;
 if jsonb_typeof(p_people) is distinct from 'array' or jsonb_array_length(p_people)>10 or exists(select 1 from jsonb_array_elements(p_people) e
  where jsonb_typeof(e)<>'number' or (e#>>'{}')::numeric not in (0,1,2,3,4,5,6,7,8,9)) then
  raise exception 'Give the people''s seats as a list of seat numbers' using errcode='22023';
 end if;
 insert into fabrik_private.poker_hidden(record_id,hand,cards,deck,people) values(p_record,p_hand,p_cards,p_deck,p_people)
 on conflict (record_id) do update set hand=excluded.hand,cards=excluded.cards,deck=excluded.deck,claude_turn=null,updated_at=clock_timestamp()
  where fabrik_private.poker_hidden.hand<excluded.hand;
 return jsonb_build_object('hand',(select h.hand from fabrik_private.poker_hidden h where h.record_id=p_record));
end $$;

create or replace function fabrik.fabrik_poker_claude(p_record uuid, p_turn jsonb, p_claim boolean, p_decision jsonb) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; h fabrik_private.poker_hidden; t jsonb; kept jsonb; now_ms bigint:=floor(extract(epoch from clock_timestamp())*1000)::bigint;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 perform fabrik_private.poker_game_of(a.actor_id,p_record);
 select * into h from fabrik_private.poker_hidden where record_id=p_record for update;
 if not found then raise exception 'The game has no hand dealt' using errcode='22023'; end if;
 t:=h.claude_turn; kept:=h.claude_play;
 if p_turn is not null then
  if jsonb_typeof(p_turn) is distinct from 'object' or jsonb_typeof(p_turn->'hand') is distinct from 'number' or jsonb_typeof(p_turn->'index') is distinct from 'number'
   or jsonb_typeof(p_turn->'seat') is distinct from 'number' or jsonb_typeof(p_turn->'advice') is distinct from 'object' then
   raise exception 'Give the turn as a hand, an index, a seat and the advice' using errcode='22023';
  end if;
  if (p_turn->>'hand')::integer is distinct from h.hand then raise exception 'Hand % is not the one dealt',p_turn->>'hand' using errcode='22023'; end if;
  if t is null or t->'hand' is distinct from p_turn->'hand' or t->'index' is distinct from p_turn->'index' then
   t:=jsonb_build_object('hand',p_turn->'hand','index',p_turn->'index','seat',p_turn->'seat','advice',p_turn->'advice','ready_at',now_ms);
  end if;
 end if;
 if coalesce(p_claim,false) and t is not null then t:=t||jsonb_build_object('claimed_at',now_ms); end if;
 if p_decision is not null then
  if jsonb_typeof(p_decision) is distinct from 'object' then raise exception 'Give the decision as an object' using errcode='22023'; end if;
  if t is null or t->'hand' is distinct from p_decision->'hand' or t->'index' is distinct from p_decision->'index' then
   raise exception 'No advice is kept for this action' using errcode='22023';
  end if;
  kept:=kept||jsonb_build_array(p_decision||jsonb_build_object('advice',t->'advice'));
  if jsonb_array_length(kept)>500 then
   kept:=(select jsonb_agg(e order by o) from jsonb_array_elements(kept) with ordinality x(e,o) where o>jsonb_array_length(kept)-500);
  end if;
  t:=null;
 end if;
 update fabrik_private.poker_hidden set claude_turn=t, claude_play=kept, updated_at=clock_timestamp() where record_id=p_record;
 return jsonb_build_object('claude_turn',t);
end $$;
reset role;
revoke create on schema fabrik from fabrik_writer;

grant create on schema fabrik to fabrik_reader;
set role fabrik_reader;
create or replace function fabrik.fabrik_poker_hidden(p_record uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; h fabrik_private.poker_hidden;
begin
 a:=fabrik_private.read_actor();
 perform fabrik_private.poker_game_of(a.actor_id,p_record);
 select * into h from fabrik_private.poker_hidden where record_id=p_record;
 return jsonb_build_object('hand',h.hand,'cards',coalesce(h.cards,'{}'::jsonb),'people',coalesce(h.people,'[]'::jsonb),'play',h.play,
  'claude_turn',h.claude_turn,
  'links',coalesce((select jsonb_agg(jsonb_build_object('seat',l.seat,'claimed',l.phone_hash is not null) order by l.seat)
   from fabrik_private.poker_seat_link l where l.record_id=p_record and l.ended_at is null),'[]'::jsonb));
end $$;

create or replace function fabrik.fabrik_poker_claude_play(p_record uuid) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 a:=fabrik_private.read_actor();
 perform fabrik_private.poker_game_of(a.actor_id,p_record);
 return coalesce((select h.claude_play from fabrik_private.poker_hidden h where h.record_id=p_record),'[]'::jsonb);
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_poker_deal(uuid,integer,jsonb,jsonb,jsonb), fabrik.fabrik_poker_hidden(uuid),
 fabrik.fabrik_poker_claude(uuid,jsonb,boolean,jsonb), fabrik.fabrik_poker_claude_play(uuid)
 from public, anon, authenticated, service_role;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0073-poker-claude-turn') on conflict (id) do nothing;
