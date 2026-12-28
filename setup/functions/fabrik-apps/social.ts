import postgres from "npm:postgres@3.4.9";
import { z } from "npm:zod@4.3.6";
import { appTool, cardUri, doneBox } from "./cards.ts";
import { issuePass, passHolds, SIGN_IN_AGAIN } from "./connections.ts";
import { vaultWrite } from "./mail.ts";
import { data, objectPath } from "./ported.ts";
import { type Account, API_KEY, type Post, type PostFile, PostRefusal, KeyRefused, keyOf, labelOf, layOut, listAccounts, nameOf, networkName, NETWORKS, versionsOf, WINDSOR_KEY } from "../_shared/windsor.ts";
import { allScopes, answer, type Ctx, refused, type Result, scopeIn, type Tool, tool } from "./tool.ts";

const SETUP = "social-setup";
const CARD_ONLY = "Only the social setup card keeps or removes the key, and this one has expired. Show it again with show_social_setup.";
const NOT_CONNECTED = "Windsor.ai is not connected. An administrator types its API key on the card show_social_setup shows.";

let sql: ReturnType<typeof postgres> | undefined;
const db = () => sql ??= postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 1, connection: { application_name: "fabrik-apps social" } });

async function notAdministrator(ctx: Ctx): Promise<Result | null> {
  const me = await data(ctx, "fabrik_get_actor");
  if (!me.ok) return me.result;
  return me.data?.actor_kind === "human" && me.data?.authority_class === "administrator" ? null : refused("Only an administrator posts to social media or sets it up.");
}

const problemOf = (error: unknown): string => {
  if (error instanceof PostRefusal || error instanceof KeyRefused) return error.message;
  console.error("social tools failed:", (error as { code?: string })?.code ?? "no code");
  return "fabrik couldn't finish that. Try again.";
};
const lined = (accounts: Account[]) => accounts.map((a) => ({ ...a, network_name: networkName(a.network) }));

const SETUP_DONE = doneBox("show_social_setup", "Tell me when the Windsor.ai key is saved.");
const showSetup = tool({
  name: "show_social_setup",
  description: "Show the social media setup card, where an administrator types the business's Windsor.ai API key, or removes it. fabrik posts to the business's " +
    "Instagram, Facebook, LinkedIn, TikTok and Threads accounts through Windsor.ai. The key goes from the card into the project's Vault: never ask for it in the chat, " +
    "and never pass it here. Administrators only. " + SETUP_DONE,
  input: z.object({}),
  meta: { ui: { resourceUri: cardUri(SETUP) } },
  run: async (ctx) => {
    const no = await notAdministrator(ctx);
    if (no) return no;
    const pass = await issuePass(ctx.person, Date.now(), SETUP);
    if (!pass) return refused(SIGN_IN_AGAIN);
    let connected = false, accounts: Account[] = [], problem = "";
    try {
      const key = await keyOf(db());
      connected = key !== null;
      if (key) accounts = await listAccounts(key);
    } catch (error) { problem = problemOf(error); }
    return {
      _meta: { pass },
      content: [{ type: "text", text: `The social media setup card is shown. ${problem || (connected ? `Windsor.ai is connected, with ${accounts.length} accounts.` : "Windsor.ai is not connected yet.")} ${SETUP_DONE}` }],
      structuredContent: { card: SETUP, connected, accounts: lined(accounts), problem },
    };
  },
});

const saveSetup = appTool([SETUP], {
  name: "social_setup_save",
  description: "Keep the Windsor.ai API key typed on the social media setup card, once Windsor.ai takes it. Answers the accounts it reaches, or the reason nothing was kept. Never the key.",
  input: z.object({ key: z.string(), pass: z.string().optional() }),
  run: async (ctx, { key: typed, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), SETUP)) return refused(CARD_ONLY);
    const no = await notAdministrator(ctx);
    if (no) return no;
    const key = typed.trim();
    if (!API_KEY.test(key)) return refused("That isn't a Windsor.ai API key. Nothing was kept.");
    try {
      const accounts = await listAccounts(key);
      await db().begin((tx) => vaultWrite(tx, WINDSOR_KEY, key, "The Windsor.ai API key, saved by fabrik-apps"));
      return answer({ connected: true, accounts: lined(accounts) });
    } catch (error) {
      return refused(`${error instanceof KeyRefused ? "Windsor.ai refused the key." : problemOf(error)} Nothing was kept.`);
    }
  },
});

const turnOff = appTool([SETUP], {
  name: "social_off",
  description: "Remove the Windsor.ai API key, which stops fabrik posting to social media.",
  input: z.object({ pass: z.string().optional() }),
  run: async (ctx, { pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), SETUP)) return refused(CARD_ONLY);
    const no = await notAdministrator(ctx);
    if (no) return no;
    try { await db()`delete from vault.secrets where name = ${WINDSOR_KEY}`; }
    catch (error) { return refused(problemOf(error)); }
    return answer({ connected: false });
  },
});

const accountsRead = tool({
  name: "social_accounts",
  description: "List the business's social media accounts fabrik can post to through Windsor.ai: each one's network, account, name and status. show_send_later takes the network " +
    "and account of a post from here. Administrators only. Reading changes nothing.",
  input: z.object({}),
  run: async (ctx) => {
    const no = await notAdministrator(ctx);
    if (no) return no;
    try {
      const key = await keyOf(db());
      return key ? answer({ accounts: lined(await listAccounts(key)) }) : refused(NOT_CONNECTED);
    } catch (error) { return refused(problemOf(error)); }
  },
});

