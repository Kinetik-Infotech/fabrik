# fabrik records: tasks and scopes

This part of the `records` skill covers owners and assignees, sign-ins, the task functions, moving records, adding, renaming and deleting scopes, limited grants and earlier sessions. The skill's `SKILL.md` gives the tools, the mode and where every other section is.

## 9. An activity's owner and a task's assignee

Every activity has one owner, the person accountable for it. The owner is an enabled person in fabrik who can read activities in the activity's scope.

A save names the owner in `owner_actor_id`, and fabrik writes the owner's name into `owner_label`. A save with no owner, or with an owner who is not such a person, is refused. A new activity made with `save_record` is owned by the person the actor answers to, unless `fields` names an owner. A blocker or deliverable made with `fabrik_add_blocker` or `fabrik_add_deliverable` is owned by its task's owner.

A task can also be assigned to one person: a person in fabrik who can read activities in its scope. The assignee is the person doing the task, and the owner the person accountable for it.

**Setting an owner.** Setting or changing an owner is a new version of the activity, as section 3 describes, with `owner_actor_id` set to the person's `actor_id`. It needs `edit`. Owning an activity gives the person no grant.

- **Responsible:** the actor, and the person accountable for them.
- **Person:** names the person who owns the activity.
- **Agent:**
  1. Calls `fabrik_find_people` with `p_scope_id`, the activity's scope, and `p_name`, the words of the name the person gave.
  2. When more than one fits, lists their names and asks the person which they mean. When none fits, says so, and that an administrator can add them to fabrik or give them read in the scope.
  3. Calls `fabrik_set_owner` with `p_preview` true and the person's name as `p_person`. Shows the save as section 3 describes, with the owner's name in place of their id, and the name of the owner it replaces.
  4. Saves only when the person agrees, with the preview's request, as section 3 describes.
- **Evidence:** the saved version, and the activity's history, where `owner_actor_id` is among the changed fields.

**Activities without a valid owner.** `fabrik_find_unowned` with `p_scope_id` lists the activities in the scope that the actor may read and that lack a valid owner. That is an activity whose latest version has no owner, or an owner who is no longer an enabled person who can read the scope. Each item carries `record_id`, `index`, `title`, `activity_kind`, `owner_actor_id` and `owner_label`, the name saved on it, as text.

- **Responsible:** the administrator, after any change to grants.
- **Person:** names the owner of each activity listed.
- **Agent:**
  1. Calls `fabrik_find_unowned` for each scope the actor may read that holds activities.
  2. For each activity listed, shows its index, title and the name saved in `owner_label`, and the person in `fabrik_find_people` whose name matches it, if one does.
  3. Asks the person who owns each, and sets each owner with `fabrik_set_owner`, as "Setting an owner" describes, only with the person's approval.
  4. Calls `fabrik_find_unowned` again, and reports what it still lists.
- **Evidence:** each call's result, quoted, and each saved version.

**Assigning a task.** Assigning, reassigning and removing an assignee is a new version of the task, as section 3 describes, with `assignee_actor_id` set to the person's `actor_id`, or null. It needs `edit`, or `create` for a new task. Being assigned a task gives the person no grant.

- **Responsible:** the actor, and the person accountable for them.
- **Person:** names the person the task is for.
- **Agent:**
  1. Calls `fabrik_find_people` with `p_scope_id`, the task's scope, and `p_name`, the words of the name the person gave. It lists the people a task in that scope can be assigned to, `{"actor_id", "display_name"}`, and none when the actor cannot read the scope.
  2. When more than one fits, lists their names and asks the person which they mean. When none fits, says so, and that an administrator can give that person read in the scope.
  3. Calls `fabrik_assign` with `p_preview` true and the person's name as `p_person`, and shows the save as section 3 describes, with the assignee's name, never their id. A reassignment also names the person the task moves from.
  4. Saves only when the person agrees, with the preview's request, as section 3 describes.
- **Evidence:** the saved version, and the task's history, where `assignee_actor_id` is among the changed fields.

**The tasks assigned to the actor.** `fabrik_get_assigned` lists the tasks assigned to the actor that they may read, at their latest version, soonest finish first. It leaves out completed and cancelled tasks unless `p_include_closed` is true. Each item carries `record_id`, `scope_id`, `scope_name`, `title`, `version_id`, `version_number`, `index`, `state`, `description`, `completion_requirements`, `baseline_finish_at`, `forecast_finish_at`, `overdue_seconds`, `blockers`, `parent` (`{"record_id", "title"}` or null) and `unfinished_dependencies`, a count. Paging passes the answer's `cutoff` as `p_cutoff` and its `next_cursor` as `p_cursor`, while the answer has one.

