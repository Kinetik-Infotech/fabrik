export type Seat = {
  name: string;
  kind: "person" | "computer" | "claude";
  style?: { chart: "tight" | "loose" | "heads_up"; play: "bold" | "cautious" | "level" };
  chips: number;
  out: boolean;
};
export type Street = "preflop" | "flop" | "turn" | "river";
export type By = "dealer" | "card" | "voice" | "engine" | "claude";
export type Action = {
  seat: number;
  street: Street;
  action: "small_blind" | "big_blind" | "fold" | "check" | "call" | "bet" | "raise";
  to: number;
  added: number;
  all_in?: true;
  by: By;
};
export type Numbers = {
  seat: number;
  action_index: number;
  chance: number | null;
  price: number | null;
  position: string;
  players: number;
};
export type Pot = { amount: number; seats: number[]; winners: number[] };
export type Hand = {
  number: number;
  button: number;
  small_blind: number;
  big_blind: number;
  start_chips: number[];
  dealt: boolean[];
  actions: Action[];
  board: string[];
  street: Street | "done";
  shown: Record<string, [string, string]>;
  pots: Pot[];
  numbers: Numbers[];
  hints: number[];
};
export type SnapshotSeat = {
  start: number;
  chips: number;
  bet: number;
  total: number;
  folded: boolean;
  all_in: boolean;
  dealt: boolean;
};
export type Snapshot = {
  small_blind: number;
  big_blind: number;
  button: number;
  street: Street | "done";
  board: string[];
  seats: SnapshotSeat[];
  to_act: number | null;
  to_call: number;
  min_raise_to: number;
  max_to: number;
  pot: number;
  last_raise: number;
  acted: boolean[];
};
export type Move = {
  seat: number;
  action: "fold" | "check" | "call" | "bet" | "raise" | "all_in";
  to?: number;
};
export type Next = "act" | "flop" | "turn" | "river" | "showdown" | "won";
export type Legal = {
  seat: number;
  check: boolean;
  call: number;
  call_all_in: boolean;
  raise: { min_to: number; max_to: number } | null;
  said: string;
};

export const SMALL_BLIND = 10;
export const BIG_BLIND = 20;
const RANKS = "23456789TJQKA";
const SUITS = "cdhs";
const CARD = /^[2-9TJQKA][cdhs]$/;


export function shuffled(random: (bound: number) => number): string[] {
  const deck: string[] = [];
  for (const r of RANKS) for (const s of SUITS) deck.push(r + s);
  for (let i = deck.length - 1; i > 0; i--) {
    const j = random(i + 1);
    const card = deck[i];
    deck[i] = deck[j];
    deck[j] = card;
  }
  return deck;
}

export function cryptoRandom(bound: number): number {
  if (!Number.isInteger(bound) || bound < 1 || bound > 0x100000000) throw new Error(`cryptoRandom: bad bound ${bound}`);
  const limit = Math.floor(0x100000000 / bound) * bound;
  const word = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(word);
    if (word[0] < limit) return word[0] % bound;
  }
}


type State = {
  n: number;
  dealt: boolean[];
  start: number[];
  total: number[];
  bet: number[];
  folded: boolean[];
  allIn: boolean[];
  hasActed: boolean[];
  levelAt: number[];
  level: number;
  lastRaise: number;
  lastActor: number | null;
  bigBlindSeat: number | null;
};

