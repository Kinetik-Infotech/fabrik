# fabrik records: routines, files and problems

This part of the `records` skill covers the routine in force, files, finish order, and what each refusal means. The skill's `SKILL.md` gives the tools, the mode and where every other section is.

## The routine in force

A routine is how a piece of the person's work runs, kept as model records in the scope the person chose for it. The `interview` skill saves the routine they confirm as `<routine>: current state`. The `design` skill saves a better one as `<routine>: proposed state`, and the person's choice as the decision `<routine>: design choice`.

A routine's **version in force** is the design the person selected. The routine's one `<routine>: design choice` decision selects it. Its `decision` text names a `proposed_target` model it links to with `supports`. That link's version is the one in force. A rejected or open choice names no linked design, so it selects nothing.

With no design selected, the version in force is the `<routine>: current state` the person confirmed. That is an `observed_current` model whose `source_status` starts `stated, confirmed by`, and whose `routine` node has `basis` `performed`. A routine the person does not do yet has no version in force until they select a design.

`list_records` matches each word of `title` anywhere in a record's title, so it also finds other routines whose names hold the same words. The agent keeps only the record whose title is exactly `<routine>: design choice` or `<routine>: current state`, ignoring case.

Before work a routine covers, the agent finds that routine and reads its version in force. It names the version it follows, and follows its steps. A step the routine assigns to the person stays theirs.

The routine holds every value its steps run by, in each step's node's `attributes`, as the `fabrik:design` skill's section 6 says. `confirmed_by` names who says yes before the step runs. It is `nobody` for a step that runs without asking. A step whose `confirmed_by` is missing or empty asks the person who asked.

`auto_for` lists the email addresses of requesters whose cases run the step without asking. `cases` holds the step's case lists, each named, such as `customers` or `sources`. `settings` holds each value the step reads, such as a look-back in days or a channel.

This skill holds the mechanics alone. A value the routine lacks is never given a default.

A routine may lack a step the case needs, or hold one that is wrong for it. That is not a `gap` node, which is part of the routine and runs as drawn. The agent may find such a step, or the person may name one, or ask to work differently. The agent then offers the change as a new version of the routine before the work goes on. That is a new version of the selected design, or of the confirmed current state where no design is selected. It saves the version only once the person says yes.

- **Responsible:** the agent, for the person who asked.
- **Person:** names the work or the routine. `list_records` finds the routine's records, and `get_record` reads them.
- **Agent:**
  1. Finds the routine. It calls `list_records` with `kind` `model` and `title` set to the words of the work, such as `invoicing`. Where no title fits, it calls `search` with the person's words, and keeps the model hits. When more than one routine fits, it asks which one.
  2. Finds the selection. It calls `list_records` with `kind` `decision` and `title` `<routine> design choice`, keeps the record titled exactly `<routine>: design choice`, and reads it with `get_record`. When two records have that title, it asks the person which one holds the choice.
  3. When the decision's `decision` text equals the `target_title` of one of its `supports` links whose `target_kind` is `model`, that link's `target_version_id` is the version in force. It reads the design with `get_record`. When the design's `version_id` is newer than the one selected, it tells the person and follows the selected version. It reads that version with `fabrik_get_history`, as section 2 says.
  4. With no selection, calls `list_records` with `kind` `model` and `title` `<routine> current state`, keeps the record titled exactly `<routine>: current state`, and reads it with `get_record`. It is in force when its `payload` has `model_kind` `observed_current`, a confirmed `source_status`, and a `routine` node whose `basis` is `performed`.
  5. With neither, says the routine has no version in force. When the routine is not written down, it offers the `interview` skill. When the routine's basis is `intended`, it offers the `design` skill.
  6. Names in one line the routine, the version it follows, and whether it is a selected design or the confirmed current state.
  7. Keeps the steps for the case. A step runs where each of its `cases` lists is empty or names the case's value, such as its customer. A step with no `cases` runs for every case.
  8. Runs a step without asking where its `confirmed_by` is `nobody`, or its `auto_for` names the email address of the person who asked. Otherwise it shows what the step will do and waits. It asks the person `confirmed_by` names, or the person who asked where `confirmed_by` is missing or empty. A step that sends, pays, books, buys, accepts terms or deletes waits for the person's approval in the session, whatever `auto_for` says.
  9. Hands a step over to the person where its `settings` lack a value the step reads. It names the step and the value, and goes on with the steps that don't need it.
  10. Where a step is missing or wrong for the case, stops before it and offers the change. A `gap` node needs no change. It drafts the new version with `save_record` and `preview` true, as the `fabrik:design` skill's section 7 says, or as the `fabrik:interview` skill's section 5 saves a current state. It saves the version once the person says yes. A new current state is in force once saved with the person's confirmation. A new design is in force once the person selects it in `<routine>: design choice`, as the design skill's section 8 says. Until then the agent follows the version in force, and hands that step over.
