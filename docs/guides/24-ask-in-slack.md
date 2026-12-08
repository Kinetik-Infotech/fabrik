<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Ask in Slack

<!-- Also called: Slack; Slack app; ask in Slack; chat in Slack; Slack integration; approve in Slack; Slack approvals; Approve and Reject buttons -->

You can ask your fabrik agent in Slack. Send the business's Slack app a direct message, or mention it in a channel. The answer comes to you alone, in a direct message. A mention in a channel gets only a note there, which only you see.

Each answer reads fabrik as you, so it holds only what you can open in fabrik. In Slack the agent only reads: it searches, reads records and lists them. Ask for changes in Claude, where you can approve them. A change that needs someone else's approval can be sent to their Slack, as section 3 describes. fabrik keeps no question and no answer from Slack. Slack keeps the messages in your direct message, as it keeps any message, so an answer that quotes a record leaves a copy in Slack.

## 1. Setting up the Slack app

Your business makes its own Slack app, so its questions reach your fabrik project alone. Only an administrator sets it up.

1. In Claude, ask for the Slack setup card. Copy the app manifest it shows.
2. At api.slack.com, choose Create New App, then From a manifest. Pick the workspace and paste the manifest. Install the app to the workspace.
3. On the Slack setup card, type the app's Bot User OAuth Token, signing secret, client ID and client secret. Type an Anthropic API key, then press Save. Type them on the card alone, never in the chat.
4. Ask each person to open the Slack card in Claude and press Connect.

Anthropic charges that API key for every answer in Slack. Turn off on the card removes the keys, and the app stops answering.

If you made the app before approvals came to Slack, turn on Interactivity, or its Approve and Reject buttons do nothing. At api.slack.com/apps, open the app, then Interactivity & Shortcuts. Turn Interactivity on, paste the Request URL the Slack setup card shows, and press Save Changes. The app needs no new permission.

## 2. Connecting your Slack account

Ask Claude for the Slack card and press Connect. Sign in to Slack with the account whose email is the one you sign in to fabrik with. fabrik connects it only when Slack confirms that email. The Connect link works once, for 10 minutes.

Until you connect, the app answers "You aren't connected yet. Ask your administrator to connect you." Press Disconnect on the Slack card to stop the app answering you.

## 3. Approving changes in Slack

Some changes need someone else's approval, such as a record you have no permission to add, or a deletion. An administrator approves them, or in a private scope its owner. When that person isn't with you in Claude, ask your agent to send the change to their Slack.

1. Ask your agent for the change. It shows you what will change.
2. Tell it who should approve it and why. It sends the change to that person's Slack, in a direct message from your business's Slack app, with Approve and Reject buttons.
3. The approver reads the whole change in Slack and presses Approve or Reject. The message then says who decided and when.
4. Once it is approved, ask your agent to make the change. It makes the exact change that was approved, once, within 72 hours.

Pressing Approve changes nothing on its own. Only your agent's save makes the change, and any edit to it needs a new approval. The approver must have connected their Slack account on the Slack card. Only the Slack account the message went to can approve it. If your business asks administrators for a code from an authenticator app, approve in Claude instead, since Slack can't give the code. Slack keeps the message, so it keeps a copy of the change.
