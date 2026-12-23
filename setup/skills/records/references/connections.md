# fabrik records: connections

This part of the `records` skill covers the connections between what a scope's files name, and how a part is read for them. The skill's `SKILL.md` gives the tools, the mode and where every other section is.

## 18. Connections in a file's parts

fabrik keeps the things each file names, such as customers, orders and suppliers, and how they relate. Each thing is of a class in the business's glossary, and each relation is one of the glossary's relationships. A search follows those links. The agent calls this connections when it speaks to a person, never the graph or the graph reader.

Each new part of a file is read once, by the first of three readers that takes it:

- **The person's computer**, in Claude Code. After each turn, `fabrik work` reads the waiting parts of each new file in the scopes fabrik reads while connections are on. It reads only where the person may open files and add or change them. It reads with Claude Code under the person's own Claude sign-in, by the rules in section 19. It saves what Claude finds in the person's name. Each call of Claude Code reads up to 10 parts, which it claims for 10 minutes with `fabrik_claim_extraction` and keeps with `fabrik_record_extractions`. The connector leaves both out. The computer runs up to 3 calls side by side, and keeps reading the file until no part of it waits. The fabrik plugin's `connections` setting gives the number of calls: `off` reads nothing, 1 to 5 runs that many, and an empty setting runs 3. The computer reads nothing while Claude Code is not signed in on it. When Claude stops for a usage limit, the parts go back unread, and the computer reads no more connections in that run. The work pane names the step "Reading connections".
- **fabrik, once the business turns connections on.** It reads a part no computer holds once the file's text has waited `worker_wait()`. That is an hour unless the business sets another. An administrator turns them on by typing the business's own Anthropic API key on the connections card, as the `fabrik:connections` skill describes. fabrik then reads each new part usually within an hour and at most a day, with Claude Haiku 5.5, by the rules in section 19. It saves what Claude finds under its own application actor. It reads the parts of every scope's files except private scopes, sessions scopes, the Administration and Guides scopes, and the plugin scopes. A month's reads stop at a cost cap, and a part waits for the next month once the cap is reached. A part whose answer fails 3 times is marked failed, with its reason. A finding that fits no class or relationship in the glossary is set aside, and the part's other findings are saved.
- **The person's agent**, in the person's own Claude subscription, once they approve. While connections are off, it reads what still waits after that hour. While they're on, it reads in the scopes fabrik leaves out. It reads a part only in a scope where the person may read, and saves it only where they may also create.

`fabrik_get_graph_reader` says which: `on`, and `scopes`, the scopes fabrik reads that the person may read. `waiting_for_classes` true means connections are on but fabrik reads no part, because the glossary has no class. A person corrects a part's entities and relations in a scope where they may read and create. A person's save of a part stands: a later answer from Claude for that part is set aside.

**Tags.** A glossary term can name one thing of a class, such as the topic Masks of the class `topic`. Its `instance_of` names the class, and its `broader` names the term of the same class it comes under, such as a topic for a subtopic. The `fabrik:reference` skill says how to save them. An entity of a class that has such terms is one of them, and fabrik saves each term it comes under with it.

A file is tagged with such a term when one of its parts holds the term's entity. fabrik tags each new part with the terms it names or is about as it reads it, by section 19. A part about none gets none. A person tags a file read before with `tag_file`, and `tagged_files` lists a term's files. A search finds a tagged file through its term's name.

A save with `p_replace` true replaces a part's tags too, so the agent gives the part's tags again in that save. To add a tag, or any entity or relation, to a part already read, the agent uses `fabrik_add_extraction` instead, which keeps what the part holds.

**Connections jobs.** fabrik adds a connections job for each file whose text it takes, in the scopes it reads when connections are on. A signed-in computer claims it first. While connections are on, the job stays with the computers until no part of the file waits, and fabrik reads what no computer holds. While they're off, a job still waiting after `worker_wait()` moves to Claude Code sessions, and waits until a person's agent claims it. `fabrik_waiting_jobs` gives how many jobs wait, by `lane` and `kind`. A person claims a job only in a scope where they may open files and add or change them.

