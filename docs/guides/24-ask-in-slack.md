<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Ask in Slack

<!-- Also called: Slack; Slack app; ask in Slack; chat in Slack; Slack integration -->

You can ask your fabrik agent in Slack. Send the business's Slack app a direct message, and the answer comes to you alone, in that direct message. Mention the app in a channel, and the answer appears in a thread under your question, where everyone in the channel can read it.

Each answer reads fabrik as you, so it holds only what you can open in fabrik.

An answer in a channel holds less: only what you can open in the scopes open to channels. An administrator chooses those scopes on the Slack setup card, and General is the only one at first. A channel answer never reads your own calendar. When no scope is open to channels, the app answers in the thread that you should ask it in a direct message.

In Slack the agent only reads. It answers about your day or week from your calendar in fabrik, as guide 25 says. fabrik keeps no question and no answer. Slack keeps the messages, so an answer that quotes a record leaves a copy there.

## 1. Setting up the Slack app

Only an administrator sets up your business's own Slack app.

1. Ask Claude to set up Slack. Claude shows the Slack setup card, then makes the Slack app in Claude in Chrome from the card's manifest. You approve installing it in your workspace.
2. Open your app at api.slack.com/apps. The Bot User OAuth Token is under OAuth & Permissions, in OAuth Tokens. It starts xoxb-, and shows only once the app is installed. The Client ID, Client Secret and Signing Secret are under Basic Information, in App Credentials. Type the four keys on the Slack setup card. Type an Anthropic API key, then press Save. Type them on the card alone, never in the chat.
3. Connect your own Slack account, as section 2 says. Installing the app doesn't connect anyone, you included.
4. Ask each person to connect their own Slack account. No one can connect it for them.

Under the keys, the card lists every scope that isn't private, under Scopes open to channels. Tick each scope a channel answer may read, then press Save the scopes. Everyone in a channel reads its answers, guests included, so tick only scopes that every member of your channels may see. A private scope is never listed.

Anthropic charges that API key for every answer in Slack. Turn off on the card removes the keys, and the app stops answering.

## 2. Connecting your Slack account

Each person connects their own Slack account once. Until you do, the app doesn't answer your questions.

1. In Claude, say "Connect my Slack".
2. On the Slack card, press Connect. Slack's sign-in page opens in your browser.
3. Choose your business's workspace, at the top right of the page.
4. Press Allow.
5. The page says your Slack account is connected. Go back to Claude and say "Done".
6. To check, open the app in Slack, under Apps in the sidebar. Send it a direct message, such as "What's on my task list?"

The Connect link works once, for 10 minutes. If it has run out, ask Claude for the Slack card again.

fabrik connects your account only when your Slack email is the email you sign in to fabrik with. If they differ, ask your administrator to change one of them, then press Connect again.

Until you connect, the app answers "You aren't connected yet. In Claude, ask for the Slack card and press Connect." Press Disconnect on the Slack card to stop its answers.

