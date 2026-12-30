---
name: actor
description: Use when a person's agent, or an autonomous agent, works in the business's organisational knowledge base (fabrik) as one actor. Covers setting up one folder per person and signing in with the actor's own account, with `fabrik setup` and `fabrik sign-in`. Covers working in fabrik through the fabrik-apps connector's tools and the plugin's own, uploading, listing, downloading and reading files, and searching them and deleting one for good, within that actor's permissions.
---

# Actor

This skill lets an agent work in a business's organisational knowledge base (fabrik) as a single actor,
through the fabrik-apps connector's tools and the fabrik plugin's tools. fabrik is the `fabrik` schema in the
business's own Supabase project. A **tool** is an operation the connector or the plugin gives the agent, such as
`search` or `rpc`. A **database function** is an operation stored in the project's database, such as
`fabrik_get_actor`, and `rpc` calls one through Supabase's REST API.

The connector is how every Claude client reaches fabrik. Its tools are `search`, `get_record`, `list_records`,
`save_record`, `link_records`, `unlink_records`, `list_scopes`, `get_reference`, `save_term`, `save_relation_type`,
`upload_file`, `read_file`, `tag_file`, `tagged_files`, `show_records`, `show_board` and `show_graph`, and the tools for notes, documents, the profile,
projects, tasks, workflows, contacts, groups, the person's writing voice and an administrator's mail, which `show_mail_setup` sets up on a card: reading, drafts, sending and moving to Trash. The connector's `records` skill lists them and
names the one for each task.

Each connector serves one business's fabrik, and takes the business's name from the title of the business profile in
General. It puts the name in quotes at the start of its instructions and of each tool's description, such as
`"Kinetik" fabrik: `. Each result gives it as `fabrik`, with the project's reference. Where no profile is readable, or
its title holds more than a plain name of up to 60 characters, the connector names the project alone. A person can have
two fabrik connectors in Claude, one for each business, whose tools have the same names. The agent calls the one that
names the business the work is for, and reads `fabrik` in the result to check.

The plugin's tools below reach what the connector has no tool for: a database function through `rpc`, files in the
agent folder, and pages.

Changes go through the assistant, `@fabrik:assistant`, which asks before each change. A session that is
neither does not make changes itself with these tools.

An **actor** is a person, an agent or an application with access to the project. An actor signs in as a **Supabase
Auth user**: an account with an email address and password. What the actor may do is what fabrik
grants that account.

## 1. One folder per person

One folder on the person's computer works in one business's project as one person. The folder holds an
**actor file**, `.fabrik-actor.json`, which names the project and the person's email address. It holds no
password and no token.

Some people can't add the fabrik-apps connector, such as a member of a Claude team that allows no custom
connectors. They sign the folder in with `fabrik sign-in --folder <folder> --local`. The actor file then says
`"connector": "local"`, and the folder goes on the list of local folders in `~/.config/fabrik`. The fabrik plugin's
local connector then serves the connector's own tools in a Code session opened there. It passes each call to the
fabrik-apps hosted function with the folder's saved sign-in. In a folder not on that list it lists no tools, whatever
the folder's actor file says.

The folder is the **agent folder**, the person's one folder for their agent.
The person puts files there for the agent, and the agent uploads files directly in it into Storage.
The agent also reads a call's JSON arguments there and writes its result there. It draws and
prints pages there, and reads the files the person gives it.

The fabrik plugin is installed with:

```sh
claude plugin install fabrik@fabrik
```