How far along the reading is, across every scope the person reads, is `fabrik_work_status`'s `connections` line, as section 24 says, which holds while connections are on and their jobs are closed. The agent names a part not yet read as "waiting to be read for connections". It names a part still waiting for its text or its vector as one fabrik is still preparing. It names a failed part as one fabrik could not read, with its reason.

- **Responsible:** the person whose computer reads a part. fabrik, for each new part of a scope it reads while connections are on. The actor whose agent reads a part, or who corrects one.
- **Person:** uploads a file, or asks for a scope's waiting parts to be read. The agent reads each part by section 19, and saves it with `fabrik_save_extraction`, with `p_replace` true to correct a part.
- **Agent:**
  1. Calls `fabrik_get_graph_reader` once in a session, before its first step below.
  2. After each `upload_file` the person agreed to, in a scope fabrik reads, tells the person fabrik reads the file's parts for connections, usually within an hour and at most a day. Elsewhere, calls `fabrik_get_unextracted` with the file's scope as `p_scope`. While its `awaiting_text` is above 0, tells the person fabrik is still preparing the file, and calls it again at the person's next message. Once `awaiting_text` is 0, names the parts from `waiting` and offers to read them, such as "Your 3 files have 24 parts waiting to be read for connections. Shall I read them now?" Reads them only once the person approves.
  3. A file search's `stages.awaiting_extraction` above 0 shows parts waiting. When `stages.waiting_for_classes` is true, fabrik reads none of them: follows the `fabrik:connections` skill's "Connections on, with no class" instead. Otherwise, for a scope fabrik reads, says so in one line, once in a session, such as "17 parts in the General scope are waiting to be read for connections. fabrik reads them, usually within an hour." Elsewhere, says so in one line, with one offer. After a search in one scope, it names the scope, such as "The General scope has 17 parts waiting to be read for connections. Shall I read them now?" After a search across every scope, it gives the total and asks which scope to read. Offers once per scope in a session. `stages.failed_extraction` above 0 shows failed parts: names them from `failed_extraction_parts`, with each reason, and offers to read them. While connections are off, the `fabrik:connections` skill says when to offer to turn them on instead.
  4. Reads up to 20 parts once the person approves. Above 20, its own upload's included, the offer gives the count first, and asks before reading any. In a scope fabrik reads, reads each part in `failed_chunks`. Elsewhere, reads each part in `chunks` and `failed_chunks`.
  5. Takes the glossary's classes and relationships from the answer's `classes` and `relationships`, as section 19 describes. When `classes` is empty, tells the person the glossary has no classes yet, so nothing can be saved, and offers to propose classes through the `fabrik:reference` skill.
  6. For each part it reads, follows section 19, and saves the part with `fabrik_save_extraction`. Calls `fabrik_get_unextracted` again for the next page while parts wait and the person agreed to that many.
  7. Reports how many parts it saved, and the entities and relations each save gave.
  8. For each file it read that holds a plan, a table or a list, offers the file's database form, as section 6 says.
  9. Asked to correct a part's entities and relations, calls `read_file` with the file's `scope` and `path`, which gives each part with its `chunk_id`, reads the part's `text` by section 19, and saves it with `p_replace` true. A person with read and create in the scope replaces fabrik's own save. The actor who saved a part, or an administrator, replaces any other save.
  10. Asked to add an entity or a relation to a part already read, calls `fabrik_add_extraction`. It gives the part's `chunk_id` and the new entities and relations, in the shape section 19 gives. A relation may name an entity the part already holds. It needs read and create in the scope, and keeps the part's other entities and relations.
  11. Asked to tag files, such as with topics, calls `tag_file` with each file's `scope`, `path` and `terms`, as the glossary names them. fabrik adds the terms each comes under, and a tag the file has already adds nothing. A file whose first part is not read yet is refused: the agent tags it once the part is read. Given a list of files and their terms, it tags each file in turn. It reports how many it tagged, and each refusal with its reason.
  12. Asked which files are about a term, such as a topic, calls `tagged_files` with the term. With no term, it gives each such term and how many files it tags.
  13. At the start of a session, calls `fabrik_waiting_jobs`. When its `waiting` holds jobs with `lane` `session` and `kind` `connections`, offers once to read them, in the next-step box, such as "4 files wait to be read for connections. Shall I read them now?" Makes no such offer in a session that offers connections, the update or getting started.
  14. Once the person approves, runs one job at a time. Calls `fabrik_claim_job` with `p_lane` `session` and `p_kinds` `["connections"]`. Calls `fabrik_get_file_parts` with the job's `scope`, and its `payload.name` as `p_file`, and again with `p_from` for the next page. Reads each part by section 19, and saves it with `fabrik_save_extraction`.
  15. Ends each job with `fabrik_finish_job`, with the job's `job_id` and, as `p_result`, how many parts it saved. When it can't read the file, it ends the job with `p_error` and the reason instead. When it stops before the file is done, such as after 20 parts, it hands the job back with `fabrik_release_job`. It gives the job's `job_id` and, as `p_progress`, how many parts it saved. A job handed back uses none of its attempts. A claim lasts 10 minutes, so the agent claims the next job only once it has ended the last. It stops when a claim gives no job, or after 20 parts unless the person agreed to more.
