create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'file_search_worker_secret',
 'Shared secret the schedule sends to the file-search-worker hosted function');
select vault.create_secret('https://<project reference>.supabase.co', 'file_search_project_url',
 'The project''s own address, for the schedule''s calls to its hosted functions');

select cron.schedule('file-search-work', '* * * * *', 'select file_search.dispatch()');

select cron.schedule('file-search-tally', '* * * * *', 'select file_search.settle_work()');

select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'graph_reader_secret',
 'Shared secret the schedule sends to the graph-reader hosted function')
where not exists (select 1 from vault.decrypted_secrets where name = 'graph_reader_secret');
select cron.schedule('graph-reader', '*/15 * * * *', 'select fabrik_private.graph_reader_dispatch()');

select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'fabrik_jobs_secret',
 'Shared secret the schedule sends to the hosted functions that run jobs')
where not exists (select 1 from vault.decrypted_secrets where name = 'fabrik_jobs_secret');
select cron.schedule('fabrik-jobs', '* * * * *', 'select fabrik_private.jobs_dispatch()');

select cron.schedule('fabrik-sources', '*/15 * * * *', 'select fabrik_private.sources_dispatch()');
select cron.schedule('fabrik-drift', '0 3 * * 0', 'select fabrik_private.drift_dispatch()');

select cron.schedule('fabrik-watch-mail', '*/5 * * * *', 'select fabrik_private.watch_dispatch(''mail'')');
select cron.schedule('fabrik-watch-calendar', '*/15 * * * *', 'select fabrik_private.watch_dispatch(''calendar'')');

select cron.schedule('fabrik-send-later', '* * * * *', 'select fabrik_private.send_later_dispatch()');

select cron.schedule('fabrik-health', '*/5 * * * *', 'select fabrik_private.health_record()');

select jobname, schedule, active from cron.job where jobname in ('fabrik-drift', 'fabrik-health', 'fabrik-jobs', 'fabrik-send-later', 'fabrik-sources', 'fabrik-watch-calendar', 'fabrik-watch-mail', 'file-search-tally', 'file-search-work', 'graph-reader') order by jobname;
select name from vault.decrypted_secrets where name in ('fabrik_jobs_secret', 'file_search_worker_secret', 'file_search_project_url', 'graph_reader_secret') order by name;