**The fabrik command.** A person sets up a folder with the `fabrik` command, which keeps four commands:
`setup`, `sign-in`, `upgrade` and `import maxy`. `fabrik` stands for this, on macOS and Linux:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs
```

On Windows, in PowerShell:

```powershell
node "$env:USERPROFILE\.claude\plugins\marketplaces\fabrik\plugins\fabrik\cli\fabrik.mjs"
```

On macOS and Linux, this line, added to the shell's start-up file, such as `~/.zshrc`, lets the
person type `fabrik`:

```sh
alias fabrik="node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs"
```

On Windows, this line, added to the PowerShell profile, does the same:

```powershell
function fabrik { node "$env:USERPROFILE\.claude\plugins\marketplaces\fabrik\plugins\fabrik\cli\fabrik.mjs" @args }
```

- **Responsible:** the person the agent works for; for an autonomous agent, whoever runs it.
- **Person:** sets up the folder in a command-line application, such as Terminal in macOS or
  PowerShell in Windows. Their own values go in place of the angle brackets:

  ```sh
  fabrik setup --folder <folder> --email <email> --url <project URL> --key <publishable key>
  ```

  It makes the folder, and sets the folder's agent, the assistant, `fabrik:assistant`,
  unless `--agent <plugin>:<agent>` names another agent a folder can run. `fabrik:worker` isn't one: the
  assistant starts it for a task. Setup then installs the agent's plugin from the
  fabrik marketplace, and signs the person in, which writes the actor file. The project URL and
  publishable key come from the project administrator; without `--url` and `--key`, the sign-in asks
  for them. The first time, with a password an administrator created, the person adds
  `--new-password` and then chooses their own. Running it again is safe: each step says what it did,
  or that it was already done. On a computer with only the Claude desktop app, `claude` isn't on the
  command path, so `--claude "<program>"` names the app's own program, from `CLAUDE_CODE_EXECPATH`. A
  person joining a fabrik their administrator added them to follows the `fabrik:join` skill, which runs
  all of this for them.

  A folder that already exists is signed in, and its actor file written, with:

  ```sh
  fabrik sign-in --folder <folder> --email <email>
  ```

  An account kept in Maxy moves into fabrik with `fabrik import maxy --ssh <user@computer>`, run by
  the business's owner in their signed-in folder. It reaches the computer Maxy runs on, such as a
  Raspberry Pi, over SSH, and exports the account there. It copies the export into a new
  `maxy-export-` folder and loads it. SSH asks for that computer's password in the terminal, so the person runs the command
  themselves. With more than one install or account there, it names each one, and `--brand` and
  `--account` choose. An export folder loads with `fabrik import maxy <folder>`.

  The folder is never inside a git repository, where its JSON and its uploads could be committed
  and pushed. Claude Code reads its settings when a session starts, so the person then starts a new
  session, opened on the folder.

  **The plugin's settings.** These are used only in a folder with no actor file. They are set with
  `--config <setting>=<value>` on `claude plugin install`, or with `claude`, then `/config`, in the
  fabrik plugin's row:

  | Setting | Value |
  |---|---|
  | **Project reference** (`project_ref`) | the 20-character code in the project's address, `https://<project reference>.supabase.co` |
  | **Auth user's email** (`auth_email`) | the email address the actor signs in with |
  | **Agent folder** (`agent_folder`) | the full path of the agent's one folder. The person puts files there for the agent, and the agent uploads from it; left unset, none of its uses is allowed |
  | **whisper.cpp program** (`whisper_cli`) | the full path of whisper.cpp's `whisper-cli` program, which transcribes recordings. Left unset, the plugin looks in `%LOCALAPPDATA%\fabrik\whisper\Release` on Windows, on the command path, and in `/opt/whisper.cpp` |
  | **whisper.cpp model** (`whisper_model`) | the full path of whisper.cpp's `ggml-base.bin` model. Left unset, the plugin looks in the install script's folder, `~/.local/share/fabrik/whisper` or `%LOCALAPPDATA%\fabrik\whisper`, then in Homebrew's whisper.cpp folder and in `/opt/whisper.cpp` |

  Claude Code refuses an empty value, and then saves none of the command's settings. The whisper.cpp
  settings apply in every folder.

- **Agent:** none. The folder and the settings belong to the person.
- **Evidence:** `fabrik setup`'s lines, and the agent's `whoami` result.

The plugin needs Node.js 26 on the computer that runs the agent. `fabrik setup` stops on another
version, and names the command that installs it.

## 2. Sign-in

Signing in links the agent to the actor's own account, so everything it does is done as that actor.

