---
name: update
description: Use at the start of a session for an administrator, and when the person asks whether fabrik is up to date or to update it. It finds what the person's fabrik project is missing from the installed plugin, and offers the update once with what it brings. On approval it applies the database upgrades and sends the new card pages and guides. It deploys the hosted functions that changed. It then offers to set up sending for each mailbox that only reads.
---

# Updating fabrik

A new fabrik release reaches the computer when Claude starts. The person's project catches up only when an administrator approves the update. This skill finds what is behind, offers the update, and applies it.

This skill runs only as fabrik's assistant, `fabrik:assistant`, in a folder signed in as an administrator. That is the folder setup was run in, which holds `.fabrik-setup-project.json`, or the folder another administrator made by joining. Never run setup in a joined folder: it would put the sign-in page up on that computer's Cloudflare account and move everyone's sign-in there. Run the fabrik command as the assistant's "The connector's tools" says:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs update --check
```

## 1. Find what is behind

At the start of a session, once `fabrik_get_actor` gives `authority_class` `administrator`, run `update --check`. It answers:

- `behind`: whether there is anything to update.
- `upgrades`: each database upgrade the project doesn't hold, with `about`, its own sentence about what it changes. `null` when the project's upgrade function is too old to say. The update finds out as it goes.
- `functions`: the name of each hosted function whose files changed.
- `first`: true while this folder has deployed no hosted function. Its update then deploys every one once from this computer, and needs a Supabase token or CLI login with access to the project. In such a folder, `functions` alone doesn't make `behind` true.
- `content`: the number of the new card pages and guides, when the project's are older, else `null`. They need no deploy.
- `unsigned`: upgrades that came with no signature. Name them to the person as a problem with the release, and leave them out.

With `behind` false, say nothing about updates. With `first` true, say the update deploys each of fabrik's hosted functions once, since this folder hasn't updated fabrik before. When `update --check` refuses, tell the person what it said, and make no offer. It refuses when the fabrik plugin on this computer is older than the project.

## 2. Offer it once

Tell the person, in one or two sentences, what the update brings, from each upgrade's `about` and the functions that changed, in plain words. Then ask in the next-step box "Update fabrik now?", with Update and Not now. Offer it once per session. On Not now, carry on with their request.

## 3. Apply it

`update --apply` applies the whole update. It deploys fabrik-upgrade first when it changed, and then applies the upgrades in order. Then it sends the card pages and guides when they changed, and deploys the other functions that changed. It deploys each function from the files on the person's computer, and records it in `.fabrik-setup-project.json`. It stops at the first failure and says what failed.

Run `update --apply` yourself. With no function changed it asks for nothing. With a function changed, it deploys through the person's Supabase CLI login when that reaches the project. Otherwise it uses the token kept in their login Keychain. Neither asks for anything.

When it answers that it needs a token, it stops at a hidden prompt you can't answer. Give the person these two lines exactly, with the folder's full path. Then stop until they say it has finished:

```sh
cd <the folder's full path>
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs update --apply
```

Tell them the command says how to make the token: for this project alone, with Edge Functions set to Read and write. Tell them a Mac keeps it in the login Keychain for the next update. Say once that running `supabase login` in a terminal, with the account that holds the project, means later updates need nothing. Never ask for the token in the chat, and never accept one that is offered.

`update --forget` deletes the token kept in the login Keychain. Run it when the person asks to remove it, and tell them to delete the token on Supabase's account tokens page too.

Deploy fabrik's functions with `update --apply`, which deploys the signed release's files.

When it stops, tell the person what it said, and that running the same command again carries on from where it stopped.

Run `update --check` again at the end. It must answer `behind` false. Then tell the person what's new in fabrik, in one or two sentences. When a connector tool was added or changed, a new session alone doesn't show it. Claude keeps the connector's tools from when it was last connected. Ask them to reconnect fabrik in Settings, then Connectors, and then open a new session to use it.

## 4. Sending for a mailbox that only reads

After an update that brings sending, call `mail_list_mailboxes`. For each mailbox with no `smtp_host`, offer once to set up sending. On approval, call `show_mail_setup` with the mailbox's `name` alone. The card fills in its saved settings and the sending server for its provider, and the person types the password.

## 5. The account of each connector copy

After an update that brings each connector copy's account, call `run_function` with `fabrik_list_sources`. Each source whose `via` is `connector` and whose `account` is null is no longer fetched in the background.

For each one, read the account its connector in this session is signed in to, with one read call. Ask once whether that is the source's account, naming the source and the account. On Yes, save the account in the source record with `save_record`, as the sources skill's section 3 says. When this session has no connector for that system, say the source waits. The person confirms its account in a session that has one.
