# Draft mode in chess

In draft mode each move the person makes in a training game is a draft. It shows on the card, but it isn't played until they confirm it, and Claude doesn't answer it. The card grades the draft within a second or two.

The card marks a mistake or a blunder in red, and draws Claude's strongest answers as arrows. It lists up to three better moves, each with its score and why it is better. A green arrow shows the best of them. The draft's box takes the place of the card's list of moves, and shows the last move played. The list, with Explain beside each marked move, comes back when draft mode is turned off or the game ends.

- **Person:** asks for draft mode, or turns on Draft in the card's menu.
- **Agent:**
  1. Calls `show_chess` with `draft` true. It opens the training game in play with draft mode on, or starts one. In a training game already open, it calls `chess_move` with `draft_mode` true. `draft_mode` false turns it off, as turning Draft off in the card's menu does.
  2. Listens as section 4 of the `chess` skill says. Each drafted move comes as `draft`, with no move played. It gives the `move`, its `grade`, its `cost` against the best move, its `rank` among the `legal_moves`, `better_moves` and `my_replies`. A grade is `best`, `good`, `poor`, `mistake` or `blunder`. `my_replies` are Claude's strongest answers, each with the score it leads to. `better_moves` holds up to three moves that score higher than the draft, best first. Each has the `moves` that follow it, its `score` and how much it is `better_by`.
  3. With `chess_wait`, passes the `id` of the last `draft` it was given as `draft_id`, so each draft is given once. A draft has an `id` once the card has graded it. When `show_chess` opens a game where a graded draft stands, its answer gives that `draft` and its `id`.
  4. Explains the draft in plain words: what the move does, its grade, what it costs and where it ranks. It says a mistake or a blunder plainly, and what it loses. Then it says what each answer in `my_replies` does, since those answers decide the grade, and shows them with `chess_point`.
  5. Names each move in `better_moves`, and explains why it is better than the draft. It compares the moves that follow it with Claude's first answer to the draft. With none there, it says the draft is the best move.
  6. Never plays a draft by itself. The person presses Confirm on the card, or drafts another move there. When they tell the agent to play it, the agent calls `chess_move` with `confirm` true. When they say another move, it calls `chess_move` with `move`, which drafts that move. The card grades it, and the grade comes as the next `draft`.
  7. Once a draft is confirmed, Claude's answer is played at once, whatever the draft's grade. Draft mode never asks whether to take a move back. The agent says Claude's move and what it does, and doesn't explain the confirmed move again.
- **Evidence:** `draft_mode` in `chess_game`, and `draft` while a move is drafted.

Only a training game has draft mode. A draft is never one of the game's moves or side lines.
