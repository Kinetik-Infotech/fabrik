# fabrik records: reading and saving

This part of the `records` skill covers how the actor reads records and saves, approves, answers and deletes them, and reads the audit log. The skill's `SKILL.md` gives the tools, the mode and where every other section is.

## 1. The actor, their scopes and grants

- **Responsible:** the actor.
- **Person:** asks who they are in fabrik, or what they can work on. `list_scopes` gives the scopes.
- **Agent:** calls `fabrik_get_actor` for the actor's own record. It gives the person their name, and whether they are an `administrator` or `restricted`. The record also holds whether they are a person, an agent or an application, and whether every save needs approval. It holds the person accountable for them. The agent gives these only when the person asks. A person who is an administrator can read and save in every scope that is not private, with no grant. They upload and delete its files too. An agent that is an administrator can read in every scope that is not private and handle its files. In a private scope, an administrator holds only the grants its owner gives, as section 20 describes. It still passes a grant's or an approval's id with every save. Every record deletion needs an approval, whoever makes it. A restricted actor can do only what their grants allow. Then calls `list_scopes` for the scopes the actor may read, and `fabrik_get_authorisations` for the actor's own grants: each grant's scope, record kinds, actions and expiry. A grant is limited to the actor's own records when its `own_records` is true. A person who is an administrator usually holds none, and needs none. Both return `items`, and a `next_cursor` only when the page is full and there may be more; `list_scopes` takes it back as `cursor`, and `fabrik_get_authorisations` as `p_cursor`, for the next page. `fabrik_get_history` and `fabrik_get_progress`, in section 2, page the same way.
- **Evidence:** each call's result, quoted.

**AI guided:** the agent gives the person their actor record, scopes and grants, and waits for them before the next step.

## 2. Reading

- **Responsible:** the actor.
- **Person:** names a record, or asks about the work in a scope. `list_records` with `title` finds a record, and `get_record` with `record` reads it. A record's versions and a scope's work come from `fabrik_get_history` and `fabrik_get_progress`, which the connector has no tool for yet.
- **Agent:** calls:
  - `list_records` to find a record the person names by its title or kind, with no record id. It lists each record the actor may read once, at its latest version, newest save first: `{"record_id", "kind", "scope_id", "title", "version_id", "version_number", "change_no", "saved_at", "saved_by"}`. It takes `kind`, one of `activity`, `decision`, `model` or `evidence`, `scope_id`, and `title`, words that must all appear in the title, in any case. Each is left out when not needed. Paging passes the answer's `cutoff` as `cutoff` and its `next_cursor` as `cursor`, while the answer has one. When more than one record fits, the agent lists each one's title, scope and when it was saved, and asks the person which they mean.
  - `get_record` with `record`, a record id or an exact title, for a record's latest version and its links. A refusal that no record the actor may read has that id or title means the record does not exist or the actor may not read it; the agent says exactly that, and nothing more. On a computer with the fabrik plugin, the person may name a file in the agent folder to read the record into, as the `fabrik:graph` skill does. The agent then calls `fabrik_get_record` with `p_record_id` and `result_file`, the file's full path, through the plugin's `rpc`, which `get_record` cannot do. The plugin's `rpc` never replaces a file already there. A refused call has no result: name a new file and call again.
  - For what a scope holds, `list_records` with `scope_id`, and the connector's `list_files` with `scope` set to the scope's code, and `prefix` for a folder in it. It gives the records by kind, with each one's title, who saved it and when, then the files by folder.
  - For a person's work, `list_records` for each scope the person names, or each scope `list_scopes` lists, keeping the records whose `saved_by` is that person's name. Then `fabrik_get_assigned`, keeping the tasks among those records. It names that person's sessions scope where `list_scopes` lists it, and offers to search it.
  - `fabrik_get_history` with `p_record_id` for every version, each with who saved it, when, why, and which fields changed. The first page leaves out `p_cutoff` and `p_cursor`. Each later page passes the answer's `cutoff` as `p_cutoff` and its `next_cursor` as `p_cursor`, while the answer has one.
  - `fabrik_get_assigned` for the tasks assigned to the actor, as section 9 describes.
  - `fabrik_get_progress` for the activities the actor may read, with counts by state and each activity's dates, blockers and dependencies. For one scope, all five arguments are passed: `p_cutoff`, `p_observed_at`, `p_cursor`, `p_limit` and `p_scope_id`, with null for the ones not needed. Each activity carries its `state`, and its `parent` plan, `{"record_id", "referenced_version_id"}` or null, and its `evidence`: each evidence version its version links to as `supports`, `{"record_id", "referenced_version_id", "current_version_id", "title", "standing", "deleted"}`, or `[]`. Each activity also carries `assignee_name`, and each plan the person who created it, as `creator_actor_id` and `creator_name`. Each activity's `payload` names its owner in `owner_actor_id` and `owner_label`, as section 9 describes. To see a plan as a board, the agent calls `show_board` with the plan. To keep it as a page, on a computer with the fabrik plugin, it reads each page into a file with `result_file`, as the `fabrik:board` skill does.
