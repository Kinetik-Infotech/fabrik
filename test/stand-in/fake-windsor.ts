export const ACCOUNT = "17840000000000001", PAGE = "100000000000001", COMPANY = "20000001", THREADS = "30000001";
const ACTIONS = "https://connectors.windsor.ai", ACCOUNTS = "https://onboard.windsor.ai";
const HELD = [
  { datasource: "instagram", account_name: "Harbour Office", account_id: `instagram__${ACCOUNT}` },
  { datasource: "facebook_organic", account_name: "Harbour Office Page", account_id: `facebook_organic__${PAGE}`, status: "ok" },
  { datasource: "linkedin_organic", account_name: "Harbour Office Company", account_id: `linkedin_organic__${COMPANY}` },
  { datasource: "threads", account_name: "Harbour Office Threads", account_id: `threads__${THREADS}` },
  { datasource: "google_ads", account_name: "Harbour Office Ads", account_id: "google_ads__1" },
];
type Next = "" | "writes-off" | "refused" | "long" | "wait" | "bad-key" | "down" | "moved" | "cut" | "empty";
// deno-lint-ignore no-explicit-any
type Posted = { network: string; account: string; action: string; params: Record<string, any>; opened: Record<string, string> };

export function startFakeWindsor() {
  const key = `made-up/${crypto.randomUUID()}+"windsor"!`;
  const parts = [key.slice(0, 20), encodeURIComponent(key.slice(0, 20)), "api_key=made", 'windsor"!', "windsor%22"];
  const fake = {
    key, next: "" as Next, posts: [] as Posted[], changes: 0,
    serves: (url: string) => url.startsWith(`${ACTIONS}/`) || url.startsWith(`${ACCOUNTS}/`),
    tells: (text: string) => parts.some((k) => text.includes(k) || text.includes(JSON.stringify(k).slice(1, -1)) || text.includes(JSON.stringify(JSON.stringify(k)).slice(3, -3))),
    async answer(url: string, init: RequestInit): Promise<Response> {
      const at = new URL(url), given = at.searchParams.get("api_key") ?? "";
      if (at.origin === ACCOUNTS) return Response.json(given === key ? HELD : []);
      const network = /^\/([a-z_]+)\/actions$/.exec(at.pathname)?.[1] ?? "";
      const badKey = () => Response.json({ error: `Please check the API key used: ${given}`, code: "user_error" }, { status: 400 });
      if (given !== key) return badKey();
      if (init.method === "GET") return Response.json([{ id: "create_image_post", name: "create_image_post", schema: { type: "object", properties: {} } }]);
      fake.changes++;
      const next = fake.next;
      fake.next = "";
      if (next === "bad-key") return badKey();
      if (next === "writes-off") return Response.json({ error: { code: "write_actions_disabled", message: "Write actions are disabled" } }, { status: 403 });
      if (next === "refused") return Response.json({ error: `The film is too long. Key ${given}`, code: "user_error" }, { status: 400 });
      if (next === "long") return Response.json({ error: `${"x".repeat(480)}${given}`, code: "user_error" }, { status: 400 });
      if (next === "wait") return Response.json({ error: "rate_limit_exceeded" }, { status: 429, headers: { "Retry-After": "86400" } });
      if (next === "down") return Response.json({ error: `Bad gateway for ${url}` }, { status: 502 });
      if (next === "moved") return new Response(null, { status: 307, headers: { Location: `https://elsewhere.example.test/?api_key=${encodeURIComponent(given)}` } });
      if (next === "empty") return Response.json({});
      if (next === "cut") {
        return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"result":')); }, pull(c) { c.error(new Error("made-up cut")); } }));
      }
      const { account, action, params } = JSON.parse(String(init.body));
      const opened: Record<string, string> = {};
      for (const [name, link] of Object.entries(params)) if (name.endsWith("_url")) opened[name] = await (await fetch(String(link))).text();
      fake.posts.push({ network, account, action, params, opened });
      return Response.json({ result: `Published. Post id ${fake.posts.length}` });
    },
  };
  return fake;
}
