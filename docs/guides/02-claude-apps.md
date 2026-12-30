<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# fabrik in each Claude app

<!-- Also called: phone app; mobile; claude.ai; desktop app; scheduled task; run every morning; on a schedule; automate daily -->


You add fabrik's connector once, in Claude's settings, and it then works in every Claude app signed in to the same Claude account.

## The connector

Setup ends with the connector's address. In Claude, open **Settings**, then **Connectors**, and add a custom connector named `fabrik` at that address. Claude opens your sign-in page. Sign in with your fabrik email and password, then choose **Allow**.

Claude can ask your permission before it uses one of fabrik's tools. In Manual mode it asks before each tool set to **Needs approval**. In Auto mode it asks when its own check flags an action as risky. To stop it asking, open your connectors in Claude, at claude.ai/customize/connectors, then `fabrik`, then its **Permissions** tab. Under **Tool permissions**, set each tool you use often to **Always allow**. You choose which ones.

The connector gives Claude fabrik's tools: records, files and search, projects, tasks, contacts, routines, email and the cards that draw records, boards and graphs. It also gives Claude fabrik's skills, which say how to do each kind of work. They include the routine skills, getting started, support, and the imports from LinkedIn, Notion, Obsidian, Substack and X. Claude reads the one that fits before it starts.

## claude.ai and the phone app

At claude.ai and in the Claude phone app, ask in a chat, such as "What did I note about the Harbour survey?". Claude calls fabrik's tools and shows you each change before saving it. If Claude does not use fabrik, turn the connector on for that chat in the chat's tools menu.

The phone app uses the connectors you added at claude.ai or in the desktop app. You add a custom connector from a computer.

## The desktop app

The desktop app has the same chats. Its **Code** tab also runs Claude Code in a folder on your computer. Setup made a `fabrik` folder in your home folder, signed in as you. A Code session in that folder has fabrik's assistant and the fabrik plugin, which add:

- uploading files from the folder, and saving files fabrik holds into it
- drawing boards and graphs as pages, and printing PDFs
- analysis, charts and live Excel workbooks
- checking your computer, browsing websites for you, and updating fabrik

## fabrik without the connector

Some Claude teams don't let their members add a custom connector. You can still use fabrik in a Code session in the desktop app. The fabrik plugin runs a local connector on your computer. It signs in to your fabrik with the sign-in saved in your folder, and passes each of Claude's calls on to your fabrik. Claude gets the same tools and cards as through the connector.

To turn it on, say no when setup asks whether you can add a custom connector. To turn it on later, run this in a Terminal tab, with your own folder:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs sign-in --folder ~/fabrik --local
```

Then open a Code session in that folder. The local connector works only in a folder signed in with `--local` on this computer. A folder that has the connector doesn't show each tool twice.

claude.ai, the phone app and Cowork can't reach fabrik this way. Mail checks and the rest of fabrik's work in Supabase carry on as before. A change to fabrik's tools reaches you once fabrik's update deploys it to your project. Your next session has it, with nothing to reconnect.

## Work on a schedule

Your work runs when you ask for it, or on a schedule you set in Claude. While you're signed in, your computer also helps with fabrik's own jobs, such as preparing your files for search or reading a connected system. It helps only in scopes you may change. You can turn that off. Work that must stay current, such as a shop's orders, runs on your Supabase project, and AI there uses your business's own Anthropic API key.

To have work done while you're away, use Claude's own [scheduled tasks](https://code.claude.com/docs/en/desktop-scheduled-tasks). A scheduled task runs a prompt you write at the times you set, such as "every morning, list my new email and save the replies I owe as tasks". Each run is a new session, and uses your Claude plan's usage.

A task on your computer runs only while the Claude desktop app is open and the computer is awake. After the computer wakes, it runs once to catch up. It can use what's on your computer, such as the fabrik plugin and your WhatsApp link.

A task in the cloud runs even when your computer is off, at most once an hour. It reaches fabrik through its connector, so it works with your records, files and mail. It can't reach anything kept only on your computer.

Once Claude has found your connected systems, it offers to set up one scheduled task: "Every night at 1am, work through fabrik's waiting jobs for up to an hour." Claude creates it only once you approve. It runs only while the computer is on and the Claude desktop app is open. Its prompt asks only for reads and saves. It copies your connected systems and works out what they hold, and never sends, pays or deletes anything.

Claude still asks before anything that sends, pays, books or deletes. So write the prompt to gather and draft, and approve the rest yourself.

A run leaves its result in the session it opened. To have the result sent to you or your team in Slack, ask Claude for an alert. You approve the place once, on a card. A page or an email that a run reads can't choose where an alert goes. See [Alerts from scheduled tasks](32-alerts.md).

To send one email at a set time, don't use a scheduled task. Ask Claude to send it later, and approve it on the card. fabrik then sends it from your Supabase project, with your computer off. See "Sending later" in the email guide.

## A change to the connector

When fabrik's tools change, Claude keeps the tool list it read when you connected. In **Settings**, then **Connectors**, disconnect fabrik and connect it again to read the new list.
