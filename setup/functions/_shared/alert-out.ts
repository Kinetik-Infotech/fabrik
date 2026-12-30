import type postgres from "npm:postgres@3.4.9";

export type AlertItem = { title: string; link?: string; text?: string };
export type Alert = { title: string; items: AlertItem[] };
export type Place = { kind: string; address: string };
export type Outcome = { state: "sent" } | { state: "failed" | "unsure"; problem: string };

export const MAX_ALERT = 3000;
export const NOT_SET_UP = "Slack isn't set up for fabrik yet. An administrator sets it up on the Slack setup card.";
export const NOT_CONNECTED = "Your Slack account isn't connected to fabrik. Connect it on the Slack card first.";
export const UNSURE = "Slack didn't confirm it, so the message may or may not have arrived. Look in Slack before sending it again.";
const MAY_HAVE_POSTED = new Set(["internal_error", "fatal_error"]);
const REASONS: Record<string, string> = {
  not_in_channel: "Add the app to the channel first: in that channel in Slack, type /invite and the app's name.",
  channel_not_found: "The app can't see that channel. Check the channel, then type /invite and the app's name there.",
  is_archived: "That channel is archived in Slack.",
  user_not_found: NOT_CONNECTED,
  invalid_auth: "Slack no longer takes the app's token. An administrator types a new one on the Slack setup card.",
  account_inactive: "Slack no longer takes the app's token. An administrator types a new one on the Slack setup card.",
  token_revoked: "Slack no longer takes the app's token. An administrator types a new one on the Slack setup card.",
  restricted_action: "Your Slack workspace doesn't let the app post there.",
  ratelimited: "Slack is busy. Try again in a minute.",
};

type Slack = { ok: boolean; error?: string; channel?: unknown };
export const seam = {
  slack: async (method: string, args: Record<string, unknown>, token: string): Promise<Slack> => {
    const res = await fetch(`https://slack.com/api/${method}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(args), signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 429) return { ok: false, error: "ratelimited" };
    return await res.json();
  },
};

const escaped = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const oneLine = (text: string) => escaped(text.replace(/\s+/g, " ").trim());

export function linkOf(link: string): string | null {
  let url: URL;
  try { url = new URL(link); } catch { return null; }
  return url.protocol === "https:" && !url.username && !url.password ? escaped(url.href.replaceAll("|", "%7C")) : null;
}

export function alertProblem(a: Alert): string | null {
  if (!a.title.trim()) return "Give the alert a title.";
  const length = a.title.length + a.items.reduce((n, i) => n + i.title.length + (i.link?.length ?? 0) + (i.text?.length ?? 0), 0);
  if (length > MAX_ALERT) return `An alert holds ${MAX_ALERT} characters at most, and this one has ${length}. Shorten it.`;
  const bad = a.items.find((i) => i.link !== undefined && linkOf(i.link) === null);
  return bad ? `The link of "${bad.title.slice(0, 80)}" doesn't start https://, so nothing was sent.` : null;
}

export function slackText(a: Alert): string {
  const items = a.items.map((i) => {
    const title = oneLine(i.title), text = escaped((i.text ?? "").trim());
    return `• ${i.link ? `<${linkOf(i.link)}|${title}>` : title}${text ? `\n${text}` : ""}`;
  });
  return [`*${oneLine(a.title)}*`, ...items].join("\n\n");
}

async function botToken(sql: postgres.Sql): Promise<string> {
  const [row] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'slack_bot_token'`;
  return row?.decrypted_secret ?? "";
}

async function slackUser(sql: postgres.Sql, person: string): Promise<string | null> {
  const [row] = await sql`select p.slack_user from fabrik_private.slack_person p join fabrik.actor a on a.actor_id = p.actor_id
    where a.auth_user_id = ${person}::uuid order by p.at desc limit 1`;
  return row?.slack_user ?? null;
}

export async function slackReady(sql: postgres.Sql, person: string, kind: string): Promise<string | null> {
  if (!await botToken(sql)) return NOT_SET_UP;
  return kind === "slack_me" && !await slackUser(sql, person) ? NOT_CONNECTED : null;
}

const failed = (error: string | undefined): Outcome => ({ state: "failed", problem: REASONS[error ?? ""] ?? `Slack refused the message: ${String(error ?? "no reason given").slice(0, 80)}.` });

export async function sendSlack(sql: postgres.Sql, person: string, place: Place, text: string): Promise<Outcome> {
  const token = await botToken(sql);
  if (!token) return { state: "failed", problem: NOT_SET_UP };
  let channel = place.address;
  if (place.kind === "slack_me") {
    const user = await slackUser(sql, person);
    if (!user) return { state: "failed", problem: NOT_CONNECTED };
    let opened: Slack;
    try { opened = await seam.slack("conversations.open", { users: user }, token); }
    catch { return { state: "failed", problem: "Slack didn't answer. Try again in a minute." }; }
    channel = String((opened.channel as { id?: string } | undefined)?.id ?? "");
    if (!opened.ok || !channel) return failed(opened.error);
  }
  try {
    const posted = await seam.slack("chat.postMessage", { channel, text, unfurl_links: false, unfurl_media: false }, token);
    if (posted.ok) return { state: "sent" };
    return MAY_HAVE_POSTED.has(posted.error ?? "") ? { state: "unsure", problem: UNSURE } : failed(posted.error);
  } catch { return { state: "unsure", problem: UNSURE }; }
}
