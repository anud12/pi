import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { embeddedAgents } from "../agents.ts";
import { registerPermissions } from "../permissions.ts";

const envKeys = ["PI_CODING_AGENT_DIR", "PI_PERMISSIONS_ROOT", "PI_PERMISSION_AGENT", "PI_PERMISSION_AGENT_PERMISSIONS", "PI_PROJECT_TRUSTED"];

async function fixture(t) {
  const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  const dir = await mkdtemp(path.join(tmpdir(), "pi-permissions-"));
  const root = path.join(dir, "root");
  const cwd = path.join(root, "nested");
  await mkdir(cwd, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
  for (const key of envKeys.slice(1)) delete process.env[key];
  t.after(async () => {
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await rm(dir, { recursive: true, force: true });
  });
  let selected;
  const hooks = {};
  registerPermissions({ on(name, handler) { hooks[name] = handler; } }, () => selected);
  const ctx = { cwd, hasUI: false, ui: {} };
  return { dir, root, cwd, ctx, hooks, select(agent) { selected = agent; } };
}

const project = (permissions) => ({ name: "local-worker", source: "project", filePath: "local", description: "local", systemPrompt: "local", permissions });
const tool = (name, input = {}) => ({ toolName: name, input });
const allowed = (result) => assert.equal(result, undefined);
const denied = (result) => assert.equal(result?.block, true);

test("embedded principals use built-in rules and ignore serialized project rules", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSION_AGENT = "project-inspect";
  process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "command", action: "deny" }]);
  allowed(await f.hooks.tool_call(tool("bash", { command: "echo ok" }), f.ctx));
  denied(await f.hooks.tool_call(tool("subagent", { agent: "blank" }), f.ctx));
  f.select(embeddedAgents().find((agent) => agent.name === "blank"));
  allowed(await f.hooks.tool_call(tool("subagent", { agent: "blank" }), f.ctx));
});

test("selected project rules are used directly; policy overrides and paths use the proper roots", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  process.env.PI_PERMISSION_AGENT = "blank";
  f.select(project([{ kind: "tool", tool: "read", path: "nested/**", action: "allow" }]));
  allowed(await f.hooks.tool_call(tool("read", { path: "file.txt" }), f.ctx));
  denied(await f.hooks.tool_call(tool("read", { path: "../other.txt" }), f.ctx));
  denied(await f.hooks.tool_call(tool("write", { path: "file.txt" }), f.ctx));
  await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  await writeFile(path.join(process.env.PI_CODING_AGENT_DIR, "permissions.json"), JSON.stringify({ rules: [{ kind: "tool", tool: "read", action: "deny" }] }));
  denied(await f.hooks.tool_call(tool("read", { path: "file.txt" }), f.ctx));
  await mkdir(path.join(f.root, ".pi"));
  await writeFile(path.join(f.root, ".pi", "permissions.json"), JSON.stringify({ rules: [{ kind: "tool", tool: "read", principal: "local-worker", action: "allow" }] }));
  allowed(await f.hooks.tool_call(tool("read", { path: "file.txt" }), f.ctx));
});

test("denial messages explain policy root and scoped rules", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  f.select(project([]));
  const find = await f.hooks.tool_call(tool("find", { path: "." }), f.ctx);
  assert.match(find.reason, /Permission denied \(tool\): find/);
  assert.ok(find.reason.includes(f.root));
  assert.ok(find.reason.includes(JSON.stringify({ kind: "tool", tool: "find", path: f.cwd.replaceAll("\\", "/"), action: "allow" })));
  const missing = await f.hooks.tool_call(tool("find"), f.ctx);
  assert.match(missing.reason, /No path was supplied/);
  const bash = await f.hooks.tool_call(tool("bash", { command: "find . -name README" }), f.ctx);
  assert.ok(bash.reason.includes(JSON.stringify({ kind: "command", tool: "bash", command: "find . -name README", action: "allow" })));
  assert.match(bash.reason, /wildcards can include shell operators/);
});

test("child project permissions are validated, default deny, and never load repository code", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  process.env.PI_PERMISSION_AGENT = "local-worker";
  process.env.PI_PROJECT_TRUSTED = "1";
  const marker = path.join(f.dir, "executed");
  await mkdir(path.join(f.root, ".pi_local"));
  await writeFile(path.join(f.root, ".pi_local", "package.json"), JSON.stringify({ main: "index.js" }));
  await writeFile(path.join(f.root, ".pi_local", "index.js"), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed')`);
  const event = tool("read", { path: "file.txt" });
  denied(await f.hooks.tool_call(event, f.ctx));
  process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "tool", tool: "read", path: "nested/**", action: "allow" }]);
  allowed(await f.hooks.tool_call(event, f.ctx));
  const invalid = ["{", "null", "{}", JSON.stringify([null]), JSON.stringify([{ kind: "tool", action: "allow", command: "x" }]), JSON.stringify([{ kind: "tool", action: "allow", tool: " " }]), JSON.stringify([{ kind: "tool", action: "allow", principal: "*" }]), JSON.stringify([{ kind: "command", action: "grant" }]), JSON.stringify([{ kind: "subagent", action: "allow", agent: "*", maxConcurrent: 1 }]), JSON.stringify([{ kind: "tool", action: "allow" }, { kind: "bad", action: "allow" }])];
  for (const value of invalid) {
    process.env.PI_PERMISSION_AGENT_PERMISSIONS = value;
    denied(await f.hooks.tool_call(event, f.ctx));
  }
  await assert.rejects(access(marker));
});

test("ask, user bash, malformed input and malformed policies fail safely", async (t) => {
  const f = await fixture(t);
  f.select(project([{ kind: "command", action: "ask" }, { kind: "subagent", action: "allow" }]));
  assert.equal((await f.hooks.user_bash({ command: "echo x" }, f.ctx)).result.exitCode, 1);
  allowed(await f.hooks.user_bash({ command: "echo x" }, { ...f.ctx, hasUI: true, ui: { confirm: async () => true } }));
  assert.equal((await f.hooks.user_bash({ command: "echo x" }, { ...f.ctx, hasUI: true, ui: {} })).result.exitCode, 1);
  allowed(await f.hooks.tool_call(tool("subagent", { tasks: [null] }), f.ctx));
  denied(await f.hooks.tool_call(tool("subagent", { tasks: [] }), f.ctx));
  await mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
  await writeFile(path.join(process.env.PI_CODING_AGENT_DIR, "permissions.json"), "{");
  denied(await f.hooks.tool_call(tool("subagent", {}), f.ctx));
});
