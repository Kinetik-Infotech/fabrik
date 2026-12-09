// The slack-events hosted function, run against the step's own copy of the build, with Anthropic's API, Slack's Web API
// and Supabase Auth answered here. Nothing outside this computer is called.
//
// An administrator keeps the Slack app's keys and the Anthropic API key, and a person who isn't one is refused. A person
// connects their own Slack account with Sign in with Slack, and only when Slack confirms the email they sign in to fabrik
// with, in the app's workspace; a Connect link works once. Then:
//
// - Grants. Actors A and B, and a record in a scope B reads and A doesn't. Slack user U is tied to A and asks for that
//   record by name and by id, by a list and by a search. No tool result holds it, every tool call ran as A at role
//   authenticated, and A's own record is read, so the tools do run.
// - Untied. An event from a Slack user with no tie gets exactly one Slack post, NOT_CONNECTED, in a direct message.
//   No tool runs as anyone and Claude is not called.
// - Signature. An event with a wrong signature, or one six minutes old, gets 401 and no post.
// - Channel. A mention in a channel is answered in a thread under the question, read within the scopes open to channels
//   alone. Asked about a record in a channel scope, the answer names it. Asked about A's record in a scope that isn't
//   open, by name, by id, by a list, by a search and by A's own calendar, the answer names neither. The same questions
//   in a direct message name both. A refusal in a channel is fixed text, never fabrik's own words, which could name a
//   record outside the channel scopes. With no channel scope, the thread gets NO_CHANNEL_SCOPES. An untied asker gets
//   NOT_CONNECTED in a direct message and nothing in the channel. fabrik_set_slack_channel_scopes refuses a private scope
//   and a person who isn't an administrator, and each change is in the audit log.
//
// - Calendar. Asking about today lists that day's events from the person's own calendar, and no one else's.
//
// A retried event is answered once, and Disconnect ends the tie. run.sh runs it.
import postgres from "npm:postgres@3.4.9";
import Anthropic from "npm:@anthropic-ai/sdk@0.137.0";

const DB = Deno.env.get("STAND_IN_DB")!;
const FUNCTION = new URL("../../setup/functions/slack-events/index.ts", import.meta.url);
const hex32 = () => crypto.randomUUID().replaceAll("-", "");
const KEY = `sk-ant-api03-slack${hex32()}`;
const BOT = `xoxb-1-2-${hex32()}`;
const SIGNING = hex32();
const CLIENT_ID = "1234567.7654321";
const CLIENT_SECRET = hex32();
const TEAM = "T0FABRIK";
const SECRET_A = "marigold-forty-two";
const SECRET_B = "obsidian-ninety-nine";
const SECRET_OPEN = "saffron-seventeen";

