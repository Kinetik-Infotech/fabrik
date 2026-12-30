import postgres from "npm:postgres@3.4.9";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "npm:jose@6.2.17";
import { Window } from "npm:happy-dom@20.0.10";

const DB = Deno.env.get("STAND_IN_DB")!;
const BOT = `xoxb-1-2-${crypto.randomUUID().replaceAll("-", "")}`;

let failed = 0;
function check(what: string, ok: boolean, seen?: unknown) {
  console.log(`${ok ? "ok" : "FAIL"} - ${what}${ok ? "" : `: ${JSON.stringify(seen)?.slice(0, 3000)}`}`);
  if (!ok) failed++;
}
const sql = postgres(DB, { max: 4, prepare: false, onnotice() {} });

const { publicKey, privateKey } = await generateKeyPair("ES256");
const jwk = { ...(await exportJWK(publicKey)), kid: "stand-in", alg: "ES256", use: "sig" };
const tokenOf = (user: string) => new SignJWT({ role: "authenticated", aal: "aal1" })
  .setProtectedHeader({ alg: "ES256", kid: "stand-in" }).setSubject(user).setIssuedAt().setExpirationTime("30m").sign(privateKey);

const api = Deno.serve({ port: 0, onListen() {} }, async (req) => {
  const path = new URL(req.url).pathname;
  let claims: { sub?: string; aal?: string };
  try { claims = (await jwtVerify((req.headers.get("Authorization") ?? "").replace(/^Bearer /, ""), publicKey)).payload; }
  catch { return Response.json({ code: "PGRST301", message: "JWT could not be verified" }, { status: 401 }); }
  if (path === "/auth/v1/user") return Response.json({ id: claims.sub });
  const fn = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path)?.[1];
  if (!fn) return Response.json({ message: "Not here" }, { status: 404 });
  const body: Record<string, unknown> = await req.json().catch(() => ({}));
  const procs = await sql`select p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'fabrik' and p.proname = ${fn}`;
  const keys = Object.keys(body);
  const proc = procs.find((p) => keys.every((k) => (p.names ?? []).includes(k)));
  if (!proc) return Response.json({ code: "PGRST202", message: `Could not find the function fabrik.${fn} in the schema cache` }, { status: 404 });
  const cast = (k: string, i: number) => {
    const type = proc.types[proc.names.indexOf(k)] as string, value = `$${i + 1}::text::jsonb`;
    return type === "jsonb" || type === "json" ? `${value}::${type}` : type.endsWith("[]") ? `array(select jsonb_array_elements_text(${value}))::${type}` : `(${value} #>> '{}')::${type}`;
  };
  try {
    const [{ v }] = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: claims.sub, role: "authenticated", aal: claims.aal })}, true)`;
      await tx`set local role authenticated`;
      return await tx.unsafe(`select fabrik.${fn}(${keys.map((k, i) => `${k} => ${cast(k, i)}`).join(", ")}) as v`, keys.map((k) => body[k] == null ? null : JSON.stringify(body[k])));
    });
    return Response.json(v);
  } catch (err) {
    const e = err as { code?: string; message: string };
    return Response.json({ code: e.code, message: e.message, details: null, hint: null }, { status: 400 });
  }
});
Deno.env.set("SUPABASE_URL", `http://127.0.0.1:${api.addr.port}`);
Deno.env.set("SUPABASE_PUBLISHABLE_KEY", "publishable-key");
Deno.env.set("SUPABASE_ANON_KEY", "publishable-key");
Deno.env.set("SUPABASE_JWKS", JSON.stringify({ keys: [jwk] }));
Deno.env.set("SUPABASE_FUNCTION_SLUG", "fabrik-apps");
Deno.env.set("SUPABASE_DB_URL", DB);

