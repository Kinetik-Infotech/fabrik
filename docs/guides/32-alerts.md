<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Alerts from scheduled tasks

<!-- Also called: alert me; alerts; notify me; notifications; send my scheduled task to Slack; scheduled task results; post to a Slack channel -->

A scheduled task in Claude leaves its result in the session it opened, so you have to go and look for it. fabrik can send the result to you in Slack, or to a channel your team reads.

For example, a task checks a product's changelog each morning. You say "Send my changelog check to me in Slack". From then on, each new entry reaches you in Slack with its link.

## Before you start

Your business needs its own Slack app in fabrik, which an administrator sets up once. To get alerts in your own direct messages, connect your Slack account too. [Ask in Slack](24-ask-in-slack.md) explains both.

## Setting an alert up

1. In Claude, say "Send my changelog check to me in Slack", or "Send it to our news channel". Name your own task and channel.
2. For a channel, open it in Slack and type `/invite` and the app's name. The app can't post in a channel until you add it.
3. Claude shows the alerts card, with the place the alerts will go. For a channel, press Open in Slack to check it's the right one. Press Approve. A test message arrives in Slack.
4. Claude shows the new prompt for your scheduled task. It says what to send, and when to send nothing. Approve it.
5. Press Run now on the task once. When Claude asks about sending an alert, choose to always allow it. Otherwise a later run can stop and wait for you.

Anyone can approve their own direct message. Only an administrator can approve a channel. Everyone in the channel reads its alerts, guests included.

## What an alert holds

An alert has a title and up to 20 items, each with a title, a link and a short text. It holds 3,000 characters at most, and no files.

fabrik sends the same alert to the same place once an hour, and 30 alerts at most to one place in 24 hours. It keeps the time of each alert, never its text. Slack keeps the message.

## When an alert doesn't arrive

- **The task didn't run.** A task on your computer runs only while the computer is awake and the Claude app is open. A task in the cloud runs with your computer off.
- **The run stopped to ask you.** Open the task's last session. Choose to always allow the alert, then press Run now.
- **The app isn't in the channel.** Type `/invite` and the app's name in the channel.
- **You disconnected Slack.** Say "Connect my Slack" in Claude.
- **Slack didn't confirm it.** The alert may or may not have arrived. Look in Slack.
- **There was nothing to send.** The task's prompt says when it sends nothing.

The last message of the task's session says why an alert wasn't sent.

## Stopping alerts

Say "Where do my alerts go?" and press Remove beside a place. Nothing more is sent there, and fabrik deletes the times it kept for that place. The scheduled task still runs, so ask Claude to change it or turn it off.