function play(hand: Hand): State {
  const n = hand.dealt.length;
  const zeros = () => new Array(n).fill(0) as number[];
  const no = () => new Array(n).fill(false) as boolean[];
  const st: State = {
    n,
    dealt: hand.dealt.slice(),
    start: hand.start_chips.slice(),
    total: zeros(),
    bet: zeros(),
    folded: no(),
    allIn: no(),
    hasActed: no(),
    levelAt: zeros(),
    level: hand.street === "preflop" ? hand.big_blind : 0,
    lastRaise: hand.big_blind,
    lastActor: null,
    bigBlindSeat: null,
  };
  for (const a of hand.actions) {
    st.total[a.seat] += a.added;
    if (a.action === "fold") st.folded[a.seat] = true;
    if (a.action === "big_blind") st.bigBlindSeat = a.seat;
    if (a.street !== hand.street) continue;
    st.bet[a.seat] += a.added;
    if (a.action === "small_blind" || a.action === "big_blind") {
      st.level = Math.max(st.level, st.bet[a.seat]);
      continue;
    }
    st.hasActed[a.seat] = true;
    const now = st.bet[a.seat];
    if (now > st.level) {
      if (now - st.level >= st.lastRaise) st.lastRaise = now - st.level;
      st.level = now;
    }
    st.levelAt[a.seat] = st.level;
    st.lastActor = a.seat;
  }
  for (let i = 0; i < n; i++) st.allIn[i] = st.dealt[i] && !st.folded[i] && st.total[i] >= st.start[i];
  return st;
}

const chipsLeft = (st: State, i: number) => st.start[i] - st.total[i];
const liveSeats = (st: State) => range(st.n).filter((i) => st.dealt[i] && !st.folded[i]);
const actors = (st: State) => liveSeats(st).filter((i) => !st.allIn[i]);
function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}
function othersMax(st: State, s: number): number {
  let most = 0;
  for (const i of liveSeats(st)) if (i !== s) most = Math.max(most, st.bet[i]);
  return most;
}
function callTo(st: State, s: number): number {
  return actors(st).length >= 2 ? st.level : Math.min(st.level, othersMax(st, s));
}
function needs(st: State, i: number, many: boolean): boolean {
  if (!st.dealt[i] || st.folded[i] || st.allIn[i]) return false;
  return many ? !st.hasActed[i] || st.bet[i] < st.level : st.bet[i] < othersMax(st, i);
}
function closed(st: State): boolean {
  if (liveSeats(st).length <= 1) return true;
  const many = actors(st).length >= 2;
  return !range(st.n).some((i) => needs(st, i, many));
}
function turn(st: State, hand: Hand): number | null {
  if (hand.street === "done" || closed(st)) return null;
  const many = actors(st).length >= 2;
  const from = st.lastActor ?? (hand.street === "preflop" && st.bigBlindSeat !== null ? st.bigBlindSeat : hand.button);
  for (let k = 1; k <= st.n; k++) {
    const j = (from + k) % st.n;
    if (needs(st, j, many)) return j;
  }
  return null;
}
function settledSinceRaise(st: State, s: number): boolean {
  return st.hasActed[s] && st.level - st.levelAt[s] < st.lastRaise;
}
function canRaise(st: State, s: number): boolean {
  return actors(st).length >= 2 && !settledSinceRaise(st, s) && chipsLeft(st, s) > callTo(st, s) - st.bet[s];
}
const maxTo = (st: State, s: number) => st.bet[s] + chipsLeft(st, s);
const minRaiseTo = (st: State, s: number) => Math.min(st.level + st.lastRaise, maxTo(st, s));
const owed = (st: State, s: number) => Math.min(callTo(st, s) - st.bet[s], chipsLeft(st, s));


export function chipsNow(seats: Seat[], hand: Hand): number[] {
  if (hand.street === "done") return seats.map((s) => s.chips);
  const st = play(hand);
  return range(st.n).map((i) => chipsLeft(st, i));
}

export function pot(hand: Hand): number {
  return hand.actions.reduce((sum, a) => sum + a.added, 0);
}

export function toAct(_seats: Seat[], hand: Hand): number | null {
  return turn(play(hand), hand);
}

export function nextStep(_seats: Seat[], hand: Hand): Next {
  const st = play(hand);
  if (liveSeats(st).length <= 1) return "won";
  if (hand.street === "done") return "showdown";
  if (!closed(st)) return "act";
  if (hand.street === "river" || hand.board.length >= 5) return "showdown";
  return following(hand.street);
}

