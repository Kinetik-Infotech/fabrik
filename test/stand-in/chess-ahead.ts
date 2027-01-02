import { type Any, call, card, check, close, kit, textOf, v } from "./chess-kit.ts";

const game = async (id: string) => v(await call("chess_game", { game_id: id }));
const lines = (...ucis: string[][]) => ucis.map((uci, i) => ({ uci, score_cp: 30 - i * 10 }));
const claudePlays = async (gid: string, ply: number, uci: string, score: Record<string, unknown>) => {
  const reply = await card("card_chess_reply", { game_id: gid, ply, uci }), think = v(reply)?.count < ply ? v(reply)?.claude_turn?.think_ms ?? 0 : 0;
  if (think) { kit.skipped += think; await card("card_chess_reply", { game_id: gid, ply }); }
  return card("card_chess_save", { game_id: gid, move: { ply, uci, ...score }, moved_ms_ago: 0 });
};

try {
  const lookIn = async (args: Record<string, unknown>) => { const s = await call("show_chess", args); kit.pass = s._meta?.pass ?? kit.pass; return v(s)?.game_id as string; };
  const look = (gid: string, moves: string[], more: Record<string, unknown> = {}) => call("chess_move", { game_id: gid, what_if: moves, ...more });
  const saidTo = (r: Any) => r.isError ? { refused: textOf(r) } : JSON.parse(r.content[0].text);
  const askedOf = async (gid: string, plies: number) => {
    for (let i = 0; i < 60; i++) {
      const p = v(await card("card_chess_poll", { game_id: gid, since_ply: plies }));
      if (p?.ahead) return p.ahead;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const reply = (uci: string, score_cp: number, ...after: string[][]) => ({ uci: [uci], score_cp, lines: after.map((u, i) => ({ uci: u, score_cp: score_cp - i * 10 })) });
  const lookedBy = async (gid: string, plies: number, asking: Promise<Any>, answers: unknown[]) => {
    const q = await askedOf(gid, plies), saved = await card("card_chess_ahead", { game_id: gid, id: q?.id ?? "none", answers });
    return { q, saved, got: saidTo(await asking) };
  };
  const ag = await lookIn({ new_game: true, rating: 800 });
  const noKing = saidTo(await look(ag, ["Kd4"])), noPly = saidTo(await look(ag, ["d4"], { from_ply: 4 })), twoAsks = saidTo(await look(ag, ["d4"], { resign: true }));
  const firstLook = await lookedBy(ag, 0, look(ag, ["d4"]), [
    reply("g8f6", 40, ["c2c4", "e7e6", "g1f3", "d7d5", "b1c3"], ["g1f3", "d7d5"]), reply("d7d5", 30, ["c2c4", "d5c4", "e2e3", "b7b5", "a2a4", "c7c6", "a4b5"]), reply("e7e5", 120, ["d4e5"])]);
  const secondCard = v(await card("card_chess_ahead", { game_id: ag, id: firstLook.q?.id, answers: [reply("e7e5", 0)] }));
  const askedAgain = saidTo(await look(ag, ["d4"])), afterLook = await game(ag);
  check("a what-if move is refused when it isn't legal, when it starts past the last move and beside another request, and nothing is asked of the card",
    /Nothing was looked at\. Kd4 is not a legal move/.test(noKing.refused) && /has 0 moves/.test(noPly.refused) && /Give one of/.test(twoAsks.refused), { noKing, noPly, twoAsks });
  check("a what-if move comes back with Claude's answers, best for Claude first, and what follows each, and plays nothing",
    firstLook.q?.fen.startsWith("rnbqkbnr/pppppppp/8/8/3P4/") && firstLook.got.looked === true && JSON.stringify(firstLook.got.ahead.tried) === JSON.stringify([{ by: "person", move: "pawn to d4" }])
      && firstLook.got.ahead.answers.map((x: { by: string; move: string; score: string }) => `${x.by} ${x.move} ${x.score}`).join() === "claude pawn to d5 +0.30,claude knight to f6 +0.40,claude pawn to e5 +1.20"
      && firstLook.got.ahead.answers[1].lines[0].moves.join(" ") === "Nf6 c4 e6 Nf3 d5" && /You looked ahead/.test(firstLook.got.act) && /don't name a better move/.test(firstLook.got.act) && afterLook?.moves.length === 0, { firstLook, afterLook });
  check("a line of a look ahead stops five moves on, unless a piece is being taken, and says what each side loses",
    firstLook.got.ahead.answers[0].lines[0].moves.join(" ") === "d5 c4 dxc4 e3 b5" && firstLook.got.ahead.answers[0].lines[0].person_loses.join() === "pawn" && firstLook.got.ahead.answers[0].lines[0].claude_loses.length === 0
      && firstLook.got.ahead.answers[2].lines[0].moves.join(" ") === "e5 dxe5", firstLook.got.ahead);
  check("a look ahead on the person's turn is one hint, and the same question again is answered from what was saved",
    firstLook.got.hint_recorded === true && JSON.stringify(v(firstLook.saved)?.hints) === "[0]" && JSON.stringify(askedAgain.ahead) === JSON.stringify(firstLook.got.ahead) && JSON.stringify(afterLook?.hints) === "[0]", { saved: v(firstLook.saved), hints: afterLook?.hints });

  check("a second card that worked out the same look is told it is saved, and what was saved first stays",
    JSON.stringify(secondCard?.hints) === "[0]" && JSON.stringify(askedAgain.ahead) === JSON.stringify(firstLook.got.ahead), secondCard);

  await card("card_chess_save", { game_id: ag, move: { ply: 1, uci: "e2e4", score_cp: 30, lines: lines(["e7e5"]) } });
  await claudePlays(ag, 2, "e7e5", { score_cp: 30, lines: lines(["g1f3", "b8c6"]) });
  const backThen = await lookedBy(ag, 2, look(ag, ["e4"], { from_ply: 0 }), [reply("e7e5", 30, ["g1f3", "b8c6"]), reply("c7c5", 35, ["g1f3", "d7d6"])]);
  const instead = await lookedBy(ag, 2, look(ag, ["d4"], { from_ply: 0 }), [reply("d7d5", 30, ["c2c4", "e7e6"])]);
  const toNow = saidTo(await look(ag, ["e4", "e5"], { from_ply: 0 })), afterBack = await game(ag);
  check("a look from an earlier move of a game in play stops at the position on the board, never names the best move there, and is no hint",
    backThen.got.ahead.answers[0].lines[0].moves.join(" ") === "e5" && !JSON.stringify(backThen.got.ahead).includes("Nf3") && backThen.got.hint_recorded === undefined
      && instead.got.ahead.answers[0].lines[0].moves.join(" ") === "d5 c4 e6" && /lead to the position on the board now/.test(toNow.refused) && JSON.stringify(afterBack?.hints) === "[0]", { backThen, instead, toNow, hints: afterBack?.hints });
  const wrongLook = look(ag, ["Nc3"]), wrongQ = await askedOf(ag, 2);
  const notLegal = await card("card_chess_ahead", { game_id: ag, id: wrongQ?.id, answers: [reply("e2e4", 0)] });
  await card("card_chess_save", { game_id: ag, move: { ply: 3, uci: "g1f3", score_cp: 30, lines: lines(["b8c6"]) } });
  const tooLate = await card("card_chess_ahead", { game_id: ag, id: wrongQ?.id, answers: [reply("g8f6", 0)] }), movedOn = saidTo(await wrongLook);
  check("the card can't save an answer that isn't a legal move; a move the person makes meanwhile is kept, ends the look, and is what Claude says",
    /isn't a legal move/.test(textOf(notLegal)) && /has moved on/.test(textOf(tooLate)) && movedOn.looked === false && movedOn.say === "You played knight to f3." && movedOn.ahead === undefined
      && JSON.stringify((await game(ag))?.hints) === "[0]", { notLegal: textOf(notLegal), tooLate: textOf(tooLate), movedOn });
  const onMine = look(ag, ["d4"], { from_ply: 0 });
  await claudePlays(ag, 4, "b8c6", { score_cp: 30, lines: lines(["f1b5", "a7a6", "b5a4"]) });
  const mineFirst = saidTo(await onMine);
  check("asked on Claude's turn, even about an earlier position, Claude's move comes first and nothing is looked at yet", /I played knight to c6/.test(mineFirst.say) && /Your own move came first/.test(mineFirst.act) && mineFirst.ahead === undefined, mineFirst);
  const unanswered = async (gid: string, moves: string[], more: Record<string, unknown> = {}) => {
    const asking = look(gid, moves, more);
    await askedOf(gid, (await game(gid)).moves.length);
    kit.skipped += 12_000;
    return saidTo(await asking);
  };
  const noLines = await unanswered(ag, ["h4"]), hintsNone = (await game(ag))?.hints, fromLines = await unanswered(ag, ["Bb5"]), hintsSaved = (await game(ag))?.hints;
  check("with the card closed Claude asks for the board and no hint is kept; a move that a saved line starts with is answered from it, as a hint",
    noLines.looked === false && noLines.say === "Open the board so I can look ahead." && JSON.stringify(hintsNone) === "[0]" && fromLines.looked === true && fromLines.card_closed === true
      && fromLines.ahead.answers.length === 1 && fromLines.ahead.answers[0].lines[0].moves.join(" ") === "a6 Ba4" && /only what was saved before/.test(fromLines.act) && JSON.stringify(hintsSaved) === "[0,4]", { noLines, hintsNone, fromLines, hintsSaved });
  const yours = await lookedBy(ag, 4, look(ag, ["d4", "exd4"]), [reply("f3d4", 20, ["c6d4", "d1d4"])]);
  check("after Claude's own answer is tried, what comes first is called the person's best answer, not Claude's", yours.got.ahead.answers[0].by === "person" && /the person's best answer, which comes first/.test(yours.got.act), yours);
  const older = look(ag, ["a3"]), olderAsked = await askedOf(ag, 4), newer = look(ag, ["h3"]), replaced = saidTo(await older);
  const newerLook = await lookedBy(ag, 4, newer, [reply("a7a6", 0)]);
  check("a look that a later one replaces says so, and the later one is answered", !!olderAsked && replaced.looked === false && /a later one took its place/.test(replaced.act) && newerLook.got.ahead?.answers[0].move === "pawn to a6", { replaced, newerLook });
  const undone = look(ag, ["a3"]);
  await askedOf(ag, 4);
  await card("card_chess_take_back", { game_id: ag });
  const backMeanwhile = saidTo(await undone);
  check("moves taken back while Claude looks end the look, and Claude is told so", backMeanwhile.looked === false && backMeanwhile.moves === 2 && /Moves were taken back/.test(backMeanwhile.act), backMeanwhile);
  await card("card_chess_save", { game_id: ag, resign: true });
  const ended = await lookedBy(ag, 2, look(ag, ["e4"], { from_ply: 0 }), [reply("e7e5", 30, ["g1f3", "b8c6"])]);
  const turned = await lookIn({ new_game: true, rating: 800 });
  for (const [i, uci] of ["f2f3", "e7e5", "a2a3", "b8c6"].entries()) {
    if (i % 2) await claudePlays(turned, i + 1, uci, { score_cp: 0, lines: lines(["a2a3"]) }); else await card("card_chess_save", { game_id: turned, move: { ply: i + 1, uci, score_cp: 0, lines: lines(["e7e5"]) } });
  }
  const otherWay = saidTo(await look(turned, ["a3", "Nc6", "f3", "e5"], { from_ply: 0 }));
  check("moves that reach the board now in another order are refused, and it is no hint", /lead to the position on the board now/.test(otherWay.refused) && JSON.stringify((await game(turned))?.hints) === "[]", otherWay);
  const loses = await lookedBy(turned, 4, look(turned, ["g4"]), [{ uci: ["d8h4"], score_cp: -100_000, lines: [] }, reply("d7d5", -100, ["d2d3"])]);
  check("an answer of Claude's that mates says so, in words and never as a score", loses.got.ahead.score === "checkmate" && loses.got.ahead.answers[0].ends_the_game === "Checkmate." && loses.got.ahead.answers[0].score === undefined
    && loses.got.ahead.answers[0].lines[0].ends_the_game === "Checkmate.", loses.got.ahead);
  const mated = await lookIn({ new_game: true, rating: 800 });
  for (const [i, uci] of ["e2e4", "f7f6", "d2d4", "g7g5", "d1h5"].entries()) {
    const score = i === 4 ? { score_cp: 100_000, lines: [] } : { score_cp: 300, lines: lines(["a2a3"]) };
    if (i === 4) {
      const mates = saidTo(await look(mated, ["Qh5"]));
      check("a move that would end the game needs no look, and is kept as a hint on the person's turn", mates.ahead?.ended === "Checkmate." && mates.hint_recorded === true && /end the game, as ended says/.test(mates.act) && JSON.stringify((await game(mated))?.hints) === "[4]", { mates });
    }
    if (i % 2) await claudePlays(mated, i + 1, uci, score); else await card("card_chess_save", { game_id: mated, move: { ply: i + 1, uci, ...score } });
  }
  const pastMate = saidTo(await look(mated, ["Qh5"], { from_ply: 4 }));
  check("in a finished game the whole line is given, with no hint and no position line to repeat, and a move that mates needs no look",
    ended.got.ahead.answers[0].lines[0].moves.join(" ") === "e5 Nf3 Nc6" && ended.got.hint_recorded === undefined && ended.got.next === null && !/position line/.test(ended.got.act)
      && pastMate.ahead?.ended === "Checkmate." && pastMate.ahead.answers.length === 0, { ended, pastMate });

  const mist = await lookIn({ training: true, new_game: true });
  await card("card_chess_save", { game_id: mist, move: { ply: 1, uci: "e2e4", score_cp: 30, lines: lines(["e7e5"]) } });
  await claudePlays(mist, 2, "e7e5", { score_cp: 30, lines: lines(["g1f3", "b8c6"]) });
  await card("card_chess_save", { game_id: mist, move: { ply: 3, uci: "g2g4", score_cp: -330, mark: "blunder", lines: lines(["d7d5"]) } });
  await card("card_chess_reply", { game_id: mist, ply: 4, uci: "d7d5" });
  const waiting = v(await call("chess_wait", { game_id: mist, after_ply: 2 }));
  const leads = await lookedBy(mist, 3, look(mist, ["g4"], { from_ply: 2 }), [reply("d7d5", -330, ["e4d5", "d8d5"])]), stillWaits = await game(mist);
  check("a training mistake that waits tells Claude to look ahead at it first; the look is no hint, and the choice still waits",
    waiting?.act?.includes('call chess_move with what_if ["g4"] and from_ply 2') && leads.got.ahead?.cost === "3.6 pawns" && leads.got.hint_recorded === undefined && /take the move back or play on/.test(leads.got.act)
      && stillWaits?.moves.length === 3 && JSON.stringify(stillWaits.hints) === "[]", { act: waiting?.act, leads, hints: stillWaits?.hints });
  const nextOne = v(await card("card_chess_new", { game_id: mist }));
  const wrongGame = saidTo(await look(mist, ["Nf3"], { from_ply: 2 }));
  const notShown = await unanswered(ag, ["h4"], { from_ply: 0 });
  check("a look at a finished game while the card shows another asks Claude to open that game first", notShown.looked === false && notShown.card_closed === undefined && /Open it with show_chess/.test(notShown.next), notShown);
  check("a look ahead in a game the person left for another is refused, and the game on the card is given", /Nothing was looked at/.test(wrongGame.refused) && !!nextOne?.game_id && wrongGame.refused.includes(nextOne.game_id), { wrongGame, nextOne: nextOne?.game_id });
} finally {
  await close();
}
if (kit.failed) { console.log(`FAIL ${kit.failed} look ahead check(s)`); Deno.exit(1); }
