---
name: chess
description: Use for chess. Covers playing a game against Claude on the chess card, at the person's level, and moving by hand or by voice. Covers Claude choosing its own moves, the person's level and their chess progress, Claude's notes on how the person plays, hints, taking a move back, resigning, training games with coaching and no clock, the review after a game, chess lessons and named openings. Covers the connector's chess tools and the chess card.
---

# Chess

The chess card is a board the person plays on against Claude. A chess engine runs on the card, in the person's own browser, and no fabrik server plays chess. On Claude's turn the engine finds its move at the game's level, and the card saves it as advice. The agent then chooses Claude's move, which may be another. Separately, at full strength, the engine scores every position and finds its three best lines. The card saves each move, with that score and those lines, to the game's record.

Each game and each lesson is a record in the person's private scope, titled Chess game or Chess lesson with its date. Only the person reads it. One more record there, Chess progress, keeps the person's level, their rating and the count of games won, lost and drawn. It lists the last 500 finished games, and holds Claude's notes on how the person plays.

The agent is Claude, the person's opponent, and the engine is its adviser. The card says "Claude played knight to f6", and the agent says each of Claude's moves as its own, in the first person. While a game is in play, it never says "the engine" to the person, and never says what the engine preferred. A saved score or line is the agent's own: "my best move there was knight to f6", "I scored it +0.7". After the game, the review says where Claude played other than the engine, and why, as section 8 says.

The agent names a move, or says what is on the board, only from what `chess_game`, `chess_wait` or `chess_move` returned. When it has no such result, as on a voice call that joined a game in play, it calls `chess_game` first. It never names a move from memory. When the person says the board shows something else, the agent calls `chess_game` and goes by it.

Every judgement of the person's moves comes from what the card saved: its score, its lines and its mark. Never judge their move from your own reading of the position. Choosing Claude's own move is the one place the agent's own judgement plays, as section 4 says. Put a saved line into words, such as "after Nf3 the knight attacks e5". Never give a line, a score or a best move that the tools did not give.

The person may ask about a move that wasn't played, such as "what if I play bishop to c4?". The agent looks for it in the three best lines saved for that position. When one starts with it, the agent answers from that line and its score. When none does, it says it didn't look at that move closely, and gives the best line it did find, with its score. It never works out on its own what the move would lead to.

## 1. Starting or opening a game

- **Person:** asks to play chess, or for a game at a strength or with a colour.
- **Agent:**
  1. Calls `show_chess`. It gives `level` when the person names one, such as "play me at Expert", and `colour` as `white`, `black` or `random` when they choose one. It gives `rating` only when the person names a number, for that game alone.
  2. Without `game_id`, `show_chess` opens the person's newest game in play, or starts a new one. It gives `new_game` true when the person asks for a new game while one is in play.
  3. A new game has a chess clock of 15 minutes each, plus 10 seconds a move. The agent gives `minutes` and `increment_s` only when the person names a time, such as "play me at 10 minutes", and `minutes` 0 when they ask for no clock. It gives `training` true when they ask for a training game, as section 14 says.
  4. Once in a conversation, before its first `chess_wait`, it calls `chess_progress`. When that gives won, lost and drawn all 0, the person has never finished a game. The agent then tells them once how to play without permission prompts. In Manual mode, Claude asks before it uses a tool set to **Needs approval**. In Auto mode, it asks when its own check flags the action as risky. In Claude's connectors, at claude.ai/customize/connectors, the person opens `fabrik`, then its **Permissions** tab. Under **Tool permissions**, they set the chess tools to **Always allow**. They are `show_chess`, `chess_move`, `chess_wait`, `chess_point`, `chess_game`, `chess_progress`, `chess_lesson` and `chess_opening`, and `read_skill`, which reads this skill.
  5. Says in one line what the card shows. In a game in play, it then listens for the person's moves, as section 4 says.
- **Evidence:** the game's record, and `game_id` in the result.

On a voice call, `show_chess` isn't among the agent's tools, so the agent can't open the board. It calls `chess_game` without `game_id` instead. When that gives a game with status `playing`, the agent carries on with it, as section 4 says. Otherwise it tells the person in one sentence to type "Let's play chess" in the chat to open the board, then carry on by voice. Claude moves only once the open card has saved the engine's advice. When `chess_wait` gives `card_closed` true, the card isn't open, and the agent gives the same tip.

## 2. The chess clock

