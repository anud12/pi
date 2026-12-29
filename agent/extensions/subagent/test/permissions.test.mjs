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
  process.env.PI_PERMISSION_AGENT = "blank";
  process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "command", tool: "command", command: "**", path: "/**", action: "deny" }, { kind: "subagent", agent: "*", action: "deny" }]);
  // The built-in reference blank.yaml allows the command tool and itself;
  // the serialized project rules above must be ignored for embedded principals.
  allowed(await f.hooks.tool_call(tool("command", { command: "echo", args: ["ok"], cwd: "." }), f.ctx));
  allowed(await f.hooks.tool_call(tool("subagent", { agent: "blank" }), f.ctx));
  f.select(embeddedAgents().find((agent) => agent.name === "blank"));
  allowed(await f.hooks.tool_call(tool("subagent", { agent: "blank" }), f.ctx));
});

test("selected project rules are used directly and paths use the proper roots", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  process.env.PI_PERMISSION_AGENT = "blank";
  f.select(project([{ kind: "tool", tool: "read", path: "./nested/**", action: "allow" }]));
  allowed(await f.hooks.tool_call(tool("read", { path: "file.txt" }), f.ctx));
  denied(await f.hooks.tool_call(tool("read", { path: "../other.txt" }), f.ctx));
  denied(await f.hooks.tool_call(tool("write", { path: "file.txt" }), f.ctx));
  // A path list matches when any single glob matches.
  f.select(project([{ kind: "tool", tool: "read", path: ["./nested/**", "./other*"], action: "allow" }]));
  allowed(await f.hooks.tool_call(tool("read", { path: "../other.txt" }), f.ctx));
  // An unmatched list still denies.
  f.select(project([{ kind: "tool", tool: "read", path: ["./nested/**", "/nowhere/**"], action: "allow" }]));
  denied(await f.hooks.tool_call(tool("read", { path: "../other.txt" }), f.ctx));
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
  // A call without a path argument falls back to the working directory.
  assert.ok(missing.reason.includes(f.cwd.replaceAll("\\", "/")), missing.reason);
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
  process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "tool", tool: "read", path: "./nested/**", action: "allow" }]);
  allowed(await f.hooks.tool_call(event, f.ctx));
  const invalid = ["{", "null", "{}", JSON.stringify([null]), JSON.stringify([{ kind: "tool", action: "allow", command: "x" }]), JSON.stringify([{ kind: "tool", action: "allow", tool: " " }]), JSON.stringify([{ kind: "tool", action: "allow", principal: "*" }]), JSON.stringify([{ kind: "command", action: "grant" }]), JSON.stringify([{ kind: "subagent", action: "allow", agent: "*", maxConcurrent: 1 }]), JSON.stringify([{ kind: "tool", tool: "read", action: "allow" }]), JSON.stringify([{ kind: "tool", action: "allow" }, { kind: "bad", action: "allow" }]), JSON.stringify([{ kind: "tool", tool: "read", path: [], action: "allow" }]), JSON.stringify([{ kind: "tool", tool: "read", path: ["./**", ""], action: "allow" }]), JSON.stringify([{ kind: "tool", tool: "read", path: " ", action: "allow" }])];
  for (const value of invalid) {
    process.env.PI_PERMISSION_AGENT_PERMISSIONS = value;
    denied(await f.hooks.tool_call(event, f.ctx));
  }
  await assert.rejects(access(marker));
});

test("ask, user bash and malformed input fail safely", async (t) => {
  const f = await fixture(t);
  f.select(project([{ kind: "command", tool: "user_bash", command: "echo *", path: "./**", action: "ask" }, { kind: "subagent", agent: "*", action: "allow" }]));
  assert.equal((await f.hooks.user_bash({ command: "echo x" }, f.ctx)).result.exitCode, 1);
  allowed(await f.hooks.user_bash({ command: "echo x" }, { ...f.ctx, hasUI: true, ui: { confirm: async () => true } }));
  assert.equal((await f.hooks.user_bash({ command: "echo x" }, { ...f.ctx, hasUI: true, ui: {} })).result.exitCode, 1);
  allowed(await f.hooks.tool_call(tool("subagent", { tasks: [null] }), f.ctx));
  denied(await f.hooks.tool_call(tool("subagent", { tasks: [] }), f.ctx));
});

