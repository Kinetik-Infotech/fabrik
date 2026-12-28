<img src="../../brand/favicon.svg" width="40" height="40" alt="">

# Chess

<!-- Also called: chess; play chess; chess lessons; chess coach; chess engine; chess training; practice game; what Claude noted about my chess -->

Claude plays chess with you on the chess card, and coaches you as you play. A chess engine advises Claude on each move and scores every position. Claude chooses its own moves, at your level, the way a person at that level would play. Claude explains your moves and sets you lessons.

The engine runs on your own device, inside the card. It is a free chess engine, under the GPL. No fabrik server plays chess. fabrik fetches the engine from npm, the public store of JavaScript packages. It checks that the copy is the exact one it expects before the card gets it.

## 1. Starting a game

Ask Claude for a game, such as "Let's play chess" or "Play me at Expert as black". The chess card opens with the board, and Claude is ready in a second or two. You play white unless you choose black or a random colour.

On a voice call, Claude can't open the board. Type "Let's play chess" in the chat to open it, then start the call or carry on by voice.

Each game has a chess clock: 15 minutes each, plus 10 seconds for every move. The card shows your time and Claude's beside the board. The clock whose turn it is lights up, and it turns red under 30 seconds. Ask for another time, such as "play me at 10 minutes", or "no clock" for an untimed game. Lessons have no clock.

The clock starts with your first move. When your time runs out, you lose. Claude reads the same clock as the card, so ask "How much time do I have?" whenever you like. Taking a move back gives no time back.

The clock keeps running when you close the board. Claude moves only while the board is open, so Claude's clock counts its thinking time and at most 30 seconds more on each turn. When you open a game whose time ran out meanwhile, Claude says so and starts a new one.

In a game with a clock, Claude takes time over its moves too, up to about a minute. A Master thinks longer than a Beginner. Claude answers faster in the opening, and slows down when it is ahead of you on the clock.

### Training games

Ask for a training game, such as "Let's play a training game", or press More, then Training. It has no clock, and it doesn't count towards your rating or your games won and lost.

Claude coaches you as you play. It says what each of your moves does, and what its own moves are for. When you make a serious mistake, Claude tells you before it answers. Press Redo move to take the move back, or Play on to keep it. You can also tell Claude. Ask anything you like between moves.

## 2. Your level

Claude plays at one of six levels: Beginner, Casual, Club, Strong, Expert and Master. The card shows the level after "You play white against Claude at". Press it to choose another, or tell Claude, such as "play me at Club".

Each level is a kind of player. A Beginner misses captures and chases pieces with no plan. A Club player develops, castles and takes the odd risk that doesn't always work. A Master plays sound, deep chess. Claude plays as that player, so it sometimes plays a weaker or bolder move than the engine advised, as a person would.

The level starts at Automatic. Claude then plays you at your own rating, which starts at 800 and moves after each game you finish. It goes up when you win and down when you lose, so Claude gets stronger as you do.

fabrik keeps your progress in your private scope, as the Chess progress record. It holds your level, your rating, and how many games you won, lost and drew. It lists your last 500 finished games, with your rating after each. Ask Claude "How is my chess going?" to hear it.

Each game is a record in your private scope, so only you can read it. Asking for chess again opens the game you're playing. Say "a new game" to start another.

## 3. Moving

Drag a piece to its square, or tap the piece and then the square. The card shows "Claude is thinking…" while Claude chooses its answer, and the board shows Claude's move as soon as Claude plays it.

You can also say your move on a voice call with Claude, such as "knight to f3" or "castle kingside". Claude plays it, and the board shows it within a second or two. When the move isn't legal, Claude says why and asks again.

When you drag a piece, Claude says your move and its answer aloud, such as "You played pawn to c4. I played pawn to e6." When you say a move, Claude says its answer.

