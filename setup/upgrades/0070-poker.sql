-- 0070-poker
-- base: 0122575
-- redeploy: fabrik-apps, poker-seat

set role fabrik_owner;
create table if not exists fabrik_private.poker_hidden (
 record_id uuid primary key references fabrik.record(record_id) on delete cascade,
 hand integer not null check (hand > 0),
 cards jsonb not null check (jsonb_typeof(cards)='object'),
 deck jsonb not null check (jsonb_typeof(deck)='array' and jsonb_array_length(deck)<=52),
 people jsonb not null check (jsonb_typeof(people)='array' and jsonb_array_length(people)<=10),
 updated_at timestamptz not null default clock_timestamp()
);
create table if not exists fabrik_private.poker_seat_link (
 token_hash text primary key check (token_hash ~ '^[0-9a-f]{64}$'),
 record_id uuid not null references fabrik.record(record_id) on delete cascade,
 seat integer not null check (seat between 0 and 9),
 phone_hash text check (phone_hash ~ '^[0-9a-f]{64}$'),
 made_at timestamptz not null default clock_timestamp(),
 ended_at timestamptz
);
create unique index if not exists poker_seat_link_live on fabrik_private.poker_seat_link(record_id,seat) where ended_at is null;
alter table fabrik_private.poker_hidden enable row level security;
alter table fabrik_private.poker_seat_link enable row level security;
revoke all on fabrik_private.poker_hidden, fabrik_private.poker_seat_link from public, anon, authenticated;
grant select on fabrik_private.poker_hidden, fabrik_private.poker_seat_link to fabrik_reader;
grant select, insert, update, delete on fabrik_private.poker_hidden, fabrik_private.poker_seat_link to fabrik_writer;
drop policy if exists poker_hidden_reader_read on fabrik_private.poker_hidden;
create policy poker_hidden_reader_read on fabrik_private.poker_hidden for select to fabrik_reader using (true);
drop policy if exists poker_hidden_writer_all on fabrik_private.poker_hidden;
create policy poker_hidden_writer_all on fabrik_private.poker_hidden for all to fabrik_writer using (true) with check (true);
drop policy if exists poker_seat_link_reader_read on fabrik_private.poker_seat_link;
create policy poker_seat_link_reader_read on fabrik_private.poker_seat_link for select to fabrik_reader using (true);
drop policy if exists poker_seat_link_writer_all on fabrik_private.poker_seat_link;
create policy poker_seat_link_writer_all on fabrik_private.poker_seat_link for all to fabrik_writer using (true) with check (true);

create or replace function fabrik_private.poker_game_of(p_actor uuid, p_record uuid) returns void
language plpgsql stable security definer set search_path=pg_catalog as $$
begin
 if p_record is null or not exists(select 1 from fabrik.record r where r.record_id=p_record and r.deleted_at is null and r.kind='evidence')
  or not fabrik_private.is_own_record(p_actor,p_record) then
  raise exception 'That is not one of your poker games' using errcode='42501';
 end if;
end $$;
revoke all on function fabrik_private.poker_game_of(uuid,uuid) from public, anon, authenticated, service_role;
grant execute on function fabrik_private.poker_game_of(uuid,uuid) to fabrik_reader, fabrik_writer;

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
 on conflict (record_id) do update set hand=excluded.hand,cards=excluded.cards,deck=excluded.deck,updated_at=clock_timestamp()
  where fabrik_private.poker_hidden.hand<excluded.hand;
 return jsonb_build_object('hand',(select h.hand from fabrik_private.poker_hidden h where h.record_id=p_record));
end $$;

create or replace function fabrik.fabrik_poker_link(p_record uuid, p_seat integer, p_end_only boolean, p_hash text) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor;
begin
 perform fabrik_private.lock_writes(); a:=fabrik_private.current_actor();
 perform fabrik_private.poker_game_of(a.actor_id,p_record);
 if p_seat is not null and (p_seat<0 or p_seat>9) then raise exception 'Seats are 0 to 9' using errcode='22023'; end if;
 if p_seat is null and not coalesce(p_end_only,false) then raise exception 'Name the seat to link' using errcode='22023'; end if;
 update fabrik_private.poker_seat_link set ended_at=clock_timestamp()
  where record_id=p_record and ended_at is null and (p_seat is null or seat=p_seat);
 if coalesce(p_end_only,false) then return jsonb_build_object('seat',p_seat,'ended',true); end if;
 if coalesce(p_hash,'') !~ '^[0-9a-f]{64}$' then raise exception 'Give the new link''s SHA-256' using errcode='22023'; end if;
 insert into fabrik_private.poker_seat_link(token_hash,record_id,seat) values(p_hash,p_record,p_seat);
 return jsonb_build_object('seat',p_seat,'linked',true);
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
 return jsonb_build_object('hand',h.hand,'cards',coalesce(h.cards,'{}'::jsonb),'people',coalesce(h.people,'[]'::jsonb),
  'links',coalesce((select jsonb_agg(jsonb_build_object('seat',l.seat,'claimed',l.phone_hash is not null) order by l.seat)
   from fabrik_private.poker_seat_link l where l.record_id=p_record and l.ended_at is null),'[]'::jsonb));
end $$;

create or replace function fabrik.fabrik_poker_board(p_record uuid, p_hand integer, p_count integer) returns jsonb
language plpgsql stable security definer set search_path=pg_catalog as $$
declare a fabrik.actor; h fabrik_private.poker_hidden;
begin
 a:=fabrik_private.read_actor();
 perform fabrik_private.poker_game_of(a.actor_id,p_record);
 select * into h from fabrik_private.poker_hidden where record_id=p_record;
 if not found or h.hand is distinct from p_hand then raise exception 'Hand % is not the one in play',p_hand using errcode='22023'; end if;
 if p_count not in (3,4,5) or jsonb_array_length(h.deck)<p_count then raise exception 'A board holds 3, 4 or 5 cards' using errcode='22023'; end if;
 return jsonb_build_object('cards',(select jsonb_agg(c order by o) from jsonb_array_elements(h.deck) with ordinality d(c,o) where o<=p_count));
end $$;
reset role;
revoke create on schema fabrik from fabrik_reader;
revoke all on function fabrik.fabrik_poker_deal(uuid,integer,jsonb,jsonb,jsonb), fabrik.fabrik_poker_board(uuid,integer,integer),
 fabrik.fabrik_poker_link(uuid,integer,boolean,text), fabrik.fabrik_poker_hidden(uuid) from public, anon, authenticated, service_role;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0070-poker') on conflict (id) do nothing;
