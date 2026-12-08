-- File search's upgrade 0020-work-tally. A count of a file's connections that a version's change makes can miss what a
-- statement beside it changes and has not yet committed. Session one marks three of a file's parts unread by the graph and holds
-- its transaction open, while a newer version of the file arrives in session two, whose count sees those parts still
-- read. Once both commit, settle_work counts the file again, and its running count is what its rows give. run.sh's
-- jobs step runs setup, then session one, with this file's update, held open beside version, then check.
\set QUIET on
\set ON_ERROR_STOP on
\if :{?part}
\else
\echo 'FAIL work-tally-race.sql needs -v part=setup|version|check'
\quit
\endif
select :'part'='setup' as is_setup, :'part'='version' as is_version, :'part'='check' as is_check \gset
\if :is_setup
insert into storage.buckets(id, name) values ('tally_race', 'tally_race') on conflict do nothing;
set session_replication_role=replica;
insert into storage.objects(id, bucket_id, name, metadata)
 values ('0a17a11e-0000-4000-8000-000000000001', 'tally_race', 'race.md', '{"eTag":"r1"}');
set session_replication_role=origin;
insert into file_search.file_version(version_id, object_id, content_tag, bucket_id, name)
 values ('0a17a11e-0000-4000-8000-0000000000a1', '0a17a11e-0000-4000-8000-000000000001', 'r1', 'tally_race', 'race.md');
insert into file_search.chunk(version_id, object_id, ordinal, body, graph_read)
 select '0a17a11e-0000-4000-8000-0000000000a1', '0a17a11e-0000-4000-8000-000000000001', g, 'A part read for the graph.', true
 from generate_series(0,9) g;
update file_search.file_version set state='extracted', finished_at=clock_timestamp()
 where version_id='0a17a11e-0000-4000-8000-0000000000a1';
\endif
\if :is_version
insert into file_search.file_version(object_id, content_tag, bucket_id, name)
 values ('0a17a11e-0000-4000-8000-000000000001', 'r2', 'tally_race', 'race.md');
\endif
\if :is_check
do $t$
declare got jsonb; want bigint; before bigint;
begin
 select w.waiting into want from file_search.work_connections(array['0a17a11e-0000-4000-8000-000000000001'::uuid]) w;
 before:=(file_search.work_counts(array['tally_race'], array['tally_race'], null)->'connections'->>'waiting')::bigint;
 update file_search.work_change set at=at-interval '2 minutes' where not settled;
 perform file_search.settle_work();
 got:=file_search.work_counts(array['tally_race'], array['tally_race'], null)->'connections';
 if (got->>'waiting')::bigint<>want then
  raise exception 'FAIL the running count of the file''s connections is % once settled, where its rows give %', got->>'waiting', want; end if;
 raise notice 'ok - a newer version beside three parts unread by the graph left the count at %, and once settled it is %, what the rows give', before, got->>'waiting';
end $t$;
\endif
