<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Files and search

<!-- Also called: search; find a file; find a document; my documents; upload; drive; semantic search; look something up in my files; save a picture; save a photo; how far along is fabrik's work -->


fabrik keeps files in each scope, and search finds them by what they say, with your records, in one question.

## Uploading a file

- **In a chat:** attach the file and ask Claude to keep it in fabrik. Claude sends its bytes through the connector, up to 6 MB.
- **In a Code session:** put the file in your `fabrik` folder and ask Claude to upload it. Claude shows you the file and where it goes before uploading.

Ask Claude to keep a file as a document, and it also saves a record about it. The record holds the file's summary and where it is kept.

## What search reads

fabrik reads the text of PDF, Word (.docx), Excel (.xlsx and .xls), OpenDocument spreadsheet (.ods), Markdown and plain text files, soon after each upload. Until then, search says the file is waiting. A scanned page with no text in it cannot be read this way.

When you replace a file, fabrik reads the new content and then deletes the old content's text, so search finds only the new one. A record's older version goes the same way once its newer version is read. When you replace or delete a file before search has finished reading it, fabrik stops reading the old content. If the old content comes back, fabrik reads it again.

## Searching

Ask a question in your own words, such as "What did the surveyor say about the harbour wall?". Search matches the words and the meaning together, and ranks your records and files in one list. Each answer names the record or the file, and the page or section the passage came from. Ask Claude how it found an answer, and it draws the search's graph: the sentences that matched, and what they name.

Search covers only what you may read, in every scope or in the one you name.

## Finding a file by its meaning

Search finds a file by its words as soon as fabrik has read its text. It finds it by its meaning once each part of the text has its vector. A vector is a list of numbers that stands for what the part says.

In a Code session, your computer reads each new file's text and makes its vectors. Claude does both when it uploads a file. While you're signed in, your computer also reads waiting files and makes waiting vectors between your turns. It does this only in the scopes where you may add or change files.

`fabrik embed` makes any still waiting in the scopes where you may add or change files. The first `fabrik embed` downloads the model that makes them, gte-small, with what runs it, once. That's about 235 MB on Windows, Linux and an Apple silicon Mac, and 165 MB on an Intel Mac. To run it, ask Claude, or type in Terminal:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs embed
```

A file saved from claude.ai or the phone waits for a computer to read it. The next person signed in who may add or change files in its scope reads it. If no computer reads it within the hour, fabrik reads it and makes its vectors itself. fabrik makes a record's vectors itself, as soon as it's saved.

## Seeing how far along it is

On the home card, the Work row under Waiting shows what still waits in the scopes you can read. That's files waiting for their text, and parts waiting to be found by meaning or read for connections. Each line says how many were done in the last hour, and who is doing them: your computer, a colleague's, or your fabrik project itself. Press How far along is it? and Claude answers line by line.

In a Code session, the work pane shows the same under "In your fabrik project". It opens from the button beside the Dashboard button while your computer helps. It reads again once a minute while it's open. A count over 100,000 shows as "or more". Only counts are shown, never a file's name.

## Connections in your files

Connections are the links between the people, companies, orders and other things your files name. With connections on, fabrik reads who and what each new file mentions, and how they're linked. Each kind of thing comes from a list in your glossary, such as customer, supplier or order.

A search then follows those links. Ask about a customer, and search also finds the invoice that names the customer's director, though the invoice never names the customer.

Your computer reads a new file's connections first. After each turn, fabrik runs Claude Code on your computer, under your own Claude sign-in, and your Claude plan pays for it. It runs 3 calls of Claude Code at once, each reading 10 parts, until no part of the file waits. To change that, set the fabrik plugin's Read connections with my Claude setting. A number from 1 to 5 runs that many calls at once, and off turns it off. When Claude stops for your plan's usage limit, the parts wait for the next turn.

With your business's own Anthropic API key, your Supabase project reads what no computer has read an hour after the file arrived. Anthropic charges that key for each part of a file it reads. Claude tells you how many parts are waiting before you turn connections on. See anthropic.com/pricing for the rates.

With no key kept, Claude reads what still waits after that hour in your Claude sessions. At the start of a session, Claude offers once to read the parts waiting. The nightly task Claude offers reads them too.

Connections are worth it when many of your files are about the same customers, suppliers, people or orders. For a handful of files, or a one-off lookup, words and meaning are enough. Without connections, search still finds files by their words and their meaning.

To turn connections on, ask Claude. Claude suggests the kinds of things for your glossary from your files' names and contents and your business profile, and saves each one you approve. Then it shows a card where an administrator types the key. The key goes from the card into your project's Vault, and never into the chat. The same card turns connections off.

fabrik reads no part until your glossary has at least one kind of thing. If the key is saved first, the card says connections are on but waiting for the glossary, and Claude suggests the kinds of things then.

To make the key:

1. On a Claude Max, Ultra or Team plan, claim the plan's monthly API credits. On claude.ai, open Settings, then Billing, and under "API credits" choose Link organization. Without one of those plans, buy credits in the Claude Console under Billing.
2. Open the Claude Console at platform.claude.com, in the organization that gets the credits.
3. Start a new API key. Where the Console asks "Where does your code run?", choose Somewhere else. fabrik's reader runs on Supabase, not on your computer.
4. Name the key fabrik, leave Expires at Never and Scope at Default workspace, then create it and copy it. It starts `sk-ant-`, and the Console shows it only once.
5. Paste it on the card and choose Save.

## Topics

Topics sort your files by subject. Each topic is a term in your glossary, saved as one of the kind of thing called topic. A subtopic also names the topic it comes under. Ask Claude to add the topics your files are about. The same works for any kind of thing with a fixed list, such as your regions or product lines.

With connections on, fabrik tags each new file with the topics it's about as it reads the file. A subtopic brings the topic it comes under. A file about none of them gets none. To tag files fabrik read before, ask Claude, such as "Tag these files with Masks". To find a topic's files, ask "Which files are about Masks?". A search for a topic's name also finds the files tagged with it.

## Saving a file to your computer

In a Code session, ask Claude to save a file from fabrik into your folder.
