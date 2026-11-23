import assert from "node:assert/strict";
import { test } from "node:test";
import { discoverAgents } from "../agents.ts";

test("embedded agents have unique names and usable definitions", () => {
  const { agents } = discoverAgents(".", "user");
  assert.deepEqual(agents.map((agent) => agent.name), [
    "blank", "project-dispatch", "project-execute", "project-inspect", "agent-config", "pi-customize",
  ]);
  assert.equal(new Set(agents.map((agent) => agent.name)).size, agents.length);
  for (const agent of agents) {
    assert.ok(agent.description);
    assert.ok(agent.systemPrompt);
  }
});

test("blank permits all action kinds", () => {
  const blank = discoverAgents(".", "user").agents.find((agent) => agent.name === "blank");
  assert.deepEqual(blank.permissions, [
    { kind: "tool", action: "allow" },
    { kind: "command", action: "allow" },
    { kind: "subagent", action: "allow" },
  ]);
});

test("dispatcher can use notes tools and delegate to project agents", () => {
  const dispatcher = discoverAgents(".", "user").agents.find((agent) => agent.name === "project-dispatch");
  const tools = ["read", "grep", "find", "ls", "write"];
  assert.deepEqual(dispatcher.tools, [...tools, "subagent"]);
  for (const tool of tools) {
    for (const suffix of ["", "/**"]) {
      assert.ok(dispatcher.permissions.some((rule) => rule.kind === "tool" && rule.tool === tool && rule.path === `C:/Users/acriha/.config/opencode/coordinator_notes${suffix}` && rule.action === "allow"));
    }
  }
  for (const [agent, maxConcurrent] of [["project-execute", 1], ["project-inspect", 4]]) {
    assert.ok(dispatcher.permissions.some((rule) => rule.kind === "subagent" && rule.agent === agent && rule.action === "allow" && rule.maxConcurrent === maxConcurrent));
  }
});

test("project workers allow project and handoff paths and unrestricted commands", () => {
  const agents = discoverAgents(".", "user").agents;
  for (const name of ["project-execute", "project-inspect"]) {
    const agent = agents.find((item) => item.name === name);
    assert.equal(agent.tools, undefined);
    for (const path of [".", "./**", "C:/Users/acriha/.config/opencode/coordinator_notes", "C:/Users/acriha/.config/opencode/coordinator_notes/**"]) {
      assert.ok(agent.permissions.some((rule) => rule.kind === "tool" && rule.path === path && rule.action === "allow"));
    }
    assert.ok(agent.permissions.some((rule) => rule.kind === "command" && rule.action === "allow" && rule.command === undefined));
    assert.ok(agent.permissions.some((rule) => rule.kind === "subagent" && rule.action === "deny" && rule.agent === undefined));
  }
  assert.equal(agents.find((agent) => agent.name === "project-inspect").model, "openai/gpt-6-luna:off");
});

test("agent-config declares scoped permissions", () => {
  const agent = discoverAgents(".", "user").agents.find((item) => item.name === "agent-config");
  assert.ok(agent.permissions.some((rule) => rule.kind === "tool" && rule.tool === "read" && rule.path.endsWith("/subagent/**")));
  assert.ok(agent.permissions.some((rule) => rule.kind === "command" && rule.command === "npm --prefix C:/Users/acriha/.pi/agent/extensions/subagent test"));
});

test("pi-customize inherits the model and declares scoped file and approval permissions", () => {
  const agent = discoverAgents(".", "user").agents.find((item) => item.name === "pi-customize");
  assert.equal(agent.model, undefined);
  for (const tool of ["read", "edit", "write"]) {
    assert.ok(agent.permissions.some((rule) => rule.kind === "tool" && rule.tool === tool && rule.path === "C:/Users/acriha/.pi/**" && rule.action === "allow"));
  }
  for (const tool of ["bash", "powershell"]) {
    assert.ok(agent.permissions.some((rule) => rule.kind === "command" && rule.tool === tool && rule.command === "*" && rule.action === "ask"));
  }
  assert.deepEqual(agent.permissions.at(-1), {
    kind: "command",
    tool: "bash",
    command: "npm --prefix C:/Users/acriha/.pi/agent/extensions/subagent test",
    action: "allow",
  });
});

test("project scope does not load external agent definitions", () => {
  assert.deepEqual(discoverAgents(".", "project").agents, []);
  assert.equal(discoverAgents(".", "both").agents.length, 6);
});
