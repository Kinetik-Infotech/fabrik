<img src="brand/favicon.svg" width="56" height="56" alt="">

# fabrik

**We mean business.**

fabrik helps you run your life or business just like Grok Bot, Muse, Dots, Instinct or Duet. But all your valuable data remains under your sole control. It's free and open source.

Most assistants keep your data on their makers' servers, for those companies to use and profit from. With fabrik you own it, control it and can take it anywhere.

## What it does for you

fabrik's own connector and plugins do much of this. They give you memory, file search, a password vault, any mailbox through IMAP, the cards and WhatsApp. They also put sites live on Cloudflare, and run the chat agents that answer visitors on your website. Claude's hundreds of other connectors and plugins, for apps of every kind, work alongside them. Together, they let Claude do the work you used to do by hand in each app, and do it far better.

- **Your systems.** Connect your apps in Claude, and fabrik copies everything they hold into your own Supabase project. It works out what each field means, and which records in two apps are the same thing. See [Connected systems](docs/guides/22-connected-systems.md).
- **Memory.** Tell Claude about a person, meeting or decision once, and fabrik stores it. Ask for it months later, in your own words.
- **Updates.** Ask what's new on LinkedIn or any site you're signed in to, and get the short version, with people you know picked out.
- **Email.** Find that message from your accountant while you're out, and reply to it. fabrik reads your mail, and sends only what you approve.
- **WhatsApp.** Ask what someone said on WhatsApp, and Claude finds it in fabrik. The WhatsApp plugin links to your WhatsApp as a device and saves each chat in your private scope. When you link it, you choose whether it brings in your recent chats too. It only reads and never sends, because Meta, which owns WhatsApp, bans numbers that send automated messages from anything but its paid business service.
- **Vault.** Stores your passwords and keys, encrypted on your computer before they are saved. Claude never sees them.
- **Content.** Posts, proposals and replies that sound like you, because they're drafted from what you've already written.
- **Planning.** Tell Claude what you're working on and what's holding things up, and Claude lists what you can get on with next.
- **Networking.** Before a call, ask who someone is and get everything you've noted about them.
- **Research.** Claude reads the sources for you, and fabrik stores the ones the answer came from.
- **Files.** Ask a question, and search finds the answer in your files by their words and meaning. Your computer makes what search needs to find a file by its meaning. That takes a one-off download of about 235 MB, or 165 MB on an Intel Mac. A file saved from the phone is found by its meaning within the hour. With connections on, search also finds a file through the people and companies it names.
- **Admin.** Forms filled in from what you've already told Claude. You see the form before anything is sent.
- **Tax.** Your VAT return and quarterly Income Tax figures, for businesses that keep their records in spreadsheets or bank downloads, with no accounting software. On Xero, QuickBooks, FreeAgent or Sage, you file through that software, and Claude can work in it through its own connector. fabrik keeps the memory alongside: your records, your routines, and why things were done. fabrik never contacts HMRC.
- **Analysis.** Prices, products or options weighed up across sites, with evidence.
- **Publishing.** Websites of any size, put live on your own Cloudflare account under your own web address.
- **Chatbot.** Chat agents in your brand, each with its own page on your own domain and a chat button for your website. Each one answers visitors from pages you write, in the name, voice and rules you give it, and from nothing else in fabrik. You edit their files with Claude as Claude Docs, and keep every conversation in your own Supabase project.
- **Work.** In any application with a connector or plugin, Claude can do the work for you, better than you can.
- **Look.** The Claude desktop and mobile apps show your project's brand in every session. fabrik is near-monochrome: ink on white by day, white on near-black by night. Beagle is cream, navy and gold.

## Cards

Claude shows your records, lists, boards and graphs as cards you can work with, as an app would. You make each decision in one click, as in the apps you already know. The cards keep fabrik's own look, and a business's printed pages and chat pages take its own brand. After you fill in a card, such as the mail setup card, press **Done** under Claude's reply. Claude then reads what the card did.
## Your routines

