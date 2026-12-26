import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const PLUGIN = join(import.meta.dirname, ".."), json = (path) => JSON.parse(readFileSync(join(PLUGIN, path), "utf8"));

test("the plugin's server passes a tool to the running Moonlight, and says what to do when there is none", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "moonlight-plugin-")), heard = [];
  const moonlight = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    heard.push({ url: request.url, key: request.headers.authorization, body: JSON.parse(body) });
    response.end(JSON.stringify({ ok: true, value: { unread: [] } }));
  });
  await new Promise((ready) => moonlight.listen(0, "127.0.0.1", ready));
  const { command, args } = json(".mcp.json").mcpServers.moonlight, server = spawn(command, args.map((arg) => arg.replace("${CLAUDE_PLUGIN_ROOT}", PLUGIN)), { env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => { server.kill(); moonlight.closeAllConnections(); moonlight.close(); rmSync(home, { recursive: true, force: true }); });
  const waiting = new Map();
  createInterface({ input: server.stdout }).on("line", (line) => { const answer = JSON.parse(line); waiting.get(answer.id)(answer.result); });
  let ids = 0;
  const ask = (method, params = {}) => new Promise((done) => { const id = ++ids; waiting.set(id, done); server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });

  assert.equal((await ask("initialize", { protocolVersion: "2025-11-25" })).serverInfo.version, json(".claude-plugin/plugin.json").version);
  const { tools } = await ask("tools/list"), readOnly = (name) => tools.find((tool) => tool.name === name).annotations.readOnlyHint;
  assert.deepEqual([readOnly("catch_up"), readOnly("approvals"), readOnly("withdraw_request")], [true, true, false]);
  const off = await ask("tools/call", { name: "catch_up", arguments: {} });
  assert.deepEqual([off.isError, /AI access is off/.test(off.content[0].text)], [true, true]);

  mkdirSync(join(home, ".moonlight"));
  writeFileSync(join(home, ".moonlight", "ai.json"), JSON.stringify({ port: moonlight.address().port, key: "made-up" }));
  assert.deepEqual(JSON.parse((await ask("tools/call", { name: "catch_up", arguments: { hours: 2 } })).content[0].text), { unread: [] });
  assert.deepEqual(heard, [{ url: "/api/ai", key: "Bearer made-up", body: { tool: "catch_up", arguments: { hours: 2 } } }]);
});

test("the agent has no tool that runs a command or opens a file", () => {
  const [, tools] = /^tools: (.+)$/m.exec(readFileSync(join(PLUGIN, "agents/moonlight.md"), "utf8"));
  assert.deepEqual(tools.split(", "), ["mcp__plugin_moonlight_moonlight__*", "Skill", "ToolSearch", "AskUserQuestion"]);
});