Signing in gives the plugin two tokens from Supabase, which work like keys. A short-lived token
lets the agent work for a limited time, which the project sets. A long-lived token lets the plugin
get a new pair without the password. The plugin keeps only the long-lived token, in a private file
on the computer: `~/.config/supabase-auth/<project reference>/<email>.json`. Only the person's own
computer account can read that file. The password is never stored.

Before each call, the plugin checks the short-lived token. When it is about to run out, the plugin
sends the long-lived token to Supabase for a new pair. It saves the new long-lived token in the file.

Supabase refuses the long-lived token once the project administrator bans or deletes the account.
The agent's next call then fails with a message giving Supabase's reason and the exact sign-in
command.

A person can check the session without the agent:

- The session file exists while the plugin holds a session. Deleting it ends the session on that
  computer once the current short-lived token runs out.
- The project administrator can see when the account last signed in.
- Running the sign-in again always starts a fresh session.

- **Responsible:** the person themselves; for an autonomous agent, whoever runs it.
- **Person:** in the folder, runs:

  ```sh
  fabrik sign-in
  ```

  In a folder already signed in, it signs in again as that folder's person, with the project's
  address and key saved at the first sign-in. It asks for the password. Nothing shows while the
  password is typed. `--new-password` replaces a password an administrator created with the person's
  own; a person who set their own password, such as the project's owner, leaves it out.
  `--url <project URL> --key <publishable key>` gives the project's address and key on the command
  line. In a folder not yet signed in, the person runs `fabrik sign-in --folder <folder> --email <email>`,
  as section 1 describes.

  With an authenticator app on the account, the sign-in asks `Code:` after the password. The person
  types the six-digit code the app shows. A refused code is asked for again.

  `--second-factor` adds an authenticator app to the account. The sign-in prints a secret and an
  address that starts `otpauth://`. The person adds the secret to the app, then types the app's code.
  Adding an app ends the account's other sessions, and each of the person's other folders is signed
  in again.
- **Agent:** calls `whoami`. If it responds with a sign-in command, gives the person that command
  exactly, and waits until they say it is done. `whoami`'s `secondFactor` is true for a sign-in that gave a code.
- **Evidence:** the command's "Signed in as" line, and the agent's `whoami` result.

## 3. Tools

The agent reads and changes fabrik's data, and uploads and lists files, as the actor. The agent
uploads files directly inside the agent folder, where the person puts files for it and it saves its
own. The actor's permissions, and the person's approval of each upload, decide what is uploaded.

