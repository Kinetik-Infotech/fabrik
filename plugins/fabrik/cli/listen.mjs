export const LISTEN_USAGE = `Usage: node fabrik.mjs listen chess|poker <game_id> [<moves>] [--project <ref> --email <email>]

listen watches one chess or poker game, signed in as you, and speaks each time Claude has something to say or do in it.
In chess that is each time you have played and Claude's answer is on the board: it prints both moves and the board. In draft
mode it also prints each move you draft, with the card's grade of it. moves
is how many moves of the chess game Claude has already told you about, such as 4, or the count the listener's last line
gave, such as 4-1: 4 moves, after 1 take-back. In 4-1-ended, Claude has told you how the game ended too. Claude runs it in the background while you play, so
it answers without being told. It only reads the game. When you start another game on the card, it
reads that one from then on. It stops after 20 minutes with nothing played, or after 29 minutes, when Claude starts it again.`;

export const READ_MS = 1000;
export const READ_LIMIT_MS = 15 * 1000;
export const SETTLED_MS = 2000;
export const ANSWERING_MS = 10 * 1000;
export const QUIET_MS = 20 * 60 * 1000;
export const RUN_MS = 29 * 60 * 1000;
export const UNREAD_MS = 60 * 1000;

const sentence = err => `${(err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, "")}.`;
const last = list => list[list.length - 1];

const playedByClaude = move => ["claude", "engine"].includes(move?.by);

export function chessNews(game) {
  const played = last(game.moves), at = `${game.moves.length} ${played?.uci ?? ""} ${(game.side_lines ?? []).length}`;
  if (!played) return game.side_lines?.length ? `played ${at}` : null;
  if (playedByClaude(played)) return `played ${at}`;
  return game.training && !game.draft && game.claude_turn && played.mark ? `choice ${at}` : null;
}

export function draftGraded(game, draft) {
  const on = game.kind === "game" && game.status === "playing" && game.training && game.draft;
  return on && draft?.graded && draft.ply === game.moves.length ? draft.id : null;
}

export function chessKnown(game, known, sides) {
  return (game.side_lines ?? []).slice(sides).reduce((least, line) => Math.min(least, line.from_ply - 1), known);
}

export function toldAlready(game) {
  const { told } = game;
  return !!told && told.moves === game.moves.length && told.sides === (game.side_lines ?? []).length && told.status === game.status;
}

export function saidByVoice(game) {
  const { moves } = game, at = playedByClaude(last(moves)) ? moves.length - 1 : moves.length;
  return moves[at - 1]?.by === "claude_for_person" ? `${at} ${(game.side_lines ?? []).length}` : null;
}

const took = pieces => pieces?.join(", ") || "nothing";