type Post = { channel: string; text: string; [k: string]: unknown };
const posts: Post[] = [], slackCalls: { method: string; bot: boolean }[] = [];
const joined = new Set(["C0NEWS", "C0TEAM"]);
let instead: ((method: string) => Response | null) | null = null;
const plainFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("https://slack.com/")) return await plainFetch(input, init);
  const method = url.slice("https://slack.com/api/".length), args = JSON.parse(String(init?.body));
  const bot = new Headers(init?.headers).get("Authorization") === `Bearer ${BOT}`;
  slackCalls.push({ method, bot });
  const other = instead?.(method);
  if (other) return other;
  if (!bot) return Response.json({ ok: false, error: "invalid_auth" });
  if (method === "conversations.open") return Response.json({ ok: true, channel: { id: `D${args.users}` } });
  if (method !== "chat.postMessage") return Response.json({ ok: false, error: "unknown_method" });
  if (args.channel.startsWith("C") && !joined.has(args.channel)) return Response.json({ ok: false, error: "not_in_channel" });
  posts.push(args);
  return Response.json({ ok: true, ts: "1.0" });
}) as typeof fetch;

type Handler = (req: Request) => Promise<Response>;
let handler: Handler | undefined;
const serve = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = (h: Handler) => { handler = h; return { finished: Promise.resolve(), shutdown() {} }; };
await import(new URL("../../setup/functions/fabrik-apps/index.ts", import.meta.url).href);
const { issuePass } = await import(new URL("../../setup/functions/fabrik-apps/connections.ts", import.meta.url).href);
(Deno as unknown as { serve: unknown }).serve = serve;
const connector = handler!;

const logged: string[] = [];
const plainError = console.error;
console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); };

const answers: string[] = [];
let rpcId = 1;
// deno-lint-ignore no-explicit-any
type Answer = { content?: { text: string }[]; structuredContent?: any; _meta?: any; isError?: boolean } | undefined;
// deno-lint-ignore no-explicit-any
async function mcp(token: string, method: string, params: Record<string, unknown> = {}): Promise<any> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params });
  const res = await connector(new Request("http://127.0.0.1/fabrik-apps", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Content-Length": String(new TextEncoder().encode(body).length),
      "X-Forwarded-Host": "abcdefghijklmnopqrst.supabase.co", "X-Forwarded-Proto": "https", Authorization: `Bearer ${token}` },
    body,
  }));
  const text = await res.text();
  answers.push(text);
  const json = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") || text;
  try { return JSON.parse(json).result; } catch { return undefined; }
}
const tool = (token: string, name: string, args: Record<string, unknown> = {}): Promise<Answer> => mcp(token, "tools/call", { name, arguments: args });
const press = (token: string, name: string, args: Record<string, unknown>) => tool(token, "card_call", { card: "alerts", name, arguments: args });
const said = (r: Answer) => r?.isError === true ? r.content?.[0]?.text ?? "" : null;

const until = async (met: () => boolean, what: string, text: () => string) => {
  for (let i = 0; i < 1000 && !met(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!met()) throw new Error(`The card never got to: ${what} (it shows: ${text().slice(0, 900)})`);
};
async function openCard(token: string, args: Record<string, unknown>) {
  // deno-lint-ignore no-explicit-any
  const uri = (((await mcp(token, "tools/list"))?.tools ?? []) as any[]).find((t) => t.name === "show_alerts")?._meta?.ui?.resourceUri;
  const result = await tool(token, "show_alerts", args);
  const resource = (await mcp(token, "resources/read", { uri }))?.contents?.[0];
  const w = new Window({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true } } as never);
  // deno-lint-ignore no-explicit-any
  const host: any = {}, told: any[] = [];
  const send = (m: Record<string, unknown>) => setTimeout(() => w.dispatchEvent(new w.MessageEvent("message", { data: m, source: host }) as never), 0);
  // deno-lint-ignore no-explicit-any
  host.postMessage = async (m: any) => {
    if (m.id === undefined) return;
    let reply: unknown = {};
    if (m.method === "ui/update-model-context") told.push(m.params);
    if (m.method === "ui/initialize") reply = { protocolVersion: "2026-01-26", hostContext: { theme: "dark" } };
    if (m.method === "tools/call") reply = await mcp(token, "tools/call", m.params);
    send({ jsonrpc: "2.0", id: m.id, result: reply });
  };
  Object.defineProperty(w, "parent", { value: host, configurable: true });
  w.document.write(resource.text);
  send({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: args } });
  send({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result });
  // deno-lint-ignore no-explicit-any
  const doc = w.document as any;
  const text = () => (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim();
  const line = () => String(doc.getElementById("fk-said")?.textContent ?? "").trim();
  const click = (selector: string) => doc.querySelector(selector).dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }) as never);
  return { doc, result, told, text, line, click, close: () => w.happyDOM.close() };
}