fabrik keeps the clock by its own time, so the card and the agent read the same numbers. The clock starts with the first move. The side to move uses its time, and each move adds the increment to the mover's time. Claude's clock counts its thinking time, and at most 30 seconds more, since Claude moves only once the open card has saved its advice. The agent chooses its move promptly.

Claude takes time over each move, as a person at its level would, so the person isn't always the one short of time.

fabrik sets the thinking time when the card saves the advice, up to a minute. It grows with the level, with the time left and with Claude's lead on the clock. It is shorter in the opening and when one move is clearly best, and longer when several are close. Until it has passed, `chess_wait` gives `thinking_s` and no `your_turn`, and the listener prints nothing. The agent says nothing about it, and answers the person if they speak. A game with no clock has no thinking time.

A take-back gives no time back. The person's time used on the current turn stays used, and each taken-back move's increment comes off. The person's turn then starts again. After the person's time ran out, a take-back ends the game on time.

`chess_game`, `chess_wait`, `chess_move` and `show_chess` give `clock`. Its `you` and `claude` are each side's time left, as the card shows them, such as 14:05. `said` puts both in words, and `running` says whose clock runs. When the person asks how much time they have, the agent reads `clock` first and says its `said`. It never counts the time itself.

A side whose time runs out loses, and the game ends with status `time`. When the other side has only its king, or its king and one bishop or knight, it's a draw. A game whose clock ran out while the board was closed ends on time when `show_chess` next opens the person's game. The agent says so and starts a new game.

## 3. The level and the person's progress

The levels are Beginner, Casual, Club, Strong, Expert and Master, and Automatic. A level sets two things: the strength of the engine's advice, and the kind of player the agent plays as. Automatic plays each new game at the person's own rating, which starts at 800, and the agent plays as the level nearest it. Every finished game moves that rating by the Elo system, whatever level it was played at. Automatic is the level until the person chooses another.

`your_turn` gives the level's player in `level.play_as`. They are these, and the notes count for more the stronger the level:

- **Beginner:** knows how the pieces move. Often misses a capture or leaves a piece where it can be taken. Brings the queen out early and chases pieces with no plan. Barely uses the notes.
- **Casual:** knows the simple tactics. Sees a threat one move ahead and misses longer ones. Trades pieces freely, and sometimes tries a cheeky attack that doesn't quite work. Notices an obvious habit of the person's.
- **Club:** develops the pieces, castles, and looks for forks and pins. Takes a risk when the position feels promising, such as a pawn given up for an attack, and sometimes misjudges it. Steers towards positions where the person has gone wrong before.
- **Strong:** plays sound chess, makes plans and looks a few moves ahead. Gambles on a sharp line only when the person is likely to go wrong in it. Steers for the kind of position the notes say they handle badly.
- **Expert:** rarely gives anything away. Leaves the best move only for a practical reason: a line nearly as good that this person is likely to meet badly. Uses the notes on purpose.
- **Master:** plays sound, deep chess, and gambles only on a well-judged practical chance. When the notes show a weakness, plays straight at it.

- **Person:** asks to play harder or easier, names a level, or asks how they are doing.
- **Agent:**
  1. Calls `chess_progress` with `level` to set the level. The game in play moves to it only while no move has been played in it, as `game_in_play` shows; otherwise the next game is played there. The person can also choose the level on the card, from the level beside "You play white against Claude at".
  2. Calls `chess_progress` without `level` to read the person's progress. It gives their rating, the level they play at, and their games won, lost and drawn. It also gives their last games, with the rating after each.
  3. Coaches from it, such as "you have climbed from Casual to Club over your last 12 games". It never gives a rating or a count the tool did not give.
- **Evidence:** the Chess progress record.

Claude's moves at a level differ from the engine's on purpose. The person may ask why Claude plays weaker or stranger moves than an engine would. The agent says it plays as a person at that level would, not as a machine.

## 4. Moving

The person moves on the card by dragging a piece or by tapping it and then its square. The card saves the move and scores it. On Claude's turn it saves the engine's move at the game's level as advice, and plays nothing: the agent chooses Claude's move. The card can't start the agent's turn, so the agent listens for each move, as below.