- **Evidence:** each call's result, quoted.

**AI guided:** the agent shows the person each part's entities and relations before it saves them, and waits for their approval.

## 19. Reading a part for its connections

fabrik gives Claude these rules to read each part of a file while connections are on. A person's computer gives Claude Code the same rules, with the same model and limits, to read up to 10 parts in one call. A person, or their agent, follows them to read or correct a part. They write down the things the part names, and how they relate. Section 18 says when a part is read.

These rules are adapted from EdgeQuake's entity extraction instructions, `edgequake/crates/edgequake-pipeline/src/prompts/entity_extraction.rs` and `prompts/parser/tuple_parser.rs`, Copyright 2024-2026 Raphaël MANSUY, under the Apache License 2.0. EdgeQuake ported them from LightRAG, Copyright (c) 2025 LightRAG Team, under the MIT License. The fabrik plugin's `NOTICE` file and `LICENSES` folder hold both notices and licences. The changes are these: the types and relation names come from the business's glossary, the output is the JSON that `fabrik_save_extraction` takes, and the limits are fabrik's.

- **Responsible:** the person whose computer reads the part, fabrik while connections are on, or the actor whose agent reads or corrects the part.
- **Person:** reads the part's text in the file `fabrik_get_unextracted` or `fabrik_get_file_parts` wrote, and writes its entities and relations by the rules below, as `entities.json` and `relations.json`.
- **Agent:** takes the classes and relationships from `fabrik_get_unextracted`, then reads each part by the rules below, and saves it as section 18 describes.
- **Evidence:** each save's result, quoted.

**AI guided:** the agent shows the person each part's entities and relations before it saves them, and waits for their approval.

**Types and relationships:**

- `fabrik_get_unextracted` lists the glossary's classes as `classes`, and its relationships as `relationships`, each `{"relationship", "from_class", "to_class"}`.
- An entity's type is exactly one of those classes, written as the glossary writes it, such as `customer`, `order` or `supplier`.
- A relation's name is exactly one of those relationships, such as `places`, from a `customer` to an `order`. It goes from an entity of its `from_class` to an entity of its `to_class`.
- There is no other type and no other relation name. A thing that fits no class is left out, and so is a relation that fits no relationship.
- When a part names something that matters and fits no class, or a relation that fits no relationship, a person's agent may propose a new class or relationship to the person, through the `fabrik:reference` skill. It is saved only when the person approves. The agent then reads the part again, with the new class or relationship. Until the person decides, the agent leaves that part unsaved.

**Terms of a class:**

- `fabrik_get_unextracted` lists the glossary's terms that each name one thing of a class as `instances`, each `{"term", "class", "broader"}`, such as the topic Masks. `broader` names the term of the same class it comes under, or is null. `get_reference` gives each term's definition.
- A class with listed terms takes no other entity. An entity of that class is one of its terms, named exactly as the list names it.
- Give a listed term when the part names it, or when the part is mainly about it. Leave out a term the part only touches in passing.
- A part that names none of a class's terms, and is about none of them, gives no entity of that class.
- fabrik adds the terms a given term comes under itself, so the answer needn't give them.

**Each part.** Read the part's `text` alone. Use nothing from other parts, other files or the agent's own knowledge.

**Entities:**