| Tool | What it does |
|---|---|
| `whoami` | the signed-in Auth user's id and email address, the project's reference, the agent folder, the newest 50 files directly inside it, newest first, as `agentFiles`, with how many there are as `agentFileCount`, and the schema `rpc` uses when a call names none, `fabrik` |
| `rpc` | calls a database function, with named arguments. `file_args` places JSON from files directly in the agent folder into the arguments, and `result_file` writes the result to a new file there, replying with a summary of its plain values. A reply of `refused` true is a refusal, given with its `problem` sentence, as a refusal the function raises is, and no result file is written. An error's `details` come with its `problem`, such as the key a duplicate breaks |
| `call_function` | calls one of the project's hosted functions, with a JSON body. `result_file` writes the reply to a new file directly in the agent folder, replying with a summary of its plain values, as `rpc`'s does. A refusal gives the function's own `problem` sentence, and its whole reply as `body` |
| `upload_file` | uploads one file, up to 50 MB, directly inside the agent folder into a Storage bucket. A file over 6 MB goes in parts, with Supabase Storage's resumable upload. It refuses a hidden file, a link and a file in a folder within it. It then reads the file's text on this computer, with file search's own reader, for up to 2 minutes, and makes the file's vectors on this computer for up to 1 minute. A file it can't read waits for file search to take its text. Its `search` says how that went: `embedded` with the vectors made and the `runtime` used, or why not, such as `not_embedded` while the gte-small model is not on this computer yet |
| `embed` | a command, not a tool: `node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs embed`, which the agent runs with Bash in the agent folder. It makes file search's vectors on this computer for the parts waiting in the scopes where the actor may open files and add or change them. It stops when nothing waits, or after 10 minutes, and says how many it made, how many failed and how many still wait. The first run downloads the gte-small model and what runs it once, about 235 MB on Windows, Linux and an Apple silicon Mac, and 165 MB on an Intel Mac |
| `export` | a command, not a tool: `node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs export`, which the agent runs with Bash in the agent folder when the person asks to export their records. It writes every record the actor may read to `fabrik-export-<today>` there, as Markdown: a folder for each scope, one for each kind inside it, one file for each record, and `README.md` listing them. `--to <folder>` names another folder, which must be empty or new. It says how many records it wrote, and exits 1 when some could not be read, which `README.md` lists. Tell the person the folder's full path, and that it holds their private records as plain files |
| `list_files` | lists one folder of a Storage bucket, as far as the actor may see it |
| `download_file` | downloads one file from a Storage bucket into a new file directly in the agent folder, as "Downloading a file" describes |
| `mail_download_attachment` | downloads one email attachment from a mailbox set up in fabrik into a new file directly in the agent folder, as "Downloading an email attachment" describes |
| `read_file` | reads one file in the agent folder or in a folder within it, and gives the agent its content, or lists a folder there, as "Reading a file" describes |
| `copy_to_agent_folder` | copies one file from a folder added to the session when it started into a new file directly in the agent folder, for an upload or a page tool, as "A folder added to the session" describes |
| `take_rows_file` | takes a page of a source's rows into fabrik from a JSON file, through the connector's `take_rows`, 500 rows a call, so no row is retyped. The file is a tool result Claude Code saved for this session, such as a Google Calendar page, or a file directly in the agent folder. `list` names the rows' list in it, such as `events`. `changed_field` and `changed_since` send only the rows changed after a time, and the answer's `latest` is the new cursor. `dated_field` and `dated_from` also send every row dated from then on. It stops at the first refusal and gives it |
| `check_plugins` | at the start of a session: each plugin installed from the fabrik marketplace that is behind the newest release in the Plugins scope, and what the session's folder holds, as "Connect a folder again" describes. It changes nothing |

The connector's `upload_file` and `read_file` take and give a file's content in the call itself, for a file in a scope.
The plugin's `upload_file` and `read_file` work on a file in the agent folder. The plugin's page tools draw and print pages in the agent folder from what fabrik returns. The
plugin's `fabrik:print` skill and the connector's `board`, `graph`, `reference` and `writing` skills cover them.
In a folder with no one signed in, the plugin serves only its page tools, `run_code` and `check_plugins`.

- **Responsible:** the actor, and the person accountable for them.
- **Person:** shares a file in the chat, or puts it in the agent folder. Each scope's files are in
  its own bucket, named after the scope's code, and fabrik decides who may use each one.
- **Agent:** calls the tools as the actor. A refusal from fabrik, or from Storage, is the actor's
  permissions at work, and should be reported as it came. `rpc` calls a function in the `fabrik`
  schema when the call names no schema. Uploads read files directly in the agent folder, not in a
  folder within it. The agent uploads a file from where it is. A file the person shares in the chat
  is saved directly in the agent folder first, as it is, never retyped. Before uploading, the agent
  lists every file in one table: the file, where it came from, the scope and the path. Where it came
  from is one of: given by the person, made by the agent, or downloaded from a scope, with that
  scope's name. It lists only files the person named or asked for, and uploads them all once the
  person approves them, in words in the chat. The agent uploads only files the person has given it or
  asked it to make, never one it found elsewhere on the computer. Uploads replace an existing file
  only when asked with `overwrite`. The agent then names the parts waiting to be read for connections.
  It reads them once the person approves, as section 18 of the connector's `records` skill's `references/connections.md` describes. It calls `fabrik_get_unextracted` and `fabrik_save_extraction`. It reads in the person's own
  Claude subscription. `list_files` on a bucket that does not exist returns an empty list. A long
  result is cut short, and says so; a file over the plugin's size limit is refused, with the limit
  named.
