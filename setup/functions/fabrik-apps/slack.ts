import { z } from "npm:zod@4.3.6";
import { answer, type Ctx, refused, type Tool, tool } from "./tool.ts";
import { appTool, cardUri, doneBox } from "./cards.ts";
import { issuePass, passHolds } from "./connections.ts";

const SETUP = "slack-setup";
const CONNECT = "slack-connect";
export const ADMINISTRATORS_ONLY = "Only an administrator sets up Slack.";
export const SIGN_IN_AGAIN = "fabrik couldn't confirm your sign-in. Sign in again, then try again.";
export const SECOND_FACTOR = "Sign in with a code from your authenticator app, then try again.";
export const NOT_ENABLED = "Your fabrik account isn't enabled. Ask your administrator.";
export const BUSY = "fabrik is busy. Try again in a minute.";
export const FAILED = "fabrik couldn't finish that. Try again, and if it happens again, ask for support.";
export const CARD_ONLY = "Only the Slack setup card sets Slack's keys, and this one has expired. Show the Slack setup card again.";
export const NOT_SET_UP = "Slack isn't set up for fabrik yet. Ask your administrator to set it up.";

type Reply = { status: number; body: Record<string, unknown> | null };

async function slack(ctx: Ctx, args: Record<string, unknown>): Promise<Reply> {
  const res = await ctx.project("/functions/v1/slack-events", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body: body && typeof body === "object" ? body as Record<string, unknown> : null };
}

function reason(got: Reply, said = false): string {
  if (got.status === 401) return SIGN_IN_AGAIN;
  if (got.status === 403) return got.body?.second_factor === true ? SECOND_FACTOR : String(got.body?.problem ?? "").startsWith("Only") ? ADMINISTRATORS_ONLY : NOT_ENABLED;
  if (got.status === 409) return NOT_SET_UP;
  if (got.status === 503) return BUSY;
  if (said && (got.status === 400 || got.status === 422 || got.status === 502) && typeof got.body?.problem === "string") return got.body.problem;
  console.error(`slack tools: slack-events answered ${got.status}`);
  return FAILED;
}

const SETUP_DONE = doneBox("show_slack_setup", "Tell me when Slack's keys are saved.");
const showSetup = tool({
  name: "show_slack_setup",
  description: "Show the Slack setup card, so people can ask their fabrik agent in Slack. It shows the Slack app's manifest, with " +
    "this project's addresses, to paste into Slack at api.slack.com, and says which of the app's keys and the Anthropic API key are " +
    "saved. On it an administrator types the bot token, signing secret, client id and client secret and the Anthropic API key, or " +
    "turns Slack off. The keys go from the card into the project's Vault: never ask for them in the chat, and never pass them here. " +
    "Administrators only. " + SETUP_DONE,
  input: z.object({}),
  meta: { ui: { resourceUri: cardUri(SETUP) } },
  run: async (ctx) => {
    const got = await slack(ctx, { action: "check" });
    if (got.status === 401 || got.status === 403) return refused(reason(got));
    if (got.status !== 200 || got.body?.ok !== true) return refused(reason(got));
    const keys = got.body.keys as Record<string, string>;
    const pass = await issuePass(ctx.person, Date.now(), SETUP);
    const missing = Object.entries(keys).filter(([, v]) => v !== "set").map(([k]) => k.replace("_", " "));
    return {
      content: [{ type: "text", text: `The Slack setup card is shown. ${missing.length ? `Not saved yet: ${missing.join(", ")}.` : "Every key is saved."} ` +
        `${((got.body.channel_scopes ?? []) as unknown[]).length} scopes are open to Slack channels. ` +
        `${Number(got.body.connected_people ?? 0)} people have connected their Slack account. The person types the keys on the card. ` + SETUP_DONE }],
      structuredContent: { card: SETUP, keys, connected_people: got.body.connected_people, manifest: got.body.manifest, address: got.body.address, callback: got.body.callback,
        scopes: got.body.scopes ?? [], channel_scopes: got.body.channel_scopes ?? [] },
      ...(pass ? { _meta: { pass } } : {}),
    };
  },
});

const setupSave = appTool([SETUP], {
  name: "slack_setup_save",
  description: "Keep the Slack app's keys and the Anthropic API key, as typed on the Slack setup card. The bot token is kept once " +
    "Slack takes it, and the Anthropic key once Anthropic does. Answers what was kept, or the reason nothing was. Never a key.",
  input: z.object({
    bot_token: z.string().optional(), signing_secret: z.string().optional(), client_id: z.string().optional(),
    client_secret: z.string().optional(), anthropic_key: z.string().optional(), pass: z.string().optional(),
  }),
  run: async (ctx, { pass, ...keys }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), SETUP)) return refused(CARD_ONLY);
    const got = await slack(ctx, { action: "set_keys", ...keys });
    if (got.status !== 200 || got.body?.ok !== true) return refused(reason(got, true));
    return answer({ kept: got.body.kept });
  },
});