- Find each clearly named and meaningful thing in the text that is of one of the classes.
- Give each one:
   - `name`: its readable name as the text gives it, of 1 to 200 characters. Write a name in title case where the text's case carries no meaning. A code such as a postcode, a UPRN or a property reference keeps its exact form. Use the same name for the same thing every time.
   - `type`: one of the classes, of 1 to 100 characters.
   - `description`: what this part says of it, in one to three sentences, in the third person, of 1 to 2,000 characters. Use only what the text says. A thing the text names and says nothing more of takes one sentence on where it appears, such as "Oak Cottage is listed in the valuation sheet's table.".
- Use no internal identifier as a name: no UUID, no hash and no record id. Put such an identifier in the description when the text gives one.
- Give each thing once in a part. Two things in one part take two different names.

**Relations:**

- Find each direct, clearly stated relation between two of the entities in this part that is one of the relationships.
- Split a statement about three or more things into relations between pairs. "J. Smith and K. Smith own Oak Cottage" gives two relations: J. Smith to Oak Cottage, and K. Smith to Oak Cottage.
- Give each relation:
   - `source` and `target`: the names of two entities in this part, written exactly as in their entities. The source is of the relationship's `from_class`, and the target of its `to_class`.
   - `relationship`: one of the relationships listed, written as the glossary writes it.
   - `keywords`: optional, one to five short words or phrases for the relation, such as `freehold` or `sole agency`. fabrik keeps the relationship's name among them.
   - `description`: what the text says of the relation, in one or two sentences, in the third person, of 1 to 2,000 characters.
- A relation goes one way, from its source to its target. Give each pair once for each relationship.
- Give a relation only between two entities given in this part.

**Order and limits:**

- Give the entities first, then the relations. Put the things that take part in relations first, and the most important relations first.
- Give at most 100 entities and 200 relations for one part. Give fewer when the part names fewer.
- Write names, keywords and descriptions in English. Keep a proper name in its own language.

**Before the answer:**

- Two names that differ only in capitals or spacing are one name.
- Check each relation's `source` and `target` against the entity names. Each is the name of an entity in this part, written exactly as in its entity.
- Check that each relation's `source` and `target` are two different entities.
- Check that each name has one type.
- Check that each relation's source is of its relationship's `from_class`, and its target of its `to_class`.
- Correct each entity or relation that fails a check, or remove it.

**The save:**

Save the part with `fabrik_save_extraction`. In this example, the glossary has the classes `customer`, `order` and `supplier`, and the relationships `places`, from a customer to an order, and `supplies`, from a supplier to a customer:

```json
{"function": "fabrik_save_extraction", "schema": "fabrik", "args": {
  "p_chunk": "<the part's chunk_id>",
  "p_entities": [
    {"name": "J. Smith", "type": "customer", "description": "J. Smith ordered 40 oak panels."},
    {"name": "Order 1042", "type": "order", "description": "Order 1042 is for 40 oak panels for J. Smith."},
    {"name": "Harbour Timber", "type": "supplier", "description": "Harbour Timber supplies the oak panels for Order 1042."}
  ],
  "p_relations": [
    {"source": "J. Smith", "target": "Order 1042", "relationship": "places", "keywords": ["phone order"], "description": "J. Smith placed Order 1042 by phone."},
    {"source": "Harbour Timber", "target": "J. Smith", "relationship": "supplies", "keywords": ["trade account"], "description": "Harbour Timber supplies J. Smith on a trade account."}
  ]
}}
```

A part with nothing to save is saved with two empty lists, and counts as read.

fabrik refuses an entity whose type is not a class, and one of a class with listed terms that is none of them. It refuses a relation whose `relationship` is not in the glossary, and one whose ends' classes are not the relationship's `from_class` and `to_class`. It merges an entity with one already saved of the same name and type, in any case and spacing. It keeps each part's description beside the others.

## 24. How far along the business's own work is

The business's fabrik project does some of its own work: its hosted worker reads files' text and prepares their parts to be found by meaning, and fabrik, while connections are on, reads each part for connections. Computers signed in and Claude Code sessions do the rest, through the job queue. `fabrik_work_status` gives where each kind of that work stands, in the scopes the person reads. It is a read with no arguments, through `run_function`. Its `work` lists each kind:

