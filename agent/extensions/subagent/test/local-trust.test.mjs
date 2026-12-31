import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createLocalTrust, localTrustKey, LOCAL_TRUST_ENV } from "../local-trust.ts";
import { discoverAgents } from "../agents.ts";
import { registerAgentSelector } from "../selector.ts";
import subagentExtension from "../index.ts";

function project(root, name) {
  const cwd = path.join(root, name);
  const local = path.join(cwd, ".pi_local");
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, "package.json"), JSON.stringify({ main: "index.ts" }));
  fs.writeFileSync(path.join(local, "index.ts"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(path.join(cwd, "loaded"))}, "yes"); export default [{name:"local-agent",description:"local",systemPrompt:"local prompt"}];`);
  return cwd;
}

function context(answer, hasUI = true) {
  const calls = [];
  return { calls, hasUI, isProjectTrusted: () => true, ui: { confirm: async (...args) => { calls.push(args); return answer; } } };
}

test("explicit approval precedes imports and is cached only for the canonical cwd", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-trust-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = project(root, "a"), b = project(root, "b");
  const authorize = createLocalTrust();
  const denied = context(false);
  assert.equal(await authorize(a, denied), false);
  assert.equal(fs.existsSync(path.join(a, "loaded")), false);
  const yes = context(true);
  assert.equal(await authorize(a, yes), true);
  const result = await discoverAgents(a, "both", undefined, { allowProjectCode: true });
  assert.equal(result.agents.at(-1).name, "local-agent");
  assert.equal(fs.existsSync(path.join(a, "loaded")), true);
  assert.equal(await authorize(path.join(a, "."), yes), true);
  assert.equal(yes.calls.length, 1);
  assert.equal(await authorize(b, denied), false);
  assert.equal(fs.existsSync(path.join(b, "loaded")), false);
});

test("headless sessions refuse local code except for the exact inherited cwd", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-trust-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = project(root, "a"), b = project(root, "b");
  const prior = process.env[LOCAL_TRUST_ENV];
  t.after(() => { if (prior === undefined) delete process.env[LOCAL_TRUST_ENV]; else process.env[LOCAL_TRUST_ENV] = prior; });
  delete process.env[LOCAL_TRUST_ENV];
  assert.equal(await createLocalTrust()(a, context(true, false)), false);
  process.env[LOCAL_TRUST_ENV] = localTrustKey(a);
  const authorize = createLocalTrust();
  assert.equal(await authorize(a, context(false, false)), true);
  assert.equal(await authorize(b, context(false, false)), false);
});

test("delegation checks each task cwd before import even when confirmation is disabled", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-delegate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = project(root, "a"), b = project(root, "b");
  // The sync tool is legacy (off by default): opt in for this test via settings.
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const settingsPath = path.join(getAgentDir(), "extensions/subagent/settings.json");
  const priorSettings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, "utf8") : undefined;
  const writeSettings = (value) => fs.writeFileSync(settingsPath, value === undefined ? "" : value);
  writeSettings(JSON.stringify({ ...(JSON.parse(priorSettings ?? "{}")), syncTool: true }));
  t.after(() => writeSettings(priorSettings));
  const tools = {};
  const pi = { on() {}, registerCommand() {}, registerShortcut() {}, registerTool(value) { tools[value.name] = value; } };
  subagentExtension(pi);
  const ctx = { ...context(false), cwd: a, model: undefined, thinkingLevel: undefined };
  Object.assign(ctx.ui, { notify() {} });
  const result = await tools.subagent.execute("id", { agent: "local-agent", task: "test", cwd: b, agentScope: "both", confirmProjectAgents: false }, undefined, undefined, ctx);
  assert.equal(result.details.isError, true);
  assert.match(result.content[0].text, /not approved/);
  assert.equal(ctx.calls.length, 1);
  assert.match(ctx.calls[0][1], /b/);
  assert.equal(fs.existsSync(path.join(a, "loaded")), false);
  assert.equal(fs.existsSync(path.join(b, "loaded")), false);
});

test("selector asks before loading and exposes the selected config", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-selector-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = project(root, "a");
  let handlers, choices;
  const pi = {
    on() {},
    registerCommand(name, command) { (handlers ??= {})[name] = command.handler; },
    getActiveTools: () => ["read"],
    setActiveTools() {},
    getAllTools: () => [{ name: "read" }],
    appendEntry() {},
  };
  const getSelected = registerAgentSelector(pi, createLocalTrust());
  const ctx = { ...context(true), cwd, modelRegistry: { getAvailable: () => [] } };
  Object.assign(ctx.ui, { notify() {}, setStatus() {}, select: async (_title, names) => { choices = names; return "local-agent"; } });
  await handlers["agent"]("", ctx);
  assert.ok(choices.includes("blank"));
  assert.ok(choices.includes("local-agent"));
  assert.equal(getSelected().source, "project");
  assert.equal(ctx.calls.length, 1);
});