export function chessSaid(got, back = false) {
  const { board, clock, coaching } = got;
  return [`Chess: ${[back ? "Moves were taken back." : "", got.say].filter(Boolean).join(" ") || `${board.last_move ?? "No move is played yet"}.`}`, `White: ${board.white.join(", ")}.`, `Black: ${board.black.join(", ")}.`,
    `Taken from White: ${took(board.taken_from_white)}. Taken from Black: ${took(board.taken_from_black)}.`, ...board.rows, `   ${board.files}`,
    [got.advantage, clock?.said].filter(Boolean).join(" "), ...(got.lesson ? [`lesson: ${JSON.stringify(got.lesson)}`] : []), ...(coaching ? [`coaching: ${JSON.stringify(coaching)}`] : []), ...(got.draft ? [`draft: ${JSON.stringify(got.draft)}`] : []), ...(board.line && !got.act?.includes(board.line) ? [`Position line: ${board.line}`] : []), ...(got.act ? [got.act] : [])].join("\n");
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

const WAITS = {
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

const LISTENING_STILL = "Then end your turn. This listener is still running.";
export const CHESS_SETTLED_MS = 1000;
export const VOICE_ANSWERED_MS = 9000;
export const VOICE_UNSURE_MS = 14 * 1000;
const UNSURE = "You may have said this already, after chess_move. If so, say nothing.\n";

const STILL_AFTER = "This listener is still running, and reads the next game when the person starts one on the card. Then end your turn.";
const wentOn = (id, lesson) => `Chess: the person went on to another game on the card, game_id ${id}. Use that game_id from now on, never the last one. This listener now reads that game, so start no other. ${lesson ? `It is a lesson the person started. ${lesson} Then end your turn.` : "Say nothing about it, and end your turn."}`;
const nextGame = record => record?.payload?.properties?.chess_next ?? null;

async function listenChess({ id: firstId, known: given, sides: givenSides, ended, call, connector, say, now, sleep, limit }) {
  const began = now(), left = new Set(), told = new Map();
  let id = firstId, over = false, version = null, playedAt = began, failedAt = null, news = null, since = 0, said = null, known = given ?? null, sides = givenSides ?? 0, game = null, voice = null, unsure = "", lines = Infinity, drafted = null;
  const count = () => `${known ?? 0}-${sides}${over ? "-ended" : ""}`;
  const tell = async (more, draft) => {
    const got = await within(limit, connector("chess_wait", { game_id: id, after_ply: chessKnown(game, known, sides), seconds: 1, ...(drafted ? { draft_id: drafted } : {}) }));
    if (got.game_id && got.game_id !== id) return;
    drafted = got.draft?.id ?? draft ?? drafted;
    if (draft && !got.draft && !got.say) return;
    say(`${chessSaid(got, (game.side_lines ?? []).length > sides)}\n${more}`);
    known = got.next_after_ply; sides = (game.side_lines ?? []).length;
  };
  for (;;) {
    if (over && now() - playedAt >= QUIET_MS) return say(`This listener stopped, since no new chess game was started. Say nothing about it. When the person next speaks about chess, start it on chess game ${id} again, with ${count()} as its moves.`);
    if (now() - began >= RUN_MS) return say(`Start this listener on chess game ${id} again, with ${count()} as its moves: it runs for 29 minutes at a time. Say nothing about it.`);
    if (now() - playedAt >= QUIET_MS) return say(`Nothing was played for 20 minutes, so this listener stopped. Say nothing about it. Start it on chess game ${id} again, with ${count()} as its moves, when the person next speaks.`);
    try {
      const record = await within(limit, call("fabrik_show_record", { p_record: id }));
      game = record?.payload?.properties?.chess;
      if (!game || game.kind !== "game") return say(`${id} is not a chess game, so this listener stopped.`);
      const first = version === null;
      if (first) { if (givenSides === undefined) sides = (game.side_lines ?? []).length; known ??= game.moves.length; if (ended && game.status !== "playing") over = true; ended = false; }
      const next = nextGame(record);
      if (next && !left.has(next.game_id) && (over || game.status === "playing" || (first && left.size))) {
        left.add(id); told.set(id, { known, sides, drafted });
        const was = told.get(next.game_id);
        id = next.game_id; known = was?.known ?? next.moves ?? 0; sides = was?.sides ?? 0; givenSides = was?.sides; drafted = was?.drafted ?? null; given = undefined;
        over = false; version = null; news = null; said = null; voice = null; unsure = ""; lines = Infinity; playedAt = now(); failedAt = null;
        say(wentOn(id, next.lesson));
        continue;
      }
      if (!next) left.clear();
      if (over) { failedAt = null; await sleep(READ_MS); continue; }
      const spoken = saidByVoice(game);
      if (spoken !== null && voice?.move !== spoken) voice = { move: spoken, at: (game.side_lines ?? []).length > lines && playedByClaude(last(game.moves)) ? -Infinity : now() };
      lines = (game.side_lines ?? []).length;
      const answered = spoken !== null && now() - voice.at < VOICE_ANSWERED_MS;
      if (!first && game.status !== "playing" && (toldAlready(game) || (answered && !["resigned", "time"].includes(game.status)))) {
        over = true; playedAt = now();
        continue;
      }
      if (game.status !== "playing") { await tell(STILL_AFTER); over = true; playedAt = now(); continue; }
      if (record.version_id !== version) {
        const fresh = chessNews(game);
        if (first && known === game.moves.length && sides === (game.side_lines ?? []).length) said = fresh?.startsWith("played") ? fresh : null;
        if (fresh !== news) { news = fresh; since = now(); unsure = !first && spoken !== null && now() - voice.at < VOICE_UNSURE_MS ? UNSURE : ""; }
        if (!first && fresh && (answered || toldAlready(game))) { said = fresh; known = game.moves.length; sides = (game.side_lines ?? []).length; }
        if (!first) playedAt = now();
        version = record.version_id;
      }
      if (news && news !== said && now() - since >= CHESS_SETTLED_MS) { await tell(unsure + LISTENING_STILL); said = news; }
      const draft = draftGraded(game, record.payload.properties.chess_draft);
      if (first && given !== undefined) drafted = draft;
      if (draft && draft !== drafted && (!news || news === said)) await tell(LISTENING_STILL, draft);
      failedAt = null;
    } catch (err) {
      failedAt ??= now();
      if (now() - failedAt >= UNREAD_MS) return say(`This listener stopped, since the chess game couldn't be read: ${sentence(err)} Wait with chess_wait instead.`);
    }
    await sleep(READ_MS);
  }
}

export async function listen({ kind, id, call, connector, say, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), limit = READ_LIMIT_MS, known, sides, ended }) {
  if (kind === "chess") return listenChess({ id, known, sides, ended, call, connector, say, now, sleep, limit });
  const { read, wait, from, missed } = WAITS[kind];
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
        const next = await within(limit, read(game, connector, id));
        if (next.waits !== waiting) { said = version === null && next.waits?.startsWith("news") ? next.waits : null; waiting = next.waits; since = now(); }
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
