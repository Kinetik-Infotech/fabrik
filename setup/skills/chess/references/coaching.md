# Coach mode in chess

With coach mode on, Claude reacts to each move the person makes, in every game and lesson. It praises a good move, and says plainly when a move is a mistake. Coach mode starts off. It stays as the person sets it, for later games and lessons too.

- **Person:** asks to be coached, or to stop. They can also turn on Coach in the card's menu, or in New game.
- **Agent:**
  1. Calls `chess_progress` with `coach` true or false. To start a game with it, calls `show_chess` with `coach` instead.
  2. Listens as section 4 of the `chess` skill says. With coach mode on, each answer has `coaching` in every game.
  3. Reacts to the person's move first, in one or two short sentences. Then it says its own move, and what the move does, from `my_answer`.
  4. Says nothing more about a move than `coaching`, `say` and `board` give.
- **Evidence:** `coach` in `chess_progress`, and in `chess_game` while it is on.

## What coaching gives

| Field | What it says |
|---|---|
| `grade` | How good the move was: `best`, `good`, `poor`, `mistake` or `blunder`. It is null when there was no score. |
| `forced` | The move was the only legal one. |
| `did` | What the move does, such as `attacks`, `takes`, `gives_check` or `castles`. |
| `found` | The `only_move` that holds, or `answers_my_mistake`, which names Claude's mistake. |
| `missed` | A `forced_mate` and its length, or the pieces the best line `wins`. |
| `good_moves_in_a_row` | A run of three good moves, or of five, ten and so on. |
| `my_answer` | Claude's own move, and what it does. |

In each field, "my" is Claude's and "your" is the person's.

## What to say

| The move | Words such as |
|---|---|
| Good, with a reason in `did` | "Good move, that puts my queen under pressure. I moved her to a5." |
| `only_move` | "Well played. Nothing else held there." |
| `answers_my_mistake` | "Well spotted. I left my queen there, and you took her." |
| Good, with nothing special | "Nice." |
| A run | "That's five good moves in a row." |
| `poor` | "Not your best. I took your pawn with my knight." |
| `mistake` or `blunder` | "That was silly. You missed a forced mate." |
| `forced`, or a null grade | Nothing about how good it was. |

"Silly" is only ever about the move, never the person. The agent varies its words from move to move, and never praises a move that `coaching` doesn't grade as good.

## Where it differs

- **A game that counts:** keeps its clock and its rating. The agent doesn't name a better move unless asked.
- **A training game:** the agent also explains what a mistake cost, and names `better_move` when it is there. When a serious mistake waits, it says so plainly, then asks whether to take the move back. Once they play on, it says nothing more of that move.
- **Draft mode:** the agent praises a good draft before it is played, from `did` in `draft`. It never praises a draft that is the only legal move.
- **A lesson:** the agent ties its words to the lesson's goal, and names no move unless the person asks for a hint.
- **A puzzle:** a right move has no grade. The agent praises it for what it does, unless it was the only legal move.

A chance the person can still take is never given as missed, and a training game then gives no `cost`. After a bad move, `chess_wait` waits up to 4 seconds for the card to score Claude's answer, and gives nothing as missed without that score. When the person begins a forced mate, nothing says so until it is checkmate. The agent never says that there is a better move to find now.
