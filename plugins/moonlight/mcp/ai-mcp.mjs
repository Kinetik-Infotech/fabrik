#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { INSTRUCTIONS, TOOLS } from "./ai-tools.js";

const REVISIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"], WITHIN = 120_000;
const folder = process.argv[2] ?? join(homedir(), ".moonlight"), { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const says = (text, isError = false) => ({ content: [{ type: "text", text }], ...(isError && { isError: true }) });

async function ask(tool, args) {
  let door;
  try { door = JSON.parse(readFileSync(join(folder, "ai.json"), "utf8")); } catch { return says("Moonlight isn't running, or AI access is off. Ask the person to start Moonlight and turn on AI access in its Settings.", true); }
  let answer;
  try {
    const response = await fetch(`http://127.0.0.1:${door.port}/api/ai`, { method: "POST", headers: { authorization: `Bearer ${door.key}`, "content-type": "application/json" }, body: JSON.stringify({ tool, arguments: args }), signal: AbortSignal.timeout(WITHIN) });
    if (response.status === 401) return says("AI access is off. Ask the person to turn it on in Moonlight's Settings.", true);
    answer = await response.json();
  } catch { return says("Moonlight isn't answering. Ask the person to start it.", true); }
  if (!answer.ok) return says(answer.error ?? "That didn't work", true);
  const { picture, ...rest } = answer.value;
  return picture ? { content: [{ type: "image", data: picture.data, mimeType: picture.type }, ...says(JSON.stringify(rest)).content] } : says(JSON.stringify(answer.value));
}

const methods = {
  initialize: ({ protocolVersion }) => ({ protocolVersion: REVISIONS.includes(protocolVersion) ? protocolVersion : REVISIONS[0], capabilities: { tools: {} }, serverInfo: { name: "moonlight", title: "Moonlight", version }, instructions: INSTRUCTIONS }),
  ping: () => ({}),
  "tools/list": () => ({ tools: TOOLS }),
  "tools/call": ({ name, arguments: args }) => ask(name, args ?? {}),
};

const pending = new Set();
async function hear(line) {
  let asked;
  try { asked = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: "Parse error" } }); }
  if (asked === null || typeof asked !== "object" || typeof asked.method !== "string") return asked?.id === undefined ? null : send({ id: asked.id, error: { code: -32600, message: "Invalid request" } });
  if (asked.id === undefined) return;
  if (!Object.hasOwn(methods, asked.method)) return send({ id: asked.id, error: { code: -32601, message: "Method not found" } });
  try { send({ id: asked.id, result: await methods[asked.method](asked.params ?? {}) }); } catch { send({ id: asked.id, error: { code: -32603, message: "Internal error" } }); }
}
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => { if (line.trim()) { const work = hear(line).finally(() => pending.delete(work)); pending.add(work); } });
lines.on("close", async () => { await Promise.all(pending); process.exit(0); });
