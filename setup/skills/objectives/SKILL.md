---
name: objectives
description: Use when a person asks about the business's constitution, or who owns fabrik. It covers the purpose, the boundaries, the risk accepted, the capital available and what fabrik may do without asking. It writes the constitution with the owner, one question at a time, and saves it once they approve. It also names the owner and passes ownership on.
---

# The constitution

A business's **constitution** is one record that says what the business is for and where its limits are. Every conversation reads it with the person's profile, so the agent works within it from its first reply.

The connector's tools do each read and save, as the signed-in person:

| The person asks to | Tool |
|---|---|
| read the constitution, or who the owner is | `constitution_get` |
| write or change the constitution | `constitution_save` |
| name the owner, or pass ownership on | `run_function` |

## 1. The constitution

### What it holds

- **The purpose:** what the business is for, in the owner's words, in at most 4,000 characters.
- **The boundaries:** at most 20 limits the business never crosses, such as "Never sell on credit". Each has a short id.
- **The risk:** the risk the owner accepts, in their words.
- **The capital:** an amount, its currency and what it covers: a month, a quarter, a year or one total. It can be left out.
- **What fabrik may do without asking:** only adding a task for an approved proposal can be allowed. fabrik always asks before it sends, pays, books, buys, accepts terms or deletes, and no constitution changes that.
- **The review limits:** one review of an objective saves 1 to 3 proposals. Between 1 and 50 may wait for a decision at once.

A project has one constitution. It is a decision record in General titled `Constitution: <business name>`. A constitution the owner deleted with `delete_record` is not in force, and is still the project's one constitution until `restore_record` brings it back.

### Who changes it

Only the owner saves, deletes or restores the constitution, and fabrik refuses anyone else, whatever their grants. The owner is one person, always an administrator. Setup names the first administrator.

When someone who isn't the owner asks to change the constitution, the agent calls `constitution_get` and tells them who the owner is. It saves nothing, and tries no other tool.

### Writing it

1. The agent calls `constitution_get`. With no owner, it follows "The owner" below first. When the person isn't the owner, it tells them who is, and stops.
2. It asks for the purpose: "What is the business for?" It asks one question in each reply, and waits for the answer.
3. It asks for each boundary: "What should the business never do?" After each answer it asks whether there is another, until the person has no more.
4. It asks what risk the owner accepts, such as the most they'd lose on one decision.
5. It asks what capital is available, and over what period. The person may say none.
6. It asks: "When you approve a proposal, should I add its task without asking again?"
7. It calls `constitution_save` with `preview` true, and shows the whole constitution in plain words. That is the purpose, each boundary, the risk, the capital and the answer to step 6.
8. Once the owner approves, it calls `constitution_save` again without `preview`, and gives the saved version's number.

The first save takes `name`, the business's name, and `purpose`. The agent takes the name from the business profile, and asks for it when there is none.

### Changing it

The owner names what changes. The agent calls `constitution_save` with only those parts, first with `preview` true. A part left out is kept. `boundaries` replaces the whole list, so the agent sends every boundary that stays, each with the id it already has. It saves once the owner approves, and gives the new version's number.

### The owner

- **Reading:** `constitution_get` answers `owner`, with `name` and `you`, or null while no owner is named.
- **Naming:** an install with several administrators may have no owner yet. An administrator names one with `run_function` and `fabrik_name_owner`, giving `p_actor`, the owner's actor id from `fabrik_find_people`. The agent says who will own fabrik and that only they can then change it, and waits for approval.
- **Passing it on:** only the owner passes ownership on, to another administrator, with `fabrik_transfer_ownership` and `p_to`. The agent says who will own fabrik and that the person gives up the right to change the constitution, and waits for approval.

fabrik refuses to disable the owner or to lower their authority. They pass ownership on first. The audit log, `fabrik_get_audit`, shows each naming and each transfer.

### Working within it

`profile_get` answers `constitution` at the start of each conversation: the purpose, the boundaries and what fabrik may do without asking. The agent treats each boundary as a refusal. When a request would cross one, it says which boundary, and doesn't do the work. It asks the person before any action the constitution marks `ask`. When `profile_get` answers `constitution_unread`, the constitution could not be read. The agent then asks before every action, until `constitution_get` answers.