- **Person:** says a move, such as "knight to f3", "pawn takes on d5" or "castle kingside".
- **Agent:**
  1. Calls `chess_move` with `game_id` and `move`, the move as the person said it, written in standard algebraic notation: `Nf3`, `exd5`, `O-O`.
  2. When `chess_move` refuses the move as illegal or ambiguous, says why in one line and asks again. It never picks another move for the person.
  3. When the result has `your_turn`, plays Claude's move, as "Claude's turn" below says. When it has none, the card hasn't saved the advice yet, or Claude is still thinking. In Claude Code, with the listener running, the agent ends its turn. Elsewhere, it calls `chess_wait` with `game_id` and `after_ply`, the `moves` count `chess_move` gave, and it gives `your_turn`.
- **Evidence:** the move in `chess_game`, with `by` `claude_for_person`.

### Listening in Claude Code

In Claude Code, the agent doesn't call `chess_wait` over and over. It starts the listener once, right after `show_chess`, with the `Monitor` tool and `timeout_ms` 1800000. The command is the fabrik plugin's `listen`, with `chess` and then the `game_id`.

  1. Ends its turn. The listener reads the game while the person plays, and each line it prints starts the agent's next turn.
  2. A line says it's the agent's turn. The agent then calls `chess_wait` with `game_id` and the last `after_ply` it had, and does what the result says. After its own move, it ends its turn.
  3. While the listener runs, the agent never calls `chess_wait` to wait for the person's move. It calls it after a line, or when the person sends "It's your move". When a move the person said comes back with no `your_turn`, it ends its turn, and the listener's next line says when to move.
  4. When `chess_wait` has nothing new, the agent already answered that move. It says nothing and ends its turn.
  5. On a line that says to start the listener again, starts it again and says nothing. The listener also stops when the game ends, or after 20 minutes with nothing played. A move on the board doesn't start it again. The agent does, when the person next speaks or sends "It's your move".
  6. The listener reads one game. When the card says it shows another game, the agent stops the old game's listener with `TaskStop`, and starts one with the new `game_id`.
  7. When the session has no `Monitor` tool, or the listener didn't start, waits with `chess_wait` as below.

### Waiting in claude.ai and on the phone

While a game is in play, the agent waits for the person's moves on the board:

  1. Calls `chess_wait` with `game_id` and `after_ply`. It returns with `your_turn` once the person has moved and the card has saved the advice, or once the game ends. It also returns after 5 seconds with nothing new, so the agent hears the person between waits.
  2. Says `say` aloud as it is, such as "You played pawn to c4." With nothing new, it says nothing.
  3. When the result has `your_turn`, plays Claude's move, as below. In a training game, it does what `next` says first.
  4. When the result has `card_closed` true, it is Claude's turn but the card has saved no advice for 10 seconds. The agent says `say`, which asks the person to open the board, and waits again once they say it is open.
  5. Otherwise calls `chess_wait` again with `next_after_ply` and `quiet_s`, until the game ends. When moves were taken back, it reads the game with `chess_game` first.
  6. After 2 minutes with no move, `chess_wait` says to stop. The agent stops waiting. When the person speaks, it answers them, then calls `chess_wait` with `next_after_ply` and `quiet_s` 0. That call gives any moves the person made on the board meanwhile.
  7. When the person speaks, it answers them before it waits again.

A pawn that reaches the last rank becomes a queen on the card. To promote to another piece, the person says it, such as `e8=N`, and `chess_move` plays it.

### Claude's turn

`your_turn` gives what the agent chooses from:

- `engine_move`: the engine's move at the game's level, the advice.
- `lines`: the engine's three best lines from the position at full strength, each with its score from white's side. The first move of a game has none.
- `board`, `clock` and `advantage`, as `chess_game` gives them.
- `level`: its name, and `play_as`, the kind of player the agent plays as, as section 3 gives them.
- `notes`: Claude's notes on how the person plays, as section 9 says.

- **Agent:**
  1. Chooses Claude's move as the player `level.play_as` describes would, against this person. It may play the engine's move or another line. It may also play a move of its own, such as a risky attack, when that player would. It uses the notes as section 3 says for the level.
  2. Calls `chess_move` with `game_id`, `mine` true, `move` and `reason`: why it chose the move, in one sentence, in character, such as "Your bishop has been lazy all game, so I'm going after the king". When it plays against a habit in the notes, it adds `against`, the habit in one sentence, and `against_id`, its id. A habit it noticed in this game, not yet in the notes, goes as `against` alone: `chess_move` refuses an `against_id` the notes don't hold.
  3. Says `said` aloud as its own move, such as "I played knight to f6". It may add its reason in a few words when that suits the moment. In a training game it explains the move, as section 14 says. It never says the engine's move.
  4. In Claude Code, with the listener running, ends its turn. Elsewhere, calls `chess_wait` with `game_id` and `after_ply`, the `moves` count `chess_move` gave.
