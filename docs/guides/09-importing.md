<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Importing from other apps

<!-- Also called: moving from Maxy; maxy import; raspberry pi; content; my writing voice; sound like me; posts in my voice; import; export from; linkedin export; notion export; obsidian vault; substack; twitter archive; x archive; bring in my notes -->


fabrik brings in exports from LinkedIn, Notion, Obsidian, Substack and X. Imports run in a Code session in your `fabrik` folder.

## Getting your export

Download your data from each service, and put the export in your `fabrik` folder:

- **LinkedIn:** your data archive, the Basic_LinkedInDataExport folder or zip
- **Notion:** an export as Markdown and CSV, the Export zip
- **Obsidian:** your vault's folder
- **Substack:** your publication's export, with posts.csv
- **X:** your archive, with tweets.js

## What comes in

- **LinkedIn:** your profile, your connections as contacts, and your own posts
- **Notion:** pages as documents, and people, companies, projects and tasks from databases
- **Obsidian:** each note as a document, and its wikilinks as links
- **Substack:** each post as a document marked as your writing, and subscribers as contacts
- **X:** your posts as one document for each month, marked as your writing

Say "Import my LinkedIn export". Claude reads the export, tells you what it will save, and saves it once you agree.

Writing marked as yours teaches Claude your voice, so it can draft in it.

## Moving from Maxy

An account kept in Maxy moves into fabrik with one command. Maxy can run on another computer, such as a Raspberry Pi, that you reach with SSH. Run the command in a terminal, in your `fabrik` folder, signed in as your fabrik's owner. Use your own user and computer name.

On macOS and Linux, in Terminal:

```bash
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs import maxy --ssh pi@raspberrypi.local
```

On Windows, in PowerShell:

```powershell
node "$env:USERPROFILE\.claude\plugins\marketplaces\fabrik\plugins\fabrik\cli\fabrik.mjs" import maxy --ssh pi@raspberrypi.local
```

SSH asks for the other computer's password, if it needs one. The command finds Maxy there, exports the account and copies the export into a new `maxy-export-` folder here. Then it loads the account into General. Each item becomes a record, each connection a link, and each file goes into General's files. A draft of your public agent's knowledge, `KNOWLEDGE.md`, is left in the export folder.

When that computer holds more than one Maxy install or account, the command names each one and stops. Run it again with `--brand` and the install's name, or `--account` and the account's id. Running it again later loads nothing twice. The report, `import-report.json`, lists anything left out and why.
