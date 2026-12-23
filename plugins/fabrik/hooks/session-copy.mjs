import { readFileSync } from "node:fs";
import { join } from "node:path";

const COMMAND = /^\s*<(bash-input|bash-stdout|bash-stderr|local-command-stdout|local-command-stderr|local-command-caveat|command-name|command-message|command-args)>/;
const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

export const UPLOADED = ".uploaded.json";

export function uploaded(sessionsFolder) {
  try { return JSON.parse(readFileSync(join(sessionsFolder, UPLOADED), "utf-8")) ?? {}; } catch { return {}; }
}

const pad = n => String(n).padStart(2, "0");
export const localTime = iso => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function written(line) {
  const content = line.message?.content;
  let parts = [];
  if (typeof content === "string") parts = [content];
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
      else if (block?.type === "image" && line.type === "user") parts.push("(a picture)");
    }
  }
  const text = parts.filter(p => !COMMAND.test(p)).join("\n\n").replace(REMINDER, "").trim();
  return text === "(a picture)" ? "" : text;
}

export function readSession(jsonlPath) {
  const turns = [];
  let title = "", id = "", first = "";
  for (const raw of readFileSync(jsonlPath, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    let line;
    try { line = JSON.parse(raw); } catch { continue; }
    if (line.type === "custom-title" && line.customTitle) title = line.customTitle;
    if (!id && line.sessionId) id = line.sessionId;
    if (line.type !== "user" && line.type !== "assistant") continue;
    if (line.isSidechain || line.isMeta || line.isCompactSummary) continue;
    if (!first && line.timestamp) first = line.timestamp;
    const text = written(line);
    if (!text) continue;
    const who = line.type === "user" ? "Person" : "Agent";
    const last = turns.at(-1);
    if (last && last.who === who) last.text += `\n\n${text}`;
    else turns.push({ who, time: line.timestamp ?? "", text });
  }
  return { title, id, first, turns };
}

export function copyName({ title, id, first }) {
  const slug = (title || "session").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "session";
  return `${localTime(first).slice(0, 10) || "undated"}-${slug}-${id.slice(0, 8)}.md`;
}

export function copySession(jsonlPath) {
  const session = readSession(jsonlPath);
  if (session.turns.length === 0) return null;
  const lines = [`# ${session.title || "Session"}`, "", `Session ${session.id}, from ${localTime(session.first)}.`];
  for (const turn of session.turns) lines.push("", `## ${turn.who} · ${localTime(turn.time)}`, "", turn.text);
  return { name: copyName(session), text: lines.join("\n") + "\n" };
}
