<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Ask in Slack

<!-- Also called: Slack; Slack app; ask in Slack; chat in Slack; Slack integration; mark Slack read; mark as read in Slack; unread Slack -->

You can ask your fabrik agent in Slack. Send the business's Slack app a direct message, and the answer comes to you alone, in that direct message. Mention the app in a channel, and the answer appears in a thread under your question, where everyone in the channel can read it.

Each answer reads fabrik as you, so it holds only what you can open in fabrik.

An answer in a channel holds less: only what you can open in the scopes open to channels. An administrator chooses those scopes on the Slack setup card, and General is the only one at first. A channel answer never reads your own calendar. When no scope is open to channels, the app answers in the thread that you should ask it in a direct message.

The same app can send you the results of your scheduled tasks. See [Alerts from scheduled tasks](32-alerts.md).

In Slack the agent only reads. It answers about your day or week from your calendar in fabrik, as [Calendar](25-calendar.md) explains. fabrik keeps no question and no answer. Slack keeps the messages, so an answer that quotes a record leaves a copy there.

## 1. Setting up the Slack app

Only an administrator sets up your business's own Slack app.

1. Ask Claude to set up Slack. Claude shows the Slack setup card, then makes the Slack app in Claude in Chrome from the card's manifest. You press Create and Install yourself, and Allow if Slack asks.
2. Open your app at api.slack.com/apps. The Bot User OAuth Token is under OAuth & Permissions, in OAuth Tokens. It starts xoxb-, and shows only once the app is installed. The Client ID, Client Secret and Signing Secret are under Basic Information, in App Credentials. Type the four keys on the Slack setup card. Type an Anthropic API key, then press Save. Type them on the card alone, never in the chat.
3. Connect your own Slack account, as section 2 says. Installing the app doesn't connect anyone, you included.
4. Ask each person to connect their own Slack account. No one can connect it for them.

Slack won't install or reinstall an app whose User Token Scopes hold more than openid and email. It says "Invalid permissions requested". Open the app at api.slack.com/apps, then its OAuth & Permissions page. Under User Token Scopes, remove every other scope, then install the app. Marking messages read still works.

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

## 3. Reading your unread Slack messages, and marking them read

Once your Slack account is connected, ask Claude "What's unread in my Slack?" Claude reads each conversation from where you last read it: the point Slack keeps for you, which the Slack app shows too. It reads public and private channels, direct messages and group direct messages, and leaves out archived ones. It shows each conversation with an unread message, newest first. A conversation you never opened is unread from its start. Claude leaves out replies in threads, and notices that someone joined or left.

Claude shows the newest 100 unread messages in each conversation. When more are waiting, it says so. When Slack gives no read point for a conversation, Claude names it and leaves it out.

Claude lists your conversations and reads their messages with Slack's own connector, so add that too, in Settings, then Connectors. Sign in to your business's workspace there. If Claude says Slack can't find any of your conversations, the connector is signed in to another workspace. Connect it to your business's workspace, and open a new conversation.

Then say "Mark them read". Claude marks each conversation it showed you read, up to the newest message it showed. It leaves out a conversation with older unread messages it didn't show, since marking it would mark those read too. Name a conversation to mark that one alone, such as "Mark the sales channel read". If you ask before Claude has shown you anything, it says so, and offers to read you your unread messages first.

Claude marks them read as you, for you alone, in the Slack app as well. Slack marks a message read together with every earlier message in the same conversation. It can't mark one message read and leave earlier ones unread, and it can't mark replies in a thread. It never makes a message you've read unread again.

Allow it once:

1. In Claude, say "Let fabrik mark my Slack messages read".
2. On the Slack card, press Let fabrik mark messages read. Slack's page opens in your browser.
3. Press Allow.
4. Go back to Claude and say "Done".

That link works once, for 10 minutes.

If you allowed it before fabrik read unread messages, allow it once more. Until then Claude can't read where you last read, or mark your messages read. The Slack card says so, and shows Let fabrik mark messages read.

Your administrator doesn't need to change the Slack app for this. Your own approval asks Slack for the permissions.

Press Stop marking read on the Slack card to take the permission back. Disconnect and Turn off take it back too.