- **Evidence:** the version in force's `record_id` and `version_id`, and the decision that selected it where there is one. Each step run without asking, with its reason. Each step handed over, with the value it lacked. Each new version saved for a missing or wrong step.

**AI guided:** the agent names the version it found, and waits for the person's approval before the first step.

## Files

Each scope's files are in its own private bucket, named after the scope's code. The connector's `upload_file` uploads a file, given in the call itself, and its `read_file` reads a file's text. Its `list_files` lists a folder of a scope's files. On a computer with the fabrik plugin, the plugin's `upload_file` and `download_file` upload a file from the agent folder and download a file into it. This skill's `references/search-results.md` covers searching them and deleting one for good. Sections 18 and 19 cover the connections in their parts.

Search finds a file's parts by their words once file search has taken its text. It finds them by their meaning once each part has its vector. On a computer with the fabrik plugin, the person's computer reads each waiting file's text, with the same reader file search uses, and makes the vectors. It does both only in the scopes where the person may add or change files. fabrik reads a file and makes the vectors still waiting after an hour itself, such as those of a file saved from claude.ai or the phone while no computer was on. It makes every record's itself, as soon as the record is saved.

- **Responsible:** the agent.
- **Person:** uploads files, and searches them.
- **Agent:**
  1. After the plugin's `upload_file`, tells the person how the file's vectors went, from its `search`:
     - `embedded`: the file is found by its words and by its meaning.
     - `not_embedded`: the file is found by its words, and by its meaning once `fabrik embed` makes its vectors. Offers to run it.
     - `waiting_for_text`: file search hasn't taken the text yet. The file is found once it has.
     - `not_indexed`: this computer makes no vectors for the file, because file search doesn't index its scope or the person may only read there.
  2. When a search's `stages` show `awaiting_vector` above 0, tells the person that number of parts is found by words only for now. On a computer with the fabrik plugin, offers to run `fabrik embed`, as the plugin's `fabrik:actor` skill says. It runs it only once the person agrees. Without the plugin, says fabrik makes them itself within the hour.
  3. Gives the person `fabrik embed`'s last lines as it printed them.
- **Evidence:** `upload_file`'s `search`, and `fabrik embed`'s lines.

## Problems with records

fabrik's refusals are its rules at work, and the agent reports each one as it came, with its message:

