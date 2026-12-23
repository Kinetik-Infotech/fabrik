<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Joining fabrik

<!-- Also called: sign up; install fabrik; join; first time; new account; set fabrik up -->


Your administrator has added you to your business's fabrik, its knowledge base, which you use through Claude. This guide takes you from nothing installed to your first question. It takes about 10 minutes, on a Mac, a Windows computer or a Linux computer.

## What you need

- a Claude account on a paid plan, such as Pro, Max or Team
- the message your administrator sent you, with the prompt to paste
- your first password, which your administrator gave you separately

## 1. Install the Claude desktop app

Install the [Claude desktop app](https://claude.com/download), and sign in to your Claude account.

## 2. Start a session in the Code tab

Open the app's **Code** tab, and start a session in your home folder.

## 3. Paste the prompt

Paste the prompt from your administrator's message, and send it. It starts "Join fabrik for me", and ends with your setup values: your email, your fabrik's address and its key.

Claude then does the rest, on any computer. It asks before each command it runs. It:

1. installs the fabrik plugin
2. checks for Node.js version 26, which fabrik's setup runs on. If it's missing, Claude gives you the command that installs it. A command that asks for your computer's password, you run yourself in a terminal tab.
3. runs fabrik's setup in a terminal tab, called **fabrik setup**

## 4. Type your passwords in the terminal tab

Open the **Terminal** panel and the **fabrik setup** tab. There, setup:

1. makes a `fabrik` folder in your home folder
2. asks for your first password. Nothing shows as you type, which is normal.
3. asks you to choose your own password, twice

Type your passwords in the terminal tab, never in the chat. Claude never asks for them.

When it says `Done`, you're set up. Keep your new password somewhere safe, such as a password manager.

## 5. Ask your first question

Start a new session in the **Code** tab, and choose the `fabrik` folder in your home folder. Then type:

> who am I?

Claude answers with your name and what you can do in fabrik. Then try "What can I do in fabrik?" or "Get started".

You see only what your administrator has given you access to. If something you need is missing, ask them.

## Setting up without Claude

You can run the same steps yourself, in Terminal on a Mac or Linux computer, or in PowerShell on Windows. You need [Claude Code](https://claude.com/claude-code)'s `claude` command and [Node.js](https://nodejs.org) version 26. Install the plugin with these three commands:

```sh
claude plugin marketplace add Kinetik-Infotech/fabrik
```

```sh
claude plugin marketplace update fabrik
```

```sh
claude plugin install fabrik@fabrik
```

Then run setup, with your setup values from the prompt in place of `<setup values>`. On a Mac or Linux computer:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs setup <setup values>
```

On Windows, in PowerShell:

```powershell
node "$env:USERPROFILE\.claude\plugins\marketplaces\fabrik\plugins\fabrik\cli\fabrik.mjs" setup <setup values>
```

Then go on from step 5.

## Using fabrik at claude.ai and on your phone

A Code session in your `fabrik` folder is enough to start. To use fabrik in claude.ai chats and the Claude phone app too, add fabrik's connector once:

1. In Claude, open **Settings**, then **Connectors**, and add a custom connector named `fabrik`.
2. Its address is `https://mcp.fabrik.tech/` followed by your project's 20-letter code. The code starts the address after `--url` in your setup values. For `https://abcdefghijklmnopqrst.supabase.co`, the connector's address is `https://mcp.fabrik.tech/abcdefghijklmnopqrst`.
3. Sign in with your fabrik email and the password you chose, then choose **Allow**.

Your calls pass through fabrik's address at mcp.fabrik.tech on their way to your own project, and nothing is kept there. If you'd rather not, the project's own address works the same: the address after `--url`, followed by `/functions/v1/fabrik-apps`. Claude then shows Supabase's icon for the connector.

Some Claude teams don't allow custom connectors. You can still use fabrik in Code sessions, as [fabrik in each Claude app](02-claude-apps.md) explains.

## If something goes wrong

- **Claude can't find the `claude` command:** Claude uses the desktop app's own copy instead. If that fails too, quit the Claude app, open it again, and paste the prompt again.
- **Claude can't find Node.js after you install it:** quit the Claude app and open it again, then ask Claude to carry on joining fabrik.
- **`Supabase refused the sign-in`:** your first password is wrong. Check it with your administrator. They can add you again with a new first password.
- **`Supabase refused the new password`:** choose a longer password, then ask Claude to run setup again.
- **You've forgotten your own password:** see [A forgotten password](14-forgotten-password.md).

Running setup again is safe. Each step says what it did, or that it was done already. You don't need to read this guide yourself: ask Claude in the session where you pasted the prompt, and it answers from this guide.