- **Responsible:** the actor.
- **Person:** asks what is theirs to do.
- **Agent:** calls `fabrik_get_assigned`, and reads a task the person picks with `get_record`.
- **Evidence:** each call's result, quoted.

**AI guided:** the agent shows the person each assignment before saving it, and waits for their approval.

## 10. Who has signed in

`fabrik_get_sign_ins` lists each person and agent with a fabrik login, latest activity first. It needs an administrator. Anyone else is refused with `Administrator required`.

Each item carries `actor_id`, `actor_name`, `actor_kind`, `authority_class`, `enabled`, `email`, `login_created_at`, `last_sign_in_at`, `last_active_at`, `open_sessions` and `latest_session` (`{"signed_in_at", "user_agent", "ip"}` or null). `last_sign_in_at` changes only when the person signs in again. `last_active_at` is the latest time a session was renewed, which happens about once an hour while it is in use.

- **Responsible:** an administrator.
- **Person:** asks who has used fabrik, or when someone last used it.
- **Agent:**
  1. Calls `fabrik_get_sign_ins` with no arguments: `{"function": "fabrik_get_sign_ins", "schema": "fabrik", "args": {}}`.
  2. Shows each actor's name, kind, last activity and last sign-in in UK time, and their open sessions. An actor with no sign-in is shown as never signed in.
  3. For sign-ins and sign-outs over a period, reads the audit log, as section 8 describes.
- **Evidence:** the call's result, quoted.

**AI guided:** the agent gives the person each actor's sign-ins, and waits for them before the next step.

## 11. Task functions

Each task function makes one change to a record and saves it as section 3 describes. The connector has a tool for some: `get_record` for `fabrik_show_record`, `save_record` for `fabrik_add_record` and `fabrik_change_record`, `link_records` for `fabrik_link` and `fabrik_link_many`, and `unlink_records` for `fabrik_unlink`. The agent calls the others as functions.

- A record is named by its record id, or by its exact title in any case, among the records the actor may read. A title names the one record not deleted with `delete_record` that has it, and a record deleted that way only when no record not deleted has it. A title that fits more than one is refused, with each one's title, scope, last save and id, and `deleted` beside each deleted one.
- A scope is named by its id, its code or its name.
- A record keeps its other fields and its links, unless the function changes them.
- The grant is the actor's live grant that covers the change, soonest expiry first. A person who is an administrator needs none.
- `preview` true, or `p_preview` true on a function, saves nothing, and returns `request`, `authorisation_id` and `actions`: the exact request and grant the save would use. Without it, the function saves, and returns the saved version.
- An actor whose every save needs a person's approval gets the preview, and is refused the save. An administrator approves the preview's request, as section 5 describes.

| Function | Arguments | The change |
|---|---|---|
| `get_record` | `record` | None. It reads the latest version, its scope's name, and each link with the title and index of its target's latest version. |
| `save_record`, to add | `scope`, `kind`, `title`, `reason`, `fields`, `parent` | A new record. A field not given is empty, and a new task's `task_type` is `work`. `parent` names its plan. |
| `save_record`, to change | `record`, `reason`, `fields`, `title` | The fields given, and the title when one is given. |
| `fabrik_set_state` | `p_record`, `p_state`, `p_reason`, `p_note` | An activity's state, as section 4 sets out. `p_note` is the completion note. |
| `link_records` | `record`, `links`, `reason` | One or several links saved as one version, each to the target's latest version. `links` is a list of `{"target", "relation", "note", "locator"}`, at most 200. Each replaces the record's link of that relation to the same record, and a `parent` replaces the parent. A list that names one link twice is refused. |
| `unlink_records` | `record`, `target`, `relation`, `reason` | The record's link of that relation to the target, removed. |
| `fabrik_assign` | `p_record`, `p_person`, `p_reason` | A task's assignee, by words of their name, as section 9 describes. Null removes the assignee. |
| `fabrik_set_owner` | `p_record`, `p_person`, `p_reason` | An activity's owner, by words of their name, as section 9 describes. |
| `fabrik_add_blocker` | `p_task`, `p_title`, `p_requirements`, `p_reason` | A blocker under the task's plan, at the task's index with `-B` and the next number. `p_requirements` is what clears it. The task depends on it and lists it in `blockers`. |
| `fabrik_add_deliverable` | `p_task`, `p_title`, `p_requirements`, `p_reason` | A deliverable under the task's plan, at the task's index and the next letter. The task depends on it. |
| `fabrik_clear_blocker` | `p_blocker`, `p_note`, `p_evidence`, `p_reason` | The blocker started if pending or paused, then completed with the note and a `supports` link to the evidence record `p_evidence`, and taken out of each task's `blockers`. |

`fabrik_add_blocker`, `fabrik_add_deliverable` and `fabrik_clear_blocker` make their saves together, all or none. Their preview lists the saves, with no requests. An actor whose every save needs an approval makes each save with the single-save functions instead. The evidence that a blocker is cleared is saved first, as an evidence record.

