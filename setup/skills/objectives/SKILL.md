---
name: objectives
description: "Use when a person wants a result and the way to it isn't plain, such as \"Reduce our debtor days\". It may be bigger, such as \"Improve our working capital\". The agent finds out what stands in the way, decides what to do, gives the work to agents, and reports back once the result is achieved. Also use when a person asks how an objective is going, to carry on with one, or to stop one. It covers the business's constitution too: its purpose and limits, writing or changing it, and who owns fabrik."
---

# The constitution and objectives

A business's **constitution** is one record that says what the business is for, how it behaves and where its limits are. Every conversation reads it with the person's profile, so the agent works within it from its first reply.

An **objective** is a result the person wants and hands to the agent, without saying how to reach it. The agent works out how. It keeps going until the result is achieved, then reports back.

The connector's tools do each read and save, as the signed-in person:

| The person asks to | Tool |
|---|---|
| read the constitution, or who the owner is | `constitution_get` |
| write or change the constitution | `constitution_save` |
| name the owner, or pass ownership on | `run_function` |
| hand over an objective, change it or stop it | `objective_save` |
| see how their objectives are going | `objective_list` |
| have work start or carry on | `objective_work`, then `objective_note` |

## 1. The constitution

### What it holds

- **The purpose:** what the business is for, in the owner's words, in at most 4,000 characters.
- **The principles:** at most 7 statements of how the business behaves and what it wants to be known for, such as "I only sell what I use myself". Each has a short id, a title of at most 60 characters and a text of at most 600. They are the owner's reputation, written down.
- **The boundaries:** at most 20 limits the business never crosses, such as "Never sell on credit". Each has a short id.
- **The risk:** the risk the owner accepts, in their words.
- **The capital:** an amount, its currency and what it covers: a month, a quarter, a year or one total. It can be left out.

fabrik always asks before it sends, pays, books, buys, accepts terms or deletes, and no constitution changes that.

A project has one constitution. It is a decision record in General titled `Constitution: <business name>`. A constitution the owner deleted with `delete_record` is not in force, and is still the project's one constitution until `restore_record` brings it back.

### Who changes it

Only the owner saves, deletes or restores the constitution, and fabrik refuses anyone else, whatever their grants. The owner is one person, always an administrator. Setup names the first administrator.

When someone who isn't the owner asks to change the constitution, the agent calls `constitution_get` and tells them who the owner is. It saves nothing, and tries no other tool.

### Writing it

1. The agent calls `constitution_get`. With no owner, it follows "The owner" below first. When the person isn't the owner, it tells them who is, and stops.
2. It asks for the purpose: "What is the business for?" It asks one question in each reply, and waits for the answer.
3. It asks for the principles: "What do you want the business to be known for?" It then offers a draft of three to five principles, each a title and a sentence in the owner's words. It writes them from the answer, the business profile and the person's writing voice. It asks what to change, and keeps only the ones the owner approves. The owner may have none.
4. It asks for each boundary: "What should the business never do?" After each answer it asks whether there is another, until the person has no more.
5. It asks what risk the owner accepts, such as the most they'd lose on one decision.
6. It asks what capital is available, and over what period. The person may say none.
7. It calls `constitution_save` with `preview` true, and shows the whole constitution in plain words. That is the purpose, each principle, each boundary, the risk and the capital, in that order.
8. Once the owner approves, it calls `constitution_save` again without `preview`, and gives the saved version's number.

A principle says how the business chooses. A boundary says what it refuses. When the owner gives a principle as a boundary, or a boundary as a principle, the agent says which it reads as and asks. "Small and careful before big" is a principle. "Never spend over £5,000 before the first sale" is a boundary.

The first save takes `name`, the business's name, and `purpose`. The agent takes the name from the business profile, and asks for it when there is none.

### Changing it

The owner names what changes. The agent calls `constitution_save` with only those parts, first with `preview` true. A part left out is kept. `principles` and `boundaries` each replace their whole list, so the agent sends every principle or boundary that stays, each with the id it already has. It saves once the owner approves, and gives the new version's number.

### The owner