test("api-scoped tool rules cover only the listed capabilities", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  process.env.PI_PERMISSION_AGENT = "local-worker";
  f.select(project([
    { kind: "tool", tool: "browser", api: ["navigate", "view"], action: "allow" },
    { kind: "tool", tool: "browser", api: ["click"], action: "ask" },
  ]));
  // Listed capabilities are allowed; unlisted ones fall through to deny.
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["navigate"] }), f.ctx));
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["navigate", "view"] }), f.ctx));
  // No UI available, so "ask" resolves to deny.
  denied(await f.hooks.tool_call(tool("browser", { actions: ["click"] }), f.ctx));
  // A mixed request checks every capability; click is not allow-scoped.
  denied(await f.hooks.tool_call(tool("browser", { actions: ["navigate", "click"] }), f.ctx));
  // Tools without an actions array still match plain tool rules.
  f.select(project([{ kind: "tool", tool: "read", action: "allow" }]));
  allowed(await f.hooks.tool_call(tool("read", { path: "file.txt" }), f.ctx));
  // A rule without api covers every capability of the tool.
  f.select(project([{ kind: "tool", tool: "browser", action: "allow" }]));
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["click"] }), f.ctx));
});

test("allowedUrl-scoped tool rules match the call's url argument", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  process.env.PI_PERMISSION_AGENT = "local-worker";
  f.select(project([
    { kind: "tool", tool: "browser", api: ["navigate", "view"], allowedUrl: "https://example.com/**", action: "allow" },
  ]));
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://example.com/docs/pi" }), f.ctx));
  // A "/**" suffix also matches the URL without the trailing path.
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://example.com" }), f.ctx));
  // A different host is denied.
  denied(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://evil.example.com/x" }), f.ctx));
  // "*" does not span "/": a host-restricted pattern cannot be bypassed via a
  // path segment.
  denied(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://evil.com/x.example.com/" }), f.ctx));
  // A call without a url argument never matches an allowedUrl-scoped rule.
  denied(await f.hooks.tool_call(tool("browser", { actions: ["view"] }), f.ctx));
  // A list of globs matches when any single glob matches.
  f.select(project([
    { kind: "tool", tool: "browser", api: ["navigate"], allowedUrl: ["https://a.example/**", "https://b.example/**"], action: "allow" },
  ]));
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://b.example/x" }), f.ctx));
  denied(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://c.example/x" }), f.ctx));
  // Rules without allowedUrl cover calls with or without a url argument.
  f.select(project([{ kind: "tool", tool: "browser", action: "allow" }]));
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://any.example/" }), f.ctx));
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["view"] }), f.ctx));
  // The denial example includes the requested url.
  f.select(project([]));
  const reason = (await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://example.com/" }), f.ctx)).reason;
  assert.ok(reason.includes(JSON.stringify({ kind: "tool", tool: "browser", api: ["navigate"], allowedUrl: "https://example.com/", path: f.cwd.replaceAll("\\", "/"), action: "allow" })), reason);
});

test("invalid allowedUrl selectors fail closed", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSION_AGENT = "local-worker";
  // Serialized rules with a malformed allowedUrl (empty list, empty entries)
  // reject the rule set.
  for (const allowedUrl of [[], [""], [" "]]) {
    process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "tool", tool: "browser", path: "**", allowedUrl, action: "allow" }]);
    denied(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://example.com/" }), f.ctx));
  }
  // A valid single-glob allowedUrl still works through the serialized path.
  process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "tool", tool: "browser", path: "**", allowedUrl: "https://example.com/**", action: "allow" }]);
  allowed(await f.hooks.tool_call(tool("browser", { actions: ["navigate"], url: "https://example.com/x" }), f.ctx));
  // allowedUrl is only a tool-kind selector: a command rule with it is invalid.
  process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "command", tool: "bash", command: "echo *", allowedUrl: "*", path: "/**", action: "allow" }]);
  denied(await f.hooks.tool_call(tool("bash", { command: "echo ok" }), f.ctx));
});

test("landed page URLs are re-checked for browser steps", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  process.env.PI_PERMISSION_AGENT = "local-worker";
  f.select(project([
    { kind: "tool", tool: "browser", api: ["navigate", "view", "click"], allowedUrl: "https://example.com/**", action: "allow" },
  ]));
  const result = (steps) => ({ toolName: "browser", toolCallId: "1", input: {}, details: { steps } });
  // A landed page inside the allowed scope passes untouched.
  allowed(await f.hooks.tool_result(result([{ action: "navigate", url: "https://example.com/docs/pi" }]), f.ctx));
  // A redirect or click-triggered navigation outside the scope flips the
  // result into an error naming the landed URL.
  const bad = await f.hooks.tool_result(result([{ action: "click", url: "https://evil.com/after-click" }]), f.ctx);
  assert.equal(bad?.isError, true);
  assert.match(bad.content[0].text, /https:\/\/evil\.com\/after-click/);
  // A rule without allowedUrl does not restrict the landed page.
  f.select(project([{ kind: "tool", tool: "browser", action: "allow" }]));
  allowed(await f.hooks.tool_result(result([{ action: "navigate", url: "https://any.example/" }]), f.ctx));
  // Steps without a url are skipped; other tools pass through.
  f.select(project([]));
  allowed(await f.hooks.tool_result(result([{ action: "view", title: "x" }]), f.ctx));
  allowed(await f.hooks.tool_result({ toolName: "read", toolCallId: "2", input: {}, details: {} }, f.ctx));
});

