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
// - Channel. A mention in a channel is answered in the asker's direct message, with only an ephemeral note in the
//   channel, to the asker.
//
// A retried event is answered once, and Disconnect ends the tie.
//
// Approvals sent to Slack. Ann, with a read grant alone, asks the owner to approve a new record. It goes to the owner's
// direct message, whole, with Approve and Reject, and only once the owner's Slack account is connected; Bea, who isn't
// an administrator, and Ann herself can't be asked. A click with a wrong signature, too old, or by another Slack user or
// workspace records nothing. The owner's Approve gives their own approval of the exact request, the message loses its
// buttons, a second click gives nothing more, and Ann's save of that request alone makes the change, once. Reject and a
// click after the approval's time record no approval. run.sh runs it.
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
const { seam, NOT_CONNECTED, IN_DM, slackSigned, TOO_LONG } = await import(FUNCTION.href);
(Deno as unknown as { serve: unknown }).serve = serve;
seam.client = (apiKey: string) => new Anthropic({ apiKey, baseURL: `http://127.0.0.1:${anthropic.addr.port}`, maxRetries: 0 });
seam.slack = slack;
seam.userInfo = userInfo;
seam.embed = () => Promise.resolve(null);
const users = new Set<string>();
seam.user = (token: string) => Promise.resolve(users.has(token) ? token : null);
const pending: Promise<unknown>[] = [];
seam.later = (work: Promise<unknown>) => { pending.push(work); };
const responded: { url: string; body: Record<string, any> }[] = [];
seam.respond = (url: string, body: Record<string, any>) => { responded.push({ url, body }); return Promise.resolve(); };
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
/** Sends Slack's post of one click on an approval's button, signed as Slack signs it, then waits for the work after. */
const click = async (user: string, action: string, approval: string, blocks: unknown[], { team = TEAM, secret = SIGNING, ageSeconds = 0 } = {}) => {
  const payload = { type: "block_actions", user: { id: user, team_id: team }, team: { id: team }, response_url: `https://hooks.slack.com/actions/T0FABRIK/1/${hex32()}`,
    message: { blocks }, actions: [{ action_id: action, value: approval, type: "button" }] };
  const raw = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const ts = String(Math.floor(Date.now() / 1000) - ageSeconds);
  const res = await handler!(new Request("https://standin.supabase.co/functions/v1/slack-events/interact", {
    method: "POST", body: raw, headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Slack-Request-Timestamp": ts, "X-Slack-Signature": await sign(secret, ts, raw) },
  }));
  // deno-lint-ignore no-explicit-any
  const out = { status: res.status, text: await res.text(), body: null as any };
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
  for (const [code, who] of [["slack_a", a], ["slack_b", b]]) {
    await sql`insert into fabrik.scope(code, display_name, description, created_by) values (${code}, ${code}, 'Stand-in scope', ${h}::uuid)`;
    await sql`select fabrik_private.provision_grant(${h}::uuid, gen_random_uuid(), ${who}::uuid, (select scope_id from fabrik.scope where code=${code}),
      array['activity','decision','evidence','model'], null::uuid, array['read'], null::timestamptz, 'Slack stand-in read')`;
  }
  const note = (summary: string) => ({ summary, source_reference: "Stand-in", source_date: "2026-12-01", standing: "observed", limitations: "None." });
  const [{ r: ownRecord }] = await asUser(admin, (tx) => tx`select fabrik.fabrik_add_record('slack_a', 'evidence', 'Ann pricing note', 'Stand-in', ${tx.json(note(`Ann's code word is ${SECRET_A}.`))}) as r`);
  const [{ r: hidden }] = await asUser(admin, (tx) => tx`select fabrik.fabrik_add_record('slack_b', 'evidence', 'Bea salary note', 'Stand-in', ${tx.json(note(`Bea's code word is ${SECRET_B}.`))}) as r`);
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

  // A retried event is answered once.
  const before = sent.length;
  res = await event(im("U0ANN", "Hello again"), { id: "EvRetried" });
  res = await event(im("U0ANN", "Hello again"), { id: "EvRetried" });
  check("a retried event is answered once", posts.length === 1 && sent.length === before + 1 && res.body.seen === true, { posts, res });
  posts.length = 0;

  // Channel: a mention in a channel is answered in the asker's direct message, never in the channel.
  res = await event({ type: "app_mention", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "<@U0BOT> what's new?", ts: "2.0" });
  const toChannel = posts.filter((p) => p.args.channel === "C0GENERAL");
  check("a channel mention's answer goes to the asker's direct message, with only an ephemeral note to the asker in the channel",
    posts.filter((p) => p.method === "chat.postMessage").length === 1 && posts.find((p) => p.method === "chat.postMessage")!.args.channel === "DU0ANN"
      && toChannel.length === 1 && toChannel[0].method === "chat.postEphemeral" && toChannel[0].args.user === "U0ANN" && toChannel[0].args.text === IN_DM, posts);
  posts.length = 0;
  res = await event({ type: "message", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "chatter", ts: "3.0" });
  res = await event({ type: "message", channel_type: "im", channel: "DU0ANN", user: "U0ANN", bot_id: "B1", text: "from a bot", ts: "4.0" });
  check("a channel message that doesn't mention the bot, and a bot's own message, get nothing", posts.length === 0, posts);

  // Approvals sent to Slack. Ann holds only a read grant in slack_a, so a new record there needs an approval. The
  // owner, an administrator, approves it from Slack; Ann's own save of the exact request then makes it, once.
  check("the manifest turns on interactivity, with Slack's clicks posted to this function's /interact",
    JSON.stringify((await act(admin, { action: "check" })).body.manifest.settings.interactivity) ===
      JSON.stringify({ is_enabled: true, request_url: "https://standin.supabase.co/functions/v1/slack-events/interact" }), null);
  const [{ id: scopeA }] = await sql`select scope_id::text as id from fabrik.scope where code='slack_a'`;
  const newRecord = (title: string) => ({ request_id: crypto.randomUUID(), record_id: crypto.randomUUID(), scope_id: scopeA, kind: "evidence",
    expected_previous_version_id: null, title, reason: "Stand-in approval", payload: note(`${title}: the pricing changes on Monday.`), links: [] });
  const save = (req: unknown, auth: string | null) => asUser(aUser, (tx) => tx`select fabrik.fabrik_save_version(${tx.json(req as never)}, ${auth}::uuid) as r`)
    .then(([row]) => row.r, (err) => ({ threw: String(err.message) }));
  const [{ v: annVersion }] = await sql`select version_id::text as v from fabrik.record_version where record_id=${ownRecord.record_id}::uuid`;
  const wanted = { ...newRecord("Ann's approved note"), links: [{ target_version_id: annVersion, relation: "supports", note: "Same price list." }] as unknown[] };
  const unapproved = await save(wanted, null);
  check("without an approval, Ann's save of a record in slack_a is refused, so the change needs one",
    JSON.stringify(unapproved).includes("refused") || JSON.stringify(unapproved).includes("threw"), unapproved);

  res = await act(aUser, { action: "request_approval", request: wanted, approver_email: "owner@joinery.example", reason: "Ann has no create grant in slack_a." });
  check("an approver whose Slack account isn't connected is refused, with nothing sent or kept",
    res.status === 422 && /can't approve this change in Slack/.test(res.body.problem) && !res.body.problem.includes("Slack owner") && posts.length === 0
      && (await sql`select count(*)::int as n from fabrik_private.slack_approval`)[0].n === 0, res);
  slackPeople.set("code-owner", { team: TEAM, user: "U0OWN", email: "owner@joinery.example", verified: true });
  slackPeople.set("code-bea", { team: TEAM, user: "U0BEA", email: "bea@joinery.example", verified: true });
  for (const [bearer, code] of [[admin, "code-owner"], [bUser, "code-bea"]]) await get(`/callback?code=${code}&state=${encodeURIComponent(stateIn(await link(bearer)))}`);
  res = await act(aUser, { action: "request_approval", request: wanted, approver_email: "bea@joinery.example", reason: "Bea, approve this." });
  check("a person who isn't an administrator, nor the private scope's owner, can't be asked to approve",
    res.status === 422 && /can't approve this change in Slack/.test(res.body.problem) && !res.body.problem.includes("Bea") && posts.length === 0, res);
  res = await act(aUser, { action: "request_approval", request: wanted, approver_email: "nobody@joinery.example", reason: "Nobody." });
  check("an email no one signs in with gets the same refusal as any approver who can't approve",
    res.status === 422 && /can't approve this change in Slack/.test(res.body.problem), res);
  const [{ v: beaVersion }] = await sql`select version_id::text as v from fabrik.record_version where record_id=${hidden.record_id}::uuid`;
  const linking = await act(aUser, { action: "request_approval", request: { ...wanted, links: [{ target_version_id: beaVersion, relation: "supports" }] },
    approver_email: "owner@joinery.example", reason: "Links B's record." });
  const leaked = JSON.stringify(posts).includes("Bea salary note") || JSON.stringify(linking.body).includes("Bea salary note");
  res = await act(aUser, { action: "request_approval", request: { ...wanted, record_id: hidden.record_id, scope_id: scopeA }, approver_email: "owner@joinery.example", reason: "B's record." });
  check("a request naming a record, or linking to one, that Ann can't read is refused, and no title of it is sent",
    linking.status === 422 && /unavailable/.test(linking.body.problem) && res.status === 422 && /unavailable/.test(res.body.problem)
      && !leaked && !JSON.stringify(res.body).includes("Bea salary note") && posts.length === 0, { linking, res, posts });
  // A new record in a scope Ann can't read: the scope's name isn't answered to Ann, nor sent to anyone.
  const [{ id: scopeB, name: scopeBName }] = await sql`select scope_id::text as id, display_name as name from fabrik.scope where code='slack_b'`;
  res = await act(aUser, { action: "request_approval", request: { ...newRecord("Ann's note in B"), scope_id: scopeB }, approver_email: "owner@joinery.example", reason: "A note in B." });
  console.log(`   observed a new record in slack_b: ${res.status} ${JSON.stringify(res.body).slice(0, 300)}; posts ${posts.length}`);
  check("a new record in a scope Ann can't read is refused, with the scope's name neither answered nor sent, and nothing kept",
    res.status === 422 && /unavailable/.test(res.body.problem) && !JSON.stringify(res.body).includes(scopeBName) && posts.length === 0
      && (await sql`select count(*)::int as n from fabrik_private.slack_approval`)[0].n === 0, { res, posts });
  res = await act(admin, { action: "request_approval", request: wanted, approver_email: "owner@joinery.example", reason: "Mine." });
  check("a person can't send their own change to themselves", res.status === 422 && /Approve your own change in Claude/.test(res.body.problem), res);
  const huge = { ...newRecord("A very long note"), payload: { ...note("A long note."), properties: { a: "word ".repeat(10_000), b: "word ".repeat(10_000), c: "word ".repeat(10_000) } } };
  res = await act(aUser, { action: "request_approval", request: huge, approver_email: "owner@joinery.example", reason: "Too long." });
  check("a change too long for one Slack message isn't sent, and its approval isn't kept",
    res.status === 422 && res.body.problem === TOO_LONG && posts.length === 0 && (await sql`select count(*)::int as n from fabrik_private.slack_approval`)[0].n === 0, res);

  res = await act(aUser, { action: "request_approval", request: wanted, approver_email: "Owner@Joinery.example", reason: "Ann has no create grant in slack_a." });
  const sentMessage = posts.find((p) => p.method === "chat.postMessage");
  const blocks = JSON.parse(sentMessage?.args.blocks ?? "[]");
  const buttons = blocks.find((b: any) => b.type === "actions")?.elements ?? [];
  const shownText = JSON.stringify(blocks);
  const approvalId = res.body.approval_id as string;
  const [waiting] = await sql`select state, channel, ts, slack_user from fabrik_private.slack_approval where approval_id=${approvalId}::uuid`;
  console.log(`   observed request_approval: ${res.status} ${JSON.stringify(res.body)}; posted ${JSON.stringify(sentMessage?.args.text)}`);
  check("request_approval posts the change to the approver's direct message, whole, in plain text, with Approve and Reject, and keeps it pending where it went",
    res.status === 200 && sentMessage?.args.channel === "DU0OWN" && sentMessage.args.unfurl_links === false
      && buttons.map((b: any) => `${b.action_id}:${b.text.text}:${b.value}`).join(",") === `fabrik_approve:Approve:${approvalId},fabrik_reject:Reject:${approvalId}`
      && shownText.includes("the pricing changes on Monday") && shownText.includes("Ann Slack") && shownText.includes("- supports Ann pricing note: Same price list.") && !shownText.includes('"mrkdwn"')
      && waiting?.state === "pending" && waiting.channel === "DU0OWN" && waiting.ts === "1.0" && waiting.slack_user === "U0OWN", { res, sentMessage, waiting });
  posts.length = 0;

  const auths = async () => (await sql`select count(*)::int as n from fabrik.authorisation where mode='explicit_approval' and request_id=${wanted.request_id}::uuid`)[0].n;
  res = await click("U0OWN", "fabrik_approve", approvalId, blocks, { secret: hex32() });
  const unsigned = res.status;
  res = await click("U0OWN", "fabrik_approve", approvalId, blocks, { ageSeconds: 6 * 60 });
  check("a click with a wrong signature, or six minutes old, gets 401 and records nothing",
    unsigned === 401 && res.status === 401 && (await auths()) === 0 && responded.length === 0, { unsigned, res });
  res = await click("U0BEA", "fabrik_approve", approvalId, blocks);
  check("a click by a Slack user the approval wasn't sent to records nothing, and only the clicker is told why",
    res.status === 200 && (await auths()) === 0 && responded.length === 1 && responded[0].body.response_type === "ephemeral"
      && /sent to someone else/.test(responded[0].body.text) && posts.length === 0, responded);
  responded.length = 0;
  res = await click("U0OWN", "fabrik_approve", approvalId, blocks, { team: "T0ELSEWHERE" });
  check("a click from the approver's Slack user id in another workspace records nothing", (await auths()) === 0 && /sent to someone else/.test(responded[0]?.body.text), responded);
  responded.length = 0;

  res = await click("U0OWN", "fabrik_approve", approvalId, blocks);
  const [z] = await sql`select z.authorisation_id::text as id, z.executor_actor_id::text as executor, i.display_name as issuer, z.expires_at,
    (select expires_at from fabrik_private.slack_approval where approval_id=${approvalId}::uuid) as asked_until
    from fabrik.authorisation z join fabrik.actor i on i.actor_id=z.issued_by_actor_id where z.request_id=${wanted.request_id}::uuid and z.mode='explicit_approval'`;
  const update = posts.find((p) => p.method === "chat.update");
  console.log(`   observed approve click: ${res.status}; authorisation ${JSON.stringify(z)}; message now ${JSON.stringify(update?.args.text)}`);
  check("Approve, from the Slack user it was sent to, answers Slack 200 and gives the owner's own approval of the exact request for Ann, good until the approval's own time",
    res.status === 200 && res.text === "" && z?.executor === a && z.issuer === "Slack owner" && new Date(z.expires_at).getTime() === new Date(z.asked_until).getTime(), z);
  check("the message is changed to say who approved it and when, with no buttons",
    update?.args.channel === "DU0OWN" && update.args.ts === "1.0" && /^Approved by Slack owner, \d+ \w+ \d{4}, \d\d:\d\d UTC\./.test(update.args.text)
      && !JSON.parse(update.args.blocks).some((b: any) => b.type === "actions"), update);
  posts.length = 0;
  res = await click("U0OWN", "fabrik_approve", approvalId, blocks);
  check("a second click gives no second approval", (await auths()) === 1, null);
  posts.length = 0; responded.length = 0;

  const status = (await act(aUser, { action: "approval_status", approval_id: approvalId })).body;
  check("approval_status gives Ann approved, with the authorisation_id her save passes", status.state === "approved" && status.authorisation_id === z.id, status);
  check("someone neither asking nor approving can't read the approval", (await act(bUser, { action: "approval_status", approval_id: approvalId })).status === 404, null);
  const changed = await save({ ...wanted, title: "Ann's changed note" }, z.id);
  check("a save with the approval but a different request is refused", JSON.stringify(changed).includes("refused") || JSON.stringify(changed).includes("threw"), changed);
  const made = await save(wanted, z.id);
  const exists = (await sql`select count(*)::int as n from fabrik.record where record_id=${wanted.record_id}::uuid`)[0].n;
  console.log(`   observed Ann's approved save: ${JSON.stringify(made).slice(0, 200)}`);
  check("Ann's save of the exact request with the approval makes the change", exists === 1 && !JSON.stringify(made).includes("refused"), made);
  const again = await save({ ...wanted, expected_previous_version_id: (await sql`select version_id::text as v from fabrik.record_version where record_id=${wanted.record_id}::uuid`)[0].v }, z.id);
  check("the approval works once", JSON.stringify(again).includes("refused") || JSON.stringify(again).includes("threw"), again);

  // Reject records the decision alone.
  const second = newRecord("Ann's rejected note");
  res = await act(aUser, { action: "request_approval", request: second, approver_email: "owner@joinery.example", reason: "Another note." });
  const secondBlocks = JSON.parse(posts.find((p) => p.method === "chat.postMessage")!.args.blocks);
  posts.length = 0;
  await click("U0OWN", "fabrik_reject", res.body.approval_id, secondBlocks);
  const rejected = (await act(aUser, { action: "approval_status", approval_id: res.body.approval_id })).body;
  const rejectUpdate = posts.find((p) => p.method === "chat.update");
  check("Reject records the decision, gives no approval, and the message says who rejected it, with no buttons",
    rejected.state === "rejected" && rejected.authorisation_id === null
      && (await sql`select count(*)::int as n from fabrik.authorisation where request_id=${second.request_id}::uuid`)[0].n === 0
      && /^Rejected by Slack owner/.test(rejectUpdate?.args.text ?? "") && !JSON.parse(rejectUpdate!.args.blocks).some((b: any) => b.type === "actions"), { rejected, rejectUpdate });
  posts.length = 0;

  // An approval past its time: the click records nothing, and the message loses its buttons.
  const third = newRecord("Ann's late note");
  res = await act(aUser, { action: "request_approval", request: third, approver_email: "owner@joinery.example", reason: "Late." });
  const thirdBlocks = JSON.parse(posts.find((p) => p.method === "chat.postMessage")!.args.blocks);
  posts.length = 0;
  await sql`update fabrik_private.slack_approval set expires_at=now() - interval '1 minute' where approval_id=${res.body.approval_id}::uuid`;
  await click("U0OWN", "fabrik_approve", res.body.approval_id, thirdBlocks);
  check("a click after the approval's time records nothing, and replaces the message, to the clicker, with one that has no buttons",
    (await sql`select count(*)::int as n from fabrik.authorisation where request_id=${third.request_id}::uuid`)[0].n === 0
      && responded.length === 1 && responded[0].body.replace_original === true && /expired/.test(responded[0].body.text)
      && !responded[0].body.blocks.some((b: any) => b.type === "actions") && posts.length === 0, responded);
  responded.length = 0;

  // Asking in Slack stays read-only.
  check("the agent in Slack still only reads, and answers a request to change anything with READ_ONLY",
    (await import(FUNCTION.href)).TOOLS.map((t: any) => t.name).join(",") === "search,get_record,list_records", null);

  // Disconnect ends the tie, and the next question gets NOT_CONNECTED.
  res = await act(aUser, { action: "disconnect" });
  res = await event(im("U0ANN", "Still there?"));
  check("Disconnect deletes the person's tie, and their next question gets NOT_CONNECTED",
    !(await ties()).some((t) => t.actor === a) && posts.length === 1 && posts[0].args.text === NOT_CONNECTED, posts);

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