let failed = 0;
function check(what: string, ok: boolean, seen: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen).slice(0, 2000)}`}`);
  if (!ok) failed++;
}
const sql = postgres(DB, { max: 1, prepare: false, onnotice() {} });
async function asUser<T>(user: string, call: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: "authenticated" })}, true)`;
    await tx`set local role authenticated`;
    return await call(tx);
  }) as T;
}

// Anthropic. The Models API takes KEY. A question holding GRANTS gets a scripted run of tool calls, set by script before
// it is asked, then an answer that repeats every tool result it was given, so an answer holds whatever a tool read. Any
// other question gets a plain answer.
const sent: any[] = [];
let script: { name: string; input: Record<string, unknown> }[] = [];
const anthropic = Deno.serve({ port: 0, onListen() {} }, async (req) => {
  const url = new URL(req.url);
  if (req.headers.get("x-api-key") !== KEY) return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 });
  if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) return Response.json({ type: "model", id: url.pathname.slice(11), display_name: "m", created_at: "2026-09-01T00:00:00Z" });
  const body = await req.json();
  sent.push(body);
  const first = String(body.messages[0].content);
  const results = body.messages.slice(1).filter((m: any) => m.role === "user").flatMap((m: any) => m.content.map((c: any) => String(c.content)));
  const usage = { input_tokens: 100, output_tokens: 20 };
  const step = first.includes("GRANTS") ? script[results.length] : undefined;
  if (step) return Response.json({ id: "msg", type: "message", role: "assistant", model: body.model, stop_reason: "tool_use", stop_sequence: null, usage,
    content: [{ type: "tool_use", id: `toolu_${results.length}`, name: step.name, input: step.input }] });
  return Response.json({ id: "msg", type: "message", role: "assistant", model: body.model, stop_reason: "end_turn", stop_sequence: null, usage,
    content: [{ type: "text", text: first.includes("GRANTS") ? `Found: ${results.join(" | ")}` : "Here is your answer." }] });
});

// Slack's Web API, for the bot token BOT: a direct message's channel is D plus the user's id. The OpenID token exchange
// takes the client's keys and a code, which userInfo then answers for as the code's person.
const posts: { method: string; args: Record<string, any> }[] = [];
const slackPeople = new Map<string, { team: string; user: string; email: string; verified: boolean }>();
let botChecks = 0;
const slack = (method: string, args: Record<string, any>, token?: string): Promise<any> => {
  if (method === "openid.connect.token") {
    const who = slackPeople.get(args.code);
    const ok = args.client_id === CLIENT_ID && args.client_secret === CLIENT_SECRET && !!who;
    return Promise.resolve(ok ? { ok: true, access_token: `xoxp-${args.code}` } : { ok: false, error: "invalid_code" });
  }
  if (token !== BOT) return Promise.resolve({ ok: false, error: "invalid_auth" });
  if (method === "auth.test") { botChecks++; return Promise.resolve({ ok: true, team_id: TEAM, user_id: "U0BOT" }); }
  if (method === "conversations.open") return Promise.resolve({ ok: true, channel: { id: `D${args.users}` } });
  posts.push({ method, args });
  return Promise.resolve({ ok: true, ts: "1.0" });
};
const userInfo = (access: string) => {
  const who = slackPeople.get(access.replace(/^xoxp-/, ""));
  return Promise.resolve(who ? { ok: true, "https://slack.com/team_id": who.team, "https://slack.com/user_id": who.user, email: who.email, email_verified: who.verified }
    : { ok: false, error: "invalid_auth" });
};

Deno.env.set("SUPABASE_URL", "https://standin.supabase.co");
Deno.env.set("SUPABASE_DB_URL", DB);
let handler: ((req: Request) => Promise<Response>) | undefined;
const serve = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = (h: typeof handler) => { handler = h; return { finished: Promise.resolve(), shutdown() {} }; };
const { seam, NOT_CONNECTED, NO_CHANNEL_SCOPES, slackSigned } = await import(FUNCTION.href);
(Deno as unknown as { serve: unknown }).serve = serve;
seam.client = (apiKey: string) => new Anthropic({ apiKey, baseURL: `http://127.0.0.1:${anthropic.addr.port}`, maxRetries: 0 });
seam.slack = slack;
seam.userInfo = userInfo;
seam.embed = () => Promise.resolve(null);
const users = new Set<string>();
seam.user = (token: string) => Promise.resolve(users.has(token) ? token : null);
const pending: Promise<unknown>[] = [];
seam.later = (work: Promise<unknown>) => { pending.push(work); };
const ran: { tool: string; role: string; uid: string | null }[] = [];
seam.saw = (run: { tool: string; role: string; uid: string | null }) => { ran.push(run); };
const settle = async () => { while (pending.length) await pending.shift(); };