Say "Let's get started" and Claude asks whether fabrik is for a business, your own life, or both. For a business, it reads the website for its profile and brand. It asks what you want from each routine, such as triaging your email or creating invoices. For one of them, it writes down how it runs today, and which applications must stay. Then it designs a better way with the connectors and plugins you have or could add. Once you approve the design, Claude follows it whenever it does that work for you.

Everything a step runs by belongs to the routine. That covers who confirms it and whose requests it runs for without asking. It also covers the cases it takes and the values it reads. When a step is missing or wrong, Claude offers a new version of the routine before it goes on.

## What comes with it

fabrik ships three plugins for Claude, on top of Claude's own connectors and plugins.

| Plugin | What it does |
|---|---|
| fabrik | Tools and skills for your knowledge base: records, files and search, boards, graphs, printed PDFs, code and workbooks, projects, the glossary, and bringing in your LinkedIn, Notion, Obsidian, Substack and X exports. |
| cloudflare | Deploys a folder from your computer as a website on Cloudflare Pages, with its form handlers. It adds your own domain and manages its DNS records. |
| humanizer | Writing rules and checks, so what Claude writes for you reads as a person wrote it. |

## More plugins

fabrik's marketplace also has four other plugins. WhatsApp reads your WhatsApp messages and saves each chat in your private fabrik scope, so Claude finds them in every app. It never sends, because Meta bans numbers that send automated messages. TripAgent plans trips with Claude's Kiwi.com, Tripadvisor, Brek, Civitatis and AccuWeather connectors. The animator makes the videos for animated.recipes. The guide [More plugins](docs/guides/18-more-plugins.md) says how to install these three and what each needs.