- **Evidence:** each tool's result, quoted.

## A folder added to the session

The person can add a folder of their own to a session when they start it, such as their Downloads
folder. Claude Code writes the folders added at the start in the session's transcript, and the fabrik
plugin's hook reads them there. A folder added during a session is read in a new session.

The database operator and the business analyst read such a folder, read only. They find its files with
`Glob` and `Grep`, each given the folder's full path as `path`, and read a file with `Read`. They
write and change files in the agent folder alone. The agent copies a file into the agent folder with
`copy_to_agent_folder`, after the person's agreement. It then uploads the copy, or works on it with
a page tool.

- **Responsible:** the person who adds the folder.
- **Person:** adds the folder when they start the session, and names the file they want.
- **The agent:** names the folder in its first reply that uses it. It copies a file in only once the
  person approves, and uploads it from the agent folder as section 3 describes.
- **Evidence:** the `copy_to_agent_folder` result, with the new file's path and SHA-256.

**AI guided:** the agent names the file it would copy and the new file's path, and waits for the
person's approval.

## Connect a folder again

A folder made with `fabrik setup` holds an actor file, `.fabrik-actor.json`, naming its person, and a
`.claude/settings.json` naming its agent. A reinstall can remove either, and the folder's own files
stay. A folder missing either is disconnected, and its sessions stop uploading. The same `fabrik setup`
command connects it again. `check_plugins` gives the folder as `sessionFolder` at the start of each
session.

1. **Name the folder and what it is missing.**
   - **Person:** asks why the folder's sessions are not uploading, or says the folder is not connected.
   - **The agent:** reads `sessionFolder` from `check_plugins`. When `connected` is false and
     `madeBySetup` is true, it names the folder by its full path, and says in one line what is
     missing: the sign-in, the agent, or both. When `uploadProblems` holds lines, it names the
     problem and its fix in one line.
2. **Fill in the folder, the email and the agent.**
   - **Person:** answers only what the agent asks.
   - **The agent:** reads `sessionFolder.reconnect`. It holds the folder's full path, the email and the
     agent, and where each came from:
     - The email: the account the folder's earlier sessions signed in as, or else the fabrik plugin's
       settings.
     - The agent: the folder's agent setting, or the agent of its earlier sessions, when a folder
       can run that agent, or else fabrik's assistant, `fabrik:assistant`.
   - The agent names the email and the agent with where each came from, in one line. When `command`
     is null, it asks for the email before it gives the command.
3. **Run the command in the Terminal.**
   - **Person:** runs the command in Terminal on macOS and Linux, or in PowerShell on Windows. They
     type the password into the sign-in's own prompt. Then they start a new Code session on the
     folder, and type `who am I?`.
   - **The agent:** gives `sessionFolder.reconnect.command` as it is, in a code block, for the system
     `shell` names. It runs as pasted. With an answer from the person, such as another email or
     agent, it gives the command again with that value.

**AI guided:** the agent gives the person the command, and waits for them to say it has run.

## Reading a file

A person can give the agent a file to work from, such as a price list to build records from.
They put it in the agent folder, or in a folder within it, and the agent reads it with `read_file`.
Given a folder, `read_file` lists its folders and files, with each file's size. The agent reads only
files and folders inside the agent folder that are not hidden and are not links. It reads nothing
else on the computer this way, and writes nothing.