const ME = { kind: "slack_me", name: "me" };
const NEWS = { kind: "slack_channel", channel: "C0NEWS", channel_name: "claude-news", name: "News" };
type Item = { destination_id: string; name: string; kind: string; channel: string | null };
const places = async (token: string): Promise<Item[]> => (await tool(token, "alert_destinations"))?.structuredContent?.items ?? [];
const approve = async (token: string, place: Record<string, unknown>) => {
  const shown = await tool(token, "show_alerts", place);
  return said(shown) !== null ? shown : await press(token, "alert_destination_save", { ...place, pass: shown?._meta?.pass });
};
const send = (token: string, destination: string, title: string, items?: Record<string, unknown>[]) => tool(token, "send_alert", { destination, title, ...(items ? { items } : {}) });
const sentRows = async () => Number((await sql`select count(*)::int as n from fabrik_private.alert_sent`)[0].n);

try {
  const [ann, bea, cy] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await sql`insert into auth.users(id) values (${ann}), (${bea}), (${cy})`;
  const [{ actor }] = await sql`select fabrik_private.provision_first_administrator(${ann}::uuid, 'Alert test owner') as actor`;
  const [{ reader }] = await sql`select fabrik_private.provision_actor(${actor}::uuid, ${bea}::uuid, 'Alert test reader', 'human', ${actor}::uuid, 'restricted', false) as reader`;
  await sql`select fabrik_private.provision_actor(${actor}::uuid, ${cy}::uuid, 'Alert test second', 'human', null, 'administrator', false)`;
  const [annToken, beaToken, cyToken] = [await tokenOf(ann), await tokenOf(bea), await tokenOf(cy)];
  const notSetUp = await tool(annToken, "show_alerts", ME);
  await sql`select vault.create_secret(${BOT}, 'slack_bot_token', 'x')`;
  const notConnected = await tool(annToken, "show_alerts", ME);
  check("the card says so when Slack isn't set up, and when the person's Slack account isn't connected",
    said(notSetUp)?.startsWith("Slack isn't set up") === true && said(notConnected)?.startsWith("Your Slack account isn't connected") === true && slackCalls.length === 0, { notSetUp, notConnected });
  await sql`insert into fabrik_private.slack_person(team_id, slack_user, actor_id) values ('T0FABRIK', 'U0ANN', ${actor}::uuid), ('T0FABRIK', 'U0BEA', ${reader}::uuid)`;

  const card = await openCard(annToken, ME);
  await until(() => card.text().includes("Your direct message in Slack"), "the place", card.text);
  check("showing the card sends nothing and keeps nothing, and the pass is only in what the card alone reads",
    posts.length === 0 && (await places(annToken)).length === 0 && typeof card.result?._meta?.pass === "string"
      && !JSON.stringify([card.result.content, card.result.structuredContent]).includes(card.result._meta.pass), card.result);
  card.click("#al-approve");
  await until(() => card.told.length > 0, "its report", card.text);
  const mine = await places(annToken);
  check("a press of Approve sends one test message to the person's own direct message, then lists the place",
    posts.length === 1 && posts[0].channel === "DU0ANN" && posts[0].text.startsWith("*Test alert from fabrik*") && posts[0].unfurl_links === false
      && mine.length === 1 && mine[0].kind === "slack_me" && card.told[0].structuredContent.outcome === "done" && card.line().startsWith("Approved"), { posts, mine, told: card.told });
  card.close();

  const away = await approve(annToken, { ...NEWS, channel: "C0AWAY", name: "Away" });
  check("a channel the app isn't in is refused, with how to add the app, and isn't kept",
    said(away)?.startsWith("Add the app to the channel first") === true && (await places(annToken)).length === 1 && posts.length === 1, away);
  const asking = await openCard(annToken, { ...NEWS, channel_name: "general" });
  await until(() => asking.text().includes("C0NEWS"), "the channel", asking.text);
  const [placeSaid, givenSaid, opens] = [asking.doc.getElementById("al-place").textContent, asking.doc.getElementById("al-given").textContent, asking.doc.getElementById("al-open").href];
  check("the card names a channel by its id with a link that opens it, and gives the name only as what Claude says",
    placeSaid === "Slack channel C0NEWS" && givenSaid === "Claude says this is #general. Open it to check." && opens === "https://slack.com/app_redirect?channel=C0NEWS", { placeSaid, givenSaid, opens });
  asking.close();
  const calls = slackCalls.length;
  const shown = await tool(annToken, "show_alerts", NEWS), pass = shown?._meta?.pass;
  const passFor = JSON.parse(atob(String(pass).split(".")[0].replaceAll("-", "+").replaceAll("_", "/"))).c;
  const readers = [await tool(beaToken, "show_alerts", NEWS), await press(beaToken, "alert_destination_save", { ...NEWS, pass: await issuePass(bea, Date.now(), passFor) })];
  const [readerDirect] = await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: bea, role: "authenticated", aal: "aal1" })}, true)`;
    return await tx`select fabrik_private.alert_destination_save('slack_channel', 'C0NEWS', 'News', false) as r`;
  });
  check("a person who isn't an administrator can't approve a channel, on the card or in the database",
    readers.every((r) => said(r)?.startsWith("Only an administrator approves a channel") === true) && readerDirect.r.refused === true
      && (await places(beaToken)).length === 0 && slackCalls.length === calls, { readers, readerDirect });

  const refusals = [
    await press(annToken, "alert_destination_save", NEWS),
    await press(annToken, "alert_destination_save", { ...NEWS, pass: await issuePass(ann, Date.now() - 16 * 60_000, passFor) }),
    await press(annToken, "alert_destination_save", { ...NEWS, channel: "C0TEAM", pass }),
    await press(annToken, "alert_destination_save", { ...NEWS, name: "Other", pass }),
    await press(cyToken, "alert_destination_save", { ...NEWS, pass }),
  ];
  check("with no pass, an expired one, one for another channel or name, or another person's, nothing is kept or sent",
    refusals.every((r) => said(r)?.startsWith("Only a press of Approve") === true) && slackCalls.length === calls && (await places(annToken)).length === 1, refusals);
  const kept = await press(annToken, "alert_destination_save", { ...NEWS, pass }), again = await press(annToken, "alert_destination_save", { ...NEWS, pass });
  check("a second press of the same Approve keeps one place and sends one test message",
    said(kept) === null && said(again) === null && posts.length === 2 && posts[1].channel === "C0NEWS" && (await places(annToken)).length === 2, { kept, again, posts });
  const taken = [await tool(annToken, "show_alerts", { ...NEWS, channel: "C0TEAM", name: "news" }), await tool(annToken, "show_alerts", { ...NEWS, name: "Second name" })];
  check("a name in use, in any case, and a channel already kept under another name are refused",
    said(taken[0])?.startsWith("You already have a destination named") === true && said(taken[1])?.startsWith("Your alerts already go there") === true, taken);

  posts.length = 0;
  const item = { title: "A & B", link: "https://example.com/a?x=1&y=2|z", text: "Hello <!channel> <https://bad.example|safe>" };
  const sent = await send(annToken, "news", "Two <new>\nthings", [item, { title: "Second" }]);
  check("an alert's text can't mention anyone or hide a link: it arrives as plain characters, and an item's own link works",
    sent?.structuredContent?.outcome === "sent" && posts.length === 1 && posts[0].channel === "C0NEWS"
      && posts[0].text === "*Two &lt;new&gt; things*\n\n• <https://example.com/a?x=1&amp;y=2%7Cz|A &amp; B>\nHello &lt;!channel&gt; &lt;https://bad.example|safe&gt;\n\n• Second", { sent, posts });
  const before = await sentRows();
  const bad = [
    await send(annToken, "me", "Links", [{ title: "Plain", link: "http://example.com" }]),
    await send(annToken, "me", "Links", [{ title: "Script", link: "javascript:alert(1)" }]),
    await send(annToken, "me", "Long", [{ title: "a", text: "x".repeat(2000) }, { title: "b", text: "x".repeat(1000) }]),
    await send(annToken, "me", "Many", Array.from({ length: 21 }, (_, i) => ({ title: `Item ${i}` }))),
  ];
  check("a link that isn't https, over 3,000 characters and over 20 items are refused before anything is sent",
    bad.every((r) => r?.isError === true) && posts.length === 1 && await sentRows() === before, bad);

  posts.length = 0;
  const twice = await Promise.all([send(annToken, "me", "Same alert"), send(annToken, "me", "Same alert")]);
  check("the same alert sent twice at once reaches Slack once, and the other call says it was already sent",
    posts.length === 1 && twice.map((r) => r?.structuredContent?.outcome).sort().join() === "already sent,sent", { twice, posts });
  await sql`update fabrik_private.alert_sent set at = at - interval '61 minutes'`;
  await send(annToken, "me", "Same alert");
  check("an hour later the same alert goes again", posts.length === 2, posts);

  posts.length = 0;
  instead = (method) => method === "chat.postMessage" ? Response.json({ ok: false, error: "is_archived" }) : null;
  const archived = await send(annToken, "me", "Tried again");
  instead = null;
  const retried = await send(annToken, "me", "Tried again");
  check("an alert Slack refused says why, and may be sent again",
    said(archived) === "That channel is archived in Slack." && retried?.structuredContent?.outcome === "sent" && posts.length === 1, { archived, retried });
  instead = (method) => {
    if (method === "chat.postMessage") throw new TypeError("connection reset");
    return null;
  };
  const unsure = await send(annToken, "me", "Lost answer");
  instead = null;
  const afterUnsure = await send(annToken, "me", "Lost answer");
  const uncertain = (r: Answer) => said(r)?.includes("may or may not have arrived") === true;
  check("an alert Slack never answered for is said to be uncertain each time, and isn't sent again within the hour",
    uncertain(unsure) && uncertain(afterUnsure) && posts.length === 1, { unsure, afterUnsure });
  const slackErrors: Answer[] = [];
  for (const error of ["internal_error", "fatal_error"]) {
    instead = (method) => method === "chat.postMessage" ? Response.json({ ok: false, error }) : null;
    slackErrors.push(await send(annToken, "me", `Slack ${error}`));
    instead = null;
    slackErrors.push(await send(annToken, "me", `Slack ${error}`));
  }
  check("an alert Slack answered with its own error is said to be uncertain, and isn't sent again within the hour",
    slackErrors.every(uncertain) && posts.length === 1, slackErrors);
  await send(annToken, "me", "Cut short");
  await sql`update fabrik_private.alert_sent set state = 'sending', at = now() - interval '2 minutes' where alert_id = (select alert_id from fabrik_private.alert_sent order by at desc limit 1)`;
  const cutShort = await send(annToken, "me", "Cut short");
  check("an alert whose run ended before Slack's answer was kept is said to be uncertain", uncertain(cutShort) && posts.length === 2, { cutShort, posts });

  posts.length = 0;
  const team = await approve(annToken, { ...NEWS, channel: "C0TEAM", name: "Team" });
  const many: Answer[] = [];
  for (let i = 1; i <= 31; i++) many.push(await send(annToken, "Team", `Alert ${i}`));
  check("30 alerts go to one place in 24 hours, and the 31st is refused with the limit",
    said(team) === null && posts.length === 31 && many.slice(0, 30).every((r) => r?.structuredContent?.outcome === "sent") && said(many[30])?.includes("limit") === true, { posts: posts.length, last: many[30] });

  const [{ news }] = await sql`select destination_id as news from fabrik_private.alert_destination where name = 'News'`;
  await sql`insert into fabrik_private.alert_sent(destination_id, sha256, at, state) select ${news}::uuid, repeat('0', 64), now() - interval '31 days', 'sent' from generate_series(1, 250)`;
  await send(annToken, "News", "After a month");
  const [{ old }] = await sql`select count(*)::int as old from fabrik_private.alert_sent where at < now() - interval '30 days'`;
  check("each send clears at most 100 rows older than 30 days", old === 150, old);

  posts.length = 0;
  const beaMe = await approve(beaToken, ME);
  const others = await send(cyToken, "News", "Not mine");
  const removeOther = await press(cyToken, "alert_destination_remove", { destination_id: news });
  check("another person's place is refused, to send to and to remove",
    said(beaMe) === null && said(others)?.startsWith("You have approved no destination") === true && said(removeOther) === "You have no destination with that id."
      && posts.length === 1 && posts[0].channel === "DU0BEA", { beaMe, others, removeOther, posts });

  const list = await openCard(annToken, {});
  await until(() => list.doc.querySelectorAll("[data-remove]").length === 3, "three places", list.text);
  const names = [...list.doc.querySelectorAll("#al-list b")].map((b: { textContent: string }) => b.textContent);
  const rowsOfNews = async () => Number((await sql`select count(*)::int as n from fabrik_private.alert_sent where destination_id = ${news}::uuid`)[0].n);
  const rowsBefore = await rowsOfNews();
  list.click(`[data-remove="${names.indexOf("News")}"]`);
  await until(() => list.told.length > 0, "its report", list.text);
  const removed = await send(annToken, "News", "After removal");
  check("Remove on the card takes the place off the list, and an alert there is refused",
    list.line() === "Removed News" && (await places(annToken)).map((p) => p.name).join() === "me,Team"
      && said(removed)?.startsWith("You have approved no destination") === true && posts.length === 1, { line: list.line(), removed });
  check("Remove deletes what fabrik kept of the alerts to that place", rowsBefore > 0 && await rowsOfNews() === 0, rowsBefore);
  list.close();

  posts.length = 0;
  await approve(cyToken, { ...NEWS, name: "Cy news" });
  await sql.begin(async (tx) => {
    await tx`select set_config('fabrik.provisioning_actor', ${actor}, true)`;
    await tx`update fabrik.actor set authority_class = 'restricted' where auth_user_id = ${cy}::uuid`;
  });
  const demoted = await send(cyToken, "Cy news", "No longer an administrator");
  check("a person who is no longer an administrator sends nothing to a channel they approved",
    said(demoted) === "Only an administrator sends alerts to a channel." && posts.length === 1, { demoted, posts });

  await sql`delete from fabrik_private.slack_person where actor_id = ${reader}::uuid`;
  const disconnected = await send(beaToken, "me", "Disconnected");
  await sql`insert into fabrik_private.slack_person(team_id, slack_user, actor_id) values ('T0FABRIK', 'U0BEA', ${reader}::uuid)`;
  await sql.begin(async (tx) => {
    await tx`select set_config('fabrik.provisioning_actor', ${actor}, true)`;
    await tx`update fabrik.actor set enabled = false where actor_id = ${reader}::uuid`;
  });
  const disabled = await send(beaToken, "me", "Disabled");
  check("a person who disconnected Slack, and a disabled person, send nothing",
    said(disconnected)?.startsWith("Your Slack account isn't connected") === true && disabled?.structuredContent?.outcome === undefined && posts.length === 1, { disconnected, disabled });

  const columns = (await sql`select column_name from information_schema.columns where table_schema = 'fabrik_private' and table_name = 'alert_sent'`).map((r) => r.column_name).sort().join();
  check("fabrik keeps a fingerprint, a time and an outcome for each alert, and no column for its text", columns === "alert_id,at,destination_id,problem,sha256,state", columns);
} catch (err) {
  console.log("FAIL - the run stopped", err);
  failed++;
} finally {
  await sql.end();
  await api.shutdown();
}
console.error = plainError;
check("every call to Slack uses the app's token, and no answer or log line holds it",
  slackCalls.length > 0 && slackCalls.every((c) => c.bot) && ![...answers, ...logged].some((a) => a.includes(BOT)), logged);
Deno.exit(failed ? 1 : 0);
