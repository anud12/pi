import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test, after } from "node:test";

// Isolate the slot binding file in a temporary agent directory.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "subagent-slots-"));
after(() => rmSync(process.env.PI_CODING_AGENT_DIR, { recursive: true, force: true }));

const { slotsFromAgents, resolveAgentName, loadSlotBindings, saveSlotBinding } = await import("../slots.ts");

const agents = [
  { name: "coder-anthropic", slot: "coder", source: "user", filePath: "built-in:coder-anthropic" },
  { name: "coder-openai", slot: "coder", source: "user", filePath: "built-in:coder-openai" },
  { name: "blank", source: "user", filePath: "built-in:blank" },
];

test("slotsFromAgents groups candidate agents by slot", () => {
  const slots = slotsFromAgents(agents);
  assert.deepEqual([...slots.keys()], ["coder"]);
  assert.deepEqual(slots.get("coder").map((agent) => agent.name), ["coder-anthropic", "coder-openai"]);
});

test("an exact agent name wins over a slot of the same name", () => {
  const withSameName = [...agents, { name: "coder", source: "user", filePath: "built-in:coder" }];
  const resolution = resolveAgentName(withSameName, "coder");
  assert.equal(resolution.agent?.name, "coder");
  assert.equal(resolution.error, undefined);
});

test("an unbound slot is an error listing its candidates", () => {
  const resolution = resolveAgentName(agents, "coder");
  assert.equal(resolution.agent, undefined);
  assert.match(resolution.error, /no binding/);
  assert.match(resolution.error, /coder-anthropic, coder-openai/);
});

test("an unknown name is neither an agent nor a slot", () => {
  assert.deepEqual(resolveAgentName(agents, "ghost"), {});
});

test("a bound slot resolves to the bound agent", () => {
  assert.equal(saveSlotBinding("coder", "coder-openai"), true);
  assert.deepEqual(loadSlotBindings(), { coder: "coder-openai" });
  const resolution = resolveAgentName(agents, "coder");
  assert.equal(resolution.agent?.name, "coder-openai");
});

test("a binding to an unavailable agent is an error", () => {
  assert.equal(saveSlotBinding("coder", "coder-mistral"), true);
  const resolution = resolveAgentName(agents, "coder");
  assert.equal(resolution.agent, undefined);
  assert.match(resolution.error, /bound to coder-mistral/);
  assert.match(resolution.error, /not available/);
});

test("clearing a binding removes it again", () => {
  assert.equal(saveSlotBinding("coder"), true);
  assert.deepEqual(loadSlotBindings(), {});
  const resolution = resolveAgentName(agents, "coder");
  assert.match(resolution.error, /no binding/);
});

test("the toolbar status lists bound slots as `slot: agent`, horizontally", () => {
  // Mirror the selector's toolbar formatting: bound slots only, sorted, `·`-separated.
  const toolbarStatus = (agentList) => {
    const bindings = loadSlotBindings();
    const candidates = new Set(agentList.map((agent) => agent.slot).filter(Boolean));
    return [...new Set([...Object.keys(bindings), ...candidates])]
      .sort((a, b) => a.localeCompare(b))
      .filter((slot) => bindings[slot])
      .map((slot) => `${slot}: ${bindings[slot]}`)
      .join(" · ");
  };
  saveSlotBinding("coder", "coder-openai");
  assert.equal(toolbarStatus(agents), "coder: coder-openai");
  saveSlotBinding("review", "some-reviewer");
  assert.equal(toolbarStatus(agents), "coder: coder-openai · review: some-reviewer");
  // Unbound slots are not shown.
  saveSlotBinding("coder");
  assert.equal(toolbarStatus(agents), "review: some-reviewer");
  saveSlotBinding("review");
  assert.equal(toolbarStatus(agents), "");
});
