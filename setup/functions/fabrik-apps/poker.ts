import { z } from "npm:zod@4.3.6";
import postgres from "npm:postgres@3.4.9";
import { answer, type Ctx, refused, type Result, type Tool, tool } from "./tool.ts";
import { issuePass, PASS_LIFE_MS, passFirstIssuedWithin } from "./connections.ts";
import { appTool, cardUri } from "./cards.ts";
import { brandNow } from "./brand.ts";
import { privateScope } from "./chess.ts";
import { ENGINE_JS, ENGINE_SOURCE, ENGINE_WASM, PART_CHARS } from "./poker-engine.ts";
import {
  act, BIG_BLIND, type By, chipsNow, cryptoRandom, dealBoard, type Hand, legal, type Move, nextStep, type Next, rank, type Seat, settle,
  shuffled, snapshot, type Snapshot, startHand, type Street,
} from "./poker-rules.ts";
import { checkSpot, dealtLesson, judge, type Spot } from "./poker-lessons.ts";

const CARD = "poker";
export const CARD_LIFE_MS = 12 * 60 * 60_000;
const CARD_ONLY = "Only the poker card calls this, and its pass has run out. Show the poker card again with show_poker.";
function cardFirst(pass: unknown, person: string | undefined, now = Date.now()): Promise<number | null> {
  return passFirstIssuedWithin(pass, person, CARD_LIFE_MS, now, CARD);
}
async function renewedPass(person: string | undefined, now: number, first: number): Promise<string | null> {
  return now + PASS_LIFE_MS > first + CARD_LIFE_MS ? null : await issuePass(person, now, CARD, first);
}

export const START_CHIPS = 2000;
export const MOST_SEATS = 6;
export const HANDS_KEPT = 40;
const MATCHES_KEPT = 500;
const REVIEWS_OWED = 10;
const NEWEST_READ = 10;
const SAVE_TRIES = 4;
const PROGRESS_TITLE = "Poker progress";

export const LEVELS = ["Beginner", "Casual", "Club", "Strong"] as const;
export type LevelName = typeof LEVELS[number];
const LEVEL_CHOICES = ["Automatic", ...LEVELS] as ["Automatic", ...LevelName[]];
export const FIRST_LEVEL: LevelName = "Casual";

export const ADVISER: Record<string, unknown> = { kind: "search", counts: [32], chart: "heads_up" };
export const LEVEL_WORDS: Record<LevelName, string> = {
  Beginner: "Play as someone new to poker. Call too often, chase draws whatever they cost, value any pair too highly, and now and then fold a good hand to one big bet. " +
    "Bluff rarely, and badly. Barely use your notes on the other players.",
  Casual: "Play as a loose player at a home game. Play many hands, like to see the flop, and call down with less than you should. " +
    "Bluff now and then when a player seems weak. Use only the most obvious habits in your notes.",
  Club: "Play as a steady regular. Follow the advice most of the time, bluff on boards that suit it, and play against the clear habits in your notes.",
  Strong: "Play as a strong player. Follow the advice unless you have a reason to depart. Play against every habit your notes hold: " +
    "depart more against a predictable player, and little against one who plays close to the advice.",
};
export const DECISIONS_KEPT = 500;
const PLAY_CALL: Record<"bold" | "cautious" | "level", number[]> = { bold: [0.6, 0.4], cautious: [0.4, 0.2], level: [0.5, 0.3] };
const CLAUDE_STYLE = { chart: "tight", play: "level" } as const;


export type Lesson = {
  topic: string; question: string; kind: Spot["kind"]; spot: Spot;
  answer?: { given: string; judged: "right" | "wrong"; right: string; why: Record<string, unknown> };
};
export type PokerState = {
  version: 1; kind: "game" | "lesson"; format: "heads_up" | "table"; level?: LevelName; me: number;
  seats: Seat[]; hands: Hand[]; played: number; status: "playing" | "over" | "left"; lesson?: Lesson; claude_play?: Decision[];
};
type PlayAction = "fold" | "check" | "call" | "bet" | "raise" | "all_in";
export type Advice = { action: PlayAction; to?: number; chance: number | null; price: number; players: number; position: string };
export type Decision = {
  hand: number; street: Street; index: number; seat: number; action: PlayAction; to?: number; departed: boolean; reason: string;
  against_id?: string; against?: string; advice: Advice;
};
type GameRecord = { record_id: string; version_id: string; version_number: number; title: string; payload: Record<string, any>; poker: PokerState };

const cardArg = z.string().regex(/^[2-9TJQKA][cdhs]$/);
const int = (lo: number, hi: number) => z.number().int().min(lo).max(hi);
const streetArg = z.enum(["preflop", "flop", "turn", "river"]);
const styleArg = z.object({ chart: z.enum(["tight", "loose", "heads_up"]), play: z.enum(["bold", "cautious", "level"]) });
const storedSeat = z.object({
  name: z.string().min(1).max(40), kind: z.enum(["person", "computer", "claude"]), style: styleArg.optional(),
  chips: int(0, MOST_SEATS * START_CHIPS), out: z.boolean(),
});
const storedAction = z.object({
  seat: int(0, MOST_SEATS - 1), street: streetArg, action: z.enum(["small_blind", "big_blind", "fold", "check", "call", "bet", "raise"]),
  to: int(0, MOST_SEATS * START_CHIPS), added: int(0, MOST_SEATS * START_CHIPS), all_in: z.literal(true).optional(), by: z.enum(["dealer", "card", "voice", "engine", "claude"]),
});
const storedNumbers = z.object({
  seat: int(0, MOST_SEATS - 1), action_index: int(0, 400), chance: z.number().min(0).max(1).nullable(), price: z.number().min(0).max(1).nullable(),
  position: z.string().max(40), players: int(1, MOST_SEATS),
});
const storedHand = z.object({
  number: int(1, 1_000_000), button: int(0, MOST_SEATS - 1), small_blind: int(1, 1000), big_blind: int(1, 2000),
  start_chips: z.array(int(0, MOST_SEATS * START_CHIPS)).max(MOST_SEATS), dealt: z.array(z.boolean()).max(MOST_SEATS),
  actions: z.array(storedAction).max(400), board: z.array(cardArg).max(5), street: z.enum(["preflop", "flop", "turn", "river", "done"]),
  shown: z.record(z.string().regex(/^[0-5]$/), z.tuple([cardArg, cardArg])),
  pots: z.array(z.object({ amount: int(0, MOST_SEATS * START_CHIPS), seats: z.array(int(0, MOST_SEATS - 1)), winners: z.array(int(0, MOST_SEATS - 1)) })).max(MOST_SEATS),
  numbers: z.array(storedNumbers).max(400), hints: z.array(int(0, 400)).max(400),
});
const spotArg = z.object({
  kind: z.enum(["winner", "decision", "outs"]),
  cards: z.array(cardArg).length(2).optional(), board: z.array(cardArg).max(5),
  hands: z.array(z.array(cardArg).length(2)).min(2).max(4).optional(),
  against: z.object({ hand: z.array(cardArg).length(2).optional(), range: z.array(z.string().max(8)).min(1).max(40).optional() }).optional(),
  pot: int(1, 100_000).optional(), to_call: int(1, 100_000).optional(),
});
const storedLesson = z.object({
  topic: z.string().min(1).max(200), question: z.string().min(1).max(1000), kind: z.enum(["winner", "decision", "outs"]), spot: spotArg,
  answer: z.object({ given: z.string().max(40), judged: z.enum(["right", "wrong"]), right: z.string().max(200), why: z.record(z.string(), z.unknown()) }).optional(),
});
const playAction = z.enum(["fold", "check", "call", "bet", "raise", "all_in"]);
const storedAdvice = z.object({
  action: playAction, to: int(1, MOST_SEATS * START_CHIPS).optional(), chance: z.number().min(0).max(1).nullable(), price: z.number().min(0).max(1),
  players: int(1, MOST_SEATS), position: z.string().max(40),
});
const storedDecision = z.object({
  hand: int(1, 1_000_000), street: streetArg, index: int(0, 400), seat: int(0, MOST_SEATS - 1), action: playAction, to: int(1, MOST_SEATS * START_CHIPS).optional(),
  departed: z.boolean(), reason: z.string().max(300), against_id: z.string().max(40).optional(), against: z.string().max(200).optional(), advice: storedAdvice,
});
const storedState = z.object({
  version: z.literal(1), kind: z.enum(["game", "lesson"]), format: z.enum(["heads_up", "table"]), level: z.enum(LEVELS).optional(),
  me: int(-1, MOST_SEATS - 1), seats: z.array(storedSeat).max(MOST_SEATS), hands: z.array(storedHand).max(HANDS_KEPT),
  played: int(0, 10_000_000), status: z.enum(["playing", "over", "left"]), lesson: storedLesson.optional(),
  claude_play: z.array(storedDecision).max(DECISIONS_KEPT).optional(),
});

export function cleanState(stored: unknown): PokerState | null {
  const got = storedState.safeParse(stored);
  if (!got.success) return null;
  const s = got.data as PokerState;
  if (s.kind === "game" && (s.seats.length < 2 || s.hands.some((h) => h.start_chips.length !== s.seats.length || h.dealt.length !== s.seats.length))) return null;
  if (s.kind === "lesson" && !s.lesson) return null;
  if (s.me >= s.seats.length) return null;
  return s;
}

export const peopleOf = (s: PokerState) => s.seats.filter((x) => x.kind === "person").length;
export const lonePerson = (s: PokerState) => peopleOf(s) === 1;
const handInPlay = (s: PokerState): Hand | null => { const h = s.hands[s.hands.length - 1]; return h && h.street !== "done" ? h : null; };
const isEngine = (s: PokerState, seat: number) => s.seats[seat]?.kind !== "person";

export function playerFor(s: PokerState, hand: Hand, seat: number): Record<string, unknown> {
  if (s.format === "heads_up") return ADVISER;
  const style = s.seats[seat]?.style ?? CLAUDE_STYLE;
  const chart = style.chart === "heads_up" ? "tight" : style.chart;
  const inHand = snapshot(s.seats, hand).seats.filter((x) => x.dealt && !x.folded).length;
  return inHand <= 3 ? { kind: "search", counts: [1], chart } : { kind: "chart_then_pot", chart, percent_call: PLAY_CALL[style.play] };
}


const RANK_WORDS: Record<string, string> = {
  "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine", T: "ten", J: "jack", Q: "queen", K: "king", A: "ace",
};
const SUIT_WORDS: Record<string, string> = { c: "clubs", d: "diamonds", h: "hearts", s: "spades" };
export const cardWords = (c: string) => `${RANK_WORDS[c[0]]} of ${SUIT_WORDS[c[1]]}`;
const listWords = (xs: string[]) => xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
export const chipsText = (n: number) => n.toLocaleString("en-GB");

export function whoOf(s: PokerState, seat: number, start = true): string {
  const x = s.seats[seat];
  if (!x) return `Seat ${seat + 1}`;
  if (x.kind === "claude") return "I";
  if (s.format === "heads_up" && seat === s.me) return start ? "You" : "you";
  return x.name;
}

export function actionWords(s: PokerState, a: Hand["actions"][number]): string {
  const who = whoOf(s, a.seat);
  const allIn = a.all_in ? ", all in" : "";
  switch (a.action) {
    case "small_blind": return `${who} posted the small blind, ${chipsText(a.added)}${allIn}.`;
    case "big_blind": return `${who} posted the big blind, ${chipsText(a.added)}${allIn}.`;
    case "fold": return `${who} folded.`;
    case "check": return `${who} checked.`;
    case "call": return `${who} called ${chipsText(a.added)}${allIn}.`;
    case "bet": return `${who} bet ${chipsText(a.to)}${allIn}.`;
    case "raise": return `${who} raised to ${chipsText(a.to)}${allIn}.`;
  }
}

const BOARD_AT: Record<Street, number> = { preflop: 0, flop: 3, turn: 4, river: 5 };
function boardWords(board: string[], had: number, has: number): string[] {
  const out: string[] = [];
  if (had < 3 && has >= 3) out.push(`The flop: ${listWords(board.slice(0, 3).map(cardWords))}.`);
  if (had < 4 && has >= 4) out.push(`The turn: ${cardWords(board[3])}.`);
  if (had < 5 && has >= 5) out.push(`The river: ${cardWords(board[4])}.`);
  return out;
}

export function positionOf(hand: Hand, seat: number): string {
  const n = hand.dealt.length;
  const order: number[] = [];
  for (let k = 1; k <= n; k++) { const i = (hand.button + k) % n; if (hand.dealt[i]) order.push(i); }
  const at = order.indexOf(seat);
  if (at < 0) return "not dealt in";
  if (order.length === 2) return seat === hand.button ? "the button and small blind" : "the big blind";
  if (seat === hand.button) return "the button";
  if (at === 0) return "the small blind";
  if (at === 1) return "the big blind";
  const rest = order.length - 3, place = at - 2;
  return place >= rest - 1 ? "late" : place < Math.ceil(rest / 2) ? "early" : "middle";
}

