<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Connected systems

<!-- Also called: living memory; your systems; my systems; connect my apps; connect my systems; copy my apps; copy my data; sync; sync my apps; keep my systems current; keep current; real time; up to date; watch a folder; watched folders; notes folder; cloud drive folder; whatsapp check; keep this mailbox current; new mail; ical feed; webhook; change alert; github; linear; fireflies; back up my apps; keep a copy; mirror; data warehouse; data lake; everything my apps hold; remember everything; never forget; outlives my apps; shopify orders; xero; quickbooks; stripe; hubspot; crm; data dictionary; data mapper; pull data -->


Many apps keep only part of what you put in them, such as a chat app whose free plan shows only the last 90 days. fabrik copies everything the apps you connect hold into your own Supabase project, and keeps it, in an open format any tool can read.

## Connecting a system

Connect the app in Claude, then ask Claude to find your systems. Claude lists each connector you're signed in to and what each one holds. It leaves out one that asks you to sign in or shows nothing. It also leaves out one signed in to another business's account, unless you ask for it by name.

Claude also reads sites you name that have no connector, such as a social media site. It does that through Claude in Chrome, while you're signed in. It reads the exports fabrik can import too.

Claude asks one question first: which systems hold data only some people should see, such as payroll or a personal inbox. It flags the ones that look private. Each of those goes in a scope of its own, for the people you name. Every other system goes in the `systems` scope, which everyone in your business can read.

## What fabrik copies, and where

fabrik copies every record of every system, with every field, as the app gives it. It starts with the newest and works back through the history, then fetches only what's new or changed. The copies are kept in your project's Storage, in the system's scope, so that scope's grants decide who reads them. They're Parquet files, an open format for tables that most data tools read.

When a record is copied again, the newer copy replaces the older one in every answer. Ask for every version when you want to see what changed.

## Your week

fabrik imports your calendar copies into its own calendar, and Claude answers questions about your week from there, as [Calendar](25-calendar.md) explains. A calendar feed comes into a shared calendar of its own each time fabrik copies it.

While Keep my systems current is on, Claude fetches it again during your turns, as [Keeping your own systems current](22-connected-systems.md#keeping-your-own-systems-current) explains. Otherwise, when the copy is more than a day old, Claude offers to copy it again first.

## The data dictionary

From the copies, fabrik works out what each field means, which glossary term it is, and which records in two systems are the same thing. It saves these on its own, under the name Data mapper, and tells you what it saved. Anything it's less sure of waits for you on one card per system. Ask Claude to correct anything that's wrong. Each correction is a new version, so the earlier one is kept.

Each system Data mapper reads gets a page of its own, which you can open again at any time. It starts with the questions you can now ask about that system, such as which meetings you had with someone last month. Then it shows each label it made, grouped by what it describes. Each label has a real example from your data, what it means and a question it lets you ask. Press a question to ask it, or Correct to change a label.

The home card has a row for each system under Waiting, with a button that opens its page. You can also ask Claude to show what fabrik learned from your calendar.

## Jobs, and your computer's help

Your work runs when you ask for it, or on a schedule you set in Claude. While you're signed in, your computer also helps with fabrik's own jobs, but only in scopes you may change. Ask Claude to turn that off. Claude also offers a nightly task that works through waiting jobs for up to an hour.

The work pane opens from the button beside the Dashboard button. It also shows the work your fabrik project does itself, as "Files and search" says.

Work that must stay current, such as a shop's orders, can run on your Supabase project. An administrator switches it on for one system and types its API key on a card. It's off until then.

## Keeping your own systems current

Six parts keep the copies of your own systems current between your requests. Each one is off until you turn it on, and most of them use no AI.

- **Keep my systems current:** a setting of the fabrik plugin, in Claude Code. Type `on` there. It works only while the plugin's Device jobs setting isn't off. Your folders, your WhatsApp and your change alerts all need it.
- **Folders:** for notes or documents you keep in a folder, such as a cloud drive's. Ask Claude to watch the folder, and give it a name. After each of your turns, your computer sends fabrik the files in it that changed. They go to your private scope, where file search finds them. A file you delete on your computer stays in fabrik. A file your cloud app keeps online only is skipped, so it's never downloaded. Claude won't watch your whole home folder or a whole drive.
- **WhatsApp:** when your WhatsApp is linked, your computer checks it for new messages after your turns, at most once every 30 minutes.
- **Mail:** for a mailbox set up in fabrik. An administrator turns on Keep this mailbox current on the mail setup card. Your Supabase project then checks the mailbox every 5 minutes and copies only the new messages.
- **Calendars:** for Google, Outlook.com and iCloud calendars. An administrator pastes the calendar's private address on the sources card, never in the chat. Your Supabase project checks it every 15 minutes, and copies it only when it changed. Anyone with that address can read the calendar, so reset it at the provider if it's ever shared.
- **Connector copies:** for apps connected in Claude, such as Gmail, Outlook and Google Calendar. There's nothing more to set up. When an app's copy is more than 15 minutes old, Claude fetches what changed at the start of your turn. It does that in the background while it answers you. Each copy keeps the account it came from, and Claude fetches it only through an app signed in to that account. This uses some of your Claude usage, and runs only while you're working with Claude.
- **Change alerts:** for GitHub, Linear and Fireflies. An administrator opens the sources card, pastes the address it shows into the system's webhook settings, and types the system's signing secret on the card. When something changes, the system tells fabrik. At the start of your next turn, Claude fetches what changed in the background. An alert reaches only the people who turned on Keep my systems current.

After you save a key, a calendar or a secret on a card, press **Done** under Claude's reply. Claude then reads what the card did and carries on.

AI sorts each new item into act, know or noise as it arrives, and Claude shows them on your next turn. When a file you already have changes, its new item holds only what was added. A WhatsApp chat's item reads like "2 new messages in Harbour". A meeting you've already accepted or declined is something to know, not to act on. A meeting's Drive files, such as its notes or recording, show as links. Mail that looks like phishing comes first, without links or attachments.

A chat you archived in WhatsApp is still saved, but its new messages aren't sorted or shown.

## What each costs

- **Your Claude plan** pays for copying through connectors and for working out what fields mean.
- **Supabase** holds the copies. Its Free plan is enough to start, and a paid plan may be needed as they grow.
- **Your Anthropic API key** is charged only for AI in work that runs on your project.
- **A system's own API** may charge for its calls, under its own prices.

Some apps' terms limit copying data out of them. Following each app's terms is your responsibility.
