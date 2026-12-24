import assert from "node:assert/strict";
import { test } from "node:test";
import { effectivePermissions } from "../agents.ts";
import { syncAgentMcpServers } from "../mcp.ts";

const mcpAgent = {
  name: "mcp-agent",
  description: "Agent with a declared MCP server",
  systemPrompt: "prompt",
  source: "user",
  filePath: "built-in:mcp-agent",
  // MCP servers are permission rules: name is the server name, options the
  // mcp.json-style server config.
  permissions: [
    { kind: "tool", tool: "read", path: "**", action: "allow" },
    { kind: "mcp", name: "story", action: "allow", options: { command: "npm", args: ["run", "dev"] } },
  ],
};

test("mcp rules are part of the agent's effective rules", () => {
  const rules = effectivePermissions(mcpAgent);
  assert.deepEqual(rules[1], { kind: "mcp", name: "story", action: "allow", options: { command: "npm", args: ["run", "dev"] } });
});

test("syncing registers the agent's servers and drops the previous agent's", () => {
  const calls = { registered: [], unregistered: [] };
  const pi = {
    registerMcpServer: (name, config) => { calls.registered.push([name, config]); },
    unregisterMcpServer: (name) => { calls.unregistered.push(name); },
  };
  syncAgentMcpServers(pi, mcpAgent);
  assert.deepEqual(calls.registered, [["story", { command: "npm", args: ["run", "dev"] }]]);
  syncAgentMcpServers(pi, undefined);
  assert.deepEqual(calls.unregistered, ["story"]);
});

test("syncing replaces servers when the agent changes", () => {
  const calls = { registered: [], unregistered: [] };
  const pi = {
    registerMcpServer: (name, config) => { calls.registered.push([name, config]); },
    unregisterMcpServer: (name) => { calls.unregistered.push(name); },
  };
  const other = { ...mcpAgent, permissions: [{ kind: "mcp", name: "other", action: "allow", options: { url: "http://localhost:1234" } }] };
  syncAgentMcpServers(pi, mcpAgent);
  syncAgentMcpServers(pi, other);
  assert.deepEqual(calls.registered.map(([name]) => name), ["story", "other"]);
  assert.deepEqual(calls.unregistered, ["story"]);
});