export function endWords(s: PokerState, h: Hand): string[] {
  const out: string[] = [];
  const snap = snapshot(s.seats, h);
  const live = snap.seats.map((x, i) => x.dealt && !x.folded ? i : -1).filter((i) => i >= 0);
  const showdown = live.length >= 2 && h.board.length === 5;
  if (showdown) {
    for (const i of live) {
      const c = h.shown[String(i)];
      if (!c) continue;
      const who = whoOf(s, i);
      out.push(`${who} ${who === "I" || who === "You" ? "show" : "shows"} ${cardWords(c[0])} and ${cardWords(c[1])}: ${rank([...c, ...h.board]).name}.`);
    }
  }
  h.pots.forEach((p, k) => {
    const what = h.pots.length > 1 ? (k === 0 ? "the main pot" : `side pot ${k}`) : "the pot";
    const winners = p.winners.map((w) => whoOf(s, w));
    const verb = winners.length === 1 && winners[0] !== "I" && winners[0] !== "You" ? "wins" : winners.length > 1 ? "split" : "win";
    const how = showdown && p.winners.length === 1 && h.shown[String(p.winners[0])] ? ` with ${rank([...h.shown[String(p.winners[0])], ...h.board]).name}` : "";
    out.push(`${listWords(winners)} ${verb} ${what} of ${chipsText(p.amount)}${how}.`);
  });
  return out;
}

export type Said = { hand: number; actions: number; board: number; done: boolean };
export const saidOf = (s: PokerState): Said => {
  const h = s.hands[s.hands.length - 1];
  return h ? { hand: h.number, actions: h.actions.length, board: h.board.length, done: h.street === "done" } : { hand: 0, actions: 0, board: 0, done: true };
};
export const saidText = (x: Said) => `${x.hand}.${x.actions}.${x.board}.${x.done ? 1 : 0}`;
export function saidFrom(text: string): Said | null {
  const m = /^(\d+)\.(\d+)\.([0-5])\.([01])$/.exec(text.trim());
  return m ? { hand: +m[1], actions: +m[2], board: +m[3], done: m[4] === "1" } : null;
}

export function eventsSince(s: PokerState, from: Said): string[] {
  const out: string[] = [];
  for (const h of s.hands) {
    if (h.number < from.hand) continue;
    const same = h.number === from.hand;
    if (same && from.done && h.street === "done") continue;
    let board = same ? from.board : 0;
    const start = same ? from.actions : 0;
    if (!same) {
      const button = whoOf(s, h.button);
      out.push(`Hand ${h.number}. ${button} ${button === "I" || button === "You" ? "have" : "has"} the button.`);
    }
    for (let i = start; i < h.actions.length; i++) {
      const a = h.actions[i];
      if (BOARD_AT[a.street] > board) { out.push(...boardWords(h.board, board, BOARD_AT[a.street])); board = BOARD_AT[a.street]; }
      out.push(actionWords(s, a));
    }
    if (h.board.length > board) out.push(...boardWords(h.board, board, h.board.length));
    if (h.street === "done") out.push(...endWords(s, h));
  }
  if (s.status === "over" && !from.done) out.push(overWords(s));
  return out;
}

function overWords(s: PokerState): string {
  const left = s.seats.map((x, i) => x.chips > 0 && !x.out ? i : -1).filter((i) => i >= 0);
  if (left.length === 1) {
    const who = whoOf(s, left[0]);
    return `That's the match: ${who === "You" ? "you have" : who === "I" ? "I have" : `${who} has`} every chip.`;
  }
  return "That's the match.";
}


async function rpcOf(ctx: Ctx, fn: string, args: Record<string, unknown>): Promise<any> {
  const { data, error } = await ctx.fabrik.rpc(fn, args);
  if (error) throw new Error(error.message);
  if (data && typeof data === "object" && data.refused === true) throw new Error(String(data.problem ?? "fabrik refused."));
  return data;
}

export async function readGame(ctx: Ctx, id: string, own?: { scope_id: string }, known?: GameRecord): Promise<GameRecord | string> {
  let r: any;
  try { r = await rpcOf(ctx, "fabrik_show_record", { p_record: id }); } catch (err) { return (err as Error).message; }
  const scope = own ?? await privateScope(ctx);
  if (typeof scope === "string") return scope;
  if (r?.scope_id !== scope.scope_id) return `"${r?.title ?? id}" is not one of your poker games: they are kept in your private scope.`;
  if (known && known.record_id === r.record_id && known.version_id === r.version_id) return known;
  const poker = cleanState(r?.payload?.properties?.poker);
  if (!poker) return `"${r?.title ?? id}" is not a poker game or lesson.`;
  return { record_id: r.record_id, version_id: r.version_id, version_number: r.version_number, title: r.title, payload: r.payload, poker };
}

async function newestGame(ctx: Ctx, kind: "game" | "lesson" = "game"): Promise<GameRecord | string | null> {
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  const found = await rpcOf(ctx, "fabrik_find_records", { p_kind: "evidence", p_scope_id: scope.scope_id, p_title: "Poker", p_cutoff: null, p_cursor: null, p_limit: NEWEST_READ });
  let newest: GameRecord | null = null;
  for (const item of found?.items ?? []) {
    const g = await readGame(ctx, item.record_id, scope);
    if (typeof g === "string" || g.poker.kind !== kind) continue;
    newest ??= g;
    if (g.poker.status === "playing") return g;
  }
  return newest;
}

export function summaryOf(s: PokerState): string {
  if (s.kind === "lesson") {
    const a = s.lesson?.answer;
    return `Poker lesson on ${s.lesson?.topic}: ${s.lesson?.question} ${a ? `Answered ${a.given}, judged ${a.judged}.` : "Not answered yet."}`;
  }
  const who = s.format === "heads_up" ? `Heads-up against Claude at ${s.level ?? FIRST_LEVEL}` : `A table of ${s.seats.length}: ${s.seats.map((x) => x.name).join(", ")}`;
  const end = s.status === "playing" ? "In play." : s.status === "left" ? "Left before the end." : `Over: ${overWords(s)}`;
  return `${who}. ${s.played} hand${s.played === 1 ? "" : "s"} played. ${end}`;
}

const ANOTHER_SAVE = /stale|changed by another save/i;

async function saveGame(ctx: Ctx, id: string, reason: string, change: (g: GameRecord) => Promise<PokerState | string> | PokerState | string,
  decided?: (next: PokerState) => Decision): Promise<{ game: GameRecord; before: GameRecord } | string> {
  for (let attempt = 0; attempt < SAVE_TRIES; attempt++) {
    const g = await readGame(ctx, id);
    if (typeof g === "string") return g;
    let next: PokerState | string;
    try { next = await change(g); } catch (err) { return (err as Error).message; }
    if (typeof next === "string") return next;
    if (next === g.poker) return { game: g, before: g };
    const before = g.poker.kind === "game" ? bettingOf(g.poker) : null, after = g.poker.kind === "game" ? bettingOf(next) : null;
    const betting = before !== null && !same(before, after);
    if (betting) { const kept = await bettingKept(ctx, g); if (kept) return kept; }
    if (decided && !betting) return "Claude's action changed nothing in the hand.";
    const fields = { summary: summaryOf(next), properties: { ...(g.payload.properties ?? {}), poker: next } };
    let preview: any;
    try { preview = await rpcOf(ctx, "fabrik_change_record", { p_record: g.record_id, p_reason: reason, p_fields: fields, p_title: null, p_preview: true }); }
    catch (err) { return (err as Error).message; }
    const request = { ...preview.request, expected_previous_version_id: g.version_id };
    let data: any;
    if (betting) {
      try { data = await savedWith(ctx, request, preview.authorisation_id ?? null, g.record_id, before!, after!, decided?.(next)); }
      catch (err) {
        const message = (err as Error).message;
        if (ANOTHER_SAVE.test(message)) continue;
        return /changed outside the poker tools/.test(message) ? CHANGED : /began before its betting was kept/.test(message) ? BEGAN_BEFORE
          : /No advice is kept/.test(message) ? NO_ADVICE : message;
      }
    } else {
      const saved = await ctx.fabrik.rpc("fabrik_save_version", { p_request: request, p_authorisation_id: preview.authorisation_id ?? null });
      if (saved.error && ANOTHER_SAVE.test(saved.error.message)) continue;
      if (saved.error) return saved.error.message;
      data = saved.data;
    }
    if (data?.refused === true) return String(data.problem ?? "fabrik refused the save.");
    return { game: { ...g, version_id: data?.version_id ?? g.version_id, version_number: data?.version_number ?? g.version_number + 1, poker: next }, before: g };
  }
  return "The game kept changing while this was saved. Try again.";
}

const today = () => new Date().toISOString().slice(0, 10);

async function newRecord(ctx: Ctx, title: string, type: string, state: PokerState, reason: string): Promise<GameRecord | string> {
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  let saved: any;
  try {
    saved = await rpcOf(ctx, "fabrik_add_record", {
      p_scope: scope.scope_id, p_kind: "evidence", p_title: title, p_reason: reason,
      p_fields: { summary: summaryOf(state), standing: "observed", type, properties: { poker: state } }, p_parent: null, p_preview: false,
    });
  } catch (err) { return (err as Error).message; }
  return readGame(ctx, saved.record_id, scope);
}


let sql: ReturnType<typeof postgres> | undefined;
const db = () => sql ??= postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "fabrik-apps poker" } });
const CASTS: Record<string, string> = {
  p_record: "uuid", p_hand: "integer", p_count: "integer", p_seat: "integer", p_end_only: "boolean", p_hash: "text", p_cards: "jsonb", p_deck: "jsonb",
  p_people: "jsonb", p_turn: "jsonb", p_claim: "boolean", p_decision: "jsonb",
};

// deno-lint-ignore no-explicit-any
async function pokerCall(ctx: Ctx, fn: "fabrik_poker_deal" | "fabrik_poker_board" | "fabrik_poker_link" | "fabrik_poker_hidden" | "fabrik_poker_claude" | "fabrik_poker_claude_play",
  args: Record<string, unknown>): Promise<any> {
  if (!ctx.person) throw new Error("fabrik couldn't confirm your sign-in. Sign in again, then try again.");
  const keys = Object.keys(args);
  const values = keys.map((k) => args[k] ?? null);
  return await db().begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: ctx.person, role: "authenticated", aal: ctx.aal ?? "aal1" })}, true)`;
    // deno-lint-ignore no-explicit-any
    const [row] = await tx.unsafe(`select fabrik.${fn}(${keys.map((k, i) => `${k} => $${i + 1}::${CASTS[k]}`).join(", ")}) as r`, values as any[]);
    return row?.r ?? null;
  });
}

export type ClaudeTurn = { hand: number; index: number; seat: number; advice: Advice; ready_at: number; claimed_at?: number };
type Hidden = {
  hand: number | null; cards: Record<string, [string, string]>; people: number[]; play: Betting | null; links: { seat: number; claimed: boolean }[];
  claude_turn: ClaudeTurn | null;
};
async function hiddenOf(ctx: Ctx, id: string): Promise<Hidden> {
  const h = await pokerCall(ctx, "fabrik_poker_hidden", { p_record: id });
  return { hand: h?.hand ?? null, cards: h?.cards ?? {}, people: Array.isArray(h?.people) ? h.people : [], play: h?.play ?? null, links: h?.links ?? [],
    claude_turn: h?.claude_turn ?? null };
}
export function turnNow(s: PokerState, turn: ClaudeTurn | null): ClaudeTurn | null {
  const h = handInPlay(s);
  return h && turn && turn.hand === h.number && turn.index === h.actions.length ? turn : null;
}
async function claimed(ctx: Ctx, id: string): Promise<ClaudeTurn | null> {
  const r = await pokerCall(ctx, "fabrik_poker_claude", { p_record: id, p_turn: null, p_claim: true, p_decision: null });
  return r?.claude_turn ?? null;
}
const NO_ADVICE = "The card hasn't saved its advice for this action yet. Call poker_wait, which gives your_turn once it has. " +
  "If the poker card is closed, ask the person to open it.";


export type Betting = { seats: Pick<Seat, "kind" | "chips" | "out">[]; hand: Omit<Hand, "hints" | "numbers"> | null };
export function bettingOf(s: PokerState): Betting {
  const h = s.hands[s.hands.length - 1];
  return {
    seats: s.seats.map((x) => ({ kind: x.kind, chips: x.chips, out: x.out })),
    hand: h ? {
      number: h.number, button: h.button, small_blind: h.small_blind, big_blind: h.big_blind, start_chips: h.start_chips, dealt: h.dealt,
      actions: h.actions.map((a) => ({ seat: a.seat, street: a.street, action: a.action, to: a.to, added: a.added, ...(a.all_in ? { all_in: true as const } : {}), by: a.by })),
      board: h.board, street: h.street, shown: h.shown, pots: h.pots.map((p) => ({ amount: p.amount, seats: p.seats, winners: p.winners })),
    } : null,
  };
}
const sorted = (x: unknown): unknown => Array.isArray(x) ? x.map(sorted)
  : x && typeof x === "object" ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sorted((x as Record<string, unknown>)[k])])) : x;
export const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

const CHANGED = "This game's record was changed outside the poker tools, so they won't play it on. Start a new game with show_poker, " +
  "or put back the version from before that change, from the record's history.";
const BEGAN_BEFORE = "This game began before fabrik kept poker's betting beside its cards, so the poker tools won't play it on. " +
  "Start a new game with show_poker and new_game true.";
async function bettingKept(ctx: Ctx, g: GameRecord): Promise<string | null> {
  const { play } = await hiddenOf(ctx, g.record_id);
  if (!play) return g.poker.hands.length ? BEGAN_BEFORE : null;
  return same(play, bettingOf(g.poker)) ? null : CHANGED;
}

// deno-lint-ignore no-explicit-any
async function savedWith(ctx: Ctx, request: Record<string, unknown>, authorisation: string | null, id: string, before: Betting, after: Betting, decision?: Decision): Promise<any> {
  if (!ctx.person) throw new Error("fabrik couldn't confirm your sign-in. Sign in again, then try again.");
  return await db().begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: ctx.person, role: "authenticated", aal: ctx.aal ?? "aal1" })}, true)`;
    await tx`set local role authenticated`;
    const [{ v }] = await tx`select fabrik.fabrik_save_version(${tx.json(request as postgres.JSONValue)}::jsonb, ${authorisation}::uuid) as v`;
    if (v?.refused === true) throw new Error(String(v.problem ?? "fabrik refused the save."));
    await tx`reset role`;
    await tx`select fabrik.fabrik_poker_play(${id}::uuid, ${tx.json(before as unknown as postgres.JSONValue)}::jsonb, ${tx.json(after as unknown as postgres.JSONValue)}::jsonb)`;
    if (decision) await tx`select fabrik.fabrik_poker_claude(${id}::uuid, null, false, ${tx.json(decision as unknown as postgres.JSONValue)}::jsonb)`;
    return v;
  });
}
const peopleSeats = (s: PokerState) => s.seats.flatMap((x, i) => x.kind === "person" ? [i] : []);
export const lonePinned = (people: number[]) => people.length === 1 ? people[0] : null;

