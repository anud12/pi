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
  // The tool rules covering the server's tools live in the regular permissions.
  permissions: [{ kind: "tool", tool: "mcp__story__*", path: "**", action: "allow" }],
  mcp: {
    story: {
      command: "npm",
      args: ["run", "dev"],
    },
  },
};

test("mcp declarations validate as plain server configs", () => {
  assert.equal(validateMcpDeclarations(mcpAgent), null);
  assert.equal(validateMcpDeclarations({ ...mcpAgent, mcp: { story: { command: "npm" } } }), null);
});

test("mcp entries need a valid name and a command or url", () => {
  assert.match(
    validateMcpDeclarations({ ...mcpAgent, mcp: { "bad name": { command: "npm" } } }),
    /letters, digits, _ and -/,
  );
  assert.match(
    validateMcpDeclarations({ ...mcpAgent, mcp: { story: { args: ["run"] } } }),
    /command or url/,
  );
  assert.match(
    validateMcpDeclarations({ ...mcpAgent, mcp: { story: "npm" } }),
    /must be an object/,
  );
});

test("effective permissions are the agent's declared rules only", () => {
  const rules = effectivePermissions(mcpAgent);
  assert.ok(rules.some((rule) => rule.kind === "tool" && rule.tool === "mcp__story__*" && rule.action === "allow"));
  assert.deepEqual(effectivePermissions({ ...mcpAgent, mcp: undefined, permissions: undefined }), []);
});

test("syncing registers the agent's servers and drops the previous agent's", () => {
  const calls = { registered: [], unregistered: [] };
  const pi = {
    registerMcpServer: (name, config) => { calls.registered.push([name, config]); },
    unregisterMcpServer: (name) => { calls.unregistered.push(name); },
  };
  syncAgentMcpServers(pi, mcpAgent);
  assert.deepEqual(calls.registered.map(([name]) => name), ["story"]);
  assert.deepEqual(calls.registered[0][1], { command: "npm", args: ["run", "dev"] });
  // A legacy nested permissions array is stripped from the server config.
  const legacy = { ...mcpAgent, mcp: { story: { command: "npm", permissions: [{ kind: "tool", tool: "mcp__story__*", path: "**", action: "allow" }] } } };
  syncAgentMcpServers(pi, legacy);
  assert.deepEqual(calls.registered[1][1], { command: "npm" });
  syncAgentMcpServers(pi, undefined);
  assert.deepEqual(calls.unregistered, ["story"]);
});
