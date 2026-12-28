---
name: records
description: Use when a person, or their agent, works in fabrik's records as themselves. Covers scopes and grants, finding and reading records, history, progress, the audit log and sign-ins. Covers saving records, states, assigned tasks, approvals, the task functions, moving records, limited grants, renaming or deleting a scope, private scopes and access templates. Covers shared logins on the Login card, and adding a person on the Add person card. Covers the connections between what a scope's files name, and finding a routine's version in force. Each task names the connector tool the agent calls, or the database function where the connector has no tool.
---

# fabrik records

This skill is how a signed-in actor works in the records of fabrik, the business's organisational knowledge base. Changes to fabrik are made by fabrik's own agent, `@fabrik:assistant`, which follows this skill's rules on asking before each change. A session with another agent calls it for each change. It passes on the person's answer, quoting their words with the change the agent proposed.

Every task is a call to a tool of the fabrik-apps connector, as the signed-in person: `search`, `get_record`, `list_records`, `save_record`, `link_records`, `unlink_records`, `list_scopes`, `get_reference`, `save_term`, `save_relation_type`, `upload_file` and `read_file`, and `show_records`, `show_board` and `show_graph`, which draw a list, a board and a graph. It also has `remember`, `update_record`, `lookup_by_name`, `delete_record`, `restore_record`, `ingest_document`, `profile_get` and `profile_update` for notes, documents and the person's profile; `project_create`, `project_list`, `project_get`, `project_update`, `project_complete`, `task_create`, `task_update`, `task_list`, `task_get`, `task_ready` and `task_complete` for projects and tasks; `workflow_save`, `workflow_list`, `workflow_get` and `workflow_delete` for workflows; `contact_create`, `contact_lookup`, `contact_update`, `contact_list`, `contact_delete`, `contact_export`, `group_create` and `group_manage` for contacts and groups; `voice_tag_content`, `voice_distil_profile`, `voice_get_conditioning` and `voice_record_feedback` for the person's writing voice; and, for an administrator, `mail_list_mailboxes`, `mail_read`, `mail_search`, `mail_fetch_body` and `mail_fetch_attachment` to read a mailbox set up in fabrik, `mail_save_attachment` to save an attachment into a scope's files, `mail_draft`, `mail_draft_edit`, `mail_draft_list` and `mail_draft_send` for its drafts, `mail_send` and `mail_reply` to send from it without a draft, `mail_signature_set` to set its signatures, `mail_delete` to move its messages to Trash, and `show_mail_setup` to set a mailbox up: the person types its password on that card, never in the chat. `show_logins` shows the Login card. On it a person opens the shared logins of the scopes they read, and an administrator adds, changes and removes them. A password is typed and read on that card alone, never in the chat. `show_add_person` shows the Add person card, on which an administrator adds another person, typing their first password there. Each tool's description gives its arguments. A task the connector has no tool for yet names the database function instead, in the `fabrik` schema, which the connector's `run_function` tool calls as the same person. On a computer with the fabrik plugin, the plugin's `rpc` calls it too, and can write its answer to a `result_file` in the agent folder. fabrik itself decides what each call may see and change, from the actor's grants. A record the actor may not read is absent, and a change the actor may not make is refused.

When the person asks about one customer, supplier or person, the agent shows the entity card with `show_entity`. It shows what every source fabrik copies holds about them, as the `fabrik:sources` skill's section 10 says. `query_copies` answers a question from a source's copies. `show_sources_setup` shows the sources card, where an administrator types a system's key.

When the person asks for an email from a mailbox in fabrik, draft it first with `mail_draft`. Tell them it's in the mailbox's Drafts folder. Send that draft with `mail_draft_send` only once they approve sending it. Use `mail_send` and `mail_reply` only when the person asks to send without a draft. Set a mailbox's signatures with `mail_signature_set`. For an HTML file the person gives, read it and pass its text as `html`.

When an email should go later, or again each day, week or month, call `show_send_later` with the email, the time and their time zone. Only their press of Approve on that card schedules it. Never offer a scheduled task to send an email, and never say the email is scheduled before the card reports it. To change one that waits, show the card again with its `send_id` in `replaces`. `send_later_list` says what is waiting to go. An email there takes no attachment and no reply: save a draft for those.

