---
name: slack
description: Use for Slack. That covers asking the agent in Slack, a person's Slack connection, and sending a change to someone's Slack for their approval. Also use when the Slack app says a person isn't connected. Also use when an administrator asks to set up Slack for fabrik, or to turn it off. Covers the Slack setup card and the Slack card. On the first an administrator sets up the business's own Slack app. On the second each person connects their own Slack account.
---

# Ask in Slack

A person asks their fabrik agent in Slack, in a direct message to the business's Slack app, or by mentioning the app in a channel. The answer comes to them alone, in a direct message. A mention in a channel gets only a note in that channel, which the asker alone sees.

Each answer reads fabrik as the person who asked, so it holds only what they can open in fabrik. In Slack the agent only reads: search, read a record and list records. Asked to change anything, it answers "Ask for that in Claude, where you can approve it." fabrik keeps no question and no answer from Slack. Slack keeps the messages in the person's direct message, as it keeps any message.

Each business makes its own Slack app, so its questions reach its own fabrik project alone. Anthropic charges the Anthropic API key typed on the Slack setup card for every answer. It is kept apart from every other key, so turning Slack on turns nothing else on.

When the connector has no `show_slack_connect` tool, Claude connected to fabrik before the update that added it. Ask the person to reconnect fabrik in Settings, then Connectors, and then to open a new conversation.

## 1. Setting up Slack, for an administrator

Only an administrator sets Slack up. When `fabrik_get_actor` gives another `authority_class`, tell the person an administrator sets up Slack, and stop.

1. Call `show_slack_setup`. The card shows the Slack app's manifest, with this project's addresses filled in, and says which keys are saved.
2. With the fabrik plugin, make the Slack app in Claude in Chrome, as the plugin's `fabrik:browse` skill says. Ask which Slack workspace it goes in. Open api.slack.com/apps and choose Create New App, then From a manifest. Pick that workspace, clear the sample, and type the result's `manifest` as one line of JSON. Before pressing Create, ask the administrator to approve making the app. Then open Install App and press Install to Workspace. The administrator presses Allow on Slack's page themselves.
3. Open the app's Basic Information page, then OAuth & Permissions, for the administrator to copy each key. Never read, copy or type a key yourself. When Claude in Chrome isn't connected, the card's Make it by hand instead gives the same steps.
4. On the card the administrator types the app's four keys and an Anthropic API key, then press Save. The app's keys are its Bot User OAuth Token, Signing Secret, Client ID and Client Secret. They type them on the card alone. Never ask for a key in the chat, and never pass one to a tool.
5. Ask the administrator to tell each person to open the Slack card in Claude and press Connect.

Turn off on the card removes every key, and Slack's answers stop. Each person's connection stays, and works again once the keys are saved again.

An app made before approvals came to Slack needs Interactivity, or its Approve and Reject buttons do nothing. The setup card gives the address. At api.slack.com/apps the administrator opens the app, then Interactivity & Shortcuts. They turn Interactivity on, paste the card's Request URL and press Save Changes. The app needs no new scope.

## 2. Connecting a person's Slack account

1. Call `show_slack_connect`. The card says whether the person's Slack account is connected.
2. Connect opens Sign in with Slack in a new tab. The person signs in to the business's workspace with the account whose email is the one they sign in to fabrik with. fabrik connects the account only when Slack confirms that email. A Connect link works once, for 10 minutes.
3. Disconnect on the card ends the connection. The Slack app then answers the person "You aren't connected yet. Ask your administrator to connect you." until they connect again.

No administrator and no tool can connect someone else's Slack account. When a person's Slack email isn't their fabrik email, an administrator changes one of them, and the person presses Connect again.

## 3. Sending a change to Slack for approval

Some changes need another person's approval. Examples are a save the person holds no grant for, a save by an actor whose every save needs approval, and a deletion. The person who approves is an administrator, or in a private scope its owner. When that person isn't the one in the session, the agent can send the change to their Slack. They get a direct message from the business's Slack app with the whole change and Approve and Reject buttons.

1. Make the change's preview: `save_record` with `preview` true, or `fabrik_preview_deletion` for a deletion. Show it to the person, and ask who should approve it and why.
2. Once the person agrees, call `request_approval` with the preview's `request`, unchanged, the approver's sign-in email and why, in a sentence the approver reads. The approver must have connected their Slack account on the Slack card. A change too long for one Slack message isn't sent: the approver then approves it in Claude, as section 5 of the `records` skill's `references/reading-and-saving.md` describes.
3. Tell the person it was sent, to whom, and that it is good for 72 hours.
4. When the person asks whether it was approved, call `slack_approval_status` with the `approval_id`. It says `pending`, `approved`, `rejected` or `expired`.
5. Once it says `approved`, save the same request, unchanged, with `fabrik_save_version`, or `fabrik_delete_record` for a deletion, passing its `authorisation_id` as `p_authorisation_id`. fabrik takes it once, before it expires, and only for that exact request. Any change to the request needs a new approval.

Approving changes nothing on its own: the change is made only by the requester's save. The approver's click counts only from the Slack account the message went to. fabrik checks that they may still approve it when they click, and again when the change is saved. A business that asks administrators for a code from an authenticator app can't approve from Slack, since Slack gives no code. The approver then approves in Claude. Slack keeps the message, and so a copy of the change.