Moonlight runs [Moonlight](https://mymoonlight.social), a private messenger on your own computer, by talking to Claude. It needs Moonlight running, with "AI access" turned on in its Settings. What Claude reads there goes to Anthropic. It reads only the Moonlight kept in `~/.moonlight`, the usual place.

In a Terminal tab, install it with `claude plugin install moonlight@fabrik`. Then run `claude --agent moonlight:moonlight` and say "catch me up". That starts the Moonlight agent, which can't run commands or open your files. In any other session Claude can do both, so it could reach Moonlight's private link and approve its own requests.

## With Claude's own features

fabrik's connector makes your records available to everything else Claude does. Which of these you have depends on your Claude plan and what you turn on.

- **Artifacts.** Spreadsheets, documents, slide decks, designs and dashboards, made from your records.
- **Connectors.** Gmail, Google Calendar, Google Drive, Slack, Notion and the rest of Claude's directory, used alongside fabrik.
- **Plugins and skills.** Anything in Claude's plugin directory, or your organisation's own.
- **Claude in Chrome and computer use.** Claude works on sites you're signed in to, and in apps on your computer.
- **Code.** Analysis, files and whole applications.
- **Scheduled tasks.** Work done while you're away, at times you set in Claude. While you're signed in, your computer also helps with fabrik's own jobs, such as preparing files for search or reading a connected system. It helps only in scopes you may change, and you can turn that off.

## Ask in Slack

You can ask your fabrik agent in your business's own Slack app, by direct message or by mentioning it in a channel. Each person connects their own Slack account once, on the Slack card. The answer comes to you alone, in a direct message.

Each answer is read as you, so it holds only what you can open in fabrik. In Slack the agent only reads: ask for changes in Claude, where you approve them. fabrik keeps no question and no answer. Each answer uses your business's own Anthropic API key.

In Claude, the agent reads you your unread Slack messages, from where you last read each conversation, and marks them read when you ask. See [Ask in Slack](docs/guides/24-ask-in-slack.md).

## How it works

**Supabase** is a service that hosts databases. fabrik stores all your data in a Supabase project you own: your records and their history, your files and the search index. The project also hosts the functions that run fabrik, including the connector Claude communicates with. You decide who sees your data, and you can export it or move it whenever you like.

**Cloudflare** is a service that hosts websites. Claude puts your websites, forms and apps live on your own Cloudflare account, under your own web address. Cloudflare also hosts the page where you sign in to fabrik.

**Claude** helps you think, create and get things done. It works in every app you connect, using the data fabrik stores.

## Setting fabrik up

Follow [Set up fabrik](https://claude.ai/artifact/FYM5oNpqMeacSiUpA2JjNR). You need a Claude plan, the Claude desktop app on a Mac, Windows or Linux computer, and free Supabase and Cloudflare accounts. Setup runs on macOS 15 or later, and on Windows 10 version 1809 or later. Setup takes about fifteen minutes. The page also explains the three sign-ins setup uses.

## fabrik and Beagle

Each project is fabrik or Beagle. fabrik is for a business, and Beagle is for one person's own life. Both run the same plugin, folder and connector. The brand sets the name, mark, colours and fonts on the cards, the sign-in page, the desktop app and printed pages. fabrik looks like fabrik.tech, in black, white and grey. Beagle is cream, navy and gold, with a paw for its mark.

A Beagle project's connector address is `https://mcp.beagle.bot/<project ref>`.

Getting started sets the brand from who fabrik is for. Your own life gives Beagle, and a business, or both, gives fabrik. An administrator can change it later, as [Updates, and running setup again](docs/guides/13-setup-and-upgrades.md) says.

## Updating fabrik

In a Code session in your `fabrik` folder, ask Claude to update fabrik. It checks the fabrik plugin on your computer against the newest release, and your project against the plugin. Once you approve, it updates both.

You can also run setup again, from the copy of fabrik's code setup left in `~/fabrik-code`. In a Terminal tab, run:

```sh
cd ~/fabrik-code && git fetch origin && git checkout -B main origin/main
node plugins/fabrik/cli/fabrik.mjs setup --owner
claude plugin update fabrik@fabrik
```

The first two lines update what runs in your Supabase project. The last updates the fabrik plugin on this computer. The guide [Running setup again, and upgrades](docs/guides/13-setup-and-upgrades.md) gives each step, and the commands for PowerShell on Windows.

If Claude Code refuses the update, and says the GitHub address may belong to somebody else, follow [When Claude Code refuses the update](docs/guides/13-setup-and-upgrades.md#when-claude-code-refuses-the-update).

## Guides

Each guide covers one thing fabrik does. In any Claude app, ask Claude how to do something, and it answers from the same guides.

- [What fabrik is](docs/guides/01-what-fabrik-is.md)
- [fabrik in each Claude app](docs/guides/02-claude-apps.md)
- [Adding other connectors in Claude](docs/guides/03-other-connectors.md)
- [Records and scopes](docs/guides/04-records-and-scopes.md)
- [Files and search](docs/guides/05-files-and-search.md)
- [Projects and tasks](docs/guides/06-projects-and-tasks.md)
- [Contacts and groups](docs/guides/07-contacts-and-groups.md)
- [Routines and their design](docs/guides/08-routines.md)
- [Importing from other apps](docs/guides/09-importing.md)
- [Reading email](docs/guides/10-email.md)
- [Drawing boards and graphs, and printing](docs/guides/11-drawing-and-printing.md)
- [Claude in Chrome and the built-in browser](docs/guides/12-browsers.md)
- [Running setup again, and upgrades](docs/guides/13-setup-and-upgrades.md)
- [A forgotten password](docs/guides/14-forgotten-password.md)
- [Costs and limits](docs/guides/15-costs-and-limits.md)
- [Getting help](docs/guides/16-getting-help.md)
- [Chat on your website](docs/guides/17-website-chat.md)
- [More plugins](docs/guides/18-more-plugins.md)
- [Adding a person](docs/guides/19-adding-a-person.md)
- [Making Tax Digital](docs/guides/23-making-tax-digital.md)
- [Ask in Slack](docs/guides/24-ask-in-slack.md)
- [Pictures made with AI](docs/guides/31-pictures.md)
- [Alerts from scheduled tasks](docs/guides/32-alerts.md)
- [When fabrik is slow](docs/guides/33-project-health.md)

## Forgotten your fabrik password

Your Supabase account has full access to your project, so you can always set a new fabrik password from it:

1. Open your project in the [Supabase dashboard](https://supabase.com/dashboard), then **Authentication**, then **Users**.
2. Choose your own user, and **Send password recovery**.
3. Open the email's link. Your sign-in page opens with a field for a new password.
