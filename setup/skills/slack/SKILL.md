---
name: slack
description: Use for Slack. That covers asking the agent in Slack, a person's Slack connection, reading a person's unread Slack messages, and marking them read. Also use when the Slack app says a person isn't connected. Also use when an administrator asks to set up Slack for fabrik, or to turn it off. Covers the Slack setup card and the Slack card. On the first an administrator sets up the business's own Slack app. On the second each person connects their own Slack account.
---

# Ask in Slack

A person asks their fabrik agent in Slack, in a direct message to the business's Slack app, or by mentioning the app in a channel. A direct message is answered in that direct message, to them alone. A mention in a channel is answered in a thread under the question, where everyone in the channel reads it.

A channel answer reads only the channel scopes: the scopes an administrator ticks under Scopes open to channels on the Slack setup card. General is the only one at first, and a private scope can't be one.

In a channel, `search` reads only those scopes' files, and `list_records` only their records. `get_record` refuses a record outside them. `calendar` reads only calendars kept in them, never the person's own. With no channel scopes, the app answers in the thread "No scopes are open to channels yet. Ask me in a direct message." A person who isn't connected gets the not-connected answer in a direct message, and nothing is posted in the channel.

Each answer reads fabrik as the person who asked, so it holds only what they can open in fabrik. In Slack the agent only reads: search, read a record, list records and read the calendar. A question about events, meetings, free time or a day goes to `calendar`, which reads fabrik's calendars as the person, as the calendar skill says. Asked to change anything, it answers "Ask for that in Claude, where you can approve it." fabrik keeps no question and no answer from Slack. Slack keeps the messages, in the direct message or the channel's thread, as it keeps any message.

Each business makes its own Slack app, so its questions reach its own fabrik project alone. Anthropic charges the Anthropic API key typed on the Slack setup card for every answer. It is kept apart from every other key, so turning Slack on turns nothing else on.

When the connector has no `show_slack_connect` tool, Claude connected to fabrik before the update that added it. Ask the person to reconnect fabrik in Settings, then Connectors, and then to open a new conversation.

## 1. Setting up Slack, for an administrator

Only an administrator sets Slack up. When `fabrik_get_actor` gives another `authority_class`, tell the person an administrator sets up Slack, and stop.

1. Call `show_slack_setup`. The card shows the Slack app's manifest, with this project's addresses filled in, and says which keys are saved.
2. With the fabrik plugin, make the Slack app in Claude in Chrome, as the plugin's `fabrik:browse` skill says. Ask which Slack workspace it goes in. Open api.slack.com/apps and choose Create New App, then From a manifest. Pick that workspace, clear the sample, and type the result's `manifest` as one line of JSON. Then press Next. The administrator presses Create and Install themselves, since it makes the app and installs it, and Allow if Slack asks. When the button says only Create, ask them to approve making the app before you press it. Then open Install App and press Install to Workspace, and they press Allow themselves.
3. Open each key's page in Chrome and point the administrator to its field. Never read, copy or type a key yourself. The token that starts xoxb- is under OAuth & Permissions, in OAuth Tokens. It shows only once the app is installed: when it is missing, install the app first. The Client ID, Client Secret and Signing Secret are under Basic Information, in App Credentials. The Client Secret and Signing Secret need Show. The Anthropic API key comes from the Claude Console at platform.claude.com: open API keys and choose Create key. It starts sk-ant-. When Claude in Chrome isn't connected, the card's Make it by hand instead gives the same steps.
4. On the card the administrator types the app's four keys and an Anthropic API key, then presses Save. The app's keys are its Bot User OAuth Token, Signing Secret, Client ID and Client Secret. They type them on the card alone. Never ask for a key in the chat, and never pass one to a tool.
5. Tell the administrator that installing the app connects no one. Take them through section 2 for their own account now, then ask them to tell each person to say "Connect my Slack" in Claude.

Slack won't install or reinstall an app whose User Token Scopes hold more than openid and email. It says "Invalid permissions requested". On OAuth & Permissions, remove every other scope there, then install the app. Marking messages read still works, as section 3 says.

Under the keys, the card lists every scope that isn't private, each ticked when it is open to channels. The administrator ticks the scopes a channel answer may read and presses Save the scopes, which calls `slack_channel_scopes_save`. Tell them that everyone in a channel reads its answers, guests included, so they tick only scopes every member of their channels may see.

Turn off on the card removes every key, and Slack's answers stop. Each person's connection stays, and works again once the keys are saved again.

## 2. Connecting a person's Slack account

Each person connects their own Slack account once. Until they do, the app answers them "You aren't connected yet. In Claude, ask for the Slack card and press Connect."