function following(street: Street): "flop" | "turn" | "river" {
  return street === "preflop" ? "flop" : street === "flop" ? "turn" : "river";
}

export function snapshot(_seats: Seat[], hand: Hand): Snapshot {
  const st = play(hand);
  const t = turn(st, hand);
  return {
    small_blind: hand.small_blind,
    big_blind: hand.big_blind,
    button: hand.button,
    street: hand.street,
    board: hand.board.slice(),
    seats: range(st.n).map((i) => ({
      start: st.start[i],
      chips: chipsLeft(st, i),
      bet: st.bet[i],
      total: st.total[i],
      folded: st.folded[i],
      all_in: st.allIn[i],
      dealt: st.dealt[i],
    })),
    to_act: t,
    to_call: t === null ? 0 : owed(st, t),
    min_raise_to: t === null ? st.level + st.lastRaise : minRaiseTo(st, t),
    max_to: t === null ? 0 : maxTo(st, t),
    pot: pot(hand),
    last_raise: st.lastRaise,
    acted: range(st.n).map((i) => settledSinceRaise(st, i)),
  };
}

export function legal(seats: Seat[], hand: Hand): Legal | null {
  const st = play(hand);
  const s = turn(st, hand);
  if (s === null) return null;
  const call = owed(st, s);
  return {
    seat: s,
    check: call === 0,
    call,
    call_all_in: call > 0 && call === chipsLeft(st, s),
    raise: canRaise(st, s) ? { min_to: minRaiseTo(st, s), max_to: maxTo(st, s) } : null,
    said: choices(seats, st, s),
  };
}


export function startHand(
  seats: Seat[],
  previous: Hand | null,
  deck: string[],
): { hand: Hand; hidden: Record<number, [string, string]>; rest: string[] } | string {
  if (previous && previous.street !== "done") return "The last hand isn't over yet.";
  const n = seats.length;
  const dealt = seats.map((s) => !s.out && s.chips > 0);
  const count = dealt.filter(Boolean).length;
  if (count < 2) return "A hand needs at least two seats with chips.";
  if (deck.length < count * 2) return "The deck is short of cards.";
  if (deck.some((c) => !CARD.test(c)) || new Set(deck).size !== deck.length) {
    return "The deck has a card that isn't real or is there twice.";
  }
  const next = (i: number) => {
    for (let k = 1; k <= n; k++) if (dealt[(i + k) % n]) return (i + k) % n;
    return i;
  };
  const button = previous ? next(previous.button) : dealt.indexOf(true);
  const small = previous?.small_blind ?? SMALL_BLIND;
  const big = previous?.big_blind ?? BIG_BLIND;
  const smallSeat = count === 2 ? button : next(button);
  const bigSeat = next(smallSeat);
  const hidden: Record<number, [string, string]> = {};
  let used = 0;
  for (let k = 1; k <= n; k++) {
    const i = (button + k) % n;
    if (!dealt[i]) continue;
    hidden[i] = [deck[used], deck[used + 1]];
    used += 2;
  }
  const post = (seat: number, blind: number, action: "small_blind" | "big_blind"): Action => {
    const added = Math.min(blind, seats[seat].chips);
    const a: Action = { seat, street: "preflop", action, to: added, added, by: "dealer" };
    if (added === seats[seat].chips) a.all_in = true;
    return a;
  };
  const hand: Hand = {
    number: previous ? previous.number + 1 : 1,
    button,
    small_blind: small,
    big_blind: big,
    start_chips: seats.map((s) => (s.out ? 0 : s.chips)),
    dealt,
    actions: [post(smallSeat, small, "small_blind"), post(bigSeat, big, "big_blind")],
    board: [],
    street: "preflop",
    shown: {},
    pots: [],
    numbers: [],
    hints: [],
  };
  return { hand, hidden, rest: deck.slice(used) };
}

