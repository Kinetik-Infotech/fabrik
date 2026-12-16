# fabrik

## Writing

Load the `humanizer:translate` skill before writing anything a person reads, and follow all of its rules, not only the ones its checks catch. Run `checks.mjs` on prose and `checkPage` on a page. Software and services take the field's own verbs: Supabase and Cloudflare host, fabrik stores, setup prompts.

## Other businesses' and people's information

No other business's or person's information leaves where it belongs. Code, comments, tests, documents, plans, commit messages, branch names, PR titles and PR descriptions never name a client, another business, its products, its people, its repositories, or its plans, PRs or commit ids. They never hold personal details. The one exception is a repository's own author, named in its plugin manifests. A change ported from another codebase is described by what it does, never by where it came from. Examples and test data are made up. Before each commit, push and PR, search what is added for such names and remove them. Something already leaked is removed from the files and from the git history.

## The name

Write fabrik in lower case everywhere, at the start of a sentence and in a heading too. Code names such as `exposeFabrik` keep their own case.

## Buttons above the prompt

A plugin that draws buttons above the prompt draws each one as the desktop app's own button, `<Button key label onPress />`, directly in the row's `Box`. It has no `Box` around it, no background, no border, no `plain` and no `variant`. The app makes it one line tall, rounds it and gives its label a readable colour in light and dark mode. The terminal draws it as `[ label ]`.

A `Text` child with its own colour inside a `Button` and a theme's `fill-primary` and `on-primary` don't work: the desktop app ignores both.

## Scheduled work

A function a schedule runs, such as `jobs_dispatch` or file search's `dispatch`, does a bounded amount of work each run, however large the backlog. It takes a batch of at most a few hundred rows, oldest or least recently checked first, and finds each through an index. It never checks every open row against every waiting part in one statement. Each such function has a stand-in check that builds a large backlog and counts the pages one run reads. The check fails when a run reads the backlog whole, as the `jobs` step's backlog check does.

File search's `dispatch` runs `drop_replaced_backlog(50)` each minute, from upgrade `0028-drop-replaced`. It deletes the replaced text of 50 files or records on the list that upgrade makes, and `sh test/stand-in/run.sh replaced-backlog` counts the pages one run reads.

A search a person runs is bounded the same way. `file_search.search` reaches each part, entity and relation through an index, never every part of the files searched: file search's upgrade `0022-search-by-index` adds `chunk_meaning` and `entity_meaning`, hnsw indexes of the vectors in half precision, from which a search takes the nearest parts and the graph's seeds. It ranks every part whose words match and reads no other part, through `file_search.word_matches`, and each count of what waits stops at 100, named in `stages.at_least`. From upgrade `0023-search-as-owner`, its words, nearest parts, seeds and waiting entities are read as file search's owner, through `word_matches`, `nearest_parts`, `nearest_entities` and `waiting_entities`, each keeping only the versions `file_search.readable_versions` gives: storage's read rule for a scope's files, a file the person uploaded in any other bucket, and a record they may read. Upgrade `0024-waiting-entities-by-entity` has `waiting_entities` read each entity's parts through `entity_source`'s key, one entity at a time, up to the first the person may open, since planned without knowing its cap it read every part of the files searched. `sh test/stand-in/run.sh search-backlog` searches 45,000 parts and a graph, and counts the pages one search reads.

A summary of what the project holds is bounded the same way. Upgrade `0063-database-summary` adds `fabrik_database_summary`, one read through `run_function`. It gives each scope the person reads, with its records by kind, its files and their size. It adds each scope's text read, parts, and the entity and relation mentions in those parts. Then it gives `fabrik_work_status`'s answer and `fabrik_waiting_jobs`' answer, and an administrator gets the whole graph's distinct entities and relations.

File search's upgrade `0027-graph-tally` keeps each file's parts and mentions as three more kinds of `work_tally`: `chunks`, `entity_mentions` and `relation_mentions`. Triggers on `chunk`, `entity_source` and `relation_source` keep them, for the file's latest version alone. `file_search.scope_counts` reads them a bucket at a time, never the parts and mentions themselves. Each count stops at 100,000 with `at_least`. `sh test/stand-in/run.sh database-summary` counts the pages one summary reads over 45,000 parts.

## Connections on the computer

