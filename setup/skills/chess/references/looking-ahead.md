# Looking ahead in chess

`chess_move` with `what_if` looks ahead from a position, and plays nothing. The card works out Claude's three best answers to the moves given. After each, it finds the person's three best moves, and plays each on. A look takes about 5 seconds, and the card shows "Looking ahead…" meanwhile. A move the person makes ends the look.

The agent looks only when the person asks, with one exception. Section 14 of the `chess` skill has it look ahead at a serious mistake that waits in a training game.

- **Person:** asks what would follow a move, or why a move was a mistake.
- **Agent:**
  1. Calls `chess_move` with `game_id` and `what_if`, the moves to try, in standard algebraic notation. They go in order, for both sides in turn, at most six.
  2. Leaves out `from_ply` to start from the board now. To start earlier, it gives how many moves had been played then. To look at a move already played, it gives that move's ply less one.
  3. Reads `ahead`. It gives `cost`, what the move loses against the best one, and `answers`, best for the side to move first. Each answer has its `lines`, with the moves, the score and the pieces each side loses. `by` says whose answer it is: the person's, when the last move given is Claude's. `ends_the_game`, or `ended` when the moves given end it, says checkmate or a draw.
  4. Says how it turns out in two or three plain sentences: the likeliest answer, what follows, and who stands better. It says "I looked ahead", and never mentions an engine. It names only moves and pieces that `ahead` gives.
  5. Draws the first moves with `chess_point`, and does what `act` and `next` say.
- **Evidence:** `ahead` in the result, and the move count unchanged in `chess_game`.

| The person asks | `what_if` | `from_ply` |
|---|---|---|
| "What if I take the knight?" | The capture, such as `["Nxe5"]` | Left out |
| "And if you don't take back?" | The same move, then Claude's other answer, such as `["Nxe5", "Qe7"]` | The same as before |
| "Why was that a mistake?" | The move played, and in a second call the best move before it | The move's ply less one |
| "What if I'd castled on move 9?" | `["O-O"]` | The moves played before then |

On the person's turn in a game, a look at the board now is a hint, and the game records it. The result then has `hint_recorded`. The agent says how the move turns out, and names a better one only when the person asks.

A look from an earlier move of a game in play is no hint. It leaves out whatever would show the best move now.

- **In a lesson,** the result asks the agent to warn the person first: with help, this try won't count. Once they agree, it calls again with `agreed` true. Win from ahead counts with help, so there it looks at once. A puzzle or a lesson of one move is refused until its answer is in.
- **On Claude's turn,** Claude's own move comes first. The agent says it, and looks again when the question still fits the board, an earlier position included.
- **With the card closed,** the result has `card_closed`, and the agent says `say`. When a saved line starts with the move, `ahead` gives that line alone.
- **For another game,** the agent first opens it with `show_chess` and its `game_id`.
