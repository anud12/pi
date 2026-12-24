import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { registerAgentSelector } from "../selector.ts";
import { saveSlotBinding } from "../slots.ts";

const tempAgentDir = mkdtempSync(path.join(tmpdir(), "selector-status-"));
process.env.PI_CODING_AGENT_DIR = tempAgentDir;
after(() => rmSync(tempAgentDir, { recursive: true, force: true }));

function harness(initialEntries = [], available = [
  { provider: "openai", id: "gpt-6-luna", name: "GPT-6 Luna" },
  { provider: "local-llama-thinking", id: "192.168.1.10_thinking", name: "Local Llama" },
  { provider: "local", id: "192.168.1.10", name: "Local Qwen" },
], cwd = ".") {
  const hooks = {};
  const commands = {};
  const entries = [...initialEntries];
  let tools = ["read", "write", "edit", "ls", "find", "grep", "codemode", "browser", "bash", "powershell", "user_bash", "subagent"];
  let model;
  let thinking;
  const pi = {
    on: (name, handler) => { hooks[name] = handler; },
    registerCommand: (name, options) => { commands[name] = options.handler; },
    getActiveTools: () => [...tools],
    setActiveTools: (next) => { tools = [...next]; },
    setModel: async (next) => { model = next; return true; },
    setThinkingLevel: (next) => { thinking = next; },
    appendEntry: (customType, data) => { entries.push({ type: "custom", customType, data }); },
  };
  const ctx = {
    cwd: cwd, hasUI: true, isProjectTrusted: () => false,
    modelRegistry: { getAvailable: () => [...available] },
    sessionManager: { getEntries: () => entries, getSessionFile: () => "session.jsonl" },
    ui: { notify() {}, setStatus() {}, select: async () => undefined },
  };
  const getSelected = registerAgentSelector(pi, async () => true);
  return { hooks, commands, ctx, entries, getSelected, getTools: () => tools, getModel: () => model, getThinking: () => thinking };
}

// A project-local (.pi_local) package supplying a second selectable agent, so
// selector behaviour can be tested without depending on tracked agent files.
const fixtureRoot = mkdtempSync(path.join(tmpdir(), "selector-fixture-"));
{
  const local = path.join(fixtureRoot, ".pi_local", "src");
  mkdirSync(local, { recursive: true });
  writeFileSync(path.join(fixtureRoot, ".pi_local", "package.json"), "{}");
  writeFileSync(path.join(local, "index.ts"), `export default ${JSON.stringify({
    name: "fixture-worker",
    description: "Fixture inspection agent",
    systemPrompt: "You are an inspection agent.",
    model: "local-llama-thinking/192.168.1.10_thinking",
    permissions: [
      { kind: "tool", tool: "read", path: ".", action: "allow" },
      { kind: "tool", tool: "read", path: "./**", action: "allow" },
      { kind: "command", tool: "bash", command: "**", path: ".", action: "allow" },
      { kind: "subagent", action: "allow", agent: "worker-a", path: ".", maxConcurrent: 1 },
    ],
  })};`);
}
after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

test("blank is selected initially and restores tools after selecting another agent", async () => {
  const h = harness([], undefined, fixtureRoot);
  const initial = { systemPromptOptions: { sections: {} } };
  await h.hooks.before_agent_start(initial);
  assert.match(initial.systemPromptOptions.sections.selected_agent, /General-purpose assistant/);
  await h.commands.agent("fixture-worker", h.ctx);
  assert.equal(h.getModel().id, "192.168.1.10_thinking");
  assert.equal(h.getThinking(), undefined);
  assert.deepEqual(h.getTools(), ["read", "bash", "subagent"]);
  const event = { systemPromptOptions: { sections: {} } };
  await h.hooks.before_agent_start(event);
  assert.match(event.systemPromptOptions.sections.selected_agent, /inspection agent/);
  await h.commands.agent("blank", h.ctx);
  assert.deepEqual(h.getTools(), ["read", "write", "edit", "ls", "find", "grep", "codemode", "browser", "bash", "powershell", "user_bash", "subagent"]);
  const next = { systemPromptOptions: { sections: {} } };
  await h.hooks.before_agent_start(next);
  assert.match(next.systemPromptOptions.sections.selected_agent, /General-purpose assistant/);
});

test("selecting an agent resolves its configured model", async () => {
  const h = harness([], undefined, fixtureRoot);
  await h.commands.agent("fixture-worker", h.ctx);
  assert.equal(h.getSelected().name, "fixture-worker");
  assert.equal(h.getModel().id, "192.168.1.10_thinking");
  assert.equal(h.getThinking(), undefined);
});

