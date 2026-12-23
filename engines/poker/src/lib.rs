use std::collections::BTreeSet;

use rand::rngs::StdRng;
use rand::{RngExt, SeedableRng};
use rs_poker::arena::action::AgentAction;
use rs_poker::arena::agent::AgentConfig;
use rs_poker::arena::game_state::{Round, RoundData};
use rs_poker::arena::{ConfigAgentBuilder, GameState, GameStateBuilder};
use rs_poker::core::{Card, CardBitSet, Hand, PlayerBitSet, Rank, Rankable, Suit, Value};
use rs_poker::holdem::PreflopHand;
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

const MAX_SEATS: usize = 10;

const CARD_KEYS: [&str; 8] = ["cards", "hand", "hands", "hole", "hole_cards", "hidden", "shown", "deck"];


#[derive(Deserialize)]
struct Snapshot {
    small_blind: f64,
    big_blind: f64,
    button: usize,
    street: String,
    board: Vec<String>,
    seats: Vec<SeatIn>,
    to_act: usize,
    to_call: f64,
    min_raise_to: f64,
    max_to: f64,
    pot: f64,
    last_raise: f64,
    #[serde(default)]
    acted: Vec<bool>,
    #[serde(default)]
    raises: Option<u8>,
}

#[derive(Deserialize, Clone)]
struct SeatIn {
    start: f64,
    chips: f64,
    bet: f64,
    total: f64,
    folded: bool,
    all_in: bool,
    dealt: bool,
}