test("invalid api selectors fail closed", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSION_AGENT = "local-worker";
  // Serialized rules with a malformed api (empty array, non-array) reject the rule set.
  for (const api of [[], "navigate", [""], [1]]) {
    process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "tool", tool: "browser", path: "**", api, action: "allow" }]);
    denied(await f.hooks.tool_call(tool("browser", { actions: ["navigate"] }), f.ctx));
  }
  // api is only a tool-kind selector.
  process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "command", tool: "bash", api: ["navigate"], action: "allow" }]);
  denied(await f.hooks.tool_call(tool("bash", { command: "echo ok" }), f.ctx));
});

test("declaration validation rejects malformed api and accepts arrays", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-api-decl-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const write = (permissions) => writeFile(path.join(dir, ".pi_agent.yaml"),
    `name: sample\ndescription: Test\nsystemPrompt: Test\npermissions:\n  - ${permissions}\n`);
  const { discoverAgents } = await import("../agents.ts");
  await write("{ kind: tool, tool: browser, path: \"**\", api: [navigate, view], action: allow }");
  let result = await discoverAgents(dir, "project");
  assert.equal(result.errors.length, 0, result.errors.join(" | "));
  assert.deepEqual(result.agents[0].permissions[0].api, ["navigate", "view"]);
  for (const api of ["navigate", "[]", "[ ]"]) {
    await write(`{ kind: tool, tool: browser, path: "**", api: ${api}, action: allow }`);
    result = await discoverAgents(dir, "project");
    assert.ok(result.errors.some((error) => /api must be a non-empty array/.test(error)), `expected api error for ${api}`);
  }
});

test("directory content patterns also match the directory itself", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  process.env.PI_PERMISSION_AGENT = "blank";
  f.select(project([
    { kind: "subagent", agent: "blank", path: "./**", action: "allow" },
    { kind: "tool", tool: "write", path: "./**", action: "allow" },
  ]));
  // The directory itself (no trailing separator) matches "./**".
  allowed(await f.hooks.tool_call(tool("subagent", { agent: "blank" }), f.ctx));
  // So do descendants.
  allowed(await f.hooks.tool_call(tool("write", { path: "a/b.txt" }), f.ctx));
  // Outside the directory is still denied.
  denied(await f.hooks.tool_call(tool("subagent", { agent: "blank", cwd: "../../elsewhere" }), f.ctx));
  denied(await f.hooks.tool_call(tool("write", { path: "../../outside.txt" }), f.ctx));
});

test("/-anchored patterns match from the filesystem root; others stay relative", async (t) => {
  const f = await fixture(t);
  process.env.PI_PERMISSIONS_ROOT = f.root;
  process.env.PI_PERMISSION_AGENT = "blank";
  f.select(project([
    { kind: "tool", tool: "read", path: "/**", action: "allow" },
    { kind: "tool", tool: "write", path: "./**", action: "allow" },
  ]));
  // "/**" covers the working directory, its parents, and siblings.
  allowed(await f.hooks.tool_call(tool("read", { path: "file.txt" }), f.ctx));
  allowed(await f.hooks.tool_call(tool("read", { path: "../sibling.txt" }), f.ctx));
  allowed(await f.hooks.tool_call(tool("read", { path: path.join(f.dir, "root", "nested", "a", "b.txt") }), f.ctx));
  // "./**" stays inside the policy root even with ".." segments.
  allowed(await f.hooks.tool_call(tool("write", { path: "a/b.txt" }), f.ctx));
  allowed(await f.hooks.tool_call(tool("write", { path: "../sibling.txt" }), f.ctx));
  denied(await f.hooks.tool_call(tool("write", { path: "../../outside.txt" }), f.ctx));
  // A bare relative pattern stays anchored to the policy root.
  f.select(project([{ kind: "tool", tool: "read", path: "nested/**", action: "allow" }]));
  allowed(await f.hooks.tool_call(tool("read", { path: "a/b.txt" }), f.ctx));
  allowed(await f.hooks.tool_call(tool("read", { path: "../nested/a/b.txt" }), f.ctx));
  denied(await f.hooks.tool_call(tool("read", { path: "../../outside.txt" }), f.ctx));
  // A root-anchored subtree pattern matches any directory of that name and
  // its contents, including the directory itself.
  f.select(project([{ kind: "tool", tool: "read", path: "/**/node_modules/**", action: "allow" }]));
  allowed(await f.hooks.tool_call(tool("read", { path: "a/node_modules/x/index.js" }), f.ctx));
  allowed(await f.hooks.tool_call(tool("read", { path: "../node_modules" }), f.ctx));
  denied(await f.hooks.tool_call(tool("read", { path: "../elsewhere/x.js" }), f.ctx));
});