When the person asks for a social media post, call `show_send_later` with the post in `post`, and the time in `at` when it goes later. `social_accounts` gives the network and account. Only their press of Approve or Post now on that card posts it. When Windsor.ai isn't connected, show `show_social_setup`, and never ask for the key.

Read an email attachment's text with `mail_fetch_attachment`. It reads text files, PDFs, Word documents and Excel workbooks straight from the mailbox, and saves nothing. When its `outcome` is `no_text`, the file has no text to read, such as a scanned PDF: say so. When the person wants the file itself, download it into the agent folder with the plugin's `mail_download_attachment`, then give its full path.

Save an attachment into a scope with `mail_save_attachment` only when it should stay in fabrik. First tell the person the attachment's name, the scope and the path, and save it once they approve. An attachment saved as part of a source's copy needs no approval of its own. The person approved the copy when the source was set up. File search then reads a PDF's text, so `read_file` reads it and `search` finds it.

Each step's **Person** line, in the supporting files this file's last section lists, says what the person asks for, and which connector tool answers it.

The **records** are activities, decisions, evidence and models, each in a **scope**. A record never changes in place: each change saves a new **version**, and every version stays in the record's history. fabrik's work records data model sets the rules each kind follows.

A call to a tool looks like this, with the tool's own argument names:

```json
{"tool": "list_scopes", "arguments": {"limit": 100}}
```

A call to a database function looks like this, with the function's own argument names:

```json
{"tool": "run_function", "arguments": {"function": "fabrik_get_actor", "args": {}}}
```

A connector without `run_function` has not been updated yet. An administrator updates it with the `fabrik:update` skill, on a computer with the fabrik plugin. Anyone else asks an administrator to update it.

## Choose the mode

The person chooses the mode.

- **Human only:** the person follows the Person lines of the supporting files, without the agent. They do each step with the connector's tools. A step the connector has no tool for is the agent's.
- **AI guided:** the person asks the agent to guide them. Before each step, the agent says what the step does and shows the Person line. It follows its own line with the person watching, or asks the person to follow theirs. It stops for the person's approval at the end of each stage.
- **Human directed:** the person tells the agent what to do. The agent follows its lines for each step the person directs.

Each step in the supporting files gives a **Person** line and an **Agent** line.

With the agent, the person's own instruction replaces a rule of this skill, such as the order of the reads. The agent names the rule once and does as told. A refusal from fabrik or a tool still stands, and the agent gives it to the person with what they can do instead. An autonomous agent follows the Agent lines, in human directed mode, with the person accountable for it as the person.

## Where each section is

This file holds the mode. Every other section is in one of the skill's supporting files, read with `read_skill`, `name` `records` and the file's `path`, such as `references/reading-and-saving.md`. A pointer such as "the `records` skill's section 3" or "the `records` skill's problems" lands in the file this list names. Read the file before the task it covers.

**`references/reading-and-saving.md`**, how the actor reads records and saves, approves, answers and deletes them, and reads the audit log:

- Section 1. The actor, their scopes and grants
- Section 2. Reading
- Section 3. Saving a version
- Section 4. An activity's state
- Section 5. Approving another actor's change
- Section 6. Answering a question
- Section 7. Deleting a record
- Section 8. The audit log

**`references/tasks-and-scopes.md`**, owners and assignees, sign-ins, the task functions, moving records, adding, renaming and deleting scopes, limited grants and earlier sessions:

- Section 9. An activity's owner and a task's assignee
- Section 10. Who has signed in
- Section 11. Task functions
- Section 12. Moving records to another scope
- Section 13. Adding a scope
- Section 14. Renaming a scope
- Section 15. A grant limited to a person's own records
- Section 16. Deleting an empty scope
- Section 17. Earlier sessions

**`references/connections.md`**, the connections between what a scope's files name, how a part is read for them, and how far along the business's own work is:

- Section 18. Connections in a file's parts
- Section 19. Reading a part for its connections
- Section 24. How far along the business's own work is

**`references/access.md`**, private scopes, access templates, shared logins and adding a person:

- Section 20. Private scopes
- Section 21. Access templates
- Section 22. Shared logins
- Section 23. Adding a person

**`references/routines-and-problems.md`**, the routine in force, files, finish order, and what each refusal means:

- The routine in force
- Files
- Problems with records
- Problems with moves, scopes and grants
- Finish order
- Problems with finish dates

**`references/search-results.md`**, how a search's results are shaped, and how a file is deleted for good.