export function act(
  seats: Seat[],
  hand: Hand,
  move: { seat: number; action: "fold" | "check" | "call" | "bet" | "raise" | "all_in"; to?: number },
  by: By,
): { hand: Hand; next: Next } | string {
  if (hand.street === "done") return "The hand is over.";
  const st = play(hand);
  const s = move.seat;
  if (!Number.isInteger(s) || s < 0 || s >= st.n) return `There is no seat ${s}.`;
  const t = turn(st, hand);
  if (t === null) {
    const step = nextStep(seats, hand);
    if (step === "won") return "Everyone else has folded, so the hand is won.";
    if (step === "showdown") return "The betting is over: turn the hands over.";
    return `The betting on this street is over: deal the ${step}.`;
  }
  const who = nameOf(seats, s);
  if (t !== s) return `It is ${nameOf(seats, t)}'s turn, not ${who}'s.`;

  const owe = owed(st, s);
  const left = chipsLeft(st, s);
  const legal = choices(seats, st, s);
  const add = (action: Action["action"], added: number): { hand: Hand; next: Next } => {
    const a: Action = { seat: s, street: hand.street as Street, action, to: st.bet[s] + added, added, by };
    if (added > 0 && added === left) a.all_in = true;
    const after: Hand = { ...hand, actions: [...hand.actions, a] };
    return { hand: after, next: nextStep(seats, after) };
  };
  const raiseTo = (to: number) => add(st.level === 0 ? "bet" : "raise", to - st.bet[s]);
  const noRaise = () => {
    if (left <= owe) return `${who} has no chips left to raise with. ${legal}`;
    if (actors(st).length < 2) return `${who} can't raise: no one else has chips to call it. ${legal}`;
    return `${who} can't raise: an all-in short of a full raise doesn't reopen the betting. ${legal}`;
  };

  switch (move.action) {
    case "fold":
      return add("fold", 0);
    case "check":
      if (owe > 0) return `${who} can't check: there is ${fmt(owe)} to call. ${legal}`;
      return add("check", 0);
    case "call":
      return owe === 0 ? add("check", 0) : add("call", owe);
    case "all_in": {
      if (maxTo(st, s) <= callTo(st, s)) return add("call", owe);
      if (!canRaise(st, s)) return actors(st).length < 2 ? add("call", owe) : noRaise();
      return raiseTo(maxTo(st, s));
    }
    case "bet":
    case "raise": {
      const word = st.level === 0 ? "bet" : "raise";
      if (!canRaise(st, s)) return noRaise();
      const to = move.to;
      if (typeof to !== "number" || !Number.isInteger(to)) {
        return `Say how much to ${word}, as a street total in whole chips. ${legal}`;
      }
      if (to > maxTo(st, s)) return `${who} can put in at most ${fmt(maxTo(st, s))} on this street. ${legal}`;
      if (to <= callTo(st, s)) return `${fmt(to)} isn't a ${word}: it doesn't go past ${fmt(callTo(st, s))}. ${legal}`;
      if (to < minRaiseTo(st, s)) {
        return st.level === 0
          ? `The smallest bet is ${fmt(minRaiseTo(st, s))}. ${legal}`
          : `The smallest raise is to ${fmt(minRaiseTo(st, s))}. ${legal}`;
      }
      return raiseTo(to);
    }
    default:
      return `${String((move as { action: unknown }).action)} isn't a poker action. ${legal}`;
  }
}

