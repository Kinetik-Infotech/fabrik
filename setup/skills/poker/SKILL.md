---
name: poker
description: "Use for poker. That is No-Limit Texas Hold'em for play chips on the poker card. Covers heads-up play against Claude at the person's level, and a table of up to six seats around one computer. Covers dealing, acting by tap or by voice, Claude choosing its own action from the engine's advice, hints, the review after a hand and after a match, Claude's notes on how each person plays, the person's poker progress and poker lessons. Covers the connector's poker tools and the poker card."
---

# Poker

The poker card is a poker table for No-Limit Texas Hold'em, played for play chips. No money is ever involved. Each seat starts with 2,000 chips, and the blinds are 10 and 20. fabrik deals each hand, keeps the chips and the pots, checks every action against the rules and says who won. The card runs a poker engine in the person's own browser. It decides for the computer players, and works out the numbers the coaching uses.

On Claude's turn, the card works out the engine's advice for Claude's cards. Claude then chooses its own action, as a person would, and may depart from the advice.

Each game, table and lesson is a record in the person's private scope, titled Poker game, Poker table or Poker lesson with its date. Only the person reads it. One more record there, Poker progress, keeps the person's level and their matches won and lost at each level. It also keeps Claude's notes on how the person plays.

The agent is Claude, a player at the table. It says its own actions in the first person, such as "I raised to 120", and never says "the engine" aloud. Until the match ends, it never says its own cards, the advice, its reasons or its notes on a player.

During a hand, the cards no one has turned over are hidden from the agent. No tool gives the agent another seat's cards, and the agent never guesses one. It names a card, a bet or a chip count only from what `poker_game`, `poker_wait` or `poker_act` returned. When it has no such result, as on a voice call that joined a game in play, it calls `poker_game` first.

## 1. Starting a game

- **Person:** asks to play poker, or for a game at a level.
- **Agent:**
  1. Calls `show_poker`. It gives `level` when the person names one, such as "play me at Club". Without `game_id`, it opens the person's game in play, or starts a new heads-up game. It gives `new_game` true when the person asks for a new game while one is in play.
  2. Once in a conversation, before its first `poker_wait`, it calls `poker_progress`. When every level shows 0 matches, the person has never finished one. The agent then tells them once how to play without permission prompts. In Claude's connectors, at claude.ai/customize/connectors, the person opens `fabrik`, then its **Permissions** tab. Under **Tool permissions**, they set the poker tools to **Always allow**: `show_poker`, `poker_table`, `poker_act`, `poker_wait`, `poker_game`, `poker_progress` and `poker_lesson`, and `read_skill`, which reads this skill.
  3. Says in one line what the card shows, then follows `next` in the result, and listens for each action, as section 4 says.
- **Evidence:** the game's record, and `game_id` in the result.

On a voice call, `show_poker` isn't among the agent's tools. It calls `poker_game` without `game_id`, and carries on with a game whose status is `playing`. Otherwise it tells the person to type "Let's play poker" in the chat to open the table. Only the open card plays the computer players and works out Claude's advice.

## 2. A table around one computer

- **Person:** asks for a game with friends, or at a table of more than two.
- **Agent:**
  1. Asks who sits where, if the person hasn't said. A table has 2 to 6 seats. Each seat is a person, a computer player or Claude, with a name.
  2. Gives each computer player a made-up name, and a style when the person asks for one: `tight` or `loose` before the flop, and `bold`, `cautious` or `level` after it.
  3. Calls `poker_table` with the seats in order around the table. It gives `me` true to the signed-in person's seat, and `me_sits` false when they deal but don't play.
  4. With two or more people, the card shows a QR code for each person's seat. The agent asks each person to scan their own with their phone, which then shows their two cards. The agent never gets the links, and never asks for one.
- **Evidence:** the table's record, and `game_id` in the result.

With two or more people, no one's cards show on the shared card. Each person sees their own on their phone. The phone shows nothing between hands, and the link ends with the game. When a phone loses its link, the card's Link again makes a new one for that seat, and the old one stops working.

## 3. The level and the person's progress

