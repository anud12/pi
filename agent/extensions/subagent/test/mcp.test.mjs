import assert from "node:assert/strict";
import { test } from "node:test";
import { validateMcpDeclarations, effectivePermissions } from "../agents.ts";
import { syncAgentMcpServers } from "../mcp.ts";

const mcpAgent = {
  name: "mcp-agent",
  description: "Agent with a declared MCP server",
  systemPrompt: "prompt",
  source: "user",
  filePath: "built-in:mcp-agent",
  mcp: {
    story: {
      command: "npm",
      args: ["run", "dev"],
      permissions: [{ kind: "tool", tool: "mcp__story__*", path: "**", action: "allow" }],
    },
  },
};

test("mcp declarations validate and contribute their permissions", () => {
  assert.equal(validateMcpDeclarations(mcpAgent), null);
  const rules = effectivePermissions(mcpAgent);
  assert.ok(rules.some((rule) => rule.kind === "tool" && rule.tool === "mcp__story__*" && rule.action === "allow"));
});

test("mcp entries must declare covering permissions", () => {
  assert.match(
    validateMcpDeclarations({ ...mcpAgent, mcp: { story: { command: "npm" } } }),
    /non-empty permissions/,
  );
  assert.match(
    validateMcpDeclarations({
      ...mcpAgent,
      mcp: { story: { command: "npm", permissions: [{ kind: "tool", tool: "mcp__other__*", path: "**", action: "allow" }] } },
    }),
    /must start with mcp__story__/,
  );
  assert.match(
    validateMcpDeclarations({ ...mcpAgent, mcp: { "bad name": { command: "npm", permissions: [{ kind: "tool", action: "allow" }] } } }),
    /letters, digits, _ and -/,
  );
  assert.match(
    validateMcpDeclarations({ ...mcpAgent, mcp: { story: { permissions: [{ kind: "tool", action: "allow" }] } } }),
    /command or url/,
  );
});

test("syncing registers the agent's servers and drops the previous agent's", () => {
  const calls = { registered: [], unregistered: [] };
  const pi = {
    registerMcpServer: (name, config) => { calls.registered.push([name, config]); },
    unregisterMcpServer: (name) => { calls.unregistered.push(name); },
  };
  syncAgentMcpServers(pi, mcpAgent);
  assert.deepEqual(calls.registered.map(([name]) => name), ["story"]);
  assert.equal(calls.registered[0][1].permissions, undefined, "permissions are not part of the server config");
  syncAgentMcpServers(pi, undefined);
  assert.deepEqual(calls.unregistered, ["story"]);
});