const act = async (bearer: string | null, body: Record<string, unknown>) => {
  const res = await handler!(new Request("https://standin.supabase.co/functions/v1/slack-events", {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
  }));
  return { status: res.status, body: await res.json() };
};
const get = async (path: string) => {
  const res = await handler!(new Request(`https://standin.supabase.co/functions/v1/slack-events${path}`, { method: "GET", redirect: "manual" }));
  return { status: res.status, text: await res.text(), location: res.headers.get("Location") };
};
const sign = async (secret: string, ts: string, raw: string) => {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`v0:${ts}:${raw}`)));
  return `v0=${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
};
let eventNo = 0;
/** Sends Slack's event, signed as Slack signs it, ageSeconds old, then waits for the work after the answer. */
const event = async (ev: Record<string, unknown>, { secret = SIGNING, ageSeconds = 0, id = `Ev${++eventNo}`, signature }: { secret?: string; ageSeconds?: number; id?: string; signature?: string } = {}) => {
  const raw = JSON.stringify(ev.type === "url_verification" ? ev : { type: "event_callback", team_id: TEAM, event_id: id, event: ev });
  const ts = String(Math.floor(Date.now() / 1000) - ageSeconds);
  const res = await handler!(new Request("https://standin.supabase.co/functions/v1/slack-events", {
    method: "POST", body: raw, headers: { "Content-Type": "application/json", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": signature ?? await sign(secret, ts, raw) },
  }));
  const out = { status: res.status, body: await res.json() };
  await settle();
  return out;
};
const im = (user: string, text: string) => ({ type: "message", channel_type: "im", channel: `D${user}`, user, text, ts: "1.0" });

try {
  // An administrator; actors A and B, each reading a scope of their own; and a record in each.
  const admin = crypto.randomUUID(), aUser = crypto.randomUUID(), bUser = crypto.randomUUID();
  await sql`insert into auth.users(id, email) values (${admin}, 'owner@joinery.example'), (${aUser}, 'Ann@Joinery.example'), (${bUser}, 'bea@joinery.example')`;
  for (const u of [admin, aUser, bUser]) users.add(u);
  const [first] = await sql`select actor_id from fabrik.actor where authority_class='administrator' and actor_kind='human' and enabled order by actor_id limit 1`;
  const h = first ? (await sql`select fabrik_private.provision_actor(${first.actor_id}::uuid, ${admin}::uuid, 'Slack owner', 'human', null, 'administrator', false) as h`)[0].h
    : (await sql`select fabrik_private.provision_first_administrator(${admin}::uuid, 'Slack owner') as h`)[0].h;
  const [{ a }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${aUser}::uuid, 'Ann Slack', 'human', null, 'restricted', false) as a`;
  const [{ b }] = await sql`select fabrik_private.provision_actor(${h}::uuid, ${bUser}::uuid, 'Bea Slack', 'human', null, 'restricted', false) as b`;
  for (const [code, who] of [["slack_a", a], ["slack_b", b], ["slack_open", a]]) {
    await sql`insert into fabrik.scope(code, display_name, description, created_by) values (${code}, ${code}, 'Stand-in scope', ${h}::uuid)`;
    await sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${who}::uuid, (select scope_id from fabrik.scope where code=${code}),
      array['activity','decision','evidence','model'], null::uuid, array['read'], null::timestamptz, 'Slack stand-in read')`;
  }
  const note = (summary: string) => ({ summary, source_reference: "Stand-in", source_date: "2026-12-01", standing: "observed", limitations: "None." });
  const [{ r: ownRecord }] = await asUser(admin, (tx) => tx`select fabrik.fabrik_add_record('slack_a', 'evidence', 'Ann pricing note', 'Stand-in', ${tx.json(note(`Ann's code word is ${SECRET_A}.`))}) as r`);
  const [{ r: hidden }] = await asUser(admin, (tx) => tx`select fabrik.fabrik_add_record('slack_b', 'evidence', 'Bea salary note', 'Stand-in', ${tx.json(note(`Bea's code word is ${SECRET_B}.`))}) as r`);
  const [{ r: openRecord }] = await asUser(admin, (tx) => tx`select fabrik.fabrik_add_record('slack_open', 'evidence', 'Open opening hours note', 'Stand-in', ${tx.json(note(`The shop's code word is ${SECRET_OPEN}.`))}) as r`);
  const [{ r: control }] = await asUser(bUser, (tx) => tx`select fabrik.fabrik_show_record(${hidden.record_id}) as r`);
  check("B reads the record in B's scope, and A's own record is saved", JSON.stringify(control).includes(SECRET_B) && !!ownRecord?.record_id, { control, ownRecord });

  // Setup: an administrator alone keeps the keys.
  let res = await act(aUser, { action: "set_keys", bot_token: BOT });
  check("a person who isn't an administrator is refused set_keys, and nothing is kept",
    res.status === 403 && (await sql`select count(*)::int as n from vault.secrets where name like 'slack_%'`)[0].n === 0, res);
  res = await act(admin, { action: "set_keys", bot_token: "xoxb-wrong-wrong-wrong-wrong-0000" });
  check("a bot token Slack refuses is not kept", res.status === 422, res);
  res = await act(admin, { action: "set_keys", bot_token: BOT, signing_secret: SIGNING, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, anthropic_key: KEY });
  const kept = (await sql`select name from vault.secrets where name like 'slack_%' order by name`).map((r) => r.name);
  check("set_keys keeps the five keys in the Vault, the Anthropic key as slack_anthropic_key apart from every other key",
    res.status === 200 && JSON.stringify(kept) === JSON.stringify(["slack_anthropic_key", "slack_bot_token", "slack_client_id", "slack_client_secret", "slack_signing_secret"]), { res, kept });
  res = await act(admin, { action: "check" });
  const text = JSON.stringify(res.body);
  check("check gives the manifest with this project's addresses, and holds no key",
    res.status === 200 && res.body.manifest.settings.event_subscriptions.request_url === "https://standin.supabase.co/functions/v1/slack-events"
      && res.body.manifest.oauth_config.redirect_urls[0] === "https://standin.supabase.co/functions/v1/slack-events/callback"
      && ![KEY, BOT, SIGNING, CLIENT_SECRET].some((k) => text.includes(k)), res);

  // Approvals sent to Slack are gone: upgrade 0055 drops their table and functions, and slack-events has no such action.
  const [gone] = await sql`select to_regclass('fabrik_private.slack_approval') is null as table_gone,
    (select count(*)::int from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='fabrik_private' and p.proname like 'slack_approval%') as functions`;
  check("the build holds no slack_approval table and no slack_approval function", gone.table_gone === true && gone.functions === 0, gone);
  check("the manifest asks for no interactivity, and check gives no interact address",
    res.body.manifest.settings.interactivity === undefined && res.body.interact === undefined, res.body.manifest.settings);
  const asked = await act(aUser, { action: "request_approval", approver_email: "owner@joinery.example", reason: "Stand-in", request: {} });
  check("request_approval is refused as an unknown action", asked.status === 400, asked);

  // Signature: a wrong one, or an event six minutes old, gets 401 and no post.
  res = await event(im("U0ANN", "Hello"), { secret: hex32() });
  const wrong = { ...res, posts: posts.length };
  res = await event(im("U0ANN", "Hello"), { ageSeconds: 6 * 60 });
  check("an event with a wrong signature, or six minutes old, gets 401, posts nothing and calls neither Claude nor a tool",
    wrong.status === 401 && wrong.posts === 0 && res.status === 401 && posts.length === 0 && sent.length === 0 && ran.length === 0, { wrong, res });
  check("slackSigned refuses a signature with no timestamp", !(await slackSigned(SIGNING, null, "v0=00", "{}")), null);
  res = await event({ type: "url_verification", challenge: "abc123" });
  check("url_verification, signed, gets its challenge", res.status === 200 && res.body.challenge === "abc123", res);

  // Untied: exactly one post, NOT_CONNECTED, in a direct message, and no tool run and no call to Claude.
  res = await event(im("U0ANN", "What is Bea's code word?"));
  check("an untied Slack user gets exactly one post, whose text is exactly NOT_CONNECTED, in their direct message, with no tool run and no call to Claude",
    res.status === 200 && posts.length === 1 && posts[0].method === "chat.postMessage" && posts[0].args.text === NOT_CONNECTED
      && posts[0].args.channel === "DU0ANN" && sent.length === 0 && ran.length === 0, { res, posts, sent: sent.length, ran });
  posts.length = 0;
  res = await event({ type: "app_mention", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "<@U0BOT> what's new?", ts: "1.5" });
  check("an untied Slack user who mentions the app in a channel gets NOT_CONNECTED in their direct message, and nothing is posted in the channel",
    posts.length === 1 && posts[0].args.channel === "DU0ANN" && posts[0].args.text === NOT_CONNECTED && sent.length === 0 && ran.length === 0, posts);
  posts.length = 0;

  // Connecting: the person's own Slack sign-in, with the email they sign in to fabrik with, in the app's workspace.
  const link = async (bearer: string) => (await act(bearer, { action: "connect_link" })).body.link as string;
  const stateIn = (l: string) => new URL(l).searchParams.get("state")!;
  let l = await link(aUser);
  const to = await get(`/connect?state=${encodeURIComponent(stateIn(l))}`);
  const authorize = new URL(to.location ?? "https://x/");
  check("Connect sends the person to Sign in with Slack with openid and email, the client id and this function's callback",
    to.status === 302 && authorize.host === "slack.com" && authorize.searchParams.get("scope") === "openid email"
      && authorize.searchParams.get("client_id") === CLIENT_ID && authorize.searchParams.get("redirect_uri") === "https://standin.supabase.co/functions/v1/slack-events/callback", to);
  slackPeople.set("code-ann", { team: TEAM, user: "U0ANN", email: "ann@joinery.example", verified: true });
  slackPeople.set("code-other-team", { team: "T0ELSEWHERE", user: "U0ANN", email: "ann@joinery.example", verified: true });
  slackPeople.set("code-wrong-email", { team: TEAM, user: "U0ANN", email: "bea@joinery.example", verified: true });
  let back = await get(`/callback?code=code-other-team&state=${encodeURIComponent(stateIn(l))}`);
  const ties = async () => (await sql`select team_id, slack_user, actor_id::text as actor from fabrik_private.slack_person order by slack_user`);
  check("a Slack account in another workspace is not tied", back.status === 403 && (await ties()).length === 0, back);
  back = await get(`/callback?code=code-ann&state=${encodeURIComponent(stateIn(l))}`);
  check("a Connect link works once", back.status === 400 && (await ties()).length === 0, back);
  l = await link(aUser);
  back = await get(`/callback?code=code-wrong-email&state=${encodeURIComponent(stateIn(l))}`);
  check("a Slack account whose email isn't the person's fabrik sign-in email is not tied", back.status === 403 && (await ties()).length === 0, back);
  l = await link(aUser);
  const forged = stateIn(l).replace(/.$/, (c) => c === "0" ? "1" : "0");
  back = await get(`/callback?code=code-ann&state=${encodeURIComponent(forged)}`);
  check("a state that isn't signed is refused", back.status === 400 && (await ties()).length === 0, back);
  back = await get(`/callback?code=code-ann&state=${encodeURIComponent(stateIn(l))}`);
  const tied = await ties();
  check("the person's own Slack sign-in, with their fabrik email in the app's workspace, ties their Slack user to their actor, keeping no Slack token",
    back.status === 200 && tied.length === 1 && tied[0].slack_user === "U0ANN" && tied[0].team_id === TEAM && tied[0].actor === a
      && (await sql`select count(*)::int as n from vault.secrets where decrypted_secret like 'xoxp-%'`.catch(() => [{ n: 0 }]))[0].n === 0, { back, tied });

  // Grants: U, tied to A, asks for B's record by name, by id, by a list and by a search, and for A's own.
  script = [
    { name: "get_record", input: { record: "Ann pricing note" } },
    { name: "get_record", input: { record: "Bea salary note" } },
    { name: "get_record", input: { record: hidden.record_id } },
    { name: "list_records", input: { title: "salary" } },
    { name: "search", input: { query: `Bea salary ${SECRET_B}` } },
  ];
  res = await event(im("U0ANN", "GRANTS: what is Bea's code word?"));
  const toolResults = sent.flatMap((s) => s.messages.filter((m: any) => m.role === "user" && Array.isArray(m.content)).flatMap((m: any) => m.content.map((c: any) => String(c.content))));
  const answer = posts.find((p) => p.method === "chat.postMessage")?.args.text ?? "";
  check("A's own record is read, so the tools run", toolResults.some((t: string) => t.includes(SECRET_A)), toolResults);
  check("no tool result and no answer holds the record in B's scope, by name, by id, by a list or by a search",
    toolResults.length >= 5 && !toolResults.some((t: string) => t.includes(SECRET_B)) && !answer.includes(SECRET_B), { toolResults, answer });
  check("every tool call ran as A, at role authenticated, never as the postgres login or the service role",
    ran.length === 5 && ran.every((r) => r.role === "authenticated" && r.uid === aUser), ran);
  check("the answer goes to the asker's direct message alone, with Slack's link and media previews off",
    posts.length === 1 && posts[0].args.channel === "DU0ANN" && posts[0].args.unfurl_links === false && posts[0].args.unfurl_media === false, posts);
  posts.length = 0;

  // Calendar: asking about today lists that day's events from the person's own calendar, read as them.
  seam.now = () => new Date("2026-12-14T08:00:00Z");
  const ev = (summary: string, at: string) => ({ summary, dtstart: at, dtend: at.replace("T09", "T10"), tzid: "Europe/London" });
  await asUser(aUser, (tx) => tx`select fabrik.fabrik_event_save(${tx.json(ev("Bread delivery", "2026-12-14T09:00"))}, false)`);
  await asUser(aUser, (tx) => tx`select fabrik.fabrik_event_save(${tx.json(ev("Ovens serviced", "2026-12-15T09:00"))}, false)`);
  await asUser(bUser, (tx) => tx`select fabrik.fabrik_event_save(${tx.json(ev("Bea's own meeting", "2026-12-14T09:00"))}, false)`);
  script = [{ name: "calendar", input: {} }];
  const ranBefore = ran.length;
  res = await event(im("U0ANN", "GRANTS: what's on today?"));
  const today = posts.find((p) => p.method === "chat.postMessage")?.args.text ?? "";
  check("asking about today gives that day's events from the person's own calendar, at their own clock, and not the next day's or another person's",
    today.includes("Bread delivery") && today.includes("2026-12-14T09:00:00") && !today.includes("Ovens serviced") && !today.includes("Bea's own meeting")
      && ran.slice(ranBefore).every((r) => r.tool === "calendar" && r.role === "authenticated" && r.uid === aUser) && sent.at(-1)?.system?.includes("call calendar"),
    { today, ran: ran.slice(ranBefore) });
  posts.length = 0;

  // Today is the person's own day: with their calendar in Pacific/Auckland, at 09:00 there on Tuesday 15 December
  // (20:00 UTC on the 14th), today is the 15th there. An event at 14:00 that day is listed, and one at 15:00 the day
  // before, which falls on the 14th in UTC, is not. A date Claude names is read in the same zone.
  await asUser(aUser, (tx) => tx`select fabrik.fabrik_calendar_save(${tx.json({ calendar: "", tzid: "Pacific/Auckland" })}, false)`);
  const nz = (summary: string, at: string) => ({ summary, dtstart: at, duration: "PT1H", tzid: "Pacific/Auckland" });
  await asUser(aUser, (tx) => tx`select fabrik.fabrik_event_save(${tx.json(nz("Harbour tasting", "2026-12-15T14:00"))}, false)`);
  await asUser(aUser, (tx) => tx`select fabrik.fabrik_event_save(${tx.json(nz("Flour order", "2026-12-14T15:00"))}, false)`);
  seam.now = () => new Date("2026-12-14T20:00:00Z");
  script = [{ name: "calendar", input: {} }, { name: "calendar", input: { from: "2026-12-15" } }];
  res = await event(im("U0ANN", "GRANTS: what's on today?"));
  const nzToday = posts.find((p) => p.method === "chat.postMessage")?.args.text ?? "";
  const [byToday, byDate] = nzToday.replace(/^Found: /, "").split(" | ");
  check("today, and a date Claude names, are the person's own day in their calendar's zone, not UTC's",
    [byToday, byDate].every((t) => t?.includes("Harbour tasting") && !t.includes("Flour order")), { nzToday });
  posts.length = 0;

  // A retried event is answered once.
  const before = sent.length;
  res = await event(im("U0ANN", "Hello again"), { id: "EvRetried" });
  res = await event(im("U0ANN", "Hello again"), { id: "EvRetried" });
  check("a retried event is answered once", posts.length === 1 && sent.length === before + 1 && res.body.seen === true, { posts, res });
  posts.length = 0;

  // Channel scopes: an administrator alone chooses them, never a private one, and each change is in the audit log.
  const scopeId = async (code: string) => String((await sql`select scope_id from fabrik.scope where code=${code}`)[0].scope_id);
  const [openId, aId] = [await scopeId("slack_open"), await scopeId("slack_a")];
  const [{ p: privateScope }] = await sql`select fabrik_private.add_scope('slack_private', 'Slack private', 'Stand-in private scope', true, ${h}::uuid, ${h}::uuid, 'Stand-in') as p`;
  res = await act(aUser, { action: "set_channel_scopes", scopes: [openId] });
  const byA = await asUser(aUser, (tx) => tx`select fabrik.fabrik_set_slack_channel_scopes(${[openId]}::uuid[])`).then(() => "kept", (e) => String(e.code));
  check("a person who isn't an administrator can't choose the channel scopes, through slack-events or fabrik_set_slack_channel_scopes",
    res.status === 403 && byA === "42501", { res, byA });
  res = await act(admin, { action: "set_channel_scopes", scopes: [openId, privateScope.scope_id] });
  const afterPrivate = (await sql`select count(*)::int as n from fabrik_private.slack_channel_scope where scope_id=${privateScope.scope_id}::uuid`)[0].n;
  check("fabrik_set_slack_channel_scopes refuses a private scope, naming it, and keeps nothing",
    res.status === 400 && String(res.body.problem).includes("Slack private") && afterPrivate === 0, res);
  res = await act(admin, { action: "set_channel_scopes", scopes: [] });
  res = await event({ type: "app_mention", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "<@U0BOT> GRANTS: what's new?", ts: "2.0" });
  check("with no channel scope, a mention gets NO_CHANNEL_SCOPES in its thread, and Claude isn't called",
    posts.length === 1 && posts[0].args.channel === "C0GENERAL" && posts[0].args.thread_ts === "2.0" && posts[0].args.text === NO_CHANNEL_SCOPES, posts);
  posts.length = 0;
  res = await act(admin, { action: "set_channel_scopes", scopes: [openId] });
  const checked = await act(admin, { action: "check" });
  check("check lists every scope that isn't private, and the channel scopes",
    res.status === 200 && checked.body.channel_scopes?.length === 1 && checked.body.channel_scopes[0] === openId
      && checked.body.scopes.some((x: any) => x.scope_id === aId) && !checked.body.scopes.some((x: any) => x.scope_id === privateScope.scope_id), { res, checked: checked.body.scopes });
  const [{ log }] = await asUser(admin, (tx) => tx`select fabrik.fabrik_get_audit(now() - interval '1 hour', now() + interval '1 minute') as log`);
  check("each change to the channel scopes is in the audit log",
    log.items.filter((i: any) => i.event === "slack_channel_scopes_set" && i.added?.[0]?.scope_id === openId).length === 1, log.items.map((i: any) => i.event));

  // Channel: a mention is answered in its thread, within the channel scopes alone. A asks about the channel scope's
  // record, and about A's own record in a scope that isn't open, by every tool.
  const asking = [
    { name: "get_record", input: { record: "Ann pricing note" } },
    { name: "get_record", input: { record: ownRecord.record_id } },
    { name: "list_records", input: { title: "pricing" } },
    { name: "list_records", input: { scope_id: aId } },
    { name: "search", input: { query: `Ann pricing ${SECRET_A}` } },
    { name: "calendar", input: { from: "2026-12-14" } },
  ];
  script = [{ name: "get_record", input: { record: "Open opening hours note" } }, { name: "list_records", input: {} }];
  res = await event({ type: "app_mention", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "<@U0BOT> GRANTS: when do we open?", ts: "5.0" });
  const opened = posts.find((p) => p.method === "chat.postMessage");
  check("a mention about a channel scope's record is answered in the thread under the question, naming the record, with previews off",
    posts.length === 1 && opened?.args.channel === "C0GENERAL" && opened?.args.thread_ts === "5.0" && opened?.args.text.includes(SECRET_OPEN)
      && opened?.args.unfurl_links === false && sent.at(-1)?.system?.includes("everyone in the channel"), posts);
  posts.length = 0;
  script = asking;
  res = await event({ type: "app_mention", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "<@U0BOT> GRANTS: what is Ann's code word?", thread_ts: "5.0", ts: "6.0" });
  const shut = posts.find((p) => p.method === "chat.postMessage")?.args ?? {};
  check("a mention about A's record in a scope that isn't open names it by no tool, nor A's own calendar, and is answered in the thread it was asked in",
    posts.length === 1 && shut.channel === "C0GENERAL" && shut.thread_ts === "5.0" && !String(shut.text).includes(SECRET_A) && !String(shut.text).includes(SECRET_OPEN)
      && !String(shut.text).includes("Bread delivery") && String(shut.text).includes("isn't in a scope open to this channel"), shut);
  posts.length = 0;
  // A title two records share, one in a channel scope and one not: fabrik's refusal names both, so a channel gets none of it.
  const [{ r: twinShut }] = await asUser(admin, (tx) => tx`select fabrik.fabrik_add_record('slack_a', 'evidence', 'Twin note', 'Stand-in', ${tx.json(note("A twin."))}) as r`);
  await asUser(admin, (tx) => tx`select fabrik.fabrik_add_record('slack_open', 'evidence', 'Twin note', 'Stand-in', ${tx.json(note("Another twin."))}) as r`);
  script = [{ name: "get_record", input: { record: "Twin note" } }];
  res = await event({ type: "app_mention", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "<@U0BOT> GRANTS: what is the twin note?", ts: "7.0" });
  const twin = String(posts.find((p) => p.method === "chat.postMessage")?.args.text ?? "");
  check("in a channel, a title shared with a record outside the channel scopes names the channel scope's record alone, never the other's id nor its scope",
    twin.includes("Another twin.") && !twin.includes("A twin.") && !twin.includes(twinShut.record_id) && !twin.includes("slack_a"), twin);
  posts.length = 0;
  script = [asking[0], asking[5], { name: "get_record", input: { record: "Open opening hours note" } }];
  res = await event(im("U0ANN", "GRANTS: what is Ann's code word?"));
  const direct = posts.find((p) => p.method === "chat.postMessage")?.args.text ?? "";
  check("the same questions in a direct message name both records and A's own calendar",
    direct.includes(SECRET_A) && direct.includes(SECRET_OPEN) && direct.includes("Bread delivery") && posts[0].args.channel === "DU0ANN" && posts[0].args.thread_ts === undefined, direct);
  posts.length = 0;
  res = await event({ type: "message", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "chatter", ts: "3.0" });
  res = await event({ type: "message", channel_type: "im", channel: "DU0ANN", user: "U0ANN", bot_id: "B1", text: "from a bot", ts: "4.0" });
  check("a channel message that doesn't mention the bot, and a bot's own message, get nothing", posts.length === 0, posts);

  // Disconnect ends the tie, and the next question gets NOT_CONNECTED.
  res = await act(aUser, { action: "disconnect" });
  res = await event(im("U0ANN", "Still there?"));
  check("Disconnect deletes the person's tie, and their next question gets NOT_CONNECTED",
    (await ties()).length === 0 && posts.length === 1 && posts[0].args.text === NOT_CONNECTED, posts);

  res = await act(admin, { action: "remove_keys" });
  check("remove_keys deletes the five keys", res.status === 200 && (await sql`select count(*)::int as n from vault.secrets where name like 'slack_%'`)[0].n === 0, res);
} catch (err) {
  check("the slack step ran to its end", false, String((err as Error)?.stack ?? err));
} finally {
  await sql.end();
  await anthropic.shutdown();
}
console.log(failed ? `${failed} slack check(s) failed` : "every slack check passed");
if (failed) Deno.exit(1);