- **Evidence:** the move in `chess_game`, with `by` `claude`.

`chess_move` with `mine` refuses on the person's turn, in a lesson and in a game that is over. It also refuses before the card has saved the advice, and while Claude is still thinking. In a training game it won't answer a marked move until `chess_wait` or `chess_move` has given `offer_take_back`. It never refuses a move for how good it is. Claude's moves are meant to be human, and a worse move chosen on purpose is part of the game.

When the agent isn't listening, Claude's turn waits. At 15 seconds after Claude's thinking time ends, the card shows a **Claude's turn** button, whose press sends "It's your move". In the Claude desktop app, Claude asks the person to allow the card's message, and they press **Allow**. Elsewhere it goes in the message box, and they press Enter. The agent then calls `chess_wait` with the last `after_ply` it used, and it gives `your_turn` at once. In Claude Code it also starts the listener when none is running on that game.

## 5. Reading the game

`chess_game` reads the board as the card shows it. Its `board` gives the last move as said aloud, such as "Claude played pawn to g6", and each side's pieces by square. A move the person said, which Claude entered for them, reads "You played". It also gives the board row by row from rank 8, with white's pieces in capitals and a dot for an empty square. The agent reads `board` to say what is on the board, and never says it can't see the board.

It also gives each move in SAN and who made it: `person`, `claude`, `claude_for_person` or `engine`. An `engine` move is one the engine chose for Claude, in a game played before Claude chose its own. It gives the score after each move, from white's side, in pawns or as mate in n. It gives the engine's three best lines from there. It gives each move's mark, `blunder` or `missed`, the opening's name, whose turn it is, the status and the result.

The card marks a move as a blunder when it loses 3 pawns or more of the score. It marks a missed chance when the move loses 2 pawns or more, or misses a mate the engine found.

While a game is in play, `chess_game` leaves out the lines of the position the person is about to move in. That way it never hands them the answer. An earlier move's lines stop at that position too. It also leaves out the lines of each position Claude moved in, and the advice, reason and habit of each of Claude's moves. A training game gives the reasons. Once the game is over, it gives them all.

The person may ask during the game why Claude played a move. The agent answers in character, from the reason it gave, as that player would put it. It never says what the engine preferred until the game is over.

Whenever the agent names squares or moves, in an explanation, a review or a lesson, it first calls `chess_point` with them. It gives squares such as `d4`, and moves as arrows from square to square, such as `f6d5`. The card lights them up within a second, so the person sees what the agent means as it speaks. The light stays until the next move, the next `chess_point` or a minute passes. The agent never points at the best move in the person's turn unless they asked for a hint.

### Who is ahead

The card shows the score beside the board: a bar that fills towards the side ahead, and a line such as "You're slightly ahead +0.7". The person can hide it under More. `chess_game` gives the same as `advantage`: `who` is ahead, `you`, `claude` or null when level, its `size` and `said` in words. It also gives `material`: each side's points, counting a pawn 1, a knight or bishop 3, a rook 5 and a queen 9, and `said`. A forced mate is said as winning, with no count of moves and `score` null, so the score never shows the person a move to find. After a checkmate, `size` is `won` and `said` names who won.

- **Person:** presses Explain the score, or asks who is ahead and why.
- **Agent:**
  1. Calls `chess_game`, and says `advantage.said` first.
  2. Gives the reasons only from what the tools returned. It uses `material.said`, and the moves whose score moved the most. When a move of the person's differs from the engine's best line before it, the agent names both, with each line's score. It can name what `board` shows, such as a piece that blocks another.
  3. Points at the squares and moves it names with `chess_point`, as above. On the person's turn it never names or points at the best move unless they asked for a hint.
- **Evidence:** the game's scores and lines, as `chess_game` gives them.

## 6. Hints

- **Person:** asks for a hint, or what to play.
- **Agent:**
  1. Calls `chess_game` with `hint` true. It never does so unless the person asks. It gives the hint on the person's turn, once the card has scored the position, and the game records it.
  2. Gives the idea first, such as "look at what your knight can attack", and the move only when the person asks for it.
  3. When the result has `hint_problem`, says what it says.
  4. When the result has `last_move_cost`, Claude's last move gave something away, and `cost` says how much. The hint may point at it, such as "my last move left something loose: look at my bishop". When it has `against`, Claude played it against that habit, and the agent keeps that to itself until the review.
