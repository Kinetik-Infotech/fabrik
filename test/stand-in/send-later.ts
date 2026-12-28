import postgres from "npm:postgres@3.4.9";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from "npm:jose@6.2.17";
import { Window } from "npm:happy-dom@20.0.10";
import { type Folder, startFakeImap } from "./fake-imap.ts";
import { startFakeSmtp } from "./fake-smtp.ts";
import { ACCOUNT, COMPANY, PAGE, startFakeWindsor, THREADS } from "./fake-windsor.ts";

const DB = Deno.env.get("STAND_IN_DB")!;
const CERTS = Deno.env.get("STAND_IN_CERTS")!;
const JOBS = "send-later-jobs-secret";
const USER = "harbour@example.com", PASSWORD = `pw-${crypto.randomUUID()}`;
const read = (p: string) => Deno.readTextFileSync(`${CERTS}/${p}`);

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

const SERVICE = `service-${crypto.randomUUID()}`;
const stored = new Map<string, string>(), links = new Map<string, { path: string; seconds: number }>();
const api = Deno.serve({ port: 0, onListen() {} }, async (req) => {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  const path = new URL(req.url).pathname;
  const signing = /^\/storage\/v1\/object\/sign\/(.+)$/.exec(path)?.[1];
  if (signing && req.method === "GET") {
    const link = links.get(new URL(req.url).searchParams.get("token") ?? "");
    return link?.path === decodeURIComponent(signing) ? new Response(stored.get(link.path)) : Response.json({ message: "Invalid signature" }, { status: 400 });
  }
  if (signing) {
    if (token !== SERVICE) return Response.json({ message: "Unauthorized" }, { status: 403 });
    const made = `link.${crypto.randomUUID()}`;
    links.set(made, { path: decodeURIComponent(signing), seconds: (await req.json()).expiresIn });
    return Response.json({ signedURL: `/object/sign/${signing}?token=${made}` });
  }
  let claims: { sub?: string; aal?: string };
  try { claims = (await jwtVerify(token, publicKey)).payload; }
  catch { return Response.json({ code: "PGRST301", message: "JWT could not be verified" }, { status: 401 }); }
  if (path === "/auth/v1/user") return Response.json({ id: claims.sub });
  const fn = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path)?.[1];
  if (!fn) return Response.json({ message: "Not here" }, { status: 404 });
  const body: Record<string, unknown> = await req.json().catch(() => ({}));
  const procs = await sql`select p.proargnames as names, array(select format_type(t, null) from unnest(p.proargtypes) t) as types
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'fabrik' and p.proname = ${fn}`;
  const proc = procs.find((p) => Object.keys(body).every((k) => (p.names ?? []).includes(k)));
  if (!proc) return Response.json({ code: "PGRST202", message: `Could not find the function fabrik.${fn} in the schema cache` }, { status: 404 });
  const keys = Object.keys(body);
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
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", SERVICE);
Deno.env.set("SUPABASE_JWKS", JSON.stringify({ keys: [jwk] }));
Deno.env.set("SUPABASE_FUNCTION_SLUG", "fabrik-apps");
Deno.env.set("SUPABASE_DB_URL", DB);
Deno.env.set("FABRIK_MAIL_LOOPBACK", "allow");

type Handler = (req: Request) => Promise<Response>;
let handler: Handler | undefined;
const serve = Deno.serve;
(Deno as unknown as { serve: unknown }).serve = (h: Handler) => { handler = h; return { finished: Promise.resolve(), shutdown() {} }; };
await import(new URL("../../setup/functions/fabrik-apps/index.ts", import.meta.url).href);
const connector = handler!;
const sender = await import(new URL("../../setup/functions/send-later/index.ts", import.meta.url).href);
(Deno as unknown as { serve: unknown }).serve = serve;
const windsorModule = await import(new URL("../../setup/functions/_shared/windsor.ts", import.meta.url).href);
const windsor = startFakeWindsor();
windsorModule.seam.fetch = (url: string, init: RequestInit) => windsor.serves(url) ? windsor.answer(url, init) : fetch(url, init);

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
const press = (token: string, card: string, name: string, args: Record<string, unknown>) => tool(token, "card_call", { card, name, arguments: args });
const v = (r: Answer) => r?.structuredContent;
const said = (r: Answer) => r?.isError === true ? r.content?.[0]?.text ?? "" : null;

const until = async (met: () => boolean, what: string, text: () => string) => {
  for (let i = 0; i < 1000 && !met(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!met()) throw new Error(`The card never got to: ${what} (it shows: ${text().slice(0, 900)})`);
};
async function openCard(token: string, show: string, args: Record<string, unknown>) {
  // deno-lint-ignore no-explicit-any
  const uri = (((await mcp(token, "tools/list"))?.tools ?? []) as any[]).find((t) => t.name === show)?._meta?.ui?.resourceUri;
  const result = await tool(token, show, args);
  const resource = (await mcp(token, "resources/read", { uri }))?.contents?.[0];
  const w = new Window({ settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true } } as never);
  // deno-lint-ignore no-explicit-any
  const host: any = {}, told: any[] = [], called: string[] = [];
  const send = (m: Record<string, unknown>) => setTimeout(() => w.dispatchEvent(new w.MessageEvent("message", { data: m, source: host }) as never), 0);
  // deno-lint-ignore no-explicit-any
  host.postMessage = async (m: any) => {
    if (m.id === undefined) return;
    let reply: unknown = {};
    if (m.method === "ui/update-model-context") told.push(m.params);
    if (m.method === "ui/initialize") reply = { protocolVersion: "2026-01-26", hostContext: { theme: "dark" } };
    if (m.method === "tools/call") {
      if (m.params.name === "card_call") called.push(m.params.arguments?.name);
      reply = await mcp(token, "tools/call", m.params);
    }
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
  return { doc, result, told, called, text, line, click, close: () => w.happyDOM.close() };
}

const SENT: Folder = { name: "Sent", specialUse: "\\Sent", uidValidity: 52, messages: [] };
const imap = startFakeImap({ cert: read("cert.pem"), key: read("key.pem"), user: USER, password: PASSWORD, folders: [{ name: "INBOX", uidValidity: 51, messages: [] }, SENT] });
let onData: () => void | "drop" | "reject" = () => {};
const smtp = await startFakeSmtp({ cert: read("cert.pem"), key: read("key.pem"), user: USER, password: PASSWORD, onData: () => onData(), refuses: (a) => a === "gone@example.com" });

const ZONE = "Europe/London";
const local = (ms: number) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const EMAIL = (subject: string, more: Record<string, unknown> = {}) => ({ mailbox: "harbour", to: ["Ann Lee <ann@example.com>"], cc: ["bob@example.com"], bcc: ["carol@example.com"],
  subject, body: "Hello Ann,\n\nThe tide table is ready.", at: local(Date.now() + 5 * MINUTE), zone: ZONE, ...more });
const rowOf = async (subject: string) => (await sql`select *, content ->> 'subject' as subject from fabrik_private.send_later where content ->> 'subject' = ${subject} order by approved_at nulls last, run_at`);
const rows = async () => Number((await sql`select count(*)::int as n from fabrik_private.send_later`)[0].n);
const due = (id: string, ago = "1 second") => sql`update fabrik_private.send_later set run_at = now() - ${ago}::text::interval where send_id = ${id}::uuid`;
const dispatch = async () => (await sql`select fabrik_private.send_later_dispatch() as r`)[0].r;
const calls = async () => await sql`select url, headers from net.calls where url like '%/send-later'`;
const run = async (secret = JOBS) => {
  const res = await sender.serve(new Request("http://stand-in/send-later", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}" }), sql);
  return { status: res.status, body: await res.json() };
};
const approve = async (token: string, email: Record<string, unknown>) => {
  const shown = await tool(token, "show_send_later", email);
  const saved = await press(token, "send-later", "send_later_save", { ...email, pass: shown?._meta?.pass });
  if (said(shown) !== null || said(saved) !== null) throw new Error(`${email.subject} was not approved: ${said(shown) ?? said(saved)}`);
  return String(v(saved).send_id);
};
const taskOf = async (id: string) => (await sql`select v.title, v.payload ->> 'description' as description, v.payload ->> 'assignee_actor_id' as assignee
  from fabrik_private.send_later s join fabrik.record_version v on v.record_id = s.task_id where s.send_id = ${id}::uuid`)[0];

try {
  const [owner, bea, reader] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await sql`insert into auth.users(id) values (${owner}), (${bea}), (${reader})`;
  const [{ actor }] = await sql`select fabrik_private.provision_first_administrator(${owner}::uuid, 'Send test owner') as actor`;
  const [{ second }] = await sql`select fabrik_private.provision_actor(${actor}::uuid, ${bea}::uuid, 'Send test second', 'human', null, 'administrator', false) as second`;
  await sql`select fabrik_private.provision_actor(${actor}::uuid, ${reader}::uuid, 'Send test reader', 'human', ${actor}::uuid, 'restricted', false)`;
  await sql`insert into fabrik.scope(code, display_name, description, created_by)
    select 'administration', 'Administration', 'The setup record and each access record. Read only by administrators.', ${actor}::uuid
    where not exists(select 1 from fabrik.scope s where s.code = 'administration')`;
  await sql`select vault.create_secret(${JOBS}, 'fabrik_jobs_secret', 'x')`;
  await sql`select vault.create_secret('https://stand-in.supabase.co', 'file_search_project_url', 'x')`;
  const [ownerToken, beaToken, readerToken] = [await tokenOf(owner), await tokenOf(bea), await tokenOf(reader)];
  const setup = await press(ownerToken, "mail-setup", "mail_setup_save", { name: "harbour", host: "localhost", port: imap.port, username: USER, password: PASSWORD, address: USER,
    smtp_host: "localhost", smtp_port: smtp.port, signature: "Harbour Office\nQuay Street" });
  if (said(setup) !== null) throw new Error(`The mailbox was not set up: ${said(setup)}`);

  const first = EMAIL("Tide table", { at: local(Date.now() + 3 * MINUTE) });
  const card = await openCard(ownerToken, "show_send_later", first);
  await until(() => card.text().includes("Tide table"), "the email", card.text);
  const cardText = card.text(), wholeText = card.doc.getElementById("sl-text").textContent;
  check("the card shows the From address, every recipient, the subject, the time in the person's zone and the whole text with its signature",
    ["From" + USER, "Ann Lee <ann@example.com>", "bob@example.com", "carol@example.com", "Tide table", `(${ZONE})`, first.at.slice(11)].every((x) => cardText.includes(x))
      && wholeText === "Hello Ann,\n\nThe tide table is ready.\n\n-- \nHarbour Office\nQuay Street\n", { cardText, wholeText });
  check("showing the card schedules nothing, and the pass is only in what the card alone reads",
    await rows() === 0 && typeof card.result?._meta?.pass === "string" && !JSON.stringify([card.result.content, card.result.structuredContent]).includes(card.result._meta.pass), card.result);
  card.click("#sl-approve");
  await until(() => card.line().includes("Approved for"), "Approved for", card.line);
  await until(() => card.told.length > 0, "its report", card.text);
  const [tide] = await rowOf("Tide table");
  check("a press of Approve saves one waiting row for the person, and the card reports it",
    await rows() === 1 && tide.state === "waiting" && tide.approved_by === actor && card.told[0].structuredContent.outcome === "done" && card.told[0].structuredContent.send_id === tide.send_id,
    { tide, told: card.told });
  card.close();
  const early = { dispatched: await dispatch(), calls: (await calls()).length, ran: await run(), sent: smtp.sent.length };
  check("before its time the schedule calls nothing and the hosted function sends nothing",
    early.dispatched.called === false && early.calls === 0 && early.ran.status === 200 && early.ran.body.sent === 0 && early.sent === 0, early);
  await due(tide.send_id);
  const atTime = { dispatched: await dispatch(), calls: await calls() };
  check("at its time the schedule calls the hosted function once, with the jobs secret",
    atTime.dispatched.called === true && atTime.calls.length === 1 && atTime.calls[0].url === "https://stand-in.supabase.co/functions/v1/send-later"
      && atTime.calls[0].headers.Authorization === `Bearer ${JOBS}`, atTime);
  const wrongCaller = await run("not-the-secret");
  check("the hosted function refuses a caller without the jobs secret, and sends nothing", wrongCaller.status === 401 && smtp.sent.length === 0, wrongCaller);
  const went = await run();
  const [tideSent] = await rowOf("Tide table");
  const mail = smtp.sent[0];
  check("the run sends one message to every recipient, with the signature and no Bcc header, files a copy in Sent and marks the row sent",
    went.body.sent === 1 && smtp.sent.length === 1 && mail.from === USER && mail.to.join() === "ann@example.com,bob@example.com,carol@example.com"
      && !/^bcc:/im.test(mail.data) && mail.data.includes("Harbour Office") && SENT.messages.length === 1 && (SENT.messages[0].raw ?? "").includes("Subject: Tide table")
      && tideSent.state === "sent" && tideSent.outcome === "sent" && tideSent.task_id === null, { went, mail, copies: SENT.messages.length, tideSent });
  await run();
  check("another run sends it no second time", smtp.sent.length === 1, smtp.sent.length);

  const strict = await approve(ownerToken, EMAIL("Second factor on"));
  await due(strict);
  await sql`update fabrik_private.sign_in_setting set second_factor = 'administrators'`;
  const strictRun = await run();
  await sql`update fabrik_private.sign_in_setting set second_factor = 'off'`;
  const [strictRow] = await rowOf("Second factor on");
  check("an email still goes when administrators need a second factor to sign in", strictRun.body.sent === 1 && strictRow.outcome === "sent", { strictRun, strictRow });

  const once = await approve(ownerToken, EMAIL("Run twice"));
  await due(once);
  const both = await Promise.all([run(), run()]);
  check("two runs at once send one message", smtp.sent.filter((m) => m.data.includes("Subject: Run twice")).length === 1 && both[0].body.sent + both[1].body.sent === 1, both);

  const before = await rows();
  const plain = EMAIL("Refused"), shown = await tool(ownerToken, "show_send_later", plain), pass = shown?._meta?.pass;
  const save = (args: Record<string, unknown>, token = ownerToken) => press(token, "send-later", "send_later_save", args);
  const now = Date.now;
  Date.now = () => now() + 16 * MINUTE;
  const expired = await save({ ...plain, at: plain.at, pass });
  Date.now = now;
  const refusals: Record<string, string | null> = {
    none: said(await save(plain)), expired: said(expired), text: said(await save({ ...plain, body: "Another text", pass })), subject: said(await save({ ...plain, subject: "Another", pass })),
    recipient: said(await save({ ...plain, to: ["eve@example.com"], pass })), time: said(await save({ ...plain, at: local(Date.now() + 9 * MINUTE), pass })),
    repeat: said(await save({ ...plain, repeat: "daily", pass })), person: said(await save({ ...plain, pass }, beaToken)),
  };
  check("saving with no pass, an expired pass, or a pass for another text, subject, recipient, time, repeat or person is refused, and no row is saved",
    Object.values(refusals).every((x) => x?.startsWith("Only a press of Approve, within 15 minutes, on the card that shows this email schedules it.")) && await rows() === before, refusals);
  const direct = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/fabrik_send_later`, { method: "POST", headers: { Authorization: `Bearer ${ownerToken}`, "Content-Profile": "fabrik" },
    body: JSON.stringify({ p_content: { kind: "email" }, p_run_at: new Date(Date.now() + 5 * MINUTE).toISOString() }) });
  const directSaid = await direct.json();
  check("an administrator's own call to the database function is refused, so only the card schedules", direct.status === 400 && directSaid.code === "42501" && await rows() === before, directSaid);
  const times = {
    soon: said(await tool(ownerToken, "show_send_later", EMAIL("Soon", { at: local(Date.now() + MINUTE) }))), past: said(await tool(ownerToken, "show_send_later", EMAIL("Past", { at: local(Date.now() - DAY) }))),
    far: said(await tool(ownerToken, "show_send_later", EMAIL("Far", { at: local(Date.now() + 61 * DAY) }))), zone: said(await tool(ownerToken, "show_send_later", EMAIL("Zone", { zone: "Nowhere/Here" }))),
    nobody: said(await tool(ownerToken, "show_send_later", EMAIL("Nobody", { to: [], cc: [], bcc: [] }))), reader: said(await tool(readerToken, "show_send_later", EMAIL("Reader"))),
  };
  check("a time under 2 minutes ahead, past, or over 60 days ahead, an unknown zone, no recipient and a person who is no administrator are refused",
    times.soon?.includes("at least 2 minutes") === true && times.past?.includes("has passed") === true && times.far?.includes("at most 60 days") === true && times.zone?.includes("time zone") === true
      && times.nobody?.includes("at least one recipient") === true && times.reader?.includes("Only an administrator") === true, times);
  const twice = { ...plain, pass }, one = await save(twice), two = await save(twice);
  check("pressing Approve twice keeps one row", v(one)?.send_id === v(two)?.send_id && await rows() === before + 1, { one, two });
  const changed = EMAIL("Refused, changed", { replaces: v(one).send_id });
  await approve(ownerToken, changed);
  const [old] = await rowOf("Refused"), [newer] = await rowOf("Refused, changed");
  check("a changed email is approved on a card of its own, and the earlier row is cancelled", old.state === "cancelled" && old.outcome === "replaced" && newer.state === "waiting", { old, newer });

  const beas = await approve(beaToken, EMAIL("From the second administrator"));
  const others = v(await tool(ownerToken, "send_later_list"));
  const notHers = said(await press(ownerToken, "home", "send_later_cancel", { send_id: beas }));
  check("a person lists and cancels only their own", !JSON.stringify(others).includes("From the second administrator") && notHers === "You have nothing waiting to go with that id", { others, notHers });
  await sql.begin(async (tx) => {
    await tx`select set_config('fabrik.provisioning_actor', ${actor}, true)`;
    await tx`update fabrik.actor set enabled = false where actor_id = ${second}::uuid`;
  });
  await due(beas);
  let sentBefore = smtp.sent.length;
  await run();
  const [off] = await rowOf("From the second administrator");
  check("an email whose approver was turned off is not sent, and its row says why",
    smtp.sent.length === sentBefore && off.state === "failed" && off.problem === "The person who approved it is no longer an enabled administrator.", off);

  const broken = await approve(ownerToken, EMAIL("Broken connection"));
  await due(broken);
  onData = () => "drop";
  sentBefore = smtp.sent.length;
  const cut = await run();
  onData = () => {};
  const again = await run();
  const cutTask = await taskOf(broken), [cutRow] = await rowOf("Broken connection");
  check("a connection broken while the server took the message is not sent again, and the task names the mailbox, subject and time and says to check Sent first",
    cut.body.uncertain === 1 && again.body.sent === 0 && smtp.sent.length === sentBefore + 1 && cutRow.state === "failed" && cutRow.outcome === "uncertain" && cutTask.assignee === actor
      && cutTask.title === "Email may not have gone: Broken connection" && cutTask.description.includes('"Broken connection" from the mailbox harbour was approved for ')
      && cutTask.description.includes("Check Sent first"), { cut, again, cutRow, cutTask });

  const turned = await approve(ownerToken, EMAIL("Refused by the server"));
  await due(turned);
  onData = () => "reject";
  await run();
  onData = () => {};
  const turnedTask = await taskOf(turned);
  check("an email the server refused is failed once, and its task says Sent need not be checked",
    turnedTask.title === "Email not sent: Refused by the server" && turnedTask.description.includes("You need not check Sent first."), turnedTask);
  const partly = await approve(ownerToken, EMAIL("One address gone", { cc: ["gone@example.com"] }));
  await due(partly);
  await run();
  const partlyTask = await taskOf(partly), [partlyRow] = await rowOf("One address gone");
  check("an email the server took for some recipients is sent, and its task names the address refused",
    partlyRow.state === "sent" && partlyRow.outcome === "partly" && partlyTask.title === "Email not sent to everyone: One address gone" && partlyTask.description.includes("gone@example.com"), { partlyRow, partlyTask });
  const moved = await approve(ownerToken, EMAIL("From another address"));
  await due(moved);
  await sql`update fabrik_private.mailbox set address = 'quay@example.com' where name = 'harbour'`;
  sentBefore = smtp.sent.length;
  await run();
  await sql`update fabrik_private.mailbox set address = ${USER} where name = 'harbour'`;
  const [movedRow] = await rowOf("From another address");
  check("an email whose From address changed after it was approved is not sent", smtp.sent.length === sentBefore && movedRow.problem === `The mailbox harbour no longer sends from ${USER}.`, movedRow);

  const late = await approve(ownerToken, EMAIL("Late"));
  const stopped = await approve(ownerToken, EMAIL("Stopped"));
  await due(late, "61 minutes");
  await sql`update fabrik_private.send_later set state = 'sending', run_at = now() - interval '11 minutes', started_at = now() - interval '11 minutes' where send_id = ${stopped}::uuid`;
  sentBefore = smtp.sent.length;
  const swept = await dispatch(), sweptAgain = await dispatch();
  await run();
  const [lateRow] = await rowOf("Late"), stoppedTask = await taskOf(stopped);
  const home = v(await press(ownerToken, "home", "home_state", {}));
  // deno-lint-ignore no-explicit-any
  const lateTasks = home.rows.filter((r: any) => r.title === "Email not sent: Late");
  check("an email whose hosted function stopped for 61 minutes is not sent, and one task is on the approver's home card",
    swept.late === 1 && sweptAgain.late === 0 && smtp.sent.length === sentBefore && lateRow.state === "failed" && lateRow.outcome === "late" && lateTasks.length === 1, { swept, sweptAgain, lateRow, lateTasks });
  check("an email left sending for 10 minutes is failed, never sent again, and its task says to check Sent first",
    swept.stopped === 1 && sweptAgain.stopped === 0 && stoppedTask.description.includes("Check Sent first"), { swept, stoppedTask });

  const weekly = await approve(ownerToken, EMAIL("Weekly note", { repeat: "weekly" }));
  await due(weekly);
  const [{ run_at: ranAt }] = await rowOf("Weekly note");
  await run();
  const [, next] = await rowOf("Weekly note");
  check("after a weekly email goes, next week's waits for approval",
    next?.state === "to_approve" && next.approved_at === null && next.run_at.getTime() - ranAt.getTime() === 7 * DAY, next);
  const homeCard = await openCard(ownerToken, "show_home", {});
  await until(() => homeCard.text().includes("Weekly note"), "Waiting to go", homeCard.text);
  const goingText = homeCard.text();
  check("the home card lists what waits to go, with Approve on next week's only",
    goingText.includes("Waiting to go") && goingText.includes("Not approved yet") && homeCard.doc.querySelectorAll("[data-approve]").length === 1
      && homeCard.doc.querySelectorAll("[data-cancel]").length === 2, goingText);
  await due(next.send_id);
  sentBefore = smtp.sent.length;
  await dispatch(); await run();
  check("next week's is not sent without approval", smtp.sent.length === sentBefore && (await rowOf("Weekly note"))[1].state === "to_approve", await rowOf("Weekly note"));
  await sql`update fabrik_private.send_later set run_at = date_trunc('minute', now()) + interval '10 minutes' where send_id = ${next.send_id}::uuid`;
  const forCard = await press(ownerToken, "home", "send_later_open", { send_id: next.send_id });
  check("the pass for a repeat is only in what the home card alone reads",
    typeof forCard?._meta?.pass === "string" && !JSON.stringify([forCard.content, forCard.structuredContent]).includes(forCard._meta.pass), forCard);
  homeCard.click("[data-approve]");
  await until(() => !!homeCard.doc.querySelector('[data-act="approve-send"]'), "the email to approve", homeCard.text);
  const opened = homeCard.text();
  homeCard.click('[data-act="approve-send"]');
  await until(() => homeCard.text().includes("Approved: Weekly note"), "Approved", homeCard.text);
  const weeklies = await rowOf("Weekly note"), waitingOne = weeklies.find((r) => r.state === "waiting");
  check("Approve on the home card shows the whole email, then makes next week's one waiting row",
    opened.includes("The tide table is ready.") && opened.includes("carol@example.com") && weeklies.filter((r) => r.state === "waiting").length === 1
      && weeklies.some((r) => r.send_id === next.send_id && r.state === "cancelled"), { opened, weeklies });
  await until(() => homeCard.doc.querySelectorAll("[data-approve]").length === 0, "no Approve left", homeCard.text);
  homeCard.click(`[data-cancel="${waitingOne!.send_id}"]`);
  await until(() => !!homeCard.doc.querySelector('[data-act="cancel-send"]'), "Cancel's question", homeCard.text);
  homeCard.click('[data-act="cancel-send"]');
  await until(() => homeCard.text().includes("Cancelled: Weekly note"), "Cancelled", homeCard.text);
  homeCard.close();
  check("Cancel on the home card cancels it, and nothing of it waits", (await rowOf("Weekly note")).every((r) => !["waiting", "to_approve"].includes(r.state)), await rowOf("Weekly note"));

  const [{ hours }] = await sql`
    with made as (insert into fabrik_private.send_later(kind, approved_by, approved_at, run_at, repeat, content, content_sha256, state)
      select 'email', ${actor}::uuid, now(), timestamptz '2026-10-20 08:00Z', 'weekly', c, fabrik_private.send_later_sha256(c), 'sending'
      from (select jsonb_build_object('kind', 'email', 'subject', 'Clocks', 'zone', 'Europe/London') as c) x returning send_id)
    select (select send_id from made) as hours`;
  await sql`select fabrik_private.send_later_finish(${hours}::uuid, 'sent')`;
  const [{ hour }] = await sql`select to_char(run_at at time zone 'Europe/London', 'HH24:MI') as hour from fabrik_private.send_later where content ->> 'subject' = 'Clocks' and state = 'to_approve'`;
  check("a repeating email keeps its local time after the clocks change", hour === "09:00", hour);

  await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: owner, role: "authenticated", aal: "aal1" })}, true)`;
    await tx`set local role authenticated`;
    await tx`select fabrik.fabrik_add_scope('studio', 'Studio', 'Pictures and films for the harbour', 'Made for the posts')`;
  });
  const put = async (path: string, text: string) => {
    stored.set(`studio/${path}`, text);
    const [had] = await sql`update storage.objects set version = ${crypto.randomUUID()}, updated_at = now() where bucket_id = 'studio' and name = ${path} returning id`;
    if (!had) await sql`insert into storage.objects(bucket_id, name, owner_id, version, metadata) values ('studio', ${path}, ${owner}, ${crypto.randomUUID()}, ${sql.json({ size: text.length, eTag: "made-up" })})`;
  };
  await put("reels/quay tour.mp4", "made-up film");
  await put("reels/cover.jpg", "made-up cover");
  await put("reels/front.jpg", "made-up front");
  await put("reels/notes.pdf", "made-up notes");
  const socialSetup = await openCard(ownerToken, "show_social_setup", {});
  await until(() => socialSetup.line().includes("Not connected"), "Not connected", socialSetup.line);
  const typeKey = (key: string) => {
    socialSetup.doc.getElementById("so-key").value = key;
    socialSetup.doc.getElementById("so-form").dispatchEvent(new socialSetup.doc.defaultView.Event("submit", { bubbles: true, cancelable: true }));
  };
  const keptKeys = async () => Number((await sql`select count(*)::int as n from vault.secrets where name = 'windsor_api_key'`)[0].n);
  const unconnected = said(await tool(ownerToken, "social_accounts"));
  typeKey("another-made-up-key");
  await until(() => socialSetup.line().includes("Not kept"), "Not kept", socialSetup.line);
  const wrongKey = { text: socialSetup.line(), kept: await keptKeys() };
  check("a key Windsor.ai refuses is not kept, and the card says so without repeating it", wrongKey.kept === 0 && wrongKey.text.includes("Not kept: Windsor.ai refused the key. Nothing was kept.")
    && !wrongKey.text.includes("another-made-up-key") && unconnected?.includes("not connected") === true, { wrongKey, unconnected });
  typeKey(windsor.key);
  await until(() => socialSetup.line().includes("Connected: 4 accounts"), "Connected", socialSetup.line);
  check("a key Windsor.ai takes is kept in the Vault, and the card lists the accounts",
    await keptKeys() === 1 && socialSetup.text().includes("Harbour Office Page") && socialSetup.doc.getElementById("so-key").value === "", socialSetup.text());
  socialSetup.close();
  const noPass = said(await press(ownerToken, "social-setup", "social_setup_save", { key: windsor.key })), notAdmin = said(await tool(readerToken, "show_social_setup"));
  check("the key is saved only from the card, and only an administrator sees it", noPass?.includes("Only the social setup card") === true && notAdmin?.includes("Only an administrator") === true, { noPass, notAdmin });
  const accounts = v(await tool(ownerToken, "social_accounts"));
  check("social_accounts gives each account's network, id and name, and none fabrik does not post to",
    accounts.accounts.length === 4 && accounts.accounts[0].network === "instagram" && accounts.accounts[0].account === ACCOUNT && accounts.accounts[1].name === "Harbour Office Page", accounts);

  const REEL = "A made-up tour of the quay.";
  const POST = (caption: string, more: Record<string, unknown> = {}, post: Record<string, unknown> = {}) => ({ zone: ZONE, at: local(Date.now() + 3 * MINUTE),
    post: { network: "instagram", account: ACCOUNT, action: "create_video_post", caption, files: [{ scope: "studio", path: "reels/quay tour.mp4" }], ...post }, ...more });
  const postRow = async (caption: string) => await sql`select * from fabrik_private.send_later where content ->> 'caption' = ${caption} order by approved_at nulls last`;
  const savePost = (shown: Answer, now = false) => press(ownerToken, "send-later", "send_later_save", { ...v(shown).args, now, pass: now ? shown?._meta?.pass_now : shown?._meta?.pass });
  const approvePost = async (args: Record<string, unknown>) => {
    const shown = await tool(ownerToken, "show_send_later", args);
    if (said(shown) !== null) throw new Error(`The post was not shown: ${said(shown)}`);
    const saved = await savePost(shown);
    if (said(saved) !== null) throw new Error(`The post was not approved: ${said(saved)}`);
    return String(v(saved).send_id);
  };
  const postCard = await openCard(ownerToken, "show_send_later", POST(REEL, {}, { params: { share_to_feed: true }, cover: { scope: "Studio", path: "reels/cover.jpg" } }));
  await until(() => postCard.text().includes(REEL), "the post", postCard.text);
  const postText = postCard.text(), asks = windsor.changes;
  check("a post's card shows the account, the kind, the caption, each file, the settings and the time, with Approve and Post now",
    ["Harbour Office (Instagram)", "Reel", REEL, "studio/reels/quay tour.mp4", "studio/reels/cover.jpg", "share_to_feed: true", `(${ZONE})`].every((x) => postText.includes(x))
      && postCard.doc.getElementById("sl-approve").hidden === false && postCard.doc.getElementById("sl-now").hidden === false && asks === 0
      && [postCard.result?._meta?.pass, postCard.result?._meta?.pass_now].every((p) => typeof p === "string" && !JSON.stringify([postCard.result?.content, postCard.result?.structuredContent]).includes(p)), postText);
  postCard.click("#sl-approve");
  await until(() => postCard.line().includes("Approved for"), "Approved for", postCard.line);
  postCard.close();
  const [reel] = await postRow(REEL);
  await run();
  const beforeTime = windsor.changes;
  await due(reel.send_id);
  const posted = await Promise.all([run(), run()]);
  const [reelSent] = await postRow(REEL), sentPost = windsor.posts[0];
  console.log(`   Windsor.ai got: ${JSON.stringify({ ...sentPost, params: { ...sentPost?.params, video_url: "a link", cover_url: "a link" } })}`);
  check("at its time, with two runs at once, Windsor.ai gets one request, whose links open the file and the cover and last an hour",
    beforeTime === 0 && windsor.changes === 1 && posted[0].body.sent + posted[1].body.sent === 1 && sentPost.account === ACCOUNT && sentPost.action === "create_video_post" && sentPost.params.caption === REEL
      && sentPost.params.share_to_feed === true && sentPost.opened.video_url === "made-up film" && sentPost.opened.cover_url === "made-up cover" && [...links.values()].every((l) => l.seconds === 3600)
      && reelSent.state === "sent" && reelSent.task_id === null, { posted, sentPost, reelSent });

  const swapped = await approvePost(POST("Swapped later"));
  await put("reels/quay tour.mp4", "another film");
  await due(swapped);
  await run();
  const swappedTask = await taskOf(swapped);
  check("a file replaced after approval is not posted, and the task says so", windsor.changes === 1 && swappedTask.title === "Post not sent: Swapped later"
    && swappedTask.description.includes("studio/reels/quay tour.mp4 was replaced after the post was approved.") && swappedTask.description.includes('The post "Swapped later" to Harbour Office was approved for'), swappedTask);
  const shownFirst = await tool(ownerToken, "show_send_later", POST("Swapped before"));
  await put("reels/quay tour.mp4", "a third film");
  const swappedSave = said(await savePost(shownFirst));
  check("a file replaced while the card is open can't be approved on it", swappedSave?.includes("on the card that shows this post and these files") === true && (await postRow("Swapped before")).length === 0, swappedSave);
  const shut = await approvePost(POST("No longer readable"));
  await due(shut);
  const shutScope = (on: boolean) => sql.begin(async (tx) => {
    await tx`select set_config('fabrik.provisioning_actor', ${actor}, true)`;
    await tx`update fabrik.scope set enabled = ${!on} where code = 'studio'`;
  });
  await shutScope(true);
  await run();
  await shutScope(false);
  const shutTask = await taskOf(shut);
  check("a file the approver may no longer read is not posted", windsor.changes === 1 && shutTask?.description.includes("may no longer read it") === true, shutTask);

  const nowShown = await openCard(ownerToken, "show_send_later", { ...POST("Right now"), at: undefined });
  await until(() => nowShown.text().includes("Right now"), "the post", nowShown.text);
  const nowOnly = nowShown.doc.getElementById("sl-approve").hidden === true, callsBefore = (await calls()).length;
  nowShown.click("#sl-now");
  await until(() => nowShown.line().includes("Approved to post now"), "Approved to post now", nowShown.line);
  nowShown.close();
  const calledAtOnce = (await calls()).length - callsBefore, pressedAgain = v(await savePost(nowShown.result, true));
  await run();
  const pressedAfter = v(await savePost(nowShown.result, true));
  await run();
  check("Post now calls the hosted function at once, and pressing it again before or after posts it once",
    nowOnly && calledAtOnce === 1 && windsor.changes === 2 && (await postRow("Right now")).length === 1 && pressedAgain?.state === "waiting" && pressedAfter?.state === "sent",
    { nowOnly, calledAtOnce, pressedAgain, pressedAfter, changes: windsor.changes });

  const pressedBoth = await tool(ownerToken, "show_send_later", POST("Approve, then Post now")), keptTime = v(await savePost(pressedBoth)), nowAfter = said(await savePost(pressedBoth, true));
  const [keptRow] = await postRow("Approve, then Post now");
  check("Post now on a card already approved for later says so, and the post keeps its time", nowAfter?.startsWith("This card's post is approved already, for its own time.") === true
    && keptRow.state === "waiting" && Date.parse(keptTime.run_at) === keptRow.run_at.getTime(), { nowAfter, keptRow });
  await press(ownerToken, "home", "send_later_cancel", { send_id: keptRow.send_id });
  const pressedNow = await tool(ownerToken, "show_send_later", POST("Post now, then Approve"));
  await savePost(pressedNow, true);
  const laterAfter = said(await savePost(pressedNow));
  windsor.next = "refused";
  await run();
  const failedAfter = said(await savePost(pressedNow, true));
  check("Approve on a card whose post went now says so, and a press after the post failed says it did not go out",
    laterAfter?.startsWith("Post now was pressed for this card's post already") === true && failedAfter?.includes("did not go out as approved") === true && (await postRow("Post now, then Approve")).length === 1, { laterAfter, failedAfter });
  const atOnce = await tool(ownerToken, "show_send_later", POST("Two presses at once"));
  let pressedFirst = () => {};
  const firstPressed = new Promise<void>((done) => { pressedFirst = done; });
  const otherPress = sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: owner, role: "authenticated", aal: "aal1" })}, true)`;
    const [r] = await tx`select fabrik.fabrik_send_later(${JSON.stringify({ ...keptRow.content, card: v(atOnce).args.card, caption: "Two presses at once" })}::text::jsonb, null) as r`;
    pressedFirst();
    for (let i = 0; i < 500 && !(await sql`select 1 from pg_locks where not granted and locktype = 'transactionid'`).length; i++) await new Promise((done) => setTimeout(done, 10));
    return r.r;
  });
  await firstPressed;
  const [pressOne, pressTwo] = await Promise.all([otherPress, savePost(atOnce, true)]);
  check("two presses of Post now at the same moment keep one row, and both say it is approved", said(pressTwo) === null && v(pressTwo)?.send_id === pressOne.send_id && (await postRow("Two presses at once")).length === 1, { pressOne, pressTwo });
  await press(ownerToken, "home", "send_later_cancel", { send_id: pressOne.send_id });

  const go = async (caption: string, post: Record<string, unknown> = {}) => {
    const id = await approvePost(POST(caption, {}, post));
    await due(id);
    const ran = await run();
    return { ran: ran.body, row: (await postRow(caption))[0], task: await taskOf(id) };
  };
  for (const [next, how] of [["down", "answers with 502"], ["moved", "answers with a redirect"], ["cut", "breaks off its answer"], ["empty", "answers with no result"]] as const) {
    windsor.next = next;
    const from = windsor.changes, caption = `Uncertain, ${next}`, r = await go(caption);
    await run();
    check(`a post Windsor.ai ${how} is uncertain, is not sent again, and its task says to check the account first`, r.ran.uncertain === 1 && windsor.changes === from + 1 && r.row.outcome === "uncertain"
      && r.task.title === `Post may not be out: ${caption}` && r.task.description.includes("Check the account first"), r);
  }
  const answerAs = windsor.answer;
  windsor.answer = async (url, init) => {
    if (init.method === "POST") await put("reels/quay tour.mp4", "a film swapped in the last second");
    return await answerAs(url, init);
  };
  const lastSecond = await go("Swapped while it was posted");
  windsor.answer = answerAs;
  check("a file replaced while Windsor.ai takes the post is reported: the task names the file and says to check the account first", lastSecond.row.outcome === "uncertain"
    && lastSecond.task.description.includes("studio/reels/quay tour.mp4 was replaced while Windsor.ai was taking the post") && lastSecond.task.description.includes("Check the account first"), lastSecond);
  const counted = async () => Number((await sql`select count(*)::int as n from fabrik_private.social_post where network = 'instagram'`)[0].n);
  const countedFirst = await counted();
  for (const [next, why] of [["writes-off", "Write actions are off"], ["refused", "The film is too long"], ["long", "Windsor.ai refused the post: x"], ["wait", "rate_limit_exceeded"], ["bad-key", "Windsor.ai refused the API key"]] as const) {
    windsor.next = next;
    const r = await go(`Refused, ${next}`);
    check(`a post Windsor.ai refuses (${next}) is failed with its reason, and the task says it is not out`,
      r.ran.failed === 1 && r.row.outcome === "failed" && r.row.problem.includes(why) && r.task.description.includes("It is not out."), r);
  }
  check("a sent or uncertain post counts towards the day's limit, and a refused one does not", countedFirst === 7 && await counted() === 7, { countedFirst, after: await counted() });
  await sql`insert into fabrik_private.social_post(network, account, at) select 'instagram', ${ACCOUNT}, now() - interval '1 hour' from generate_series(1, 43)`;
  const over = await go("Fifty-first"), elsewhere = await go("On the Page", { network: "facebook_organic", account: PAGE, action: "create_reel" });
  await sql`update fabrik_private.social_post set at = now() - interval '25 hours' where network = 'instagram'`;
  const nextDay = await go("A day later");
  check("a 51st post in 24 hours to one Instagram account is not sent, another account still posts, and a day later it posts again, with the old rows gone",
    over.row.outcome === "failed" && over.row.problem.includes("the most posts") && elsewhere.row.outcome === "sent" && nextDay.row.outcome === "sent" && await counted() === 1,
    { over: over.row, elsewhere: elsewhere.row, nextDay: nextDay.row, counted: await counted() });
  check("a Facebook reel goes to its Page with its description", windsor.posts.find((x) => x.network === "facebook_organic")?.params.description === "On the Page", windsor.posts.map((x) => x.network));
  const album = await go("An album", { action: "create_carousel_post", files: [{ scope: "studio", path: "reels/front.jpg", alt_text: "The front" }, { scope: "studio", path: "reels/quay tour.mp4" }] });
  const items = windsor.posts.at(-1)!.params.items;
  check("a carousel's files go in order, each with its own link", album.row.outcome === "sent" && items?.length === 2 && items[0].alt_text === "The front" && items[0].image_url.includes("front.jpg")
    && items[1].video_url.includes("quay%20tour.mp4"), { album, items });

  const paper = await go("A document", { network: "linkedin_organic", account: COMPANY, action: "create_document_post", params: { title: "Quay notes" }, files: [{ scope: "studio", path: "reels/notes.pdf" }] });
  const papered = windsor.posts.at(-1)!.params;
  check("a LinkedIn document goes with its title and the link to its file", paper.row.outcome === "sent" && papered.title === "Quay notes" && papered.document_url?.includes("notes.pdf"), { paper, papered });

  const reached = windsor.changes, no: [string, Record<string, unknown>, RegExp][] = [
    ["an account Windsor.ai does not have", { account: "1" }, /has no Instagram account/], ["a file that is not there", { files: [{ scope: "studio", path: "none.mp4" }] }, /is not there/],
    ["a PDF as a reel", { files: [{ scope: "studio", path: "reels/notes.pdf" }] }, /takes a video/], ["a cover that is no JPEG", { cover: { scope: "studio", path: "reels/notes.pdf" } }, /is a JPEG/],
    ["a path that climbs out of its scope", { files: [{ scope: "studio", path: "../x.mp4" }] }, /Not a path inside a scope/], ["a link in params", { params: { video_url: "https://elsewhere.example.test/x.mp4" } }, /holds video_url/],
    ["a link deep in params", { params: { user_tags: [{ image_url: "https://elsewhere.example.test/x.jpg" }] } }, /holds image_url/], ["a time in params", { params: { scheduled_publish_time: "2027-01-10T10:00:00Z" } }, /scheduled_publish_time/],
    ["the caption in params", { caption: undefined, params: { caption: "Hidden" } }, /Give the post's text as caption/], ["a carousel of one", { action: "create_carousel_post" }, /2 to 10 files/],
    ["an action of another network", { action: "create_reel" }, /the action is one of/],
    ["a caption longer than Instagram takes", { caption: "x".repeat(2201) }, /up to 2200 characters, and this one has 2201/],
    ["a caption longer than Threads takes", { network: "threads", account: THREADS, action: "create_text_post", files: [], caption: "x".repeat(501) }, /up to 500 characters/],
    ["a Threads post of a link alone", { network: "threads", account: THREADS, action: "create_text_post", files: [], caption: undefined, params: { link: "https://example.com" } }, /Give the post's text/],
    ["a LinkedIn document with no title", { network: "linkedin_organic", account: COMPANY, action: "create_document_post", files: [{ scope: "studio", path: "reels/notes.pdf" }] }, /needs a title/],
  ];
  const wrongly: Record<string, string | null> = {};
  for (const [what, post, why] of no) {
    const s = said(await tool(ownerToken, "show_send_later", POST("Refused post", {}, post)));
    if (!s || !why.test(s)) wrongly[what] = s;
  }
  check("a post that doesn't fit is refused before its card, and nothing reaches Windsor.ai", Object.keys(wrongly).length === 0 && windsor.changes === reached, wrongly);
  const mixed = said(await tool(ownerToken, "show_send_later", { ...POST("Both"), subject: "x" })), endless = said(await tool(ownerToken, "show_send_later", { ...POST("Endless", { repeat: "daily" }), at: undefined }));
  const passShown = await tool(ownerToken, "show_send_later", POST("Pass checks")), passArgs = { ...v(passShown).args, pass: passShown?._meta?.pass };
  const savePassed = async (over: Record<string, unknown>) => said(await press(ownerToken, "send-later", "send_later_save", { ...passArgs, ...over }));
  const badPasses = [await savePassed({ pass: undefined }), await savePassed({ now: true }), await savePassed({ post: { ...passArgs.post, caption: "Another" } }), await savePassed({ account_name: "Another" })];
  check("an email and a post together, a repeat with no first time, and a pass for another time, caption or account name are refused",
    mixed?.includes("not both") === true && endless?.includes("needs the time") === true && badPasses.every((x) => x?.startsWith("Only a press of Approve or Post now")) && (await postRow("Pass checks")).length === 0,
    { mixed, endless, badPasses });

  const daily = await approvePost(POST("Every day", { repeat: "daily" }));
  await due(daily);
  await run();
  const [, tomorrow] = await postRow("Every day");
  await put("reels/quay tour.mp4", "a fourth film");
  const postHome = await openCard(ownerToken, "show_home", {});
  await until(() => postHome.text().includes("Every day"), "Waiting to go", postHome.text);
  postHome.click(`[data-approve="${tomorrow.send_id}"]`);
  await until(() => !!postHome.doc.querySelector('[data-act="approve-send"]'), "the post to approve", postHome.text);
  const postOpened = postHome.text();
  postHome.click('[data-act="approve-send"]');
  await until(() => postHome.text().includes("Approved: Every day"), "Approved", postHome.text);
  postHome.close();
  const nextPost = (await postRow("Every day")).find((r) => r.state === "waiting")!;
  check("a repeating post's next one waits, and the home card names the file replaced since and approves it as it is then",
    tomorrow.state === "to_approve" && postOpened.includes("Harbour Office (Instagram)") && postOpened.includes("New versionstudio/reels/quay tour.mp4") && nextPost?.content.files[0].version !== tomorrow.content.files[0].version, { tomorrow, postOpened, next: nextPost });
  const listedPosts = JSON.stringify(v(await tool(ownerToken, "send_later_list")));
  check("send_later_list gives a waiting post's account and caption", ['"kind":"post"', "Every day", "Harbour Office"].every((x) => listedPosts.includes(x)), listedPosts);
  const offPass = (await tool(ownerToken, "show_social_setup"))?._meta?.pass, removed = v(await press(ownerToken, "social-setup", "social_off", { pass: offPass }));
  await due(nextPost.send_id);
  await run();
  const unkeyed = (await postRow("Every day")).find((r) => r.send_id === nextPost.send_id)!;
  check("once the key is removed, a waiting post is not sent, and its row says Windsor.ai is not connected",
    removed?.connected === false && await keptKeys() === 0 && unkeyed.state === "failed" && unkeyed.problem.includes("not connected"), { removed, unkeyed });
  const fileLink = "https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/sign/studio/quay.mp4?token=made.up.token", encodedOnce = encodeURIComponent(fileLink), encodedTwice = encodeURIComponent(encodedOnce);
  const cleaned = [fileLink, encodedOnce, encodedTwice, JSON.stringify({ url: fileLink }).replaceAll("/", "\\/"), `?next=${encodedOnce}&x=1`, encodeURIComponent(encodeURIComponent(windsor.key))]
    .map((x) => windsorModule.withoutSecrets(`Could not fetch ${x} now`, windsor.key));
  check("a file link or the key that Windsor.ai repeats inside another address is taken out too",
    cleaned.every((x: string) => !x.includes("made.up.token") && !x.includes("windsor%") && x.startsWith("Could not fetch ") && x.endsWith(" now")), cleaned);
  const everything = JSON.stringify([answers, logged, await sql`select * from fabrik_private.send_later`, await sql`select payload from fabrik.record_version`]);
  check("the Windsor.ai key and the files' links are in no answer, log, row or task",
    windsor.tells(JSON.stringify([windsor.key])) && !windsor.tells(everything) && links.size > 0 && ![...links.keys()].some((k) => everything.includes(k)) && !everything.includes(SERVICE), logged);
  const [january] = await sql`insert into fabrik_private.send_later(kind, approved_by, approved_at, run_at, repeat, content, content_sha256, state)
    select 'email', ${actor}::uuid, now(), timestamptz '2027-01-31 09:00Z', 'monthly', c, fabrik_private.send_later_sha256(c), 'sending'
    from (select content || '{"subject": "Month end"}'::jsonb as c from fabrik_private.send_later where send_id = ${weekly}::uuid) x returning send_id`;
  const nextMonth = async (id: string) => {
    await sql`select fabrik_private.send_later_finish(${id}::uuid, 'sent')`;
    return (await sql`select send_id, run_at from fabrik_private.send_later where content ->> 'subject' = 'Month end' and state = 'to_approve'`)[0];
  };
  const february = await nextMonth(january.send_id);
  await sql`update fabrik_private.send_later set run_at = date_trunc('minute', now()) + interval '10 minutes' where send_id = ${february.send_id}::uuid`;
  const monthOpen = await press(ownerToken, "home", "send_later_open", { send_id: february.send_id });
  const monthSaved = await press(ownerToken, "home", "send_later_save", { ...v(monthOpen)?.args, pass: monthOpen?._meta?.pass });
  await sql`update fabrik_private.send_later set run_at = ${february.run_at}, state = 'sending' where send_id = ${v(monthSaved)?.send_id}::uuid`;
  const march = await nextMonth(v(monthSaved)?.send_id);
  check("a monthly email of the 31st goes on the last day of a shorter month, then on the 31st again",
    february.run_at.toISOString() === "2027-02-28T09:00:00.000Z" && march?.run_at.toISOString() === "2027-03-31T08:00:00.000Z", { february: february.run_at, march: march?.run_at, monthSaved });

  await sql`alter function fabrik.fabrik_send_later_list(uuid) rename to fabrik_send_later_list_away`;
  const behind = said(await tool(ownerToken, "show_send_later", EMAIL("Too early"))), homeBehind = await press(ownerToken, "home", "home_state", {});
  await sql`alter function fabrik.fabrik_send_later_list_away(uuid) rename to fabrik_send_later_list`;
  check("on a project without the upgrade the card says fabrik needs an update, and the home card still opens",
    behind?.includes("needs an update") === true && said(homeBehind) === null && v(homeBehind).sends === null, { behind, homeBehind });
  check("the mailbox's password is in no answer and no log", ![...answers, ...logged].some((t) => t.includes(PASSWORD)), logged);

  await sql`delete from fabrik_private.send_later`;
  await sql.end();
  const quiet = postgres(DB, { max: 1, prepare: false, onnotice() {} });
  const connected = async () => Number((await quiet`select count(*)::int as n from pg_stat_activity where datname = current_database() and backend_type = 'client backend' and pid <> pg_backend_pid()`)[0].n);
  for (let i = 0; i < 100 && await connected(); i++) await new Promise((r) => setTimeout(r, 100));
  check("no other connection is open while the pages read are counted", await connected() === 0, await connected());
  await quiet`insert into fabrik_private.send_later(kind, approved_by, approved_at, run_at, repeat, content, content_sha256, state)
    select 'email', ${actor}::uuid, now(), now() + interval '1 day' + n * interval '1 second', 'once', c, fabrik_private.send_later_sha256(c), 'waiting'
    from (select n, jsonb_build_object('kind', 'email', 'mailbox', 'harbour', 'subject', 'Waiting ' || n, 'zone', 'Europe/London', 'text', repeat('x', 300)) as c from generate_series(1, 50000) n) x`;
  await quiet`vacuum (index_cleanup on, analyze) fabrik_private.send_later`;
  const blocks = async () => {
    await quiet`select pg_stat_force_next_flush()`;
    const [b] = await quiet`select heap_blks_read + heap_blks_hit as heap, idx_blks_read + idx_blks_hit as idx,
      pg_relation_size('fabrik_private.send_later') / 8192 as pages from pg_statio_all_tables where relid = 'fabrik_private.send_later'::regclass`;
    return { heap: Number(b.heap), idx: Number(b.idx), pages: Number(b.pages) };
  };
  const reads = async (work: () => Promise<unknown>) => {
    const from = await blocks();
    await work();
    const to = await blocks();
    return { heap: to.heap - from.heap, idx: to.idx - from.idx, pages: to.pages };
  };
  const oneDispatch = await reads(() => quiet`select fabrik_private.send_later_dispatch()`), oneTake = await reads(() => quiet`select fabrik_private.send_later_take(20)`);
  console.log(`   50,000 waiting rows on ${oneDispatch.pages} pages: one dispatch reads ${oneDispatch.heap} table and ${oneDispatch.idx} index pages, one take ${oneTake.heap} and ${oneTake.idx}`);
  check("with 50,000 rows waiting and none due, one dispatch and one take each read at most 20 table and 50 index pages",
    oneDispatch.pages >= 1000 && [oneDispatch, oneTake].every((r) => r.heap <= 20 && r.idx <= 50), { oneDispatch, oneTake });
  await quiet`update fabrik_private.send_later set run_at = now() - interval '2 hours' + (substr(content ->> 'subject', 9))::int * interval '1 second' where (substr(content ->> 'subject', 9))::int <= 300`;
  await quiet`vacuum analyze fabrik_private.send_later`;
  const began = performance.now();
  const lateRun = await reads(() => quiet`select fabrik_private.send_later_dispatch()`);
  const took = Math.round(performance.now() - began);
  const [{ failed: ended, newest }] = await quiet`select count(*)::int as failed, max(substr(content ->> 'subject', 9)::int) as newest from fabrik_private.send_later where state = 'failed'`;
  console.log(`   300 rows late: one dispatch fails ${ended} in ${took} ms, and reads ${lateRun.heap} table and ${lateRun.idx} index pages`);
  check("with 300 rows late, one dispatch fails the 200 oldest and leaves the rest for the next, reading a bounded number of pages",
    ended === 200 && newest === 200 && lateRun.heap <= 200 * 20 && lateRun.heap < lateRun.pages, { ended, newest, lateRun });
  await quiet`update fabrik_private.send_later set run_at = now() - interval '1 minute' - (50000 - substr(content ->> 'subject', 9)::int) * interval '1 millisecond' where state = 'waiting' and substr(content ->> 'subject', 9)::int > 49500`;
  await quiet`vacuum analyze fabrik_private.send_later`;
  const postTake = await reads(() => quiet`select fabrik_private.send_later_take(1, 'post')`);
  check("with 500 emails due and no post, one take of a post reads at most 20 table and 50 index pages", postTake.heap <= 20 && postTake.idx <= 50, postTake);
  const dueTake = await reads(() => quiet`select fabrik_private.send_later_take(20)`);
  const [{ taken }] = await quiet`select count(*)::int as taken from fabrik_private.send_later where state = 'sending'`;
  check("with 500 rows due, one take gives 20 and reads a bounded number of pages", taken === 20 && dueTake.heap <= 20 * 20, { taken, dueTake });
  await quiet.end();
} catch (err) {
  failed++;
  console.log(`FAIL - the step stopped: ${err instanceof Error ? err.stack : err}`);
} finally {
  console.error = plainError;
  imap.close(); await smtp.close(); await api.shutdown(); await sql.end();
}
if (failed) { for (const l of logged.slice(-10)) console.log(`   logged: ${l.slice(0, 600)}`); console.log(`FAIL: ${failed} of the send-later checks failed`); Deno.exit(1); }
console.log("PASS: send-later");
Deno.exit(0);