const turnOff = appTool([SETUP], {
  name: "slack_off",
  description: "Remove the Slack app's keys and the Anthropic API key Slack's answers use, which stops fabrik answering in Slack. " +
    "Each person's connection stays.",
  input: z.object({ pass: z.string().optional() }),
  run: async (ctx, { pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), SETUP)) return refused(CARD_ONLY);
    const got = await slack(ctx, { action: "remove_keys" });
    if (got.status === 200 && got.body?.ok === true) return answer({ removed: got.body.removed });
    return refused(reason(got));
  },
});

const channelScopesSave = appTool([SETUP], {
  name: "slack_channel_scopes_save",
  description: "Keep the scopes open to Slack channels, as ticked on the Slack setup card. A mention of the Slack app in a channel " +
    "is answered in its thread from these scopes alone, where everyone in the channel reads it. A private scope can't be one. " +
    "Administrators only.",
  input: z.object({ scopes: z.array(z.string()).max(200), pass: z.string().optional() }),
  run: async (ctx, { scopes, pass }) => {
    if (!await passHolds(pass, ctx.person, Date.now(), SETUP)) return refused(CARD_ONLY);
    const got = await slack(ctx, { action: "set_channel_scopes", scopes });
    if (got.status !== 200 || got.body?.ok !== true) return refused(reason(got, true));
    return answer({ scopes: got.body.scopes, added: got.body.added, removed: got.body.removed });
  },
});