function nameOf(seats: Seat[], i: number): string {
  return seats[i]?.name || `Seat ${i + 1}`;
}
function fmt(n: number): string {
  return n.toLocaleString("en-US");
}
function choices(seats: Seat[], st: State, s: number): string {
  const owe = owed(st, s);
  const left = chipsLeft(st, s);
  const list: string[] = [];
  if (owe === 0) list.push("check");
  else list.push("fold", owe === left ? `call ${fmt(owe)}, all in` : `call ${fmt(owe)}`);
  if (canRaise(st, s)) {
    const lo = minRaiseTo(st, s);
    const hi = maxTo(st, s);
    if (st.level === 0) list.push(lo === hi ? `bet ${fmt(hi)}, all in` : `bet between ${fmt(lo)} and ${fmt(hi)}`);
    else list.push(lo === hi ? `raise to ${fmt(hi)}, all in` : `raise to between ${fmt(lo)} and ${fmt(hi)}`);
  }
  const said = list.length === 1 ? list[0] : `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]}`;
  return `${nameOf(seats, s)} can ${said}.`;
}

export function dealBoard(hand: Hand, cards: string[]): Hand {
  if (hand.street === "done" || hand.street === "river") throw new Error("dealBoard: the board is complete");
  const want = hand.street === "preflop" ? 3 : 1;
  if (cards.length !== want) throw new Error(`dealBoard: the ${following(hand.street)} takes ${want} cards`);
  return { ...hand, board: [...hand.board, ...cards], street: following(hand.street) };
}


export function settle(
  seats: Seat[],
  hand: Hand,
  hidden: Record<number, [string, string]>,
): { hand: Hand; seats: Seat[] } {
  const step = nextStep(seats, hand);
  if (hand.street === "done") throw new Error("settle: the hand is already settled");
  if (step !== "won" && step !== "showdown") throw new Error(`settle: the hand isn't over (${step})`);
  const st = play(hand);
  const n = st.n;
  const total = st.total.slice();
  const back = new Array(n).fill(0) as number[];
  const won = new Array(n).fill(0) as number[];
  const live = liveSeats(st);

  const byTotal = range(n).filter((i) => st.dealt[i]).sort((a, b) => total[b] - total[a]);
  if (byTotal.length >= 2 && total[byTotal[0]] > total[byTotal[1]]) {
    back[byTotal[0]] = total[byTotal[0]] - total[byTotal[1]];
    total[byTotal[0]] = total[byTotal[1]];
  }

  const pots: Pot[] = [];
  const levels = [...new Set(live.map((i) => total[i]))].sort((a, b) => a - b);
  let below = 0;
  for (const level of levels) {
    let amount = 0;
    for (let j = 0; j < n; j++) amount += Math.min(total[j], level) - Math.min(total[j], below);
    if (amount > 0) pots.push({ amount, seats: live.filter((i) => total[i] >= level), winners: [] });
    below = level;
  }
  let stray = 0;
  for (let j = 0; j < n; j++) stray += Math.max(0, total[j] - below);
  if (stray > 0 && pots.length > 0) pots[pots.length - 1].amount += stray;

  const showdown = live.length >= 2;
  const values: Record<number, number> = {};
  if (showdown) {
    for (const i of live) {
      const cards = hidden[i];
      if (!cards) throw new Error(`settle: no cards for seat ${i}`);
      values[i] = rank([...cards, ...hand.board]).value;
    }
  }
  const fromButton = (i: number) => (i - hand.button - 1 + n) % n;
  for (const p of pots) {
    const best = p.seats.length === 1 ? p.seats : (() => {
      const top = Math.max(...p.seats.map((i) => values[i]));
      return p.seats.filter((i) => values[i] === top);
    })();
    p.winners = best.slice().sort((a, b) => fromButton(a) - fromButton(b));
    const share = Math.floor(p.amount / p.winners.length);
    let odd = p.amount - share * p.winners.length;
    for (const w of p.winners) {
      won[w] += share + (odd > 0 ? 1 : 0);
      if (odd > 0) odd--;
    }
  }

  const shown: Record<string, [string, string]> = {};
  if (showdown) for (const i of live) shown[String(i)] = [hidden[i][0], hidden[i][1]];
  const after = seats.map((seat, i) => {
    if (!st.dealt[i]) return { ...seat };
    const chips = st.start[i] - st.total[i] + back[i] + won[i];
    return { ...seat, chips, out: chips === 0 };
  });
  return { hand: { ...hand, street: "done", pots, shown }, seats: after };
}


