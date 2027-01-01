-- 0089-project-health
-- base: 9bb43c6
-- redeploy: fabrik-apps

set role fabrik_owner;
create table if not exists fabrik_private.health_sample (
 at timestamptz primary key default clock_timestamp(),
 counters jsonb not null check (jsonb_typeof(counters)='object'),
 numbers jsonb not null check (jsonb_typeof(numbers)='object'),
 problems jsonb not null default '[]'::jsonb check (jsonb_typeof(problems)='array')
);
create table if not exists fabrik_private.health_hourly (
 one boolean primary key default true check (one),
 at timestamptz not null,
 database_bytes bigint,
 totals jsonb,
 slowest jsonb
);
alter table fabrik_private.health_sample enable row level security;
alter table fabrik_private.health_hourly enable row level security;
revoke all on fabrik_private.health_sample, fabrik_private.health_hourly from public, anon, authenticated;
grant select, insert, update, delete on fabrik_private.health_sample, fabrik_private.health_hourly to postgres;
reset role;

create or replace function fabrik_private.health_query_name(p_query text, p_normalised boolean default false) returns text
language sql stable set search_path=pg_catalog as $$
 select coalesce(
  (select f.m[2] from regexp_matches(p_query, '"?\m(fabrik[a-z_]*|file_search)\M"?\."?([a-z_][a-z0-9_]*)"?\s*\(', 'g') with ordinality f(m, nth)
   where exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where p.proname=f.m[2]::name and n.nspname=f.m[1]::name)
   order by f.nth limit 1),
  case when p_normalised and p_query ~* '^\s*(select|insert|update|delete|merge|with)\M'
    and p_query !~ '''|--|/\*|\$([^0-9]|$)|(^|[^A-Za-z0-9_$])[0-9]'
   then left(regexp_replace(p_query, '\s+', ' ', 'g'), 120)
   else lower(substring(p_query from '^\s*([A-Za-z]+)')) end)
$$;

create or replace function fabrik_private.health_hour(p_at timestamptz) returns void
language plpgsql set search_path=pg_catalog as $$
declare h fabrik_private.health_hourly; ext text; cur jsonb; least_kept numeric; slow jsonb;
begin
 select * into h from fabrik_private.health_hourly;
 if h.at>p_at-interval '58 minutes' then return; end if;
 begin
  select n.nspname into ext from pg_extension e join pg_namespace n on n.oid=e.extnamespace where e.extname='pg_stat_statements';
  if ext is not null then
   execute format('select jsonb_object_agg(s.queryid::text, jsonb_build_array(s.ms, s.calls)) from (select queryid, round(sum(total_exec_time)::numeric) as ms, sum(calls) as calls
     from %I.pg_stat_statements(false) where dbid=(select oid from pg_database where datname=current_database()) and queryid is not null
     group by queryid order by 2 desc limit 200) s', ext) into cur;
   if h.totals is not null and cur is not null then
    select case when count(*)<200 then 0 else min((value->>0)::numeric) end into least_kept from jsonb_each(h.totals);
    execute format('select coalesce(jsonb_agg(jsonb_build_object(''query'', fabrik_private.health_query_name(t.query, true), ''seconds'', round(d.ms/1000, 1), ''calls'', d.calls) order by d.ms desc), ''[]''::jsonb)
      from (select c.key, case when (c.value->>0)::numeric<coalesce((p.value->>0)::numeric, $3) then (c.value->>0)::numeric else (c.value->>0)::numeric-coalesce((p.value->>0)::numeric, $3) end as ms,
        case when p.value is null and $3>0 then null when (c.value->>1)::numeric<coalesce((p.value->>1)::numeric, 0) then (c.value->>1)::numeric
         else (c.value->>1)::numeric-coalesce((p.value->>1)::numeric, 0) end as calls
       from jsonb_each($1) c left join jsonb_each($2) p on p.key=c.key order by 2 desc limit 5) d
       cross join lateral (select s.query from %I.pg_stat_statements(true) s where s.queryid=d.key::bigint limit 1) t where d.ms>=100', ext)
     into slow using cur, h.totals, least_kept;
   end if;
  end if;
 exception when insufficient_privilege or object_not_in_prerequisite_state or undefined_function or undefined_column then cur:=null; slow:=null;
 end;
 insert into fabrik_private.health_hourly(one, at, database_bytes, totals, slowest)
  values (true, p_at, pg_database_size(current_database()), cur, slow)
  on conflict (one) do update set at=excluded.at, database_bytes=excluded.database_bytes, totals=excluded.totals, slowest=excluded.slowest;
end $$;

create or replace function fabrik_private.health_record(p_at timestamptz default null, p_cap integer default null) returns jsonb
language plpgsql set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare prev fabrik_private.health_sample; t timestamptz:=coalesce(p_at, clock_timestamp()); secs numeric; d record; s record; cap integer;
 cur jsonb; nums jsonb; found jsonb:='[]'; jobs jsonb:='[]'; refused numeric; was numeric; busy numeric; dead bigint; j jsonb;
begin
 select * into prev from fabrik_private.health_sample order by at desc limit 1;
 select xact_commit, xact_rollback, deadlocks, active_time, stats_reset into d from pg_stat_database where datname=current_database();
 cur:=jsonb_build_object('commits', d.xact_commit, 'refused', d.xact_rollback, 'deadlocks', d.deadlocks, 'active_ms', round(d.active_time::numeric), 'reset', d.stats_reset);
 secs:=extract(epoch from t-prev.at);
 if secs>0 and prev.counters->'reset' is not distinct from cur->'reset' and d.xact_rollback>=(prev.counters->>'refused')::bigint
  and d.xact_commit>=(prev.counters->>'commits')::bigint then
  refused:=round((d.xact_rollback-(prev.counters->>'refused')::bigint)/secs, 2);
  dead:=d.deadlocks-(prev.counters->>'deadlocks')::bigint;
  busy:=round(greatest(d.active_time::numeric-(prev.counters->>'active_ms')::numeric, 0)/1000/secs, 2);
 end if;

 cap:=coalesce(p_cap, current_setting('max_connections')::integer);
 select count(*) filter (where a.backend_type='client backend') as connections,
  count(*) filter (where a.mine and a.state='active') as active,
  count(*) filter (where a.mine and a.wait_event_type='Lock') as waiting,
  coalesce(max(extract(epoch from t-a.query_start)) filter (where a.mine and a.wait_event_type='Lock'), 0)::integer as waiting_s,
  coalesce(max(extract(epoch from t-a.query_start)) filter (where a.mine and a.state='active'), 0)::integer as longest_s,
  coalesce(max(extract(epoch from t-a.state_change)) filter (where a.mine and a.state like 'idle in transaction%'), 0)::integer as idle_s,
  (array_agg(a.query order by a.query_start) filter (where a.mine and a.state='active'))[1] as longest,
  (array_agg(a.query order by a.query_start) filter (where a.mine and a.wait_event_type='Lock'))[1] as waiter
 into s
 from (select x.*, x.datname=current_database() and x.pid<>pg_backend_pid() and (x.backend_type='client backend' or x.backend_type like 'pg_cron%') as mine
  from pg_stat_activity x) a;

 if to_regclass('cron.job_run_details') is not null then
  begin
   execute 'with newest as (select r.jobid, r.status, coalesce(r.end_time, r.start_time) as ended, r.runid
      from cron.job_run_details r order by r.runid desc limit 200),
     ended as (select n.*, row_number() over (partition by n.jobid order by n.runid desc) as latest,
       count(*) filter (where n.status=''failed'') over (partition by n.jobid) as failures
      from newest n where n.status in (''succeeded'',''failed'') and n.ended>$1)
    select coalesce(jsonb_agg(jsonb_build_object(''job'', coalesce(c.jobname, ''job ''||e.jobid), ''failures'', e.failures) order by e.jobid), ''[]''::jsonb)
    from ended e left join cron.job c on c.jobid=e.jobid where e.latest=1 and e.status=''failed'''
   into jobs using coalesce(prev.at, t-interval '5 minutes');
  exception when insufficient_privilege or undefined_column then jobs:='[]';
  end;
 end if;

 if not pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') then
  found:=found||jsonb_build_object('kind', 'queries_hidden', 'about', '',
   'what', format('The role %s can''t see other roles'' queries, so waiting, long and slow ones are not recorded', current_user)); end if;
 was:=(prev.numbers->>'refused_per_second')::numeric;
 if refused>=0.5 and was>=0.5 then
  found:=found||jsonb_build_object('kind', 'refused_over_and_over', 'about', '',
   'what', format('The database refused and undid %s calls a second, for 2 recordings in a row', refused)); end if;
 for j in select value from jsonb_array_elements(jobs) loop
  found:=found||jsonb_build_object('kind', 'job_failing', 'about', j->>'job', 'what', format('The scheduled job %s failed', j->>'job')); end loop;
 if s.waiting_s>=60 then
  found:=found||jsonb_build_object('kind', 'waiting_on_a_lock', 'about', '',
   'what', format('%s is waiting for another query to finish, and began %s seconds ago', coalesce(fabrik_private.health_query_name(s.waiter), 'A query'), s.waiting_s)); end if;
 if s.longest_s>=300 then
  found:=found||jsonb_build_object('kind', 'long_running', 'about', '',
   'what', format('%s has run for %s seconds', coalesce(fabrik_private.health_query_name(s.longest), 'A query'), s.longest_s)); end if;
 if s.idle_s>=300 then
  found:=found||jsonb_build_object('kind', 'left_open', 'about', '', 'what', format('A transaction has been left open and idle for %s seconds', s.idle_s)); end if;
 if s.connections>=cap*0.8 then
  found:=found||jsonb_build_object('kind', 'connections_full', 'about', '', 'what', format('%s of the %s connections are in use', s.connections, cap)); end if;

 nums:=jsonb_build_object('refused_per_second', refused, 'busy_sessions', busy, 'deadlocks', dead, 'connections', s.connections, 'max_connections', cap,
  'active', s.active, 'waiting', s.waiting, 'longest_seconds', s.longest_s, 'left_open_seconds', s.idle_s,
  'running', (select coalesce(jsonb_agg(distinct r.name), '[]'::jsonb) from (select fabrik_private.health_query_name(x.query) as name from pg_stat_activity x
    where x.datname=current_database() and x.pid<>pg_backend_pid() and x.state='active' and (x.backend_type='client backend' or x.backend_type like 'pg_cron%')
    order by x.query_start limit 10) r where r.name is not null));
 insert into fabrik_private.health_sample(at, counters, numbers, problems) values (t, cur, nums, found);
 delete from fabrik_private.health_sample where at in (select o.at from fabrik_private.health_sample o where o.at<t-interval '7 days' order by o.at limit 100);
 perform fabrik_private.health_hour(t);
 return jsonb_build_object('at', t, 'numbers', nums, 'problems', found);