const CONNECT_DONE = doneBox("show_slack_connect", "Tell me when you've connected Slack.");
const showConnect = tool({
  name: "show_slack_connect",
  description: "Show the Slack card: whether the person's own Slack account is connected to fabrik, so they can ask their agent in " +
    "Slack, with Connect and Disconnect. Connect opens Sign in with Slack, and connects only when Slack confirms the email the person " +
    "signs in to fabrik with. Answers in Slack only read, within the person's own access: a direct message's to them alone, and a " +
    "mention in a channel's in its thread, from the scopes open to channels alone. " + CONNECT_DONE,
  input: z.object({}),
  meta: { ui: { resourceUri: cardUri(CONNECT) } },
  run: async (ctx) => {
    const got = await slack(ctx, { action: "status" });
    if (got.status !== 200 || got.body?.ok !== true) return refused(reason(got));
    const connected = got.body.connected === true;
    const setUp = got.body.set_up === true;
    const marking = got.body.marking === true;
    const markScopes = got.body.mark_scopes === "all" || got.body.mark_scopes === "read missing" ? got.body.mark_scopes : null;
    const readMissing = marking && markScopes === "read missing";
    let link: string | null = null;
    let markLink: string | null = null;
    if (setUp && !connected) {
      const made = await slack(ctx, { action: "connect_link" });
      if (made.status === 200 && typeof made.body?.link === "string") link = made.body.link;
    }
    if (setUp && connected && (!marking || readMissing)) {
      const made = await slack(ctx, { action: "mark_link" });
      if (made.status === 200 && typeof made.body?.link === "string") markLink = made.body.link;
    }
    const again = `They press Let fabrik mark messages read on the card${markLink ? `, or open ${markLink}, which works for 10 minutes, once` : ""}.`;
    const marks = readMissing ? ` fabrik can't read where they last read, or mark their Slack messages read, until they allow it again. ${again}` :
      marking ? " fabrik marks their Slack messages read when they ask, with slack_mark_read, and reads where they last read with slack_read_points." :
      ` fabrik doesn't mark their Slack messages read yet. They press Let fabrik mark messages read on the card${markLink ? `, or open ${markLink}, which works for 10 minutes, once` : ""}.`;
    return {
      content: [{ type: "text", text: `The Slack card is shown. ${!setUp ? NOT_SET_UP : connected ? `The person's Slack account is connected.${marks}` :
        `The person's Slack account isn't connected. They press Connect on the card${link ? `, or open ${link}, which works for 10 minutes, once` : ""}.`} ` + CONNECT_DONE }],
      structuredContent: { card: CONNECT, set_up: setUp, connected, marking, mark_scopes: markScopes, ...(link ? { link } : {}), ...(markLink ? { mark_link: markLink } : {}) },
    };
  },
});

function allowAgain(got: Reply) {
  const { marking, scopes, marked, already_read, problem: why } = got.body ?? {};
  if (got.status !== 409 || (scopes !== "read missing" && marking !== false)) return null;
  const problem = String(why ?? FAILED);
  return { ...refused(problem), structuredContent: { marking: marking === true, ...(scopes ? { scopes } : {}), ...(marked ? { marked, already_read } : {}), problem } };
}

const markRead = tool({
  name: "slack_mark_read",
  description: "Mark the person's own Slack messages read, as them, when they ask. For each conversation given, Slack marks the " +
    "message at ts and every earlier one in that conversation read, for this person alone. channel is the conversation's id, " +
    "such as C0123ABCD for a channel or D0123ABCD for a direct message, and ts is the message's ts, as Slack's own connector " +
    "gives them: give the newest message you showed the person there, never a thread reply's ts. It never moves a read point " +
    "back: a conversation already read to ts or past it stays as it is, in already_read with its last_read. It can't mark one " +
    "message read and leave earlier ones unread, and it can't mark a thread's replies. It reads no message and posts nothing. marked gives what was marked, and failed names " +
    "each conversation not marked, with Slack's reason. Its error no_read_point means Slack gave no read point there, so it was " +
    "left as it is. When it answers scopes \"read missing\" or marking false, call show_slack_connect.",
  input: z.object({ marks: z.array(z.object({ channel: z.string(), ts: z.string() })).min(1).max(50) }),
  run: async (ctx, { marks }) => {
    const got = await slack(ctx, { action: "mark_read", marks });
    if (got.status === 200 && got.body?.ok === true) return answer({ marked: got.body.marked, already_read: got.body.already_read, failed: got.body.failed });
    const again = allowAgain(got);
    if (again) return again;
    if (got.status === 400) return refused(String(got.body?.problem ?? FAILED));
    return refused(reason(got));
  },
});

const readPoints = tool({
  name: "slack_read_points",
  description: "Where the person last read each Slack conversation given: its last_read, the ts of the newest message they have " +
    "read there, as Slack keeps it for them alone, and as the Slack app shows it. Give conversations as ids from Slack's own " +
    "connector, 1 to 50 at a time, such as C0123ABCD for a channel or D0123ABCD for a direct message. Read each conversation's " +
    "messages after its last_read, with oldest set to it: those are the person's unread messages. A last_read of " +
    "\"0000000000.000000\" means the person never opened that conversation, so all of it is unread: read it with " +
    "no oldest. A null last_read means Slack gave no read point: name that conversation, and don't read it. failed names each " +
    "conversation Slack refused, with its reason. It reads no message and posts nothing. When it answers scopes \"read missing\" " +
    "or marking false, call show_slack_connect.",
  input: z.object({ conversations: z.array(z.string()).min(1).max(50) }),
  run: async (ctx, { conversations }) => {
    const got = await slack(ctx, { action: "read_points", conversations });
    if (got.status === 200 && got.body?.ok === true) return answer({ points: got.body.points, failed: got.body.failed });
    const again = allowAgain(got);
    if (again) return again;
    if (got.status === 400) return refused(String(got.body?.problem ?? FAILED));
    return refused(reason(got));
  },
});

const markLink = appTool([CONNECT], {
  name: "slack_mark_link",
  description: "A new link to let fabrik mark the person's Slack messages read: Slack's own approval of the user scopes it needs, good for 10 minutes and once.",
  input: z.object({}),
  run: async (ctx) => {
    const got = await slack(ctx, { action: "mark_link" });
    if (got.status === 200 && typeof got.body?.link === "string") return answer({ link: got.body.link });
    if (got.status === 409 && got.body?.connected === false) return refused(String(got.body.problem));
    return refused(reason(got));
  },
});

const markOff = appTool([CONNECT], {
  name: "slack_mark_off",
  description: "Stop fabrik marking the person's Slack messages read: Slack takes the permission back and fabrik deletes it.",
  input: z.object({}),
  run: async (ctx) => {
    const got = await slack(ctx, { action: "mark_off" });
    if (got.status === 200 && got.body?.ok === true) return answer({ removed: got.body.removed });
    return refused(reason(got));
  },
});

const disconnect = appTool([CONNECT], {
  name: "slack_disconnect",
  description: "Disconnect the person's own Slack account from fabrik, so the Slack app answers them no more until they connect again.",
  input: z.object({}),
  run: async (ctx) => {
    const got = await slack(ctx, { action: "disconnect" });
    if (got.status === 200 && got.body?.ok === true) return answer({ removed: got.body.removed });
    return refused(reason(got));
  },
});

const connectLink = appTool([CONNECT], {
  name: "slack_connect_link",
  description: "A new Connect link for the person's own Sign in with Slack, good for 10 minutes and once.",
  input: z.object({}),
  run: async (ctx) => {
    const got = await slack(ctx, { action: "connect_link" });
    if (got.status === 200 && typeof got.body?.link === "string") return answer({ link: got.body.link });
    return refused(reason(got));
  },
});

export const SLACK_TOOLS: Tool[] = [showSetup, setupSave, channelScopesSave, turnOff, showConnect, markRead, readPoints, disconnect, connectLink, markLink, markOff];