async function boardOf(ctx: Ctx, id: string, number: number, count: number): Promise<string[]> {
  const got = await pokerCall(ctx, "fabrik_poker_board", { p_record: id, p_hand: number, p_count: count });
  return got?.cards ?? [];
}

export function reviewCards(hand: Hand, hidden: Pick<Hidden, "cards" | "people">): Record<string, [string, string]> {
  const out: Record<string, [string, string]> = {};
  hand.dealt.forEach((dealt, i) => {
    const c = hidden.cards[String(i)];
    if (!dealt || !c) return;
    if (!hidden.people.includes(i) || lonePinned(hidden.people) === i) out[String(i)] = c;
  });
  return out;
}

async function carriedOn(ctx: Ctx, id: string, s: PokerState, hand: Hand, next: Next): Promise<PokerState> {
  let h = hand, step = next;
  while (step === "flop" || step === "turn" || step === "river") {
    const want = BOARD_AT[step];
    const cards = await boardOf(ctx, id, h.number, want);
    h = dealBoard(h, cards.slice(h.board.length, want));
    step = nextStep(s.seats, h);
  }
  let seats = s.seats, status = s.status, played = s.played;
  if (step === "won" || step === "showdown") {
    const hidden = await hiddenOf(ctx, id);
    if (hidden.hand !== h.number) throw new Error(`The cards of hand ${h.number} are gone: deal the next hand.`);
    const done = settle(s.seats, h, hidden.cards as unknown as Record<number, [string, string]>);
    h = { ...done.hand, shown: { ...reviewCards(h, hidden), ...done.hand.shown } };
    seats = done.seats;
    played += 1;
    const alive = seats.filter((x) => !x.out && x.chips > 0).length;
    if (alive < 2 || (s.format === "heads_up" && s.me >= 0 && seats[s.me].out)) status = "over";
  }
  return { ...s, seats, status, played, hands: [...s.hands.slice(0, -1), h] };
}

async function withNextHand(ctx: Ctx, g: GameRecord): Promise<PokerState | string> {
  const s = g.poker;
  if (s.kind !== "game") return "A lesson has no hands to deal.";
  if (s.status !== "playing") return `The match is over: ${overWords(s)} Start a new game with show_poker.`;
  const last = s.hands[s.hands.length - 1] ?? null;
  if (last && last.street !== "done") return s;
  const dealt = startHand(s.seats, last, shuffled(cryptoRandom));
  if (typeof dealt === "string") return dealt;
  const changed = await bettingKept(ctx, g);
  if (changed) return changed;
  const kept = await pokerCall(ctx, "fabrik_poker_deal", { p_record: g.record_id, p_hand: dealt.hand.number, p_cards: dealt.hidden, p_deck: dealt.rest, p_people: peopleSeats(s) });
  if ((kept?.hand ?? 0) > dealt.hand.number) throw new Error("Another hand was dealt meanwhile. Read the game again.");
  const progress = await progressOf(ctx).catch(() => null);
  const level = progress && typeof progress !== "string" ? levelFor(progress) : s.level;
  const next: PokerState = { ...s, ...(level ? { level } : {}), hands: [...s.hands, dealt.hand].slice(-HANDS_KEPT) };
  const step = nextStep(next.seats, dealt.hand);
  return step === "act" ? next : await carriedOn(ctx, g.record_id, next, dealt.hand, step);
}

async function dealNext(ctx: Ctx, id: string): Promise<{ game: GameRecord; before: GameRecord } | string> {
  const saved = await saveGame(ctx, id, "The next poker hand was dealt", (g) => withNextHand(ctx, g));
  if (typeof saved !== "string") await afterSave(ctx, saved);
  return saved;
}

async function played(ctx: Ctx, id: string, move: Move, by: By, check?: (g: GameRecord, h: Hand) => string | null,
  decided?: (next: PokerState) => Decision): Promise<{ game: GameRecord; before: GameRecord } | string> {
  const saved = await saveGame(ctx, id, `A poker action: seat ${move.seat + 1} ${move.action}`, async (g) => {
    const s = g.poker;
    if (s.kind !== "game") return "A lesson is answered with poker_lesson.";
    if (s.status !== "playing") return `The match is over. ${overWords(s)}`;
    const h = handInPlay(s);
    if (!h) return "No hand is in play. Deal the next hand first: poker_act with action deal.";
    const problem = check?.(g, h);
    if (problem) return problem;
    const r = act(s.seats, h, move, by);
    if (typeof r === "string") return r;
    return await carriedOn(ctx, g.record_id, { ...s, hands: [...s.hands.slice(0, -1), r.hand] }, r.hand, r.next);
  }, decided);
  if (typeof saved !== "string") await afterSave(ctx, saved);
  return saved;
}

async function afterSave(ctx: Ctx, saved: { game: GameRecord; before: GameRecord }) {
  if (saved.before.poker.status === "playing" && saved.game.poker.status !== "playing") {
    await pokerCall(ctx, "fabrik_poker_link", { p_record: saved.game.record_id, p_seat: null, p_end_only: true, p_hash: null }).catch(() => null);
    let g = saved.game;
    const play = await pokerCall(ctx, "fabrik_poker_claude_play", { p_record: g.record_id }).catch(() => null);
    if (Array.isArray(play) && play.length && !g.poker.claude_play) {
      const kept = await saveGame(ctx, g.record_id, "The match's decisions of Claude's, kept for the review", (x) => x.poker.claude_play ? x.poker : { ...x.poker, claude_play: play.slice(-DECISIONS_KEPT) });
      if (typeof kept !== "string") g = kept.game;
    }
    await counted(ctx, g).catch(() => null);
  }
}


const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
async function newLink(ctx: Ctx, id: string, seat: number): Promise<{ seat: number; url: string }> {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const hash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
  await pokerCall(ctx, "fabrik_poker_link", { p_record: id, p_seat: seat, p_end_only: false, p_hash: hash });
  return { seat, url: `${await tableAddress(ctx)}/${projectRef()}/${token}` };
}
const projectRef = () => {
  try { const host = new URL(Deno.env.get("SUPABASE_URL") ?? "").host; return host.endsWith(".supabase.co") ? host.split(".")[0] : host; }
  catch { return ""; }
};
const tableAddress = async (ctx: Ctx) => (await brandNow(ctx)) === "beagle" ? "https://table.beagle.bot" : "https://table.fabrik.tech";

async function linksFor(ctx: Ctx, g: GameRecord): Promise<{ seat: number; url: string }[]> {
  if (g.poker.kind !== "game" || g.poker.status !== "playing" || peopleOf(g.poker) < 2) return [];
  const claimed = new Set((await hiddenOf(ctx, g.record_id)).links.filter((l) => l.claimed).map((l) => l.seat));
  const out = [];
  for (const [i, x] of g.poker.seats.entries()) if (x.kind === "person" && !claimed.has(i)) out.push(await newLink(ctx, g.record_id, i));
  return out;
}


type Stats = { matches: number; won: number; lost: number; hands: number; big_blinds: number };
type Match = { game_id: string; date: string; format: "heads_up" | "table"; level: LevelName | "Table"; result: "won" | "lost" | "left"; hands: number; big_blinds: number };
export type Progress = {
  version: 1; level: (typeof LEVEL_CHOICES)[number]; plays_at: LevelName; lost_in_a_row: number;
  stats: Record<LevelName | "Table", Stats>; matches: Match[]; review_owed?: string[];
};
export type Tendency = { id: string; said: string; seen: number; last_game_id: string; evidence: { game_id: string; hand: number }[] };
export type Notes = { version: 1; updated_at: string; tendencies: Tendency[] };
export type PlayerNotes = { name: string; updated_at: string; tendencies: Tendency[] };
type Book = { progress: Progress; opponent: Notes | null; players: PlayerNotes[] };
const NOTES_KEPT = 12, NOTE_EVIDENCE = 5;
const tendencyArg = z.object({
  id: z.string().trim().min(1).max(40).regex(/^[a-z0-9-]+$/).describe("A short id, lower case with hyphens, such as folds-to-river-bets."),
  said: z.string().trim().min(1).max(200).describe("The habit in one plain sentence."),
  seen: int(1, 1e6).describe("How many matches showed it."),
  last_game_id: z.string().uuid().describe("The last match that showed it."),
  evidence: z.array(z.object({ game_id: z.string().uuid(), hand: int(1, 1_000_000) })).max(NOTE_EVIDENCE).describe("Up to 5 hands that showed it."),
});
const storedNotes = z.object({ version: z.literal(1), updated_at: z.string().max(40), tendencies: z.array(tendencyArg).max(NOTES_KEPT) });
const storedPlayers = z.array(z.object({ name: z.string().min(1).max(40), updated_at: z.string().max(40), tendencies: z.array(tendencyArg).max(NOTES_KEPT) })).max(NOTES_KEPT);
const statsArg = z.object({ matches: int(0, 1e9), won: int(0, 1e9), lost: int(0, 1e9), hands: int(0, 1e9), big_blinds: z.number().min(-1e9).max(1e9) });
const storedProgress = z.object({
  version: z.literal(1), level: z.enum(LEVEL_CHOICES), plays_at: z.enum(LEVELS), lost_in_a_row: int(0, 1e9),
  stats: z.object({ Beginner: statsArg, Casual: statsArg, Club: statsArg, Strong: statsArg, Table: statsArg }),
  matches: z.array(z.object({
    game_id: z.string().uuid(), date: z.string().max(10), format: z.enum(["heads_up", "table"]), level: z.enum([...LEVELS, "Table"]),
    result: z.enum(["won", "lost", "left"]), hands: int(0, 1e9), big_blinds: z.number().min(-1e9).max(1e9),
  })).max(MATCHES_KEPT),
  review_owed: z.array(z.string().uuid()).max(REVIEWS_OWED).optional(),
});
const NO_STATS: Stats = { matches: 0, won: 0, lost: 0, hands: 0, big_blinds: 0 };
export const FIRST_PROGRESS: Progress = {
  version: 1, level: "Automatic", plays_at: FIRST_LEVEL, lost_in_a_row: 0,
  stats: { Beginner: NO_STATS, Casual: NO_STATS, Club: NO_STATS, Strong: NO_STATS, Table: NO_STATS }, matches: [],
};
export const levelFor = (p: Progress): LevelName => p.level === "Automatic" ? p.plays_at : p.level;

export function withMatch(p: Progress, gameId: string, s: PokerState, date: string): Progress {
  if (s.kind !== "game" || s.status === "playing" || s.me < 0 || p.matches.some((m) => m.game_id === gameId)) return p;
  const mine = s.seats[s.me];
  const result: Match["result"] = s.status === "left" ? "left" : mine.chips > 0 && !mine.out ? "won" : "lost";
  const level: Match["level"] = s.format === "table" ? "Table" : s.level ?? FIRST_LEVEL;
  const big_blinds = (mine.chips - START_CHIPS) / BIG_BLIND;
  const was = p.stats[level];
  const stats = { ...p.stats, [level]: {
    matches: was.matches + 1, won: was.won + (result === "won" ? 1 : 0), lost: was.lost + (result === "lost" ? 1 : 0),
    hands: was.hands + s.played, big_blinds: was.big_blinds + big_blinds,
  } };
  let plays_at = p.plays_at, lost_in_a_row = p.lost_in_a_row;
  if (s.format === "heads_up" && result !== "left") {
    const at = LEVELS.indexOf(plays_at);
    if (result === "won") { lost_in_a_row = 0; if (p.level === "Automatic") plays_at = LEVELS[Math.min(at + 1, LEVELS.length - 1)]; }
    else {
      lost_in_a_row += 1;
      if (lost_in_a_row >= 2) { lost_in_a_row = 0; if (p.level === "Automatic") plays_at = LEVELS[Math.max(at - 1, 0)]; }
    }
  }
  return { ...p, plays_at, lost_in_a_row, stats,
    matches: [...p.matches, { game_id: gameId, date, format: s.format, level, result, hands: s.played, big_blinds }].slice(-MATCHES_KEPT) };
}

