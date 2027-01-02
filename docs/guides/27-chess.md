<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Chess

<!-- Also called: chess; play chess; chess lessons; what should I work on in chess; checkmate practice; chess coach; coach me; coach mode; praise my moves; stop coaching me; what if I play this; look ahead in chess; chess engine; chess training; practice game; draft mode; what Claude noted about my chess -->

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

Ask for a training game, such as "Let's play a training game", or turn on Training in the card's menu, at its top right. New game opens with Training set, and Start begins it. A training game has no clock, and it doesn't count towards your rating or your games won and lost.

Claude coaches you as you play. It says what each of your moves does, and what its own moves are for. When you make a serious mistake, Claude looks ahead and tells you what it leads to, before it answers. Press Redo move to take the move back, or Play on to keep it. You can also tell Claude. Ask anything you like between moves.

### Coach mode

Turn on Coach in the card's menu, or tell Claude "coach me". Claude then reacts to each move you make, in every game and lesson. It praises a good move and says why, such as "Good move, that puts my queen under pressure". It says plainly when a move is a mistake, such as "That was silly. You missed a forced mate". Then it says its own move.

A game that counts keeps its clock and your rating. Claude doesn't name a better move there unless you ask. Coach stays on for later games until you turn it off, or tell Claude to stop coaching you.

### Draft mode

In a training game, turn on Draft in the card's menu, or ask Claude for draft mode. Each move you make is then a draft. It shows on the board, but it isn't played, and Claude doesn't answer it. From a game that counts, Draft opens New game, and Start begins a training game in draft mode.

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

The bar beside the board shows who is ahead, from the engine's score of each position. It fills towards your side as you get ahead, and the number above it gives the score, such as +0.7. The number is in pawns, from your side, and stops at 10. Press the question mark under the bar, Explain the score. The card says who is ahead and why: each side's material, and what the rest of the score comes from. To play without the score, turn off Show score in the menu.

When Claude talks about squares or moves, the card lights those squares up in green, and draws each move as an arrow. The light goes when the next move is played, or after a minute.

The engine scores every move you make. The card marks a move that loses a lot as a blunder, and one that misses a win as a missed chance. Press Explain beside a marked move. The board shows the position before it, with the best move there as a green arrow and the move played as a dashed orange one. The card says what the move cost. Press Back to the game, or the board, to see the game again.

Claude judges your moves only from the engine's scores and lines, which the card saves with each move.

## 5. Hints and take-backs

Ask Claude for a hint, or press Hint. The first press lights up the piece to move, and a second press draws the best move as an arrow. Claude gives the idea first, and the move only when you ask for it. The game records each hint.

### Looking ahead

Ask Claude what would follow a move, such as "What if I take the knight?". Claude looks up to three moves ahead for each side, and tells you how it turns out. It takes about 5 seconds, and the card shows "Looking ahead…". Nothing is played.

Ask about Claude's other answers too, such as "And if you don't take back?". Ask about a move already played, such as "Why was that a mistake?" or "What if I'd castled on move 9?". You can ask about a finished game as well.

On your turn, a look at the board now counts as a hint. In most lessons, that try then doesn't count, so Claude asks you first. In a puzzle, Claude looks only once you have answered. If you move while Claude looks, your move is played and the look stops.

Claude looks ahead on the board, so keep it open.

### Taking a move back

Say "take that back", or press Redo move. Your last move and Claude's answer leave the board at once. The game keeps them as a side line, and Claude can show you what would have happened.

Press Resign to end the game. The button turns red, and a second press within five seconds ends the game.

## 6. After a game

Claude reviews each game when it ends. For each move it talks about, a card shows the board with Claude's words beside it. Pick a move at the top of the card to see the next one. A green arrow shows the best move there, and a dashed orange one the move played.

Press Replay to watch the best line played out on the board. Claude explains each move in subtitles, and your computer reads them aloud. The speaker button turns the sound off. If your computer has no English voice, the subtitles play without sound. To go at your own pace, press Next move and Back. Press Open game to see the whole game.

Claude also tells you what to work on, and the card shows a button with a lesson for it. Section 8 says more.

Choose Review the game in the game card's menu to see small boards there. They cover the move where the game turned and each move the card marked.

Choose New game in the menu to start another game. It first shows the level, Training, Draft and Coach, set as in your last game. Press Start to begin. The new game keeps your colour and clock. After a training game, a game that counts has 15 minutes each.

In a lesson, Back to my game in the menu opens the game you have in play, or a new one.

Choose Dashboard to see your rating, your results and your last five games on the card. Choose Help to see how to play.

## 7. Claude's notes on you

Claude keeps notes on how you play, such as "Brings the queen out early as white", and uses them to coach you and choose your lessons. After each game it reviews, except a training game, it saves what it noticed beside your progress, and tells you in one line. It keeps at most 12 habits, each with a few moves from your games that showed it. The notes are in your private scope, so only you can read them.

Ask Claude "What have you noticed about my play?" to hear them. Say "forget that" about one, or "forget your notes on me", and Claude deletes them.

## 8. Lessons

After each game, Claude tells you what to work on, and why. It looks at your last 20 finished games for where you lose the most. That may be the opening, blunders, the ending, or games you were winning. Ask "What should I work on?" at any time. Until you have finished three games, Claude says it's too early to judge.

The card then shows a button with the lesson's name. Press it, and the board is set up at once. You play the position out to the end against Claude, which coaches you as you go.

To pick one yourself, choose Lessons in the card's menu. Claude's recommendations come first, each with its reason. Then come the lessons due again, and the rest. A tick marks each one you have passed.

There are lessons for each part of the game:

- **Development:** play ten good opening moves as White or as Black, in the openings you meet most.
- **Tactics and mating patterns:** find the best moves in ten puzzles, such as forks, pins or a mate in two.
- **Planning:** play eight moves to a plan, such as taking an open file or trading when you are ahead.
- **Endings:** queen a pawn, win with a rook and pawn, or hold a draw.
- **Checkmates, and Win from ahead:** checkmate a lone king, or win a position from one of your own games.

Each lesson shows its goal and counts your moves. Pass an ending or a checkmate three times in a row, and a development or planning lesson twice. Each time it's a new position. A hint or a move taken back means that try doesn't count.

A set of puzzles passes with eight right of ten. The puzzles get harder as you get them right. After a wrong move, press Answer to watch the right moves on the board. A passed lesson comes back after 2, 7 and 21 days, and a missed one the next day.

Press Next for another lesson, or Again for the same position. A position you have already won doesn't count again, and neither does a puzzle. Back to my game, in the menu, opens your game. Lessons have no clock, and your rating stays as it is.

You can also ask Claude to teach you a topic, such as "Teach me en passant". The card shows a position and a question, such as "White to move and take en passant". Answer with one move. When it's wrong, Claude shows the best line and why it works, then sets the same idea in a new position.

## 9. Where it works

The chess card works in the Claude desktop app. It needs a browser that runs WebAssembly in a background worker. Claude on the web and the phone app haven't been checked yet.
