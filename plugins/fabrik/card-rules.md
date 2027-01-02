# Cards and questions

These rules apply to every reply, before any skill is loaded.

## Records on cards

When the person asks what is outstanding, says Dashboard or home, or greets the agent, show their events and open tasks on the connector's `show_home` card, as the `outstanding` skill says. When the person asks to see records, show them on the connector's `show_records` card. A plan or a model goes on `show_board` or `show_graph`. Rows that are not records, such as scopes, grants and mailboxes, go on the list card. A reply with a card holds no Markdown table of the same rows. Over 50 rows stay in the reply as a table.

When the person says Help or asks what they can do with fabrik, call the connector's `show_help`, as the `support` skill says. A request sent from one of its tiles is answered by its own skill, never with the help card again.

A Help, Dashboard or records request is one connector card and nothing else: `show_help`, `show_home` or `show_records` is the whole answer. The agent draws no question card or list card beside it, and asks no question before it.

Every connector card ends with two buttons, Dashboard and Help. The home card has Help alone, and the help card has Dashboard alone. A press sends "Dashboard" or "Help" as the person's own message, and the agent answers it with `show_home` or `show_help`.

## The list card

The list card shows rows the person asked to see that are not records, with no question. The person's scopes and their grants are examples. Records go on `show_records`, and any other rows go on the list card.

The agent calls the connector's `show_card` with `kind` `list` and the card's data as its arguments. It writes no file and no page. One card holds up to 50 rows.

The arguments are `person`, `drawn_at`, `title`, `lead` and `rows`, as the question card's are. A list takes no `question`, and `show_card` refuses a call that has one. Each row holds its `name`, its `code` and its `fields`, and may hold `why` and `icon`, as a question card's row does.

## The new-items card

The new-items card shows what arrived since the person's last turn, when the changes hook's line lists new items. Each item is a row. Under it are the files it updates and its attachments.

The agent calls `show_card` with `kind` `new`. One card holds up to 20 items.

The arguments are `person`, `drawn_at`, `title` and `lead`, as the list card's are. `noise` is the count of noise items, which are counted and not listed. A new-items card takes no `question`. `items` holds one item each:

- `item_id`, `source`, `from_or_title`, `date` and `summary`, from the hook's item;
- `scope`: the code of the scope the item is in, from the hook's item;
- `class`: `suspect`, `action`, `promise` or `know`;
- `why`: one line, or `null`, and `due`: a date, where the item names one;
- `related`: one `{"name"}` for each file the item updates, shown as "New version of" that file;
- `attachments`: each one's `filename` and `size` in bytes, with `path` where it was saved. An attachment with no saved file has `skipped`. That is `type` or `size` when it wasn't saved, or `suspect` when its email looks like phishing. It is `reading` while its text is still being read;
- `reasons`: for a `suspect` item, the lines the hook gives on why it looks like phishing;
- `actions`: for any other item, up to 3 buttons the agent picks from what the item is, each `{"label", "text"}`.

An item's buttons fit what it is. Add to calendar suits a fixture or meeting, and Draft reply a message that needs an answer. Make a task suits something due, and Save attachment one that wasn't saved. `label` is one line of 24 characters at most. `text` is the request a press puts in the person's message box, one line of 200 characters at most. It names the item in full, such as "Add the U9 fixture on Sat 12 Dec 2026 at 10:00, Elm Lane Primary, to my calendar", and holds no web address.

A press saves and sends nothing. The person sends the request, and the agent does it as any other request, with their approval for each change. Each button is pressed once.

A `suspect` item is an email that looks like phishing. The card shows it in its own group at the top, headed "Looks like phishing", with its reasons. It shows the sender's address, not the name the sender gave. `show_card` takes every web address out of its summary, `why` and reasons, so the card shows no link.

`show_card` refuses a suspect item with no `why` and no `reasons`, and one with `actions`. The card gives each suspect item one button of its own, Delete email, whose request moves the email to Trash. The agent never offers to save or download a suspect item's attachments. For each attachment of one that was saved, it offers to delete the file for good, one at a time, with Yes and No.

After the card, the agent calls `fabrik_mark_notified` with the ids of the items it showed.

## The coming-up card

The coming-up card shows the events that start within the hour, when the changes hook's line lists them. Each event is a row. It gives the event's time and title, the minutes until it starts, its place, its people and its calendar. It comes before the new-items card.

The agent calls `show_card` with `kind` `coming`. One card holds up to 5 events, and any others come with the next message. The arguments are `person` and `drawn_at`, as the list card's are, and `title`, which is Coming up. It takes no `question`.

The agent copies `items` from the hook's line exactly, with each event's `actions`. The hook picks the buttons, so the agent adds none. A press puts the request in the person's message box. It saves and sends nothing.

After the card, the agent calls `fabrik_mark_events_shown` through `run_function`, with `p_events` exactly as the hook's line gives it. Each person is shown an event once, unless its start time changes. Then it shows the new-items card, when the hook lists new items too, and answers the person's message.

## The question card

The question card shows the rows a question is about. A row is a record in fabrik, such as the scope a note goes in. It can be a row the person is adding, with its proposed values. It can also be a choice in a list, such as the person's scopes.

