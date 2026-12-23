import { rank, shuffled } from "./poker-rules.ts";

export const RANKS = "23456789TJQKA", SUITS = "cdhs";
export const CARD = /^[2-9TJQKA][cdhs]$/;
export const DECK: string[] = [...RANKS].flatMap((r) => [...SUITS].map((s) => r + s));
export const RANGE_MOST = 12;

export const distinct = (cards: string[]) => cards.every((c) => CARD.test(c)) && new Set(cards).size === cards.length;

export function rangeHands(range: string[], known: string[]): string[][] | string {
  const out: string[][] = [], seen = new Set<string>(), taken = new Set(known);
  const add = (a: string, b: string) => {
    if (taken.has(a) || taken.has(b) || a === b) return;
    const key = [a, b].sort().join("");
    if (!seen.has(key)) { seen.add(key); out.push([a, b]); }
  };
  for (const raw of range) {
    const w = raw.trim();
    if (/^[2-9TJQKA][cdhs][2-9TJQKA][cdhs]$/.test(w)) { add(w.slice(0, 2), w.slice(2)); continue; }
    const m = /^([2-9TJQKA])([2-9TJQKA])([so]?)$/.exec(w);
    if (!m) return `"${w}" names no hand. Write a pair as AA, two ranks as AKs (same suit) or AKo (different suits), or two cards as AsKd.`;
    const [, r1, r2, kind] = m;
    if (r1 === r2 && kind) return `"${w}" is a pair: write it as ${r1}${r2}.`;
    for (const s1 of SUITS) for (const s2 of SUITS) {
      if (r1 === r2 && s1 >= s2) continue;
      if (kind === "s" && s1 !== s2) continue;
      if (kind === "o" && s1 === s2) continue;
      add(r1 + s1, r2 + s2);
    }
  }
  return out;
}

export const SHOWDOWNS_MOST = 4000;

export function exactChance(hand: string[], board: string[], opponents: string[][]): number {
  let won = 0, played = 0;
  const quota = Math.max(1, Math.floor(SHOWDOWNS_MOST / Math.max(1, opponents.length)));
  for (const opp of opponents) {
    const rest = DECK.filter((c) => !hand.includes(c) && !board.includes(c) && !opp.includes(c));
    const missing = 5 - board.length;
    const all: string[][] = missing === 0 ? [[]] : missing === 1 ? rest.map((c) => [c])
      : rest.flatMap((c, i) => rest.slice(i + 1).map((d) => [c, d]));
    const boards = all.length <= quota ? all : Array.from({ length: quota }, (_, i) => all[Math.floor(i * all.length / quota)]);
    for (const more of boards) {
      const full = [...board, ...more];
      const mine = rank([...hand, ...full]).value, theirs = rank([...opp, ...full]).value;
      won += mine > theirs ? 1 : mine === theirs ? 0.5 : 0;
      played++;
    }
  }
  return played ? won / played : 0;
}

export function outs(hand: string[], board: string[], opponent: string[]): string[] {
  const rest = DECK.filter((c) => !hand.includes(c) && !board.includes(c) && !opponent.includes(c));
  return rest.filter((c) => rank([...hand, ...board, c]).value > rank([...opponent, ...board, c]).value);
}

export const priceOf = (pot: number, toCall: number) => toCall <= 0 ? 0 : toCall / (pot + toCall);

export type Spot = {
  kind: "winner" | "decision" | "outs";
  cards?: string[];
  board: string[];
  hands?: string[][];
  against?: { hand?: string[]; range?: string[] };
  pot?: number; to_call?: number;
};

export function checkSpot(s: Spot): string | null {
  const all = [...(s.cards ?? []), ...s.board, ...(s.hands ?? []).flat(), ...(s.against?.hand ?? [])];
  if (!distinct(all)) return "A card in the spot isn't a real card, such as As or Td, or comes twice.";
  if (s.kind === "winner") {
    if (!s.hands || s.hands.length < 2 || s.hands.length > 4 || s.hands.some((h) => h.length !== 2)) return "A which-hand-wins lesson gives two to four hands of two cards each.";
    if (s.board.length !== 5) return "A which-hand-wins lesson gives the whole board, five cards.";
    return null;
  }
  if (!s.cards || s.cards.length !== 2) return "Give the person's two cards.";
  if (s.kind === "outs") {
    if (s.board.length !== 3 && s.board.length !== 4) return "An outs lesson is on the flop or the turn: three or four board cards.";
    if (!s.against?.hand || s.against.hand.length !== 2) return "An outs lesson gives the opponent's two cards.";
    if (rank([...s.cards, ...s.board]).value > rank([...s.against.hand, ...s.board]).value) return "The person's hand already wins here, so it has no outs to count.";
    return null;
  }
  if (s.board.length !== 3 && s.board.length !== 4) return "A fold, call or raise lesson is on the flop or the turn: three or four board cards.";
  if (!s.pot || s.pot < 1 || !s.to_call || s.to_call < 1) return "A fold, call or raise lesson gives the pot and the bet to call, each 1 or more.";
  if (!s.against?.hand === !s.against?.range) return "Give the opponent's hand or a range of hands, one of the two.";
  const opp = opponentsOf(s);
  if (typeof opp === "string") return opp;
  if (!opp.length) return "The range holds no hand once the known cards are taken out.";
  if (opp.length > RANGE_MOST) return `The range holds ${opp.length} hands once the known cards are taken out: give ${RANGE_MOST} or fewer.`;
  return null;
}