- **Evidence:** each call's result, quoted.

**AI guided:** the agent gives the person what it read, with the call it made, and waits for them before the next step.

## 3. Saving a version

Every change, including a new record, is a call to `save_record`. To add a record, it takes `scope`, `kind`, `title`, `reason`, `fields` and, for a task in a plan, `parent`. To change one, it takes `record`, `reason`, `fields` for only the fields to change, and `title` to rename it. Links are saved with `link_records` and `unlink_records`, as section 11 describes.

`save_record` makes the request below itself. `fabrik_save_version`, which an approved change uses as section 5 describes, takes it as `p_request`, with `p_authorisation_id`. The request has exactly these keys, all of them, and no others:

| Key | Value |
|---|---|
| `request_id` | a new UUID for each change; the same one again only to retry a change whose answer was lost |
| `record_id` | a new UUID for a new record; the record's own for a new version |
| `scope_id` | the record's scope, set when it is created. A person who is an administrator can move it, as section 12 describes |
| `kind` | `activity`, `decision`, `evidence` or `model`, which never changes |
| `expected_previous_version_id` | null for a new record; otherwise the `version_id` of the latest version, from `get_record` |
| `title` | the record's title |
| `reason` | why this change is made |
| `payload` | the record's fields, as its kind sets out below |
| `links` | every link this version has, `[]` for none: each `{"target_version_id", "relation"}`, with an optional `locator` and `note` |

A link's `relation` is one of the relations `get_reference` with `part` `relations` returns, which setup seeds with `supports`, `describes`, `parent` and `depends_on`. An administrator adds another with `save_relation_type`, and a link naming a relation not on the list is refused. It points at an exact version in the same scope. `parent` and `depends_on` join activities only, a `parent` is a plan, and an activity has at most one.

A version keeps at most 200 links, and each new version writes all of them again. So a link goes on the record there are many of and points at the one. Each post, file or document links to its author with `authored_by`, and the author's contact keeps no link for each one. A note links to each person it mentions with `mentions`, and a contact to its group with `member_of`, in the same way.

**Authority.** Every actor except a human administrator needs the id of a grant that covers the change, and `save_record` finds it and passes it. An actor that needs a person's approval for every save passes the approval's id, from section 5, as `fabrik_save_version`'s `p_authorisation_id`. A human administrator may leave it out.

The grant is found with `fabrik_get_authorisations`. It is a live grant in the record's scope, whose record kinds include the record's kind, and whose actions include every action the change needs. A new record needs `create`, and any new version needs `edit`. An activity's change of state also needs the action in section 4. A decision that is made or changed needs `decide`.

With no such grant, the agent saves nothing and says which action is missing. An administrator can grant it, or approve this exact change, as section 5 describes.

**Kinds.** Each payload, which is `fields` in `save_record`, has exactly these fields:

- **activity:**
  - `activity_kind`: `plan` or `task`, fixed once saved.
  - `state`: `pending`, `in_progress`, `paused`, `completed` or `cancelled`. A new activity is `pending`.
  - `owner_actor_id`: the id of the person who owns the activity, as section 9 describes. fabrik writes their name into `owner_label`.
  - `description`, `completion_requirements` and `completion_note`.
  - `baseline_start_at`, `baseline_finish_at`, `forecast_start_at` and `forecast_finish_at`. Each is null, or a time with its time zone, such as `YYYY-MM-DDThh:mm:ssZ`. The baseline changes in any state, with the reason in `reason`.
  - `blockers`, each `{"blocker_id", "description"}`, and `external_references`, each `{"label", "reference"}`.
  - It may also carry `index`, one line of at most 20 characters. A task may carry `task_type`: `work`, `deliverable` or `blocker`.
  - A task may also carry `assignee_actor_id`, the id of the person it is assigned to, or null, as section 9 describes.
