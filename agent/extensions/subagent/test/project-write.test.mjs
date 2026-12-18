import assert from "node:assert/strict";
import { test } from "node:test";
import { embeddedAgents, effectivePermissions, toolsFromPermissions } from "../agents.ts";

const agents = embeddedAgents();
const writer = agents.find((agent) => agent.name === "project-write");
const dispatch = agents.find((agent) => agent.name === "project-dispatch");

test("project-write is a narrowly scoped file writer", () => {
  assert.ok(writer);
  assert.equal(writer.model, "local-llama-thinking/192.168.1.10_thinking");
  const writerTools = toolsFromPermissions(effectivePermissions(writer));
  assert.deepEqual(writerTools, ["read", "write", "edit"]);
  for (const tool of writerTools) {
    for (const path of [".", "./**", "C:/Users/acriha/.config/opencode/coordinator_notes", "C:/Users/acriha/.config/opencode/coordinator_notes/**"]) {
      assert.ok(writer.permissions.some((rule) => rule.kind === "tool" && rule.tool === tool && rule.path === path && rule.action === "allow"));
    }
  }
  assert.ok(writer.permissions.some((rule) => rule.kind === "subagent" && rule.action === "deny"));
  assert.match(writer.systemPrompt, /Do not investigate, analyze/);
  assert.match(writer.systemPrompt, /report the blocker/);
});

test("dispatcher configures writer delegation independently of other workers", () => {
  const option = dispatch.configOptions.find((item) => item.id === "writer");
  assert.equal(option.defaultValue, "project-write");
  assert.ok(option.choices.includes("blank_qwen"));
  for (const [config, expected] of [
    [{}, ["project-inspect", "project-execute", "project-write"]],
    [{ executor: "project-inspect", inspector: "blank_qwen", writer: "project-execute" }, ["blank_qwen", "project-inspect", "project-execute"]],
    [{ writer: "blank_qwen" }, ["project-inspect", "project-execute", "blank_qwen"]],
  ]) {
    const rules = effectivePermissions(dispatch, (id) => {
    const option = (dispatch.configOptions ?? []).find((candidate) => candidate.id === id);
    return config[id] ?? option?.defaultValue;
  }).filter((rule) => rule.kind === "subagent");
    assert.deepEqual(rules.map((rule) => rule.agent), expected);
    assert.ok(rules.every((rule) => rule.action === "allow" && rule.maxConcurrent === 1));
  }
  assert.match(dispatch.systemPrompt, /\{\{writer\}\}/);
  assert.match(dispatch.systemPrompt, /exact content or edits/);
});
