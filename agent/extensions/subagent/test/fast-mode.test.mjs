import test from "node:test";
import assert from "node:assert/strict";
import subagentExtension from "../index.ts";
import { parseModelSpec } from "../model-spec.ts";

test("fast model syntax preserves thinking and leaves ordinary models untouched", () => {
  assert.deepEqual(parseModelSpec("openai/gpt-6-luna:low:fast"), { model: "openai/gpt-6-luna:low", provider: "openai", reference: "gpt-6-luna", thinking: "low", fast: true });
  assert.equal(parseModelSpec("openai/gpt-6-luna:fast").fast, true);
  assert.equal(parseModelSpec("openai/gpt-6-luna:low").fast, false);
  assert.equal(parseModelSpec("other/model:fast").fast, false);
});

test("priority service tier is scoped to the selected OpenAI model", () => {
  const handlers = {};
  subagentExtension({ on(name, handler) { handlers[name] = handler; }, registerCommand() {}, registerShortcut() {}, registerTool() {} });
  const hook = handlers.before_provider_request;
  const prior = process.env.PI_SUBAGENT_OPENAI_FAST;
  const priorAgent = process.env.PI_PERMISSION_AGENT;
  process.env.PI_PERMISSION_AGENT = "project-write";
  try {
    const event = { payload: { model: "gpt-6-luna" } };
    const ctx = { model: { provider: "openai", id: "gpt-6-luna" } };
    delete process.env.PI_SUBAGENT_OPENAI_FAST;
    assert.equal(hook(event, ctx), undefined);
    process.env.PI_SUBAGENT_OPENAI_FAST = "gpt-6-luna";
    assert.deepEqual(hook(event, ctx), { model: "gpt-6-luna", service_tier: "priority" });
    assert.equal(hook(event, { model: { provider: "openai", id: "other" } }), undefined);
    assert.equal(hook(event, { model: { provider: "other", id: "gpt-6-luna" } }), undefined);
  } finally {
    if (priorAgent === undefined) delete process.env.PI_PERMISSION_AGENT;
    else process.env.PI_PERMISSION_AGENT = priorAgent;
    if (prior === undefined) delete process.env.PI_SUBAGENT_OPENAI_FAST;
    else process.env.PI_SUBAGENT_OPENAI_FAST = prior;
  }
});
