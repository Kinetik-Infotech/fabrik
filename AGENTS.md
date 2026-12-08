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

A search a person runs is bounded the same way. `file_search.search` reaches each part, entity and relation through an index, never every part of the files searched: file search's upgrade `0020-search-by-index` adds `chunk_meaning` and `entity_meaning`, hnsw indexes of the vectors in half precision, from which a search takes the nearest parts and the graph's seeds. It ranks every part whose words match and reads no other part, through `file_search.word_matches`, and each count of what waits stops at 100, named in `stages.at_least`. `sh test/stand-in/run.sh search-backlog` searches 45,000 parts and a graph, and counts the pages one search reads.

## Permission checks

fabrik checks who may read what on sets, in `setup/setup.sql`. `fabrik_private.read_grants()` gives the person's live read grants, and `fabrik_private.readable_records` finds every record they may read from those grants in one query. For a grant limited to the person's own records, it reads them from `fabrik_private.own_records_of`, once for each read. `is_own_record` checks one record. Change who may read what only in a plan that says so. Stored check suite 43 checks that every seat reads the same records as before.

## Messaging importers

A plugin that saves a person's chats from a messaging app, as the whatsapp plugin does, keeps a save list on the person's computer. Each chat on it is saved or skipped, and every other chat is either saved or waits until the person chooses. A skipped chat's messages are deleted on the computer before anything is uploaded, so they never reach fabrik. The whatsapp plugin's `mcp/choice.mjs` is the model.

## Pull requests

Land each change as a pull request, opened from a branch in a worktree under `.claude/worktrees/<branch>`, cut from `origin/main`. Open the pull request, report it, and stop.

Then start a new session in the Claude desktop app to review the build's pull requests, without waiting to be asked. That session fixes what it finds on the build's branches, runs the checks again, and merges the pull requests with a merge commit. It reports to the build session.

## Tests

One run of a test proves it. Never repeat a full run to show a fix holds: write a check that fails without the fix and passes with it. A full stand-in run takes at most 2 minutes, and when it takes longer, the slow check is the thing to fix.

`sh test/stand-in/run.sh` builds a throwaway project, then runs every step side by side, each on its own copy of the build. `sh test/stand-in/run.sh <step> ...` builds and runs only the steps named, and `sh test/stand-in/run.sh --list` names the steps. To check a change, run the step that covers it.

`node scripts/test.mjs plugins/fabrik/__tests__/ plugins/cloudflare/ plugins/humanizer/ plugins/whatsapp/__tests__/ scripts/__tests__/` runs the plugin tests. It gives the run a temporary folder of its own, and removes it when the run ends, even after Ctrl+C. Run one file the same way, with its path.

The stand-in's clusters write their messages in English whatever the computer's language, since each check reads PostgreSQL's `ERROR:` and `NOTICE:` lines.

## The website

fabrik.tech's source is in the private repository `Kinetik-Infotech/fabrik-site`. It builds `llms.txt`, `llms-full.txt` and the website chat's knowledge from this repository's `README.md` and `docs/guides/`, and its `AGENTS.md` says how to change and deploy the site. Rebuild them there after the README or a guide changes. The fabrik mark is in `brand/`.

`workers/connector-front/` is fabrik's connector at `https://mcp.fabrik.tech/<project ref>`, the address setup and the guides give. It passes each request to that project's `fabrik-apps` function, and answers the sign-in metadata and a 401's `WWW-Authenticate` for mcp.fabrik.tech, so Claude signs in for that address against the project's own Auth. Claude shows a custom connector's icon from Google's favicon service for its address's parent domain, which is why the connector has an address on fabrik.tech. It keeps no list of clients and logs nothing. Any Supabase project can hold a function named `fabrik-apps`, so it passes on only JSON, event-stream and plain-text answers, with a fixed set of headers and no cookie, and refuses a redirect or a page, 502. `node workers/connector-front/make-icons.mjs` draws its `src/icons.ts` from `brand/favicon.svg`, after the mark changes. Deploy it on the same account as the site: `cd workers/connector-front && CLOUDFLARE_ACCOUNT_ID=39fedf2a4d187eb433a593ace0656637 npx wrangler@4 deploy`. The stand-in step `relay` tests it against the real function.
