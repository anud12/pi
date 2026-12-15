import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test, after } from "node:test";

// Isolate the agent config file in a temporary agent directory.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(path.join(tmpdir(), "subagent-dispatch-exec-"));
after(() => rmSync(process.env.PI_CODING_AGENT_DIR, { recursive: true, force: true }));

const { embeddedAgents, effectivePermissions } = await import("../agents.ts");
const { loadAgentConfig, saveAgentConfig } = await import("../agent-config.ts");

const dispatch = embeddedAgents().find((agent) => agent.name === "project-dispatch");

function subagentRules(agent) {
  return effectivePermissions(agent).filter((rule) => rule.kind === "subagent");
}

test("project-dispatch exposes a configurable executing agent", () => {
  const option = (dispatch.configOptions ?? []).find((candidate) => candidate.id === "executor");
  assert.ok(option, "dispatch declares an executor option");
  assert.deepEqual(option.type, "select");
  assert.ok(option.choices.includes("project-execute"));
  assert.ok(option.choices.includes("project-inspect"));
  assert.equal(option.defaultValue, "project-execute");
});

test("the executor defaults to project-execute", () => {
  saveAgentConfig("project-dispatch", {});
  const rules = subagentRules(dispatch);
  assert.deepEqual(rules.map((rule) => rule.agent), ["project-inspect", "project-execute", "project-write"]);
  assert.ok(rules.every((rule) => rule.maxConcurrent === 1));
});

test("configuring the executor re-points the subagent allow rule", () => {
  saveAgentConfig("project-dispatch", { executor: "project-inspect" });
  const rules = subagentRules(dispatch);
  assert.deepEqual(rules.map((rule) => rule.agent), ["project-inspect", "project-inspect", "project-write"]);
  assert.ok(rules.every((rule) => rule.maxConcurrent === 1));
  saveAgentConfig("project-dispatch", {});
});

test("the dispatch prompt names the executing agent via a placeholder", () => {
  assert.ok(dispatch.systemPrompt.includes("{{executor}}"));
  const render = () => {
    let prompt = dispatch.systemPrompt;
    for (const option of dispatch.configOptions ?? []) {
      const value = loadAgentConfig("project-dispatch")[option.id];
      if (typeof value === "string" && value.trim()) prompt = prompt.split(`{{${option.id}}}`).join(value);
    }
    return prompt;
  };
  saveAgentConfig("project-dispatch", { executor: "project-inspect" });
  assert.ok(render().includes("project-inspect"));
  assert.ok(!render().includes("{{executor}}"));
  saveAgentConfig("project-dispatch", {});
  assert.ok(render().includes("{{executor}}"), "placeholder remains when unset");
});