impl SeatIn {
    fn in_hand(&self) -> bool {
        self.dealt && !self.folded
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Player {
    Random,
    Calling,
    Pot { percent_call: Vec<f64> },
    Search { counts: Vec<u64>, chart: String },
    ChartThenPot { chart: String, percent_call: Vec<f64> },
}


fn card(s: &str) -> Result<Card, String> {
    let mut chars = s.chars();
    let (Some(r), Some(u), None) = (chars.next(), chars.next(), chars.next()) else {
        return Err(format!("'{s}' is not a card: a card is a rank and a suit, such as As or Td"));
    };
    if !"23456789TJQKA".contains(r) || !"cdhs".contains(u) {
        return Err(format!("'{s}' is not a card: ranks are 23456789TJQKA and suits cdhs"));
    }
    match (Value::from_char(r), Suit::from_char(u)) {
        (Some(v), Some(s)) => Ok(Card::new(v, s)),
        _ => Err(format!("'{s}' is not a card")),
    }
}

fn cards(list: &[String], used: &mut CardBitSet) -> Result<Vec<Card>, String> {
    list.iter()
        .map(|s| {
            let c = card(s)?;
            if used.contains(c) {
                return Err(format!("the card {s} is given twice"));
            }
            used.insert(c);
            Ok(c)
        })
        .collect()
}

fn parse<T: for<'de> Deserialize<'de>>(what: &str, text: &str) -> Result<T, String> {
    serde_json::from_str(text).map_err(|e| format!("{what}: {e}"))
}


pub fn decide_json(snapshot_json: &str, cards_json: &str, player_json: &str, seed: u64) -> String {
    match decide_inner(snapshot_json, cards_json, player_json, seed) {
        Ok(v) => v.to_string(),
        Err(e) => json!({ "error": e }).to_string(),
    }
}

fn decide_inner(snapshot_json: &str, cards_json: &str, player_json: &str, seed: u64) -> Result<Json, String> {
    let raw: Json = parse("snapshot", snapshot_json)?;
    refuse_cards(&raw)?;
    let snap: Snapshot = serde_json::from_value(raw).map_err(|e| format!("snapshot: {e}"))?;
    let hole: Vec<String> = parse("cards", cards_json)?;
    let player: Player = parse("player", player_json)?;
    check_snapshot(&snap)?;

    let round = match snap.street.as_str() {
        "preflop" => Round::Preflop,
        "flop" => Round::Flop,
        "turn" => Round::Turn,
        "river" => Round::River,
        other => return Err(format!("street '{other}' is not preflop, flop, turn or river")),
    };
    let want = match round { Round::Preflop => 0, Round::Flop => 3, Round::Turn => 4, _ => 5 };
    if snap.board.len() != want {
        return Err(format!("the {} has {want} board cards, not {}", snap.street, snap.board.len()));
    }
    let mut used = CardBitSet::new();
    let board = cards(&snap.board, &mut used)?;
    if hole.len() != 2 {
        return Err(format!("cards: the seat to act has two cards, not {}", hole.len()));
    }
    let hole = cards(&hole, &mut used)?;

    let preflop = round == Round::Preflop;
    let (config, compact_to_hand) = match &player {
        Player::Random => (r#"{"type":"random"}"#.to_string(), false),
        Player::Calling => (r#"{"type":"calling"}"#.to_string(), false),
        Player::Pot { percent_call } => (pot_config(percent_call)?, true),
        Player::Search { counts, chart } => (search_config(counts, chart)?, false),
        Player::ChartThenPot { chart, percent_call } => {
            if preflop {
                (search_config(&[1], chart)?, false)
            } else {
                (pot_config(percent_call)?, true)
            }
        }
    };
    let config: AgentConfig = serde_json::from_str(&config).map_err(|e| format!("player: {e}"))?;

    let (gs, me) = game_state(&snap, round, &board, &hole, compact_to_hand)?;
    let builder = ConfigAgentBuilder::new(config).map_err(|e| format!("player: {e}"))?;
    let mut agent = builder.player_idx(me).game_state(gs.clone()).rng_seed(seed).build();

    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .map_err(|e| format!("engine: {e}"))?;
    let action = runtime.block_on(agent.act(u128::from(seed), &gs));
    Ok(answer(&snap, action))
}

fn refuse_cards(raw: &Json) -> Result<(), String> {
    let Some(top) = raw.as_object() else { return Err("snapshot: not an object".into()) };
    let seats = top.get("seats").and_then(Json::as_array).cloned().unwrap_or_default();
    let mut objects = vec![top.clone()];
    objects.extend(seats.iter().filter_map(|s| s.as_object().cloned()));
    for o in &objects {
        if let Some(k) = CARD_KEYS.iter().find(|k| o.contains_key(**k)) {
            return Err(format!("snapshot: '{k}' is refused. The engine takes only the acting seat's cards, in cards_json"));
        }
    }
    Ok(())
}

fn finite(name: &str, x: f64) -> Result<(), String> {
    if x.is_finite() && x >= 0.0 { Ok(()) } else { Err(format!("snapshot: {name} must be a number of chips, not {x}")) }
}

fn check_snapshot(s: &Snapshot) -> Result<(), String> {
    let n = s.seats.len();
    if !(2..=MAX_SEATS).contains(&n) {
        return Err(format!("snapshot: a table has 2 to {MAX_SEATS} seats, not {n}"));
    }
    for (name, x) in [
        ("small_blind", s.small_blind), ("big_blind", s.big_blind), ("to_call", s.to_call),
        ("min_raise_to", s.min_raise_to), ("max_to", s.max_to), ("pot", s.pot), ("last_raise", s.last_raise),
    ] {
        finite(name, x)?;
    }
    if s.big_blind <= 0.0 {
        return Err("snapshot: big_blind must be above 0".into());
    }
    for (i, seat) in s.seats.iter().enumerate() {
        for (name, x) in [("start", seat.start), ("chips", seat.chips), ("bet", seat.bet), ("total", seat.total)] {
            finite(&format!("seats[{i}].{name}"), x)?;
        }
    }
    if s.button >= n || s.to_act >= n {
        return Err("snapshot: button and to_act must be seat numbers".into());
    }
    if s.acted.len() > n {
        return Err("snapshot: acted has more entries than seats".into());
    }
    let me = &s.seats[s.to_act];
    if !me.in_hand() || me.all_in || me.chips <= 0.0 {
        return Err("snapshot: the seat to act has folded, is all-in or was not dealt in".into());
    }
    if s.seats.iter().filter(|x| x.in_hand()).count() < 2 {
        return Err("snapshot: fewer than two seats are in the hand".into());
    }
    Ok(())
}

fn game_state(s: &Snapshot, round: Round, board: &[Card], hole: &[Card], to_hand_only: bool) -> Result<(GameState, usize), String> {
    let keep: Vec<usize> = (0..s.seats.len())
        .filter(|&i| if to_hand_only { s.seats[i].in_hand() } else { s.seats[i].dealt })
        .collect();
    let seats: Vec<SeatIn> = keep.iter().map(|&i| s.seats[i].clone()).collect();
    let m = seats.len();
    let me = keep.iter().position(|&i| i == s.to_act).ok_or("snapshot: the seat to act is not in the hand")?;
    let dealer = (0..s.seats.len())
        .map(|k| (s.button + s.seats.len() - k) % s.seats.len())
        .find_map(|i| keep.iter().position(|&j| j == i))
        .unwrap_or(0);
    let acted = |i: usize| s.acted.get(keep[i]).copied().unwrap_or(false);

    let mut board_hand = Hand::new();
    board_hand.extend(board.iter().copied());
    let mut my_hand = board_hand;
    my_hand.extend(hole.iter().copied());
    let hands: Vec<Hand> = (0..m).map(|i| if i == me { my_hand } else { board_hand }).collect();

    let current = (seats[me].bet + s.to_call) as f32;
    let blinds = if round == Round::Preflop { s.big_blind } else { 0.0 };
    let raises = s.raises.unwrap_or_else(|| {
        let levels: BTreeSet<u64> = seats.iter().filter(|x| x.bet > blinds).map(|x| x.bet as u64).collect();
        levels.len().min(u8::MAX as usize) as u8
    });
    let forced = if round == Round::Preflop { 2 } else { 0 };
    let min_raise = if s.min_raise_to > f64::from(current) {
        s.min_raise_to as f32 - current
    } else if s.last_raise > 0.0 {
        s.last_raise as f32
    } else {
        s.big_blind as f32
    };

    let mut active = PlayerBitSet::default();
    let mut all_in = PlayerBitSet::default();
    let mut in_hand = PlayerBitSet::default();
    let mut needs = PlayerBitSet::default();
    for (i, x) in seats.iter().enumerate() {
        if !x.in_hand() {
            continue;
        }
        in_hand.enable(i);
        if x.all_in || x.chips <= 0.0 {
            all_in.enable(i);
        } else {
            active.enable(i);
            if !acted(i) || (x.bet as f32) < current {
                needs.enable(i);
            }
        }
    }
    needs.enable(me);

    let round_data = RoundData {
        starting_player_active: in_hand,
        needs_action: needs,
        min_raise,
        bet: current,
        player_bet: seats.iter().map(|x| x.bet as f32).collect(),
        total_bet_count: raises.saturating_add(forced),
        total_raise_count: raises,
        forced_bet_count: forced,
        to_act_idx: me,
    };
    let mut gs = GameStateBuilder::new()
        .stacks(seats.iter().map(|x| if x.in_hand() { x.chips as f32 } else { 0.0 }).collect::<Vec<_>>())
        .blinds(s.big_blind as f32, s.small_blind as f32)
        .dealer_idx(dealer)
        .max_raises_per_round(None)
        .round(round)
        .board(board)
        .hands(hands)
        .player_bet(seats.iter().map(|x| x.total as f32).collect::<Vec<_>>())
        .round_data(round_data)
        .build()
        .map_err(|e| format!("snapshot: {e}"))?;
    gs.player_active = active;
    gs.player_all_in = all_in;
    gs.starting_stacks = seats.iter().map(|x| x.start as f32).collect();
    gs.total_pot = s.pot as f32;
    Ok((gs, me))
}

fn answer(s: &Snapshot, action: AgentAction) -> Json {
    let me = &s.seats[s.to_act];
    let current = me.bet + s.to_call;
    let max_to = s.max_to.min(me.bet + me.chips).floor();
    let reopened = !(s.acted.get(s.to_act).copied().unwrap_or(false) && s.to_call > 0.0);
    let can_raise = reopened && max_to > current;
    let low = s.min_raise_to.ceil().min(max_to);
    let call = || if s.to_call > 0.0 { json!({"action": "call"}) } else { json!({"action": "check"}) };
    let raise = |to: f64| {
        let to = to.round().clamp(low, max_to);
        if !can_raise || to <= current { call() } else { json!({"action": "raise", "to": to as u64}) }
    };
    match action {
        AgentAction::Fold if s.to_call > 0.0 => json!({"action": "fold"}),
        AgentAction::Fold | AgentAction::Call => call(),
        AgentAction::Bet(x) if f64::from(x) < current + 0.5 => call(),
        AgentAction::Bet(x) => raise(f64::from(x)),
        AgentAction::AllIn => raise(max_to),
    }
}


fn pot_config(percent_call: &[f64]) -> Result<String, String> {
    if percent_call.is_empty() || percent_call.iter().any(|p| !(0.0..=1.0).contains(p)) {
        return Err("player: percent_call is a list of chances from 0 to 1".into());
    }
    Ok(json!({"type": "random_pot_control", "percent_call": percent_call}).to_string())
}

const NARROW: &str = r#"{
  "preflop":{"call_enabled":true,"raise_mult":[2.5],"pot_mult":[],"setup_shove":false,"all_in":false},
  "flop":{"call_enabled":true,"raise_mult":[],"pot_mult":[0.5],"setup_shove":false,"all_in":false},
  "turn":{"call_enabled":true,"raise_mult":[],"pot_mult":[0.75],"setup_shove":false,"all_in":false},
  "river":{"call_enabled":true,"raise_mult":[],"pot_mult":[0.75],"setup_shove":false,"all_in":true}}"#;

const SEARCH_DEPTH: usize = 4;

fn search_config(counts: &[u64], chart: &str) -> Result<String, String> {
    if counts.is_empty() || counts.len() > 6 || counts.iter().any(|&c| !(1..=1000).contains(&c)) {
        return Err("player: counts is a list of 1 to 6 numbers, each 1 to 1000".into());
    }
    let style = match chart {
        "heads_up" | "tight" | "loose" => chart,
        other => return Err(format!("player: chart '{other}' is not heads_up, tight or loose")),
    };
    let widths = vec![1; counts.len().max(SEARCH_DEPTH)];
    let narrow: Json = serde_json::from_str(NARROW).map_err(|e| e.to_string())?;
    let chart: Json = serde_json::from_str(&chart_json(style)).map_err(|e| e.to_string())?;
    Ok(json!({
        "type": "cfr_preflop_chart",
        "hand_estimator": "uniform",
        "exploration": {"budget": [
            {"type": "per_depth_iterations", "counts": counts},
            {"type": "max_width", "recursive_widths": widths}
        ]},
        "preflop_config": chart,
        "postflop_config": narrow
    })
    .to_string())
}

fn start_score(h: &PreflopHand) -> f32 {
    let v = |x: u8| -> f32 {
        match x {
            12 => 10.0,
            11 => 8.0,
            10 => 7.0,
            9 => 6.0,
            x => (x as f32 + 2.0) / 2.0,
        }
    };
    let (hi, lo) = (h.high() as u8, h.low() as u8);
    if h.is_pair() {
        return (v(hi) * 2.0).max(5.0);
    }
    let mut s = v(hi);
    if h.suited() {
        s += 2.0;
    }
    let gap = hi - lo - 1;
    s -= match gap {
        0 => 0.0,
        1 => 1.0,
        2 => 2.0,
        3 => 4.0,
        _ => 5.0,
    };
    if gap <= 1 && hi < 10 {
        s += 1.0;
    }
    s
}

fn chart_json(style: &str) -> String {
    let mut hands: Vec<(PreflopHand, f32)> = PreflopHand::all().into_iter().map(|h| (h, start_score(&h))).collect();
    hands.sort_by(|a, b| b.1.total_cmp(&a.1));
    let hu = style == "heads_up";
    let loose = style == "loose";
    let open = if hu {
        [0.0, 0.80, 0.80, 0.35, 0.27, 0.22]
    } else if loose {
        [0.0, 0.55, 0.55, 0.35, 0.27, 0.22]
    } else {
        [0.0, 0.40, 0.40, 0.25, 0.18, 0.14]
    };
    let mut out = Vec::new();
    for (p, &share) in open.iter().enumerate() {
        let pick = |from: f32, to: f32, strat: &str| -> Vec<String> {
            let (a, b) = ((from * 169.0) as usize, ((to * 169.0) as usize).min(169));
            hands[a.min(b)..b].iter().map(|(h, _)| format!(r#""{}":{}"#, h.to_notation(), strat)).collect()
        };
        let rfi = if share > 0.0 { pick(0.0, share, r#"{"raise":1.0}"#) } else { vec![] };
        let defend = if p <= 1 {
            if hu { 0.60 } else if loose { 0.45 } else { 0.35 }
        } else {
            share * 0.7
        };
        let three = if hu { 0.12 } else { 0.05 };
        let mut vs_open = pick(0.0, three, r#"{"raise":1.0}"#);
        vs_open.extend(pick(three, defend.max(three), r#"{"call":1.0}"#));
        let mut vs_3bet = pick(0.0, 0.03, r#"{"raise":1.0}"#);
        vs_3bet.extend(pick(0.03, 0.10, r#"{"call":1.0}"#));
        let vs_4bet = pick(0.0, 0.04, r#"{"call":1.0}"#);
        out.push(format!(
            r#"{{"rfi":{{{}}},"vs_open":{{{}}},"vs_3bet":{{{}}},"vs_4bet":{{{}}}}}"#,
            rfi.join(","),
            vs_open.join(","),
            vs_3bet.join(","),
            vs_4bet.join(",")
        ));
    }
    format!(r#"{{"positions":[{}]}}"#, out.join(","))
}


#[derive(Deserialize)]
#[serde(untagged)]
enum Against {
    Players { players: usize },
    Hands { hands: Vec<Vec<String>> },
    Range { range: Vec<String> },
}

const MAX_DEALS: u32 = 200_000;

pub fn chance_value(cards_json: &str, board_json: &str, against_json: &str, deals: u32) -> Result<f64, String> {
    let hole: Vec<String> = parse("cards", cards_json)?;
    let board: Vec<String> = parse("board", board_json)?;
    let against: Against = parse("against", against_json)
        .map_err(|_| "against: give {\"players\": n}, {\"hands\": [[..], ..]} or {\"range\": [..]}".to_string())?;
    if hole.len() != 2 {
        return Err("cards: two cards".into());
    }
    if ![0, 3, 4, 5].contains(&board.len()) {
        return Err("board: 0, 3, 4 or 5 cards".into());
    }
    if deals == 0 || deals > MAX_DEALS {
        return Err(format!("deals: 1 to {MAX_DEALS}"));
    }
    let mut dead = CardBitSet::new();
    let board = cards(&board, &mut dead)?;
    let hole = cards(&hole, &mut dead)?;

    let opponents: Vec<Vec<[Card; 2]>> = match against {
        Against::Players { players } => {
            if !(1..=MAX_SEATS - 1).contains(&players) {
                return Err(format!("against: players is 1 to {}", MAX_SEATS - 1));
            }
            vec![Vec::new(); players]
        }
        Against::Hands { hands } => {
            if hands.is_empty() || hands.len() > MAX_SEATS - 1 {
                return Err(format!("against: 1 to {} hands", MAX_SEATS - 1));
            }
            let mut out = Vec::new();
            for h in &hands {
                if h.len() != 2 {
                    return Err("against: each hand is two cards".into());
                }
                let c = cards(h, &mut dead)?;
                out.push(vec![[c[0], c[1]]]);
            }
            out
        }
        Against::Range { range } => {
            let mut combos = Vec::new();
            for r in &range {
                combos.extend(range_combos(r)?);
            }
            combos.retain(|c: &[Card; 2]| !dead.contains(c[0]) && !dead.contains(c[1]));
            combos.sort_by_key(|c| (u8::from(c[0]), u8::from(c[1])));
            combos.dedup();
            if combos.is_empty() {
                return Err("against: no hand in the range is left once the known cards are taken out".into());
            }
            vec![combos]
        }
    };
    if 2 * opponents.len() + 5 - board.len() > 52 - dead.count() {
        return Err("against: not enough cards left to deal".into());
    }

    let mut rng = StdRng::from_rng(&mut rand::rng());
    let deck: Vec<Card> = (0..52u8).map(Card::from).filter(|c| !dead.contains(*c)).collect();
    let mut won = 0.0f64;
    let mut live: Vec<Card> = Vec::with_capacity(52);
    for _ in 0..deals {
        let mut taken = CardBitSet::new();
        let mut fixed: Vec<Option<[Card; 2]>> = Vec::with_capacity(opponents.len());
        for combos in &opponents {
            if combos.is_empty() {
                fixed.push(None);
                continue;
            }
            let pick = (0..64)
                .map(|_| combos[rng.random_range(0..combos.len())])
                .find(|c| !taken.contains(c[0]) && !taken.contains(c[1]))
                .ok_or("against: could not deal the ranges without a clash")?;
            taken.insert(pick[0]);
            taken.insert(pick[1]);
            fixed.push(Some(pick));
        }
        live.clear();
        live.extend(deck.iter().copied().filter(|c| !taken.contains(*c)));
        let mut next = 0usize;
        let mut draw = |rng: &mut StdRng| {
            let j = rng.random_range(next..live.len());
            live.swap(next, j);
            next += 1;
            live[next - 1]
        };
        let mut full_board = board.clone();
        while full_board.len() < 5 {
            full_board.push(draw(&mut rng));
        }
        let mine = rank(&full_board, hole[0], hole[1]);
        let mut best = mine;
        let mut tied = 1u32;
        let mut lost = false;
        for f in &fixed {
            let [a, b] = match f {
                Some(pair) => *pair,
                None => [draw(&mut rng), draw(&mut rng)],
            };
            let theirs = rank(&full_board, a, b);
            if theirs > best {
                lost = true;
                best = theirs;
            } else if theirs == mine && !lost {
                tied += 1;
            }
        }
        if !lost {
            won += 1.0 / f64::from(tied);
        }
    }
    Ok(won / f64::from(deals))
}

fn rank(board: &[Card], a: Card, b: Card) -> Rank {
    let mut h = Hand::new();
    h.extend(board.iter().copied());
    h.insert(a);
    h.insert(b);
    h.rank()
}

fn range_combos(r: &str) -> Result<Vec<[Card; 2]>, String> {
    let bad = || format!("range: '{r}' is not a hand such as AA, AKs, AQo, AK or AsKd");
    let chars: Vec<char> = r.chars().collect();
    if chars.len() == 4 {
        let a = card(&r[0..2]).map_err(|_| bad())?;
        let b = card(&r[2..4]).map_err(|_| bad())?;
        return if a == b { Err(bad()) } else { Ok(vec![[a, b]]) };
    }
    if !(2..=3).contains(&chars.len()) || !chars[..2].iter().all(|c| "23456789TJQKA".contains(*c)) {
        return Err(bad());
    }
    let (Some(x), Some(y)) = (Value::from_char(chars[0]), Value::from_char(chars[1])) else { return Err(bad()) };
    let kind = chars.get(2).copied();
    if x == y && kind.is_some() {
        return Err(bad());
    }
    if !matches!(kind, None | Some('s') | Some('o')) {
        return Err(bad());
    }
    let mut out = Vec::new();
    for s1 in Suit::suits() {
        for s2 in Suit::suits() {
            let (a, b) = (Card::new(x, s1), Card::new(y, s2));
            let suited = s1 == s2;
            if x == y {
                if (s1 as u8) < (s2 as u8) {
                    out.push([a, b]);
                }
            } else if kind.is_none() || (kind == Some('s')) == suited {
                out.push([a, b]);
            }
        }
    }
    Ok(out)
}


#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn decide(snapshot_json: &str, cards_json: &str, player_json: &str, seed: f64) -> String {
    decide_json(snapshot_json, cards_json, player_json, seed_of(seed))
}

#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
pub fn chance(cards_json: &str, board_json: &str, against_json: &str, deals: u32) -> JsValue {
    match chance_value(cards_json, board_json, against_json, deals) {
        Ok(x) => JsValue::from_f64(x),
        Err(e) => JsValue::from_str(&json!({ "error": e }).to_string()),
    }
}

pub fn seed_of(x: f64) -> u64 {
    if x.is_finite() && x > 0.0 { x.min(u64::MAX as f64) as u64 } else { 0 }
}

