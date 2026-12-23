import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pullWhatsApp as real } from "../mcp/baileys.mjs";
import { fakeBaileys, fakeLaunchctl } from "./stand-ins.mjs";

const calls = { push: one => appendFileSync(process.env.WHATSAPP_TEST_CALLS, JSON.stringify(one) + "\n") };
const messages = () => { try { return JSON.parse(readFileSync(process.env.WHATSAPP_TEST_MESSAGES, "utf8")); } catch { return []; } };
const history = () => {
  if (!process.env.WHATSAPP_TEST_HISTORY) return { chunks: [] };
  let file = [];
  try { file = JSON.parse(readFileSync(process.env.WHATSAPP_TEST_HISTORY, "utf8")); } catch { }
  const { chunks = [], holdMs } = Array.isArray(file) ? { chunks: file } : file;
  const counter = `${process.env.WHATSAPP_TEST_HISTORY}.sent`;
  let sent = 0;
  try { sent = Number(readFileSync(counter, "utf8")) || 0; } catch { }
  sent += 1;
  writeFileSync(counter, String(sent));
  return { holdMs: sent === 1 ? holdMs : undefined, chunks: chunks.filter(c => (sent === 1 ? !c.later : c.later && sent === 2)) };
};
const groups = () => {
  try { return JSON.parse(readFileSync(process.env.WHATSAPP_TEST_GROUPS, "utf8")); } catch { return { "120363000000000001@g.us": "Family" }; }
};
const lids = { "88888888888888@lid": "447222000222:0@s.whatsapp.net" };

const accept = process.env.WHATSAPP_TEST_ACCEPT !== "no";
const lateMs = Number(process.env.WHATSAPP_TEST_LATE_MS ?? 0);
const linkTimeoutMs = Number(process.env.WHATSAPP_TEST_LINK_TIMEOUT_MS ?? 180000);

export const waitMs = Number(process.env.WHATSAPP_TEST_WAIT_MS ?? 60000);

export const pullWhatsApp = options => real({
  ...options, quietMs: Number(process.env.WHATSAPP_TEST_QUIET_MS ?? 100), historyQuietMs: Number(process.env.WHATSAPP_TEST_HISTORY_QUIET_MS ?? 180000), linkTimeoutMs,
  baileys: fakeBaileys({ messages, history: options.pair ? () => ({ chunks: [] }) : history, calls, groups: groups(), lids, accept, lateMs }),
});

const timer = fakeLaunchctl({ calls: { push: args => calls.push({ op: "launchctl", args }) }, file: `${process.env.WHATSAPP_TEST_CALLS}.launchd` });
export const launchctl = timer.run;
