-- 0005-worker-budget
-- base: f07a027

create or replace function file_search.claim_sentences(p_limit integer, p_chars integer)
returns table(sentence_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 with locked as materialized (
  select w.sentence_id, w.body, w.last_attempt_at, w.chunk_id, w.ordinal
  from file_search.chunk_sentence w join file_search.chunk c on c.chunk_id=w.chunk_id
  where w.state='waiting' and c.state='embedded' and file_search.may_try(w.attempts, w.last_attempt_at)
  order by w.last_attempt_at nulls first, w.chunk_id, w.ordinal limit greatest(1, least(p_limit, 50))
  for update of w skip locked),
 picked as materialized (
  select l.sentence_id from (select l.sentence_id, row_number() over k as n, sum(length(l.body)) over k as total
   from locked l
   window k as (order by l.last_attempt_at nulls first, l.chunk_id, l.ordinal rows between unbounded preceding and current row)) l
  where l.n=1 or l.total<=p_chars)
 update file_search.chunk_sentence s set attempts=s.attempts+1, last_attempt_at=clock_timestamp()
 from picked p where s.sentence_id=p.sentence_id
 returning s.sentence_id, s.body
$$;
create or replace function file_search.claim_sentences(p_limit integer)
returns table(sentence_id uuid, body text)
language sql volatile set search_path=pg_catalog as $$
 select * from file_search.claim_sentences(p_limit, 2147483647)
$$;
revoke all on function file_search.claim_sentences(integer,integer), file_search.claim_sentences(integer) from public, anon, authenticated;

do $$
begin
 if exists(select 1 from file_search.schema_upgrade where id='0005-worker-budget') then return; end if;
 update file_search.file_version set state='waiting', attempts=0, last_attempt_at=null, error=null, finished_at=null
 where state='failed' and attempts>=5;
 update file_search.chunk set state='waiting', attempts=0, last_attempt_at=null, error=null
 where state='failed' and attempts>=5;
 update file_search.chunk_sentence set state='waiting', attempts=0, last_attempt_at=null, error=null
 where state='failed' and attempts>=5;
 update file_search.entity set state='waiting', attempts=0, last_attempt_at=null, error=null
 where state='failed' and attempts>=5;
end $$;

insert into file_search.schema_upgrade(id) values ('0005-worker-budget') on conflict (id) do nothing;
