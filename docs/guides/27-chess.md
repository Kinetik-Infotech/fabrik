<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Chess

<!-- Also called: chess; play chess; chess lessons; chess coach; chess engine; chess training; practice game; draft mode; what Claude noted about my chess -->

Claude plays chess with you on the chess card, and coaches you as you play. Claude uses a chess engine, set to your level, to find its moves and to score every position. Claude says each move, explains yours and sets you lessons.

The engine runs on your own device, inside the card. It is a free chess engine, under the GPL. No fabrik server plays chess. fabrik stores the engine in your own project, and gives it to the card from there. It checks that the copy is the exact one it expects first. A project that hasn't been updated yet fetches it from npm, the public store of JavaScript packages.

## 1. Starting a game

Ask Claude for a game, such as "Let's play chess" or "Play me at Expert as black". The chess card opens with the board, and Claude is ready in a second or two. You play white unless you choose black or a random colour.

On a voice call, Claude can't open the board. Type "Let's play chess" in the chat to open it, then start the call or carry on by voice.

Each game has a chess clock: 15 minutes each, plus 10 seconds for every move. The card shows your time and Claude's beside the board. The clock whose turn it is lights up, and it turns red under 30 seconds. Ask for another time, such as "play me at 10 minutes", or "no clock" for an untimed game. Lessons have no clock.

The clock starts with your first move. When your time runs out, you lose. Claude reads the same clock as the card, so ask "How much time do I have?" whenever you like. Taking a move back gives no time back.

The clock keeps running when you close the board. Claude moves only while the board is open, so Claude's clock counts its thinking time and at most 30 seconds more on each turn. When you open a game whose time ran out meanwhile, Claude says so and starts a new one.

In a game with a clock, Claude takes time over its moves too, up to about a minute. A Master thinks longer than a Beginner. Claude answers faster in the opening, and slows down when it is ahead of you on the clock.

### Training games

Ask for a training game, such as "Let's play a training game", or turn on Training in the card's menu, at its top right. Press Start in the New game box that opens. A training game has no clock, and it doesn't count towards your rating or your games won and lost.

Claude coaches you as you play. It says what each of your moves does, and what its own moves are for. When you make a serious mistake, Claude tells you before it answers. Press Redo move to take the move back, or Play on to keep it. You can also tell Claude. Ask anything you like between moves.

### Draft mode

In a training game, turn on Draft in the card's menu, or ask Claude for draft mode. Each move you make is then a draft. It shows on the board, but it isn't played, and Claude doesn't answer it. From a game that counts, Draft opens the New game box, and Start begins a training game in draft mode.

While draft mode is on, a box for your draft takes the place of the list of moves. It also shows the last move played. The list, with Explain beside each marked move, comes back when you turn draft mode off or the game ends.

Within a second or two the card grades the draft as best, good, poor, a mistake or a blunder. It says what the move costs against the best one, and where it stands among your legal moves, such as "3rd of 31". A mistake or a blunder is marked in red on the board.

The card then lists up to three better moves you could have made, each with its score and why it is better than yours. A green arrow shows the best of them. Grey arrows show Claude's strongest answers to your move, up to three, and the card lists each with the score it leads to. Claude then explains your move, the better ones and each answer in words.

Press Confirm to play the draft, and Claude answers at once. To try something else, move another piece, or press Change. You can also say a move to draft it, and say "play it" to confirm. Turn Draft off in the menu to play as before.

## 2. Your level

Claude plays at one of six levels: Beginner, Casual, Club, Strong, Expert and Master. The card's menu shows the level. Press Level to choose another, or tell Claude, such as "play me at Club".

Each level sets how strongly Claude plays. At Beginner, Claude makes the mistakes a new player makes. At Master, it gives very little away.

The level starts at Automatic. Claude then plays you at your own rating, which starts at 800 and moves after each game you finish. It goes up when you win and down when you lose, so Claude gets stronger as you do.

fabrik keeps your progress in your private scope, as the Chess progress record. It holds your level, your rating, and how many games you won, lost and drew. It lists your last 500 finished games, with your rating after each. Ask Claude "How is my chess going?" to hear it.

Each game is a record in your private scope, so only you can read it. Asking for chess again opens the game you're playing. Say "a new game" to start another.

## 3. Moving

Drag a piece to its square, or tap the piece and then the square. The card shows "Claude is thinking…", and then Claude's answer appears on the board. You don't need to tell Claude you have moved.

Claude ends each reply in a game with one line that gives every piece's square and whose move it is.

