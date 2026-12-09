-- 0058-dismiss-failed-jobs
-- base: 23fe9c7
-- redeploy: fabrik-apps
-- An administrator dismisses failed jobs with fabrik_dismiss_jobs, once a failure's cause is gone, up to 50 at once. A
-- dismissed job keeps its row, its error and its claims, with dismissed_at and dismissed_by, and leaves
-- fabrik_waiting_jobs' failed list. The audit log gives each as job_dismissed. The same text is in setup.sql. Safe to
-- run twice. Run as postgres.

-- A failed job an administrator dismissed, with fabrik_dismiss_jobs: when, and by whom. Only a failed job is dismissed,
-- and it keeps its row, its error and its claims. Upgrade 0058-dismiss-failed-jobs.
alter table fabrik_private.job add column if not exists dismissed_at timestamptz;
alter table fabrik_private.job add column if not exists dismissed_by uuid;
alter table fabrik_private.job drop constraint if exists job_dismissed_failed,
 add constraint job_dismissed_failed check ((dismissed_at is null and dismissed_by is null)
  or (state='failed' and dismissed_at is not null and dismissed_by is not null));
-- The failed list reads only the failed jobs not dismissed, newest first, and the audit log reads a time range of
-- dismissals.
create index if not exists job_failed_open on fabrik_private.job(finished_at desc) where state='failed' and dismissed_at is null;
create index if not exists job_dismissed on fabrik_private.job(dismissed_at) where dismissed_at is not null;

-- How many jobs wait, by lane and kind: those the person may claim as waiting, and those in the scopes they read that
-- wait for someone else, or for a hosted function, as waiting_for_others. An administrator also gets the 50 newest failed
-- jobs in the scopes they read that no one dismissed.
create or replace function fabrik_private.jobs_waiting(p_actor fabrik.actor) returns jsonb
language sql stable security definer set search_path=pg_catalog as $$
 with b as (select fabrik_private.embedding_buckets() as mine, array(select fabrik_storage.usable_buckets('read')) as readable),
 open as (
  select j.lane, j.kind, j.lane in ('device','session') and s.code=any(b.mine)
    and (not j.admin_only or p_actor.authority_class='administrator') as claimable
  from fabrik_private.job j join fabrik.scope s on s.scope_id=j.scope_id cross join b
  where j.state in ('waiting','claimed') and j.attempts<5 and s.code=any(b.readable)),
 counted as (select o.claimable, o.lane, o.kind, count(*) as n from open o group by 1, 2, 3)
 select jsonb_build_object(
  'waiting', coalesce((select jsonb_agg(jsonb_build_object('lane', c.lane, 'kind', c.kind, 'jobs', c.n) order by c.lane, c.kind)
   from counted c where c.claimable), '[]'::jsonb),
  'waiting_for_others', coalesce((select jsonb_agg(jsonb_build_object('lane', c.lane, 'kind', c.kind, 'jobs', c.n) order by c.lane, c.kind)
   from counted c where not c.claimable), '[]'::jsonb))
  ||case when p_actor.authority_class='administrator' then jsonb_build_object('failed', coalesce((select jsonb_agg(
   fabrik_private.job_json(j) order by j.finished_at desc) from (select f.* from fabrik_private.job f
   join fabrik.scope s on s.scope_id=f.scope_id cross join b where f.state='failed' and f.dismissed_at is null and s.code=any(b.readable)
   order by f.finished_at desc limit 50) j), '[]'::jsonb)) else '{}'::jsonb end
$$;
revoke all on function fabrik_private.jobs_waiting(fabrik.actor) from public, anon, authenticated;