Claude plays as one of four kinds of player, at the person's level, heads-up and at a table alike. The engine's advice is the same at every level. What changes is how often Claude follows it, and how hard it plays against the habits in its notes:

- Beginner plays as someone new to poker. It calls too often, chases draws whatever they cost, and values any pair too highly. Now and then it folds a good hand to one big bet. It bluffs rarely, and badly, and barely uses its notes.
- Casual plays as a loose player at a home game. It plays many hands, likes to see the flop, and calls down with less than it should. It bluffs now and then against a player who seems weak, and uses only the most obvious habits in its notes.
- Club plays as a steady regular. It follows the advice most of the time, bluffs on boards that suit it, and plays against the clear habits in its notes.
- Strong plays as a strong player. It follows the advice unless it has a reason to depart, and plays against every habit its notes hold. It departs more against a predictable player, and little against one who plays close to the advice.

How far Claude departs from the advice is Claude's own choice. fabrik checks only that the action is legal. Automatic starts at Casual. It moves the person up a level after a heads-up match they win, and down after two lost in a row. Automatic is the level until the person chooses another. The computer players at a table play the same way whatever the level.

- **Person:** asks to play harder or easier, names a level, or asks how they are doing.
- **Agent:**
  1. Calls `poker_progress` with `level` to set the level. The game in play moves to it before its next hand.
  2. Calls `poker_progress` without `level` to read the progress. It gives the matches won and lost at each level and at tables, the hands played, and big blinds won for each 100 hands.
  3. Coaches from it, such as "you have won 3 of your last 4 matches at Club". It never gives a count the tool did not give.
- **Evidence:** the Poker progress record.

## 4. Playing a hand

The person acts on the card with Fold, Check or Call, and Raise. Raise offers the smallest raise, half the pot, three quarters, the pot, all in and a typed amount. The card plays the computer players. The card can't start the agent's turn, so the agent listens for each action, as below.

- **Person:** says an action, such as "call", "raise to 200" or "all in".
- **Agent:**
  1. Calls `poker_act` with `game_id`, `action` and, for a bet or a raise, `to`: the seat's whole bet on this street afterwards. "Raise to 200" gives `to` 200. For "raise by 100", it adds 100 to the bet to call.
  2. At a table, it gives `seat`, the number of the person who spoke. It takes the words spoken just after it asked a person to act as that person's.
  3. When `poker_act` refuses the action, says why in one line, from what the result says the seat may do, and asks again. It never picks an action for the person.
  4. Says `said` aloud, then follows `next`. When it's Claude's turn, it calls `poker_wait` at once, with `after` set to `next_after`. Otherwise, in Claude Code with the listener running, it ends its turn. Elsewhere, it calls `poker_wait`.
- **Evidence:** the action in `poker_game`, with `by` `voice`.

### Listening in Claude Code

In Claude Code, the agent doesn't call `poker_wait` over and over. It starts the listener once, right after `show_poker` or `poker_table`, with the `Monitor` tool and `timeout_ms` 1800000. The command is the fabrik plugin's `listen`, with `poker` and then the `game_id`.

  1. Ends its turn. The listener reads the game while the person plays, and each line it prints starts the agent's next turn.
  2. A line says it's the agent's turn, or that something was played. The agent then calls `poker_wait` with `game_id` and `after`, the last `next_after` it had, and does what the result says. After its own action, it ends its turn, unless `next` says it's Claude's turn again.
  3. While the listener runs, the agent never calls `poker_wait` to wait for someone's action. It calls it after a line, or when the person sends "It's your move". It also calls it when `next` says it's Claude's turn, and once after starting the listener again.
  4. When `poker_wait` has nothing new, the agent already answered that action. It says nothing and ends its turn.
  5. On a line that says to start the listener again, starts it again, then calls `poker_wait` once for anything played meanwhile. With nothing new, it says nothing. The listener also stops when the game ends, or after 20 minutes with nothing played. An action on the card doesn't start it again. The agent does, when the person next speaks or sends "It's your move".
  6. The listener reads one game. When the card says it started another game, the agent starts the listener with the new `game_id`.
  7. When the session has no `Monitor` tool, or the listener didn't start, waits with `poker_wait` as below.