| Type | Files | What the agent is given |
|---|---|---|
| Text | `.md` `.txt` `.csv` `.tsv` `.json` `.jsonl` `.yaml` `.yml` `.xml` `.html` `.htm` | the text, up to 2,000 lines a call |
| Notebook | `.ipynb` | each cell's source and text output, in order |
| Picture | `.png` `.jpg` `.jpeg` `.gif` `.webp` `.heic` `.heif` `.tif` `.tiff` | the picture, with its longest side cut to 2,000 pixels |
| PDF | `.pdf` | each page's text, up to 20 pages a call. A page with no text, such as a scan, is read by character recognition, and says so |
| Word and similar | `.docx` `.odt` `.rtf` | the text |
| Spreadsheet | `.xlsx` `.ods` | each sheet's cells, under the sheet's name. Dates read as `YYYY-MM-DD`, times as `HH:MM`, and a duration as its total hours, such as `36:00` |
| Slide deck | `.pptx` `.odp` | each slide's text, by slide number |
| Recording | `.mp3` `.m4a` `.wav` `.aac` `.ogg` `.opus` `.flac` | what was said, with the time each part starts, and the language |
| Video | `.mp4` `.mov` `.m4v` `.webm` `.mkv` `.3gp` | still pictures every few seconds and at each change of scene, with what was said at their times |

- A file over 50 MB is refused, and so is a picture over 10 MB and a video over 5 minutes.
  A recording has no length limit, but its transcription stops after 20 minutes of work.
- A long text is given in parts of up to 100,000 characters. Each part says where the next one
  starts, with `offset`, and with `from` inside a line longer than one part. A long PDF is read 20 pages at a time, chosen with `pages`.
- Older `.doc`, `.xls` and `.ppt` files are refused. The person saves them in the newer format.
- Office files give their text only, not their layout, formulas, pictures or notes. When the person
  asks about those, the agent says so.
- The recording stays on the computer; nothing is sent to be transcribed.

PDFs, pictures, recordings and videos need programs on the computer. A PDF needs Poppler, and
Tesseract for a page with no text. A picture needs ImageMagick. A recording needs FFmpeg and
whisper.cpp. A video needs FFmpeg, and whisper.cpp for its speech. When one is missing, the agent is
told, with the line that adds it. The macOS lines need macOS 15 or later, and the Windows lines need
Windows 10 version 1809 or later.

| Program | macOS | Windows | Debian and Ubuntu |
|---|---|---|---|
| `pdftotext`, `pdftoppm`, `pdfinfo` | `brew install poppler` | `winget install oschwartz10612.Poppler` | `sudo apt install poppler-utils` |
| `tesseract` | `brew install tesseract` | `winget install UB-Mannheim.TesseractOCR` | `sudo apt install tesseract-ocr` |
| `ffmpeg`, `ffprobe` | `brew install ffmpeg` | `winget install Gyan.FFmpeg` | `sudo apt install ffmpeg` |
| `magick`, or `convert` and `identify` on Debian and Ubuntu | `brew install imagemagick` | `winget install ImageMagick.ImageMagick` | `sudo apt install imagemagick libheif-plugin-libde265` |
| `whisper-cli` and its model | Kinetik's install script: `brew install whisper-cpp`, and `ggml-base.bin` in `~/.local/share/fabrik/whisper` | Kinetik's install script: whisper.cpp's `whisper-bin-x64.zip` and `ggml-base.bin` in `%LOCALAPPDATA%\fabrik\whisper` | whisper.cpp's `whisper-bin-ubuntu-x64.tar.gz`, and `ggml-base.bin` from its Hugging Face models |

The last column is for Debian 13 and Ubuntu 24.04, or later. Another Linux has the same programs in its own package manager.

The install script puts whisper.cpp where the plugin finds it. On Linux, the person saves the full
paths of `whisper-cli` and `ggml-base.bin` as the whisper.cpp settings in section 1. A program added with `winget install` is found only from a new
PowerShell window and a new session.

- **Responsible:** the person who gives the agent the file.
- **Person:** puts the file directly in the agent folder, and asks for what is to be made from it.
  Without the agent, opens the file in its own program.
- **Agent:** calls `read_file` with the file's full path. It reads the file only for what the
  person asked. A refusal is reported as it came, with the line that adds a missing program.
- **Evidence:** the `read_file` result.

## Downloading a file

The agent downloads a file from a Storage bucket with `download_file`, as the actor. fabrik's storage
rules decide which files the actor may download. The file goes into a new file directly in the agent
folder, and the reply gives its full path, size, type and SHA-256. The agent can then read it with
`read_file`, and the person can open it there.