- **Reading:** `constitution_get` answers `owner`, with `name` and `you`, or null while no owner is named.
- **Naming:** an install with several administrators may have no owner yet. An administrator names one with `run_function` and `fabrik_name_owner`, giving `p_actor`, the owner's actor id from `fabrik_find_people`. The agent says who will own fabrik and that only they can then change it, and waits for approval.
- **Passing it on:** only the owner passes ownership on, to another administrator, with `fabrik_transfer_ownership` and `p_to`. The agent says who will own fabrik and that the person gives up the right to change the constitution, and waits for approval.

fabrik refuses to disable the owner or to lower their authority. They pass ownership on first. The audit log, `fabrik_get_audit`, shows each naming and each transfer.

### Working within it

`profile_get` answers `constitution` at the start of each conversation: the purpose, the principles, the boundaries and the actions fabrik asks about first.

The agent chooses by the principles. Among the choices the boundaries allow, it takes the one that fits the principles best, in what it proposes, drafts and recommends for the business. That covers a supplier it picks, a listing it words and a reply it drafts. When a principle decides a choice, it says which one. When a request goes against a principle, it names the principle and asks whether to go on. It does the work once the person says to, since a principle isn't a refusal.

The agent treats each boundary as a refusal. When a request would cross one, it says which boundary, and doesn't do the work. It asks the person before any action the constitution marks `ask`. When `profile_get` answers `constitution_unread`, the constitution could not be read. The agent then asks before every action, until `constitution_get` answers.

## 2. Objectives

### An objective, or a task

"Reduce our debtor days" is an objective. The person has said what they want, and nobody yet knows what will get it. The work is finding that out.

"Chase the overdue invoices" is a task, and "Move the office to the new address" is a project. The steps are plain from the sentence, so the agent does them with the `projects` skill.

When the person gives a list of steps, the agent asks what the steps are for. The answer is often the objective: "What would be better if every invoice were chased?"

### Taking it on

1. The agent repeats the result in one sentence, in the person's own words. It asks a question only when it can't tell which result they mean.
2. It calls `objective_save` with `name`, `result` and `preview` true, and shows them what it will save. In the same reply it says what their approval covers. The agent decides the tasks and gives them to agents without asking about each one. It still asks before anything is sent, paid, booked, bought, accepted or deleted.
3. In Claude Code, the first objective comes with an offer to carry on while the person is away, as "Carrying on while the person is away" says. One approval covers both.
4. Once they approve, it saves the objective and starts work in the same conversation.

The person doesn't have to say how it will be measured. The agent finds out where things stand first. Then it says what it would count as achieving the result, such as "Debtor days are at or under 35 for two months running, down from 47 today". The person agrees that once, and the agent saves it with `objective_save` as `achieved_when`.

Everyone who reads General reads an objective saved there. When the work needs records from a scope fewer people read, such as finance, the agent offers to save the objective in that scope.

### Doing the work

`objective_work` gives everything known so far. The agent reads all of it, then goes round these steps:

1. **Find out why things are as they are.** For debtor days, it reads the invoices, the payments, the emails about them and each customer's terms. It looks for the few causes that account for most of the problem. It says which facts it read and where, and marks a guess as a guess. When it can't read what it needs, it asks the person for that one thing, such as connecting the accounts system.
2. **Choose what to do.** It picks the approach most likely to move the result, for the least cost and risk, within the constitution. Between approaches the boundaries allow, it takes the one that fits the principles best. It saves the approach and why it should help, naming the principle that decided the choice. It never repeats one that was dropped unless something has changed, and then it says what.
3. **Give out the work.** It adds each piece of work with `task_create`, in the objective's project, naming the `agent` that does it. In Claude Code it starts the `fabrik:worker` agent for each task that can run by itself, side by side where they don't depend on each other. Elsewhere it does the tasks itself. A task only the person can do is assigned to them, and is in `needs_you` too. `objective_work` gives a task somebody else added, linked or changed in `others_tasks`. The agent shows it to the person, and starts it only once they approve.
4. **Check whether the result moved.** It reads the result again from the same place as before, and saves it as `progress` with the figure and the date. When an approach needs time to show, it sets `waiting` and the date to look again.
5. **Keep it, drop it or change it.** An approach that helped is `kept`, and the agent offers to make it a routine when it should go on happening. When one didn't help, the agent sets it to `dropped` with what it did. Then the agent goes back to step 1 with what it learned.