async function readProgress(ctx: Ctx, scope: { scope_id: string }): Promise<{ record_id: string; version_id: string; payload: Record<string, any>; book: Book } | null> {
  const found = await rpcOf(ctx, "fabrik_find_records", { p_kind: "evidence", p_scope_id: scope.scope_id, p_title: PROGRESS_TITLE, p_cutoff: null, p_cursor: null, p_limit: 5 });
  for (const item of found?.items ?? []) {
    const r = await rpcOf(ctx, "fabrik_show_record", { p_record: item.record_id });
    if (r?.scope_id !== scope.scope_id) continue;
    const p = storedProgress.safeParse(r?.payload?.properties?.poker_progress);
    if (!p.success) continue;
    const o = storedNotes.safeParse(r?.payload?.properties?.poker_opponent), pl = storedPlayers.safeParse(r?.payload?.properties?.poker_players);
    return { record_id: r.record_id, version_id: r.version_id, payload: r.payload,
      book: { progress: p.data as Progress, opponent: o.success ? o.data as Notes : null, players: pl.success ? pl.data as PlayerNotes[] : [] } };
  }
  return null;
}

const progressSummary = (p: Progress) => {
  const all = Object.values(p.stats);
  return `Poker level ${p.level}${p.level === "Automatic" ? `, playing at ${p.plays_at}` : ""}. ` +
    `Matches won ${all.reduce((n, x) => n + x.won, 0)}, lost ${all.reduce((n, x) => n + x.lost, 0)}.`;
};

async function progressOf(ctx: Ctx, reason?: string, change?: (p: Progress) => Progress, make = false): Promise<Progress | string> {
  const b = await bookOf(ctx, reason, change ? (x) => { const p = change(x.progress); return p === x.progress ? x : { ...x, progress: p }; } : undefined, make);
  return typeof b === "string" ? b : b.progress;
}

async function bookOf(ctx: Ctx, reason?: string, change?: (b: Book) => Book, make = false): Promise<Book | string> {
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  for (let attempt = 0; attempt < SAVE_TRIES; attempt++) {
    const rec = await readProgress(ctx, scope);
    const was = rec?.book ?? { progress: FIRST_PROGRESS, opponent: null, players: [] };
    const book = change ? change(was) : was;
    if (book === was && (rec || !make)) return was;
    const next = book.progress;
    const fields = { summary: progressSummary(next), properties: { ...(rec?.payload?.properties ?? {}), poker_progress: next,
      ...(book.opponent !== was.opponent ? { poker_opponent: book.opponent } : {}), ...(book.players !== was.players ? { poker_players: book.players } : {}) } };
    if (!rec) {
      await rpcOf(ctx, "fabrik_add_record", {
        p_scope: scope.scope_id, p_kind: "evidence", p_title: PROGRESS_TITLE, p_reason: reason ?? "The person's poker progress",
        p_fields: { ...fields, standing: "observed", type: PROGRESS_TITLE }, p_parent: null, p_preview: false,
      });
      return book;
    }
    const preview = await rpcOf(ctx, "fabrik_change_record", { p_record: rec.record_id, p_reason: reason, p_fields: fields, p_title: null, p_preview: true });
    const { data, error } = await ctx.fabrik.rpc("fabrik_save_version", { p_request: { ...preview.request, expected_previous_version_id: rec.version_id }, p_authorisation_id: preview.authorisation_id ?? null });
    if (error && /stale/i.test(error.message)) continue;
    if (error) throw new Error(error.message);
    if (data?.refused === true) throw new Error(String(data.problem ?? "fabrik refused the save."));
    return book;
  }
  throw new Error("Your poker progress kept changing while it was saved. Try again.");
}

async function counted(ctx: Ctx, g: GameRecord): Promise<Progress | string> {
  const decided = (g.poker.claude_play?.length ?? 0) > 0;
  try { return await progressOf(ctx, `The poker game "${g.title}" ended`, (p) => owed(withMatch(p, g.record_id, g.poker, today()), decided && g.poker.me >= 0 ? g.record_id : null)); }
  catch (err) { return (err as Error).message; }
}
export function owed(p: Progress, game: string | null): Progress {
  if (!game || (p.review_owed ?? []).includes(game)) return p;
  return { ...p, review_owed: [...(p.review_owed ?? []), game].slice(-REVIEWS_OWED) };
}

export const notesView = (b: Book) => ({
  you: b.opponent?.tendencies ?? [], players: b.players.map((x) => ({ name: x.name, tendencies: x.tendencies })),
});
export function owedView(p: Progress) {
  const ids = p.review_owed ?? [];
  if (!ids.length) return {};
  return { review_owed: ids, review_next: `Before the next match, review my own play in game ${ids[0]}: read claude_play with poker_game and game_id ${ids[0]}. ` +
    "Name each time I departed from the advice and why, and the habits I played against. Read my notes with poker_progress, then save them with notes and game_id " +
    `${ids[0]}, and tell the person in one line what I noted.` };
}

async function owesNow(ctx: Ctx) {
  const p = await progressOf(ctx).catch(() => null);
  return p && typeof p !== "string" ? owedView(p) : {};
}

async function inPlay(ctx: Ctx): Promise<boolean> {
  const g = await newestGame(ctx, "game");
  return !!g && typeof g !== "string" && g.poker.status === "playing";
}

export function withNotes(b: Book, game: string, notes: { you?: Tendency[]; players?: { name: string; tendencies: Tendency[] }[] }, now: string): Book {
  const known = new Set(b.progress.matches.map((m) => m.game_id));
  if (!known.has(game)) throw new Error(`Game ${game} isn't one of the person's last matches, so no notes are saved from it.`);
  const all = [...(notes.you ?? []), ...(notes.players ?? []).flatMap((x) => x.tendencies)];
  for (const t of all) {
    for (const e of [t.last_game_id, ...t.evidence.map((x) => x.game_id)]) {
      if (!known.has(e)) throw new Error(`Habit ${t.id} names game ${e}, which isn't one of the person's last matches.`);
    }
  }
  const opponent: Notes | null = notes.you ? { version: 1, updated_at: now, tendencies: notes.you } : b.opponent;
  let players = b.players;
  for (const x of notes.players ?? []) {
    players = players.filter((y) => y.name !== x.name);
    if (x.tendencies.length) players = [...players, { name: x.name, updated_at: now, tendencies: x.tendencies }];
  }
  const progress = { ...b.progress, review_owed: (b.progress.review_owed ?? []).filter((x) => x !== game) };
  return { progress, opponent, players: players.slice(-NOTES_KEPT) };
}

export function withoutNotes(b: Book, forget: string, now: string): Book {
  if (forget === "all") return { ...b, opponent: b.opponent ? { version: 1, updated_at: now, tendencies: [] } : null, players: b.players.length ? [] : b.players };
  const has = (b.opponent?.tendencies ?? []).some((t) => t.id === forget) || b.players.some((x) => x.tendencies.some((t) => t.id === forget));
  if (!has) throw new Error(`My notes hold no habit ${forget}.`);
  return {
    ...b,
    opponent: b.opponent ? { ...b.opponent, updated_at: now, tendencies: b.opponent.tendencies.filter((t) => t.id !== forget) } : null,
    players: b.players.map((x) => ({ ...x, tendencies: x.tendencies.filter((t) => t.id !== forget) })).filter((x) => x.tendencies.length),
  };
}

export const progressView = (p: Progress, last = 20) => ({
  level: p.level, plays_at: levelFor(p),
  stats: Object.fromEntries(Object.entries(p.stats).map(([k, x]) => [k, { ...x,
    big_blinds: Math.round(x.big_blinds * 10) / 10,
    big_blinds_per_100_hands: x.hands ? Math.round(x.big_blinds / x.hands * 1000) / 10 : null }])),
  matches: last ? p.matches.slice(-last) : [],
});


function choicesOf(s: PokerState, h: Hand) {
  const l = legal(s.seats, h);
  if (!l) return null;
  return { seat: l.seat, name: s.seats[l.seat].name, kind: s.seats[l.seat].kind, check: l.check, call: l.call, call_all_in: l.call_all_in, raise: l.raise,
    said: l.said };
}

function seatsView(s: PokerState, h: Hand | null) {
  const snap = h ? snapshot(s.seats, h) : null;
  const now = h && h.street !== "done" ? chipsNow(s.seats, h) : s.seats.map((x) => x.chips);
  return s.seats.map((x, i) => ({
    seat: i, name: x.name, kind: x.kind, ...(x.style && x.kind === "computer" ? { style: x.style } : {}), you: i === s.me,
    chips: now[i], out: x.out,
    ...(snap && h!.street !== "done" ? { bet: snap.seats[i].bet, in_pot: snap.seats[i].total, folded: snap.seats[i].folded, all_in: snap.seats[i].all_in, dealt: snap.seats[i].dealt } : {}),
    ...(h && h.button === i ? { button: true } : {}),
  }));
}

function handReview(s: PokerState, h: Hand) {
  return {
    number: h.number, button: h.button, board: h.board, board_said: boardWords(h.board, 0, h.board.length).join(" "),
    shown: Object.fromEntries(Object.entries(h.shown).map(([seat, c]) => [seat, { name: s.seats[+seat]?.name, cards: c,
      hand: h.board.length >= 3 ? rank([...c, ...h.board]).name : null }])),
    pots: h.pots.map((p) => ({ amount: p.amount, winners: p.winners.map((w) => s.seats[w]?.name) })),
    actions: h.actions.map((a, i) => ({ index: i, seat: a.seat, street: a.street, said: actionWords(s, a), by: a.by })),
    numbers: h.numbers, hints: h.hints, said: endWords(s, h).join(" "),
  };
}

export function gameView(g: GameRecord, last = 3) {
  const s = g.poker;
  if (s.kind === "lesson") return { game_id: g.record_id, title: g.title, kind: "lesson", lesson: s.lesson };
  const h = handInPlay(s);
  const snap = h ? snapshot(s.seats, h) : null;
  const done = s.hands.filter((x) => x.street === "done");
  return {
    game_id: g.record_id, title: g.title, kind: "game", format: s.format, ...(s.level ? { level: s.level } : {}), status: s.status,
    people: peopleOf(s), hands_played: s.played, seats: seatsView(s, h ?? s.hands[s.hands.length - 1] ?? null),
    hand: h && snap ? {
      number: h.number, street: h.street, board: h.board, board_said: boardWords(h.board, 0, h.board.length).join(" "), pot: snap.pot,
      to_act: choicesOf(s, h), position: snap.to_act !== null ? positionOf(h, snap.to_act) : null,
      actions: h.actions.map((a, i) => ({ index: i, said: actionWords(s, a) })),
    } : null,
    last_hands: done.slice(-last).map((x) => handReview(s, x)),
    ...(s.status !== "playing" && s.claude_play ? { claude_play: s.claude_play.map((d) => decisionView(s, d)) } : {}),
    next_after: saidText(saidOf(s)),
  };
}
export function playWords(action: PlayAction, to?: number): string {
  return action === "bet" || action === "raise" ? `${action} to ${chipsText(to ?? 0)}` : action === "all_in" ? "all in" : action;
}
function decisionView(s: PokerState, d: Decision) {
  const h = s.hands.find((x) => x.number === d.hand);
  return { hand: d.hand, street: d.street, played: playWords(d.action, d.to), advised: playWords(d.advice.action, d.advice.to), departed: d.departed,
    reason: d.reason, ...(d.against ? { against: d.against, against_id: d.against_id } : {}),
    chance: d.advice.chance, price: d.advice.price, ...(h && h.street === "done" ? { won: h.pots.flatMap((p) => p.winners).includes(d.seat) } : {}) };
}

const gameIdArg = z.string().uuid();
const SKILL = "Read the poker skill first: read_skill {\"name\": \"poker\"}. The card plays the computer players. You are Claude, a player at the table: " +
  "on your turn, poker_wait gives your_turn, with your two cards and the engine's advice, and you choose your own action with poker_act and mine true. " +
  "Say your actions in the first person. Until the match ends, never say your cards, the advice, your reason or your notes on a player. " +
  "Name a card, a bet or a chip count only from what the poker tools returned, never from memory. No tool gives you another seat's hidden card during a hand, so never guess one. ";

async function shown(ctx: Ctx, g: GameRecord, text: string, links: { seat: number; url: string }[] = [], progress?: Progress): Promise<Result> {
  const pass = await issuePass(ctx.person, Date.now(), CARD);
  if (!progress) { const p = await progressOf(ctx).catch(() => null); if (p && typeof p !== "string") progress = p; }
  const owes = progress ? owedView(progress) : {};
  if (owes.review_next) text = `${text} ${owes.review_next}`;
  return {
    content: [{ type: "text", text }],
    structuredContent: { card: CARD, game_id: g.record_id, kind: g.poker.kind, format: g.poker.format, status: g.poker.status, next_after: saidText(saidOf(g.poker)) },
    _meta: { card_data: { game: g.poker, game_id: g.record_id, version_number: g.version_number, links, levels: LEVELS,
      ...(progress ? { progress: progressView(progress, 0) } : {}) }, ...(pass ? { pass } : {}) },
  };
}