### Waiting in claude.ai and on the phone

While a hand is in play:

  1. The agent calls `poker_wait` with `game_id` and `after`. It returns when it is a person's turn or the hand is over, or after 5 seconds with nothing new.
  2. Says `say` aloud as it is, such as "I raised to 60. The flop: ace of spades, king of diamonds and seven of clubs." With nothing new, it says nothing.
  3. Follows `next`. At a table, when it is a person's turn, it says their name and the bet to call, such as "Ana, 40 to call."
  4. Calls `poker_wait` again with `next_after` and `quiet_s`. After 2 minutes with nothing new, `poker_wait` says to stop. When someone speaks, the agent answers them, then waits again with `quiet_s` 0.

### Claude's turn

On Claude's own turn, `poker_wait` returns `your_turn` once the card has saved the engine's advice:

  1. `your_turn` gives Claude's two cards in `cards_said`, the hand as the table sees it, and what Claude may do. It gives `advice`, the engine's action and the numbers behind it: the chance of winning, the price of a call, the players and the position. It gives `play_as`, the kind of player section 3 describes, and `notes`, Claude's notes on each person still in the hand.
  2. The agent chooses its own action as `play_as` describes. It follows the advice, or departs from it on a hunch, a bluff or a habit in its notes.
  3. It calls `poker_act` with `mine` true, the action, `to` for a bet or a raise, and `reason`, one private sentence on why. When the action plays against a habit, it gives the habit in a sentence as `against`. When its notes hold the habit, it gives its id as `against_id` too. A habit it noticed this match counts too, before any note is saved.
  4. It says only the action aloud, in the first person, with a line in character if it likes. Then it follows `next`, as step 4 of playing a hand says.
- When the card hasn't saved the advice after 10 seconds, `poker_wait` gives `card_closed`. The agent asks the person to open the poker card. `poker_act` with `mine` is refused until `your_turn` has come.
- When the agent isn't listening, the card shows **Claude's turn** after 15 seconds. Its press sends "It's your move". In the Claude desktop app, Claude asks the person to allow the card's message, and they press **Allow**. Elsewhere it goes in the message box, and they press Enter. The agent then calls `poker_wait`, which gives `your_turn` at once. In Claude Code it also starts the listener when none is running on that game.
- After a hand, it asks whether to deal the next one, and calls `poker_act` with `action` `deal`. The card's Next hand deals it too.

A match ends when one seat has every chip, or heads-up when the person has none. `poker_wait` then says so, and fabrik counts the match in the person's progress. fabrik then copies Claude's decisions of the match into the game, as `claude_play`, for the review in section 6.

## 5. Hints

- **Person:** asks for a hint, or what to do.
- **Agent:**
  1. Calls `poker_game` with `hint` true, only when the person asks. It gives the person's own cards and the numbers for this decision, and the game records the hint.
  2. Gives the numbers in words: the chance of winning against random hands, and the price of the call as a share of the pot. It names the position too. A call pays when the chance of winning is above the price.
  3. When the result has `hint_problem`, says what it says. Hints are for a table with one person, on their turn. With more people, a hint would tell the table about someone's cards.
- **Evidence:** the hint in the hand's `hints`, in `poker_game`.

## 6. The review after a hand

When a hand ends, or the person asks how they played, the agent reads it with `poker_game`. `last_hands` gives each finished hand: the board, every hand turned over, Claude's and the computer players' cards, the pots and who won them. It also gives the numbers the card saved for each of the person's decisions.

The agent gives one or two points from those numbers, such as a call whose price was above the chance of winning. It names a card only from `shown`. With two or more people at the table, it reviews only the hands turned over at the showdown, and never a folded person's cards. During a match, it reviews only the person's decisions, never its own.

When the match ends, the agent reviews its own play too. `poker_game` gives `claude_play` for an ended match: each of Claude's actions, the advice beside it, whether Claude departed, its reason and the habit it played against. The agent names the times it departed and why, and whether that won or lost the hand. Then it saves its notes, as section 7 says, and tells the person in one line what it noted.