-- Dismisses the failed jobs p_jobs names, 1 to 50, for an administrator, once a failure's cause is gone. A dismissed job
-- keeps its row, its error and its claims, and leaves fabrik_waiting_jobs' failed list. It still counts as a pull that
-- ended, so the same pull is not queued again within 15 minutes of its failure. The whole call is refused, and logged,
-- for a person who is not an administrator, or when one of the jobs is missing, in a scope the administrator does not
-- read, not failed, or already dismissed, naming the first such job. Dismissing is final: a job that should run again
-- is queued again by whatever queued it. The audit log gives each as job_dismissed, with the administrator as its actor.
-- Answers how many it dismissed, then the jobs that wait, as fabrik_waiting_jobs does. Upgrade 0058-dismiss-failed-jobs.
create or replace function fabrik.fabrik_dismiss_jobs(p_jobs uuid[]) returns jsonb
language plpgsql volatile security definer set search_path=pg_catalog as $$
declare a fabrik.actor; readable text[]; bad record; n integer;
begin
 a:=fabrik_private.current_actor();
 if a.authority_class is distinct from 'administrator' then
  return fabrik_private.log_refusal('fabrik_dismiss_jobs', 'Refused: only an administrator dismisses failed jobs', null, null, null);
 end if;
 if coalesce(cardinality(p_jobs), 0)=0 then raise exception 'Name the failed jobs to dismiss' using errcode='22023'; end if;
 if cardinality(p_jobs)>50 then raise exception 'Dismiss 50 jobs at most in one call' using errcode='22023'; end if;
 if array_position(p_jobs, null) is not null then raise exception 'Name each job by its id' using errcode='22023'; end if;
 readable:=array(select fabrik_storage.usable_buckets('read'));
 perform 1 from fabrik_private.job j where j.job_id=any(p_jobs) order by j.job_id for update;
 select x.id, j.job_id is null or not coalesce(s.code=any(readable), false) as unseen, j.state, j.dismissed_at, s.code
 into bad
 from unnest(p_jobs) with ordinality x(id, o)
 left join fabrik_private.job j on j.job_id=x.id left join fabrik.scope s on s.scope_id=j.scope_id
 where j.job_id is null or not coalesce(s.code=any(readable), false) or j.state<>'failed' or j.dismissed_at is not null
 order by x.o limit 1;
 if bad.id is not null then
  return fabrik_private.log_refusal('fabrik_dismiss_jobs',
   case when bad.unseen then format('Refused: no failed job you may read has the id %s', bad.id)
    when bad.dismissed_at is not null then format('Refused: job %s was already dismissed', bad.id)
    else format('Refused: job %s is %s, not failed. Only a failed job is dismissed', bad.id, bad.state) end,
   case when not bad.unseen then bad.code end, null, null);
 end if;
 update fabrik_private.job set dismissed_at=clock_timestamp(), dismissed_by=a.actor_id where job_id=any(p_jobs);
 get diagnostics n=row_count;
 return jsonb_build_object('dismissed', n)||fabrik_private.jobs_waiting(a);
end $$;
revoke all on function fabrik.fabrik_dismiss_jobs(uuid[]) from public, anon;
grant execute on function fabrik.fabrik_dismiss_jobs(uuid[]) to authenticated;

-- Each claim of a job and its end, for the audit log: job_claimed, and job_done, job_released or job_failed, with the
-- person who claimed it as the actor; and each failed job dismissed, job_dismissed, with the administrator who dismissed
-- it as the actor, from upgrade 0058-dismiss-failed-jobs.
create or replace function fabrik_private.job_events(p_from timestamptz, p_to timestamptz)
returns table(at timestamptz, k text, event text, scope_id uuid, actor_id uuid, subject text, details jsonb)
language sql stable security definer set search_path=pg_catalog as $$
 select c.claimed_at, 'j:'||c.claim_id::text, 'job_claimed', j.scope_id, c.claimed_by, j.kind||' job',
  jsonb_build_object('job_id', j.job_id, 'lane', j.lane, 'kind', j.kind, 'claim_id', c.claim_id)
 from fabrik_private.job_claim c join fabrik_private.job j on j.job_id=c.job_id where c.claimed_at>=p_from and c.claimed_at<p_to
 union all
 select c.ended_at, 'k:'||c.claim_id::text, case c.outcome when 'done' then 'job_done' when 'released' then 'job_released' else 'job_failed' end, j.scope_id, c.claimed_by,
  j.kind||' job', jsonb_build_object('job_id', j.job_id, 'lane', j.lane, 'kind', j.kind, 'claim_id', c.claim_id, 'error', c.error)
 from fabrik_private.job_claim c join fabrik_private.job j on j.job_id=c.job_id where c.ended_at>=p_from and c.ended_at<p_to
 union all
 select j.dismissed_at, 'u:'||j.job_id::text, 'job_dismissed', j.scope_id, j.dismissed_by, j.kind||' job',
  jsonb_build_object('job_id', j.job_id, 'lane', j.lane, 'kind', j.kind, 'error', j.error)
 from fabrik_private.job j where j.dismissed_at>=p_from and j.dismissed_at<p_to
$$;
revoke all on function fabrik_private.job_events(timestamptz,timestamptz) from public, anon, authenticated;
grant execute on function fabrik_private.job_events(timestamptz,timestamptz) to fabrik_reader;
notify pgrst, 'reload schema';

insert into fabrik_private.schema_upgrade(id) values ('0058-dismiss-failed-jobs') on conflict (id) do nothing;
