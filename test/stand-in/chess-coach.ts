import { type Any, call, card, check, close, kit, textOf, v } from "./chess-kit.ts";
import { Chess } from "../../setup/functions/_shared/vendor/chess.js-1.4.0/chess.js";

type Score = { score_cp?: number; mate?: number };
type Line = Score & { uci: string[] };
type Ply = [uci: string, score: Score & { mark?: "blunder" | "missed" }, ...lines: Line[]];
const cp = (score_cp: number): Score => ({ score_cp }), mateIn = (mate: number): Score => ({ mate });
const line = (score: Score, ...uci: string[]): Line => ({ uci, ...score });
const saidIn = (r: Any) => r.isError ? { refused: textOf(r) } : JSON.parse(r.content[0].text);
const show = async (args: Record<string, unknown>) => {
  const r = await call("show_chess", args);
  if (r.isError) throw new Error(textOf(r));
  kit.pass = r._meta?.pass ?? kit.pass;
  return { id: (v(r)?.game_id ?? r._meta.card_data.game_id) as string, text: textOf(r), data: r._meta?.card_data };
};
const START = [line(cp(30), "e2e4", "e7e5"), line(cp(28), "d2d4", "d7d5"), line(cp(25), "g1f3", "d7d5")];
async function play(id: string, plies: Ply[], from = 1): Promise<void> {
  for (const [i, [uci, score, ...lines]] of plies.entries()) {
    const ply = from + i, move = { ply, uci, ...score, lines };
    const person = ply % 2 === 1;
    if (!person) {
      const r = await card("card_chess_reply", { game_id: id, ply, uci });
      if (r.isError) throw new Error(`${uci}: ${textOf(r)}`);
    }
    const saved = await card("card_chess_save", { game_id: id, move, moved_ms_ago: 0, ...(person ? {} : { kept: true }), ...(ply === 1 ? { start_lines: START } : {}) });
    if (saved.isError) throw new Error(`${uci}: ${textOf(saved)}`);
  }
}
const wait = async (id: string, after: number) => saidIn(await call("chess_wait", { game_id: id, after_ply: after, seconds: 1 }));
const game = async (plies: Ply[], args: Record<string, unknown> = { minutes: 0 }) => {
  const { id } = await show({ new_game: true, ...args });
  await play(id, plies);
  return { id, told: await wait(id, Math.max(0, plies.length - 2 + plies.length % 2)) };
};
const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
const REACTS = /^Coach is on, so react first to the person's last move/;

