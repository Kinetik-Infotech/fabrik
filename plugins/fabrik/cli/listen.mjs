export const LISTEN_USAGE = `Usage: node fabrik.mjs listen chess|poker <game_id> [--project <ref> --email <email>]

listen watches one chess or poker game, signed in as you, and prints one line each time Claude has something to do in it,
such as its move once you have played yours on the board. Claude runs it in the background while you play, so it answers
without being told. It only reads the game. It stops when the game ends, after 20 minutes with nothing played, or after
29 minutes, when Claude starts it again.`;

export const READ_MS = 1000;
export const READ_LIMIT_MS = 15 * 1000;
export const SETTLED_MS = 2000;
export const ANSWERING_MS = 10 * 1000;
export const QUIET_MS = 20 * 60 * 1000;
export const RUN_MS = 29 * 60 * 1000;
export const UNREAD_MS = 60 * 1000;

const sentence = err => `${(err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, "")}.`;
const last = list => list[list.length - 1];

export function chessWaits(game) {
  const turn = game.claude_turn;
  return turn && !turn.claimed_at && turn.ply === game.moves.length + 1 ? `turn ${turn.ply}${turn.play_on ? " on" : ""}` : null;
}

export function chessThinks(game, startedAt) {
  const { think_ms = 0, ready_at } = game.claude_turn ?? {};
  return startedAt === null ? think_ms : Math.min(think_ms, Math.max(0, Date.parse(ready_at) + think_ms - startedAt));
}

export function pokerWaits(game, seen) {
  const hand = last(game.hands ?? []);
  if (!hand) return null;
  const at = `${hand.number}.${hand.actions.length}`, toAct = seen?.hand?.to_act?.kind;
  if (hand.street !== "done" && toAct === "claude") return seen.claude_turn && !seen.claude_turn.claimed ? `turn ${at}` : null;
  const played = last(hand.actions);
  if (!played || played.by === "voice" || game.seats[played.seat]?.kind === "claude") return null;
  return hand.street === "done" || toAct === "person" ? `news ${at}` : null;
}

const GAMES = {
  chess: { read: async (game, _connector, _id, startedAt) => ({ waits: chessWaits(game), thinks: game.claude_turn ? chessThinks(game, startedAt) : 0, settled: SETTLED_MS, again: false }), wait: "chess_wait", from: "after_ply", missed: "" },
  poker: {
    read: async (game, connector, id) => {
      const hand = last(game.hands ?? []), played = last(hand?.actions ?? []);
      const seen = hand && hand.street !== "done" ? await connector("poker_game", { game_id: id, hands: 0 }) : null;
      return {
        waits: pokerWaits(game, seen),
        settled: played?.by === "voice" || played?.by === "claude" ? ANSWERING_MS : SETTLED_MS,
        again: seen?.hand?.to_act?.kind === "claude",
      };
    },
    wait: "poker_wait", from: "next_after",
    missed: " Then call poker_wait once with the last next_after you had, for anything played meanwhile.",
  },
};

function within(ms, work) {
  let timer;
  const late = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(`fabrik didn't answer in ${ms / 1000} seconds`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function listen({ kind, id, call, connector, say, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), limit = READ_LIMIT_MS }) {
  const { read, wait, from, missed } = GAMES[kind];
  const began = now();
  let version = null, playedAt = began, failedAt = null, waiting = null, since = 0, said = null, settled = SETTLED_MS, again = false;
  for (;;) {
    if (now() - began >= RUN_MS) return say(`Start this listener on the ${kind} game again: it runs for 29 minutes at a time.${missed}`);
    if (now() - playedAt >= QUIET_MS) return say(`Nothing was played for 20 minutes, so this listener stopped. Say nothing about it. Start it again when the person next speaks or sends "It's your move".`);
    try {
      const record = await within(limit, call("fabrik_show_record", { p_record: id }));
      const game = record?.payload?.properties?.[kind];
      if (!game || game.kind !== "game") return say(`${id} is not a ${kind} game, so this listener stopped.`);
      const changed = record.version_id !== version;
      if (changed && game.status !== "playing") return say(`The ${kind} game is over, so this listener stopped. If you haven't said how it ended, call ${wait} with game_id ${id} and the last ${from} you had.`);
      if (changed || again) {
        const next = await within(limit, read(game, connector, id, version === null ? now() : null));
        if (next.waits !== waiting) { said = version === null && next.waits?.startsWith("news") ? next.waits : null; waiting = next.waits; since = now() + (next.thinks ?? 0); }
        if (changed && version !== null) playedAt = now();
        ({ settled, again } = next);
        version = record.version_id;
      }
      failedAt = null;
      if (waiting && waiting !== said && now() - since >= settled) {
        said = waiting;
        say(`${waiting.startsWith("turn") ? `It's your turn in the ${kind} game` : `Something was played in the ${kind} game`}. Call ${wait} with game_id ${id} and the last ${from} you had, do what its next says, then end your turn. This listener is still running.`);
      }
    } catch (err) {
      failedAt ??= now();
      if (now() - failedAt >= UNREAD_MS) return say(`This listener stopped, since the ${kind} game couldn't be read: ${sentence(err)} Wait with ${wait} instead.`);
    }
    await sleep(READ_MS);
  }
}