const NETWORK_NAMES = Object.keys(NETWORKS) as [string, ...string[]];
const ACTION_NAMES = [...new Set(NETWORK_NAMES.flatMap((n) => Object.keys(NETWORKS[n].posts)))] as [string, ...string[]];
const fileFields = {
  scope: z.string().min(1).max(200).describe("The file's scope, by its scope_id, code or name, from list_scopes."),
  path: z.string().min(1).max(1024).describe("The file's path in the scope, as upload_file or search gives it."),
};
export const postArgs = z.object({
  network: z.enum(NETWORK_NAMES), account: z.string().min(1).max(200).describe("The account's id on that network, from social_accounts."),
  action: z.enum(ACTION_NAMES).describe(`The kind of post. ${NETWORK_NAMES.map((n) => `${n}: ${Object.keys(NETWORKS[n].posts).join(", ")}`).join(". ")}.`),
  caption: z.string().max(65_000).optional().describe("The post's text. A story takes none."),
  files: z.array(z.object({ ...fileFields, alt_text: z.string().max(2000).optional().describe("What an image shows, for people who can't see it. Instagram and LinkedIn images only.") }))
    .max(20).optional().describe("The post's images, video or document, in the order they are shown."),
  cover: z.object(fileFields).optional().describe("An Instagram reel's cover, a JPEG."),
  params: z.record(z.string(), z.unknown()).optional().describe("The network's other settings, such as share_to_feed, or link for a Facebook or LinkedIn text post. A LinkedIn document needs title. No link to a file and no time."),
});
export type PostArgs = z.infer<typeof postArgs>;
export type PostContent = Post & { kind: "post"; account_name: string; zone: string; card: string };

export async function accountName(ctx: Ctx, a: PostArgs): Promise<{ name: string } | { problem: Result }> {
  const no = await notAdministrator(ctx);
  if (no) return { problem: no };
  try {
    const key = await keyOf(db());
    if (!key) return { problem: refused(NOT_CONNECTED) };
    const found = (await listAccounts(key)).find((x) => x.network === a.network && x.account === a.account);
    return found ? { name: found.name.slice(0, 200) } : { problem: refused(`Windsor.ai has no ${networkName(a.network)} account ${a.account}. social_accounts lists the accounts.`) };
  } catch (error) { return { problem: refused(problemOf(error)) }; }
}

export async function postContent(ctx: Ctx, a: PostArgs, given: { account_name: string; card: string; zone: string }): Promise<PostContent | string> {
  const wanted = [...(a.files ?? []), ...(a.cover ? [a.cover] : [])];
  try {
    const files: PostFile[] = [], scopes = wanted.length ? await allScopes(ctx) : [];
    if (typeof scopes === "string") return scopes;
    for (const f of wanted) {
      if (!objectPath(f.path)) return `Not a path inside a scope: ${f.path}.`;
      const scope = scopeIn(scopes, f.scope);
      if (typeof scope === "string") return scope;
      files.push({ ...f, scope: scope.code });
    }
    const versions = ctx.person ? await versionsOf(db(), ctx.person, files, ctx.aal ?? "aal1") : [];
    for (const [i, f] of files.entries()) {
      if (!versions[i]) return `${nameOf(f)} is not there, or you may not read it.`;
      f.version = versions[i]!;
    }
    const cover = a.cover ? files.pop()! : null;
    const post: Post = { network: a.network, account: a.account, action: a.action, caption: a.caption ?? "", params: a.params ?? {}, files, cover };
    layOut(post);
    return { kind: "post", ...post, ...given };
  } catch (error) { return problemOf(error); }
}

const setting = (v: unknown) => typeof v === "string" ? v : JSON.stringify(v);
export const postTitle = (p: { account_name: string; caption: string }) => p.caption.replace(/\s+/g, " ").trim().slice(0, 80) || `Post to ${p.account_name}`;
export const replacedFiles = (now: PostContent, before: PostContent) => {
  const was = new Map([...before.files, ...(before.cover ? [before.cover] : [])].map((f) => [nameOf(f), f.version]));
  return [...now.files, ...(now.cover ? [now.cover] : [])].filter((f) => was.get(nameOf(f)) !== f.version).map(nameOf);
};
export const postFacts = (p: PostContent, replaced: string[] = []): [string, string][] => ([
  ["Account", `${p.account_name} (${networkName(p.network)})`],
  ["Type", labelOf(p)],
  [p.files.length > 1 ? "Files" : "File", p.files.map((f) => nameOf(f) + (f.alt_text ? `\nAlt text: ${f.alt_text}` : "")).join("\n")],
  ["Cover", p.cover ? nameOf(p.cover) : ""],
  ["New version", [...new Set(replaced)].join("\n")],
  ["Settings", Object.entries(p.params).map(([k, v]) => `${k}: ${setting(v)}`).join("\n")],
] as [string, string][]).filter(([, v]) => v);

export const SOCIAL_TOOLS: Tool[] = [showSetup, saveSetup, turnOff, accountsRead];
