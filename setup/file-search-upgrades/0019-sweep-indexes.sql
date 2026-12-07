-- 0019-sweep-indexes
-- base: e178952
-- redeploy: none
-- Two kinds of index, for work the schedule runs every minute. The job sweep, fabrik's upgrade 0044-bounded-job-sweep,
-- looks up the waiting chunks and sentences of one file at a time, by object_id. expire_exhausted, run from dispatch(),
-- fails each chunk and sentence that waits after five attempts; their only partial indexes held rows with fewer than
-- five attempts, so each run read every chunk and sentence: about 550 MB a minute for a project with two million
-- sentences waiting, to find none. Each now has an index of the rows that wait after five attempts, which is empty while
-- nothing has failed. Building the indexes blocks writes to file_search.chunk and file_search.chunk_sentence while they
-- build. The same text is in file-search.sql. Safe to run twice. Run as postgres.

create index if not exists chunk_waiting_object on file_search.chunk(object_id) where state='waiting' and attempts<5;
create index if not exists sentence_waiting_object on file_search.chunk_sentence(object_id) where state='waiting' and attempts<5;
create index if not exists chunk_exhausted on file_search.chunk(last_attempt_at) where state='waiting' and attempts>=5;
create index if not exists sentence_exhausted on file_search.chunk_sentence(last_attempt_at) where state='waiting' and attempts>=5;

insert into file_search.schema_upgrade(id) values ('0019-sweep-indexes') on conflict (id) do nothing;
