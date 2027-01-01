<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Updates, and running setup again

<!-- Also called: update fabrik; upgrade; new version; latest release; reinstall; run setup; brand; Beagle; change the look; update fails; can't update; newest release; old plugin; address may belong to somebody else -->


fabrik updates on one approval. A new release reaches your computer as the fabrik plugin, usually when Claude starts. When you next open a Code session in your `fabrik` folder, Claude says what the update brings and asks whether to update. Approve it, and Claude brings your project up to the new release. It applies fabrik's database upgrades and deploys fabrik's hosted functions that changed, then tells you what's new.

## How Claude checks for an update

Claude checks two things. It compares the fabrik plugin on your computer with the newest release on GitHub, and your project with the plugin. It says fabrik is up to date only when both are current.

When the plugin is behind, Claude gives you its version and the newest one. Your one approval covers both parts. Claude updates the plugin itself, then brings your project up from the new plugin's files. It works the same on a Mac, Windows and Linux. Restart Claude afterwards, so your computer uses the new plugin.

If you think fabrik isn't up to date, tell Claude. It checks the plugin's version first, then your project.

When your computer can't reach GitHub, Claude can't tell whether a newer release is out, and says so. Connect to the internet, and ask again.

## What the update needs

Most updates need nothing from you. An update that changes only the database, a card or a guide deploys nothing, and Claude runs it for you.

When the update deploys a hosted function, it needs your permission at Supabase. It uses the first of these that it finds:

- **Your Supabase CLI login.** If you have run `supabase login` in a terminal, with the account that holds your fabrik project, the update deploys through it, and asks for nothing. fabrik never reads that login.
- **A token kept on your Mac.** fabrik keeps the token you gave it before in your login Keychain, and uses it again.
- **A token you paste.** Claude gives you a command to run in a Terminal tab, and the command asks for the token. Make it at supabase.com/dashboard/account/tokens, in the account that holds your fabrik project. Limit it to that project, set Edge Functions to Read and write and nothing else, and pick the longest expiry you accept. On a Mac, fabrik keeps it in your login Keychain for later updates. On Windows and Linux, it asks each time, so delete the token on that page once the update is done.

To remove the kept token, run `fabrik update --forget` in your `fabrik` folder, and delete the token on Supabase's tokens page too. If you delete it only on that page, the next update finds Supabase refuses it, deletes the kept copy and asks for a new one.

fabrik deploys a hosted function only when its files are the ones the release signed. Claude can't deploy a function any other way: fabrik's guard refuses its own deploy commands.

The update runs only for an administrator. It runs in the folder fabrik was set up from, and in another administrator's own `fabrik` folder, as "A second administrator" says. fabrik applies a database upgrade only when fabrik's upgrade key signed it, and only in order. Each update is one approval, and nothing updates without it.

When the update adds a new connector tool, reconnect fabrik in Claude, in Settings, then Connectors. Claude keeps the connector's tools from when it was last connected, so a new session alone doesn't show the new tool. Then open a new session to use it. A folder signed in with `--local`, which uses fabrik without the connector, gets the new tool in its next session, with nothing to reconnect.

## A second administrator

Any administrator can update fabrik from their own `fabrik` folder. Add them as an administrator on the Add person card, as [Adding a person](19-adding-a-person.md) says. They then join, as [Joining fabrik](20-joining-fabrik.md) says, and update from the folder joining made. They don't run setup.

Their first update deploys each of fabrik's hosted functions once, since nothing was deployed from that folder before. fabrik offers it only when your project lacks a database upgrade or the newest card pages and guides.

Until then, Claude can't tell from that folder whether your project runs the newest functions, and says so when they ask. They can ask for the update at any time. It needs a Supabase token, or a Supabase CLI login, from an account with access to your project, as "What the update needs" says. Invite them to your Supabase organization first. Later updates deploy only what changed.

