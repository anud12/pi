import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { registerAgentSelector } from "../selector.ts";
import { saveSlotBinding } from "../slots.ts";
import { saveAgentConfig } from "../agent-config.ts";

const tempAgentDir = mkdtempSync(path.join(tmpdir(), "selector-status-"));
process.env.PI_CODING_AGENT_DIR = tempAgentDir;
after(() => rmSync(tempAgentDir, { recursive: true, force: true }));

function harness(initialEntries = [], available = [
  { provider: "openai", id: "gpt-6-luna", name: "GPT-6 Luna" },
  { provider: "local-llama-thinking", id: "192.168.1.10_thinking", name: "Local Llama" },
]) {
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
    cwd: ".", hasUI: true, isProjectTrusted: () => false,
    modelRegistry: { getAvailable: () => [...available] },
    sessionManager: { getEntries: () => entries, getSessionFile: () => "session.jsonl" },
    ui: { notify() {}, setStatus() {}, select: async () => undefined },
  };
  const getSelected = registerAgentSelector(pi, async () => true);
  return { hooks, commands, ctx, entries, getSelected, getTools: () => tools, getModel: () => model, getThinking: () => thinking };
}

test("blank is selected initially and restores tools after selecting another agent", async () => {
  const h = harness();
  const initial = { systemPromptOptions: { sections: {} } };
  await h.hooks.before_agent_start(initial);
  assert.match(initial.systemPromptOptions.sections.selected_agent, /General-purpose assistant/);
  await h.commands.agent("project-inspect", h.ctx);
  assert.equal(h.getModel().id, "192.168.1.10_thinking");
  assert.equal(h.getThinking(), undefined);
  assert.deepEqual(h.getTools(), ["read", "write", "edit", "ls", "find", "grep", "codemode", "browser", "bash", "powershell", "user_bash", "subagent"]);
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
  const h = harness();
  await h.commands.agent("project-write", h.ctx);
  assert.equal(h.getSelected().name, "project-write");
  assert.equal(h.getModel().id, "192.168.1.10_thinking");
  assert.equal(h.getThinking(), undefined);
});

test("selection is recorded in the session entries", async () => {
  const h = harness();
  await h.commands.agent("project-inspect", h.ctx);
  assert.deepEqual(h.entries.filter((entry) => entry.customType === "subagent-selected").map((entry) => entry.data.name), ["project-inspect"]);
  await h.commands.agent("blank", h.ctx);
  assert.deepEqual(h.entries.filter((entry) => entry.customType === "subagent-selected").map((entry) => entry.data.name), ["project-inspect", "blank"]);
});

test("reload restores the selected agent and original tools", async () => {
  const before = harness();
  await before.commands.agent("project-inspect", before.ctx);
  const after = harness(before.entries);
  await after.hooks.session_start({ reason: "reload" }, after.ctx);
  assert.equal(after.getSelected().name, "project-inspect");
  await after.commands.agent("blank", after.ctx);
  assert.deepEqual(after.getTools(), ["read", "write", "edit", "ls", "find", "grep", "codemode", "browser", "bash", "powershell", "user_bash", "subagent"]);
});

test("resume restores the recorded agent of the session", async () => {
  const recorded = [{ type: "custom", customType: "subagent-selected", data: { name: "project-write" } }];
  const h = harness(recorded);
  await h.hooks.session_start({ reason: "resume", previousSessionFile: "old.jsonl" }, h.ctx);
  assert.equal(h.getSelected().name, "project-write");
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
  process.env.PI_PERMISSION_AGENT = "project-inspect";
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

test("footer displays saved slots at startup and updates executor after configuration", async () => {
  const h = harness();
  const statuses = {};
  h.ctx.ui.setStatus = (key, value) => { statuses[key] = value; };
  assert.equal(saveSlotBinding("coder", "blank_qwen"), true);
  await h.hooks.session_start({ reason: "startup" }, h.ctx);
  assert.equal(statuses["agent-slots"], "coder: blank_qwen");
  h.ctx.modelRegistry.getAvailable = () => [{ provider: "local-llama-thinking", id: "192.168.1.10_thinking" }];
  await h.commands.agent("project-dispatch", h.ctx);
  assert.match(statuses["agent-slots"], /executor: project-execute/);
  const queue = ["Executing agent — project-execute", "blank_qwen", "done"];
  h.ctx.ui.select = async () => queue.shift();
  await h.commands["configure-agent-current"]("", h.ctx);
  assert.match(statuses["agent-slots"], /executor: blank_qwen/);
  assert.match(statuses["agent-slots"], /coder: blank_qwen/);
  saveSlotBinding("coder");
  saveAgentConfig("project-dispatch", {});
});

test("an unavailable model leaves the current agent and tools unchanged", async () => {
  const h = harness([], []);
  await h.commands.agent("project-dispatch", h.ctx);
  assert.deepEqual(h.getTools(), ["read", "write", "edit", "ls", "find", "grep", "codemode", "browser", "bash", "powershell", "user_bash", "subagent"]);
  const event = { systemPromptOptions: { sections: {} } };
  await h.hooks.before_agent_start(event);
  assert.match(event.systemPromptOptions.sections.selected_agent, /General-purpose assistant/);
});