A worker's brief gives the task, the objective and what done looks like. It also gives the constitution's principles and boundaries, since the worker reads neither by itself.

It calls `objective_note` after each thing it learns or finishes, so a conversation that ends early loses nothing. When it stops for now, it gives `finished` true.

Before a task sends or changes anything outside fabrik, the agent sets the task to in progress. It completes the task straight after. A task found in progress may already have been done, so the agent checks before it does it again.

### A bigger result

"Improve our working capital" is the same thing one level up. The agent may find that the money is tied up in late payments and in slow stock. It then sets a smaller objective for each with `objective_save` and `part_of`, and works on each one. These need no approval, since the person approved the result they serve. The agent tells the person it has set them.

There are at most three levels. When the person already has an objective that belongs under a bigger one, the agent joins it with `part_of`, and doesn't start another. Achieving the smaller ones doesn't achieve the bigger one. The agent checks the bigger result by itself.

### What the person is asked about

Sending, paying, booking, buying, accepting terms and deleting always wait for the person. The agent gets as much as it can ready first, then asks about it together. For twelve reminders, it shows all twelve, each with its recipient and its words, and asks once. The approval covers those twelve and nothing else. When the person takes one out, the rest go.

Everything the agent needs from the person goes in `needs_you`, in any state, so the home card and their next conversation show it. It carries on with the work that doesn't wait on them. It sets `stuck` only when nothing can go on without them.

### Carrying on while the person is away

fabrik starts no conversation by itself. In the Claude desktop app, the agent offers one scheduled task for all the person's objectives: "Each weekday at 7am, Claude can carry on with your objectives. It runs only while this computer is on and the Claude app is open." When the person approves, it creates the task with the desktop app's `create_scheduled_task`, for weekdays at 7am, with this prompt:

> Carry on with my fabrik objectives, as the objectives skill says. Take each one objective_list gives as due. Read, search, gather and draft, and save fabrik records, tasks, notes and drafts for them. Leave anything that sends, pays, books, buys, accepts terms or deletes for me, and say in needs_you what waits.

It then asks the person to run the task once while they're there, so that Claude asks for the permissions it needs. When the work needs nothing kept on the computer, the person can make the same task in the cloud. It then runs with the computer off.

In a scheduled run, the agent takes each objective whose `due` is true, the smaller ones before the bigger. It passes over one that waits for a later date, and one another conversation holds.

### Saying it is achieved

1. The agent reads the result again, and holds it against `achieved_when`. When the person hasn't agreed that yet, it asks them first.
2. In Claude Code, it gives a second agent the claim, the evidence and where each figure was read. It leaves out its own reasoning, and asks that agent to prove the claim wrong. Elsewhere it looks for what would prove the claim wrong itself.
3. It calls `objective_note` with `state` `achieved` and an `outcome`. The outcome says where things were and where they are now, and what made the difference. It also says what was tried and dropped, and what else could explain the change.
4. It tells the person, in this conversation or at the start of their next one. Only then does it call `objective_note` with `reported` true. fabrik refuses `reported` on an objective that isn't achieved.

When the evidence shows the result can't be reached within the limits, the agent sets `stuck`. It says what it tried, and what would have to change.

### How is it going?

The agent calls `objective_list`, and says for each one where the result stands, what is being tried and what it needs from the person. It leaves out the tools, the ids and the count of tasks.

### Changing or stopping one

The person who set an objective, or fabrik's owner, changes it. The agent saves a change to the result, the date or what counts as achieving it with `objective_save`, once they approve. "Stop working on our debtor days" is an approval: the agent saves it with `stopped` true. It also cancels the open tasks in its project with `task_update`, and says what was left unfinished.

Stopping a bigger objective doesn't stop the smaller ones under it. The answer lists those still being worked on in `still_open`. The agent names them and asks which to stop too, then stops each one the person chooses in the same way.

Only the person who set an objective, or fabrik's owner, moves it to another scope, and moving records there takes an administrator.