- **Responsible:** the actor, and the person accountable for them.
- **Person:** names the record and the change, and approves the preview before the save is made.
- **Agent:** calls the tool or function with `preview` or `p_preview` true, and shows the person the change as section 3 describes. When the person agrees, it calls the tool again without `preview`. For a function with no tool, it calls `fabrik_save_version` with the preview's `request` and `authorisation_id`, unchanged. A function that makes several saves, it calls once without `p_preview`, after the person agrees.
- **Evidence:** the preview, and the saved version.

**AI guided:** the agent shows the person each preview before the save, and waits for their approval.

## 12. Moving records to another scope

A person who is an administrator can move a set of records from one scope to another. A private scope's owner moves records into and out of it, as section 20 describes. Each record keeps its id, its versions, its links and its history. Its scope changes, and the move is logged.

- Every record in a move is in the same scope.
- Every link to or from a record in the move is from or to another record in the move. Each link between a record in the move and a record outside it is named in `outside_links`, and the move is refused. Add it to the move, or save a version without the link.
- `refused` names each record that is deleted, holds a glossary term or a record kind of the data dictionary, or is named by a live grant or an unused approval. The move is then refused. An administrator revokes such a grant first, with `fabrik_revoke_authorisation`.
- `losing_access` lists each person and agent who can read a record in the old scope and cannot read it in the new one. `gaining_access` lists the reverse. Each entry names the records.
- The move is refused if anything in the preview has changed. Preview it again.
- Files stay in their scope. A record that names a file in the old scope keeps that name.

- **Responsible:** the person who is an administrator, or, in a private scope, its owner.
- **Person:** names the records, the scope to move them to, and the reason.
- **Agent:**
  1. Asks for the reason, then calls `fabrik_preview_move` with `p_records`, a list of titles or record ids, `p_to_scope` and `p_reason`.
  2. Shows the person the records, the two scopes, `outside_links`, `refused`, `losing_access` and `gaining_access`, in plain words. When `outside_links` or `refused` is not empty, says what to add, link or revoke, and previews again.
  3. Waits for the person's agreement.
  4. Calls `fabrik_move_records` with the preview, unchanged, as `p_request`. The answer names each record moved, the two scopes, the time and the reason.
- **Evidence:** the preview, and the move's answer. The audit log, section 8, lists each record moved as `record_moved`.

**AI guided:** the agent shows the person the preview before the move, and waits for their approval.

## 13. Adding a scope

A person who is an administrator can add a scope. The database makes its private bucket for files, and the audit log shows it as `scope_created`, with who added it, when and why.

- The code is lower case letters, digits and underscores, starting with a letter, at most 63 characters. It never changes.
- A code or name used by another scope as its name or its code is refused, in any case.
- A name, a description of what the scope covers and a reason are required.
- A scope can be made private, for the owner the administrator names, as section 20 describes.

- **Responsible:** the person who is an administrator.
- **Person:** gives the code, the name, what the scope covers and the reason.
- **Agent:** shows the person the code, name and description, and calls `fabrik_add_scope` once they agree. The answer names the scope's id and code, its name and description, who added it, when and why. No one holds a grant in the new scope until one is given.
- **Evidence:** the new scope in `list_scopes`, and its `scope_created` entry in `fabrik_get_audit`.

## 14. Renaming a scope

A person who is an administrator can change a scope's name, its description, or both. A private scope's owner changes its own. The scope keeps its id, its code and its files, and its records and grants stay with it. Each change is logged.

- The scope is named by its id, its code or its current name, in any case.
- A new name used by another scope as its name or its code is refused, in any case.
- A reason is required. A call that changes nothing is refused.

- **Responsible:** the person who is an administrator, or, in a private scope, its owner.
- **Person:** names the scope, the new name or description, and the reason.
- **Agent:**
  1. Asks for the reason, then shows the person the scope's current name and description, from `list_scopes`, beside the new ones.
  2. Waits for the person's agreement.
  3. Calls `fabrik_rename_scope` with `p_scope`, `p_display_name`, `p_description` where it changes, and `p_reason`. The answer names the scope's id and code, its old and new name and description, the time and the reason.
- **Evidence:** the answer. The audit log, section 8, lists each field changed as `scope_renamed`, with `field`, `old_value` and `new_value`.

**AI guided:** the agent shows the person the old and new name and description before the change, and waits for their approval.

## 15. A grant limited to a person's own records

A person who is an administrator can limit a grant to the holder's own records. The holder reads, creates, edits, starts and cancels only the records that the holder, or an agent working for the holder, created. A record created by anyone else is absent from the holder's lists, progress, audit log and assigned tasks, and a change to it is refused.

