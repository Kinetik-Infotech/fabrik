<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Calendar

<!-- Also called: calendar; my calendar; events; meetings; diary; shared calendar; calendar feed; subscribe to a calendar; ics; coming up; upcoming events; event reminders; next meeting; booking page; book a call; appointments; online booking; scheduling page -->

fabrik stores your calendar. Ask Claude what's on today, when you're free this week, or to add, move or cancel an event. The fabrik app in Slack answers from the same calendar.

## 1. Your calendar and shared calendars

You have a calendar of your own, named My calendar, which only you can read. A shared calendar belongs to a scope. You read it when you read that scope, and you change its events when you may edit in that scope.

The first time you ask about your calendar, fabrik imports the calendars you copied through a connector, such as Google Calendar, into My calendar. Opening the Dashboard or the calendar card does the same. Claude, or the card, tells you how many events came in. After that, fabrik's calendar is the one Claude reads.

To make a shared calendar, ask Claude, such as "Make a shared calendar called Shop rota in the Team scope". Claude shows it first and makes it once you approve.

To see a day, a week or a month, say "Show my calendar". Each calendar has its own colour on the calendar card. Press Month to see the month as a calendar, then press a day to list its events.

The Dashboard shows the month too, above your tasks. Press a day to see its events, and an event to see its details. Press Calendar to open the calendar card, where you can change or cancel an event.

## 2. Adding and changing events

Ask Claude in your own words, such as "Add Dentist on Friday from 10:00 to 10:30". Claude shows the event as it would be saved, with its day, time and calendar. Claude saves it once you approve.

To change or cancel an event, ask the same way: "Move the dentist to 11:00", or "Cancel the dentist". On the calendar card, open an event and press Change or Cancel it. The card puts the request in your message box, and you press Enter to send it.

fabrik keeps each event's earlier versions, and the audit log shows who changed it and when.

## 3. Repeating events

Ask for an event that repeats, such as "Team call every Monday at 9:00". You can leave out one time, such as "except 22 December", or end it on a date.

To change one time, name it, such as "Move next Monday's team call to 10:00". To change every time, say so. A time you changed on its own before keeps its own title, place and notes. To stop the event repeating, cancel the whole series.

## 4. Inviting people

Name the people to invite when you add the event, with their email addresses. Claude drafts the invitation as an email from your fabrik mailbox, and sends it once you approve. Each person's calendar shows the invitation with Accept and Decline. You need a fabrik mailbox that sends email, as [Email](10-email.md) explains.

When someone answers, fabrik marks them as accepted, declined or maybe. It marks an answer only when your mail server says the reply passed DMARC for the guest's own domain. DMARC is the check that an email really comes from its sender's domain. Any other answer stays in the mailbox for you to read. Ask Claude who is coming.

When you change or cancel the event, ask Claude to send the change to the people invited. When you move an event to another time, fabrik asks each guest again, and their earlier answers are cleared.

## 5. Seeing the calendar in Google, Apple or Outlook

Google Calendar, Apple Calendar and Outlook can show a fabrik calendar beside their own.

1. Say "Show my calendar".
2. Under the calendar, press Turn feed on. The card shows the calendar's address once.
3. Copy the address.
4. In Google Calendar, press + next to Other calendars, then From URL. In Apple Calendar, choose File, then New Calendar Subscription. In Outlook, choose Add calendar, then Subscribe from web.
5. Paste the address and add the calendar.

These calendars only show fabrik's events. Make changes in fabrik. Each one reads the address every few hours, so a change can take that long to show there.

Anyone who has the address can see the calendar, so keep it private. Press Turn feed off to stop it working. Turning the feed on again gives a new address.

A feed gives events from the last 400 days onwards. A very large calendar's feed gives its repeating events, then the events nearest today, and leaves the rest out.

## 6. Importing a calendar

To bring in a calendar copied through a connector, ask Claude, such as "Import my work calendar". To bring in a file ending .ics, which most calendars export, add it to the chat and ask Claude to import it. Claude says how many events it would add and replace, and imports them once you approve.

An event imported again replaces the earlier copy only when it is newer. A calendar feed your administrator adds, as [Connected systems](22-connected-systems.md) explains, comes into a shared calendar of its own, and stays current on its own. You can't change that calendar's events in fabrik while the feed is kept. Change them in the calendar the feed comes from, and fabrik copies the change.

## 7. Events coming up

In Claude Code, fabrik shows you an event in the hour before it starts. Send Claude any message, and a card named Coming up appears before the answer. It gives the event's time, place and people.

Each event has buttons. A button puts a request in your message box, and nothing happens until you send it.

- **Prepare me** asks for a short brief on the event and the people coming.
- **Move it** asks Claude to change the time. It shows on events you can change.
- **Draft a message** asks for a message to the other people in the event.

You see each event once, or again if its start time changes. The card leaves out all-day events, cancelled events and events you declined.

The card needs a message from you. If you send none in that hour, the event passes without a card. An event copied from another calendar is only as current as its last copy, so check the time there if it may have moved.

## 8. A page where people book a time

fabrik can put up a booking page in your brand. A visitor picks one or more open times, gives their name and email address once, and presses Book. The bookings are in your fabrik calendar straight away, and those times are no longer offered.

You need to be an administrator. To make one, ask Claude, such as "Make a booking page for a 30-minute intro call, weekdays from 10:00 to 16:00". Claude asks which calendar the bookings go into, and which other calendars to check. It shows you the page's settings, and saves them once you approve. The page stays off until you approve turning it on.

The page needs two Turnstile keys, the same ones the website chat uses. [Website chat](17-website-chat.md) explains how to get them. Claude then asks which address the page goes on, such as book.example.com on your own domain. It puts the page up there, on your Cloudflare account, and your website stays as it is. Add that address to your Turnstile widget, as Claude shows you, or the page takes no bookings.

Visitors see your open times only. They never see your events. You choose the days and hours, how long a booking lasts and the gap around each event. You also choose how much notice you need, and how far ahead people can book.

- The page checks only the calendars you name, as fabrik holds them. An event you add in another app closes its time only once fabrik has copied it. Add that calendar's feed so fabrik keeps it current.
- The page confirms the time, and gives the visitor a file to add it to their own calendar. It sends no email until you turn confirmations on.
- To book the same time each week, a visitor picks it, ticks Repeat and presses Add. They choose how many weeks apart and how many times, up to 10 in all. The page names any date that isn't open and leaves it out.
- When someone else has just taken one of the times, nothing is booked. The page names that time and keeps the others, so the visitor can choose again.
- One email address can book 10 times in 24 hours, and a page takes 50 bookings in 24 hours.
- A visitor can't change or cancel a booking on the page. They contact you, and you ask Claude to move or cancel the event.
- Your business keeps the name, email address and note each visitor gives, so your website's privacy notice should say so.

To have fabrik email each visitor, ask Claude to send booking confirmations, and name the mailbox to send from. That mailbox needs sending set up, as [Email](10-email.md) explains. You can also give Claude the link to your video call. fabrik then sends two emails straight after someone books, however many times they booked:

- The visitor gets the time in their own time zone, the place, the video link and a calendar invitation. An email about several times lists them all, with a calendar file for each. Only this email gives the link, never the page.
- Your mailbox gets the visitor's name, email address, note and time.

You approve this once, for the page. fabrik then emails anyone who books, without asking you about each one. The visitor's email never repeats the name or note they typed. When an email doesn't go, the booking stays in your calendar and fabrik adds a task for you. fabrik sends nothing when you move or cancel a booking, so ask Claude to draft that email.

To stop taking bookings, ask Claude to turn the page off. Bookings already made stay in your calendar.
