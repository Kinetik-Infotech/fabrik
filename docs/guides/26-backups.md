<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Backups

<!-- Also called: backup; back up; back up my files; copy of my files; restore; lost a file; deleted by mistake; disaster recovery; point in time recovery; pitr; supabase backups; daily backups -->

A backup is a copy of your data, kept apart from the original. You bring the data back from it when the original is lost or damaged. fabrik has two kinds. Supabase backs up your database, and fabrik backs up your files and records to your computer or a drive.

## 1. What Supabase keeps

Supabase hosts your database and your files. It backs up the database each day on a paid plan, and keeps each copy for a while:

- Pro keeps 7 days of daily backups.
- Team keeps 14 days.
- Enterprise keeps up to 30 days.
- Free keeps none.

Point-in-Time Recovery is a paid add-on. It lets you restore the database to any minute in the last 7, 14 or 28 days, in place of the daily backups.

These backups hold the database: your records, settings, grants and history. They don't hold your files. A file deleted or damaged in fabrik can't be brought back from them. To see your project's backups, open the project in Supabase, then Database, then Backups.

## 2. fabrik's backup

fabrik's backup copies what Supabase's backups leave out to a folder you choose. It copies every file in each scope you may read, and checks each copy against the original. It also writes every record you may read as a Markdown file, as the export does.

To make one, ask Claude in a Code session to back up fabrik. The first time, Claude asks where the backup goes. Choose a new or empty folder on a drive you can unplug and keep somewhere else. A backup on the same computer is lost with the computer. A folder that iCloud Drive, Dropbox or a similar service copies sends the backup to that service too.

Later backups go to the same folder. They copy only the files that changed, and check every copy already there. A copy that no longer matches its original is copied again. Nothing is deleted from the backup: a file or record you delete in fabrik keeps its copy there.

The backup holds what you may read. An administrator may read every scope, so an administrator's backup holds all of fabrik's files and records.

## 3. When Claude offers one

When you're an administrator, Claude offers a backup at the start of a session. It offers one when none has been made, or the last one is 7 days old. It also offers one after setup, and after you import your files or records. Claude tells you what Supabase keeps for your project, and when the last backup was made. To be reminded after another number of days, tell Claude how many.

## 4. Running it yourself

You can run the backup yourself in Terminal, in your agent folder. The first time, name the folder:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs backup --to "/Volumes/My Drive/fabrik-backup"
```

After that, leave out `--to`. On Windows, in PowerShell:

```powershell
node "$HOME\.claude\plugins\marketplaces\fabrik\plugins\fabrik\cli\fabrik.mjs" backup --to "E:\fabrik-backup"
```

`backup --check` says when the last backup was made, and what Supabase keeps for your project.

## 5. What's in the folder

- `files/` holds your files, a folder for each scope, as fabrik holds them.
- `records/` holds your records as Markdown, a folder for each scope. `records/README.md` lists them.
- `backup.json` lists each file with its size and fingerprint, and each backup made.

To bring back a file, copy it from `files/` and upload it to its scope again. The backup holds your private records and files. Keep it somewhere only you can open.