async function leaveGameInPlay(ctx: Ctx): Promise<string | null> {
  const newest = await newestGame(ctx, "game");
  if (typeof newest === "string") return newest;
  if (!newest || newest.poker.status !== "playing") return null;
  const saved = await saveGame(ctx, newest.record_id, "The person started another poker game", (g) => g.poker.status === "playing" ? { ...g.poker, status: "left" } : g.poker);
  if (typeof saved === "string") return saved;
  await afterSave(ctx, saved);
  return null;
}

async function newHeadsUp(ctx: Ctx, progress?: Progress): Promise<{ g: GameRecord; progress: Progress } | string> {
  if (!progress) { const p = await progressOf(ctx, "The person's first poker game", undefined, true); if (typeof p === "string") return p; progress = p; }
  const left = await leaveGameInPlay(ctx);
  if (left) return left;
  const level = levelFor(progress);
  const state: PokerState = {
    version: 1, kind: "game", format: "heads_up", level, me: 0, played: 0, status: "playing", hands: [],
    seats: [{ name: "You", kind: "person", chips: START_CHIPS, out: false }, { name: "Claude", kind: "claude", chips: START_CHIPS, out: false }],
  };
  const made = await newRecord(ctx, `Poker game, ${today()}, at ${level}`, "Poker game", state, "A new heads-up poker game, started with show_poker");
  if (typeof made === "string") return made;
  const dealt = await dealNext(ctx, made.record_id);
  return typeof dealt === "string" ? dealt : { g: dealt.game, progress };
}

const LISTENING = " In Claude Code, with the listener running, end your turn instead: it tells you when something is played.";
const START_LISTENING = "In Claude Code, start the listener on this game first, as the poker skill's section 4 says. ";
function nextStepWords(s: PokerState): string {
  const h = handInPlay(s);
  const after = saidText(saidOf(s));
  if (s.status !== "playing") return "The match is over. Offer to review it with poker_game, or start a new game with show_poker.";
  if (!h) return `No hand is in play. Ask whether to deal the next one, then call poker_act with action deal. The card's Next hand button deals it too.`;
  const c = choicesOf(s, h);
  if (c && s.seats[c.seat].kind === "person") {
    return s.format === "heads_up" ? `It's the person's turn: ${c.said} Wait for their action, then call poker_wait with after ${after}.${LISTENING}`
      : `It's ${c.name}'s turn: say "${c.name}, ${c.call ? `${chipsText(c.call)} to call` : "your action"}." Take the next words spoken as ${c.name}'s, and call poker_act with seat ${c.seat}. Call poker_wait with after ${after} meanwhile.${LISTENING}`;
  }
  if (c && s.seats[c.seat].kind === "claude") return `It's my turn. Call poker_wait with after ${after}: it gives your_turn once the card has saved its advice.`;
  return `The card is playing ${c ? c.name : "the hand"}. Call poker_wait with after ${after}.${LISTENING}`;
}

const showPoker = tool({
  name: "show_poker",
  description: SKILL + "Show the poker card, where the person plays No-Limit Texas Hold'em for play chips. Heads-up, the person plays Claude at their level: " +
    "Beginner, Casual, Club or Strong, or Automatic, which starts at Casual and moves with their results. level sets it and keeps it for later games. " +
    "With game_id it opens that game, a table or a lesson. Without it, it opens the person's game in play, or starts a new heads-up game; new_game true starts one anyway, " +
    "and the game left counts as left. Every seat starts with 2,000 chips, and the blinds are 10 and 20. To seat people and computer players at a table, call poker_table instead. " +
    "Say in one line what the card shows, then call poker_wait. In Claude Code, start the listener instead, as the poker skill's section 4 says.",
  input: z.object({
    level: z.enum(LEVEL_CHOICES).optional().describe("The person's level, when they name one: kept for later games too, as poker_progress keeps it."),
    game_id: gameIdArg.optional().describe("A game, table or lesson to open, as poker_game or this tool gave it."),
    new_game: z.boolean().optional().describe("True to start a new heads-up game even when one is in play."),
  }),
  meta: { ui: { resourceUri: cardUri(CARD) } },
  run: async (ctx, a) => {
    try {
      let progress: Progress | undefined;
      if (a.level) {
        const p = await progressOf(ctx, `The person chose the poker level ${a.level}`, (x) => x.level === a.level ? x : { ...x, level: a.level! }, true);
        if (typeof p === "string") return refused(p);
        progress = p;
      }
      let g: GameRecord | string | null = null;
      if (a.game_id) g = await readGame(ctx, a.game_id);
      else if (!a.new_game) {
        const newest = await newestGame(ctx, "game");
        if (typeof newest === "string") return refused(newest);
        g = newest && newest.poker.status === "playing" ? newest : null;
      }
      if (typeof g === "string") return refused(g);
      if (g && progress && g.poker.format === "heads_up" && g.poker.status === "playing" && g.poker.level !== levelFor(progress) && !handInPlay(g.poker)) {
        const to = levelFor(progress);
        const moved = await saveGame(ctx, g.record_id, `The game moved to the level ${to}`, (x) => handInPlay(x.poker) ? x.poker : { ...x.poker, level: to });
        if (typeof moved !== "string") g = moved.game;
      }
      if (!g) {
        const made = await newHeadsUp(ctx, progress);
        if (typeof made === "string") return refused(made);
        g = made.g; progress = made.progress;
      } else if (g.poker.kind === "game" && g.poker.status === "playing" && !handInPlay(g.poker)) {
        const dealt = await dealNext(ctx, g.record_id);
        if (typeof dealt !== "string") g = dealt.game;
      }
      const s = g.poker;
      const text = s.kind === "lesson" ? `The poker card shows the lesson on ${s.lesson?.topic}, game_id ${g.record_id}.`
        : `The poker card shows "${g.title}", game_id ${g.record_id}: ${s.format === "heads_up" ? `heads-up against Claude at ${s.level}` : `a table of ${s.seats.length}`}, ` +
          `${s.played} hands played, ${s.status === "playing" ? "in play" : s.status}. ${s.status === "playing" ? START_LISTENING : ""}${nextStepWords(s)}`;
      return await shown(ctx, g, text, await linksFor(ctx, g), progress);
    } catch (err) { return refused((err as Error).message); }
  },
});

const pokerTable = tool({
  name: "poker_table",
  description: SKILL + "Set up a poker table of 2 to 6 seats around this computer, and show it on the poker card with its first hand dealt. " +
    "Each seat is a person, a computer player or Claude, with a name. A computer player has a style: its chart, tight or loose, before the flop, and its play, bold, cautious or level, after it. " +
    "Name each computer player with a made-up name. Give me true to the seat of the signed-in person, if they sit; it is the first person's seat when left out. " +
    "With two or more people, the card shows each person's seat link as a QR code: each scans their own, and their phone shows their two cards. " +
    "You never get the links. The game in play, if any, counts as left.",
  input: z.object({
    seats: z.array(z.object({
      name: z.string().trim().min(1).max(40).describe("The seat's name, as the table calls it."),
      kind: z.enum(["person", "computer", "claude"]),
      style: z.object({ chart: z.enum(["tight", "loose"]), play: z.enum(["bold", "cautious", "level"]) }).optional().describe("A computer player's style. Tight and level when left out."),
      me: z.boolean().optional().describe("True for the signed-in person's own seat."),
    })).min(2).max(MOST_SEATS).describe("The seats, in order around the table."),
    me_sits: z.boolean().optional().describe("False when the signed-in person deals but doesn't play."),
  }),
  meta: { ui: { resourceUri: cardUri(CARD) } },
  run: async (ctx, a) => {
    try {
      const names = a.seats.map((x) => x.name.toLowerCase());
      if (new Set(names).size !== names.length) return refused("Two seats have the same name. Give each seat its own.");
      if (!a.seats.some((x) => x.kind === "person")) return refused("A table needs at least one person.");
      if (a.seats.filter((x) => x.kind === "claude").length > 1) return refused("Claude takes one seat at most.");
      if (a.seats.filter((x) => x.me).length > 1) return refused("Only one seat is the signed-in person's.");
      if (a.seats.some((x) => x.me && x.kind !== "person")) return refused("The signed-in person's seat is a person's seat.");
      const marked = a.seats.findIndex((x) => x.me);
      const me = a.me_sits === false ? -1 : marked >= 0 ? marked : a.seats.findIndex((x) => x.kind === "person");
      const left = await leaveGameInPlay(ctx);
      if (left) return refused(left);
      const progress = await progressOf(ctx, "The person's first poker game", undefined, true);
      if (typeof progress === "string") return refused(progress);
      const state: PokerState = {
        version: 1, kind: "game", format: "table", level: levelFor(progress), me, played: 0, status: "playing", hands: [],
        seats: a.seats.map((x) => ({ name: x.name, kind: x.kind, chips: START_CHIPS, out: false,
          ...(x.kind === "computer" ? { style: x.style ?? { chart: "tight", play: "level" } } : {}) })),
      };
      const made = await newRecord(ctx, `Poker table, ${today()}`, "Poker table", state, "A new poker table, set up with poker_table");
      if (typeof made === "string") return refused(made);
      const links = await linksFor(ctx, made);
      const dealt = await dealNext(ctx, made.record_id);
      if (typeof dealt === "string") return refused(dealt);
      const g = dealt.game;
      const text = `The poker card shows "${g.title}", game_id ${g.record_id}: ${g.poker.seats.map((x, i) => `seat ${i} ${x.name} (${x.kind})`).join(", ")}. ` +
        (links.length ? `The card shows a QR code for each person's seat: ask each person to scan their own with their phone, which then shows their two cards. ` : "") +
        START_LISTENING + nextStepWords(g.poker);
      return await shown(ctx, g, text, links, progress);
    } catch (err) { return refused((err as Error).message); }
  },
});

async function claudeTurnOf(ctx: Ctx, g: GameRecord) {
  const h = handInPlay(g.poker);
  if (!h || choicesOf(g.poker, h)?.kind !== "claude") return {};
  const turn = turnNow(g.poker, (await hiddenOf(ctx, g.record_id)).claude_turn);
  return { claude_turn: turn ? { claimed: turn.claimed_at !== undefined } : null };
}

async function gameNamed(ctx: Ctx, id?: string): Promise<GameRecord | string> {
  if (id) return readGame(ctx, id);
  const g = await newestGame(ctx, "game");
  return g ?? "The person has no poker game yet. Start one with show_poker.";
}

export function departs(saved: { action: string; to: number; all_in?: true }, advice: Advice): boolean {
  if (advice.action === "all_in") return !saved.all_in;
  const kind = (x: string) => x === "bet" ? "raise" : x === "call" && saved.action === "check" ? "check" : x;
  if (kind(saved.action) !== kind(advice.action)) return true;
  if (kind(saved.action) !== "raise" || advice.to === undefined) return false;
  return saved.to !== advice.to && !(saved.all_in && advice.to >= saved.to);
}

async function mineOf(ctx: Ctx, was: GameRecord, m: { action: PlayAction; to?: number; reason: string; against?: string; against_id?: string }): Promise<{ game: GameRecord; before: GameRecord } | string> {
  const s = was.poker;
  const seat = s.seats.findIndex((x) => x.kind === "claude");
  if (seat < 0) return "I have no seat at this table.";
  const h = handInPlay(s);
  if (!h) return "No hand is in play.";
  if (legal(s.seats, h)?.seat !== seat) return "It isn't my turn.";
  const turn = turnNow(s, (await hiddenOf(ctx, was.record_id)).claude_turn);
  if (!turn || turn.seat !== seat) return NO_ADVICE;
  if (m.against_id) {
    const b = await bookOf(ctx);
    if (typeof b === "string") return b;
    const noted: Tendency[] = [...(b.opponent?.tendencies ?? []), ...b.players.flatMap((x) => x.tendencies)];
    if (!noted.some((t) => t.id === m.against_id)) {
      return `My notes hold no habit ${m.against_id}. Give against_id only for a habit's id from your_turn's notes, or give against alone.`;
    }
  }
  return await played(ctx, was.record_id, { seat, action: m.action, to: m.to }, "claude", (g, hand) =>
    hand.number !== turn.hand || hand.actions.length !== turn.index ? "The hand moved on before my action was saved." : null,
  (next) => {
    const done = next.hands.find((x) => x.number === turn.hand)!;
    const a = done.actions[turn.index];
    return {
      hand: turn.hand, street: a.street, index: turn.index, seat, action: m.action, ...(m.to !== undefined ? { to: m.to } : {}),
      departed: departs(a, turn.advice), reason: m.reason, ...(m.against ? { against: m.against } : {}), ...(m.against_id ? { against_id: m.against_id } : {}), advice: turn.advice,
    };
  });
}