- **Any kind** may also carry these optional fields:
  - `source`: `{"system", "id"}`, both text, the system a record came from and the id it had there. `fabrik_find_by_source` finds a record by them.
  - `type`: text of 1 to 100 characters, the record's type in that system.
  - `labels`: a list of text, the labels it had there.
  - `properties`: an object with any keys, the properties it had there.
- **decision:** `question`, `alternatives` (a list of text), `decision` (empty while undecided), `rationale` and `decided_on` (a date, `YYYY-MM-DD`, or null while undecided).
- **evidence:** `summary`, `source_reference` (or null), `source_date` (a date, or null), `standing` (`stated`, `observed` or `unverified`) and `limitations`; optionally `file_sha256`, the file's SHA-256 checksum.
  - `source_reference` is a link, plain words or null. A link starts `https://`, in any case, with no `?` part, and may have a `#` part. Any other scheme with `://`, such as `http://`, is refused. Plain words name the source, such as `Vendor call, 10 Oct 11:00`. They start with neither `/` nor `\`, and hold no `..` between slashes. An external reference's `reference` is the same.
- **model:**
  - `model_kind`: `observed_current` or `proposed_target`.
  - `source_version`, `source_status` and `description`.
  - `graph`: `{"format_version": 1, "nodes": [...], "edges": [...]}`. Each node is `{"id", "type", "label", "attributes"}`, and each edge `{"id", "source", "target", "type", "attributes"}`. Every edge's source and target is a node's id.
  - On a computer with the fabrik plugin, the person may name a file in the agent folder that holds the payload, as the `fabrik:graph` skill does. `save_record` takes `fields` in the call itself, so the call is then `fabrik_save_version` through the plugin's `rpc`, with `file_args` `{"/p_request/payload": "<the file's full path>"}`, and the rest of the request in `args` as usual.
  - A saved version returns its whole payload. A large one saved with `fabrik_save_version` carries `result_file` too, and the agent reports the ids from the reply's `summary`.

A new version carries the whole record again. `save_record` reads the latest version first, changes what the person asked for, and keeps the rest as it was.

**Deliverables.** An activity's `completion_requirements` are its deliverables: what must exist for it to be completed.

- For a new activity, the agent asks the person for its deliverables, and shows any that the source document states.
- The person may leave them empty. The agent then tells the person the activity can be completed once its deliverables are written, in a new version.
- When the agent builds activities from a document, it takes what the document states. That is each activity's deliverables, dates and `depends_on` links, and nothing more.

**Index, deliverables and blockers.** A plan's board and graph are drawn from its activities, in index order.

- Each activity in a plan carries its `index`, kept apart from its title. A title carries no number.
- A part of the plan is `<n>`, such as `2`. A task is `<part>.<n>`, such as `2.2`. A deliverable is its task's index and a letter, such as `2.2a`. A blocker is its task's index, `-B` and a number, such as `2.2-B1`.
- Each task carries its `task_type`. A deliverable is its own task, with `task_type` `deliverable`, under the same plan as its task, and the task `depends_on` it.
- A blocker is its own task, with `task_type` `blocker`, under the same plan as the task it holds up, and that task `depends_on` it. The task also lists it in `blockers`, with `blocker_id` set to the blocker's own `record_id` and `description` set to its title.
- A blocker is cleared in two saves: the blocker is completed, and the task's next version leaves it out of `blockers`.
- Two activities in one plan never share an index.

- **Responsible:** the actor, and the person accountable for them.
- **Person:** says what to record or change, and approves the save before it is made. `save_record` with `preview` true shows the change first.
- **Agent:**
  1. Calls `save_record` with `preview` true. It names the record by its id. Its preview holds the request, with the latest version read and the grant found.
  2. Shows the person what it will save: the scope, the kind, the title, the reason, each field it changes, and the links. For an activity, it shows the deliverables, or "Deliverables: none". It saves once the person agrees, and never a change they decline.
  3. Calls `save_record` again with the same arguments, without `preview`. A model's payload from a file is a request built as this section describes, saved with `fabrik_save_version`. When the answer is lost, it reads the record with `get_record` to see whether the version was saved, before it calls again. When the answer says another save changed the record, it reads the record again and shows the person the newer version before trying again.
- **Evidence:** the saved version's `version_id` and `version_number`, and the call's result.

**AI guided:** the agent shows the person each save before it is made, and waits for their approval.

## 4. An activity's state

An activity moves between states only these ways, each needing its own action as well as `edit`:

| From | To | Action |
|---|---|---|
| pending | in_progress | `start` |
| in_progress | paused | `hold` |
| paused | in_progress | `start` |
| in_progress | completed | `complete` |
| completed | in_progress | `reopen` |
| pending, in_progress or paused | cancelled | `cancel` |

A person reads them as Pending, In progress, Paused, Completed and Cancelled.

A cancelled activity stays cancelled. Completing an activity needs its completion requirements and a completion note, no blockers, and at least one `supports` link to an evidence version. A save that changes a completed activity's completion requirements must also set its state to `in_progress`, which is the `reopen` action.

- **Responsible:** the actor.
- **Person:** asks for the change. Completing needs a completion note, which the agent asks for.
- **Agent:** saves a new version with the new `state` with `fabrik_set_state`, as sections 3 and 11 describe.
- **Evidence:** as section 3.

**AI guided:** the agent shows the person each state change before saving, and waits for their approval.

## 5. Approving another actor's change

An administrator can approve an agent's exact change, once, instead of granting it standing permission. In a private scope, its owner approves in place of an administrator, as section 20 describes.

- **Responsible:** the administrator.
- **Person:** an administrator reviews the exact request the other agent will send.
- **Agent:** working for the administrator, calls `fabrik_approve_change` with a reason and these arguments. `p_issuance_request_id` is a new UUID, and `p_executor_id` the other actor's id. `p_request` is the exact request, and `p_expires_at` an expiry in the future. The other agent then calls `fabrik_save_version` with that request, unchanged, and the approval's `authorisation_id`. An approval is used once; any difference in the request is refused.
- **Evidence:** the approval's `authorisation_id`, and the save that used it.

**AI guided:** the agent shows the administrator the exact request before approving it, and waits for their approval.

## 6. Answering a question

- **Responsible:** the actor.
- **Person:** asks a question about fabrik, its terms or its work. `search` with the question as `query` searches the records and files together, and each hit's section gives the text to answer from.
- **Agent:** answers only from what fabrik returns to it in this session:
  - For what one of the business's words means, it reads the glossary before any file search. It calls `get_reference` with `part` `glossary`, as the `fabrik:reference` skill's section 1 says. The glossary is a table in fabrik, not a file, and file search never finds it. A definition comes from the term's row there, matched on its name or one of its other names, in any case. The agent names the glossary as its source.
  - For what fabrik's records and documents say, it searches them as this skill's `references/search-results.md` describes. It calls `search` with the question as `query`, and `scope` for one scope. Each hit is a record or a file, as its `found_as` says, and the reply gives each hit's section. If the hits do not answer it, it searches again in other words.
  - A search across every scope returns two lists. `reference_hits` holds the top hits in the reference scope's files, ranked apart from everything else. `hits` holds the top hits from every other scope. The agent reads `reference_hits` first. A search across every scope leaves each person's sessions scope out. The agent searches one only when the person asks about an earlier session, as section 17 says. fabrik's own guides are in the Guides scope, `guides`. Every actor reads it, and only the actor that keeps fabrik's guides changes it. For a how-to question, the agent searches it by name, with `scope` `guides`.
  - For records and the work, it reads them as section 2 describes.
  - A hit found through connections, with `graph` among its `found`, names the `entities` and `relations` behind it. The agent follows them to say how the hit links to the question, such as a customer's order and the supplier that serves that customer. It calls each link a connection.
  - The person may ask how an answer was found, or ask to see the search. `search` has no `explain`. On a computer with the fabrik plugin, the agent then runs the search again through the plugin's `call_function` with the name `file-search`, `"explain": true` in the body and a new `result_file`, such as `search-<date>-<time>.json`. It calls the fabrik plugin's `draw_search` with that file as `search_file` and the question. It checks the page, as the `fabrik:graph` skill's section 5 describes, and gives the person the page. Without the plugin, it says how `search` found each hit from the hit's `found`, and there is no page.
  - It answers from each hit's whole section, in the search's `sections`, rather than from the hit's snippet. A section marked `truncated` is the part of a longer section around its hits, and a sheet's part starts with the sheet's first row. When the answer needs more of the section, the agent reads the file to the end with the connector's `read_file`, with the hit's `bucket` as `scope` and its `file` as `path`, part by part with `from`, and answers from it. A record hit's whole record is `get_record`.
  - It builds the answer from those sections and records alone. It names where each part comes from: the file and the section's place, or the record.
  - It answers from what fabrik returns alone. It leaves out its own training and general knowledge, the internet, and copies of documents from anywhere else.
  - It answers from a file it read from a scope in this session with the connector's `read_file`, or downloaded on a computer with the fabrik plugin's `download_file`. It names the scope and the file. It answers from a result file the plugin's `rpc` or `call_function` wrote in this session as from the reply itself. It answers from a session's copy in the agent folder's `sessions/` folder, as section 17 describes. It never answers from any other file it read with the plugin's `read_file`. A file the person puts in the agent folder is material for a change they ask for, never a source for an answer.
  - It changes a file in the agent folder only when the person asks. It writes and changes a file there with `Write` and `Edit` only.
  - When a file it read, or a search's section, holds structured data, it offers the data's database form after the answer, in one line. A plan, timetable or task list becomes a plan's activities, drawn with `show_board`. People, roles and reporting lines, and links between things, become a model record, drawn with `show_graph`. A recurring process becomes a current-state model, through the business analyst's routine interview, drawn with `draw_state_machine`. A term, a kind of thing or a field the glossary or the data dictionary lacks becomes a proposal through the `fabrik:reference` skill. The offer names the file, what it holds, the records it would become and the page that draws them. It offers once per file in a session. Another offer or a question in the reply comes first, such as section 18's offer to read waiting parts. This offer then waits for the person's next message. It converts one file at a time, once the person approves, and shows the records before saving them, as section 3 does. After a conversion, it keeps the uploaded file, and offers to write it again from the records. It deletes the file only when the person asks, as this skill's `references/search-results.md` says.
  - If nothing fabrik returns answers the question, it says fabrik holds no answer to it, and what it searched for. It says fabrik holds no definition of a word only when the glossary has no row for it. It then names the glossary read and each search it made. If a search's `stages` show files or passages still waiting, it says the answer may change once they are ready.
- **Evidence:** each search and read, and its result, quoted.

**AI guided:** the agent gives the person the answer, with the file and section behind each part. It waits for them before the next question.

## 7. Deleting a record

A record can be deleted, for example when a person asks for their personal data to be erased. Deleting it removes its content from every version, and from the text of every link to or from it. It also removes it from every approval request that carried it, including another record's approval whose link pointed at it. The record's history of who saved each version and when stays. So does a log of the deletion: who asked, who approved, when, why, and a fingerprint of what was removed. A deletion is final; there is no undo.

The reason is part of the log and is kept for good. It says why the record goes, naming no one and repeating none of the record's content: "Erasure requested by the customer", not the customer's name.

An administrator may approve their own deletion. While fabrik has a single administrator, no other person could approve it, and the approval still records the exact deletion, once, as its own step.

In a private scope, its owner approves each deletion in place of an administrator, as section 20 describes.

- **Responsible:** the actor who deletes, and the human administrator who approves. In a private scope, its owner approves.
- **Person:** names the record and says why it should go. An administrator, who must be a person, approves the exact deletion. In a private scope, its owner approves it.
- **Agent:**
  1. Calls `fabrik_preview_deletion` with `p_record_id`. The answer shows the record's title, and how many versions, links and approvals would be emptied. It shows the `dependents`, the records whose latest version links to it, and the `request` to approve. The dependents may include records the person cannot read; the agent gives their number, and the ids of those the person can read.
  2. Shows the person all of that, in plain words, and says that the deletion cannot be undone. Waits for their agreement and their reason.
  3. Puts the reason into the request's `reason`, changing nothing else.
  4. Asks for the approval. If the person is an administrator, the agent, working for them, calls `fabrik_approve_change` with the request, as section 5 describes, naming the person as `p_executor_id`. Otherwise the person asks an administrator, whose own agent approves it. In a private scope, the owner's agent approves it in the same way, and a person who is not the owner asks the owner.
  5. Calls `fabrik_delete_record` with the request, unchanged, as `p_request`, and the approval's `authorisation_id`. The answer is the deletion's log entry: how many versions, links and approvals were emptied, and the `content_sha256`.
- **Evidence:** the preview, the approval, and the deletion's log entry.

Records that link to a deleted record keep their links, which now point to a deleted record. Only the link's note and locator are emptied. A linking record's own content, such as its summary or description, stays. If it repeats what was deleted, that record needs its own deletion or a new version. An approval not yet used whose request carried the record is emptied too, and the save it approved can no longer be made. A save that links to a deleted record is refused, and needs a new request without that link.

Files are separate: deleting a record, even an evidence record, leaves its files, and deleting a file is its own action, as "Files" describes.

**AI guided:** the agent shows the person the preview, the approval and the deletion, each before it is made. It waits for their approval at each.

## 8. The audit log

fabrik keeps a log of what happened in it:
- each save, deletion and move of a record;
- each grant or approval given, and each grant revoked;
- each change to an actor;
- each change to a scope's name or description, and each deletion of a scope;
- each upload, replacement, move and deletion of a file in a scope;
- each sign-in, sign-out and expired session;
- each change fabrik refused for want of permission;
- each change to an access template;
- each time a person's sessions are made private, as `sessions_made_private`, or ordinary again, as `sessions_made_ordinary`.

An administrator sees every event outside a private scope, including each deletion of a scope, and in a private scope their own. Anyone else sees:
- the saves and deletions of records they may read, and the moves of records they may read in either scope;
- the grants and approvals given to them, and changes to their own actor;
- the file events, the changes to a scope's name or description, and the changes to their own sessions' privacy, in scopes where they may read;
- the changes fabrik refused them;
- each change to an access template.

A private scope's owner also sees each change fabrik refused in it.

- **Responsible:** the actor.
- **Person:** asks what happened in fabrik over a period.
- **Agent:**
  1. Turns the period into a start and an end, in UK time unless the person names another time zone, and calls `fabrik_get_audit` with `p_from` and `p_to`. It passes the answer's `next_cursor` back as `p_cursor`, while the answer has one. If there are more than a few pages, it says how many events it has so far and asks before reading on.
  2. Reports the events in time order. Each has its time, who did it, what they did, and to which record, file or person, in the scope it names. `actor_name` is who did it. For a deletion, it also names who approved it and the reason.
     A file event's `attributed_by` says how its actor is known:
     - `sign_in`: the person signed in to the change.
     - `storage_owner`: Storage made the change, and recorded no one signed in. The actor named is the file's owner, as Storage has it, who may be someone other than the one who made this change. The agent says "the file's owner, per Storage", never that they made it. With no actor named, the owner is not a fabrik actor; the agent says so.
     - `none` with the `login` `supabase_storage_admin`: Storage made the change, and the person was not recorded; the agent says so.
     - `none` with any other `login`: the change came from outside fabrik, such as the Supabase dashboard; the agent says so.

     A `signed_in`, `signed_out` or `session_expired` event names the person or agent as `actor_name`, with the session's `user_agent` and `ip`. `session_expired` is a session Supabase removed after it timed out, with no one signing out.

     A `change_refused` event is a change fabrik refused and undid. `actor_name` is who was refused, `function` the function called, `kind` and `record_id` the record where the call named one, and `problem` fabrik's message. Its scope is given only to someone who may see the scope.

     An `access_template_changed` event names the template as its subject, with `old_grants` and `new_grants`. A `scope_handed_on` event names the new owner, with `old_owner_name` and `new_owner_name`.
  3. For a record's full history, calls `fabrik_get_history` with the event's `record_id`, as section 2 describes.
- **Evidence:** each call's result, quoted.

**AI guided:** the agent gives the person the events, and waits for them before reading another page.
