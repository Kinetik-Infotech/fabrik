export const LISTEN_USAGE = `Usage: node fabrik.mjs listen chess|poker <game_id> [--project <ref> --email <email>]

listen watches one chess or poker game, signed in as you, and prints one line each time Claude has something to do in it,
such as its move once you have played yours on the board. Claude runs it in the background while you play, so it answers
without being told. It only reads the game. It stops when the game ends, after 20 minutes with nothing played, or after
29 minutes, when Claude starts it again.`;

export const READ_MS = 1000;
export const SETTLED_MS = 2000;
export const QUIET_MS = 20 * 60 * 1000;
export const RUN_MS = 29 * 60 * 1000;
export const UNREAD_MS = 60 * 1000;

const message = err => err instanceof Error ? err.message : String(err);
const last = list => list[list.length - 1];

export function chessWaits(game) {
  const turn = game.claude_turn;
  return turn && !turn.claimed_at && turn.ply === game.moves.length + 1 ? `turn ${turn.ply}${turn.play_on ? " on" : ""}` : null;
}

export const chessThinks = (game, at) => game.claude_turn?.think_ms ? Math.max(0, Date.parse(game.claude_turn.ready_at) + game.claude_turn.think_ms - at) : 0;

export function pokerWaits(game, toAct) {
  const hand = last(game.hands ?? []);
  if (!hand) return null;
  const at = `${hand.number}.${hand.actions.length}`;
  if (hand.street !== "done" && toAct === "claude") return `turn ${at}`;
  const played = last(hand.actions);
  if (!played || game.seats[played.seat]?.kind === "claude") return null;
  return hand.street === "done" || toAct === "person" ? `news ${at}` : null;
}

const GAMES = {
  chess: { waits: async game => chessWaits(game), thinks: chessThinks, wait: "chess_wait", from: "after_ply" },
  poker: {
    waits: async (game, connector, id) => {
      const hand = last(game.hands ?? []);
      const toAct = hand && hand.street !== "done" ? (await connector("poker_game", { game_id: id, hands: 0 })).hand?.to_act?.kind : null;
      return pokerWaits(game, toAct);
    },
    wait: "poker_wait", from: "next_after",
  },
};

export async function listen({ kind, id, call, connector, say, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const { waits, thinks = () => 0, wait, from } = GAMES[kind];
  const began = now();
  let version = null, playedAt = began, readAt = began, waiting = null, since = 0, said = null;
  for (;;) {
    if (now() - began >= RUN_MS) return say(`Start this listener on the ${kind} game again: it runs for 29 minutes at a time.`);
    if (now() - playedAt >= QUIET_MS) return say(`Nothing was played for 20 minutes, so this listener stopped. Say nothing about it. Start it again when the person plays on.`);
    try {
      const record = await call("fabrik_show_record", { p_record: id });
      const game = record?.payload?.properties?.[kind];
      if (!game || game.kind !== "game") return say(`${id} is not a ${kind} game, so this listener stopped.`);
      if (record.version_id !== version) {
        if (game.status !== "playing") return say(`The ${kind} game is over, so this listener stopped. If you haven't said how it ended, call ${wait} with game_id ${id} and the last ${from} you had.`);
        const next = await waits(game, connector, id);
        if (next !== waiting) { said = version === null && next?.startsWith("news") ? next : null; waiting = next; since = now() + thinks(game, now()); }
        if (version !== null) playedAt = now();
        version = record.version_id;
      }
      readAt = now();
      if (waiting && waiting !== said && now() - since >= SETTLED_MS) {
        said = waiting;
        say(`${waiting.startsWith("turn") ? `It's your turn in the ${kind} game` : `Something was played in the ${kind} game`}. Call ${wait} with game_id ${id} and the last ${from} you had, do what its next says, then end your turn. This listener is still running.`);
      }
    } catch (err) {
      if (now() - readAt >= UNREAD_MS) return say(`This listener stopped, since the ${kind} game couldn't be read: ${message(err)} Wait with ${wait} instead.`);
    }
    await sleep(READ_MS);
  }
}