const pokerAct = tool({
  name: "poker_act",
  description: SKILL + "Act in the hand in play for a person, as they said it, or with mine true for Claude's own seat: fold, check, call, bet or raise to an amount, or all in. " +
    "With mine, give reason, why Claude chose it, kept private until the match ends. When it plays against a habit, give against, the habit in a sentence, " +
    "and against_id, the habit's id, when Claude's notes hold it. " +
    "mine is refused until poker_wait has given your_turn for this action. " +
    "to is the seat's whole bet on this street after a bet or raise, so \"raise to 200\" gives to 200. For \"raise by 100\" add 100 to the bet to call. " +
    "seat is the person's seat number, from poker_game; heads-up and when left out, it is the seat to act. It refuses an action out of turn or an amount the rules don't allow, " +
    "and says what the seat may do. action deal deals the next hand once the last is over. It returns said, what happened, to say aloud.",
  input: z.object({
    game_id: gameIdArg.describe("The game, as show_poker or poker_table gave it."),
    action: z.enum(["fold", "check", "call", "bet", "raise", "all_in", "deal"]),
    to: z.number().int().min(1).max(MOST_SEATS * START_CHIPS).optional().describe("For bet and raise: the seat's whole bet on this street afterwards."),
    seat: z.number().int().min(0).max(MOST_SEATS - 1).optional().describe("The acting person's seat number. The seat to act when left out."),
    mine: z.boolean().optional().describe("True for Claude's own action, in Claude's seat, on Claude's turn."),
    reason: z.string().trim().min(1).max(300).optional().describe("With mine: why Claude chose this action, in a sentence. Never said aloud before the match ends."),
    against: z.string().trim().min(1).max(200).optional().describe("With mine: the habit this action plays against, in a sentence."),
    against_id: z.string().trim().min(1).max(40).optional().describe("With mine and against: the habit's id, when Claude's notes hold it."),
  }),
  run: async (ctx, a) => {
    try {
      const was = await readGame(ctx, a.game_id);
      if (typeof was === "string") return refused(was);
      const from = saidOf(was.poker);
      let saved: { game: GameRecord; before: GameRecord } | string;
      if (a.action === "deal") saved = await dealNext(ctx, a.game_id);
      else if (a.mine) {
        if ((a.action === "bet" || a.action === "raise") && a.to === undefined) return refused("Give to: my whole bet on this street after the bet or raise.");
        if (!a.reason) return refused("Give reason: why I chose this action, in a sentence. It stays private until the match ends.");
        if (a.against_id && !a.against) return refused("Give against too: the habit this action plays against, in a sentence.");
        saved = await mineOf(ctx, was, { action: a.action, to: a.to, reason: a.reason, against: a.against, against_id: a.against_id });
      } else {
        if ((a.action === "bet" || a.action === "raise") && a.to === undefined) return refused("Give to: the seat's whole bet on this street after the bet or raise.");
        const h = handInPlay(was.poker);
        const seat = a.seat ?? (h ? legal(was.poker.seats, h)?.seat : undefined);
        if (seat === undefined || seat === null) return refused(h ? "No one is to act: the card deals the next street." : "No hand is in play. Deal the next hand first: poker_act with action deal.");
        saved = await played(ctx, a.game_id, { seat, action: a.action, to: a.to }, "voice", (g) =>
          g.poker.seats[seat]?.kind === "claude" ? `Seat ${seat} is mine: act for it with mine true, on my turn.`
            : g.poker.seats[seat]?.kind !== "person" ? `Seat ${seat} is a computer player's: the card plays it.` : null);
      }
      if (typeof saved === "string") return refused(saved);
      const s = saved.game.poker;
      return answer({ game_id: saved.game.record_id, said: eventsSince(s, from).join(" "), next_after: saidText(saidOf(s)), status: s.status, next: nextStepWords(s),
        ...(s.status !== "playing" ? await owesNow(ctx) : {}) });
    } catch (err) { return refused((err as Error).message); }
  },
});

const WAIT_READ_MS = 1000, WAIT_MOST_S = 10, WAIT_USUAL_S = 5;
const QUIET_STOP_S = 120;

async function eventsAfter(ctx: Ctx, id: string, from: Said, seconds: number): Promise<{ g: GameRecord; waited_out: boolean; turn?: ClaudeTurn; no_advice?: boolean } | string> {
  const until = Date.now() + seconds * 1000, mostUntil = Date.now() + WAIT_MOST_S * 1000;
  const scope = await privateScope(ctx);
  if (typeof scope === "string") return scope;
  let known: GameRecord | undefined;
  for (;;) {
    const g = await readGame(ctx, id, scope, known);
    if (typeof g === "string") return g;
    known = g;
    const s = g.poker;
    if (s.kind !== "game") return "poker_wait waits in a game. Read a lesson's answer with poker_game.";
    const fresh = eventsSince(s, from).length > 0;
    const h = handInPlay(s);
    const toAct = h && s.status === "playing" ? legal(s.seats, h)?.seat : undefined;
    const mine = toAct !== undefined && toAct !== null && s.seats[toAct]?.kind === "claude";
    if (mine) {
      const turn = turnNow(s, (await hiddenOf(ctx, g.record_id)).claude_turn);
      if (turn) return { g, waited_out: false, turn };
      if (Date.now() + WAIT_READ_MS > mostUntil) return { g, waited_out: true, no_advice: true };
      await new Promise((r) => setTimeout(r, WAIT_READ_MS));
      continue;
    }
    const settled = !h || s.status !== "playing" || (toAct !== undefined && toAct !== null && !isEngine(s, toAct));
    if (fresh && settled) return { g, waited_out: false };
    if (Date.now() + WAIT_READ_MS > (fresh ? Math.max(until, mostUntil) : until)) return { g, waited_out: true };
    await new Promise((r) => setTimeout(r, WAIT_READ_MS));
  }
}

async function yourTurn(ctx: Ctx, g: GameRecord, turn: ClaudeTurn) {
  const s = g.poker, h = handInPlay(s)!;
  const hidden = await hiddenOf(ctx, g.record_id);
  const cards = hidden.hand === h.number ? hidden.cards[String(turn.seat)] : undefined;
  const snap = snapshot(s.seats, h);
  const b = await bookOf(ctx).catch(() => null);
  const book = b && typeof b !== "string" ? b : null;
  const level = s.level ?? (book ? levelFor(book.progress) : FIRST_LEVEL);
  const inHand = s.seats.flatMap((x, i) => x.kind === "person" && snap.seats[i].dealt && !snap.seats[i].folded ? [{ seat: i, name: x.name }] : []);
  return {
    seat: turn.seat, cards: cards ?? null, cards_said: cards ? `${cardWords(cards[0])} and ${cardWords(cards[1])}` : null,
    my_hand: cards && h.board.length >= 3 ? rank([...cards, ...h.board]).name : null,
    street: h.street, board: h.board, board_said: boardWords(h.board, 0, h.board.length).join(" "), pot: snap.pot, to_call: snap.to_call,
    may: choicesOf(s, h), position: positionOf(h, turn.seat), actions: h.actions.map((a) => actionWords(s, a)),
    advice: { ...turn.advice, said: playWords(turn.advice.action, turn.advice.to) },
    level, play_as: LEVEL_WORDS[level],
    notes: book ? {
      ...(inHand.some((x) => x.seat === s.me) ? { you: book.opponent?.tendencies ?? [] } : {}),
      players: inHand.filter((x) => x.seat !== s.me).map((x) => ({ seat: x.seat, name: x.name,
        tendencies: book.players.find((p) => p.name.toLowerCase() === x.name.toLowerCase())?.tendencies ?? [] })),
    } : null,
    then: "Choose your own action, as the player play_as describes: follow the advice, or depart from it on a hunch, a bluff or a habit in your notes. " +
      "Call poker_act with mine true, the action, to for a bet or raise, and a short private reason. When you play against a habit, give against, " +
      "the habit in a sentence, and against_id when your notes hold it. " +
      "Then say only the action aloud, in the first person, with a line in character if you like. Never say your cards, the advice or your reason.",
  };
}

const pokerWait = tool({
  name: "poker_wait",
  description: SKILL + "Wait for what happens next in the poker game: actions on the card, Claude's and the computer players' actions, the board and the showdown, and give them in words to say aloud. " +
    "The card can't start Claude's turn, so without it an action tapped on the card goes unsaid. In Claude Code, the listener in the poker skill's section 4 says when to call it. Elsewhere, call it after show_poker or poker_table, and after saying each action, with after, " +
    "the next_after the last poker tool gave. It returns once it is a person's turn or the hand is over, or after 5 seconds with nothing new. " +
    "On Claude's own turn it returns your_turn, with Claude's two cards and the engine's advice: Claude then chooses its action with poker_act and mine true. " +
    "Say say aloud, then follow next. After 2 minutes with nothing new it says to stop waiting until someone speaks. When someone speaks, answer them before waiting again.",
  input: z.object({
    game_id: gameIdArg.describe("The game, as show_poker or poker_table gave it."),
    after: z.string().max(40).describe("next_after from the last poker tool's result."),
    seconds: z.number().int().min(1).max(WAIT_MOST_S).optional().describe(`How long to wait at most. ${WAIT_USUAL_S} when left out.`),
    quiet_s: z.number().int().min(0).max(86_400).optional().describe("quiet_s from the last poker_wait. 0 or left out after something was said."),
  }),
  run: async (ctx, a) => {
    try {
      const from = saidFrom(a.after);
      if (!from) return refused("after is the next_after a poker tool gave, such as 3.7.3.0.");
      const began = Date.now();
      const got = await eventsAfter(ctx, a.game_id, from, a.seconds ?? WAIT_USUAL_S);
      if (typeof got === "string") return refused(got);
      const s = got.g.poker;
      const said = eventsSince(s, from);
      const quiet_s = said.length || got.turn ? 0 : (a.quiet_s ?? 0) + Math.round((Date.now() - began) / 1000);
      const h = handInPlay(s);
      const progress = s.status !== "playing" ? await progressOf(ctx).catch(() => null) : null;
      const turn = got.turn ? await claimed(ctx, got.g.record_id) ?? got.turn : null;
      if (turn) {
        return answer({
          game_id: got.g.record_id, status: s.status, say: said.join(" "), next_after: saidText(saidOf(s)), waited_out: false, quiet_s: 0,
          your_turn: await yourTurn(ctx, got.g, turn),
          next: `${said.length ? "Say say aloud. " : ""}It's my turn: choose my action as your_turn's then says.`,
        });
      }
      if (got.no_advice) {
        return answer({
          game_id: got.g.record_id, status: s.status, say: said.join(" "), next_after: saidText(saidOf(s)), waited_out: true, quiet_s, card_closed: true,
          next: `${said.length ? "Say say aloud. " : ""}It's my turn, and the card hasn't saved its advice: the poker card may be closed. ` +
            `Ask the person to open the poker card, then call poker_wait with after ${saidText(saidOf(s))}.`,
        });
      }
      return answer({
        game_id: got.g.record_id, status: s.status, say: said.join(" "), next_after: saidText(saidOf(s)), waited_out: got.waited_out, quiet_s,
        to_act: h ? choicesOf(s, h) : null, hand_over: !h,
        ...(progress && typeof progress !== "string" ? { progress: progressView(progress, 0), ...owedView(progress) } : {}),
        next: said.length || s.status !== "playing" ? `Say say aloud. ${nextStepWords(s)}`
          : quiet_s >= QUIET_STOP_S ? `Nothing for 2 minutes. Stop calling poker_wait. When someone speaks, answer them, then call poker_wait with after ${saidText(saidOf(s))} and quiet_s 0.`
          : `Nothing new. Call poker_wait again with after ${saidText(saidOf(s))} and quiet_s ${quiet_s}, unless someone has spoken: answer them first.${LISTENING}`,
      });
    } catch (err) { return refused((err as Error).message); }
  },
});

const ONE_PERSON = "Hints are for a table with one person: with more, a hint would tell the table about someone's cards.";
export function noHint(s: PokerState, people?: number[]): string | null {
  if (s.kind !== "game") return "A lesson's answer is the person's to find: no hint is given in a lesson.";
  if (!lonePerson(s)) return ONE_PERSON;
  if (people && lonePinned(people) !== s.me) return ONE_PERSON;
  const h = handInPlay(s);
  if (!h) return "No hand is in play.";
  if (legal(s.seats, h)?.seat !== s.me) return "It isn't the person's turn.";
  return null;
}