You can also say your move on a voice call with Claude, such as "knight to f3" or "castle kingside". Claude plays it, and the board shows it within a second or two. When the move isn't legal, Claude says why and asks again.

When you drag a piece, Claude says your move and its answer aloud, such as "You played pawn to c4. I played pawn to e6." When you say a move, Claude says its answer. Claude is told the whole board after every move, so ask about any piece at any time.

In Claude's desktop app, in the Code tab, Claude keeps listening while you think, and speaks after each move by itself. When you start another game on the card, or go back to one, Claude listens to that game instead. It stops after 20 minutes with no move. The board still answers your moves. To start Claude listening again, say something to it.

In claude.ai and on your phone, Claude checks for your move every 5 seconds, and stops after 2 minutes with no move. When you speak again, it says any moves you made on the board meanwhile.

A pawn that reaches the last rank becomes a queen. To make it another piece, say so, such as "e8, make it a knight".

## 4. Marks and explanations

The pieces Claude has taken from you are above the board, and the pieces you have taken are below it. A number such as +3 beside them says how many points of pieces that side is ahead.

The bar beside the board shows who is ahead, from the engine's score of each position. It fills towards your side as you get ahead, and the line beside the clocks says it in words, such as "You're slightly ahead +0.7". The number is in pawns, from your side. Press the question mark under the bar, Explain the score. The card says who is ahead and why: each side's material, and what the rest of the score comes from. To play without the score, turn off Show score in the menu.

When Claude talks about squares or moves, the card lights those squares up in green, and draws each move as an arrow. The light goes when the next move is played, or after a minute.

The engine scores every move you make. The card marks a move that loses a lot as a blunder, and one that misses a win as a missed chance. Press Explain beside a marked move. The board shows the position before it, with the best move there as a green arrow and the move played as a dashed orange one. The card says what the move cost. Press Back to the game, or the board, to see the game again.

Claude judges your moves only from the engine's scores and lines, which the card saves with each move.

## 5. Hints and take-backs

Ask Claude for a hint, or press Hint. The first press lights up the piece to move, and a second press draws the best move as an arrow. Claude gives the idea first, and the move only when you ask for it. The game records each hint.

Say "take that back", or press Redo move. Your last move and Claude's answer leave the board at once. The game keeps them as a side line, and Claude can show you what would have happened.

Press Resign to end the game. The button turns red, and a second press within five seconds ends the game.

## 6. After a game

Claude reviews each game when it ends. For each move it talks about, a card shows the board with Claude's words beside it. Pick a move at the top of the card to see the next one. A green arrow shows the best move there, and a dashed orange one the move played.

Press Replay to watch the best line played out on the board. Claude explains each move in subtitles, and your computer reads them aloud. The speaker button turns the sound off. If your computer has no English voice, the subtitles play without sound. To go at your own pace, press Next move and Back. Press Open game to see the whole game.

Claude also gives you one thing to practise.

Choose Review the game in the game card's menu to see small boards there. They cover the move where the game turned and each move the card marked.

Choose New game in the menu to start another game. A box opens with the level, Training and Draft, set as in your last game. Press Start to begin. The new game keeps your colour and clock. After a training game, a game that counts has 15 minutes each.

Training starts a training game at once. In a lesson, Back to my game opens the game you have in play, or a new one.

Choose Dashboard to see your rating, your results and your last five games on the card. Choose Help to see how to play.

## 7. Claude's notes on you

Claude keeps notes on how you play, such as "Brings the queen out early as white", and uses them to coach you and choose your lessons. After each game it reviews, except a training game, it saves what it noticed beside your progress, and tells you in one line. It keeps at most 12 habits, each with a few moves from your games that showed it. The notes are in your private scope, so only you can read them.

Ask Claude "What have you noticed about my play?" to hear them. Say "forget that" about one, or "forget your notes on me", and Claude deletes them.

## 8. Lessons

Ask Claude for a lesson, or to learn a topic, such as "Teach me forks". The card shows a position and a question, such as "White to move and win the queen". Answer with one move on the board, or say it.

The engine judges your answer as best, good or wrong. When it's wrong, Claude shows the best line and why it works, then sets the same idea in a new position.

Claude chooses each lesson from your games and your earlier lessons. It picks the topic you most need and haven't passed yet. The topics run from the rules and piece values to opening principles, named openings and tactics. They go on to checkmate patterns, planning and endgames.

Press Next lesson for another, or Back to my game to go back to the game you were playing.

## 9. Where it works

The chess card works in the Claude desktop app. It needs a browser that runs WebAssembly in a background worker. Claude on the web and the phone app haven't been checked yet.