end $$;
revoke all on function fabrik_private.health_query_name(text, boolean), fabrik_private.health_hour(timestamptz), fabrik_private.health_record(timestamptz, integer) from public, anon, authenticated, service_role;

create or replace function fabrik.fabrik_project_health() returns jsonb
language plpgsql stable security definer set search_path=pg_catalog set "TimeZone" to 'UTC' as $$
declare a fabrik.actor; t timestamptz:=clock_timestamp(); last fabrik_private.health_sample; h fabrik_private.health_hourly; problems jsonb; gap numeric; what text;
begin
 a:=fabrik_private.read_actor();
 if a.authority_class<>'administrator' then raise exception 'Only an administrator reads the project''s health' using errcode='42501'; end if;
 select * into last from fabrik_private.health_sample order by at desc limit 1;
 select * into h from fabrik_private.health_hourly;
 select coalesce(jsonb_agg(jsonb_build_object('kind', g.kind, 'what', g.what, 'first_at', g.first_at, 'last_at', g.last_at, 'recordings', g.n, 'now', g.last_at=last.at)
   order by g.last_at desc, g.kind, g.about), '[]'::jsonb) into problems
 from (select p->>'kind' as kind, p->>'about' as about, min(x.at) as first_at, max(x.at) as last_at, count(*) as n, (array_agg(p->>'what' order by x.at desc))[1] as what
  from fabrik_private.health_sample x cross join lateral jsonb_array_elements(x.problems) p where x.at>t-interval '65 minutes' group by 1, 2) g;
 if last.at is null then what:='No recording has been made yet';
 elsif last.at<t-interval '15 minutes' then what:=format('The last recording was %s minutes ago, and one is due every 5', round(extract(epoch from t-last.at)/60));
 else
  select max(extract(epoch from x.at-x.before)) into gap from (select y.at, lag(y.at) over (order by y.at) as before from fabrik_private.health_sample y where y.at>t-interval '80 minutes') x;
  if gap>900 then what:=format('No recording was made for %s minutes in the last hour', round(gap/60)); end if;
 end if;
 if what is not null then
  problems:=jsonb_build_object('kind', 'not_recorded', 'what', what, 'first_at', null, 'last_at', last.at, 'recordings', 0, 'now', last.at is null or last.at<t-interval '15 minutes')||problems; end if;
 return jsonb_build_object('checked_at', t, 'recorded_at', last.at, 'ok', problems='[]'::jsonb, 'problems', problems, 'numbers', last.numbers,
  'slowest_last_hour', h.slowest, 'database_bytes', h.database_bytes, 'hourly_at', h.at);
end $$;
revoke all on function fabrik.fabrik_project_health() from public, anon, authenticated;
grant execute on function fabrik.fabrik_project_health() to authenticated;
notify pgrst, 'reload schema';

select cron.schedule('fabrik-health', '*/5 * * * *', 'select fabrik_private.health_record()');

insert into fabrik_private.schema_upgrade(id) values ('0089-project-health') on conflict (id) do nothing;
