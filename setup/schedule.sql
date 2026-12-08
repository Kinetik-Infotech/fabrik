-- File search: the schedule that keeps files and chunks moving.
-- Run once, after file-search.sql and after the file-search-worker and file-search hosted
-- functions are deployed, in the SQL Editor as postgres (or through execute_sql).
-- Replace <project reference> first: the 20-character code in the project's web address.

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

-- The worker secret, which only the database and file-search-worker read, and the project's address.
select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'file_search_worker_secret',
 'Shared secret the schedule sends to the file-search-worker hosted function');
select vault.create_secret('https://<project reference>.supabase.co', 'file_search_project_url',
 'The project''s own address, for the schedule''s calls to its hosted functions');

-- Every minute, fail exhausted rows and call file-search-worker while any work waits.
select cron.schedule('file-search-work', '* * * * *', 'select file_search.dispatch()');

-- Every minute, the running counts' changes a minute old folded into each file's tally, at most 10,000 a run.
select cron.schedule('file-search-tally', '* * * * *', 'select file_search.settle_work()');

-- The graph reader's secret, which only the database and graph-reader read, and its schedule: every 15 minutes,
-- call graph-reader while a batch is open, or, once the business's own Anthropic API key is in the Vault, while a part
-- waits and the month's cost is under the cap. Until an administrator sets that key, the call does nothing.
select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'graph_reader_secret',
 'Shared secret the schedule sends to the graph-reader hosted function')
where not exists (select 1 from vault.decrypted_secrets where name = 'graph_reader_secret');
select cron.schedule('graph-reader', '*/15 * * * *', 'select fabrik_private.graph_reader_dispatch()');

-- The jobs secret, which only the database and the hosted functions that run jobs read, and the job queue's schedule:
-- every minute, move each device job that waited past its fallback to the hosted lane, close what is done, and call the
-- hosted function of each kind of job switched on while one waits. Every kind is off until it is switched on.
select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'fabrik_jobs_secret',
 'Shared secret the schedule sends to the hosted functions that run jobs')
where not exists (select 1 from vault.decrypted_secrets where name = 'fabrik_jobs_secret');
select cron.schedule('fabrik-jobs', '* * * * *', 'select fabrik_private.jobs_dispatch()');

-- The sources' schedule: every 15 minutes, a hosted pull for each source whose hosted pulls an administrator switched
-- on, which queues none while every source is off; and each Sunday at 3am, a drift job for each source's objects, which
-- profiles them again on a person's computer and asks Data mapper to look again when a field appeared, went or changed type.
select cron.schedule('fabrik-sources', '*/15 * * * *', 'select fabrik_private.sources_dispatch()');
select cron.schedule('fabrik-drift', '0 3 * * 0', 'select fabrik_private.drift_dispatch()');

-- Keeping a person's own systems current: every 5 minutes, a check of each mailbox an administrator keeps current, which
-- copies only new messages; and every 15 minutes, a fetch of each calendar feed kept on the sources card, which copies
-- its events only when the feed changed. Each calls the source-watch hosted function only while there is one.
select cron.schedule('fabrik-watch-mail', '*/5 * * * *', 'select fabrik_private.watch_dispatch(''mail'')');
select cron.schedule('fabrik-watch-calendar', '*/15 * * * *', 'select fabrik_private.watch_dispatch(''calendar'')');

-- Check: the jobs, and the secrets by name. The secrets' values are never shown.
select jobname, schedule, active from cron.job where jobname in ('fabrik-drift', 'fabrik-jobs', 'fabrik-sources', 'fabrik-watch-calendar', 'fabrik-watch-mail', 'file-search-tally', 'file-search-work', 'graph-reader') order by jobname;
select name from vault.decrypted_secrets where name in ('fabrik_jobs_secret', 'file_search_worker_secret', 'file_search_project_url', 'graph_reader_secret') order by name;
