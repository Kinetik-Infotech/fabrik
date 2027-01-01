---
name: project-health
description: Use when fabrik is slow, failing or not answering. That covers "why is fabrik so slow?", "is fabrik healthy?", "check my database" and "watch fabrik for problems". Reads what the project records about itself every 5 minutes, then says what is wrong and what to do. Also sets up an hourly check that alerts an administrator.
---

# Project health

The person's Supabase project records its own counters every 5 minutes, and keeps them for 7 days. The connector's `project_health` tool gives the last hour's problems and the newest numbers. Only an administrator reads it. For anyone else, say that an administrator can ask the same question.

It records counts, times and the names of database functions. It records no one's records or files. It keeps a failed job's name without its error. A slow query's wording is kept only where the database has already taken its values out.

## 1. Check it

Call `project_health` once, with no arguments. Never call it again in a loop, or time other calls to see how slow fabrik is. Each call adds work to a database that may already be struggling.

- `ok` true means no problem in the last hour. Say so in one line, with the time of `recorded_at`.
- Each of `problems` gives its `kind`, `what` happened, `first_at`, `last_at`, and `now`. When `now` is false, it has stopped.
- `numbers` is the newest recording. `slowest_last_hour` gives the queries that took the most time in the hour before `hourly_at`, and is null when the project keeps no query times.

Lead with what is wrong now, then what the person can do. Section 2 gives both.

When the call itself fails or times out, say that fabrik isn't answering. Ask the person to open their project in the Supabase dashboard, and look at its status and its Postgres logs.

## 2. What each problem means

| `kind` | What it means | What to do |
|---|---|---|
| `refused_over_and_over` | One call is being refused and sent again without end | Find the error in the Postgres logs. Restarting the project stops it |
| `job_failing` | A scheduled job's newest run failed | Read the job's error in the Supabase dashboard, under Integrations, then Cron, in the job's own runs. Check fabrik is up to date |
| `waiting_on_a_lock` | One query is waiting for another to finish | Check again in 5 minutes. A `left_open` beside it is the likely cause |
| `long_running` | One query has run for over 5 minutes | See whether `slowest_last_hour` names it too |
| `left_open` | A program began a change and never finished it | Close the program. Restarting the project also ends it |
| `connections_full` | 80% or more of the connections are in use | Close programs connected straight to the database |
| `queries_hidden` | The recordings can't see other programs' queries, so they miss ones that wait or run long | In the dashboard's SQL Editor, run `grant pg_monitor to postgres`. If it is refused, ask Supabase's support |
| `not_recorded` | The recordings stopped, or never began | Check the project isn't paused or restarting, and that its disk isn't full |

The numbers don't say which call is being refused. `running` in `numbers` names what was running at that moment, and a failed call never appears in `slowest_last_hour`. The Postgres logs name the function and the error. The person opens them in the Supabase dashboard, under Logs, then Postgres.

The recordings hold no processor or memory figures. The Supabase dashboard shows both.

A restart stops everything using the project for a few minutes. The person does it, in the dashboard under Project Settings, then General. Never restart a project, and never end a query, yourself.

## 3. Check it every hour

Offer this once, when an administrator asks for fabrik to be watched, or after a problem is found. Do these steps in order.

1. Call `alert_destinations`. When there is none, set one up as the `alerts` skill's section 1 says. Without Slack, the result stays in the task's own session.
2. Show the person the prompt below, with the destination's name in it. Create the task only once they approve, with `create_scheduled_task` in the desktop app, every hour. In claude.ai, give them the prompt to paste into a new scheduled task.
3. Ask them to press Run now once, and to always allow `project_health` and `send_alert` when Claude asks. Never ask them to always allow `run_function`, which can also change fabrik.

The prompt:

> Call fabrik's `project_health` once. Change nothing, and call nothing else to investigate.
>
> When `ok` is true, send nothing and end with "fabrik is healthy".
>
> Otherwise call fabrik's `send_alert` with the destination `<name>`. Title it "fabrik needs attention", or "fabrik had a problem, now over" when `now` is false for every problem. Add one item for each problem. Its title is `what`, and its text is what to do, from section 2 of fabrik's `project-health` skill.
>
> When the call fails or times out, try `send_alert` once with the title "fabrik isn't answering". When the alert isn't sent, say why in your last message, and start that message with "fabrik needs attention".

A task on the computer runs only while the computer is awake and the Claude app is open. The alert goes through the same project, so a project that has stopped answering can't send one. The task's last message then holds the warning.
