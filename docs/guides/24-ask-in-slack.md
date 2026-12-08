<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Ask in Slack

<!-- Also called: Slack; Slack app; ask in Slack; chat in Slack; Slack integration; approve in Slack -->

You can ask your fabrik agent in Slack. Send the business's Slack app a direct message, or mention it in a channel. The answer comes to you alone, in a direct message. A mention in a channel gets only a note there, which only you see.

Each answer reads fabrik as you, so it holds only what you can open in fabrik. In Slack the agent only reads. fabrik keeps no question and no answer. Slack keeps the messages, so an answer that quotes a record leaves a copy there.

## 1. Setting up the Slack app

Only an administrator sets up your business's own Slack app.

1. In Claude, ask for the Slack setup card. Copy the app manifest it shows.
2. At api.slack.com, choose Create New App, then From a manifest, and paste it. Install the app to the workspace.
3. On the Slack setup card, type the app's Bot User OAuth Token, signing secret, client ID and client secret. Type an Anthropic API key, then press Save. Type them on the card alone, never in the chat.
4. Ask each person to open the Slack card in Claude and press Connect.

Anthropic charges that API key for every answer in Slack. Turn off on the card removes the keys, and the app stops answering.

An app made before approvals came needs Interactivity on, with the Request URL the setup card shows.

## 2. Connecting your Slack account

Ask Claude for the Slack card and press Connect. Sign in to Slack with the email you sign in to fabrik with. fabrik connects it only when Slack confirms that email. The Connect link works once, for 10 minutes.

Until you connect, the app answers "You aren't connected yet. Ask your administrator to connect you." Press Disconnect on the Slack card to stop its answers.

## 3. Approving changes in Slack

A change that needs someone else's approval can go to their Slack, with Approve and Reject. Once they approve, your agent makes that exact change, once, within 72 hours.