const pokerGame = tool({
  name: "poker_game",
  description: SKILL + "Read the poker game as the table sees it: each seat's chips and bet, the button, the board, the pot, whose turn it is and what they may do, " +
    "and each action so far. It gives no hidden card of the hand in play. last_hands give the finished hands for the review: the board, every hand turned over, " +
    "Claude's and the computer players' cards, the pots and who won them, and the numbers saved for each decision: the chance of winning against random hands, " +
    "the price of a call as a share of the pot, the position and the players in the hand. hint true gives the person their own cards and the numbers for this decision, " +
    "and notes the hint, only when one person plays and it is their turn; otherwise hint_problem says why. Ask for a hint only when the person asks. " +
    "On Claude's turn, claude_turn is null until the card has saved the advice, then says whether Claude has claimed the turn. " +
    "hands gives that many finished hands, up to 40. A lesson gives its spot and the answer judged. Without game_id it reads the newest game.",
  input: z.object({
    game_id: gameIdArg.optional().describe("The game or lesson. The person's newest game when left out."),
    hint: z.boolean().optional().describe("True only when the person asks for a hint on their turn."),
    hands: z.number().int().min(0).max(HANDS_KEPT).optional().describe("How many finished hands to give. 3 when left out."),
  }),
  run: async (ctx, a) => {
    try {
      let g = await gameNamed(ctx, a.game_id);
      if (typeof g === "string") return refused(g);
      if (!a.hint) return answer({ ...gameView(g, a.hands ?? 3), ...await claudeTurnOf(ctx, g), ...await owesNow(ctx) });
      const problem = noHint(g.poker) ?? (g.poker.kind === "game" ? noHint(g.poker, (await hiddenOf(ctx, g.record_id)).people) : null);
      if (problem) return answer({ ...gameView(g, a.hands ?? 3), hint_problem: problem });
      const saved = await saveGame(ctx, g.record_id, "The person asked for a poker hint", (x) => {
        const p = noHint(x.poker);
        if (p) return p;
        const h = handInPlay(x.poker)!;
        if (h.hints.includes(h.actions.length)) return x.poker;
        return { ...x.poker, hands: [...x.poker.hands.slice(0, -1), { ...h, hints: [...h.hints, h.actions.length] }] };
      });
      if (typeof saved === "string") return answer({ ...gameView(g, a.hands ?? 3), hint_problem: saved });
      g = saved.game;
      const s = g.poker, h = handInPlay(s)!;
      const hidden = await hiddenOf(ctx, g.record_id);
      const late = noHint(s, hidden.people);
      if (late) return answer({ ...gameView(g, a.hands ?? 3), hint_problem: late });
      const mine = hidden.hand === h.number ? hidden.cards[String(s.me)] : undefined;
      const numbers = h.numbers.find((n) => n.seat === s.me && n.action_index === h.actions.length) ?? null;
      const snap = snapshot(s.seats, h);
      return answer({
        ...gameView(g, a.hands ?? 3),
        hint: {
          your_cards: mine ?? null, your_cards_said: mine ? `${cardWords(mine[0])} and ${cardWords(mine[1])}` : null,
          your_hand: mine && h.board.length >= 3 ? rank([...mine, ...h.board]).name : null,
          numbers, price: snap.to_call ? Math.round(snap.to_call / (snap.pot + snap.to_call) * 1000) / 1000 : 0, position: positionOf(h, s.me),
          ...(numbers ? {} : { numbers_problem: "The card hasn't worked out the chance of winning yet: open the poker card, and ask again in a few seconds." }),
        },
      });
    } catch (err) { return refused((err as Error).message); }
  },
});

async function chooseLevel(ctx: Ctx, level: (typeof LEVEL_CHOICES)[number]): Promise<Progress | string> {
  const p = await progressOf(ctx, `The person chose the poker level ${level}`, (x) => x.level === level ? x : { ...x, level }, true);
  if (typeof p === "string") return p;
  const g = await newestGame(ctx, "game");
  if (g && typeof g !== "string" && g.poker.format === "heads_up" && g.poker.status === "playing" && g.poker.level !== levelFor(p)) {
    await saveGame(ctx, g.record_id, `The game moved to the level ${levelFor(p)}`, (x) => handInPlay(x.poker) ? x.poker : { ...x.poker, level: levelFor(p) });
  }
  return p;
}

const pokerProgress = tool({
  name: "poker_progress",
  description: SKILL + "Read the person's poker progress, kept in their private scope: their level, the level they play at, and at each level and at tables, " +
    "matches won and lost, hands played and big blinds won per 100 hands, and their last matches. level sets the level: Automatic starts at Casual, moves up a level " +
    "after a heads-up match won and down after two lost in a row; a named level plays every heads-up game there. A game in play moves to it between hands. " +
    "Between matches it also gives Claude's notes on how the person plays, and on each other person Claude played at a table. " +
    "After reviewing a match, save the notes with notes and game_id, without asking: you replaces the notes on the person, and each player named replaces theirs. " +
    "Each habit names the hands that showed it, from the person's last matches. forget clears one habit by its id, or every note with all, when the person asks.",
  input: z.object({
    level: z.enum(LEVEL_CHOICES).optional().describe("The level the person chose, when they choose one."),
    matches: z.number().int().min(0).max(MATCHES_KEPT).optional().describe("How many of the last matches to give. 20 when left out."),
    game_id: gameIdArg.optional().describe("With notes: the match Claude reviewed."),
    notes: z.object({
      you: z.array(tendencyArg).max(NOTES_KEPT).optional().describe("Every habit noted in how the signed-in person plays, at most 12. Left out, the notes on them stay."),
      players: z.array(z.object({ name: z.string().trim().min(1).max(40), tendencies: z.array(tendencyArg).max(NOTES_KEPT) })).max(MOST_SEATS)
        .optional().describe("Each other person at a table, by their seat's name, with every habit noted. An empty list ends a person's notes."),
    }).optional().describe("Claude's notes after reviewing game_id."),
    forget: z.string().trim().min(1).max(40).optional().describe("A habit's id to clear, or all to clear every note."),
  }),
  run: async (ctx, a) => {
    try {
      if (a.notes && !a.game_id) return refused("Give game_id, the match reviewed, with notes.");
      if (a.notes && a.forget) return refused("Save notes or forget one, not both at once.");
      const now = new Date().toISOString();
      const change = a.notes ? (b: Book) => withNotes(b, a.game_id!, a.notes!, now) : a.forget ? (b: Book) => withoutNotes(b, a.forget!, now) : undefined;
      const reason = a.notes ? "Claude's notes after a poker match" : a.forget ? "The person had Claude forget a note" : undefined;
      if (a.level) { const c = await chooseLevel(ctx, a.level); if (typeof c === "string") return refused(c); }
      const b = await bookOf(ctx, reason, change);
      if (typeof b === "string") return refused(b);
      const playing = await inPlay(ctx);
      return answer({ ...progressView(b.progress, a.matches ?? 20), ...(playing ? { notes_hidden: "Claude's notes show between matches." } : { notes: notesView(b) }),
        ...owedView(b.progress), ...(a.notes ? { saved: "Notes saved. Tell the person in one line what you noted." } : {}) });
    } catch (err) { return refused((err as Error).message); }
  },
});

async function answered(ctx: Ctx, id: string, given: string): Promise<{ game: GameRecord } | string> {
  return await saveGame(ctx, id, "The person answered a poker lesson", (g) => {
    const s = g.poker;
    if (s.kind !== "lesson" || !s.lesson) return "That is a game, not a lesson.";
    if (s.lesson.answer) return `The lesson was answered already: ${s.lesson.answer.given}, judged ${s.lesson.answer.judged}.`;
    const j = judge(s.lesson.spot, given);
    if (typeof j === "string") return j;
    return { ...s, status: "over", lesson: { ...s.lesson, answer: { given: given.trim().toLowerCase(), ...j } } };
  });
}

async function newLesson(ctx: Ctx, topic: string, question: string, spot: Spot, reason: string): Promise<GameRecord | string> {
  const problem = checkSpot(spot);
  if (problem) return problem;
  const state: PokerState = {
    version: 1, kind: "lesson", format: "heads_up", me: -1, seats: [], hands: [], played: 0, status: "playing",
    lesson: { topic, question, kind: spot.kind, spot },
  };
  return await newRecord(ctx, `Poker lesson, ${today()}, on ${topic}`, "Poker lesson", state, reason);
}

const pokerLesson = tool({
  name: "poker_lesson",
  description: SKILL + "Set a poker lesson on the poker card, or save the person's spoken answer to one. A lesson is one spot and one question, of one kind: " +
    "winner, which of two to four hands wins on a whole board; outs, how many cards still to come turn the person's hand into the winner, on the flop or the turn; " +
    "or decision, fold, call or raise, on the flop or the turn, against the opponent's hand or a range of up to 12 hands, given the pot and the bet to call. " +
    "fabrik checks the spot and judges the answer from the cards. Cards are written as rank then suit: As, Td, 7c. A range is written as AA, AKs, AQo or T9s. " +
    "To save a spoken answer, give game_id and answer: a hand's number from 1, a count of outs, or fold, call or raise.",
  input: z.object({
    topic: z.string().trim().min(1).max(200).optional().describe("The topic, from the poker skill's topic map."),
    question: z.string().trim().min(1).max(1000).optional().describe("The question the card shows."),
    spot: spotArg.optional().describe("The spot: kind, cards, board, hands, against, pot and to_call, as kind needs."),
    game_id: gameIdArg.optional().describe("The lesson, to save the person's spoken answer."),
    answer: z.string().trim().min(1).max(40).optional().describe("The person's answer."),
  }),
  meta: { ui: { resourceUri: cardUri(CARD) } },
  run: async (ctx, a) => {
    try {
      if (a.answer !== undefined) {
        if (!a.game_id) return refused("Give game_id, the lesson's, with the answer.");
        const saved = await answered(ctx, a.game_id, a.answer);
        if (typeof saved === "string") return refused(saved);
        return answer(gameView(saved.game));
      }
      if (!a.topic || !a.question || !a.spot) return refused("Give topic, question and spot to set a lesson, or game_id and answer to answer one.");
      const made = await newLesson(ctx, a.topic, a.question, a.spot as Spot, "A poker lesson, set with poker_lesson");
      if (typeof made === "string") return refused(made);
      return await shown(ctx, made, `The poker card shows the lesson on ${a.topic}, game_id ${made.record_id}. Explain the idea in two or three sentences, then wait for the answer.`);
    } catch (err) { return refused((err as Error).message); }
  },
});


const passArg = z.string().max(1000).optional();

type Engine = { js: string; parts: string[] };
let engine: Promise<Engine> | null = null;

async function engineFile(file: { name: string; bytes: number; sha256: string }): Promise<Uint8Array> {
  const source = Deno.env.get("POKER_ENGINE_SOURCE") || ENGINE_SOURCE;
  const res = await fetch(`${source}${file.name}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) { await res.body?.cancel(); throw new Error(`${file.name} gave HTTP ${res.status}`); }
  const tooLong = () => new Error(`${file.name} is longer than the pinned file's ${file.bytes} bytes`);
  const length = res.headers.get("content-length");
  if (length !== null && Number(length) > file.bytes) { await res.body?.cancel(); throw tooLong(); }
  const bytes = new Uint8Array(file.bytes);
  let got = 0;
  const reader = res.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > file.bytes) { await reader.cancel(); throw tooLong(); }
    bytes.set(value, got);
    got += value.length;
  }
  if (got !== file.bytes) throw new Error(`${file.name} is not the pinned file: ${got} bytes, not ${file.bytes}`);
  const sha = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
  if (sha !== file.sha256) throw new Error(`${file.name} is not the pinned file: SHA-256 ${sha}`);
  return bytes;
}

function engineOnce(): Promise<Engine> {
  engine ??= (async () => {
    const [js, wasm] = await Promise.all([engineFile(ENGINE_JS), engineFile(ENGINE_WASM)]);
    let base64 = "";
    for (let at = 0; at < wasm.length; at += 0x8000) base64 += String.fromCharCode(...wasm.subarray(at, at + 0x8000));
    base64 = btoa(base64);
    const parts: string[] = [];
    for (let at = 0; at < base64.length; at += PART_CHARS) parts.push(base64.slice(at, at + PART_CHARS));
    return { js: new TextDecoder().decode(js), parts };
  })();
  engine.catch(() => { engine = null; });
  return engine;
}

