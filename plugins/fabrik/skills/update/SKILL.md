---
name: update
description: Use at the start of a session for an administrator, when the person asks whether fabrik is up to date or to update it, and when they say it is not up to date. It finds whether the fabrik plugin on this computer is behind the newest release, and what the person's fabrik project is missing. It offers the update once with what it brings. On approval it updates a plugin that is behind, then applies the database upgrades and sends the new card pages and guides. It deploys the hosted functions that changed. It then offers to set up sending for each mailbox that only reads.
---

# Updating fabrik

A new fabrik release usually reaches the computer when Claude starts, as the fabrik plugin. The person's project catches up only when an administrator approves the update. This skill finds whether the plugin or the project is behind, offers the update, and applies it. One approval covers both.

The agent runs every command here itself, the plugin's update included. The person does only what the agent can't. They restart Claude, reconnect fabrik when a connector tool changed, and paste a Supabase token when section 4 needs one.

This skill runs only as fabrik's assistant, `fabrik:assistant`, in a folder signed in as an administrator. That is the folder setup was run in, which holds `.fabrik-setup-project.json`, or the folder another administrator made by joining. Never run setup in a joined folder: it would put the sign-in page up on that computer's Cloudflare account and move everyone's sign-in there. Run the fabrik command as the assistant's "The connector's tools" says:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs update --check
```

In PowerShell on Windows, give the full path, as in `node "C:/Users/<name>/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs" update --check`.

## 1. Find what is behind

Run `update --check` at the start of a session, once `fabrik_get_actor` gives `authority_class` `administrator`. Run it too whenever the person asks about updates, before saying anything about being up to date. It answers:

- `behind`: whether there is anything to update, in the plugin or in the project.
- `current`: true only when the plugin is the newest release and the project matches it. It is false when `first` is true, when `unsigned` names anything, and when GitHub can't be read, since part of the answer is then unknown.
- `plugin`: `installed`, the fabrik plugin's version on this computer, and `newest`, the version on the marketplace's `main` on GitHub. Its own `behind` is true when `installed` is older. When GitHub can't be read, `newest` is `null` and `problem` says why. With `plugin.behind` true, `upgrades`, `functions` and `content` are `null`, since only the newest release's files can say what the project lacks.
- `upgrades`: each database upgrade the project doesn't hold, with `about`, its name in words. `null` when the project's upgrade function is too old to say. The update finds out as it goes.
- `functions`: the name of each hosted function whose files changed.
- `first`: true while this folder has deployed no hosted function. Its update then deploys every one once from this computer, and needs a Supabase token or CLI login with access to the project. In such a folder, `functions` alone doesn't make `behind` true.
- `content`: the number of the new card pages and guides, when the project's are older, else `null`. They need no deploy.
- `unsigned`: upgrades that came with no signature. Name them to the person as a problem with the release, and leave them out.

Say that fabrik is up to date only when `current` is true. At the start of a session, with `behind` false, say nothing about updates.

When the person says fabrik is not up to date, or lacks something new, run `update --check` again and start from `plugin`. Give them the plugin's version on this computer and the newest release's. Then say what the project lacks. An earlier answer, from this session or another, settles nothing.

When the person asked, and `behind` is false but `current` is not true, tell them what isn't known:

- **`plugin.newest` is `null`.** Give them `plugin.problem`. Say that whether a newer release is out isn't known until this computer reaches GitHub.
- **`first` is true.** Say that this folder has deployed none of fabrik's hosted functions, so it can't tell whether the project runs the newest ones. Offer the update, as section 2 says.

With `first` true, say the update deploys each of fabrik's hosted functions once, since this folder hasn't updated fabrik before.

When `update --check` refuses, tell the person what it said, and make no offer. With no network it refuses, since it can't reach the project either. Ask the person to connect, and then to ask again. Two refusals mean the plugin needs its update, so offer that as section 2 says, and on approval start at section 3's two commands:

- The project is newer than the plugin on this computer.
- The command's file, `fabrik.mjs`, isn't there. An earlier download of fabrik's code stopped part way.

## 2. Offer it once

Tell the person, in one or two sentences, what the update brings, from each upgrade's `about` and the functions that changed, in plain words. With `plugin.behind` true, give the plugin's version on this computer and the newest one instead. Say that the update brings the plugin to the newest release first, and then the project. Then ask in the next-step box "Update fabrik now?", with Update and Not now. Offer it once per session. On Not now, carry on with their request.

## 3. Update the plugin first

With `plugin.behind` false and no refusal in section 1, go on to section 4. Otherwise, once the person approves, run these two commands yourself, one after the other, in the same turn. They are the same on a Mac, Windows and Linux, and fabrik's hooks allow them. Never give them to the person to run.

```sh
claude plugin marketplace update fabrik
claude plugin update fabrik@fabrik
```

When `claude` isn't found, use the program in the `CLAUDE_CODE_EXECPATH` environment variable, as the join skill's step 1 says. In PowerShell, that is `& $env:CLAUDE_CODE_EXECPATH plugin marketplace update fabrik`, and the same for the second command.

Then run `update --check` again. It now runs from the new version's files, and its `plugin.installed` is the version now installed. Carry on only when both commands succeeded, the check didn't refuse, and `plugin.behind` is false. Read this skill again from the new version, at `~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/skills/update/SKILL.md`, and carry on from its section 4 in the same turn. The person's approval covers the project's update too, so don't ask again. When `behind` is false, the project lacks nothing, and section 4 has nothing to apply. At the end, ask the person to restart Claude, so this computer uses the new plugin.

When a command fails, the check refuses, or `plugin.behind` is still true, stop. Change nothing in the project, and tell the person what the command said:

- **No network.** The command says it couldn't reach GitHub. Ask the person to connect, and then to ask for the update again.
- **"this GitHub address may belong to somebody else now".** Claude Code refuses to replace a fabrik installed before 23 December 2026. The address is still fabrik's. Tell the person what Claude Code said. Say that the way past it deletes Claude Code's own copy of fabrik's code, and downloads it again. Their sign-in, settings and records stay as they are. Ask once in the next-step box "Download fabrik's code again?", with Download and Not now. On Download, run the commands below for their computer yourself, then run `update --check` again and carry on. If the download then fails, the fabrik command is missing from this computer until it works. Say so, ask the person to connect, and run the last two commands again when they have. Never remove the fabrik marketplace.

On a Mac or Linux:

```sh
rm -rf ~/.claude/plugins/marketplaces/fabrik
claude plugin marketplace update fabrik
claude plugin update fabrik@fabrik
```

On Windows, in PowerShell:

```powershell
Remove-Item -Recurse -Force "$HOME\.claude\plugins\marketplaces\fabrik"
claude plugin marketplace update fabrik
claude plugin update fabrik@fabrik
```

## 4. Apply it

`update --apply` applies the whole update. It deploys fabrik-upgrade first when it changed, and then applies the upgrades in order. Then it sends the card pages and guides when they changed, and deploys the other functions that changed. It deploys each function from the files on the person's computer, and records it in `.fabrik-setup-project.json`. It stops at the first failure and says what failed.

Run `update --apply` yourself. With no function changed it asks for nothing. With a function changed, it deploys through the person's Supabase CLI login when that reaches the project. Otherwise it uses the token kept in their login Keychain. Neither asks for anything.

When it answers that it needs a token, it stops at a hidden prompt you can't answer. Give the person these two lines exactly, with the folder's full path. On Windows, give the full path of `fabrik.mjs` too, in double quotes, as above section 1. Then stop until they say it has finished:

```sh
cd <the folder's full path>
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs update --apply
```

Tell them the command says how to make the token: for this project alone, with Edge Functions set to Read and write. Tell them a Mac keeps it in the login Keychain for the next update. Say once that running `supabase login` in a terminal, with the account that holds the project, means later updates need nothing. Never ask for the token in the chat, and never accept one that is offered.

`update --forget` deletes the token kept in the login Keychain. Run it when the person asks to remove it, and tell them to delete the token on Supabase's account tokens page too.

Deploy fabrik's functions with `update --apply`, which deploys the signed release's files.

When it stops, tell the person what it said, and that running the same command again carries on from where it stopped.

Run `update --check` again at the end. It must answer `behind` false. When `unsigned` names anything, tell the person those parts of the release have no signature, so they were left out. Say that fabrik is up to date only when it answers `current` true. Then tell the person what's new in fabrik, in one or two sentences.

When a connector tool was added or changed, a new session alone doesn't show it. Claude keeps the connector's tools from when it was last connected. Ask them to reconnect fabrik in Settings, then Connectors, and then open a new session to use it.

## 5. Sending for a mailbox that only reads

After an update that brings sending, call `mail_list_mailboxes`. For each mailbox with no `smtp_host`, offer once to set up sending. On approval, call `show_mail_setup` with the mailbox's `name` alone. The card fills in its saved settings and the sending server for its provider, and the person types the password.

## 6. The account of each connector copy

After an update that brings each connector copy's account, call `run_function` with `fabrik_list_sources`. Each source whose `via` is `connector` and whose `account` is null is no longer fetched in the background.

For each one, read the account its connector in this session is signed in to, with one read call. Ask once whether that is the source's account, naming the source and the account. On Yes, save the account in the source record with `save_record`, as the sources skill's section 3 says. When this session has no connector for that system, say the source waits. The person confirms its account in a session that has one.