- A limited grant carries `read`, and any of `create`, `edit`, `start`, `hold`, `complete`, `reopen`, `cancel` and `decide`.
- A limited grant carries no `delete`, covers no single record, and gives no access to the scope's files.
- A link from a record to a record the holder cannot read is refused.
- A person can hold a limited grant and a grant without the limit in the same scope. Each grant applies by its own actions and its own reach.
- `fabrik_get_authorisations` shows `own_records` on each grant.

- **Responsible:** the person who is an administrator.
- **Person:** names the person or agent, the scope, the record kinds, the actions and the reason.
- **Agent:**
  1. Asks for the person, the scope, the record kinds, the actions and the reason. Shows the person the grant in plain words, naming the limit.
  2. Waits for the person's agreement.
  3. Calls `fabrik_grant_permission` with `p_own_records` true, and a new UUID as `p_issuance_request_id`. The answer shows `own_records` true.
- **Evidence:** the answer. The audit log, section 8, lists the grant as `grant_issued`, with `own_records`.

**AI guided:** the agent shows the person the grant before it is given, and waits for their approval.

## 16. Deleting an empty scope

A person who is an administrator can delete a scope that holds no record and no file. A private scope's owner deletes their own. The call deletes the scope's grants and its place for files with it. The log of its files, moves and renames stays.

- The scope is named by its id, its code or its name, in any case.
- A scope that holds a record is refused, including a scope whose records were all deleted. Move its records to another scope first, as section 12 describes.
- A scope that holds a file is refused. Delete its files first, as the Files section describes.
- The scopes `general`, `routines`, `reference`, `plugins`, `administration` and `guides` are refused.
- A reason is required.

- **Responsible:** the person who is an administrator, or, in a private scope, its owner.
- **Person:** names the scope and the reason.
- **Agent:**
  1. Asks for the reason, then shows the person the scope's name and description, and its grants from `fabrik_get_authorisations`.
  2. Waits for the person's agreement to delete the scope and those grants.
  3. Calls `fabrik_delete_scope` with `p_scope` and `p_reason`. The answer names the scope's id, code and name, the number of grants removed, the time and the reason.
- **Evidence:** the answer. The audit log, section 8, lists the deletion as `scope_deleted`, with the scope's id as `deleted_scope_id`, its `code`, and the `grants_removed`.

**AI guided:** the agent shows the person the scope and its grants before the deletion, and waits for their approval.

## 17. Earlier sessions

The fabrik plugin's hooks copy each session in the agent folder into its `sessions/` folder, as Markdown with what the person and the agent wrote. They upload each copy into the person's sessions scope. Its code is `sessions_` and their Auth user ID with its hyphens removed, such as `sessions_3f2a9c0e4b1d4e7a9f6c2b8d1e5a7c3f`. Its name is the person's name and "'s sessions". The person alone holds a grant there, with `read`, `create`, `edit` and `delete`.

An administrator reads every person's sessions, unless the business has had that person's sessions made private. A private sessions scope belongs to its person, as section 20 describes, and an administrator sees only its name and its owner. A person whose sessions are private makes them ordinary again, so administrators read them, with `fabrik_make_sessions_ordinary`. It needs fabrik's upgrade 0008.

- **Responsible:** the actor.
- **Person:** asks what was said or agreed in an earlier session. `list_scopes` gives their sessions scope's code. The code starts `sessions_`, and the scope's name is their own. `search` with `scope` set to that code searches the sessions, and each hit's section gives the text. They open the session's copy in `sessions/` in the agent folder to read it whole.
- **Agent:**
  1. Acts when the person refers to an earlier session, or asks what was said before. Finds the person's sessions scope. Calls `fabrik_get_actor` for their actor id, then `fabrik_get_authorisations` with that id as `p_executor_id`, and `list_scopes`. It is the scope whose code starts `sessions_` where a grant of theirs gives `create`.
  2. Calls `search` with the question as `query`, and the scope's code as `scope`. A search across every scope leaves sessions scopes out. So the agent names the sessions scope's code as `scope`, only when the person asks about an earlier session. Reads each hit's section, as section 6 describes.
  3. On a computer with the fabrik plugin, reads a session's copy in `sessions/` with the plugin's `read_file` for its whole text, or for a session too new to be found by search. Without the plugin, it reads the copy in the sessions scope with the connector's `read_file`.
  4. Answers with each session's title and date, and quotes what was said. A decision or a change found there is checked against the records, as section 2 describes, before it is given as standing.
  5. When a person whose sessions are private asks to make them ordinary, says that every administrator then reads them, and waits for their agreement and their reason. Calls `fabrik_make_sessions_ordinary` with the reason.
- **Evidence:** each search and read, and its result, quoted.

**AI guided:** the agent gives the person what was said, with the session's title and date. It waits for them before the next question.
