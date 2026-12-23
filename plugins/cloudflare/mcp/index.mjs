#!/usr/bin/env node
import { TOOLS } from "./lib/tools.mjs";
import { credentials } from "./lib/api.mjs";
import { toolsForProfile } from "./lib/policy.mjs";

let PROFILE_TOOLS;
try {
  PROFILE_TOOLS = toolsForProfile(TOOLS);
} catch (err) {
  process.stderr.write(`[cloudflare] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(78);
}
const TOOL_BY_NAME = new Map(PROFILE_TOOLS.map(tool => [tool.name, tool]));

const SERVER = { name: "fabrik-cloudflare", version: "0.1.0" };
const DEFAULT_PROTOCOL = "2025-06-18";

const send = msg => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

const asContent = payload => ({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });

async function callTool(name, args) {
  const tool = TOOL_BY_NAME.get(name);
  if (!tool) return asContent({ ok: false, result: null, problem: `No such tool: ${name}` });

  const c = await credentials();
  if (!c.ok) return asContent({ ok: false, result: null, problem: c.problem });

  try {
    const out = await tool.handler({ token: c.creds.token, accountId: c.creds.accountId }, args ?? {});
    return asContent(out);
  } catch (err) {
    return asContent({ ok: false, result: null, problem: `${name} failed: ${err instanceof Error ? err.message : String(err)}` });
  }
}

async function handle(msg) {
  const { id, method, params } = msg;

  if (method === "initialize") {
    return reply(id, {
      protocolVersion: params?.protocolVersion ?? DEFAULT_PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: SERVER,
    });
  }
  if (method === "notifications/initialized" || id === undefined) return;

  if (method === "tools/list") {
    return reply(id, { tools: PROFILE_TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.schema })) });
  }
  if (method === "tools/call") {
    return reply(id, await callTool(params?.name, params?.arguments));
  }
  if (method === "ping") return reply(id, {});
  if (method === "resources/list") return reply(id, { resources: [] });
  if (method === "prompts/list") return reply(id, { prompts: [] });

  return fail(id, -32601, `Method not found: ${method}`);
}

let buffer = "";
let inFlight = 0;
let ended = false;
const settle = () => { if (ended && inFlight === 0) process.exit(0); };

process.stdin.setEncoding("utf-8");
process.stdin.on("data", async chunk => {
  inFlight += 1;
  buffer += chunk;
  try {
  let nl;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); }
    catch { continue; }
    try { await handle(msg); }
    catch (err) {
      if (msg?.id !== undefined) fail(msg.id, -32603, err instanceof Error ? err.message : String(err));
    }
  }
  } finally {
    inFlight -= 1;
    settle();
  }
});
process.stdin.on("end", () => { ended = true; settle(); });
