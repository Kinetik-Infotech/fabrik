import postgres from "npm:postgres@3.4.9";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "npm:jose@6.2.17";

import { answerEngine } from "../../setup/functions/_shared/engine-serve.ts";
import { FILES as ENGINE_FILES } from "../../setup/functions/poker-engine/files.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
const FUNCTION = new URL("../../setup/functions/fabrik-apps/index.ts", import.meta.url);

let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen).slice(0, 2000)}`}`);
  if (!ok) failed++;
}
const sql = postgres(DB, { max: 4, prepare: false, onnotice() {} });

const { publicKey, privateKey } = await generateKeyPair("ES256");
const jwk = { ...(await exportJWK(publicKey)), kid: "stand-in", alg: "ES256", use: "sig" };
const tokenOf = (user: string) => new SignJWT({ role: "authenticated", aal: "aal1" })
  .setProtectedHeader({ alg: "ES256", kid: "stand-in" }).setSubject(user).setIssuedAt().setExpirationTime("10m").sign(privateKey);

const SERVICE_KEY = "stand-in-service-key";
const own = { asked: 0 }, outside = { swapped: 0 };
const api = Deno.serve({ port: 0, onListen() {} }, async (req) => {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  const path = new URL(req.url).pathname;
  if (path.startsWith("/functions/v1/poker-engine/")) {
    own.asked++;
    return await answerEngine(req, ENGINE_FILES, SERVICE_KEY);
  }
  let claims: { sub?: string; aal?: string };
  try { claims = (await jwtVerify(token, publicKey)).payload; }
  catch { return Response.json({ code: "PGRST301", message: "JWT could not be verified" }, { status: 401 }); }
  if (path === "/auth/v1/user") return Response.json({ id: claims.sub });
  const fn = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path)?.[1];
  if (!fn || req.headers.get("Content-Profile") !== "fabrik") return Response.json({ code: "PGRST106", message: "The schema must be fabrik" }, { status: 406 });
  const body: Record<string, unknown> = await req.json().catch(() => ({}));
  const procs = await sql`select p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'fabrik' and p.proname = ${fn}`;
  const matches = procs.filter((p) => Object.keys(body).every((k) => (p.names ?? []).includes(k)));
  if (matches.length !== 1) return Response.json({ code: "PGRST202", message: `No single fabrik.${fn} takes these arguments` }, { status: 404 });
  const proc = matches[0];
  const keys = Object.keys(body);
  const cast = (k: string, i: number) => {
    const type = proc.types[proc.names.indexOf(k)] as string;
    const value = `$${i + 1}::text::jsonb`;
    return type === "jsonb" || type === "json" ? `${value}::${type}`
      : type.endsWith("[]") ? `array(select jsonb_array_elements_text(${value}))::${type}`
      : `(${value} #>> '{}')::${type}`;
  };
  try {
    const [{ v }] = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: claims.sub, role: "authenticated", aal: claims.aal })}, true)`;
      await tx`set local role authenticated`;
      return await tx.unsafe(`select fabrik.${fn}(${keys.map((k, i) => `${k} => ${cast(k, i)}`).join(", ")}) as v`, keys.map((k) => body[k] == null ? null : JSON.stringify(body[k])));
    });
    return Response.json(v);
  } catch (err) {
    const e = err as { code?: string; message: string; detail?: string; hint?: string };
    return Response.json({ code: e.code, message: e.message, details: e.detail ?? null, hint: e.hint ?? null }, { status: 400 });
  }
});
Deno.env.set("SUPABASE_URL", `http://127.0.0.1:${api.addr.port}`);
Deno.env.set("SUPABASE_PUBLISHABLE_KEY", "publishable-key");
Deno.env.set("SUPABASE_ANON_KEY", "publishable-key");
Deno.env.set("SUPABASE_JWKS", JSON.stringify({ keys: [jwk] }));
Deno.env.set("SUPABASE_FUNCTION_SLUG", "fabrik-apps");
Deno.env.set("SUPABASE_DB_URL", DB);


const ENGINE_FOLDER = new URL("../../setup/functions/_shared/vendor/rs_poker-5.0.0", import.meta.url).pathname;
const swapped = Deno.serve({ port: 0, onListen() {} }, (req) => {
  outside.swapped++;
  const bytes = Deno.readFileSync(`${ENGINE_FOLDER}/${new URL(req.url).pathname.split("/").pop()!}`);
  bytes[bytes.length - 1] ^= 1;
  return new Response(bytes);
});

type Handler = (req: Request) => Promise<Response>;
let handler: Handler | undefined;
const serve = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = (h: Handler) => { handler = h; return { finished: Promise.resolve(), shutdown() {} }; };
await import(FUNCTION.href);
(Deno as unknown as { serve: unknown }).serve = serve;

let rpcId = 1;
// deno-lint-ignore no-explicit-any
type Answer = { content?: { text: string }[]; structuredContent?: any; _meta?: any; isError?: boolean };
async function tool(token: string, name: string, args: Record<string, unknown>): Promise<Answer> {
  const res = await handler!(new Request("http://127.0.0.1/fabrik-apps", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      "X-Forwarded-Host": "abcdefghijklmnopqrst.supabase.co", "X-Forwarded-Proto": "https", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  }));
  const text = await res.text();
  const json = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") || text;
  return (JSON.parse(json)?.result ?? { isError: true, content: [{ text }] }) as Answer;
}
async function listTools(token: string): Promise<{ name: string; description: string }[]> {
  const res = await handler!(new Request("http://127.0.0.1/fabrik-apps", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      "X-Forwarded-Host": "abcdefghijklmnopqrst.supabase.co", "X-Forwarded-Proto": "https", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/list", params: {} }),
  }));
  const text = await res.text();
  const json = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") || text;
  return JSON.parse(json)?.result?.tools ?? [];
}
const textOf = (r: Answer) => r.content?.map((c) => c.text).join(" ") ?? "";
// deno-lint-ignore no-explicit-any
const v = (r: Answer): any => r.structuredContent;