- **`Invalid text field: <field>`:** the field is not text, or is over its limit. A `title` holds 500 characters, and a model node's `label` 500. An activity's `index` holds 20. An `owner_label`, and an external reference's `label`, hold 200. A `source_reference`, a link's `locator`, and an external reference's `reference` hold 2,000. A node's or edge's `id` and `type` hold 100. Every other text field holds 4,000. The agent shortens the field, or moves detail into a model's node attributes, and shows the person the change before saving again.
- **`source_reference: <rule>` or `external_references.reference: <rule>`:** the value breaks the rule named, from section 3. The agent removes the `?` part, the leading slash or the `..`. For another scheme, it asks the person for the `https://` link. It shows the person the change before saving again.
- **`Administrator required`:** the call is for administrators only, such as `fabrik_get_sign_ins`. The agent says that an administrator's own agent can answer it.
- **`Scope or record unavailable`, or a null record:** the actor has no read grant there, or the record does not exist.
- **`Supply the id of a grant or approval that covers this change`:** the save left out the authority's id. An actor that needs a person's approval for every save passes the approval's id, as section 5 describes. Any other actor passes its grant's, as section 3 describes.
- **`Authority unavailable` or `Action outside authority scope`:** the grant given does not cover this change: its scope, record kinds or actions, or it has expired or been revoked. A deletion also needs a grant that includes delete for the record's kind, unless the actor is an administrator.
- **`Exact human-issued approval required`:** every save by this actor needs an approval issued by a person, as section 5 describes. An administrator asks a person to approve it.
- **`Approval already used or does not match exact request`:** an approval covers one save of one exact request. The agent asks the administrator for a new approval of the request as it now stands.
- **`Completion requires requirements, note, no blockers and supporting evidence`:** the activity needs its completion requirements, a completion note, no open blockers, and a `supports` link to an evidence version. The agent says which of these is missing.
- **`Record deletion needs an approval` or `Record deletion needs a human administrator's approval`:** every deletion needs an approval of its exact request from an administrator who is a person, as section 7 describes.
- **`The records that link to this record have changed; preview the deletion again`:** another record has linked to it, or stopped, since the preview. The agent previews again and asks for a new approval.
- **`Deletion retry unavailable or different`:** the request's id was already used, by another actor or for another record. The agent previews again, which gives a new request.
- **`A deletion request has operation delete`:** the request is not the one the preview gave. The agent uses the preview's `request` with only its reason filled in.
- **`The record was deleted`:** the record has already been deleted; it can be read as deleted, but not saved to or deleted again.
- **`Link target unavailable`:** a link points at a version the actor cannot read, or at a record that has been deleted. The agent removes that link, or links to a version it can read.
- **`Assignee is not a person who can read this scope`:** the assignee is an agent or an application, is not enabled, or holds no grant to read activities in the task's scope. The agent finds the person again with `fabrik_find_people`, or tells the person that an administrator can give them read in the scope.
- **`Only a task has an assignee`:** a plan was given an assignee. A plan has an owner, as section 9 describes.
- **`Owner is not a person who can read this scope`:** the activity has no `owner_actor_id`. Or its owner is an agent or an application, is disabled, or holds no grant to read activities in its scope. The agent finds the person with `fabrik_find_people`, and sets them with `fabrik_set_owner`. Or it tells the person that an administrator can add them to fabrik, or give them read in the scope.
- **`invalid input syntax for type uuid`:** an `assignee_actor_id` or `owner_actor_id` is not an actor's id. The agent takes the id from `fabrik_find_people`.
- **`An activity index is one line`, `Only a task has a task type` or `Task types are work, deliverable and blocker`:** the index holds a line break, a plan was given a task type, or the task type is another word. The agent corrects it as the person agrees.
- **`More than one record has the title "<title>"`:** a task function's record fits more than one record. The person names it by one of the record ids listed. A record marked `deleted` there was deleted with `delete_record`; `restore_record` brings it back.
- **`<file> already exists. Name a new file; nothing is replaced.`:** the call named a `result_file` already in the agent folder, and was refused before anything was sent. The file holds an earlier answer. The agent names a new file, such as one carrying the date and time, and calls again.
- **`Record unavailable: no record you can read has the title "<title>"`:** no record the actor may read has that exact title. The agent finds it with `list_records` and words of the title, and names it by its record id.
- **`Scope unavailable: no scope has the id, code or name "<scope>"`:** the scope is named another way. `list_scopes` lists each scope's id, code and name.
- **`No grant of yours covers <actions> on <kind> records in <scope>. An administrator can grant it, or approve this exact change`:** the actor holds no grant for the change, as section 3's **Authority** describes. An administrator can grant it, or approve the preview's request.
- **`Every save by this actor needs a person's approval. Save the preview's request with an approval, as the fabrik:records skill's section 5 describes`:** the actor saves only with an approval. An administrator approves the preview's request, as section 5 describes.
- **`No person who can read <scope> has a name with "<words>". An administrator can give them read in the scope` or `More than one person fits "<words>": <names>`:** `fabrik_assign` or `fabrik_set_owner` found no person, or more than one. The person gives more of the name, or an administrator gives that person read in the scope.
- **`The record has no <relation> link to that record`:** `unlink_records` found no such link to remove.
- **`Name a task`, `Name a blocker` or `The task has deliverables a to z`:** a blocker or deliverable function was given another kind of record, or the task has no letter left.
- **`Give the blocker's requirements: what clears it`, `Give the completion note: how the blocker was cleared` or `Name the evidence that the blocker is cleared`:** `fabrik_add_blocker` or `fabrik_clear_blocker` was given no requirements, no note, or a record that is not evidence.
- **`The fields are a JSON object`:** `p_fields` is not an object of field names and values.
- **`This record was changed by another save. Read it again, then save again.`:** another save of the same record was kept since the agent read it. The agent reads the record again, shows the person what changed, and saves again once they agree.
- **`canceling statement due to statement timeout`:** the call ran past fabrik's time limit, and nothing was saved. The agent reports it to the person as it came, and tries once more only when the person asks.
- **`A period needs a start before its end` or `Invalid audit cursor`:** the audit log's period is reversed, or the cursor is not one it gave. The agent sets the period again, and passes back only the `next_cursor` it was given.
- **`Missing or unknown JSON fields`:** the request or payload lacks a key, or has an extra one. The agent compares it with section 3's keys and the kind's fields, and shows the person the change before saving again.
- **`The entity "<name>" has the type "<type>", which is not a class in the glossary. An entity's type is one of the classes fabrik_get_unextracted lists`:** an entity's type is not a glossary class. The agent uses one of the classes listed, or leaves the thing out, as section 19 describes.
- **`The relation from "<source>" to "<target>" names "<name>", which is not a relationship in the glossary. A relation names one of the relationships fabrik_get_unextracted lists`:** a relation's `relationship` is not a glossary relationship. The agent uses one of the relationships listed, or leaves the relation out.
- **`The relationship "<name>" goes from a <class> to a <class>, and "<source>" is a <class> and "<target>" a <class>`:** the relation's ends are the wrong way round, or of other classes. The agent swaps the source and target, or leaves the relation out.
- **`Chunk unavailable: no chunk with the id "<id>" in a scope you may read` or `Saving a chunk's entities and relations needs create permission in its scope`:** the actor may not read the part's scope, or may read it and not create there. An administrator can grant it.
- **`Only the actor who saved this chunk's entities and relations, or an administrator, may replace them: <name>`:** another actor saved the part. The agent tells the person who, and that they or an administrator can correct it.
- **`File search's graph is not set up yet: ask the administrator to run file-search.sql`:** the project's file search is not set up. The agent tells the person to ask their administrator.