In Claude's desktop app, in the Code tab, Claude keeps listening while you think, and answers each move by itself. It stops after 20 minutes with no move, and when you press New game or Training on the card. To start it listening again, say something to Claude, or make your move and press **Claude's turn**. In claude.ai and on your phone, Claude checks for your move every 5 seconds, and stops after 2 minutes with no move. When you speak again, it says any moves you made on the board meanwhile.

When Claude isn't listening, a **Claude's turn** button appears 15 seconds after Claude's thinking time ends. Press it to send "It's your move", and Claude plays. The desktop app asks you to allow the message first. In claude.ai and on your phone, press Enter to send it.

A pawn that reaches the last rank becomes a queen. To make it another piece, say so, such as "e8, make it a knight".

## 4. Marks and explanations

The bar beside the board shows who is ahead, from the engine's score of each position. It fills towards your side as you get ahead, and the line beside the clocks says it in words, such as "You're slightly ahead +0.7". The number is in pawns, from your side. Press the question mark under the bar, Explain the score. The card says who is ahead and why: each side's material, and what the rest of the score comes from. To play without the score, press More, then Hide the score.

When Claude talks about squares or moves, the card lights those squares up in green, and draws each move as an arrow. The light goes when the next move is played, or after a minute.

The engine scores every move you make. The card marks a move that loses a lot as a blunder, and one that misses a win as a missed chance. Press Explain beside a marked move. The board shows the position before it, with the best move there as a green arrow and the move played as a grey one. The card says what the move cost. Press Back to the game, or the board, to see the game again.

Claude judges your moves only from the engine's scores and lines, which the card saves with each move. While you play, Claude keeps its own reasons to itself, except in a training game. It never tells you what the engine advised it to play.

## 5. Hints and take-backs

Ask Claude for a hint, or press Hint. The first press lights up the piece to move, and a second press draws the best move as an arrow. Claude gives the idea first, and the move only when you ask for it. The game records each hint.

Say "take that back", or press Redo move. Your last move and Claude's answer leave the board at once. The game keeps them as a side line, and Claude can show you what would have happened.

Press Resign to end the game. The card asks you to press it again within five seconds.

## 6. After a game

Press Review the game. The card lists the move where the game turned and each move it marked. Show beside each one shows its position with the best move. Ask Claude how you played, and Claude goes through the same moves and gives you one thing to practise.

The review also shows Where I played my own way. It lists each move where Claude chose other than the engine and it cost Claude something, or where Claude played against one of your habits. Each one gives the engine's move, Claude's reason, what it cost, and whether you punished it.

Press New game to start another game at your level, with the same colour and clock, or Training for a training game. After a training game, New game starts a game that counts, with 15 minutes each. While a game is in play, the card asks you to press it again. In a lesson, Back to my game opens the game you have in play, or a new one.

## 7. Claude's notes on you

Claude keeps notes on how you play, such as "Brings the queen out early as white", and uses them in later games. After each game it reviews, except a training game, it saves what it noticed beside your progress, and tells you in one line. It keeps at most 12 habits, each with a few moves from your games that showed it. The notes are in your private scope, so only you can read them.

Claude uses its notes more the stronger the level. A Beginner barely uses them, and a Master plays straight at a weakness they show. Ask Claude "What have you noticed about my play?" to hear them. Say "forget that" about one, or "forget your notes on me", and Claude deletes them.

## 8. Lessons

Ask Claude for a lesson, or to learn a topic, such as "Teach me forks". The card shows a position and a question, such as "White to move and win the queen". Answer with one move on the board, or say it.

The engine judges your answer as best, good or wrong. When it's wrong, Claude shows the best line and why it works, then sets the same idea in a new position.

Claude chooses each lesson from your games and your earlier lessons. It picks the topic you most need and haven't passed yet. The topics run from the rules and piece values to opening principles, named openings and tactics. They go on to checkmate patterns, planning and endgames.

Press Next lesson for another, or Back to my game to go back to the game you were playing.

## 9. Where it works

The chess card works in the Claude desktop app. It needs a browser that runs WebAssembly in a background worker. Claude on the web and the phone app haven't been checked yet.