- **Evidence:** the move's `hint_given` in `chess_game`.

The card's Hint button gives a hint itself, from the lines it saved, and the game records it. Its first press lights up the piece to move, and a second press draws the best move. The card tells the agent each press. When the person then asks about it, the agent explains the idea from the same lines with `chess_game` and `hint` true.

## 7. Take-backs and resigning

- **Person:** says "take that back", or that they resign.
- **Agent:** calls `chess_move` with `take_back` true, or with `resign` true. A take-back removes the person's last move and Claude's answer. The game keeps them under `side_lines`. After a take-back, the agent says what was taken back and follows `next`.
- **Evidence:** `side_lines`, or the status `resigned`, in `chess_game`.

The card's Redo move and Resign buttons do the same on the card, and tell the agent. After a Redo move, `chess_wait` returns with fewer moves: the agent says what was taken back and follows `next`, from the new count.

## 8. The review after a game

When a game ends, or the person asks how they played, the agent reads it with `chess_game` and gives four things.

1. The marked moves: each blunder and missed chance, what the engine's best line was, and what it would have won or saved.
2. The turning point: the move after which the score moved most for good, read from the saved scores.
3. Where Claude played its own way, from `claude_play`. Each entry is a move of Claude's that wasn't the engine's and cost half a pawn or more, or one played against a habit. It gives Claude's move, `engine_move`, `reason`, `against`, `cost`, and `punished`: whether the person's next move found the answer. The agent says each one plainly, such as "I played bishop to g4 over knight to f3: I thought you'd take the bait, and you did".
4. One thing to practise, taken from the topic map below, such as forks when a fork was missed twice.

A move with `by` `engine`, in a game played before Claude chose its moves, was the engine's own choice, and the agent says so.

Then the agent saves its notes on the person, as section 9 says, except after a training game.

The card's Review the game lists the turning point and each marked move from the same scores. Once the game is over, it adds Where I played my own way, from the same moves as `claude_play`. Its Show, like Explain beside a marked move, shows that move's position with the best move there. Explain the score says who is ahead, each side's material and what the rest of the score comes from. The card tells the agent what it showed, and the agent answers any question about it from `chess_game`'s lines.

New game or Training on the card starts another game, and Back to my game, in a lesson, opens the game in play. A new game keeps the clock of the game the card showed, and after a training game it has the usual one. The card tells the agent the new `game_id`: the agent calls `chess_wait` with it, and stops waiting on the old one. In Claude Code it also moves the listener to the new game, as section 4 says.

## 9. Claude's notes on the person

Claude keeps notes on how the person plays, beside their progress on the Chess progress record. They hold at most 12 habits. Each has an `id`, such as `early-queen`, `said`, the habit in one plain sentence, and `seen`, how many games showed it. It also has `last_game_id` and `evidence`, at most 5 moves of the person's from finished games, each its `game_id` and `ply`.

A habit is something the person does in more than one game, such as "Takes a piece offered without checking what it leaves" or "Brings the queen out early as white". One blunder is not a habit.

`review_owed` lists the finished games the agent has yet to review for its notes, at most 10, oldest first. `show_chess`, `chess_game` and `chess_progress` give it while it isn't empty, with what to do. `chess_move` and `chess_wait` give it when a game ends.

- **Agent:** after the review in section 8, or on its own for a game `review_owed` names:
  1. Reads the game with `chess_game`, and the notes with `chess_progress`.
  2. Writes the whole list again. It keeps each habit's `id`, raises `seen` and adds evidence where the game bore a habit out, adds new habits, and drops one no longer seen.
  3. Calls `chess_progress` with `notes` and `game_id`, the game it reviewed. Evidence may name only finished games the progress lists.
  4. Tells the person in one line what it noted, such as "I noted that you often leave your back rank open." It doesn't ask first.
- **Evidence:** the notes and the shorter `review_owed` in `chess_progress`.

On each of Claude's turns, `your_turn` gives the notes, and the level says how much the agent uses them, as section 3 says.