const cardEngine = appTool([CARD], {
  name: "card_poker_engine",
  description: "Give the poker card one part of the engine: part 0 carries its script too. The card joins the parts and starts the engine.",
  input: z.object({ part: z.number().int().min(0).max(63), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    let e: Engine;
    try { e = await engineOnce(); }
    catch (err) { return refused(`The poker engine couldn't be fetched: ${(err as Error).message}. Try again in a minute.`); }
    if (a.part >= e.parts.length) return refused(`The engine has ${e.parts.length} parts, 0 to ${e.parts.length - 1}.`);
    return {
      content: [{ type: "text", text: `Part ${a.part} of the poker engine.` }],
      structuredContent: { part: a.part, parts: e.parts.length, bytes: ENGINE_WASM.bytes, sha256: ENGINE_WASM.sha256, wasm: e.parts[a.part], ...(a.part === 0 ? { js: e.js } : {}) },
    };
  },
});

const turnShown = (t: ClaudeTurn) => ({ hand: t.hand, index: t.index, seat: t.seat, ready_at: t.ready_at, ...(t.claimed_at ? { claimed_at: t.claimed_at } : {}) });

async function cardState(ctx: Ctx, g: GameRecord) {
  const s = g.poker;
  const h = handInPlay(s);
  const out: Record<string, unknown> = { game: s, game_id: g.record_id, version_number: g.version_number, now: Date.now() };
  if (s.kind !== "game") return out;
  const hidden = await hiddenOf(ctx, g.record_id);
  out.links = hidden.links;
  if (!h) return out;
  const turn = turnNow(s, hidden.claude_turn);
  if (turn) out.claude_turn = turnShown(turn);
  out.snapshot = snapshot(s.seats, h);
  out.to_act = choicesOf(s, h);
  out.position = Object.fromEntries(s.seats.map((_, i) => [String(i), positionOf(h, i)]));
  if (hidden.hand !== h.number) return out;
  const cards: Record<string, [string, string]> = {}, players: Record<string, unknown> = {};
  s.seats.forEach((x, i) => {
    const c = hidden.cards[String(i)];
    if (!c || !h.dealt[i]) return;
    if (hidden.people.includes(i)) { if (lonePinned(hidden.people) === i && lonePerson(s) && x.kind === "person") cards[String(i)] = c; }
    else { cards[String(i)] = c; if (x.kind !== "person") players[String(i)] = playerFor(s, h, i); }
  });
  out.hidden = cards;
  out.players = players;
  return out;
}

const cardPoll = appTool([CARD], {
  name: "card_poker_poll",
  description: "Give the poker card the game when its version is newer than version_number, the hand in play, the cards the card may hold, and a new pass.",
  input: z.object({ game_id: gameIdArg, version_number: z.number().int().min(0).optional(), pass: passArg }),
  run: async (ctx, a) => {
    const now = Date.now(), first = await cardFirst(a.pass, ctx.person, now);
    if (first === null) return refused(CARD_ONLY);
    const g = await readGame(ctx, a.game_id);
    if (typeof g === "string") return refused(g);
    const fresh = await renewedPass(ctx.person, now, first);
    if (a.version_number === g.version_number) {
      const hidden = g.poker.kind === "game" ? await hiddenOf(ctx, g.record_id) : null;
      const turn = hidden ? turnNow(g.poker, hidden.claude_turn) : null;
      return { content: [{ type: "text", text: "No change." }], structuredContent: { same: true, version_number: g.version_number, now: Date.now(),
        ...(hidden ? { links: hidden.links } : {}), ...(turn ? { claude_turn: turnShown(turn) } : {}), ...(fresh ? { pass: fresh } : {}) } };
    }
    return { content: [{ type: "text", text: `Version ${g.version_number}.` }], structuredContent: { ...await cardState(ctx, g), ...(fresh ? { pass: fresh } : {}) } };
  },
});

async function cardAnswer(ctx: Ctx, g: GameRecord, said: string): Promise<Result> {
  return { content: [{ type: "text", text: said }], structuredContent: { ...await cardState(ctx, g), said } };
}

const cardDeal = appTool([CARD], {
  name: "card_poker_deal",
  description: "Deal the next poker hand from the card's Next hand, once the last hand is over.",
  input: z.object({ game_id: gameIdArg, pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    const saved = await dealNext(ctx, a.game_id);
    if (typeof saved === "string") return refused(saved);
    return cardAnswer(ctx, saved.game, `Hand ${saved.game.poker.hands[saved.game.poker.hands.length - 1]?.number} is dealt.`);
  },
});

const cardAct = appTool([CARD], {
  name: "card_poker_act",
  description: "Save an action from the poker card: a person's, tapped on the card, by card, or a computer player's, as the engine decided it, by engine. " +
    "Claude's seat isn't played here: the card saves the engine's advice with card_poker_advice, and Claude acts. " +
    "hand and index are the hand's number and how many actions it had when the card drew it, so an action on a hand that moved on is refused.",
  input: z.object({
    game_id: gameIdArg, hand: z.number().int().min(1), index: z.number().int().min(0).max(400), seat: z.number().int().min(0).max(MOST_SEATS - 1),
    action: z.enum(["fold", "check", "call", "bet", "raise", "all_in"]), to: z.number().int().min(1).max(MOST_SEATS * START_CHIPS).optional(),
    by: z.enum(["card", "engine"]), pass: passArg,
  }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    const saved = await played(ctx, a.game_id, { seat: a.seat, action: a.action, to: a.to }, a.by, (g, h) => {
      if (h.number !== a.hand || h.actions.length !== a.index) return "The hand moved on before this action was saved.";
      const kind = g.poker.seats[a.seat]?.kind;
      if (a.by === "engine" && kind === "person") return "A person's seat acts by card, not by engine.";
      if (kind === "claude") return "Claude chooses its own action: save the engine's advice with card_poker_advice.";
      if (a.by === "card" && kind !== "person") return "The computer players' seats act by engine.";
      return null;
    });
    if (typeof saved === "string") return refused(saved);
    return cardAnswer(ctx, saved.game, eventsSince(saved.game.poker, { hand: a.hand, actions: a.index, board: saved.before.poker.hands[saved.before.poker.hands.length - 1]?.board.length ?? 0, done: false }).join(" "));
  },
});

const cardAdvice = appTool([CARD], {
  name: "card_poker_advice",
  description: "Save the engine's advice for Claude's action from the poker card: the action the engine chose for Claude's seat and the numbers the card worked out. " +
    "hand and index are the hand's number and how many actions it had when the card worked it out, so advice for a hand that moved on is refused. " +
    "The first advice saved for an action stands.",
  input: z.object({ game_id: gameIdArg, hand: z.number().int().min(1), index: z.number().int().min(0).max(400), advice: storedAdvice, pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    try {
      const g = await readGame(ctx, a.game_id);
      if (typeof g === "string") return refused(g);
      const s = g.poker, h = handInPlay(s);
      if (s.kind !== "game" || s.status !== "playing" || !h) return refused("No hand is in play.");
      if (h.number !== a.hand || h.actions.length !== a.index) return refused("The hand moved on before this advice was saved.");
      const seat = legal(s.seats, h)?.seat;
      if (seat === undefined || seat === null || s.seats[seat]?.kind !== "claude") return refused("It isn't Claude's turn.");
      const r = await pokerCall(ctx, "fabrik_poker_claude", { p_record: g.record_id, p_turn: { hand: a.hand, index: a.index, seat, advice: a.advice }, p_claim: false, p_decision: null });
      return { content: [{ type: "text", text: "The advice is saved for Claude." }], structuredContent: { claude_turn: r?.claude_turn ? turnShown(r.claude_turn) : null, now: Date.now() } };
    } catch (err) { return refused((err as Error).message); }
  },
});

const cardNumbers = appTool([CARD], {
  name: "card_poker_numbers",
  description: "Save the coaching numbers the poker card worked out for a person's decisions: the chance of winning against random hands, from the engine's 2,000 deals, " +
    "the price of the call and the players in the hand. In the hand in play only for the one person at the table; with two or more people, only after the hand, for cards shown.",
  input: z.object({
    game_id: gameIdArg, hand: z.number().int().min(1),
    numbers: z.array(z.object({ seat: z.number().int().min(0).max(MOST_SEATS - 1), action_index: z.number().int().min(0).max(400),
      chance: z.number().min(0).max(1).nullable(), price: z.number().min(0).max(1).nullable(), players: z.number().int().min(1).max(MOST_SEATS) })).min(1).max(100),
    pass: passArg,
  }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    const saved = await saveGame(ctx, a.game_id, "The poker card saved its coaching numbers", (g) => {
      const s = g.poker;
      const at = s.hands.findIndex((h) => h.number === a.hand);
      if (at < 0) return `Hand ${a.hand} isn't kept.`;
      const h = s.hands[at];
      for (const n of a.numbers) {
        if (s.seats[n.seat]?.kind !== "person") return `Seat ${n.seat} isn't a person's.`;
        if (n.action_index > h.actions.length) return `Hand ${a.hand} has ${h.actions.length} actions.`;
        if (h.street !== "done" && !lonePerson(s)) return "With two or more people, numbers are saved after the hand.";
        if (h.street === "done" && !lonePerson(s) && !h.shown[String(n.seat)]) return `Seat ${n.seat}'s cards weren't shown.`;
      }
      const kept = h.numbers.filter((x) => !a.numbers.some((n) => n.seat === x.seat && n.action_index === x.action_index));
      const added = a.numbers.map((n) => ({ ...n, position: positionOf(h, n.seat) }));
      const numbers = [...kept, ...added].sort((x, y) => x.action_index - y.action_index || x.seat - y.seat);
      return { ...s, hands: s.hands.map((x, i) => i === at ? { ...x, numbers } : x) };
    });
    if (typeof saved === "string") return refused(saved);
    return { content: [{ type: "text", text: `${a.numbers.length} numbers kept.` }], structuredContent: { version_number: saved.game.version_number } };
  },
});

const cardLink = appTool([CARD], {
  name: "card_poker_link",
  description: "Make a new link for a person's seat, from the poker card's Link again: the old link ends, and the phone that held it shows nothing more.",
  input: z.object({ game_id: gameIdArg, seat: z.number().int().min(0).max(MOST_SEATS - 1), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    const g = await readGame(ctx, a.game_id);
    if (typeof g === "string") return refused(g);
    if (g.poker.status !== "playing") return refused("The match is over, so its seats need no links.");
    if (g.poker.seats[a.seat]?.kind !== "person" || peopleOf(g.poker) < 2) return refused("Only a person's seat at a table of two or more people has a link.");
    const link = await newLink(ctx, g.record_id, a.seat);
    return { content: [{ type: "text", text: `Seat ${a.seat} has a new link.` }], structuredContent: link };
  },
});

const cardAnswerLesson = appTool([CARD], {
  name: "card_poker_answer",
  description: "Save the person's answer to a poker lesson from the poker card, judged from the cards.",
  input: z.object({ game_id: gameIdArg, given: z.string().trim().min(1).max(40), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    const saved = await answered(ctx, a.game_id, a.given);
    if (typeof saved === "string") return refused(saved);
    return cardAnswer(ctx, saved.game, `Judged ${saved.game.poker.lesson?.answer?.judged}.`);
  },
});

const cardNew = appTool([CARD], {
  name: "card_poker_new",
  description: "Start a new heads-up poker game against Claude from the poker card's New game, at the person's level. The game in play counts as left.",
  input: z.object({ pass: passArg }),
  run: async (ctx, a) => {
    const first = await cardFirst(a.pass, ctx.person);
    if (first === null) return refused(CARD_ONLY);
    const made = await newHeadsUp(ctx);
    if (typeof made === "string") return refused(made);
    const pass = await renewedPass(ctx.person, Date.now(), first);
    return { content: [{ type: "text", text: `A new game, "${made.g.title}", game_id ${made.g.record_id}.` }],
      structuredContent: { ...await cardState(ctx, made.g), progress: progressView(made.progress, 0), ...(pass ? { pass } : {}) } };
  },
});

const LESSON_KINDS = ["winner", "outs", "decision"] as const;

const cardLesson = appTool([CARD], {
  name: "card_poker_lesson",
  description: "Deal a poker lesson from the poker card's Lesson or Next lesson: fabrik deals the spot itself, of kind, or of a kind it picks, " +
    "and the card shows it in place of the game.",
  input: z.object({ kind: z.enum(LESSON_KINDS).optional(), pass: passArg }),
  run: async (ctx, a) => {
    const first = await cardFirst(a.pass, ctx.person);
    if (first === null) return refused(CARD_ONLY);
    try {
      const dealt = dealtLesson(a.kind ?? LESSON_KINDS[cryptoRandom(LESSON_KINDS.length)], cryptoRandom);
      const made = await newLesson(ctx, dealt.topic, dealt.question, dealt.spot, "A poker lesson, dealt from the poker card");
      if (typeof made === "string") return refused(made);
      const pass = await renewedPass(ctx.person, Date.now(), first);
      return { content: [{ type: "text", text: `A lesson on ${dealt.topic}, game_id ${made.record_id}.` }],
        structuredContent: { ...await cardState(ctx, made), ...(pass ? { pass } : {}) } };
    } catch (err) { return refused((err as Error).message); }
  },
});

const cardProgress = appTool([CARD], {
  name: "card_poker_progress",
  description: "Give the poker card's Dashboard the person's poker progress and their last 20 matches. level keeps the level they chose on it, " +
    "as poker_progress does.",
  input: z.object({ level: z.enum(LEVEL_CHOICES).optional(), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    try {
      if (a.level) { const c = await chooseLevel(ctx, a.level); if (typeof c === "string") return refused(c); }
      const b = await bookOf(ctx);
      if (typeof b === "string") return refused(b);
      const p = b.progress;
      return { content: [{ type: "text", text: `Level ${p.level}, playing at ${levelFor(p)}.` }],
        structuredContent: { progress: progressView(p, 20), levels: LEVELS, ...(await inPlay(ctx) ? { notes_hidden: true } : { notes: notesView(b) }) } };
    } catch (err) { return refused((err as Error).message); }
  },
});

const cardForget = appTool([CARD], {
  name: "card_poker_forget",
  description: "Clear one of Claude's notes on how the person plays, from the poker card's Dashboard, by the habit's id, or every note with all. " +
    "Earlier versions of the Poker progress record keep them.",
  input: z.object({ forget: z.string().trim().min(1).max(40), pass: passArg }),
  run: async (ctx, a) => {
    if (await cardFirst(a.pass, ctx.person) === null) return refused(CARD_ONLY);
    try {
      if (await inPlay(ctx)) return refused("Claude's notes show, and can be cleared, between matches.");
      const b = await bookOf(ctx, "The person had Claude forget a note", (x) => withoutNotes(x, a.forget, new Date().toISOString()));
      if (typeof b === "string") return refused(b);
      return { content: [{ type: "text", text: a.forget === "all" ? "Every note is cleared." : "The note is cleared." }], structuredContent: { notes: notesView(b) } };
    } catch (err) { return refused((err as Error).message); }
  },
});

export const POKER_TOOLS: Tool[] = [showPoker, pokerTable, pokerAct, pokerWait, pokerGame, pokerProgress, pokerLesson,
  cardEngine, cardPoll, cardDeal, cardAct, cardAdvice, cardNumbers, cardLink, cardAnswerLesson, cardNew, cardLesson, cardProgress, cardForget];
