-- 0019-sweep-indexes
-- base: e178952
-- redeploy: none

create index if not exists chunk_waiting_object on file_search.chunk(object_id) where state='waiting' and attempts<5;
create index if not exists sentence_waiting_object on file_search.chunk_sentence(object_id) where state='waiting' and attempts<5;
create index if not exists chunk_exhausted on file_search.chunk(last_attempt_at) where state='waiting' and attempts>=5;
create index if not exists sentence_exhausted on file_search.chunk_sentence(last_attempt_at) where state='waiting' and attempts>=5;

insert into file_search.schema_upgrade(id) values ('0019-sweep-indexes') on conflict (id) do nothing;