The fabrik plugin on a computer may be older than the newest release, or older than your project. Nothing in your project then changes until the plugin is updated. An older plugin's functions would replace the newer ones your project runs. This holds in every administrator's folder, yours too. When the plugin is older than the newest release, Claude offers the update, and updates the plugin first once you approve it.

## Updates when Claude starts

fabrik's setup turns on updates for the fabrik marketplace, so Claude Code fetches each new release a few minutes after a session starts. To fetch one straight away, ask Claude to update fabrik. To do it yourself, run:

```sh
claude plugin marketplace update fabrik
claude plugin update fabrik@fabrik
```

## When Claude Code refuses the update

fabrik's code on GitHub was replaced on 23 December 2026, at the same address, `github.com/Kinetik-Infotech/fabrik`. If you installed fabrik before then, Claude Code refuses to update it, and says "this GitHub address may belong to somebody else now". The address is still fabrik's. Your installed fabrik keeps working, but gets no updates until you do this once. When Claude meets this during an update, it stops before changing your project, and asks whether to download fabrik's code again. Approve it, and Claude runs these commands for you.

On a Mac or Linux, run this in a terminal:

```sh
rm -rf ~/.claude/plugins/marketplaces/fabrik
claude plugin marketplace update fabrik
claude plugin update fabrik@fabrik
```

On Windows, run this in PowerShell:

```powershell
Remove-Item -Recurse -Force "$HOME\.claude\plugins\marketplaces\fabrik"
claude plugin marketplace update fabrik
claude plugin update fabrik@fabrik
```

Then restart Claude Code. The first line deletes Claude Code's own copy of fabrik's code, and the second downloads it again. Your sign-in, settings and records stay as they are. Don't remove the fabrik marketplace instead: that deletes the plugin's saved settings and turns its updates off.

If you have a `~/fabrik-code` folder, `git pull` fails there too. The commands under "Running setup again" bring it up to date.

## Running setup again

Running setup again is safe in the folder setup was first run in. Run it nowhere else. In another folder it puts your sign-in page up again, on the Cloudflare account signed in there. Everyone's sign-in then moves to that page. It deploys each hosted function whose files changed, and puts your sign-in page up again when its files changed. Bring fabrik's code up to date, then run setup in a Terminal tab:

```sh
cd ~/fabrik-code && git fetch origin && git checkout -B main origin/main
node plugins/fabrik/cli/fabrik.mjs setup --owner
```

On Windows, in PowerShell:

```powershell
git -C "$HOME\fabrik-code" fetch origin
git -C "$HOME\fabrik-code" checkout -B main origin/main
cd "$HOME\fabrik-code"
node plugins/fabrik/cli/fabrik.mjs setup --owner
```

Setup asks for a Supabase access token, which you make at supabase.com/dashboard/account/tokens. Choose the shortest expiry. If the page asks for resource access, choose **Organization**, pick the organization that holds your project, and keep the **Full access** preset. If setup stops, it says why. Put that right, and run the same command again: it carries on from the step where it stopped. Delete the token on the tokens page once setup is done.

## fabrik or Beagle

Each project is fabrik, for a business, or Beagle, for one person's own life. The brand sets the name, mark, colours and fonts on the cards, the sign-in page, the desktop app and printed pages. A project starts as fabrik. Getting started sets the brand from who fabrik is for: your own life alone gives Beagle, and a business, or both, gives fabrik.

## Changing the brand

An administrator can change the brand at any time. Ask Claude to change it to Beagle or to fabrik. Claude shows the change, and makes it once you approve. The next card you open shows the new look.

The change saves the task "Publish the sign-in page again" for you, in Administration. Your sign-in page keeps the brand it was put up with until you run setup again, as "Running setup again" says. Then complete the task. In a Code session, the desktop app takes the new look the next time the folder signs in.

A Beagle project's connector address is `https://mcp.beagle.bot/<project ref>`. The fabrik address, `https://mcp.fabrik.tech/<project ref>`, keeps working for every project.

