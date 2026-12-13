---
name: backup
description: Use at the start of a session for an administrator, after fabrik is set up or an import ends, and when the person asks about backups, a copy of their files or what happens if something is lost. It checks what Supabase's own backups keep for the person's project, which is the database alone. It offers a backup of what they leave out to a folder the person names, on the computer or a drive. It copies every file the person may read, checked against Storage, and every record as Markdown. Run again, it copies only what changed and says when the last backup was made.
---

# Backing up fabrik

Supabase backs up a project's database each day on a paid plan. It keeps the copies for 7 days on Pro, 14 on Team and up to 30 on Enterprise. On the Free plan it keeps none. Point-in-Time Recovery, a paid add-on, restores the database to the minute in place of the daily copies. None of these hold the files in Storage: a file deleted or damaged there can't be brought back from them.

fabrik's backup copies what they leave out to a folder the person names. It copies every file in each scope the person may read, and checks each copy against Storage's size and MD5. It keeps each copy's SHA-256, and copies a file again when its copy no longer matches. It also writes every record the person may read as Markdown, as `fabrik export` does. It never deletes anything from the backup: a file or record gone from fabrik keeps its copy.

Run the fabrik command in the session's folder with Bash, as the assistant's "The connector's tools" says:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs backup --check
```

## 1. Check at the start of a session

At the start of a session, once `fabrik_get_actor` gives `authority_class` `administrator`, and the session made no update offer, run `backup --check`. It answers:

- `due`: true when no backup has been made, when the last one is `every_days` old or older, or when the last one didn't finish.
- `last_at` and `age_days`: when the last backup was made, and how many days ago.
- `folder` and `folder_here`: where the backup is, and whether that folder can be reached now. A drive that isn't connected can't be reached.
- `supabase`: what Supabase's own backups keep. `read` false means fabrik had no Supabase sign-in to read them with, and `problem` says why.

With `due` false, say nothing about backups.

## 2. Offer it once

Offer a backup once in a session, after answering the person's message. Offer it when section 1 finds one due. Also offer it after setup finishes in this session, and after an import ends, whether `fabrik import`, a connected system's copy or an importer skill. A session that offered fabrik's update makes no backup offer. Ask in the next-step box "Back up fabrik now?", with Back up and Not now. On Not now, carry on with their request.

Before the question, tell them in two or three sentences:

- What Supabase keeps for their project, from `supabase`: their plan, and whether it takes daily backups. Say for how many days it keeps them, and whether Point-in-Time Recovery is on. Say it holds the database, and not their files.
- When `supabase.read` is false, say fabrik couldn't read it. They see it in Supabase: open the project, then Database, then Backups.
- When the last backup was made, or that none has been made.

## 3. Choose the folder

The first backup needs a folder. Ask the person where it goes, with no buttons. It can be a folder on a drive, such as `/Volumes/<drive name>/fabrik-backup` on a Mac. It can also be a folder on the computer outside the agent folder. The folder must be new or empty.

Say once that a backup on the same computer is lost with the computer, and a drive kept elsewhere is safer. A folder that another service copies to the internet, such as iCloud Drive or Dropbox, sends the backup there too. Say so when they name one.

Later backups use the same folder, and need no question. When `folder_here` is false, ask them to connect the drive, or to name a new folder.

## 4. Run it

Run it with Bash, in the background, since a large backup takes a while:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs backup --to "<the folder>"
```

Leave out `--to` for a later backup in the same folder. It prints progress as it goes, and at the end how many files it copied and checked, and how many records it wrote. Tell the person that in one or two sentences, with where the backup is.

It exits 1 when a file or record couldn't be backed up, and names each one with the reason. Tell the person each, in plain words. Running it again tries them again. It keeps a file's earlier copy when the new one doesn't match Storage.

When it stops with a problem, tell the person what it said. It refuses a folder that holds other files, a folder inside the agent folder, and a folder holding another person's backup.

## 5. How often

A backup is due every 7 days. When the person asks for another interval, save it with `backup --check --every <days>`, from 1 to 365.

## What it covers

The backup holds what the person may read. An administrator reads every scope, so an administrator's backup covers all of fabrik's files and records. Another person's backup holds their own scopes alone.

It holds no settings, grants, history of earlier versions, file search's index or public agents. Supabase's database backups hold those. To bring back a file, the person copies it from the backup's `files/<scope>/` folder and uploads it again.