1. Call `show_slack_connect`. The card says whether the person's Slack account is connected.
2. When it isn't, give the person these steps in the reply, numbered:
   1. Press Connect on the card. Slack's sign-in page opens in the browser.
   2. Choose the business's workspace, at the top right of the page.
   3. Press Allow.
   4. Come back here and say Done.
3. Give the result's `link` in the reply too, for a person who can't see the card. It works once, for 10 minutes. When it has run out, call `show_slack_connect` again for a new one.
4. When they say Done, call `show_slack_connect` again. When it says connected, tell them to open the app in Slack, under Apps in the sidebar. They send it a direct message, such as "What's on my task list?"
5. When it still isn't connected, the person's Slack email may differ from the one they sign in to fabrik with. fabrik connects only when Slack confirms that email. An administrator changes one of them, and the person presses Connect again.

Disconnect on the card ends the connection, and the app stops answering the person until they connect again.

No administrator and no tool can connect someone else's Slack account.

## 3. Reading a person's unread Slack messages, and marking them read

Unread means after the person's own read point in each conversation: the point Slack keeps for them, which the Slack app shows too. fabrik gives each read point with `slack_read_points`, and Slack's own connector reads the messages.

1. After you showed the person Slack messages in this session, "mark them read" marks each conversation you showed. Mark each up to the newest message you showed there, with `slack_mark_read`. Where they name a conversation, mark that one. A conversation may have older unread messages you didn't show, as step 3 says. Mark it only when they name it, since marking its newest message marks those read too.
2. When you have shown them nothing in this session, say you have read them nothing yet, and offer to read them their unread messages first.
3. To read their unread messages, list their conversations with `slack_list_user_channels`, `types` `public_channel,private_channel,im,mpim`, `exclude_archived` true and `limit` 200. While it gives a `next_cursor`, call it again with that `cursor`, so no conversation is left out. Call `slack_read_points` with the conversations' ids, 50 at a time. Read each conversation with `slack_read_channel`, `oldest` set to its `last_read`. A `last_read` of "0000000000.000000" means the person never opened that conversation, so all of it is unread: leave `oldest` out, since Slack's connector fails on it. Leave out notices that someone joined or left. Show each conversation that has any other message, newest first, under its name. `slack_read_channel` gives the newest 100 messages. When it also gives a `next_cursor`, tell the person that conversation has older unread messages you didn't show. When a conversation's `last_read` is null, Slack gave no read point for it: name it, and leave it out.
4. A result may give `marking` false: fabrik can't mark their messages read. Or it may give `scopes` "read missing": the person must allow it again before fabrik reads where they last read, or marks anything read. For either, call `show_slack_connect`, give the person the steps below, and carry on once they say Done.

`slack_mark_read` takes each conversation's id as `channel`, and the newest message to mark as `ts`, as Slack's own connector gives them. Slack marks that message and every earlier one in the conversation read, for the person alone. Thread replies have no read point of their own, so leave them out, and say so when the person asks about them. Nor can one message be marked while earlier ones stay unread.

A read point never moves back. A conversation the person has already read that far is in `already_read`: say it was read already. Each result gives `failed`: name each conversation in it and Slack's reason. `no_read_point` means Slack gave no read point there, so marking it could have moved it back. It was left as it is, and the person marks it read in Slack. `channel_not_found` or `not_in_channel` means the person isn't in that conversation. When you listed the person's conversations and every one fails with `channel_not_found`, Slack's own connector in Claude is signed in to another workspace. Tell the person to open Settings, then Connectors, and connect it to the business's workspace. Then they open a new conversation.

The person allows it once, on the Slack card. Their Slack account must be connected first, as section 2 says.

1. Give the person these steps in the reply, numbered:
   1. Press Let fabrik mark messages read on the card. Slack's page opens in the browser.
   2. Press Allow.
   3. Come back here and say Done.
2. Give the result's `mark_link` in the reply too, for a person who can't see the card. It works once, for 10 minutes.
3. When they say Done, call `show_slack_connect` again. It gives `mark_scopes` "all" once fabrik can read where they last read. Then carry on with what they asked for.

A person who allowed it before fabrik read unread messages allows it once more. Until then `slack_mark_read` and `slack_read_points` both answer `scopes` "read missing", and nothing is marked.

The administrator changes nothing on the Slack app for this. Each person's own approval asks Slack for the eight scopes fabrik needs: `write` and `read` for `channels`, `groups`, `im` and `mpim`. Slack takes them though the app's User Token Scopes don't list them. Never add them there: Slack then refuses to install the app.

Stop marking read on the card takes the permission back. Disconnect and Turn off take it back too.