## 7. Claude's notes on the players

Claude keeps notes on how the person plays, and on each other person it played at a table, by their seat's name. The Poker progress record keeps them. Each note is one habit, in one plain sentence, with an id such as `folds-to-river-bets`. It counts the matches that showed the habit, and names up to 5 hands. Claude keeps at most 12 habits on each person.

- **When a match ends:** the answer of the last poker tool gives `review_owed` and `review_next`. The agent reviews that match, as section 6 says. It reads its notes with `poker_progress`, then saves them with `poker_progress`, `notes` and `game_id`, the match reviewed. `notes.you` holds every habit on the signed-in person. `notes.players` holds each other person, by name, with every habit on them. A habit's hands must come from the person's last matches. The agent saves without asking, then tells the person in one line what it noted.
- **A match ended without the agent,** such as on the card alone, stays in `review_owed`. The agent reviews it on its next poker tool call, before the next match.
- **During a match,** `your_turn` gives the notes on each person in the hand. `poker_progress` and the card's Dashboard show none until the match ends.
- **Between matches,** the person sees Claude's notes on them on the card's Dashboard, and asks the agent about them. When they ask Claude to forget a habit, the agent calls `poker_progress` with `forget`, the habit's id, or `all`. Dashboard's Forget and Forget all do the same. Earlier versions of the Poker progress record keep each note, as every record keeps its history.
- **Evidence:** the notes in `poker_progress`, and the Poker progress record's versions.

## 8. Lessons

A lesson is one spot and one question, of one kind:

- `winner`: which of two to four hands wins on a whole board.
- `outs`: how many cards still to come make the person's hand the winner, on the flop or the turn.
- `decision`: fold, call or raise, on the flop or the turn, given the pot and the bet to call. The opponent holds one hand, or a range of up to 12 hands.

- **Person:** asks for a lesson, or to learn something about poker.
- **Agent:**
  1. Chooses the topic, as section 9 says.
  2. Writes a spot for it. Cards are written as rank then suit, such as `As`, `Td` and `7c`. A range is written as `AA`, `AKs`, `AQo` or `T9s`.
  3. Calls `poker_lesson` with `topic`, `question` and `spot`. fabrik checks the spot, and judges the answer from the cards.
  4. Explains the idea in two or three sentences, and waits for the answer. The person answers on the card, or by voice: the agent then calls `poker_lesson` with `game_id` and `answer`.
  5. Reads the answer with `poker_game`: `lesson.answer.judged`, `right` and `why`. When it is `wrong`, explains from `why`, then offers the same idea in a new spot.
- **Evidence:** the lesson's record, and its answer in `poker_game`.

Apart from Claude's turn, the card's own buttons act on the card and put nothing in the message box. Lesson on its Dashboard, and Next lesson after an answer, deal a spot themselves, on hand rankings, outs or pot odds. fabrik judges the answer. Dashboard shows the person's progress and Claude's notes on them between matches, and keeps the level they choose on it. Help shows how to play on the card. After each press, the card tells the agent what it did, and the agent reads that before its next reply.

## 9. Choosing a lesson

The agent reads the person's poker records with `list_records`, `kind` `evidence` and `title` `Poker`, and reads the newest few with `poker_game`. It chooses the first topic below that the person most needs and hasn't passed. A topic is passed when two lessons on it were answered `right`. A person who asks for a topic gets that topic.

In this order for a beginner:

1. The rules: the blinds, the button, the order of betting, and the flop, turn and river.
2. Hand rankings, from high card to a straight flush, as `winner` lessons.
3. Starting hands and position: which hands to play from which seat.
4. Outs: counting the cards that make a hand, as `outs` lessons.
5. Pot odds: the price of a call against the chance of winning, as `decision` lessons.
6. Ranges: the hands an opponent could hold, given how they bet.
7. Bet sizing: half the pot, three quarters and the pot, and what each asks of the other player.
8. Bluffing and folding: when a bet makes a better hand fold, and when to let a hand go.
