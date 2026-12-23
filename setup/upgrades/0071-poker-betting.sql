-- 0071-poker-betting
-- base: 2ae11d9
-- redeploy: fabrik-apps, poker-seat

set role fabrik_owner;
alter table fabrik_private.poker_hidden add column if not exists play jsonb check (play is null or jsonb_typeof(play)='object');

create or replace function fabrik_private.poker_seat_read(p_hash text, p_phone text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare l fabrik_private.poker_seat_link; h fabrik_private.poker_hidden; seat_name text; last jsonb;
begin
 if coalesce(p_hash,'') !~ '^[0-9a-f]{64}$' or coalesce(p_phone,'') !~ '^[0-9a-f]{64}$' then return null; end if;
 select * into l from fabrik_private.poker_seat_link where token_hash=p_hash and ended_at is null for update;
 if not found or (l.phone_hash is not null and l.phone_hash<>p_phone) then return null; end if;
 if not exists(select 1 from fabrik.record r join fabrik.actor c on c.actor_id=r.created_by
  where r.record_id=l.record_id and r.deleted_at is null and c.enabled) then return null; end if;
 if l.phone_hash is null then update fabrik_private.poker_seat_link set phone_hash=p_phone where token_hash=p_hash; end if;
 select v.payload#>>array['properties','poker','seats',l.seat::text,'name'], v.payload#>'{properties,poker,hands}'->-1 into seat_name, last
  from fabrik.record_version v where v.record_id=l.record_id order by v.version_number desc limit 1;
 select * into h from fabrik_private.poker_hidden where record_id=l.record_id;
 if h.play is not null then last:=nullif(h.play->'hand','null'::jsonb); end if;
 if last is null or last->>'street'='done' or (last->>'number')::integer is distinct from h.hand then
  return jsonb_build_object('seat',coalesce(seat_name,'Seat '||(l.seat+1)),'hand',(last->>'number')::integer,'cards','[]'::jsonb);
 end if;
 return jsonb_build_object('seat',coalesce(seat_name,'Seat '||(l.seat+1)),'hand',h.hand,
  'cards',coalesce(h.cards->(l.seat::text),'[]'::jsonb));
end $$;
revoke all on function fabrik_private.poker_seat_read(text,text) from public, anon, authenticated, service_role;
reset role;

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
 update fabrik_private.poker_hidden set play=p_after, updated_at=clock_timestamp() where record_id=p_record;
 return jsonb_build_object('hand',h.hand);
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
  'links',coalesce((select jsonb_agg(jsonb_build_object('seat',l.seat,'claimed',l.phone_hash is not null) order by l.seat)
   from fabrik_private.poker_seat_link l where l.record_id=p_record and l.ended_at is null),'[]'::jsonb));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_poker_play(uuid,jsonb,jsonb), fabrik.fabrik_poker_hidden(uuid) from public, anon, authenticated, service_role;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0071-poker-betting') on conflict (id) do nothing;