## Problems with moves, scopes and grants

The agent reports each of these as it came, with its message:

- **`Only a person who is an administrator moves records`:** the actor is an agent, or a person who is not an administrator. The agent says that an administrator's own agent can move them.
- **`Every record in a move is in the same scope. These are in <scopes>`, or `The records are already in <scope>`:** the records named are in more than one scope, or in the scope named. The agent names one scope's records, or another scope.
- **`Give the reason for the move, as p_reason when previewing it`:** the preview was made without a reason. The agent asks for it and previews again.
- **`A record outside the move links to or from one in it. Add it to the move, or save a version without the link`, or `The preview refuses the move: <records and reasons>`:** the preview's `outside_links` or `refused` was not empty. The agent shows the person each one, as section 12 describes, and previews again once they are dealt with.
- **`The move has changed; preview it again`:** a record, a link or someone's access changed since the preview. The agent previews again, shows the person what is different, and moves only when they agree again.
- **`Only a person who is an administrator renames a scope`:** the actor is an agent, or a person who is not an administrator. The agent says that an administrator's own agent can rename it.
- **`Give the reason for the change, as p_reason`, or `Give the new name, as p_display_name, or the new description, as p_description`:** the call lacks a reason, or changes neither the name nor the description. The agent asks for what is missing and calls again.
- **`The scope <name> already has that name and description`:** the new name and description are the scope's own. The agent tells the person, and changes nothing.
- **`Only a person who is an administrator deletes a scope`:** the actor is an agent, or a person who is not an administrator. The agent says that an administrator's own agent can delete it.
- **`Give the reason for the deletion, as p_reason`:** the call lacks a reason. The agent asks for it and calls again.
- **`The scope <name> holds <n> records, <k> of them deleted; a scope is deleted only when it holds none`:** the scope holds records. The agent offers to move the live ones, as section 12 describes. A record that was deleted stays in the scope.
- **`The scope holds <n> files; delete them first`:** the scope's files are not all deleted. The agent lists the files, and deletes them only when the person agrees.
- **`The scope <name> is part of fabrik's setup and is not deleted`:** the scope is `general`, `routines`, `reference`, `plugins`, `administration` or `guides`. The agent says so.
- **`Another scope has the name or code "<name>": <scope> (code <code>)`:** another scope holds that name, or has it as its code, in any case. The agent shows the person that scope, and asks for another name.
- **`A scope's name is at most 200 characters`, or `A scope's description is at most 4000 characters`:** the new name or description is over its limit. The agent shortens it with the person, and calls again.
- **`A grant limited to own records covers no single record`:** the grant named a record with `p_record_id`. The agent leaves `p_record_id` null and calls again.
- **`A grant limited to own records does not carry delete`, or `A grant limited to own records carries read`:** the grant's actions hold `delete`, or lack `read`. The agent takes `delete` out, or puts `read` in, with the person, and calls again.
- **`Only a person who is an administrator adds a scope`:** the actor is an agent, or a person who is not an administrator. The agent says that an administrator's own agent can add it.
- **`The code <code> is kept for fabrik's own scopes`:** a private scope was asked for with one of fabrik's own codes. The agent asks for another code.
- **`No enabled person has a name with "<words>"`, or `More than one person fits "<words>": <names>`, from `fabrik_add_scope`:** the owner named was found nowhere, or more than once. The agent asks for more of the owner's name, and calls again.
- **`Only the scope's owner gives grants in a private scope`, `Only the scope's owner ends grants in a private scope`, `Only the scope's owner approves changes in a private scope`, `Only the scope's owner renames a private scope`, `Only the scope's owner deletes a private scope`, or `Only the scope's owner hands it on`:** the scope is private, and the actor is not its owner. The agent names the owner, from `list_scopes`, and says that the owner can do it.
- **`Record deletion in a private scope needs its owner's approval`:** the approval came from someone other than the scope's owner. The owner approves the deletion, as section 20 describes.
- **`Only the owner of a private scope moves records into or out of it, and only an administrator moves them elsewhere`:** the actor does not own a private scope of the two, or is not an administrator where one is not private. The agent says who can make the move.
- **`No other person who can read <scope> has a name with "<words>". Give them read in the scope first, with fabrik_grant_permission`:** the person to hand the scope to holds no read in the whole scope. The owner grants them read first, as section 20 describes.
- **`Only an administrator, or the owner of a private scope, finds people to grant`:** the actor owns no private scope and is not an administrator.
- **`Only a person who is an administrator applies an access template`, or `Only a person who is an administrator changes an access template`:** the actor is an agent, or a person who is not an administrator. The agent says that an administrator's own agent can do it.
- **`There is no access template <code>`:** the code names no template. The agent lists the templates with `fabrik_get_access_templates`, and asks which one.
- **`The <code> access template names scopes this fabrik lacks: <scopes>`:** a scope the template names is missing. An administrator adds it first, as section 13 describes.
- **`Only administrators work in the administration scope, and no template names it`:** a change named the Administration scope in a template. The agent leaves that grant out.
- **Any other message:** it names the field or rule that the request broke.

## Finish order

An activity's finish is its forecast finish, or its baseline finish where the forecast is null. Each activity finishes on or after each of its children. It also finishes on or after each deliverable it waits on through a `depends_on` link. So a task finishes on or after its deliverables, a sprint on or after its tasks, and a project on or after its sprints. A cancelled activity, and one with no finish, is left out. fabrik refuses a save that breaks this.

A change that moves a parent and its children later saves the parent first. A change that moves them earlier saves the children first. Each finish change carries its own reason.

## Problems with finish dates

- **`This finish cannot be saved: <activity> finishes <time>, before its <task, sprint, plan, blocker or deliverable> <index>, which finishes <time>.`:** the save leaves an activity finishing before a child, or before a deliverable it waits on, as "Finish order" describes. The message names each such pair. The agent shows the person each pair, and asks which finish moves. To move a parent and its children later, it saves the parent first. To move them earlier, it saves the children first. Each save carries its own reason.