test("selection is recorded in the session entries", async () => {
  const h = harness([], undefined, fixtureRoot);
  await h.commands.agent("fixture-worker", h.ctx);
  assert.deepEqual(h.entries.filter((entry) => entry.customType === "subagent-selected").map((entry) => entry.data.name), ["fixture-worker"]);
  await h.commands.agent("blank", h.ctx);
  assert.deepEqual(h.entries.filter((entry) => entry.customType === "subagent-selected").map((entry) => entry.data.name), ["fixture-worker", "blank"]);
});

test("reload restores the selected agent and original tools", async () => {
  const before = harness([], undefined, fixtureRoot);
  await before.commands.agent("fixture-worker", before.ctx);
  const after = harness(before.entries, undefined, fixtureRoot);
  await after.hooks.session_start({ reason: "reload" }, after.ctx);
  assert.equal(after.getSelected().name, "fixture-worker");
  await after.commands.agent("blank", after.ctx);
  assert.deepEqual(after.getTools(), ["read", "write", "edit", "ls", "find", "grep", "codemode", "browser", "bash", "powershell", "user_bash", "subagent"]);
});

test("resume restores the recorded agent of the session", async () => {
  const recorded = [{ type: "custom", customType: "subagent-selected", data: { name: "fixture-worker" } }];
  const h = harness(recorded, undefined, fixtureRoot);
  await h.hooks.session_start({ reason: "resume", previousSessionFile: "old.jsonl" }, h.ctx);
  assert.equal(h.getSelected().name, "fixture-worker");
});

test("a session without a recorded selection keeps the default agent", async () => {
  const h = harness();
  await h.hooks.session_start({ reason: "startup" }, h.ctx);
  assert.equal(h.getSelected().name, "blank");
});

test("restore warns if the recorded agent no longer exists", async () => {
  const recorded = [{ type: "custom", customType: "subagent-selected", data: { name: "removed-agent" } }];
  const h = harness(recorded);
  const messages = [];
  h.ctx.ui.notify = (message, level) => messages.push({ message, level });
  await h.hooks.session_start({ reason: "reload" }, h.ctx);
  assert.equal(h.getSelected().name, "blank");
  assert.ok(messages.some((item) => item.level === "warning" && item.message.includes("removed-agent")));
});

test("delegated processes retain their own agent identity", async () => {
  const previous = process.env.PI_PERMISSION_AGENT;
  process.env.PI_PERMISSION_AGENT = "fixture-worker";
  try {
    const h = harness();
    const event = { systemPromptOptions: { sections: {} } };
    await h.hooks.before_agent_start(event);
    assert.equal(event.systemPromptOptions.sections.selected_agent, undefined);
  } finally {
    if (previous === undefined) delete process.env.PI_PERMISSION_AGENT;
    else process.env.PI_PERMISSION_AGENT = previous;
  }
});

test("footer displays saved slots at startup and clears them on unbind", async () => {
  const h = harness([], undefined, fixtureRoot);
  const statuses = {};
  h.ctx.ui.setStatus = (key, value) => { statuses[key] = value; };
  // blank declares `slot: worker`, so its slot stays listed even when unbound.
  assert.equal(saveSlotBinding("coder", "fixture-worker"), true);
  await h.hooks.session_start({ reason: "startup" }, h.ctx);
  assert.equal(statuses["agent-slots"], "coder: fixture-worker · worker: (unbound)");
  saveSlotBinding("coder");
  saveSlotBinding("worker", "blank");
  await h.hooks.session_start({ reason: "startup" }, h.ctx);
  assert.equal(statuses["agent-slots"], "worker: blank");
  saveSlotBinding("worker");
  await h.hooks.session_start({ reason: "startup" }, h.ctx);
  assert.equal(statuses["agent-slots"], "worker: (unbound)");
});

test("an unavailable model leaves the current agent and tools unchanged", async () => {
  const h = harness([], [], fixtureRoot);
  await h.commands.agent("fixture-worker", h.ctx);
  assert.deepEqual(h.getTools(), ["read", "write", "edit", "ls", "find", "grep", "codemode", "browser", "bash", "powershell", "user_bash", "subagent"]);
  const event = { systemPromptOptions: { sections: {} } };
  await h.hooks.before_agent_start(event);
  assert.match(event.systemPromptOptions.sections.selected_agent, /General-purpose assistant/);
});
