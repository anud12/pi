import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test, after } from "node:test";

// Isolate the agent config file in a temporary agent directory.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "subagent-dispatch-exec-"));
after(() => rmSync(process.env.PI_CODING_AGENT_DIR, { recursive: true, force: true }));

const { effectivePermissions } = await import("../agents.ts");
const { loadAgentConfig, saveAgentConfig } = await import("../agent-config.ts");

// Fixture dispatcher using the same declarative pattern as a real dispatcher
// agent (select option + {{id}} placeholders), without depending on any
// agent file tracked in git.
const dispatch = {
  name: "fixture-dispatch",
  description: "Fixture dispatcher",
  systemPrompt: "Delegate the work to {{executor}}.",
  configOptions: [
    { id: "executor", label: "Executing agent", type: "select", choices: ["worker-a", "worker-b"], defaultValue: "worker-a" },
  ],
  permissions: [
    { kind: "subagent", agent: "worker-a", path: ".", action: "allow", maxConcurrent: 1 },
    { kind: "subagent", agent: "{{executor}}", path: ".", action: "allow", maxConcurrent: 1 },
    { kind: "subagent", agent: "worker-b", path: ".", action: "allow", maxConcurrent: 1 },
  ],
};

function subagentRules(agent) {
  return effectivePermissions(agent).filter((rule) => rule.kind === "subagent");
}

test("a dispatcher exposes a configurable executing agent", () => {
  const option = (dispatch.configOptions ?? []).find((candidate) => candidate.id === "executor");
  assert.ok(option, "dispatcher declares an executor option");
  assert.deepEqual(option.type, "select");
  assert.ok(option.choices.includes("worker-a"));
  assert.ok(option.choices.includes("worker-b"));
  assert.equal(option.defaultValue, "worker-a");
});

test("the executor defaults to its declared default", () => {
  saveAgentConfig("fixture-dispatch", {});
  const rules = subagentRules(dispatch);
  assert.deepEqual(rules.map((rule) => rule.agent), ["worker-a", "worker-a", "worker-b"]);
  assert.ok(rules.every((rule) => rule.maxConcurrent === 1));
});

test("configuring the executor re-points the subagent allow rule", () => {
  saveAgentConfig("fixture-dispatch", { executor: "worker-b" });
  const rules = subagentRules(dispatch);
  assert.deepEqual(rules.map((rule) => rule.agent), ["worker-a", "worker-b", "worker-b"]);
  assert.ok(rules.every((rule) => rule.maxConcurrent === 1));
  saveAgentConfig("fixture-dispatch", {});
});

test("the dispatch prompt names the executing agent via a placeholder", () => {
  assert.ok(dispatch.systemPrompt.includes("{{executor}}"));
  const render = () => {
    let prompt = dispatch.systemPrompt;
    for (const option of dispatch.configOptions ?? []) {
      const value = loadAgentConfig("fixture-dispatch")[option.id];
      if (typeof value === "string" && value.trim()) prompt = prompt.split(`{{${option.id}}}`).join(value);
    }
    return prompt;
  };
  saveAgentConfig("fixture-dispatch", { executor: "worker-b" });
  assert.ok(render().includes("worker-b"));
  assert.ok(!render().includes("{{executor}}"));
  saveAgentConfig("fixture-dispatch", {});
  assert.ok(render().includes("{{executor}}"), "placeholder remains when unset");
});