const WORD = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "jack", "queen", "king", "ace"];
const word = (r: number) => WORD[r - 2];
const words = (r: number) => (r === 6 ? "sixes" : word(r) + "s");

export function rank(cards: string[]): { value: number; name: string } {
  if (cards.length < 5 || cards.length > 7) throw new Error(`rank: takes 5 to 7 cards, not ${cards.length}`);
  for (const c of cards) if (!CARD.test(c)) throw new Error(`rank: ${c} isn't a card`);
  if (new Set(cards).size !== cards.length) throw new Error("rank: a card is there twice");
  const parsed = cards.map((c) => ({ r: RANKS.indexOf(c[0]) + 2, s: c[1] }));
  let best = -1;
  const k = parsed.length;
  for (let a = 0; a < k; a++) {
    for (let b = a + 1; b < k; b++) {
      for (let c = b + 1; c < k; c++) {
        for (let d = c + 1; d < k; d++) {
          for (let e = d + 1; e < k; e++) {
            best = Math.max(best, five([parsed[a], parsed[b], parsed[c], parsed[d], parsed[e]]));
          }
        }
      }
    }
  }
  return { value: best, name: named(best) };
}

function five(hand: { r: number; s: string }[]): number {
  const ranks = hand.map((x) => x.r).sort((a, b) => b - a);
  const flush = hand.every((x) => x.s === hand[0].s);
  const distinct = new Set(ranks).size === 5;
  let high = 0;
  if (distinct && ranks[0] - ranks[4] === 4) high = ranks[0];
  else if (distinct && ranks[0] === 14 && ranks[1] === 5) high = 5;
  const counts = new Map<number, number>();
  for (const r of ranks) counts.set(r, (counts.get(r) ?? 0) + 1);
  const groups = [...counts.entries()].sort((x, y) => y[1] - x[1] || y[0] - x[0]);
  const grouped = groups.map((g) => g[0]);
  let category: number;
  let ties: number[];
  if (high && flush) [category, ties] = [8, [high]];
  else if (groups[0][1] === 4) [category, ties] = [7, grouped];
  else if (groups[0][1] === 3 && groups[1][1] === 2) [category, ties] = [6, grouped];
  else if (flush) [category, ties] = [5, ranks];
  else if (high) [category, ties] = [4, [high]];
  else if (groups[0][1] === 3) [category, ties] = [3, grouped];
  else if (groups[0][1] === 2 && groups[1][1] === 2) [category, ties] = [2, grouped];
  else if (groups[0][1] === 2) [category, ties] = [1, grouped];
  else [category, ties] = [0, ranks];
  let value = category;
  for (let i = 0; i < 5; i++) value = value * 16 + (ties[i] ?? 0);
  return value;
}

function named(value: number): string {
  const digit = (i: number) => Math.floor(value / 16 ** (4 - i)) % 16;
  const category = Math.floor(value / 16 ** 5);
  const [a, b] = [digit(0), digit(1)];
  switch (category) {
    case 8:
      return a === 14 ? "a royal flush" : `a straight flush, ${word(a)} high`;
    case 7:
      return `four of a kind, ${words(a)}`;
    case 6:
      return `a full house, ${words(a)} full of ${words(b)}`;
    case 5:
      return `a flush, ${word(a)} high`;
    case 4:
      return `a straight, ${word(a)} high`;
    case 3:
      return `three of a kind, ${words(a)}`;
    case 2:
      return `two pair, ${words(a)} and ${words(b)}`;
    case 1:
      return `a pair of ${words(a)}`;
    default:
      return `${word(a)} high`;
  }
}
