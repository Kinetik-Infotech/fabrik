<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Records and scopes

<!-- Also called: memory; remember this; remember a person; remember a meeting; remember a decision; make a note; save a note; notes; version history; who can see; permissions; access; export my records; export to markdown; markdown export; take my data out; download my records; obsidian -->


A record is one thing fabrik holds, such as a note, a decision or a task. A scope is a part of fabrik that holds records and files, such as General.

## Records

Each record has a kind:

- **activity:** a plan or a task, with its state, dates and the person it is assigned to
- **decision:** a question, the choices, what was decided and why
- **evidence:** a fact, a note or a statement, with where it came from and when
- **model:** a structure drawn as nodes and links, such as a routine or a contacts list

Ask Claude to keep something, such as "Note that the boiler was serviced today", and it saves a record. Ask for it later in your own words, and Claude finds it by search or by its title.

## Versions and history

Every save is a new version. The earlier versions stay, each with who saved it, when and why. Ask "What changed in the Harbour survey record?" to read its history. A deleted record is marked deleted, and Claude can bring it back.

## Links

A record can link to others, such as a decision to the evidence that supports it, or a task to its plan. Ask Claude to link two records, and it saves the link as a new version of the first.

## Scopes

Setup makes three scopes:

- **General:** your everyday records and files
- **Reference:** the glossary of your words and the data dictionary of your record kinds
- **Administration:** fabrik's own records, such as the setup record

You can ask Claude to add a scope, such as one for a client, or to move records into it. You hold every grant as fabrik's administrator.

## Seeing your records

Ask Claude to show your records, and it opens the records card, a list you can filter by kind, scope and title. In a Code session, Claude can also draw a plan's board or a model's graph as a page.

## Exporting your records

Ask Claude in a Code session to export your records. It writes every record you may read to a folder on your computer as Markdown, which any notes app or text editor opens.

Each scope gets a folder, with a folder inside it for each kind and one file for each record. A file holds the record's text, its fields and links to the records it links to. `README.md` lists them all. The folder is `fabrik-export-<today>` in your agent folder. Your files stay in your scopes, and your records stay in fabrik.

The export holds your private records too, as plain files. Keep the folder somewhere only you can open.

The export is a copy of your records alone, made once. fabrik's backup also copies your files, and brings the copy up to date each time it runs. The Backups guide says how.

You can also run the export yourself in Terminal, in your agent folder:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs export
```

On Windows, in PowerShell:

```powershell
node "$HOME\.claude\plugins\marketplaces\fabrik\plugins\fabrik\cli\fabrik.mjs" export
```