`fabrik work`'s connections handler, `plugins/fabrik/cli/connections.mjs`, reads a file's parts for connections on a signed-in person's computer first. It runs `claude --print` with the graph reader's model, schema, limits and rules, from `plugins/fabrik/cli/lib/graph-read.mjs` and `graph-prompt.mjs`. `scripts/graph-reader-prompt.ts` copies them into the graph reader as `read.js` and `prompt.ts`. It passes no `ANTHROPIC_API_KEY` or other provider's setting, `NOT_PASSED`, so Claude Code reads under the person's own sign-in. Each call claims up to 10 parts for 10 minutes with `fabrik_claim_extraction`, in the scopes `fabrik_private.connection_buckets()` gives, and keeps them with `fabrik_record_extractions`.

The handler runs the fabrik plugin's `connections` setting's number of calls side by side: `off` runs none, 1 to 5 that many, and anything else 3. One call's failure stops the others before their next claim, and a usage limit hands the parts and the job back.

File search's upgrade `0026-connections-on-the-device` adds the claim to each chunk. `file_search.graph_waiting` then skips a part a computer claimed in the last 10 minutes. It also skips every part of a file whose text was taken less than `worker_wait()` ago. fabrik's upgrade `0059-connections-on-the-device` adds the two functions and keeps each file's `connections` job in the device lane.

While connections are on, `jobs_dispatch` leaves it there until no part of the file waits, and the graph reader reads what no computer holds. While they're off, the job moves to the session lane after `worker_wait()`. Once they're on again, `close_connections_jobs` moves each such job back to the device lane, from upgrade `0064-jobs-back-to-computers`, which also gives each file whose parts still wait a device job again. A computer also claims an `embed` job that fell back to the hosted lane, since no hosted function runs one. `sh test/stand-in/run.sh connections-device` and `plugins/fabrik/__tests__/connections.test.mjs` test it.

## Permission checks

fabrik checks who may read what on sets, in `setup/setup.sql`. `fabrik_private.read_grants()` gives the person's live read grants, and `fabrik_private.readable_records` finds every record they may read from those grants in one query. For a grant limited to the person's own records, it reads them from `fabrik_private.own_records_of`, once for each read. `is_own_record` checks one record. Change who may read what only in a plan that says so. Stored check suite 43 checks that every seat reads the same records as before. A save's grant check, `fabrik_task.grant_for`, finds the person's grant with `fabrik_task.standing_grant`, one read through `authorisation_standing_idx`, however many grants and used approvals they hold, from upgrade `0050-grant-lookup`. A task function that reads a list a page at a time, such as `fabrik_task.scopes`, keeps each page and joins them once with `fabrik_task.joined`, and never copies the list again with each page. The stand-in's `grant-lookup.sql` counts the grant check's page reads.

## Messaging importers

A plugin that saves a person's chats from a messaging app, as the whatsapp plugin does, keeps a save list on the person's computer. Each chat on it is saved or skipped, and every other chat is either saved or waits until the person chooses. A skipped chat's messages are deleted on the computer before anything is uploaded, so they never reach fabrik. The whatsapp plugin's `mcp/choice.mjs` is the model.

## Pull requests

Land each change as a pull request, opened from a branch in a worktree under `.claude/worktrees/<branch>`, cut from `origin/main`. Check the change as "Tests" says, open the pull request, report it, and stop.

Then start a new session in the Claude desktop app to review the build's pull requests, without waiting to be asked. That session fixes what it finds on the build's branches and checks each fix the same way: `sh test/stand-in/run.sh --changed` and `node scripts/test.mjs --changed`. It quotes the last lines of each run in the pull request, and merges it with a merge commit only when both passed. It reports to the build session.

## Tests

Test only the parts a change affects. After each change, run the checks that cover it, and nothing more:

```bash
sh test/stand-in/run.sh --changed
node scripts/test.mjs --changed
```

Both take the files changed against `origin/main`: committed on the branch, changed and not committed, or new. The first runs the stand-in's steps that cover them, as `test/stand-in/steps.map` names them. The second runs the node test files that cover them.

No line of `steps.map` gives every step. Four SQL files build the database: `setup/setup.sql`, `setup/file-search.sql`, `setup/file-search-scopes.sql` and `test/stand-in/supabase.sql`. `steps.py` reads each of them `by-sql`, for what changed in it. Each statement a changed line falls in names the function, table, view or policy it makes or changes. A function of those files that names one of them changes with it. A table changes with a changed function that a trigger or policy on it calls.

The steps whose own files name one of them run, with `versions` and `upgrades`. Where no step names one, `stored-checks` runs. A step's own files are its part of `run.sh` and its stand-in and test files. Each other file the map gives it and at most two other steps counts too.

`steps.py` reads `run.sh` `by-step`. A changed line in a step's function runs that step. A changed line in a shell function or a setting runs the steps that call or read it. A changed line in the build runs `stored-checks`. Any other line is the runner's own and runs no step, since `scripts/__tests__/stand-in-runner.test.mjs` checks the runner. `python3 test/stand-in/steps.py why . $(sh test/stand-in/run.sh --list)` names each changed file and the steps it gave.