export function opponentsOf(s: Spot): string[][] | string {
  if (s.against?.hand) return [s.against.hand];
  return rangeHands(s.against?.range ?? [], [...(s.cards ?? []), ...s.board]);
}

export type Judged = { judged: "right" | "wrong"; right: string; why: Record<string, unknown> };

export function judge(s: Spot, given: string): Judged | string {
  const said = given.trim().toLowerCase();
  if (s.kind === "winner") {
    const values = s.hands!.map((h) => rank([...h, ...s.board]));
    const best = Math.max(...values.map((v) => v.value));
    const winners = values.flatMap((v, i) => v.value === best ? [i + 1] : []);
    const n = Number(said.replace(/^hand\s*/, ""));
    if (!Number.isInteger(n) || n < 1 || n > s.hands!.length) return `Answer with the winning hand's number, 1 to ${s.hands!.length}.`;
    return { judged: winners.includes(n) ? "right" : "wrong", right: winners.map((w) => `hand ${w}`).join(" and "),
      why: { hands: values.map((v, i) => ({ hand: i + 1, name: v.name })), split: winners.length > 1 } };
  }
  if (s.kind === "outs") {
    const found = outs(s.cards!, s.board, s.against!.hand!);
    const n = Number(said);
    if (!Number.isInteger(n) || n < 0) return "Answer with a number of outs.";
    return { judged: n === found.length ? "right" : "wrong", right: String(found.length), why: { outs: found } };
  }
  if (!["fold", "call", "raise"].includes(said)) return "Answer fold, call or raise.";
  const opp = opponentsOf(s);
  if (typeof opp === "string") return opp;
  const chance = exactChance(s.cards!, s.board, opp), price = priceOf(s.pot!, s.to_call!);
  const ok = said === "fold" ? chance < price : said === "call" ? chance >= price : chance >= price && chance >= 0.5;
  const best = chance < price ? "fold" : chance >= 0.5 ? "raise" : "call";
  return { judged: ok ? "right" : "wrong", right: best === "raise" ? "raise, or call" : best,
    why: { chance: Math.round(chance * 1000) / 1000, price: Math.round(price * 1000) / 1000, opponent_hands: opp.length } };
}


export const DEALT_TOPICS: Record<Spot["kind"], string> = { winner: "Hand rankings", outs: "Outs", decision: "Pot odds" };

export type Dealt = { topic: string; question: string; spot: Spot };

const DEAL_TRIES = 400;

export function dealtLesson(kind: Spot["kind"], random: (bound: number) => number): Dealt {
  const topic = DEALT_TOPICS[kind];
  for (let tries = 0; tries < DEAL_TRIES; tries++) {
    const deck = shuffled(random);
    const take = (n: number) => deck.splice(0, n);
    if (kind === "winner") {
      const hands = [take(2), take(2), take(2)], board = take(5);
      const values = hands.map((h) => rank([...h, ...board]).value), best = Math.max(...values);
      if (values.filter((v) => v === best).length !== 1) continue;
      return { topic, question: "Three hands see the whole board. Which hand wins?", spot: { kind, board, hands } };
    }
    const cards = take(2), against = take(2), board = take(random(2) === 0 ? 3 : 4);
    const next = board.length === 3 ? "turn" : "river";
    if (kind === "outs") {
      if (rank([...cards, ...board]).value >= rank([...against, ...board]).value) continue;
      const n = outs(cards, board, against).length;
      if (n < 2 || n > 15) continue;
      return { topic, question: `Their cards are face up. How many cards on the ${next} make your hand the winner?`, spot: { kind, cards, board, against: { hand: against } } };
    }
    const before = [40, 60, 80, 100, 120, 160, 200][random(7)], bet = Math.round(before * [0.5, 0.75, 1][random(3)]);
    const pot = before + bet, chance = exactChance(cards, board, [against]);
    if (Math.abs(chance - priceOf(pot, bet)) < 0.05) continue;
    return { topic, question: `Their cards are face up. They bet ${bet} into a pot of ${before}, so the pot holds ${pot}. Fold, call or raise?`,
      spot: { kind, cards, board, against: { hand: against }, pot, to_call: bet } };
  }
  throw new Error(`No ${topic.toLowerCase()} lesson was dealt in ${DEAL_TRIES} tries.`);
}