const { answerSeat } = await import(new URL("../../setup/functions/poker-seat/index.ts", import.meta.url).href);
const { departs } = await import(new URL("../../setup/functions/fabrik-apps/poker.ts", import.meta.url).href);
async function seatRead(token: string, phone: string): Promise<{ status: number; body: any }> {
  const res: Response = await answerSeat(new Request(`http://127.0.0.1/poker-seat/${token}`, { headers: { "X-Seat-Phone": phone } }),
    async (hash: string, phoneHash: string) => (await sql`select fabrik_private.poker_seat_read(${hash}, ${phoneHash}) as s`)[0]?.s ?? null);
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}
async function asPerson(sub: string, run: (tx: any) => Promise<unknown>): Promise<string> {
  try {
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub, role: "authenticated", aal: "aal1" })}, true)`;
      await tx`set local role authenticated`;
      await run(tx);
    });
    return "read";
  } catch (err) { return (err as Error).message; }
}
const phoneOf = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
const CARD_WORD: Record<string, string> = { "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine", T: "ten", J: "jack", Q: "queen", K: "king", A: "ace" };
const SUIT_WORD: Record<string, string> = { c: "clubs", d: "diamonds", h: "hearts", s: "spades" };
const holds = (text: string, cards: string[]) => cards.some((c) => text.includes(`"${c}"`) || text.toLowerCase().includes(`${CARD_WORD[c[0]]} of ${SUIT_WORD[c[1]]}`));

try {
  const admin = crypto.randomUUID(), pat = crypto.randomUUID(), lee = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${admin}, 'owner@poker.example'), (${pat}, 'pat@poker.example'), (${lee}, 'lee@poker.example')`;
  const [first] = await sql`select actor_id from fabrik.actor where authority_class='administrator' and actor_kind='human' and enabled order by actor_id limit 1`;
  const h = first ? (await sql`select fabrik_private.provision_actor(${first.actor_id}::uuid, ${admin}::uuid, 'Poker owner', 'human', null, 'administrator', false) as h`)[0].h
    : (await sql`select fabrik_private.provision_first_administrator(${admin}::uuid, 'Poker owner') as h`)[0].h;
  const [{ p }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${pat}::uuid, 'Pat Player', 'human', null, 'restricted', false) as p`;
  const [{ l }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${lee}::uuid, 'Lee Looker', 'human', null, 'restricted', false) as l`;
  await sql`select fabrik_private.add_scope('poker_pat', 'Pat private', 'Stand-in private scope', true, ${p}::uuid, ${h}::uuid, 'Stand-in')`;
  await sql`select fabrik_private.add_scope('poker_lee', 'Lee private', 'Stand-in private scope', true, ${l}::uuid, ${h}::uuid, 'Stand-in')`;
  const patToken = await tokenOf(pat), leeToken = await tokenOf(lee);
  const call = (name: string, args: Record<string, unknown>) => tool(patToken, name, args);
  const { listen } = await import(new URL("../../plugins/fabrik/cli/listen.mjs", import.meta.url).href);
  const listened = (kind: string, game: string, within = 6000) => new Promise<string | null>((resolve) => {
    let over = false;
    const end = (line: string | null) => { over = true; resolve(line); };
    setTimeout(() => end(null), within);
    listen({ kind, id: game, say: end,
      call: async (fn: string, args: Record<string, unknown>) => {
        const res = await fetch(`http://127.0.0.1:${api.addr.port}/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args),
          headers: { Authorization: `Bearer ${patToken}`, "Content-Profile": "fabrik", "Content-Type": "application/json" } });
        if (!res.ok) throw new Error(await res.text());
        return await res.json();
      },
      connector: async (name: string, args: Record<string, unknown>) => JSON.parse((await call(name, args)).content[0].text),
      sleep: (ms: number) => new Promise<void>((done) => { if (!over) setTimeout(done, ms); }) });
  });
  let pass = "";
  const card = async (name: string, args: Record<string, unknown>) => {
    const r = await call("card_call", { card: "poker", name, arguments: { ...args, pass } });
    if (v(r)?.pass) pass = v(r).pass;
    return r;
  };
  const json = (r: Answer) => { try { return JSON.parse(textOf(r)); } catch { return null; } };
  const hiddenNow = async (id: string) => (await sql`select hand, cards from fabrik_private.poker_hidden where record_id = ${id}::uuid`)[0] ?? null;
  const rig = async (id: string, cards: Record<string, string[]>, board: string[]) => {
    const used = new Set([...Object.values(cards).flat(), ...board]);
    const rest = ["2", "3", "4", "5", "6", "7", "8", "9", "T", "J", "Q", "K", "A"].flatMap((r) => ["c", "d", "h", "s"].map((x) => r + x)).filter((c) => !used.has(c));
    await sql`update fabrik_private.poker_hidden set cards = ${sql.json(cards)}, deck = ${sql.json([...board, ...rest])} where record_id = ${id}::uuid`;
  };
  const allCards = (hd: any) => Object.values(hd?.cards ?? {}).flat() as string[];
  const state = async (id: string) => v(await card("card_poker_poll", { game_id: id }));
  const engineActs = async (id: string, action: string, to?: number) => {
    const st = await state(id);
    const hand = st.game.hands[st.game.hands.length - 1];
    if (st.game.seats[st.to_act.seat].kind === "claude") {
      await card("card_poker_advice", { game_id: id, hand: hand.number, index: hand.actions.length,
        advice: { action, ...(to ? { to } : {}), chance: 0.5, price: 0, players: 2, position: "the big blind" } });
      return await call("poker_act", { game_id: id, action, ...(to ? { to } : {}), mine: true, reason: "The stand-in follows the advice." });
    }
    return await card("card_poker_act", { game_id: id, hand: hand.number, index: hand.actions.length, seat: st.to_act.seat, action, ...(to ? { to } : {}), by: "engine" });
  };

  const shown = await call("show_poker", {});
  const id = v(shown)?.game_id as string;
  if (!id) throw new Error(`show_poker made no game: ${textOf(shown)}`);
  pass = shown._meta?.pass ?? "";
  const [record] = id ? await sql`select s.code from fabrik.record r join fabrik.scope s on s.scope_id = r.scope_id where r.record_id = ${id}::uuid` : [];
  const hidden1 = await hiddenNow(id);
  const g1 = shown._meta?.card_data?.game;
  check("show_poker starts a heads-up game against Claude at Casual in Pat's private scope, deals hand 1 with the blinds posted, and gives the card a pass",
    !shown.isError && record?.code === "poker_pat" && g1?.format === "heads_up" && g1?.level === "Casual" && g1?.hands?.[0]?.number === 1
      && g1.hands[0].actions.map((a: any) => a.action).join() === "small_blind,big_blind" && pass.length > 0 && hidden1?.hand === 1, { shown, record, hidden1 });
  check("hand 1's four hidden cards are kept apart from the record, two for each seat", allCards(hidden1).length === 4 && new Set(allCards(hidden1)).size === 4, hidden1);
  const progress1 = await sql`select distinct r.record_id from fabrik.record r join fabrik.record_version rv on rv.record_id = r.record_id
    join fabrik.scope s on s.scope_id = r.scope_id where s.code = 'poker_pat' and rv.title = 'Poker progress'`;
  check("the first game makes Pat's one Poker progress record", progress1.length === 1, progress1);

  Deno.env.set("POKER_ENGINE_SOURCE", `http://127.0.0.1:${swapped.addr.port}/`);
  const badEngine = await card("card_poker_engine", { part: 0 });
  const beforeOwn = { ...outside, asked: own.asked };
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
  const engine0 = await card("card_poker_engine", { part: 0 });
  const parts = [v(engine0)?.wasm as string];
  for (let n = 1; n < (v(engine0)?.parts ?? 0); n++) parts.push(v(await card("card_poker_engine", { part: n }))?.wasm);
  const joined = parts.every((x) => typeof x === "string") ? Uint8Array.from(atob(parts.join("")), (c) => c.charCodeAt(0)) : null;
  const wasm = Deno.readFileSync(`${ENGINE_FOLDER}/poker_engine_bg.wasm`);
  check("card_poker_engine refuses an engine file that isn't the pinned one, then gives the vendored engine whole, with its script, from the project's own poker-engine function, and asks no outside source",
    badEngine.isError && /not the pinned file/.test(textOf(badEngine)) && own.asked === beforeOwn.asked + 2 && outside.swapped === beforeOwn.swapped && joined !== null && joined.length === wasm.length
      && joined.every((b, i) => b === wasm[i]) && v(engine0)?.js === Deno.readTextFileSync(`${ENGINE_FOLDER}/poker_engine.js`),
    { bad: textOf(badEngine), parts: v(engine0)?.parts, joined: joined?.length, want: wasm.length, beforeOwn, own, outside });

  const game1 = await call("poker_game", { game_id: id });
  const rec1 = await call("get_record", { record: id });
  check("show_poker says to start the listener in Claude Code before anything else in its next step",
    /In Claude Code, start the listener on this game first, as the poker skill's section 4 says\. It's /.test(textOf(shown)), textOf(shown));
  const wait0 = await call("poker_wait", { game_id: id, after: v(shown).next_after, seconds: 1 });
  check("during a hand, no tool Claude calls gives a hidden card: show_poker, poker_game, poker_wait and get_record hold none",
    !game1.isError && !rec1.isError && !wait0.isError && !holds(textOf(shown) + JSON.stringify(v(shown)) + textOf(game1) + textOf(rec1) + textOf(wait0), allCards(hidden1)),
    { shown: textOf(shown), game1: textOf(game1).slice(0, 400), rec1: textOf(rec1).slice(0, 400) });
  const cardData = JSON.stringify(shown._meta?.card_data ?? {});
  check("show_poker's card data holds no hidden card either: the card reads its own with card_poker_poll", !holds(cardData, allCards(hidden1)), cardData.slice(0, 400));

  const poll1 = await state(id);
  check("card_poker_poll gives the card Claude's cards and the lone person's, the engine that advises Claude at full strength whatever the level, and who is to act",
    JSON.stringify(poll1?.hidden) === JSON.stringify(hidden1.cards) && JSON.stringify(poll1?.players?.["1"]) === '{"kind":"search","counts":[32],"chart":"heads_up"}' && poll1?.to_act?.seat === 0
      && poll1?.to_act?.call === 10 && poll1?.to_act?.raise?.min_to === 40, poll1 && { hidden: poll1.hidden, players: poll1.players, to_act: poll1.to_act });

  const notYours = await call("poker_act", { game_id: id, action: "check", seat: 1 });
  const tooSmall = await call("poker_act", { game_id: id, action: "raise", to: 25 });
  check("poker_act refuses Claude's seat without mine, and a raise below the smallest, saying what the person may do",
    notYours.isError && /Seat 1 is mine: act for it with mine true/.test(textOf(notYours)) && tooSmall.isError && /raise to between 40 and 2,000/.test(textOf(tooSmall)), [textOf(notYours), textOf(tooSmall)]);

  const handNow = poll1.game.hands[0];
  await card("card_poker_numbers", { game_id: id, hand: 1, numbers: [{ seat: 0, action_index: handNow.actions.length, chance: 0.42, price: 0.25, players: 2 }] });
  const hint = v(await call("poker_game", { game_id: id, hint: true }));
  check("a hint on the person's turn gives their own two cards and the card's numbers for the decision, and the game notes it",
    JSON.stringify(hint?.hint?.your_cards) === JSON.stringify(hidden1.cards["0"]) && hint?.hint?.numbers?.chance === 0.42 && hint?.hint?.numbers?.position === "the button and small blind"
      && (await state(id)).game.hands[0].hints.includes(2), hint?.hint);

  const personsTurn = await listened("poker", id, 3500);
  const called = json(await call("poker_act", { game_id: id, action: "call" }));
  const hiddenTurn = async () => (await sql`select claude_turn, claude_play from fabrik_private.poker_hidden where record_id = ${id}::uuid`)[0];
  const tooSoon = await call("poker_act", { game_id: id, action: "check", mine: true, reason: "Too soon." });
  const byEngine = await card("card_poker_act", { game_id: id, hand: 1, index: 3, seat: 1, action: "check", by: "engine" });
  const closed = json(await call("poker_wait", { game_id: id, after: called.next_after, seconds: 1 }));
  check("before the card saves its advice, Claude's own action is refused, the card can't play Claude's seat, and poker_wait says the card may be closed",
    tooSoon.isError && /hasn't saved its advice/.test(textOf(tooSoon)) && byEngine.isError && /Claude chooses its own action/.test(textOf(byEngine))
      && closed?.card_closed === true && /Ask the person to open the poker card/.test(closed?.next) && !closed?.your_turn,
    { tooSoon: textOf(tooSoon), byEngine: textOf(byEngine), closed });
  const noAdvice = await listened("poker", id, 3500);
  const advised = { action: "check", chance: 0.61, price: 0, players: 2, position: "the big blind" };
  const adv = v(await card("card_poker_advice", { game_id: id, hand: 1, index: 3, advice: advised }));
  const adv2 = v(await card("card_poker_advice", { game_id: id, hand: 1, index: 3, advice: { ...advised, action: "raise", to: 60 } }));
  const wrongHand = await card("card_poker_advice", { game_id: id, hand: 1, index: 2, advice: advised });
  const pollTurn = await state(id);
  const sameTurn = v(await card("card_poker_poll", { game_id: id, version_number: pollTurn.version_number }));
  check("the card saves Claude's advice once: a second advice for the action keeps the first, advice for an action past is refused, and the card's poll gives the turn without the advice",
    adv?.claude_turn?.index === 3 && adv2?.claude_turn?.ready_at === adv?.claude_turn?.ready_at && wrongHand.isError && /moved on/.test(textOf(wrongHand))
      && pollTurn.claude_turn?.ready_at === adv?.claude_turn?.ready_at && !("advice" in pollTurn.claude_turn) && sameTurn?.same === true
      && sameTurn?.claude_turn?.index === 3 && !JSON.stringify(sameTurn).includes("0.61") && (await hiddenTurn()).claude_turn?.advice?.action === "check",
    { adv, adv2, wrongHand: textOf(wrongHand), poll: pollTurn.claude_turn, same: sameTurn });
  const unclaimed = v(await call("poker_game", { game_id: id }))?.claude_turn;
  const claudesTurn = await listened("poker", id, 14_000);
  check("the listener says nothing on the person's own turn, and once they have called it tells Claude to call poker_wait",
    personsTurn === null && /^It's your turn in the poker game\. Call poker_wait with game_id/.test(claudesTurn ?? ""), { personsTurn, claudesTurn });
  const yours = json(await call("poker_wait", { game_id: id, after: called.next_after, seconds: 3 }));
  const yt = yours?.your_turn;
  check("poker_wait gives Claude its turn: its own two cards, what it may do, the advice, the kind of player it plays as, and its notes on the person; and claims the turn",
    JSON.stringify(yt?.cards) === JSON.stringify(hidden1.cards["1"]) && typeof yt?.cards_said === "string" && yt?.may?.check === true && yt?.advice?.action === "check"
      && yt?.advice?.chance === 0.61 && yt?.level === "Casual" && /loose player at a home game/.test(yt?.play_as) && Array.isArray(yt?.notes?.you)
      && /mine true/.test(yt?.then) && typeof (await hiddenTurn()).claude_turn?.claimed_at === "number",
    yours);
  const nowClaimed = v(await call("poker_game", { game_id: id }))?.claude_turn;
  check("poker_game says Claude's turn is unclaimed, then claimed, without the advice, and the listener says nothing of a turn before the advice or once claimed",
    noAdvice === null && JSON.stringify(unclaimed) === '{"claimed":false}' && JSON.stringify(nowClaimed) === '{"claimed":true}' && await listened("poker", id, 4000) === null,
    { noAdvice, unclaimed, nowClaimed });
  const noReason = await call("poker_act", { game_id: id, action: "check", mine: true });
  const badAgainst = await call("poker_act", { game_id: id, action: "check", mine: true, reason: "A hunch.", against: "Folds too much.", against_id: "no-such-habit" });
  const idAlone = await call("poker_act", { game_id: id, action: "check", mine: true, reason: "A hunch.", against_id: "no-such-habit" });
  check("Claude's own action needs a reason, against_id names a habit in its notes, and comes with the habit in a sentence",
    noReason.isError && /Give reason/.test(textOf(noReason)) && badAgainst.isError && /My notes hold no habit no-such-habit/.test(textOf(badAgainst))
      && idAlone.isError && /Give against too/.test(textOf(idAlone)),
    [textOf(noReason), textOf(badAgainst), textOf(idAlone)]);
  const stale = await card("card_poker_act", { game_id: id, hand: 1, index: 2, seat: 1, action: "check", by: "engine" });
  const checked = await engineActs(id, "check");
  const keptPlay1 = await hiddenTurn();
  check("Claude's check is kept with the advice and its reason, apart from the record, and its turn ends",
    keptPlay1.claude_turn === null && keptPlay1.claude_play.length === 1 && keptPlay1.claude_play[0].action === "check" && keptPlay1.claude_play[0].departed === false
      && keptPlay1.claude_play[0].advice.chance === 0.61 && keptPlay1.claude_play[0].reason === "The stand-in follows the advice."
      && !JSON.stringify((await state(id)).game).includes("The stand-in follows the advice."), keptPlay1);
  check("the person's call is said as \"You called 10.\", a card action on a hand that moved on is refused, and Claude's check deals the flop",
    called?.said === "You called 10." && stale.isError && /moved on/.test(textOf(stale)) && /^I checked\. The flop: /.test(json(checked)?.said), [called, textOf(stale), textOf(checked)]);
  const engineHint = v(await call("poker_game", { game_id: id, hint: true }));
  check("on Claude's turn a hint is refused with the reason", engineHint?.hint_problem === "It isn't the person's turn.", engineHint?.hint_problem);

  for (let k = 0; k < 3; k++) {
    await engineActs(id, "check");
    const st = await state(id);
    if (st.to_act) await call("poker_act", { game_id: id, action: "check" });
  }
  const after1 = await state(id);
  const done1 = after1.game.hands[0];
  const deck1 = (await sql`select deck from fabrik_private.poker_hidden where record_id = ${id}::uuid`)[0].deck;
  check("checked down, the board is the kept deck's first five cards, both hands are turned over, and the 40 chips go to the better hand",
    done1.street === "done" && JSON.stringify(done1.board) === JSON.stringify(deck1.slice(0, 5)) && JSON.stringify(done1.shown) === JSON.stringify(hidden1.cards)
      && done1.pots.length === 1 && done1.pots[0].amount === 40 && after1.game.seats[0].chips + after1.game.seats[1].chips === 4000, { done1, deck1 });
  const said1 = json(await call("poker_wait", { game_id: id, after: called.next_after, seconds: 1 }));
  check("poker_wait says the board, both hands turned over, and who won the pot",
    /The turn: /.test(said1?.say) && /The river: /.test(said1?.say) && /You show /.test(said1?.say) && /I show /.test(said1?.say) && /(win|split) the pot of 40/.test(said1?.say) && said1?.hand_over === true,
    said1);
  check("between hands the card is given no hidden card", !after1.hidden, after1.hidden);

  const dealt2 = json(await call("poker_act", { game_id: id, action: "deal" }));
  const hidden2 = await hiddenNow(id);
  await engineActs(id, "call");
  await call("poker_act", { game_id: id, action: "raise", to: 100 }).then(async (r) => r.isError ? await call("poker_act", { game_id: id, action: "bet", to: 100 }) : r);
  const s2 = await state(id);
  if (s2.to_act?.seat === 1) {
    const h = s2.game.hands[1];
    await card("card_poker_advice", { game_id: id, hand: h.number, index: h.actions.length, advice: { action: "call", chance: 0.55, price: 0.3, players: 2, position: "the button and small blind" } });
    await call("poker_act", { game_id: id, action: "fold", mine: true, reason: "A big raise from a careful player.", against: "Raises big only with a strong hand." });
  }
  const done2 = (await state(id)).game.hands[1];
  check("a hand won by a fold keeps Claude's cards and the lone person's for the review, and gives the pot to the person",
    /Hand 2\./.test(dealt2?.said) && done2?.street === "done" && JSON.stringify(done2.shown) === JSON.stringify(hidden2.cards) && done2.pots[0].winners.join() === "0", { dealt2, done2, hidden2 });

  const leeHidden = await tool(leeToken, "run_function", { function: "fabrik_poker_hidden", args: { p_record: id } });
  const leeGame = await tool(leeToken, "poker_game", { game_id: id });
  check("another person can't read the game or its hidden cards", leeHidden.isError && leeGame.isError, [textOf(leeHidden), textOf(leeGame)]);
  const direct = [
    await asPerson(pat, (tx) => tx`select fabrik.fabrik_poker_hidden(${id}::uuid)`),
    await asPerson(pat, (tx) => tx`select fabrik.fabrik_poker_board(${id}::uuid, 2, 5)`),
    await asPerson(pat, (tx) => tx`select fabrik.fabrik_poker_deal(${id}::uuid, 3, '{"0":["As","Ks"]}'::jsonb, '[]'::jsonb, '[0]'::jsonb)`),
    await asPerson(pat, (tx) => tx`select fabrik.fabrik_poker_link(${id}::uuid, 0, false, ${"a".repeat(64)})`),
    await asPerson(pat, (tx) => tx`select fabrik.fabrik_poker_play(${id}::uuid, null, '{"seats":[],"hand":null}'::jsonb)`),
    await asPerson(pat, (tx) => tx`select fabrik.fabrik_poker_claude(${id}::uuid, null, true, null)`),
    await asPerson(pat, (tx) => tx`select fabrik.fabrik_poker_claude_play(${id}::uuid)`),
  ];
  check("no client calls the functions that hold the hidden cards, the deck, the betting, Claude's turn, advice and reasons, and the seat links, not even the game's own person",
    direct.every((m) => /permission denied/.test(m)), direct);

  const advise = (action: string, to?: number) => ({ action, ...(to ? { to } : {}), chance: 0.5, price: 0, players: 2, position: "the button" });
  const departures = [
    departs({ action: "check", to: 0 }, advise("call")), departs({ action: "bet", to: 60 }, advise("raise", 60)),
    departs({ action: "raise", to: 80 }, advise("raise", 60)), departs({ action: "raise", to: 500, all_in: true }, advise("raise", 900)),
    departs({ action: "raise", to: 900, all_in: true }, advise("raise", 500)), departs({ action: "call", to: 300, all_in: true }, advise("all_in")),
    departs({ action: "call", to: 40 }, advise("all_in")), departs({ action: "fold", to: 0 }, advise("check")), departs({ action: "call", to: 40 }, advise("raise")),
  ];
  check("departs: a check for advice to call, a bet for a raise to the same amount, and an all in short of the advice or for all-in advice follow it; " +
    "another amount, a bigger all in, a call for all-in advice with chips behind, a fold for a check and a call for a raise depart",
    departures.join() === "false,false,true,false,true,false,true,true,true", departures);

  const table = await call("poker_table", { seats: [{ name: "Ana", kind: "person", me: true }, { name: "Bo", kind: "person" }, { name: "Cy", kind: "computer", style: { chart: "loose", play: "bold" } }] });
  check("poker_table says to start the listener in Claude Code", /In Claude Code, start the listener on this game first/.test(textOf(table)), textOf(table));
  const tid = v(table)?.game_id as string;
  pass = table._meta?.pass ?? pass;
  const links = table._meta?.card_data?.links ?? [];
  const tokenFor = (seat: number) => (links.find((x: any) => x.seat === seat)?.url ?? "").split("/").pop() as string;
  const left = (await sql`select r.payload_status from (select v.payload#>>'{properties,poker,status}' as payload_status from fabrik.record_version v where v.record_id = ${id}::uuid order by v.version_number desc limit 1) r`)[0];
  check("poker_table seats Ana, Bo and Cy with 2,000 chips each, deals hand 1, and the heads-up game in play counts as left",
    !table.isError && v(table)?.format === "table" && table._meta.card_data.game.seats.map((x: any) => x.chips).join() === "2000,2000,2000" && left?.payload_status === "left", { t: textOf(table), left });
  check("each person's seat gets a link on the seat page, in the card's data alone and never in Claude's text",
    links.length === 2 && links.every((x: any) => /^https:\/\/table\.fabrik\.tech\/127\.0\.0\.1:\d+\/[0-9a-f]{64}$/.test(x.url)) && !links.some((x: any) => textOf(table).includes(x.url.split("/").pop())),
    links);
  const tpoll = await state(tid);
  const thidden = await hiddenNow(tid);
  check("with two people, the card holds only the computer player's cards", JSON.stringify(Object.keys(tpoll.hidden ?? {})) === '["2"]' && tpoll.players?.["2"]?.kind === "search", { hidden: tpoll.hidden, players: tpoll.players });

  const bosPhone = phoneOf(), otherPhone = phoneOf();
  const bo1 = await seatRead(tokenFor(1), bosPhone);
  const bo2 = await seatRead(tokenFor(1), bosPhone);
  const other = await seatRead(tokenFor(1), otherPhone);
  const unknown = await seatRead("0".repeat(64), bosPhone);
  check("Bo's phone reads Bo's two cards through his link and keeps them; another phone and an unknown link get 404",
    bo1.status === 200 && bo1.body.seat === "Bo" && bo1.body.hand === 1 && JSON.stringify(bo1.body.cards) === JSON.stringify(thidden.cards["1"]) && bo2.status === 200
      && other.status === 404 && unknown.status === 404, { bo1, bo2, other, unknown });
  const claimed = (await state(tid)).links;
  check("the card's poll says Bo's seat is claimed and Ana's isn't", JSON.stringify(claimed) === JSON.stringify([{ seat: 0, claimed: false }, { seat: 1, claimed: true }]), claimed);
  const clientCall = await asPerson(pat, (tx) => tx`select fabrik_private.poker_seat_read(${"0".repeat(64)}, ${"0".repeat(64)})`);
  check("no client may call poker_seat_read", /permission denied/.test(clientCall), clientCall);
  const again = v(await card("card_poker_link", { game_id: tid, seat: 1 }));
  const oldLink = await seatRead(tokenFor(1), bosPhone);
  const newLink = await seatRead((again?.url ?? "").split("/").pop(), bosPhone);
  check("Link again ends the old link and gives a new one", oldLink.status === 404 && newLink.status === 200 && JSON.stringify(newLink.body.cards) === JSON.stringify(thidden.cards["1"]), { again, oldLink, newLink });

  await rig(tid, { "0": ["As", "Ah"], "1": ["7d", "2c"], "2": ["Ks", "Kh"] }, ["9h", "5c", "3d", "2s", "Jc"]);
  await call("poker_act", { game_id: tid, action: "raise", to: 500 });
  await call("poker_act", { game_id: tid, action: "fold", seat: 1 });
  await engineActs(tid, "call");
  for (let k = 0; k < 3; k++) { await engineActs(tid, "check"); await call("poker_act", { game_id: tid, action: "check", seat: 0 }); }
  const t1 = (await state(tid)).game;
  const ana1 = t1.seats[0].chips, cy1 = t1.seats[2].chips;
  check("table hand 1 ends with Bo down his small blind and the pot of 1,010 with Ana or Cy",
    t1.hands[0].street === "done" && t1.seats[1].chips === 1990 && ana1 + cy1 === 4010 && new Set([ana1, cy1]).size === 2, t1.seats);
  const boAfter = await seatRead((again?.url ?? "").split("/").pop(), bosPhone);
  check("once the hand is over, Bo's phone shows no cards", boAfter.status === 200 && boAfter.body.cards.length === 0, boAfter);
  check("a table hand's review keeps the showdown's hands and the computer player's, but not Bo's folded cards",
    Object.keys(t1.hands[0].shown).sort().join() === "0,2", t1.hands[0].shown);
  const early = await card("card_poker_numbers", { game_id: tid, hand: 1, numbers: [{ seat: 1, action_index: 3, chance: 0.3, price: 0.4, players: 3 }] });
  check("with two people, numbers for a person whose cards weren't shown are refused", early.isError && /weren't shown/.test(textOf(early)), textOf(early));

  const reopened = await call("show_poker", { game_id: tid });
  const relinked = reopened._meta?.card_data?.links ?? [];
  const boKept = await seatRead((again?.url ?? "").split("/").pop(), bosPhone);
  check("opening the table again gives a new link to each seat no phone claimed, and keeps the claimed ones",
    relinked.length === 1 && relinked[0].seat === 0 && boKept.status === 200, { relinked, boKept });

  await call("poker_act", { game_id: tid, action: "deal" });
  const h2 = (await state(tid)).game.hands[1];

  const tamper = (change: (poker: any) => any) => asPerson(pat, async (tx) => {
    const [{ r }] = await tx`select fabrik.fabrik_show_record(${tid}) as r`;
    const fields = { properties: { ...r.payload.properties, poker: change(structuredClone(r.payload.properties.poker)) } };
    const [{ p }] = await tx`select fabrik.fabrik_change_record(${tid}, 'Changed outside the poker tools', ${sql.json(fields)}, null, true) as p`;
    await tx`select fabrik.fabrik_save_version(${sql.json({ ...p.request, expected_previous_version_id: r.version_id })}, ${p.authorisation_id ?? null}::uuid)`;
  });
  const asWas = structuredClone((await state(tid)).game);
  const changed = await tamper((x) => ({ ...x, me: 1, seats: x.seats.map((s: any, i: number) => i === 0 ? { ...s, kind: "computer", style: { chart: "tight", play: "level" } } : s) }));
  const people2 = await hiddenNow(tid);
  const polled = await state(tid);
  const stolen = v(await call("poker_game", { game_id: tid, hint: true }));
  check("a record changed outside the poker tools gives neither the card nor a hint a person's cards",
    changed === "read" && !holds(JSON.stringify(polled?.hidden ?? {}), [...people2.cards["0"], ...people2.cards["1"]])
      && !stolen?.hint && typeof stolen?.hint_problem === "string", { changed, hidden: polled?.hidden, stolen: stolen?.hint ?? stolen?.hint_problem });
  await tamper(() => asWas);

  const allIn = await tamper((x) => ({ ...x, hands: x.hands.map((hd: any, i: number) => i < x.hands.length - 1 ? hd
    : { ...hd, start_chips: hd.start_chips.map((c: number, s: number) => s === 2 ? 10 : s === 0 ? 20 : c) }) }));
  const forced = await call("poker_act", { game_id: tid, action: "call", seat: 1 });
  const [latest] = await sql`select v.payload#>'{properties,poker,hands}'->-1 as hand from fabrik.record_version v
    where v.record_id = ${tid}::uuid order by v.version_number desc limit 1`;
  const [kept] = await sql`select to_jsonb(h)#>'{play,hand,start_chips}' as start from fabrik_private.poker_hidden h where h.record_id = ${tid}::uuid`;
  check("a record changed to put every other seat all in is refused at the next action, and no hand is turned over",
    allIn === "read" && forced.isError && /changed outside the poker tools/.test(textOf(forced)) && latest?.hand?.street !== "done"
      && Object.keys(latest?.hand?.shown ?? {}).length === 0 && !holds(JSON.stringify(latest?.hand ?? {}), allCards(people2))
      && JSON.stringify(kept?.start) === JSON.stringify(h2.start_chips),
    { allIn, forced: textOf(forced), street: latest?.hand?.street, shown: latest?.hand?.shown, kept: kept?.start, start: h2.start_chips });
  await tamper(() => asWas);

  const [{ play: keptPlay }] = await sql`select play from fabrik_private.poker_hidden where record_id = ${tid}::uuid`;
  await sql`update fabrik_private.poker_hidden set play = null where record_id = ${tid}::uuid`;
  const allInBefore = await tamper((x) => ({ ...x, hands: x.hands.map((hd: any, i: number) => i < x.hands.length - 1 ? hd
    : { ...hd, start_chips: hd.start_chips.map((c: number, s: number) => s === 2 ? 10 : s === 0 ? 20 : c) }) }));
  const forcedBefore = await call("poker_act", { game_id: tid, action: "call", seat: 1 });
  const [latestBefore] = await sql`select v.payload#>'{properties,poker,hands}'->-1 as hand from fabrik.record_version v
    where v.record_id = ${tid}::uuid order by v.version_number desc limit 1`;
  check("a hand in play with no betting kept is refused at the next action when its record puts every other seat all in, and no hand is turned over",
    allInBefore === "read" && forcedBefore.isError && /began before/.test(textOf(forcedBefore)) && latestBefore?.hand?.street !== "done"
      && Object.keys(latestBefore?.hand?.shown ?? {}).length === 0,
    { allInBefore, forced: textOf(forcedBefore), street: latestBefore?.hand?.street, shown: latestBefore?.hand?.shown });
  await tamper(() => asWas);
  const endedBefore = await tamper((x) => ({ ...x,
    seats: x.seats.map((s: any, i: number) => i === 0 ? { ...s, chips: s.chips + 100 } : i === 2 ? { ...s, chips: s.chips - 100 } : s),
    hands: x.hands.map((hd: any, i: number) => i < x.hands.length - 1 ? hd : { ...hd, street: "done" }) }));
  const dealtBefore = await call("poker_act", { game_id: tid, action: "deal" });
  const [{ hand: handBefore }] = await sql`select hand from fabrik_private.poker_hidden where record_id = ${tid}::uuid`;
  check("a hand in play with no betting kept, its record changed to end the hand and move chips, is refused at the next deal, and no hand is dealt",
    endedBefore === "read" && dealtBefore.isError && /began before/.test(textOf(dealtBefore)) && handBefore === h2.number,
    { endedBefore, dealt: textOf(dealtBefore), hand: handBefore, was: h2.number });
  await tamper(() => asWas);
  await sql`update fabrik_private.poker_hidden set play = ${sql.json(keptPlay)} where record_id = ${tid}::uuid`;

  let release!: () => void;
  const held = new Promise<void>((r) => release = r);
  const beside = asPerson(pat, async (tx) => {
    const [{ r }] = await tx`select fabrik.fabrik_show_record(${tid}) as r`;
    const [{ p }] = await tx`select fabrik.fabrik_change_record(${tid}, 'Saved beside the poker tools', ${sql.json({ summary: `${r.payload.summary} Noted.` })}, null, true) as p`;
    await tx`select fabrik.fabrik_save_version(${sql.json({ ...p.request, expected_previous_version_id: r.version_id })}, ${p.authorisation_id ?? null}::uuid)`;
    await held;
  });
  let settled = false;
  const racing = call("poker_act", { game_id: tid, action: "all_in", seat: 1 }).finally(() => { settled = true; });
  let waited = false;
  for (let i = 0; i < 200 && !settled && !waited; i++) {
    await new Promise((r) => setTimeout(r, 50));
    [{ waited }] = await sql`select count(*) > 0 as waited from pg_stat_activity where application_name = 'fabrik-apps poker' and wait_event_type = 'Lock'`;
  }
  release();
  const besideSaved = await beside, raced = await racing;
  const afterRace = (await state(tid)).game.hands[1];
  check("an action whose save waited for another save of the game is played once that save lands",
    waited && besideSaved === "read" && !raced.isError && afterRace?.actions.at(-1)?.seat === 1 && afterRace?.actions.at(-1)?.all_in === true,
    { waited, besideSaved, raced: textOf(raced), last: afterRace?.actions.at(-1) });
  await engineActs(tid, "call");
  await call("poker_act", { game_id: tid, action: "call", seat: 0 });
  const t2 = (await state(tid)).game;
  const done = t2.hands[1];
  check("Bo has the button in hand 2, and the all-ins run the board out to a showdown",
    h2.button === 1 && done.street === "done" && done.board.length === 5 && Object.keys(done.shown).length === 3, { button: h2.button, done });
  check("the all-ins make a main pot of 4,500 among all three and a side pot of 980 between Bo and the bigger stack, and no chip is lost",
    done.pots.length === 2 && done.pots[0].amount === 4500 && done.pots[0].seats.length === 3 && done.pots[1].amount === 980 && done.pots[1].seats.length === 2
      && done.pots[1].seats.includes(1) && t2.seats.reduce((n: number, x: any) => n + x.chips, 0) === 6000, { pots: done.pots, seats: t2.seats });

  await call("show_poker", { new_game: true });
  const ended = await seatRead((again?.url ?? "").split("/").pop(), bosPhone);
  check("a link ends with its game", ended.status === 404, ended);

  const hu = await call("show_poker", {});
  const hid = v(hu)?.game_id as string;
  pass = hu._meta?.pass ?? pass;
  await rig(hid, { "0": ["As", "Ah"], "1": ["7d", "2c"] }, ["9h", "5c", "3d", "Ks", "Jc"]);
  await call("poker_act", { game_id: hid, action: "all_in" });
  await engineActs(hid, "call");
  const over = (await state(hid)).game;
  const won = over.seats[0].chips > 0;
  const prog = v(await call("poker_progress", {}));
  const last = prog?.matches?.[prog.matches.length - 1];
  check("an all-in called ends the match, and the person's progress counts it once at Casual, with Automatic moving up after a win",
    over.status === "over" && last?.game_id === hid && last?.result === (won ? "won" : "lost") && prog?.plays_at === (won ? "Club" : "Casual")
      && prog?.stats?.Table?.matches === 1 && prog?.matches?.filter((m: any) => m.game_id === hid).length === 1, { over: over.seats, prog });
  const overSaid = json(await call("poker_wait", { game_id: hid, after: v(hu).next_after, seconds: 1 }));
  const reviewed = v(await call("poker_game", { game_id: id }));
  const endedGame = v(await call("poker_game", { game_id: hid }));
  check("once a match ends, poker_game gives Claude's decisions with the advice, its reasons and whether it departed, and the review Claude owes",
    reviewed?.claude_play?.map((d: any) => `${d.hand}:${d.played}:${d.departed}`).join() === "1:check:false,1:check:false,1:check:false,1:check:false,2:call:false,2:fold:true"
      && reviewed.claude_play[5].advised === "call" && reviewed.claude_play[5].reason === "A big raise from a careful player."
      && reviewed.claude_play[5].against === "Raises big only with a strong hand." && !reviewed.claude_play[5].against_id && !reviewed.claude_play[0].against
      && endedGame?.claude_play?.length === 1 && endedGame.claude_play[0].played === "call" && endedGame.claude_play[0].won === !won
      && JSON.stringify(endedGame?.review_owed) === JSON.stringify([id, hid]) && new RegExp(`review my own play in game ${id}`).test(endedGame?.review_next),
    { reviewed: reviewed?.claude_play, ended: endedGame?.claude_play, owed: endedGame?.review_owed });
  const habit = { id: "calls-too-wide", said: "Calls an all in with a weak hand.", seen: 1, last_game_id: hid, evidence: [{ game_id: hid, hand: 1 }] };
  const strange = await call("poker_progress", { game_id: hid, notes: { you: [{ ...habit, evidence: [{ game_id: crypto.randomUUID(), hand: 1 }] }] } });
  const unknownGame = await call("poker_progress", { game_id: crypto.randomUUID(), notes: { you: [habit] } });
  const noted = v(await call("poker_progress", { game_id: hid, notes: { you: [habit, { ...habit, id: "slow-plays", said: "Slow plays big pairs." }] } }));
  check("Claude saves its notes after a review, without asking: evidence from a game the progress doesn't list is refused, and the game reviewed is owed no more",
    strange.isError && /isn't one of the person's last matches/.test(textOf(strange)) && unknownGame.isError
      && noted?.notes?.you?.map((t: any) => t.id).join() === "calls-too-wide,slow-plays" && JSON.stringify(noted?.review_owed) === JSON.stringify([id]) && /Notes saved/.test(noted?.saved),
    { strange: textOf(strange), unknownGame: textOf(unknownGame), noted });
  const forgot = v(await call("poker_progress", { forget: "slow-plays" }));
  const dashNotes = v(await card("card_poker_progress", {}));
  check("forget clears one habit, and the card's Dashboard shows the notes between matches",
    forgot?.notes?.you?.map((t: any) => t.id).join() === "calls-too-wide" && dashNotes?.notes?.you?.map((t: any) => t.id).join() === "calls-too-wide", { forgot: forgot?.notes, dash: dashNotes?.notes });
  const level = v(await call("poker_progress", { level: "Strong" }));
  check("a level chosen is kept", level?.level === "Strong" && level?.plays_at === "Strong", level);

  const twice = await call("poker_lesson", { topic: "Reading the board", question: "Which hand wins?", spot: { kind: "winner", board: ["As", "Kd", "7c", "7h", "2s"], hands: [["As", "Qd"], ["Kh", "Kc"]] } });
  check("a lesson whose spot holds a card twice is refused", twice.isError && /twice/.test(textOf(twice)), textOf(twice));
  const lesson = await call("poker_lesson", { topic: "Reading the board", question: "Which hand wins?", spot: { kind: "winner", board: ["As", "Kd", "7c", "7h", "2s"], hands: [["Ah", "Qd"], ["Kh", "Kc"]] } });
  const lid = v(lesson)?.game_id as string;
  pass = lesson._meta?.pass ?? pass;
  const ans = await card("card_poker_answer", { game_id: lid, given: "1" });
  const read = v(await call("poker_game", { game_id: lid }));
  check("a lesson is set, answered on the card, and read back judged: kings full beat aces up",
    !lesson.isError && !ans.isError && read?.lesson?.answer?.judged === "wrong" && read?.lesson?.answer?.right === "hand 2", read?.lesson);

  const dashRead = await card("card_poker_progress", {});
  const shownProgress = v(dashRead)?.progress;
  check("the card's Dashboard reads the person's level and their last matches",
    !dashRead.isError && shownProgress?.level === "Strong" && shownProgress?.matches?.some((m: any) => m.game_id === hid) && v(dashRead)?.levels?.length === 4, v(dashRead));
  const chosen = v(await card("card_poker_progress", { level: "Club" }))?.progress;
  const heard = v(await call("poker_progress", {}));
  check("a level chosen on the card's Dashboard is kept, as poker_progress reads it", chosen?.level === "Club" && heard?.level === "Club", { chosen, heard });
  const mid = await call("show_poker", { new_game: true });
  const midId = v(mid)?.game_id as string;
  pass = mid._meta?.pass ?? pass;
  await card("card_poker_progress", { level: "Beginner" });
  const during = await state(midId);
  const midHand = during.game.hands[during.game.hands.length - 1];
  await card("card_poker_act", { game_id: midId, hand: midHand.number, index: midHand.actions.length, seat: during.to_act.seat, action: "fold",
    by: during.to_act.kind === "person" ? "card" : "engine" });
  const dealtNext = v(await card("card_poker_deal", { game_id: midId }));
  const hiddenWhile = v(await call("poker_progress", {}));
  const dashWhile = v(await card("card_poker_progress", {}));
  const forgetWhile = await card("card_poker_forget", { forget: "all" });
  check("during a match, poker_progress and the card's Dashboard hide Claude's notes, and the card can't clear them",
    !hiddenWhile?.notes && typeof hiddenWhile?.notes_hidden === "string" && !dashWhile?.notes && dashWhile?.notes_hidden === true
      && forgetWhile.isError && /between matches/.test(textOf(forgetWhile)), { hiddenWhile, dashWhile, forgetWhile: textOf(forgetWhile) });
  let midState = await state(midId);
  if (midState.to_act?.kind === "person") { await call("poker_act", { game_id: midId, action: "call" }); midState = await state(midId); }
  const midH = midState.game.hands.at(-1);
  await card("card_poker_advice", { game_id: midId, hand: midH.number, index: midH.actions.length, advice: { action: "check", chance: 0.4, price: 0, players: 2, position: "the big blind" } });
  const against = await call("poker_act", { game_id: midId, action: "raise", to: 100, mine: true, reason: "It calls too wide, so I bet for value.", against: habit.said, against_id: "calls-too-wide" });
  const [{ claude_play: midPlay }] = await sql`select claude_play from fabrik_private.poker_hidden where record_id = ${midId}::uuid`;
  const ours = midPlay.at(-1);
  check("Claude's action against a habit in its notes keeps the habit's sentence and id, and departs from the advice to check",
    !against.isError && ours?.against_id === "calls-too-wide" && ours?.against === habit.said && ours?.departed === true && ours?.to === 100, { against: textOf(against), ours });
  const cleared = v(await call("poker_progress", { forget: "all" }));
  check("when the person asks, Claude clears every note with forget all", !cleared?.notes && cleared?.notes_hidden
    && (await sql`select r.payload_status from (select v.payload#>'{properties,poker_opponent,tendencies}' as payload_status from fabrik.record_version v
      join fabrik.record r2 on r2.record_id = v.record_id join fabrik.scope sc on sc.scope_id = r2.scope_id
      where sc.code = 'poker_pat' and v.title = 'Poker progress' order by v.version_number desc limit 1) r`)[0]?.payload_status?.length === 0, cleared);
  check("a level chosen on the card's Dashboard during a hand leaves that hand at its level, and the match moves to it for the next hand",
    during.game.level === "Club" && dealtNext?.game?.level === "Beginner" && dealtNext?.game?.hands?.at(-1)?.number === midHand.number + 1,
    { during: during.game.level, after: dealtNext?.game?.level, hand: dealtNext?.game?.hands?.at(-1)?.number });
  for (const kind of ["winner", "outs", "decision"]) {
    const dealt = await card("card_poker_lesson", { kind });
    const d = v(dealt);
    const id = d?.game_id as string;
    const given = kind === "winner" ? "1" : kind === "outs" ? "3" : "call";
    const judged = !dealt.isError && id ? await card("card_poker_answer", { game_id: id, given }) : null;
    const back = id ? v(await call("poker_game", { game_id: id })) : null;
    check(`the card deals a lesson of kind ${kind} itself, fabrik accepts its spot, and judges an answer to it`,
      d?.game?.kind === "lesson" && d?.game?.lesson?.kind === kind && !judged?.isError && ["right", "wrong"].includes(back?.lesson?.answer?.judged), { d: d?.game?.lesson, back: back?.lesson });
  }
} finally {
  await sql.end();
  await api.shutdown();
  await swapped.shutdown();
}
if (failed) { console.log(`FAIL ${failed} poker check(s)`); Deno.exit(1); }