A test file covers a file it imports or names by path or file name, outside a comment. A file name counts only when no other file of the repository has it, so a test that names `SKILL.md` or `plugin.json` covers none of them. It also covers each file that imports such a file, however many imports away. `test/tests.map` names the test files for the files no test file names, and no line gives a common file every test file. A changed file neither map covers fails its run, naming it, so a new file gets its line in the same change. The stand-in's `versions` step checks that every file of the repository is in `steps.map`. `scripts/__tests__/changed-only.test.mjs` checks what both runners pick for a change to one function in `setup.sql`, to `run.sh` and to one skill.

To run a failed step again after a fix, name it: `sh test/stand-in/run.sh <step> ...`. Run a failed test file again the same way: `node scripts/test.mjs <file>`. One run proves a check. Never run the same steps or files again to show a fix holds: write a check that fails without the fix and passes with it. Never run the whole stand-in, or every node test, while building or reviewing. A person may ask for the full stand-in, `sh test/stand-in/run.sh`, by hand.

`sh test/stand-in/run.sh` builds a throwaway project, then runs every step side by side, each on its own copy of the build, and `sh test/stand-in/run.sh --list` names the steps. At most `STAND_IN_JOBS` steps run at once, by default half the computer's processors, and the longest steps start first. A run of steps that need no build, such as `versions`, builds nothing. A step takes at most 2 minutes, and when one takes longer, its slow check is the thing to fix, never a limit to raise. Each run ends with each step's time.

The plugins' node tests need no database, and no stand-in step runs them. `node scripts/test.mjs <files or folders>` runs them. It gives the run a temporary folder of its own, and removes it when the run ends, even after Ctrl+C.

The stand-in's clusters write their messages in English whatever the computer's language, since each check reads PostgreSQL's `ERROR:` and `NOTICE:` lines. Each run's work folder is under `/tmp`, since a socket's path takes at most 104 characters. The run stops every cluster in it when it ends or is stopped.

## Deploying to Cloudflare

Every Wrangler command for fabrik's own Cloudflare account runs through `sh scripts/deploy-worker.sh <folder> [command]`, from the repository's root. With no command after the folder it deploys; `secret put`, `deployments list` or `rollback` may follow instead. It runs Wrangler in that folder on fabrik's account, `39fedf2a4d187eb433a593ace0656637`, which holds fabrik.tech. It reads fabrik's own API token from the Keychain item `cloudflare-fabrik` for that one command, and never puts it in a command's arguments.

It never uses Wrangler's sign-in, which every project on this computer shares, so a `wrangler login` elsewhere never moves a deploy. Without the token it stops and prints the one command the owner runs to store it. An agent never asks for, reads or types the token.

Each Worker's `wrangler.toml` names the account as `account_id`. `scripts/__tests__/cloudflare-account.test.mjs` fails on a Worker's `wrangler.toml` without it. It also fails on a Wrangler deploy that skips `scripts/deploy-worker.sh` in a file a person reads outside `plugins/`, whose deploys run on each person's own account.

## The website

fabrik.tech's source is in the private repository `Kinetik-Infotech/fabrik-site`. It builds `llms.txt`, `llms-full.txt` and the website chat's knowledge from this repository's `README.md` and `docs/guides/`, and its `AGENTS.md` says how to change and deploy the site. Rebuild them there after the README or a guide changes. The fabrik mark is in `brand/`.

`workers/connector-front/` is fabrik's connector at `https://mcp.fabrik.tech/<project ref>`, and Beagle's at `https://mcp.beagle.bot/<project ref>`, the addresses setup and the guides give. It passes each request to that project's `fabrik-apps` function, and answers the sign-in metadata and a 401's `WWW-Authenticate` for the address the request came to. Claude then signs in for that address against the project's own Auth. Claude shows a custom connector's icon from Google's favicon service for its address's parent domain. That is why the connector has an address on fabrik.tech and one on beagle.bot. It keeps no list of clients and logs nothing. Any Supabase project can hold a function named `fabrik-apps`, so it passes on only JSON, event-stream and plain-text answers, with a fixed set of headers and no cookie, and refuses a redirect or a page, 502. `node workers/connector-front/make-icons.mjs` draws its `src/icons.ts` from `brand/favicon.svg`, after the mark changes. Deploy it on the same account as the site: `sh scripts/deploy-worker.sh workers/connector-front`. The stand-in step `relay` tests it against the real function.