try {
  const centre: Ply[] = [["e2e4", cp(30), line(cp(30), "d7d5", "e4d5")], ["d7d5", cp(60), line(cp(60), "e4d5", "d8d5", "b1c3")]];
  const queen: Ply[] = [...centre, ["e4d5", cp(60), line(cp(60), "d8d5", "b1c3")], ["d8d5", cp(60), line(cp(60), "b1c3", "d5a5"), line(cp(20), "d2d4", "e7e5")], ["b1c3", cp(60), line(cp(60), "d5a5", "d2d4")], ["d5a5", cp(60), line(cp(60), "d2d4", "g8f6")]];
  const off = await game(centre);
  check("coach mode starts off: Claude says the moves, with no praise or criticism", off.told.coaching === undefined && /^Say the moves aloud/.test(off.told.act), off.told);
  const asked = saidIn(await call("chess_progress", { coach: true }));
  check("the person asks to be coached, and it is kept with their progress", asked.coach === true && /coach mode is on/.test(asked.saved), asked);
  const centred = await game(centre), queened = await game(queen);
  check("the game's first move is graded from the starting position, with what it did and what Claude's answer did",
    same(centred.told.coaching, { move: "pawn to e4", grade: "best", did: { takes_the_centre: true }, my_answer: { move: "pawn to d5", did: { attacks: ["your pawn on e4"], takes_the_centre: true } } }) && REACTS.test(centred.told.act)
      && /Silly is the move, never the person/.test(centred.told.act) && /Don't name a better move unless they ask/.test(centred.told.act), centred.told);
  check("a move that attacks Claude's queen says so, and the third good move in a row is counted",
    same(queened.told.coaching, { move: "knight to c3", grade: "best", did: { attacks: ["my queen on d5"], brings_out: "your knight" }, good_moves_in_a_row: 3, my_answer: { move: "queen to a5", did: { moves_out_of_danger: "my queen" } } }), queened.told.coaching);
  const scholars: Ply[] = [["e2e4", cp(30), line(cp(30), "e7e5", "g1f3")], ["e7e5", cp(30), line(cp(30), "g1f3", "b8c6"), line(cp(20), "f1c4", "g8f6")], ["f1c4", cp(20), line(cp(20), "g8f6", "d2d3")], ["b8c6", cp(20), line(cp(20), "g1f3", "g8f6"), line(cp(10), "d1h5", "g7g6")],
    ["d1h5", cp(10), line(cp(10), "g7g6", "h5f3")], ["g8f6", mateIn(1), line(mateIn(1), "h5f7"), line(cp(20), "h5f3", "f8c5")]];
  const mated = await game([...scholars, ["h5f7", cp(100_000)]]);
  check("checkmate is praised before the game's end is said", mated.told.status === "checkmate" && mated.told.coaching.did.checkmate === true && mated.told.coaching.grade === "best"
    && /^Coach is on: first react to their last move, from coaching, in a few words\. Praise it only when its grade is best or good\. Say how the game ended/.test(mated.told.act), mated.told);
  const missed = await game([...scholars, ["d2d3", { ...cp(-800), mark: "blunder" }, line(cp(-800), "f6h5", "g1f3")], ["f6h5", cp(-800), line(cp(-800), "g1f3", "d7d6")]]);
  check("a forced mate missed is given with its length, and no move is named", same(missed.told.coaching, { move: "pawn to d3", grade: "blunder", did: {}, missed: { forced_mate: "mate in 1" }, my_answer: { move: "knight takes h5", did: { takes: "your queen" } } })
    && !/Qxf7|takes f7/.test(JSON.stringify(missed.told.coaching)), missed.told.coaching);
  const stays = await game([...scholars, ["a2a3", { ...cp(-700), mark: "blunder" }, line(cp(-700), "f6h5", "g1f3")], ["a7a6", mateIn(1), line(mateIn(1), "h5f7")]]);
  check("a forced mate the person can still play is never said to be missed", stays.told.coaching.grade === "blunder" && stays.told.coaching.missed === undefined, stays.told.coaching);
  const only = await game([["f2f4", cp(-20), line(cp(-20), "e7e5", "f4e5")], ["e7e5", cp(-20), line(cp(-20), "f4e5", "d7d6"), line(cp(-40), "e2e4", "e5f4")], ["f4e5", cp(-20), line(cp(-20), "d7d6", "e5d6")], ["d8h4", cp(300), line(cp(300), "g2g3", "h4e4")], ["g2g3", cp(300), line(cp(300), "h4e4", "g1f3")], ["h4e4", cp(300), line(cp(300), "g1f3", "b8c6")]]);
  check("the only legal move gets no grade and no praise", only.told.coaching.forced === true && !("grade" in only.told.coaching) && only.told.coaching.good_moves_in_a_row === undefined, only.told.coaching);
  const offered = await game([["e2e4", cp(30), line(cp(30), "g8f6", "e4e5")], ["g8f6", cp(40), line(cp(40), "e4e5", "f6d5"), line(cp(20), "b1c3", "d7d5")], ["d1h5", { ...cp(-700), mark: "blunder" }, line(cp(-700), "f6h5", "g1f3")]], { training: true });
  await card("card_chess_reply", { game_id: offered.id, ply: 4, uci: "f6h5" });
  const choice = await wait(offered.id, 2);
  check("in a training game a serious mistake is called silly in plain words, and the choice to take it back stays",
    choice.coaching.offer_take_back === true && choice.coaching.grade === "blunder" && /^Coach is on: say plainly that the move was silly, never that the person was/.test(choice.act) && /take the move back or play on/.test(choice.act) && !/kindly/.test(choice.act), choice);
  const piece: Ply[] = [["e2e4", cp(30), line(cp(30), "e7e5", "g1f3")], ["e7e5", cp(30), line(cp(30), "g1f3", "b8c6")], ["g1f3", cp(30), line(cp(30), "b8c6", "f1b5")], ["d8g5", cp(900), line(cp(900), "f3g5", "d7d6", "g5f3"), line(cp(50), "b1c3", "g5g6")]];
  const took = await game([...piece, ["f3g5", cp(900), line(cp(900), "d7d6", "g5f3")], ["d7d6", cp(900), line(cp(900), "g5f3", "b8c6")]]);
  check("a move that answers Claude's mistake says which, and isn't called the only move when another one holds", same(took.told.coaching.found, { answers_my_mistake: "queen to g5" }) && same(took.told.coaching.did, { takes: "my queen" }), took.told.coaching);
  const let_go = await game([...piece, ["b1c3", { ...cp(50), mark: "blunder" }, line(cp(50), "g5g6", "d2d4")], ["g5g6", cp(50), line(cp(50), "d2d4", "e5d4")]]);
  check("a piece the best line wins is given as missed once it is safe", same(let_go.told.coaching.missed, { wins: ["my queen"] }), let_go.told.coaching);
  const again = await game([...piece, ["b1c3", { ...cp(50), mark: "blunder" }, line(cp(50), "g5g6", "d2d4")], ["a7a6", cp(900), line(cp(900), "f3g5", "d7d6")]]);
  check("a piece the person can still take is never said to be missed", again.told.coaching.grade === "blunder" && again.told.coaching.missed === undefined, again.told.coaching);
  const onlyHolds = await game([["e2e4", cp(30), line(cp(30), "e7e5")], ["e7e5", cp(30), line(cp(30), "g1f3")], ["g1f3", cp(30), line(cp(30), "b8c6")], ["d8h4", cp(20), line(cp(20), "f3h4", "d7d6"), line(cp(-400), "b1c3", "h4e4")], ["f3h4", cp(20), line(cp(20), "d7d6")], ["d7d6", cp(20), line(cp(20), "h4f3")]]);
  check("the only move that holds is given as found", same(onlyHolds.told.coaching.found, { only_move: true }), onlyHolds.told.coaching);
  const blank = await game([["e2e4", cp(30), line(cp(30), "e7e5")], ["e7e5", cp(30)], ["g1f3", cp(30), line(cp(30), "b8c6")], ["b8c6", cp(30), line(cp(30), "f1b5")]]);
  check("with no score before the move, nothing is said of how good it was", blank.told.coaching.grade === null && blank.told.coaching.found === undefined && blank.told.coaching.missed === undefined, blank.told.coaching);
  const letGo: Ply[] = [...scholars, ["d2d3", { ...cp(-800), mark: "blunder" }, line(cp(-800), "f6h5", "g1f3")]];
  const unread = await show({ new_game: true, minutes: 0 });
  await play(unread.id, letGo);
  await card("card_chess_reply", { game_id: unread.id, ply: 8, uci: "a7a6" });
  const unreadTold = await wait(unread.id, 6);
  check("a forced mate that may still be there, since Claude's answer has no score, is never said to be missed", unreadTold.coaching.grade === "blunder" && unreadTold.coaching.missed === undefined, unreadTold.coaching);
  const late = await show({ new_game: true, minutes: 0 });
  await play(late.id, letGo);
  await card("card_chess_reply", { game_id: late.id, ply: 8, uci: "f6h5" });
  const [lateTold] = await Promise.all([wait(late.id, 6), new Promise((r) => setTimeout(r, 1200)).then(() => card("card_chess_save", { game_id: late.id, kept: true, move: { ply: 8, uci: "f6h5", ...cp(-800), lines: [line(cp(-800), "g1f3", "d7d6")] } }))]);
  check("after a bad move, Claude waits for its answer's score, then says the mate that was missed", same(lateTold.coaching.missed, { forced_mate: "mate in 1" }), lateTold.coaching);
  const begins = await game([...scholars.slice(0, 5), ["g8f6", mateIn(3), line(mateIn(3), "h5f3", "f8c5"), line(cp(20), "a2a3", "f6h5")], ["h5f3", mateIn(2), line(mateIn(2), "f8c5", "f3f6")], ["f8c5", mateIn(2), line(mateIn(2), "f3f6")]]);
  check("a move that begins a forced mate is praised, and the mate still to play isn't told", begins.told.coaching.grade === "best" && !/mate/.test(JSON.stringify(begins.told.coaching)), begins.told.coaching);
  const unscoredMate = await show({ new_game: true, minutes: 0 });
  await play(unscoredMate.id, scholars);
  await card("card_chess_save", { game_id: unscoredMate.id, move: { ply: 7, uci: "h5f7" }, moved_ms_ago: 0 });
  const matedAtOnce = await wait(unscoredMate.id, 6);
  check("a checkmate told before the card scores it is graded best", matedAtOnce.status === "checkmate" && matedAtOnce.coaching.grade === "best" && matedAtOnce.coaching.did.checkmate === true, matedAtOnce.coaching);
  const twoTake: Ply[] = [["e2e4", cp(30), line(cp(30), "e7e5")], ["e7e5", cp(30), line(cp(30), "g1f3")], ["g1f3", cp(30), line(cp(30), "b8c6")], ["a7a6", cp(60), line(cp(60), "d2d4", "e5d4")], ["d2d4", cp(60), line(cp(60), "e5d4")], ["d8g5", cp(900), line(cp(900), "f3g5", "a6a5"), line(cp(600), "c1g5", "f7f6")]];
  const otherWay = await game([...twoTake, ["c1g5", { ...cp(600), mark: "blunder" }, line(cp(600), "f7f6", "f3d2", "f6g5")], ["f7f6", cp(600), line(cp(600), "f3d2", "f6g5")]]);
  check("a piece the person took another way isn't said to be missed", otherWay.told.coaching.did.takes === "my queen" && otherWay.told.coaching.missed === undefined, otherWay.told.coaching);
  const elsewhere = await game([...twoTake, ["f3g1", { ...cp(50), mark: "blunder" }, line(cp(50), "g5g6")], ["a6a5", cp(900), line(cp(900), "c1g5", "a5a4")]]);
  check("a piece the person can still take with another piece is never said to be missed", elsewhere.told.coaching.grade === "blunder" && elsewhere.told.coaching.missed === undefined, elsewhere.told.coaching);
  const trained = await game([...piece, ["b1c3", cp(50), line(cp(50), "g5g6", "d2d4")], ["a7a6", cp(900), line(cp(900), "f3g5", "d7d6")]], { training: true });
  check("in a training game, a chance still there to play gives no cost and no better move", trained.told.coaching.grade === "poor" && trained.told.coaching.cost === undefined && trained.told.coaching.better_move === undefined, trained.told.coaching);
  const lost = await game([["e2e4", cp(30), line(cp(30), "e7e5")], ["e7e5", cp(30), line(cp(30), "g1f3")], ["g1f3", cp(-480), line(cp(-480), "b8c6")], ["d8h4", cp(-500), line(cp(-500), "f3h4", "d7d6"), line(cp(-800), "b1c3", "h4e4")], ["f3h4", cp(-500), line(cp(-500), "d7d6")], ["d7d6", cp(-500), line(cp(-500), "h4f3")]]);
  check("in a lost position no move is said to be the only one that holds", lost.told.coaching.grade === "best" && lost.told.coaching.found?.only_move === undefined, lost.told.coaching);
  const keptOn = saidIn(await call("chess_move", { game_id: offered.id, play_on: true }));
  check("once the person plays on, the move called silly already isn't called silly again", /^You have reacted to the person's move already/.test(keptOn.act) && !/react first/.test(keptOn.act), keptOn);
  const checked = await game([["f2f4", cp(-20), line(cp(-20), "e7e5", "f4e5")], ["e7e5", cp(-20), line(cp(-20), "f4e5", "d7d6")], ["f4e5", cp(-20), line(cp(-20), "d7d6", "e5d6")], ["d8h4", cp(300), line(cp(300), "g2g3", "h4e4")]], { training: true });
  await call("chess_move", { game_id: checked.id, draft_mode: true });
  await card("card_chess_draft", { game_id: checked.id, draft: { ply: 5, uci: "g2g3", grade: "best", score_cp: 300, lines: [line(cp(300), "h4e4")], rank: 1, of: 1 } });
  const onlyDraft = await wait(checked.id, 4);
  check("a draft that is the only legal move gets no praise", onlyDraft.draft?.legal_moves === 1 && /It is the only legal move, so don't praise it/.test(onlyDraft.act) && !/praise the draft first/.test(onlyDraft.act), onlyDraft);
  const puzzle = await show({ lesson: "forks" }), right = puzzle.data.game.drill.line as string[];
  await card("card_chess_save", { game_id: puzzle.id, move: { ply: 2, uci: right[1], score_cp: 0 }, moved_ms_ago: 0 });
  await card("card_chess_reply", { game_id: puzzle.id, ply: 3, uci: right[2] });
  const solving = await wait(puzzle.id, 1);
  check("a right move in a puzzle is praised for what it does, with no grade and nothing of the next move",
    solving.coaching.grade === null && typeof solving.coaching.did === "object" && /^Coach is on, so praise it, and say what it does, from coaching's did\. It is a puzzle/.test(solving.act) && /Never name the next move/.test(solving.act), solving);
  const { toldOf } = await import(new URL("../../setup/functions/fabrik-apps/chess.ts", import.meta.url).href);
  const inCheck = new Chess(), steps = ["f2f4", "e7e5", "a2a3", "d8h4", "g2g3", "h4g3", "h2g3"].map((uci, i) => { const fen = inCheck.fen(), m = inCheck.move({ from: uci.slice(0, 2), to: uci.slice(2) }) as Any; return { ply: i + 1, uci, san: m.san, by: i % 2 ? "claude" : "person", fen_after: inCheck.fen(), fen }; });
  const forcedPuzzle = { ...puzzle.data.game, start_fen: steps[3].fen, person_colour: "white", status: "playing", side_lines: [], moves: steps.slice(3, 6).map((m, i) => ({ ...m, ply: i + 1 })), drill: { ...puzzle.data.game.drill, line: steps.slice(3).map((m) => m.uci) } };
  const forcedTold = toldOf(forcedPuzzle, 1, { coach: true });
  check("the only legal move in a puzzle gets no praise from coach mode", forcedTold.coaching.forced === true && !/praise it/.test(forcedTold.act) && /^It is a puzzle/.test(forcedTold.act), forcedTold);
  const ending = await show({ lesson: "two-rooks" }), eb = new Chess(ending.data.game.start_fen), rook = eb.moves({ verbose: true }).find((m: Any) => m.piece === "r") as Any;
  await card("card_chess_save", { game_id: ending.id, move: { ply: 1, uci: rook.from + rook.to, mate: 5, lines: [] }, start_lines: [line(mateIn(5), rook.from + rook.to)], moved_ms_ago: 0 });
  eb.move(rook); const king = eb.moves({ verbose: true })[0] as Any;
  await card("card_chess_reply", { game_id: ending.id, ply: 2, uci: king.from + king.to });
  const inEnding = await wait(ending.id, 0);
  check("a move in a lesson is coached towards its goal, and keeping a forced mate isn't said to be finding one",
    /Coach is on: react to each move the person makes/.test(ending.text) && REACTS.test(inEnding.act) && /lesson\.goal and lesson\.idea in mind/.test(inEnding.act) && inEnding.coaching.grade === "best" && inEnding.coaching.found === undefined, { text: ending.text, inEnding });
  const drafted = await show({ new_game: true, draft: true }), graded = { ply: 1, uci: "e2e4", grade: "best", score_cp: 30, lines: [line(cp(30), "e7e5")], rank: 1, of: 20 };
  await card("card_chess_draft", { game_id: drafted.id, draft: graded, start_lines: START });
  const heldUp = await wait(drafted.id, 0);
  await call("chess_move", { game_id: drafted.id, confirm: true });
  await card("card_chess_reply", { game_id: drafted.id, ply: 2, uci: "e7e5" });
  const confirmed = await wait(drafted.id, 0);
  check("a good draft is praised before it is played, and is graded as well once it is", same(heldUp.draft.did, { takes_the_centre: true }) && /^Coach is on: when the grade is best or good, praise the draft first/.test(heldUp.act)
    && confirmed.coaching.grade === "best" && /^The person confirmed the move they drafted/.test(confirmed.act), { heldUp, confirmed });
  const plainStart = await show({ new_game: true, coach: false, minutes: 0 }), cardNo = await call("card_call", { card: "chess", name: "card_chess_coach", arguments: { on: true, pass: "no" } }), cardOn = v(await card("card_chess_coach", { on: true }));
  const offAgain = v(await card("card_chess_new", { game_id: plainStart.id, coach: false })), onAgain = v(await card("card_chess_new", { game_id: offAgain.game_id, coach: true })), kept = v(await card("card_chess_new", { game_id: onAgain.game_id }));
  const readBack = saidIn(await call("chess_game", { game_id: queened.id })), stopped = saidIn(await call("chess_progress", { coach: false })), quiet = saidIn(await call("chess_game", { game_id: queened.id }));
  check("show_chess, the card's switch and New game each turn coach mode on or off for later games too, and only the card calls the card's tool",
    !/Coach is on/.test(plainStart.text) && cardNo.isError === true && cardOn?.progress?.coach === true && offAgain.progress.coach === false && onAgain.progress.coach === true && kept.progress.coach === true, { cardNo, cardOn, offAgain: offAgain.progress, onAgain: onAgain.progress });
  check("chess_game gives the coaching of a game in play while coach mode is on, and none once it is off", readBack.coach === true && readBack.coaching.did.attacks.join() === "my queen on d5" && stopped.coach === false && quiet.coaching === undefined, { readBack: readBack.coaching, quiet: quiet.coaching });
} finally {
  await close();
}
if (kit.failed) { console.log(`FAIL ${kit.failed} coach check(s)`); Deno.exit(1); }