- `text`: files waiting for their text, in files.
- `parts` and `sentences`: parts and sentences waiting to be found by meaning.
- `connections`: parts of each file's latest content waiting to be read for connections.
- `triage`, and each other kind of job in the job queue, in jobs.

Each kind gives `waiting`, `done_last_hour`, and `now`, who does it now: `you`, a computer signed in as the person; `other`, another person's computer; `database`, the business's own fabrik project; and `session`, a Claude Code session. A count stops at 100,000, and `at_least` is then true. A count is a number alone, never a file's name. `jobs` gives the job queue's own counts by kind and lane, `reader` whether connections are on, and `hosted` the hosted worker's two switches.

While a person's computer holds parts for their connections, `connections` gives `now` as `you` for that person, and `other` for everyone else. Once a file has waited `worker_wait()`, fabrik reads what no computer holds, and `now` gives `database`.

`fabrik_waiting_jobs` counts jobs alone. A connections job counts one file however many of its parts wait. An embed job counts a file only once its last part is ready. So `fabrik_waiting_jobs` alone says nothing about how far along the work is.

For an administrator, `fabrik_waiting_jobs` also gives `failed`: the 50 newest jobs that failed on their fifth attempt, in the scopes they read. `fabrik_dismiss_jobs` takes failed jobs off that list once their cause is gone, with the administrator's approval, as the `sources` skill's "A hosted pull failed" says.

- **Responsible:** the person who asks.
- **Person:** asks "How far along is it?", or presses the button of the home card's Work row. In Claude Code, the work pane shows the same under "In your fabrik project", read once a minute while it is open.
- **Agent:**
  1. Asked how far along fabrik's work is, how long until the files are ready, or whether fabrik is reading for connections, calls `fabrik_work_status`, never `fabrik_waiting_jobs` alone.
  2. Answers with one line for each kind that waits: what waits, how many were done in the last hour, and who does it, such as "Connections: 3,248 parts waiting, 410 read in the last hour by your fabrik project." It says "at least" where `at_least` is true. Where a kind waits with nothing done in the last hour and no one doing it, it says so, and names who could: a computer signed in, with `fabrik embed`, or connections, through the `fabrik:connections` skill.
  3. Gives no estimate of when the work ends beyond what the last hour's count shows, and says that the count covers the scopes the person reads.
- **Evidence:** the `fabrik_work_status` result, quoted.

### What the database holds

`fabrik_database_summary` gives what the business's fabrik project holds and what still waits. It is one read with no arguments, through `run_function`, within the person's own grants. Its `scopes` lists each scope the person reads, with:

- `records`: how many of each kind, `activity`, `decision`, `model` and `evidence`.
- `files`: how many, and their size in `bytes`.
- `text`: how many files' text was read, held none, failed or waits. `unsupported` counts files of a kind fabrik does not read, and `not_queued` those never queued, such as a copy of a connected system.
- `parts`: the parts of each file's latest content.
- `graph`: the connections' `entity_mentions` and `relation_mentions` in those parts.

`work` is the whole `fabrik_work_status` answer, and `jobs` the `fabrik_waiting_jobs` answer. An administrator's `jobs` holds the 50 newest failed jobs not dismissed. Anyone else gets no failed jobs.

`whole_graph` gives the distinct entities and relations across every scope to an administrator, and is null for anyone else. A scope whose files the person may not read gives `files`, `text`, `parts` and `graph` as null. They are also null when the project's file search lacks its upgrade `0027-graph-tally`. A count stops at 100,000, and `at_least` is then true.

- **Responsible:** the person who asks.
- **Person:** asks "What's in the database?", or for a summary of the business's knowledge base.
- **Agent:**
  1. Calls `fabrik_database_summary` once, and reads nothing else to answer.
  2. Shows the scopes on `show_card` with `kind` `list`, one row for each scope: its records, files and size, parts and mentions.
  3. Then gives the work waiting, one line for each kind that waits, as step 2 of this section's steps above says. Where the last hour did some of that kind, it adds the time left at that rate, such as "about 3 hours at the last hour's rate".
  4. Says "at least" for each count whose `at_least` is true, and says that the counts cover the scopes the person reads.
- **Evidence:** the `fabrik_database_summary` result, quoted.
