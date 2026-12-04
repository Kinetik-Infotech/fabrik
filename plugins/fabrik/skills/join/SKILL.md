---
name: join
description: Use when a person asks to join their business's fabrik, giving the setup values their administrator sent. It installs the fabrik plugin and checks for Node.js 26. It runs fabrik's setup in a terminal tab, where the person types their passwords, never in the chat. It then sends them to a new session in their fabrik folder. It works on macOS, Linux and Windows, in any folder.
---

# Joining fabrik

A person joins their business's fabrik once their administrator has added them, on the Add person card. The administrator sends them a message with a short prompt to paste into Claude's Code tab. The prompt holds their setup values:

- `--email`, the email they sign in with
- `--url`, their fabrik project's address
- `--key`, its publishable key
- `--new-password`, when they have a first password from their administrator

This skill runs in any folder, such as the person's home folder, and needs no fabrik agent. The prompt asks Claude to install the latest fabrik plugin, then follow this skill. Claude finds this file in the plugin it installed, at `~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/skills/join/SKILL.md`, and follows it in the same session, starting at step 1, which checks the install. In a later session the skill loads as `fabrik:join`.

The person's passwords are typed in a terminal tab alone. The agent never asks for a password, never repeats one and never types one, in the chat or in a terminal.

## 1. Find Claude Code's program

The agent runs `claude --version`.

- When it answers, the program is `claude`.
- When `claude` isn't found, the program is the one in the `CLAUDE_CODE_EXECPATH` environment variable, which is the Claude desktop app's own. The agent reads it with `echo "$CLAUDE_CODE_EXECPATH"`, or `$env:CLAUDE_CODE_EXECPATH` in PowerShell. It runs that program with `--version` to check it. In PowerShell a program in a variable runs with `&`, as in `& $env:CLAUDE_CODE_EXECPATH --version`.
- With neither, the agent tells the person to install the [Claude desktop app](https://claude.com/download), and stops.

## 2. Install the fabrik plugin

The agent runs these commands with the program from step 1, one after the other:

```sh
claude plugin marketplace add Kinetik-Infotech/fabrik
claude plugin marketplace update fabrik
claude plugin install fabrik@fabrik
claude plugin update fabrik@fabrik
```

The first says the marketplace is already there when it is. The second brings a marketplace added before up to date, since adding it again leaves its old copy. The third says the plugin is already installed when it is. The fourth brings an older installed plugin up to date. Each of these is fine.

## 3. Check for Node.js 26

fabrik's setup runs on Node.js 26. The agent runs `node --version`.

- When it starts `v26.`, the agent goes on to step 4.
- When `node` isn't found, or gives another version, the agent says which. It gives the install command for the person's computer in a code block:

  | Computer | Install command |
  |---|---|
  | macOS | download and run the macOS installer from [nodejs.org/en/download](https://nodejs.org/en/download), choosing version 26 |
  | Windows | `winget install OpenJS.NodeJS.LTS` |
  | Ubuntu | `sudo snap install node --channel=26/stable --classic` |
  | Debian | `curl -fsSL https://deb.nodesource.com/setup_26.x \| sudo -E bash - && sudo apt-get install -y nodejs` |
  | other Linux | install Node.js 26 from [nodejs.org](https://nodejs.org) |

  A command that starts `sudo` asks for the computer's password. The person runs it in a terminal tab themselves, and types that password there. The agent offers to open the tab with `mcp__terminal__run_in_terminal`, and runs it there only once they say yes.

  Once it's installed, the agent runs `node --version` again in a new terminal tab. When the tab still finds no Node.js, the person quits the Claude app and opens it again. A terminal tab keeps the app's old command path. This happens on Windows after `winget`. The agent tells them to open this session again from the sidebar and say "carry on joining fabrik". It then starts again at step 3.

## 4. Run fabrik's setup in a terminal tab

The setup command makes the person's `fabrik` folder in their home folder, signs them in and writes the folder's settings. It asks for their first password, then for their own password, twice. Nothing shows as they type.

The agent builds the command from the person's setup values, exactly as given. On macOS and Linux:

```sh
node ~/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs setup --email <email> --url <project URL> --key <publishable key> --new-password
```

On Windows, the agent writes the home folder's full path with forward slashes, in double quotes. That form runs the same in PowerShell, Command Prompt and Git Bash, whichever shell the tab opens. The home folder is the session's folder, or `$env:USERPROFILE`:

```powershell
node "C:/Users/<name>/.claude/plugins/marketplaces/fabrik/plugins/fabrik/cli/fabrik.mjs" setup --email <email> --url <project URL> --key <publishable key> --new-password
```

- `--new-password` goes in only when the person's values hold it.
- When the program from step 1 isn't `claude`, the command ends with `--claude "<program>"`, the program's full path in double quotes. On Windows it has forward slashes too. A terminal tab has no `claude` of its own, and setup checks the plugin with it.

The agent runs the command with `mcp__terminal__run_in_terminal`, in a tab titled `fabrik setup`. It then tells the person, in one short message:

> Open the Terminal panel, and the **fabrik setup** tab. Type your first password there when it asks, then choose your own password, twice. Nothing shows as you type, which is normal. Tell me when it says Done.

It reads the tab with `mcp__terminal__read_terminal` once they say so. The tab shows no password, since setup never shows what is typed.

When the person writes a password in the chat, the agent doesn't repeat it, and doesn't type it anywhere. It tells them to type it in the **fabrik setup** tab instead. When it was their own new password, they choose a different one there, since the chat keeps what they wrote.

A session with no `mcp__terminal__run_in_terminal`, such as one in a terminal, gives the command in a code block instead. The person runs it in Terminal on macOS and Linux, or PowerShell on Windows, and types their passwords there. Setup asks for passwords at a terminal's own prompt, so a command the agent runs with `Bash` can't take them.

## 5. Start a session in the fabrik folder

When setup says `Done`, the person is set up. The agent tells them to keep their new password somewhere safe, such as a password manager, and then:

> Start a new session in the Code tab, and choose the `fabrik` folder in your home folder. Then type: who am I?

A session in the `fabrik` folder works as fabrik's assistant, signed in as the person. This session isn't, so the agent answers no question about the person's records here.

## When something goes wrong

The agent gives setup's own message, then what it means:

| Setup says | What it means |
|---|---|
| `Node is not version 26` | Node.js 26 isn't installed. Go back to step 3. |
| `The claude command was not found` | The command has no `--claude`. Add it, as step 4 says, and run setup again. |
| `was not found. Check the path after --claude` | The program's path is wrong. Find it again, as step 1 says. |
| `Cannot find module` and `fabrik.mjs` | The plugin isn't installed. Go back to step 2. |
| `Supabase refused the sign-in` | The password is wrong. The person checks their first password with their administrator, who can add them again with a new one. |
| `Supabase refused the new password` | The new password is too short or too common. The person runs setup again, and chooses another. |

Running setup again is safe. Each step says what it did, or that it was done already.

## When the person asks a question

The person asks Claude, in this session, rather than reading a guide. The joining guide has every step of joining, for the person, and the agent answers from it. It reads the guide in the fabrik plugin it installed, at `~/.claude/plugins/marketplaces/fabrik/docs/guides/20-joining-fabrik.md`. Before the plugin is installed, it reads the guide in fabrik's public repo, at https://raw.githubusercontent.com/Kinetik-Infotech/fabrik/main/docs/guides/20-joining-fabrik.md. The agent answers in a few lines, and never sends the person to read the guide.
