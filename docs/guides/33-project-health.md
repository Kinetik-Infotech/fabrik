<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# When fabrik is slow

<!-- Also called: why is fabrik slow; fabrik is not responding; is fabrik healthy; database health; diagnostics; high CPU; project health; watch fabrik for problems -->

Ask Claude "Why is fabrik so slow?" and it tells you what is wrong in your Supabase project and what to do about it. You need to be an administrator.

Your project records its own counters every 5 minutes, such as how many calls it refused and how long each query has waited. It keeps them for 7 days. They hold none of your records or files.

## What it finds

- A call that is refused and sent again without end.
- A scheduled job that fails.
- A query that waits for another, or runs for over 5 minutes.
- A change that a program began and never finished.
- Connections that are nearly used up.
- Queries that the recordings aren't allowed to see.
- Recordings that have stopped.

Claude also gives the queries that took the most time in the last hour, where your project keeps query times.

## Checking every hour

Say "Watch fabrik for problems". Claude shows you a scheduled task that checks once an hour, and creates it when you approve. It sends an alert to the place in Slack you choose, and sends nothing while fabrik is healthy. [Alerts from scheduled tasks](32-alerts.md) explains how to choose the place.

A task on your computer runs only while the computer is awake and the Claude app is open. If your project has stopped answering, the alert can't be sent. The task's own session then holds the warning.

## What it can't see

The recordings hold no processor or memory figures, and they don't name the call being refused. The Supabase dashboard has both. Each error is under Logs, then Postgres.

Claude never restarts your project. You do that in the dashboard, under Project Settings, then General. A restart stops everything using the project for a few minutes.
