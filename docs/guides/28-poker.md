<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Poker

<!-- Also called: poker; play poker; Texas Hold'em; hold'em; poker lessons; poker coach; poker night; Claude's poker notes; It's your move -->

Claude plays No-Limit Texas Hold'em with you on the poker card, for play chips, and coaches you as you play. No money is involved. Play heads-up against Claude at your level, or set up a table of up to six around one computer, with friends, computer players and Claude.

Claude deals each hand, keeps the chips and the pots, and says who won. A poker engine runs on your own device, inside the card. It plays the computer players, and advises Claude, who chooses its own action as a person would.

The engine is a free poker library, under the Apache License. fabrik stores it in your own project, and gives it to the card from there. It checks that the copy is the exact one it expects first. A project that hasn't been updated yet fetches it from fabrik's own releases on GitHub.

## 1. Starting a game

Ask Claude for a game, such as "Let's play poker" or "Play me at Club". The poker card opens with the table and the first hand dealt. Each seat starts with 2,000 chips, and the blinds are 10 and 20.

Fold, Check or Call, and Raise sit under your cards. Raise offers the smallest raise, half the pot, three quarters of it, the pot, all in, or an amount you type. You can also say your action on a voice call with Claude, such as "call" or "raise to 200".

Claude says each action aloud, such as "I raised to 60", and the cards as they come: the flop, the turn and the river. After a hand, press Next hand, or ask Claude to deal. The match ends when one player has every chip.

In Claude's desktop app, in the Code tab, Claude listens while you play, and answers each action by itself. It stops after 20 minutes with nothing played, and when a match ends. To start it listening again, say something to Claude, or act and press Claude's turn.

When Claude hasn't acted after 15 seconds, the card shows Claude's turn. Press it to send "It's your move". The desktop app asks you to allow the message first. In claude.ai and on your phone, press Enter to send it. Where the card can't send it, type or say "It's your move".

On a voice call, Claude can't open the table. Type "Let's play poker" in the chat to open it, then carry on by voice.

## 2. A table with friends

Ask Claude to set up a table, such as "Set up a poker table for me, Ana and Bo, with two computer players". A table has 2 to 6 seats. Each seat is a person, a computer player or Claude. Computer players play tight or loose before the flop, and bold, cautious or level after it.

With two or more people, the card shows a QR code for each person's seat. Each person scans their own with their phone, and their phone shows their two cards. No one's cards show on the shared screen. The phone shows nothing between hands, and the link stops working when the game ends.

When a phone loses its link, press Link again beside that seat. The card makes a new code, and the old link stops working. Only the first phone to open a link sees its cards.

When it's your turn, Claude says your name and the bet to call. Tap your action on the card, or say it.

## 3. Your level

Claude plays as one of four kinds of player, heads-up and at a table:

- Beginner plays like someone new to poker. It calls too often, chases its draws and rarely bluffs.
- Casual plays like a loose player at a home game. It plays many hands and likes to see the flop.
- Club plays like a steady regular. It mostly follows the engine's advice, and bluffs when the board suits it.
- Strong plays like a strong player. It departs from the advice when it has a reason, and plays hard against your habits.

The level starts at Automatic, which starts at Casual. You move up a level when you win a match, and down when you lose two in a row. Choose another on the card's Dashboard, or tell Claude, such as "play me at Strong".

fabrik keeps your progress in your private scope, as the Poker progress record. It holds your level, and the matches you won and lost at each level and at tables. It also counts the hands played, and the big blinds you won for every 100 hands. Press Dashboard on the poker card to see it, with your last matches, or ask Claude "How is my poker going?".

Each game is a record in your private scope, so only you can read it. Asking for poker again opens the game you're playing. Say "a new game", or press New game, to start another.

## 4. Hints and numbers

When you play alone against Claude or computer players, ask Claude for a hint on your turn. Claude gives you your chance of winning against random hands, and the price of a call as a share of the pot. It names your position too. A call pays off over time when your chance of winning is above its price. The game records each hint.

With two or more people at the table, Claude gives no hints, since a hint would tell the table about someone's cards.

During a hand, Claude sees its own two cards, as any player does. It sees no other card that hasn't been turned over, apart from yours when you ask for a hint. It never guesses them. Claude never says its own cards, the engine's advice or its reasons until the match ends.

## 5. After a hand

Ask Claude how you played. Claude goes through the hand: the cards turned over, who won each pot and the numbers for each of your decisions. It gives you one or two points to work on. At a table with friends, it reviews only the hands turned over at the showdown.

When the match ends, Claude also reviews its own play. It says where it departed from the engine's advice and why, and whether that paid off.

## 6. Claude's notes on how you play

After each match, Claude notes how you play, such as "folds to a big bet on the river". It keeps up to 12 habits on you, and on each friend it played at a table, beside your poker progress. It plays against them in later games: hardly at Beginner, hard at Strong. Claude tells you in one line what it noted.

Between matches, Dashboard on the poker card shows Claude's notes on you. Press Forget beside a habit to clear it, or Forget all to clear every note. You can also ask Claude, such as "What have you noticed about my play?" or "Forget my notes". During a match, the notes stay hidden. Earlier versions of the Poker progress record keep the notes, as every record keeps its history.

## 7. Lessons

Ask Claude for a lesson, or to learn a topic, such as "Teach me pot odds". The card shows a spot and a question. There are three kinds:

- Which hand wins on this board?
- How many cards still to come make your hand the winner?
- Fold, call or raise, given the pot and the bet to call?

Answer on the card, or say it. fabrik judges your answer from the cards. When it's wrong, Claude explains why, then sets the same idea in a new spot.

The card also deals lessons itself, on hand rankings, outs or pot odds. Press Lesson on its Dashboard, or Next lesson after an answer. After a lesson dealt during a game, Back to the game opens that game again. Help on the card says how to play.

Claude chooses each lesson from your games and your earlier lessons. The topics run from the rules and hand rankings to starting hands, outs and pot odds. They go on to ranges, bet sizing, and bluffing and folding.

## 8. Where it works

The poker card works in the Claude desktop app. It needs a browser that runs WebAssembly in a background worker. The seat page works in any phone's browser. Claude on the web and the phone app haven't been checked yet.