- A name already in the agent folder is refused before anything is downloaded. The agent names a new
  file.
- A file over 50 MB is refused, and nothing is kept.

- **Responsible:** the person who asks for the file.
- **Person:** asks for the file by its bucket and path, and opens it in the agent folder.
- **Agent:** calls `download_file` with the bucket, the path and the full path of a new file directly
  in the agent folder. Tells the person where the file is. A refusal is reported as it came.
- **Evidence:** the `download_file` result.

## Downloading an email attachment

The agent downloads one attachment of an email with `mail_download_attachment`, as the actor, when the person
wants the file itself, such as a signed PDF. It reads the attachment from a mailbox set up in fabrik, through the
fabrik-apps connector. It writes the attachment into a new file directly in the agent folder. It changes nothing in fabrik or in
the mailbox, so it needs no approval. The reply gives the file's full path, size, type and SHA-256. Reading an
attachment's text needs no download: the connector's `mail_fetch_attachment` reads a PDF, Word or Excel file's text.

- A name already in the agent folder, or a hidden name, is refused before the attachment is read. The agent names a
  new file.
- An attachment over 25 MB is refused, and nothing is written. Only an administrator reads a mailbox.

- **Responsible:** the person who asks for the file.
- **Person:** asks for the attachment, and opens it in the agent folder.
- **Agent:** calls `mail_download_attachment` with the mailbox, the folder, the message's `uid` and `uid_validity`, the
  attachment's `part`, as `mail_read`, `mail_search` or `mail_fetch_body` give them, and `file`, a new file directly in
  the agent folder. Tells the person the file's full path. A refusal is reported as it came.
- **Evidence:** the `mail_download_attachment` result.

## Search results and file deletion

How a search's results are shaped, and how a file is deleted for good, are in the connector's `records` skill, in its file `references/search-results.md`. Read it with the connector's `read_skill`, with `name` `records` and `path` `references/search-results.md`.

## Passwords

An agent should never ask for a password in chat, and never accept one that is offered. Anything
pasted into a conversation is kept in its transcript. If a password arrives anyway, the agent should
say plainly that it is now in the conversation record and that it is not using it. The person
should then change it. The agent should never repeat it back.

## Problems

- **The plugin has only its page tools and `check_plugins`:** no one is signed in for this folder.
  The folder has no actor file, and the plugin's settings name no person. A folder `fabrik setup` made
  is connected again as "Connect a folder again" describes. Any other folder is set up with `fabrik
  setup`, as section 1 describes, and the person starts a new session.
- **The plugin does not start, naming `.fabrik-actor.json`:** the actor file cannot be used. The person
  deletes it and signs in again with `--folder`.
- **`whoami` gives a sign-in command:** the session has ended, because the session file was deleted,
  it expired, or the password changed. The agent gives the person the command exactly; nothing in
  fabrik is lost.
- **`whoami` names someone else, or another project:** the session was opened on another folder, or
  the actor file names another person. The person opens the session on their own folder, or signs
  it in again with `fabrik sign-in --folder <folder> --email <email>`, and starts a new session.
- **An administrator's agent gets "No enabled fabrik actor for this Auth user":** the business's second
  factor is set to administrators, and the sign-in gave no code. The administrator adds an
  authenticator app with `fabrik sign-in --second-factor`, or signs in again and types its code.
- **Sign-in refuses the email or password:** the person checks both; if they still fail, the
  project administrator resets the password, and the next sign-in adds `--new-password`.
- **An upload is refused as outside the agent folder:** the person moves the file directly into the
  agent folder. A file in a folder added to the session is copied in with `copy_to_agent_folder`. A
  file in an `uploads` folder an earlier setup made is moved up into the folder itself.
- **A new computer, or the plugins removed:** the person installs the fabrik plugin again and runs
  `fabrik setup`, as section 1 describes. A session belongs to one computer.
- **A tool fails:** the cause is the session, the project, or the request itself, and the agent
  should say which.
- **Everything fails at once:** the project may be paused. The person should check with the
  project administrator.
