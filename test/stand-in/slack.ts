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

const posts: { method: string; args: Record<string, any> }[] = [];
const slackPeople = new Map<string, { team: string; user: string; email: string; verified: boolean }>();
let botChecks = 0;
const markCodes = new Map<string, { team: string; user: string; scope: string }>();
const userTokens = new Map<string, { user: string; live: boolean; scope: string }>();
const marks: { token: string; channel: string; ts: string }[] = [];
const infos: { token: string; channel: string }[] = [];
const revoked: string[] = [];
const readScopeOf = (channel: string) => channel.startsWith("G0MP") ? "mpim:read" : channel.startsWith("G") ? "groups:read" : channel.startsWith("D") ? "im:read" : "channels:read";
const cursors = new Map<string, string>();
const lastRead = (channel: string) => channel === "C0NEVER" ? "0000000000.000000" : `17654${String(channel.length).padStart(5, "0")}.000100`;
const slack = (method: string, args: Record<string, any>, token?: string): Promise<any> => {
  if (method === "oauth.v2.access") {
    const who = markCodes.get(args.code);
    if (!(args.client_id === CLIENT_ID && args.client_secret === CLIENT_SECRET && who)) return Promise.resolve({ ok: false, error: "invalid_code" });
    markCodes.delete(args.code);
    const user = `xoxp-mark-${hex32()}`;
    userTokens.set(user, { user: who.user, live: true, scope: who.scope });
    return Promise.resolve({ ok: true, app_id: "A0FABRIK", team: { id: who.team }, authed_user: { id: who.user, scope: who.scope, access_token: user, token_type: "user" } });
  }
  if (token && userTokens.has(token)) {
    const t = userTokens.get(token)!;
    if (!t.live) return Promise.resolve({ ok: false, error: "token_revoked" });
    if (method === "auth.revoke") { t.live = false; revoked.push(token); return Promise.resolve({ ok: true, revoked: true }); }
    if (method === "auth.test") return Promise.resolve({ ok: true, team_id: TEAM, user_id: t.user, oauth_scopes: t.scope });
    if (method === "conversations.info") {
      if (!t.scope.split(",").includes(readScopeOf(args.channel))) return Promise.resolve({ ok: false, error: "missing_scope", needed: readScopeOf(args.channel) });
      infos.push({ token, channel: args.channel });
      if (args.channel === "C0GONE") return Promise.resolve({ ok: false, error: "channel_not_found" });
      return Promise.resolve({ ok: true, channel: { id: args.channel, ...(args.channel === "C0NONE" ? {} : args.channel === "C0OUT" ? { is_member: false } : { last_read: cursors.get(`${t.user} ${args.channel}`) ?? lastRead(args.channel) }) } });
    }
    if (method !== "conversations.mark") return Promise.resolve({ ok: false, error: "unknown_method" });
    if (args.channel === "C0GONE") return Promise.resolve({ ok: false, error: "channel_not_found" });
    if (args.channel === "C0REVOKE") { t.live = false; return Promise.resolve({ ok: false, error: "token_revoked" }); }
    if (args.channel === "C0REALLOWED") {
      t.live = false;
      const fresh = `xoxp-mark-${hex32()}`;
      userTokens.set(fresh, { user: t.user, live: true, scope: t.scope });
      return sql`select vault.update_secret(id, ${fresh}) from vault.secrets where name like 'slack_mark_%'`.then(() => ({ ok: false, error: "token_revoked" }));
    }
    marks.push({ token, channel: args.channel, ts: args.ts });
    cursors.set(`${t.user} ${args.channel}`, args.ts);
    return Promise.resolve({ ok: true });
  }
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
const { seam, NOT_CONNECTED, NO_CHANNEL_SCOPES, MARK_OFF, MARK_SCOPES, READ_MISSING, slackSigned } = await import(FUNCTION.href);
(Deno as unknown as { serve: unknown }).serve = serve;
const realSlack = seam.slack;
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
  const fetched: { url: string; auth: string | null; type: string | null; body: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const h = new Headers(init.headers);
    fetched.push({ url: String(url), auth: h.get("Authorization"), type: h.get("Content-Type"), body: String(init.body) });
    return new Response(JSON.stringify({ ok: true, channel: { id: "C0SEAM", last_read: "1765432100.000100" } }),
      { headers: { "Content-Type": "application/json", "x-oauth-scopes": "channels:write,channels:read" } });
  }) as typeof fetch;
  let tested: any, info: any;
  try {
    tested = await realSlack("auth.test", {}, "xoxp-seam");
    info = await realSlack("conversations.info", { channel: "C0SEAM" }, "xoxp-seam");
  } finally { globalThis.fetch = realFetch; }
  check("seam.slack gives auth.test's x-oauth-scopes header as oauth_scopes, and asks conversations.info with a form and the person's token",
    tested.oauth_scopes === "channels:write,channels:read" && info.oauth_scopes === undefined && info.channel?.last_read === "1765432100.000100"
      && fetched[1]?.url === "https://slack.com/api/conversations.info" && fetched[1]?.auth === "Bearer xoxp-seam"
      && fetched[1]?.type === "application/x-www-form-urlencoded" && fetched[1]?.body === "channel=C0SEAM" && fetched[0]?.type?.startsWith("application/json"), { tested, info, fetched });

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

  const [gone] = await sql`select to_regclass('fabrik_private.slack_approval') is null as table_gone,
    (select count(*)::int from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='fabrik_private' and p.proname like 'slack_approval%') as functions`;
  check("the build holds no slack_approval table and no slack_approval function", gone.table_gone === true && gone.functions === 0, gone);
  check("the manifest asks for no interactivity, and check gives no interact address",
    res.body.manifest.settings.interactivity === undefined && res.body.interact === undefined, res.body.manifest.settings);
  const asked = await act(aUser, { action: "request_approval", approver_email: "owner@joinery.example", reason: "Stand-in", request: {} });
  check("request_approval is refused as an unknown action", asked.status === 400, asked);

  res = await event(im("U0ANN", "Hello"), { secret: hex32() });
  const wrong = { ...res, posts: posts.length };
  res = await event(im("U0ANN", "Hello"), { ageSeconds: 6 * 60 });
  check("an event with a wrong signature, or six minutes old, gets 401, posts nothing and calls neither Claude nor a tool",
    wrong.status === 401 && wrong.posts === 0 && res.status === 401 && posts.length === 0 && sent.length === 0 && ran.length === 0, { wrong, res });
  check("slackSigned refuses a signature with no timestamp", !(await slackSigned(SIGNING, null, "v0=00", "{}")), null);
  res = await event({ type: "url_verification", challenge: "abc123" });
  check("url_verification, signed, gets its challenge", res.status === 200 && res.body.challenge === "abc123", res);

  res = await event(im("U0ANN", "What is Bea's code word?"));
  check("an untied Slack user gets exactly one post, whose text is exactly NOT_CONNECTED, in their direct message, with no tool run and no call to Claude",
    res.status === 200 && posts.length === 1 && posts[0].method === "chat.postMessage" && posts[0].args.text === NOT_CONNECTED
      && posts[0].args.channel === "DU0ANN" && sent.length === 0 && ran.length === 0, { res, posts, sent: sent.length, ran });
  posts.length = 0;
  res = await event({ type: "app_mention", channel: "C0GENERAL", channel_type: "channel", user: "U0ANN", text: "<@U0BOT> what's new?", ts: "1.5" });
  check("an untied Slack user who mentions the app in a channel gets NOT_CONNECTED in their direct message, and nothing is posted in the channel",
    posts.length === 1 && posts[0].args.channel === "DU0ANN" && posts[0].args.text === NOT_CONNECTED && sent.length === 0 && ran.length === 0, posts);
  posts.length = 0;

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

  const before = sent.length;
  res = await event(im("U0ANN", "Hello again"), { id: "EvRetried" });
  res = await event(im("U0ANN", "Hello again"), { id: "EvRetried" });
  check("a retried event is answered once", posts.length === 1 && sent.length === before + 1 && res.body.seen === true, { posts, res });
  posts.length = 0;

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

  const markSecrets = async () => (await sql`select name, decrypted_secret as v from vault.decrypted_secrets where left(name, 11) = 'slack_mark_' order by name`);
  const WRITE = ["channels:write", "groups:write", "im:write", "mpim:write"];
  const READ = ["channels:read", "groups:read", "im:read", "mpim:read"];
  check("the manifest asks for the user scopes openid and email alone, since Slack refuses to install an app that asks for them beside any other, and marking read asks for its eight itself",
    JSON.stringify(checked.body.manifest.oauth_config.scopes.user) === JSON.stringify(["openid", "email"])
      && JSON.stringify(MARK_SCOPES) === JSON.stringify([...WRITE, ...READ]), checked.body.manifest.oauth_config.scopes);
  res = await act(aUser, { action: "status" });
  const early = await act(aUser, { action: "mark_read", marks: [{ channel: "C0GENERAL", ts: "1765432100.000100" }] });
  check("before the person allows it, status says marking is off and mark_read is refused with MARK_OFF, marking nothing",
    res.body.marking === false && early.status === 409 && early.body.problem === MARK_OFF && marks.length === 0, { res: res.body, early });
  res = await act(bUser, { action: "mark_link" });
  check("a person whose Slack account isn't connected gets no link to allow marking read", res.status === 409 && res.body.connected === false, res);
  const markLink = async () => (await act(aUser, { action: "mark_link" })).body.link as string;
  let ml = await markLink();
  const toMark = await get(`/connect?state=${encodeURIComponent(stateIn(ml))}`);
  const approve = new URL(toMark.location ?? "https://x/");
  check("the link sends the person to Slack's own approval of the user scopes marking read asks for alone, in their own workspace, back to this function's callback",
    toMark.status === 302 && approve.host === "slack.com" && approve.pathname === "/oauth/v2/authorize"
      && approve.searchParams.get("user_scope") === MARK_SCOPES.join(",") && !approve.searchParams.has("scope") && approve.searchParams.get("team") === TEAM
      && approve.searchParams.get("client_id") === CLIENT_ID && approve.searchParams.get("redirect_uri") === "https://standin.supabase.co/functions/v1/slack-events/callback", toMark);
  markCodes.set("mark-bea", { team: TEAM, user: "U0BEA", scope: MARK_SCOPES.join(",") });
  back = await get(`/callback?code=mark-bea&state=${encodeURIComponent(stateIn(ml))}`);
  check("a Slack user who isn't the one tied to the person keeps nothing, and the token Slack gave is revoked",
    back.status === 403 && (await markSecrets()).length === 0 && revoked.length === 1, { back, revoked });
  ml = await markLink();
  markCodes.set("mark-ann-part", { team: TEAM, user: "U0ANN", scope: "im:write,mpim:write" });
  back = await get(`/callback?code=mark-ann-part&state=${encodeURIComponent(stateIn(ml))}`);
  check("an approval without every scope keeps nothing, names the scopes missing, and is revoked",
    back.status === 403 && back.text.includes("channels:write, groups:write") && (await markSecrets()).length === 0 && revoked.length === 2, back);
  ml = await markLink();
  markCodes.set("mark-ann-seven", { team: TEAM, user: "U0ANN", scope: MARK_SCOPES.filter((x: string) => x !== "mpim:read").join(",") });
  back = await get(`/callback?code=mark-ann-seven&state=${encodeURIComponent(stateIn(ml))}`);
  check("an approval of seven of the eight scopes keeps no token, names the one missing, says to press the button again, and is revoked",
    back.status === 403 && back.text.includes("Slack didn't allow mpim:read,") && back.text.includes("press Let fabrik mark messages read again") && (await markSecrets()).length === 0 && revoked.length === 3, back);
  ml = await markLink();
  markCodes.set("mark-ann", { team: TEAM, user: "U0ANN", scope: MARK_SCOPES.join(",") });
  back = await get(`/callback?code=mark-ann&state=${encodeURIComponent(stateIn(ml))}`);
  let kept1 = await markSecrets();
  check("the person's own approval, as their tied Slack user, keeps their user token in the Vault under their actor alone",
    back.status === 200 && kept1.length === 1 && kept1[0].name === `slack_mark_${a}` && userTokens.has(kept1[0].v), { back, kept: kept1.map((k) => k.name) });
  back = await get(`/callback?code=mark-ann&state=${encodeURIComponent(stateIn(ml))}`);
  check("the link to allow marking read works once", back.status === 400, back);
  res = await act(aUser, { action: "status" });
  check("status says marking is on, with all eight scopes, and holds no token",
    res.body.marking === true && res.body.mark_scopes === "all" && !JSON.stringify(res.body).includes(kept1[0].v), res.body);
  res = await act(aUser, { action: "read_points", conversations: ["C0GENERAL", "DU0ANN", "G0PRIVATE", "G0MPIMTEAM", "C0GONE"] });
  check("read_points gives each conversation's last_read, as the person with their own user token, and names the one Slack refuses in failed",
    res.status === 200 && JSON.stringify(res.body.points) === JSON.stringify(["C0GENERAL", "DU0ANN", "G0PRIVATE", "G0MPIMTEAM"].map((c) => ({ channel: c, last_read: lastRead(c) })))
      && JSON.stringify(res.body.failed) === JSON.stringify([{ channel: "C0GONE", error: "channel_not_found" }])
      && infos.length === 5 && infos.every((i) => i.token === kept1[0].v) && !JSON.stringify(res.body).includes(kept1[0].v), { res, infos });
  const badId = await act(aUser, { action: "read_points", conversations: ["general"] });
  const tooManyIds = await act(aUser, { action: "read_points", conversations: Array.from({ length: 51 }, () => "C0GENERAL") });
  check("read_points refuses an id that isn't Slack's, and more than 50, reading nothing",
    badId.status === 400 && tooManyIds.status === 400 && infos.length === 5, { badId, tooManyIds });
  res = await act(bUser, { action: "read_points", conversations: ["C0GENERAL"] });
  const beaBefore = { status: res.status, problem: res.body.problem, infos: infos.length };
  slackPeople.set("code-bea", { team: TEAM, user: "U0BEA", email: "bea@joinery.example", verified: true });
  await get(`/callback?code=code-bea&state=${encodeURIComponent(stateIn(await link(bUser)))}`);
  markCodes.set("mark-bea-own", { team: TEAM, user: "U0BEA", scope: MARK_SCOPES.join(",") });
  await get(`/callback?code=mark-bea-own&state=${encodeURIComponent(stateIn((await act(bUser, { action: "mark_link" })).body.link))}`);
  const beaToken = (await markSecrets()).find((k) => k.name === `slack_mark_${b}`)?.v;
  res = await act(bUser, { action: "read_points", conversations: ["C0GENERAL"] });
  check("another person's read_points uses their own token, never this person's: refused before they allow it, and with their own after",
    beaBefore.status === 409 && beaBefore.problem === MARK_OFF && beaBefore.infos === 5 && res.status === 200 && !!beaToken && beaToken !== kept1[0].v
      && infos.length === 6 && infos[5].token === beaToken, { beaBefore, res, infos: infos.slice(5) });
  await act(bUser, { action: "disconnect" });
  res = await act(aUser, { action: "read_points", conversations: ["C0NEVER"] });
  check("read_points gives a conversation the person never opened its last_read of all zeros, as Slack gives it, not null",
    res.status === 200 && JSON.stringify(res.body.points) === JSON.stringify([{ channel: "C0NEVER", last_read: "0000000000.000000" }]), res);
  const badTs = await act(aUser, { action: "mark_read", marks: [{ channel: "C0GENERAL", ts: "yesterday" }] });
  const tooMany = await act(aUser, { action: "mark_read", marks: Array.from({ length: 51 }, () => ({ channel: "C0GENERAL", ts: "1765432100.000100" })) });
  check("mark_read refuses a ts that isn't Slack's, and more than 50 marks, marking nothing",
    badTs.status === 400 && tooMany.status === 400 && marks.length === 0, { badTs, tooMany });
  res = await act(aUser, { action: "mark_read", marks: [{ channel: "C0GENERAL", ts: "1765432100.000100" }, { channel: "DU0ANN", ts: "1765432200.000200" }, { channel: "C0GONE", ts: "1765432100.000100" }] });
  check("mark_read marks each conversation as the person, with their own user token and never the bot's, and names what Slack refused",
    res.status === 200 && res.body.marked.length === 2 && res.body.failed.length === 1 && res.body.failed[0].channel === "C0GONE" && res.body.failed[0].error === "channel_not_found"
      && marks.length === 2 && marks.every((m) => m.token === kept1[0].v) && marks[1].channel === "DU0ANN" && marks[1].ts === "1765432200.000200"
      && !JSON.stringify(res.body).includes(kept1[0].v), { res, marks });
  res = await act(bUser, { action: "mark_read", marks: [{ channel: "C0GENERAL", ts: "1765432300.000100" }] });
  check("another person can't mark with the person's permission", res.status === 409 && res.body.problem === MARK_OFF && marks.length === 2, res);
  res = await act(aUser, { action: "mark_read", marks: [{ channel: "C0GENERAL", ts: "1765432050.000100" }, { channel: "DU0ANN", ts: "1765432200.000200" },
    { channel: "C0NEVER", ts: "1765432050.000100" }, { channel: "C0NONE", ts: "1765432050.000100" }, { channel: "C0OUT", ts: "1765432050.000100" }] });
  const cursorsNow = await act(aUser, { action: "read_points", conversations: ["C0GENERAL", "DU0ANN", "C0NEVER", "C0NONE"] });
  console.log(`  marks at or before the read point: ${JSON.stringify(res.body)}, then ${JSON.stringify(cursorsNow.body.points)}`);
  check("mark_read never moves a read point back: a conversation read that far or past it is in already_read with its read point, one never opened is marked, and one with no read point and one the person hasn't joined are left alone and named",
    res.status === 200 && JSON.stringify(res.body.marked) === JSON.stringify([{ channel: "C0NEVER", ts: "1765432050.000100" }])
      && JSON.stringify(res.body.already_read) === JSON.stringify([{ channel: "C0GENERAL", ts: "1765432050.000100", last_read: "1765432100.000100" }, { channel: "DU0ANN", ts: "1765432200.000200", last_read: "1765432200.000200" }])
      && JSON.stringify(res.body.failed) === JSON.stringify([{ channel: "C0NONE", ts: "1765432050.000100", error: "no_read_point" }, { channel: "C0OUT", ts: "1765432050.000100", error: "not_in_channel" }]) && marks.length === 3
      && JSON.stringify(cursorsNow.body.points.map((x: any) => x.last_read)) === JSON.stringify(["1765432100.000100", "1765432200.000200", "1765432050.000100", null]), { res, cursorsNow, marks });
  res = await act(aUser, { action: "mark_off" });
  check("Stop marking read revokes the token and deletes it",
    res.status === 200 && res.body.removed === true && (await markSecrets()).length === 0 && revoked.includes(kept1[0].v), res);
  const writeOnly = `xoxp-mark-${hex32()}`;
  userTokens.set(writeOnly, { user: "U0ANN", live: true, scope: WRITE.join(",") });
  await sql`select vault.create_secret(${writeOnly}, ${`slack_mark_${a}`}, 'Stand-in')`;
  const marksBefore = marks.length, infosBefore = infos.length;
  const markedOld = await act(aUser, { action: "mark_read", marks: [{ channel: "C0GENERAL", ts: "1765432350.000100" }] });
  const pointsOld = await act(aUser, { action: "read_points", conversations: ["C0GENERAL"] });
  const statusOld = await act(aUser, { action: "status" });
  check("with a token of the four write scopes alone, mark_read marks nothing, it and read_points answer 409 with scopes \"read missing\", and status gives mark_scopes \"read missing\"",
    markedOld.status === 409 && markedOld.body.scopes === "read missing" && markedOld.body.marking === true && markedOld.body.problem === READ_MISSING && marks.length === marksBefore
      && pointsOld.status === 409 && pointsOld.body.scopes === "read missing" && pointsOld.body.marking === true && pointsOld.body.problem === READ_MISSING
      && infos.length === infosBefore && statusOld.body.marking === true && statusOld.body.mark_scopes === "read missing", { markedOld, pointsOld, status: statusOld.body });
  const againLink = await markLink();
  markCodes.set("mark-ann-again", { team: TEAM, user: "U0ANN", scope: MARK_SCOPES.join(",") });
  const againBack = await get(`/callback?code=mark-ann-again&state=${encodeURIComponent(stateIn(againLink))}`);
  const againKept = await markSecrets();
  const statusAgain = await act(aUser, { action: "status" });
  const pointsAgain = await act(aUser, { action: "read_points", conversations: ["C0GENERAL"] });
  check("allowing it again over a token with the write scopes alone keeps the new token in its place, status gives mark_scopes \"all\", and read_points reads with it",
    againBack.status === 200 && againKept.length === 1 && againKept[0].v !== writeOnly && statusAgain.body.mark_scopes === "all"
      && pointsAgain.status === 200 && infos.length === infosBefore + 1 && infos.at(-1)?.token === againKept[0].v, { againBack, againKept: againKept.length, status: statusAgain.body, pointsAgain });
  await act(aUser, { action: "mark_off" });
  const allow = async (code: string) => {
    const l2 = await markLink();
    markCodes.set(code, { team: TEAM, user: "U0ANN", scope: MARK_SCOPES.join(",") });
    await get(`/callback?code=${code}&state=${encodeURIComponent(stateIn(l2))}`);
    return (await markSecrets())[0]?.v as string;
  };
  const second = await allow("mark-ann-2");
  userTokens.get(second)!.live = false;
  res = await act(aUser, { action: "mark_read", marks: [{ channel: "C0GENERAL", ts: "1765432400.000100" }] });
  check("a token Slack no longer takes is deleted, and the person is told to allow it again",
    res.status === 409 && res.body.marking === false && (await markSecrets()).length === 0, res);
  await allow("mark-ann-4");
  res = await act(aUser, { action: "mark_read", marks: [{ channel: "C0GENERAL", ts: "1765432500.000100" }, { channel: "C0REVOKE", ts: "1765432500.000100" }] });
  check("when Slack takes the permission back partway, the person is told which conversations were marked before that",
    res.status === 409 && String(res.body.problem).includes("C0GENERAL was marked read before that") && res.body.marked?.length === 1, res);
  const fifth = await allow("mark-ann-5");
  res = await act(aUser, { action: "mark_read", marks: [{ channel: "C0REALLOWED", ts: "1765432600.000100" }] });
  const kept2 = await markSecrets();
  check("a token Slack refuses is deleted alone: one the person allowed again since stays",
    res.status === 409 && kept2.length === 1 && kept2[0].v !== fifth && userTokens.get(kept2[0].v)?.live === true, { res, kept: kept2.length });
  back = await get(`/callback?error=access_denied&state=${encodeURIComponent(stateIn(await markLink()))}`);
  check("pressing Cancel on Slack's approval tells the person to press Let fabrik mark messages read again, not Connect",
    back.status === 400 && back.text.includes("Let fabrik mark messages read") && !back.text.includes("Connect"), back);
  await sql`update auth.users set email = 'ann-before@joinery.example' where id = ${aUser}::uuid`;
  await sql`update auth.users set email = 'ann@joinery.example' where id = ${bUser}::uuid`;
  back = await get(`/callback?code=code-ann&state=${encodeURIComponent(stateIn(await link(bUser)))}`);
  const movedTo = (await ties()).map((t) => t.actor);
  check("connecting a Slack user to another actor revokes and deletes the first actor's permission to mark read as them",
    back.status === 200 && movedTo.length === 1 && movedTo[0] === b && (await markSecrets()).length === 0 && revoked.includes(kept2[0].v), { back, movedTo });
  await sql`update auth.users set email = 'bea@joinery.example' where id = ${bUser}::uuid`;
  await sql`update auth.users set email = 'Ann@Joinery.example' where id = ${aUser}::uuid`;
  back = await get(`/callback?code=code-ann&state=${encodeURIComponent(stateIn(await link(aUser)))}`);
  const third = await allow("mark-ann-3");
  res = await act(aUser, { action: "disconnect" });
  check("Disconnect revokes and deletes the marking token too", (await markSecrets()).length === 0 && revoked.includes(third), { revoked });
  await sql`select vault.create_secret(${"xoxp-mark-orphan"}, ${`slack_mark_${b}`}, 'Stand-in')`;
  userTokens.set("xoxp-mark-orphan", { user: "U0BEA", live: true, scope: MARK_SCOPES.join(",") });

  res = await act(aUser, { action: "disconnect" });
  res = await event(im("U0ANN", "Still there?"));
  check("Disconnect deletes the person's tie, and their next question gets NOT_CONNECTED",
    (await ties()).length === 0 && posts.length === 1 && posts[0].args.text === NOT_CONNECTED, posts);

  res = await act(admin, { action: "remove_keys" });
  check("remove_keys deletes the five keys, and revokes and deletes each person's marking token",
    res.status === 200 && res.body.marking_removed === 1 && revoked.includes("xoxp-mark-orphan")
      && (await sql`select count(*)::int as n from vault.secrets where name like 'slack_%'`)[0].n === 0, res);
} catch (err) {
  check("the slack step ran to its end", false, String((err as Error)?.stack ?? err));
} finally {
  await sql.end();
  await anthropic.shutdown();
}
console.log(failed ? `${failed} slack check(s) failed` : "every slack check passed");
if (failed) Deno.exit(1);