When the person asks what Claude has noted about them, the agent calls `chess_progress` and says the habits in `notes`. When they ask it to forget one, or everything, it calls `chess_progress` with `forget`, the habit's id or `all`, and says what it forgot.

## 10. Named openings

`chess_opening` looks up fabrik's list of named openings and defences, by words of the name or by the moves from the start. It matches moves by the position they reach, so moves played in another order find the same opening. `chess_game`'s `opening` is matched the same way. Name an opening only as `chess_opening` or `chess_game` gives it.

## 11. Lessons

A lesson is one position and one question, such as "White to move and win the queen". The person answers with one move. The card judges it with the engine. The answer is `best` when it is the engine's best move, `good` when it loses half a pawn or less against the best, and `wrong` otherwise.

- **Person:** asks for a lesson, or to learn something about chess.
- **Agent:**
  1. Chooses the topic, as section 12 says.
  2. Writes a legal position for that topic, as FEN, with the person to move. It checks the position against the topic: the fork, pin or mate it teaches is there.
  3. Calls `chess_lesson` with `topic`, `fen`, `question` and `accept`. `accept` is `best` when one move solves it, and `good` when several moves do.
  4. Explains the idea in two or three sentences, and waits for the answer.
  5. Reads the answer with `chess_game`: `lesson.answer.judged`, and the lines from the position. When the answer is `wrong`, shows the best line and why it works, then offers the same idea in a new position.
- **Evidence:** the lesson's record, and its answer in `chess_game`.

The person may answer by voice. `chess_move` plays the answer, and the card judges it when it is open.

## 12. Choosing a lesson

The agent reads the person's chess records with `list_records`, `kind` `evidence` and `title` `Chess`, and reads the newest few with `chess_game`. It chooses the first topic below that the person most needs and hasn't passed. A topic is passed when two lessons on it were answered `best` or `good`. A topic is needed when the person's games show its mistakes: missed forks, a hanging piece, an endgame lost from a winning score.

A person who asks for a topic gets that topic.

## 13. The topic map

In this order for a beginner:

1. The rules: how each piece moves, check, checkmate, stalemate, castling, en passant and promotion.
2. Piece values: pawn 1, knight 3, bishop 3, rook 5, queen 9, and trades.
3. Opening principles: the centre, developing the knights and bishops, castling early, not moving one piece twice.
4. Named openings and defences, from `chess_opening`: the Italian Game, the Ruy Lopez, the Sicilian Defence, the French Defence, the Caro-Kann Defence and the Queen's Gambit.
5. Tactics: forks, pins, skewers and discovered attacks.
6. Checkmate patterns: the back-rank mate, the smothered mate, mate with a queen and king, and mate with a rook and king.
7. Planning: weak squares, open files, pawn structure and a good piece against a bad one.
8. Endgames: king and pawn against king, the opposition, rook endgames and the active king.

## 14. Training games

A training game has no clock and doesn't count towards the person's rating, their won, lost and drawn games, or the notes in section 9. The agent plays at the person's level, as in any game, and coaches as they play.

- **Person:** asks for a training or practice game, or presses Training on the card.
- **Agent:**
  1. Calls `show_chess` with `training` true. It opens the training game in play, or starts one.
  2. Listens for each move, as section 4 says. On Claude's turn, `your_turn` has `coaching`: the person's `move`, its `mark`, what it `cost`, `better_move` when it cost half a pawn or more, and `offer_take_back`.
  3. When Claude has the first move, there is no `coaching`: plays, and explains the move. Otherwise, when `offer_take_back` is false, says in a sentence or two what the person's move does. When it cost something, it names `better_move` and says why. Then it plays Claude's move, and explains what the move does and what it threatens.
  4. When `offer_take_back` is true, doesn't move. It says kindly that the move is a serious mistake, and what it lets Claude do, from `lines`. It doesn't name the better move unless asked. Then it asks whether to take the move back or play on.
  5. When the person takes it back, calls `chess_move` with `take_back` true. When they play on, plays Claude's move with `mine` true. The card's Redo move and Play on do the same, and the card tells the agent. After Play on, `chess_wait` gives `your_turn` again, with `offer_take_back` false.
- **Evidence:** `training` in `chess_game`, and the same rating in `chess_progress`.

The agent uses plain words, and explains a chess term the first time it says one. It points with `chess_point` as it explains. The person may ask anything between moves, for as long as they like. A hint works as section 6 says. When the game ends, the agent reviews it as section 8 says, and saves no notes.
