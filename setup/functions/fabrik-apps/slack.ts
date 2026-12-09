// Ask in Slack's tools. The business's own Slack app sends each question to the slack-events hosted function, which
// answers it as the asker's own actor, within their grants, in a direct message to them alone. Each tool calls
// slack-events with the person's own sign-in, so the function's own checks decide it.
//
// show_slack_setup shows the Slack setup card, for an administrator: the app's manifest, with this project's addresses,
// to paste into Slack, and the boxes for the app's bot token, signing secret, client id and client secret and the
// Anthropic API key Slack's answers use. Each goes from the card through card_call to slack-events and into the Vault,
// never through the model. The card's pass, in its result's _meta, is signed as connections.ts signs the connections
// card's, and Save and Turn off refuse a call without one in time.
//
// show_slack_connect shows the Slack card, for anyone: whether their Slack account is connected, with Connect, a link to
// their own Sign in with Slack, good for ten minutes and once, and Disconnect. Only that sign-in ties a Slack user to an
// actor, once Slack confirms the email the person signs in to fabrik with.
//
// request_approval sends a change that needs another person's approval to that person's direct message, with Approve and
// Reject. slack-events keeps it as the requester and posts it; the approver's click records their decision as them.
// slack_approval_status says where it stands, and once approved gives the id the requester's save passes. The change
// runs only through that save, once, for the exact request approved, before the approval expires.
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

/** One call to slack-events as the person. */
async function slack(ctx: Ctx, args: Record<string, unknown>): Promise<Reply> {
  const res = await ctx.project("/functions/v1/slack-events", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body: body && typeof body === "object" ? body as Record<string, unknown> : null };
}

/** slack-events' refusal in fixed words. A 400 or 422 carries its own sentence, which names what to give and never holds
 * a key. */
function reason(got: Reply, said = false): string {
  if (got.status === 401) return SIGN_IN_AGAIN;
  if (got.status === 403) return got.body?.second_factor === true ? SECOND_FACTOR : String(got.body?.problem ?? "").startsWith("Only") ? ADMINISTRATORS_ONLY : NOT_ENABLED;
  if (got.status === 409) return NOT_SET_UP;
  if (said && got.status === 404 && typeof got.body?.problem === "string") return got.body.problem;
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
        `${Number(got.body.connected_people ?? 0)} people have connected their Slack account. The person types the keys on the card. ` + SETUP_DONE }],
      structuredContent: { card: SETUP, keys, connected_people: got.body.connected_people, manifest: got.body.manifest, address: got.body.address, callback: got.body.callback, interact: got.body.interact },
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

const CONNECT_DONE = doneBox("show_slack_connect", "Tell me when you've connected Slack.");
const showConnect = tool({
  name: "show_slack_connect",
  description: "Show the Slack card: whether the person's own Slack account is connected to fabrik, so they can ask their agent in " +
    "Slack, with Connect and Disconnect. Connect opens Sign in with Slack, and connects only when Slack confirms the email the person " +
    "signs in to fabrik with. Answers in Slack come to the person alone, in a direct message, within their own access, and only read. " + CONNECT_DONE,
  input: z.object({}),
  meta: { ui: { resourceUri: cardUri(CONNECT) } },
  run: async (ctx) => {
    const got = await slack(ctx, { action: "status" });
    if (got.status !== 200 || got.body?.ok !== true) return refused(reason(got));
    const connected = got.body.connected === true;
    const setUp = got.body.set_up === true;
    let link: string | null = null;
    if (setUp && !connected) {
      const made = await slack(ctx, { action: "connect_link" });
      if (made.status === 200 && typeof made.body?.link === "string") link = made.body.link;
    }
    return {
      content: [{ type: "text", text: `The Slack card is shown. ${!setUp ? NOT_SET_UP : connected ? "The person's Slack account is connected." :
        `The person's Slack account isn't connected. They press Connect on the card${link ? `, or open ${link}, which works for 10 minutes, once` : ""}.`} ` + CONNECT_DONE }],
      structuredContent: { card: CONNECT, set_up: setUp, connected, ...(link ? { link } : {}) },
    };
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

const requestApproval = tool({
  name: "request_approval",
  description: "Send a change to another person's Slack for their approval, when the person who must approve it isn't the one in this " +
    "session: a save the person holds no grant for, a save by an actor whose every save needs approval, or a deletion. Give request " +
    "exactly as the change's preview gave it (save_record with preview true, or fabrik_preview_deletion), the approver's sign-in email " +
    "and why, in a sentence the approver reads. The approver must be an administrator, or the scope's owner in a private scope, who has " +
    "connected their Slack account on the Slack card. They get a direct message from the business's Slack app with the change and " +
    "Approve and Reject. Nothing changes when they approve: once slack_approval_status says approved, save the same request, unchanged, " +
    "with fabrik_save_version, or fabrik_delete_record for a deletion, passing its authorisation_id. That works once, within 72 hours.",
  input: z.object({
    request: z.record(z.string(), z.unknown()).describe("The change's exact request, as its preview gave it"),
    approver_email: z.string().max(320).describe("The approver's sign-in email"),
    reason: z.string().max(2000).describe("Why the change is asked for, in a sentence the approver reads"),
  }),
  run: async (ctx, args) => {
    const got = await slack(ctx, { action: "request_approval", ...args });
    if (got.status !== 200 || got.body?.ok !== true) return refused(reason(got, true));
    return {
      content: [{ type: "text", text: `Sent to ${got.body.approver_name} in Slack, for their approval, until ${got.body.expires_at}. ` +
        `Once slack_approval_status with approval_id ${got.body.approval_id} says approved, save the same request with its authorisation_id.` }],
      structuredContent: { approval_id: got.body.approval_id, approver_name: got.body.approver_name, state: "pending", expires_at: got.body.expires_at },
    };
  },
});

const approvalStatus = tool({
  name: "slack_approval_status",
  description: "Where an approval sent to Slack with request_approval stands: pending, approved, rejected or expired, for its requester " +
    "or its approver. Once approved it gives authorisation_id, which the requester's save of the same request passes as p_authorisation_id.",
  input: z.object({ approval_id: z.string().uuid().describe("The approval's id, as request_approval gave it") }),
  run: async (ctx, { approval_id }) => {
    const got = await slack(ctx, { action: "approval_status", approval_id });
    if (got.status !== 200 || got.body?.ok !== true) return refused(reason(got, true));
    const { ok: _ok, ...status } = got.body;
    return answer(status);
  },
});

/** Ask in Slack's and Approvals sent to Slack's tools, in the order Claude lists them. */
export const SLACK_TOOLS: Tool[] = [showSetup, setupSave, turnOff, showConnect, disconnect, connectLink, requestApproval, approvalStatus];
