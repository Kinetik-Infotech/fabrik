---
name: outstanding
description: Use when a person asks "What is outstanding?", says Dashboard or home, asks for a status update, or greets the agent. Shows the person's events and open tasks on fabrik's home card.
---

# Outstanding

Outstanding shows a person what is theirs to do in fabrik. Their tasks are the open tasks assigned to them, and the open tasks they own that nobody is assigned to. A task is open until it is completed or cancelled.

"What is outstanding?", "Dashboard" and "home" are one request. The Dashboard button above the message box sends "What is outstanding?". The Dashboard button at the end of each card sends "Dashboard". The agent never asks which dashboard the person means.

## 1. Show the home card

The agent calls the connector's `show_home` with no arguments, then ends the turn with no question. It adds no lead-in and says nothing about what the card holds.

The card reads the person's events and tasks from fabrik itself, as the person. Its title is Dashboard. The line under it names the business, and says whether the person is an administrator. Under the heading Tasks, three tabs count the person's open tasks, the overdue ones and those due this week. Each task shows its project, its due day and a tag: Overdue, Due today, In progress, Paused or Pending.

On the card the person opens a task, and starts, pauses or completes it once they press Yes. They also open its project's board.

Above the tasks, the card shows the month as a calendar, with the events of each calendar the person reads. Today is marked. Under the calendar are today's events, and pressing another day shows that day's. Pressing an event shows its details. Earlier, Today and Later change the month.

The card ends with five buttons. New task adds a task on the card. Calendar sends "Show my calendar.", which the `calendar` skill answers. Projects sends "Show my projects.", Logins sends "Show my shared logins." and Help sends "Help". The line under the buttons says what the last press did.

Under the heading Waiting, the card shows a New row when items have arrived that the person hasn't been shown. It counts those that look like phishing, those to act on, the promises and those to know, and the noise. Its button sends "Show what's new.", which section 2 answers.

It shows an Objectives row there while the person has a result in the agent's hands. Each line says how one is going, and the first thing it needs from them. Its button sends "How are my objectives going?", which the `objectives` skill answers.

It shows a Work row there while the business's own work waits in the scopes the person reads. That work is files waiting for their text, parts waiting to be found by meaning or read for connections, and jobs. Each line says how many were done in the last hour, and who does them. Its button sends "How far along is fabrik's work?", which section 3 answers.

Under the heading Waiting to go, the card lists what an administrator approved to go later. Each email shows its subject and time, and each social media post its caption and time. Cancel stops one. A repeating one's next shows Not approved yet, and goes only once the person presses Approve. An email that failed is one of the person's tasks, named Email not sent or Email may not have gone. A post that failed is one too, named Post not sent or Post may not be out.

When the person asks in words what failed or what waits for approval, the agent calls `send_later_list`. It names each one that failed, with its reason, and each whose state is `to_approve`.

When `show_home` is refused, the agent's whole reply is fabrik's own message, as it came.

## 2. Show what's new

When the person asks "Show what's new.", the agent calls `fabrik_waiting_items` through `run_function`. It lists the items in the order the function gives them, and counts the noise. Items that look like phishing come first, then those that ask for action and the promises, then those to know. It shows a suspect item as the card rules say, with no link and no offer to save or download its attachments.

- **In Claude Code:** it shows them on the new-items card, as the plugin's card rules say.
- **Elsewhere:** it gives each item on one line. The line holds who it is from or its title, triage's summary, and any due date.

Then it calls `fabrik_mark_notified` through `run_function`, with `p_item_ids` set to the `item_id` of each item shown and each id in `noise_ids`. When no item waits, it says so in one line.

## 3. Say how far along fabrik's work is

When the person asks "How far along is fabrik's work?", or how far along the business's files are, the agent calls `fabrik_work_status` through `run_function`. It answers as section 24 of the `records` skill's `references/connections.md` says, one line for each kind that waits. It never answers from `fabrik_waiting_jobs` alone. That counts jobs, and drops to nothing once connections are on, while the parts still wait.

## 4. When the session has no `show_home`

The fabrik connector isn't connected in this session. The agent says so in one line and gives the step that adds it:

1. In Claude, open **Settings**, then **Connectors**, and add a custom connector named `fabrik` at the connector's address, which setup gave.
2. Claude opens the sign-in page. The person signs in with their fabrik email and password, then chooses **Allow**.
3. In a new session, the person presses Dashboard again.

The agent does not list the tasks as text in place of the card.