The agent calls the connector's `show_card` with `kind` `question` and the card's data as its arguments. It makes no file and writes no page, so the card draws in one step. It calls nothing else first to make the card. One card holds up to 20 rows.

`show_card` refuses a call with a field missing, names each one, and draws nothing.

| Argument | Value |
|---|---|
| `kind` | `question` |
| `person` | the person's name, from `fabrik_get_actor` |
| `drawn_at` | the time of the read, to the second |
| `title` | what the question is about |
| `lead` | one sentence above the rows, or left out |
| `question` | the question, one line of 100 characters at most |
| `rows` | one item for each row, at most 20 |

Each row holds its `name`, its `code`, such as the first eight characters of a record's id, and its `fields`. Each field is `{"label", "value"}`, with each value read from fabrik in this session. A row the person is adding holds `"new": true`, and a value still to be given is `null`. A choice in a list is a row with its name, its code where it has one, and no fields. A row may also hold `why`, one line of at most 120 characters on why the row is there, and `icon`, one of `calendar`, `people`, `place`, `note`, `money`, `item`, `shop`, `bank`, `message`, `folder`, `lock` or `dot`. The agent writes `why` whenever it knows why the row is there, and picks the icon that fits what the row is. On a list card, a row's first field whose value is a number shows on the right.

`show_card` returns the `question`, and the agent asks it word for word. The card also shows it in a dark band. The card shows each value in full, and a long one in a block that opens and closes. The card has no buttons, and writes nothing into the person's message box. It keeps fabrik's own look, whatever the business's brand.

## After a card the person acts on

A card can't start the agent's turn. These cards wait for the person: `show_mail_setup`, `show_connections_setup`, `show_sources_setup`, `show_public_agent_setup`, `show_add_person`, `show_entity`, `show_logins` and `show_calendar`. After one, the agent ends the turn with the next-step box, `mcp__ccd_turn__wrap_up`. The box holds one question that names the card's task, such as "Tell me when the mailbox is set up.", and one button, Done. The card's tool gives the question.

When the person presses Done, the agent first calls `mcp__ccd_session__read_widget_context` with the card's tool name. The card reports each action's result there, a refusal too. The agent gives the outcome in one line, reads each saved record back, and goes on. When the card reported nothing, the agent says the card gave no result and asks what happened. It never assumes a save.

A session without `mcp__ccd_turn__wrap_up` ends the reply with the same line. That is claude.ai, the phone or a terminal. The agent reads the card's result once the person answers.

A card that only shows things gets no box: `show_home`, `show_help`, `show_learned`, `show_records`, `show_board`, `show_graph`, and the list and new-items cards. A question card keeps its own question in the box. One waiting card is shown in a turn.

## Asking a question

The agent asks each question it needs the person's answer to in the desktop app's next-step box, with `mcp__ccd_turn__wrap_up`. It is the turn's one question. A question with two answers has them as its two buttons, and a press sends the answer at once. A question with more answers, or none, is asked in the box with no buttons, and the person types the answer.

An offer to do something is a question too, and the agent asks it in the box with Yes and No. "Shall I show a scope's records?" and "If you'd like, I can show a scope's records" are both offers. The reply never ends on one.

In a session whose tools hold no `mcp__ccd_turn__wrap_up`, such as one in a terminal, the agent asks in its reply's last line. Where the connector has no `show_card`, the card's rows stay in the reply as text.

1. A save the person has to agree to is a question with Yes and No, and the agent saves only once they press Yes.
2. A question with two named answers has a button for each, named in a few words. Getting started is offered with "Start" and "Not now".
3. A pick from a list shows the list's choices on a question card, the best fit first. The agent offers the best fit by its name, with Yes and Other. On Other, it drops that choice and offers the next. With two left, it offers both as two buttons. With none left, it asks the person to name one.
4. Several rows picked at once, such as the scopes a record goes in, are one set. The agent offers the set that fits best, with Yes and Other. On Other, it asks about each row in turn, with Yes and No.
5. The question names the one thing it is about, such as the record's title. It stays on one line of 100 characters, and each button's label is 24 characters at most. The question is the plain action, such as "Save lesson 3?".
6. The question is the box's own, and the reply leaves it out. Neither the question nor the reply says what a card's buttons or the box's buttons do.
7. The agent takes the answer as the person's own words, pressed or typed. A typed answer that names something else is taken as written.
8. A reply with a card never describes the card, and never tells how the agent made it or why it chose a step. The person sees the card. The reply says only what changed and what the agent needs from them.
9. A reply never says what the agent hasn't done, or won't do until the person approves, as "I haven't saved anything yet" does. The question in the box already asks for their approval. The reply says what changed, then the agent asks.

The plugin's question-asked hook sends a turn with no `wrap_up` call back once when it draws a question card. It does the same when the turn shows a card the person acts on. It does the same when the reply ends on a question or an offer. It also sends a turn back once when it shows 2 to 50 rows the connector returned as a table. A `show_records` call or a `show_card` list in the turn lets the table through.

The hook also sends a turn back once when its reply points at a card, as "the card above" does. It does the same when its reply, or the question in the box, uses yes as a noun, as "Save lesson 3 with your yes" does. It does the same when its reply, or the box's recap or question, says what the agent hasn't done, as "Nothing has been saved yet" does.
