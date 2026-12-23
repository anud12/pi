import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { createJiti } from "jiti";
import { test } from "node:test";
import { discoverAgents, effectivePermissions, embeddedAgents, loadAgentDocuments, toolsFromPermissions } from "../agents.ts";

test("embedded agents have unique names and usable definitions", async () => {
  const { agents } = await discoverAgents(".", "user");
  for (const name of ["blank", "project-dispatch", "project-execute", "project-inspect", "project-write"]) {
    assert.ok(agents.some((agent) => agent.name === name), name);
  }
  assert.equal(new Set(agents.map((agent) => agent.name)).size, agents.length);
  for (const agent of agents) {
    assert.ok(agent.description);
    assert.ok(agent.systemPrompt);
  }
});

test("every agent file is discovered by its declared name", () => {
  const dir = fileURLToPath(new URL("../agents/", import.meta.url));
  const load = createJiti(import.meta.url, { interopDefault: false });
  const discovered = embeddedAgents();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.(?:ts|js|mjs|cjs|yaml|yml)$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
    const file = path.join(dir, entry.name);
    for (const declaration of loadAgentDocuments(file)) {
      assert.ok(discovered.some((agent) => agent.name === declaration.name), entry.name);
    }
  }
});

test("blank permits all action kinds", async () => {
  const blank = (await discoverAgents(".", "user")).agents.find((agent) => agent.name === "blank");
  assert.deepEqual(blank.permissions, [
    { kind: "tool", tool: "read", path: "**", action: "allow" },
    { kind: "tool", tool: "write", path: "**", action: "allow" },
    { kind: "tool", tool: "edit", path: "**", action: "allow" },
    { kind: "tool", tool: "ls", path: "**", action: "allow" },
    { kind: "tool", tool: "find", path: "**", action: "allow" },
    { kind: "tool", tool: "grep", path: "**", action: "allow" },
    { kind: "tool", tool: "codemode", action: "allow" },
    { kind: "tool", tool: "browser", action: "allow" },
    { kind: "command", tool: "bash", command: "**", action: "allow" },
    { kind: "command", tool: "powershell", command: "**", action: "allow" },
    { kind: "command", tool: "user_bash", command: "**", action: "allow" },
    { kind: "subagent", action: "allow" },
  ]);
});

for (const [dispatcherName, workerNames] of [
  ["project-dispatch", ["project-execute", "project-inspect", "project-write"]],
]) {
  test(`dispatcher ${dispatcherName} can use notes tools and delegate to project agents`, async () => {
    const dispatcher = (await discoverAgents(".", "user")).agents.find((agent) => agent.name === dispatcherName);
    const tools = ["read", "grep", "find", "ls", "write"];
    assert.equal(dispatcher.model, "local-llama-thinking/192.168.1.10_thinking", dispatcherName);
    assert.deepEqual(toolsFromPermissions(effectivePermissions(dispatcher)), [...(dispatcherName === "project-dispatch" ? ["bash"] : []), ...tools, "subagent"]);
    if (dispatcherName === "project-dispatch") {
      assert.deepEqual(dispatcher.permissions.filter((rule) => rule.kind === "command"),
        ["dir", "ls", "pwd", "find", "grep"].map((command) => ({ kind: "command", tool: "bash", command, action: "allow" })));
    }
    for (const tool of dispatcherName === "project-dispatch" ? ["read", "grep", "find", "ls"] : ["read"]) {
      for (const p of dispatcherName === "project-dispatch" ? [".", "./**, ~/.pi/**"] : [".", "./**"]) {
        assert.ok(dispatcher.permissions.some((rule) => rule.kind === "tool" && rule.tool === tool && rule.path === p && rule.action === "allow"));
      }
    }
    for (const tool of tools) {
      for (const suffix of ["", "/**"]) {
        assert.ok(dispatcher.permissions.some((rule) => rule.kind === "tool" && rule.tool === tool && rule.path === `C:/Users/acriha/.config/opencode/coordinator_notes${suffix}` && rule.action === "allow"));
      }
    }
    for (const option of ["inspector", "executor", "writer"]) {
      assert.ok(dispatcher.permissions.some((rule) => rule.kind === "subagent" && rule.agent === `{{${option}}}` && rule.action === "allow" && rule.maxConcurrent === 1), option);
    }
    assert.ok(workerNames.every((agent) => (dispatcher.configOptions ?? []).some((option) => option.choices.includes(agent))));
  });
}

test("project workers allow project and handoff paths and unrestricted commands", async () => {
  const agents = (await discoverAgents(".", "user")).agents;
  for (const name of ["project-execute", "project-inspect"]) {
    const agent = agents.find((item) => item.name === name);
    assert.equal(toolsFromPermissions(effectivePermissions(agent)), null);
    assert.equal(
      agent.model,
      { "project-execute": "local-llama-thinking/192.168.1.10_thinking", "project-inspect": "local-llama-thinking/192.168.1.10_thinking" }[name],
      name,
    );
    for (const p of [".", "./**", "C:/Users/acriha/.config/opencode/coordinator_notes", "C:/Users/acriha/.config/opencode/coordinator_notes/**"]) {
      assert.ok(agent.permissions.some((rule) => rule.kind === "tool" && rule.path === p && rule.action === "allow"));
    }
    assert.ok(agent.permissions.some((rule) => rule.kind === "command" && rule.action === "allow" && rule.command === undefined));
    assert.ok(agent.permissions.some((rule) => rule.kind === "subagent" && rule.action === "deny" && rule.agent === undefined));
  }
  assert.equal(agents.find((agent) => agent.name === "project-inspect").model, "local-llama-thinking/192.168.1.10_thinking");
});

test("a yaml file may hold several agents separated by --- documents", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-agents-multi-"));
  const file = path.join(dir, "multi.yaml");
  writeFileSync(
    file,
    [
      "name: multi-a",
      "description: first",
      "systemPrompt: a",
      "---",
      "name: multi-b",
      "description: second",
      "systemPrompt: b",
      "",
    ].join("\n"),
  );
  const documents = loadAgentDocuments(file);
  assert.deepEqual(documents.map((doc) => doc.name), ["multi-a", "multi-b"]);
  rmSync(dir, { recursive: true, force: true });
});

test("project scope does not load embedded agent definitions", async () => {
  assert.deepEqual((await discoverAgents(".", "project")).agents, []);
  assert.equal((await discoverAgents(".", "both")).agents.length, embeddedAgents().length);
});

// ---------------------------------------------------------------------------
// Project-local (.pi_local) agent packages
//

async function makeProject(files) {
  const root = await mkdtemp(path.join(tmpdir(), "pi-local-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, ".pi_local", rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }
  return root;
}

test("discovers agents from a .pi_local package using the declaration API", async () => {
  const root = await makeProject({
    "package.json": JSON.stringify({ name: "local", type: "module" }),
    "src/index.ts": [
      "import { agent } from \"@acriha/pi-local\";",
      "export default function () {",
      "  return [",
      "    agent({ name: \"reviewer\", description: \"Reviews diffs\", systemPrompt: \"You review code.\", permissions: [{ kind: \"tool\", tool: \"read\", path: \".\", action: \"allow\" }] })",
      "  ];",
      "}",
    ].join("\n"),
  });
  try {
    const userScope = await discoverAgents(root, "user");
    assert.equal(userScope.agents.length, embeddedAgents().length);
    assert.equal(userScope.projectAgentsDir, path.join(root, ".pi_local"));

    const both = await discoverAgents(root, "both", undefined, { allowProjectCode: true });
    assert.ok(both.projectAgentsDir?.endsWith(".pi_local"));
    const reviewer = both.agents.find((agent) => agent.name === "reviewer");
    assert.ok(reviewer);
    assert.equal(reviewer.source, "project");
    assert.equal(reviewer.description, "Reviews diffs");
    assert.deepEqual(toolsFromPermissions(effectivePermissions(reviewer)), ["read"]);
    assert.equal(both.agents.length, embeddedAgents().length + 1);
    assert.equal(both.errors.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("requires explicit fourth-argument approval, reports directory in all scopes, and caches execution", async () => {
  const root = await makeProject({
    "package.json": JSON.stringify({ type: "module" }),
    "src/index.ts": `globalThis.__localAgentLoads = (globalThis.__localAgentLoads || 0) + 1;
      export default async ({ agent }) => {
        globalThis.__localAgentFactories = (globalThis.__localAgentFactories || 0) + 1;
        return agent({ name: "local", description: "local", systemPrompt: "prompt" });
      };`,
  });
  try {
    delete globalThis.__localAgentLoads;
    delete globalThis.__localAgentFactories;
    for (const scope of ["user", "project", "both"]) {
      for (const args of [[], [{ allowProjectCode: true }], [undefined, { allowProjectCode: false }]]) {
        const result = await discoverAgents(root, scope, ...args);
        assert.equal(result.projectAgentsDir, path.join(root, ".pi_local"));
        assert.equal(result.agents.some((agent) => agent.source === "project"), false);
        assert.deepEqual(result.errors, []);
      }
    }
    assert.equal(globalThis.__localAgentLoads, undefined);
    const user = await discoverAgents(root, "user", undefined, { allowProjectCode: true });
    assert.equal(user.agents.length, embeddedAgents().length);
    assert.equal(globalThis.__localAgentLoads, undefined);
    const [project, both] = await Promise.all([
      discoverAgents(root, "project", undefined, { allowProjectCode: true }),
      discoverAgents(root, "both", undefined, { allowProjectCode: true }),
    ]);
    assert.deepEqual(project.errors, []);
    assert.deepEqual(project.agents.map((agent) => agent.name), ["local"]);
    assert.equal(both.agents.length, embeddedAgents().length + 1);
    assert.equal(globalThis.__localAgentLoads, 1);
    assert.equal(globalThis.__localAgentFactories, 1);
    assert.equal((await discoverAgents(root, "project", undefined, { allowProjectCode: true })).agents.length, 1);
    assert.equal(globalThis.__localAgentFactories, 1);
  } finally {
    delete globalThis.__localAgentLoads;
    delete globalThis.__localAgentFactories;
    await rm(root, { recursive: true, force: true });
  }
});

test("supports plain object exports without the declaration API", async () => {
  const root = await makeProject({
    "package.json": JSON.stringify({ name: "local", type: "module" }),
    "src/index.ts": "export default { name: \"plain\", description: \"Plain object agent\", systemPrompt: \"Do the thing.\" };",
  });
  try {
    const both = await discoverAgents(root, "both", undefined, { allowProjectCode: true });
    const plain = both.agents.find((agent) => agent.name === "plain");
    assert.ok(plain);
    assert.equal(plain.source, "project");
    assert.equal(both.errors.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("honors a custom pi.entry and reports validation errors for bad declarations", async () => {
  const root = await makeProject({
    "package.json": JSON.stringify({ name: "local", type: "module", pi: { entry: "./custom-entry.ts" } }),
    "custom-entry.ts": "export default [ { name: \"good\", description: \"ok\", systemPrompt: \"p\" }, { name: \"bad name\", description: \"ok\", systemPrompt: \"p\" } ];",
  });
  try {
    const both = await discoverAgents(root, "both", undefined, { allowProjectCode: true });
    assert.equal(both.agents.find((agent) => agent.name === "good"), undefined);
    assert.equal(both.agents.find((agent) => agent.name === "bad name"), undefined);
    assert.equal(both.errors.length, 1);
    assert.match(both.errors[0], /name must be a non-empty string/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects duplicate and reserved names for the whole package in every project scope", async () => {
  for (const names of [["local", "local"], ["local", "blank"]]) {
    const root = await makeProject({
      "package.json": "{}",
      "src/index.ts": `export default ${JSON.stringify(names.map((name) => ({ name, description: "d", systemPrompt: "p" })))};`,
    });
    try {
      for (const scope of ["project", "both"]) {
        const result = await discoverAgents(root, scope, undefined, { allowProjectCode: true });
        assert.equal(result.agents.filter((a) => a.source === "project").length, 0);
        assert.match(result.errors.join(" "), /Duplicate or reserved/);
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("validates permission kinds, actions, selectors, and concurrency without partial loading", async () => {
  const invalid = [
    null, [], {}, { kind: "other", action: "allow" }, { kind: "tool", action: "maybe" },
    { kind: "tool", action: "allow", command: "*" }, { kind: "command", action: "allow" },
    { kind: "tool", tool: "read", action: "allow" }, { kind: "subagent", action: "allow", agent: "x" },
    { kind: "subagent", action: "allow", tool: "read" }, { kind: "tool", action: "allow", extra: "x" },
    { kind: "tool", action: "allow", path: 1 }, { kind: "tool", action: "allow", tool: "" },
    { kind: "subagent", action: "allow", agent: "x", maxConcurrent: 0 },
    { kind: "subagent", action: "allow", agent: "x", maxConcurrent: 1.5 },
    { kind: "subagent", action: "allow", agent: "*", maxConcurrent: 1 },
    { kind: "subagent", action: "deny", agent: "x", maxConcurrent: 1 },
    { kind: "command", action: "allow", maxConcurrent: 1 },
  ];
  for (const rule of invalid) {
    const root = await makeProject({
      "package.json": "{}",
      "src/index.ts": `export default [{name:'good',description:'d',systemPrompt:'p'}, {name:'bad',description:'d',systemPrompt:'p',permissions:[${JSON.stringify(rule)}]}]`,
    });
    try {
      const result = await discoverAgents(root, "project", undefined, { allowProjectCode: true });
      assert.deepEqual(result.agents, [], JSON.stringify(rule));
      assert.match(result.errors.join(" "), /permissions\[0\]/, JSON.stringify(rule));
    } finally { await rm(root, { recursive: true, force: true }); }
  }
  const root = await makeProject({
    "package.json": "{}",
    "src/index.ts": `export default {name:'valid',description:'d',systemPrompt:'p',permissions:[
      {kind:'tool',action:'allow',tool:'read',path:'./**'}, {kind:'tool',action:'ask',tool:'read',path:'./**'},
      {kind:'command',action:'deny',tool:'bash',command:'*',path:'.'},
      {kind:'subagent',action:'allow',agent:'worker',path:'.',maxConcurrent:2}
    ]}`,
  });
  try {
    const result = await discoverAgents(root, "project", undefined, { allowProjectCode: true });
    assert.deepEqual(result.errors, []);
    assert.equal(result.agents.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("rejects lexical and symlink entry escapes before loading code", async (t) => {
  const root = await makeProject({ "package.json": JSON.stringify({ pi: { entry: "../outside.ts" } }) });
  try {
    await writeFile(path.join(root, "outside.ts"), "globalThis.__escapedAgent = true; export default [];", "utf8");
    const result = await discoverAgents(root, "project", undefined, { allowProjectCode: true });
    assert.match(result.errors.join(" "), /escapes the package/);
    assert.equal(globalThis.__escapedAgent, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
  const symlinkRoot = await makeProject({ "package.json": JSON.stringify({ pi: { entry: "link.ts" } }) });
  try {
    await writeFile(path.join(symlinkRoot, "outside.ts"), "globalThis.__escapedAgent = true; export default [];", "utf8");
    try { await symlink(path.join(symlinkRoot, "outside.ts"), path.join(symlinkRoot, ".pi_local", "link.ts")); }
    catch (error) { if (["EPERM", "EACCES"].includes(error.code)) t.diagnostic("file symlinks unavailable"); else throw error; }
    try {
      await readFile(path.join(symlinkRoot, ".pi_local", "link.ts"));
      const result = await discoverAgents(symlinkRoot, "project", undefined, { allowProjectCode: true });
      assert.match(result.errors.join(" "), /escapes the package/);
      assert.equal(globalThis.__escapedAgent, undefined);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  } finally { delete globalThis.__escapedAgent; await rm(symlinkRoot, { recursive: true, force: true }); }
  const junctionRoot = await makeProject({ "package.json": JSON.stringify({ pi: { entry: "link/outside.ts" } }) });
  try {
    await mkdir(path.join(junctionRoot, "outside"));
    await writeFile(path.join(junctionRoot, "outside", "outside.ts"), "globalThis.__escapedAgent = true; export default [];", "utf8");
    try { await symlink(path.join(junctionRoot, "outside"), path.join(junctionRoot, ".pi_local", "link"), process.platform === "win32" ? "junction" : "dir"); }
    catch (error) { if (["EPERM", "EACCES"].includes(error.code)) { t.diagnostic("directory symlinks unavailable"); return; } throw error; }
    const result = await discoverAgents(junctionRoot, "project", undefined, { allowProjectCode: true });
    assert.match(result.errors.join(" "), /escapes the package/);
    assert.equal(globalThis.__escapedAgent, undefined);
  } finally { delete globalThis.__escapedAgent; await rm(junctionRoot, { recursive: true, force: true }); }
});

test("loads project agents when this extension itself is loaded through jiti", async () => {
  const root = await makeProject({
    "package.json": "{}",
    "src/index.ts": `import { agent } from '@acriha/pi-local'; export default [agent({name:'jiti-loaded',description:'d',systemPrompt:'p'})]`,
  });
  try {
    const { createJiti } = await import("jiti");
    const loader = createJiti(import.meta.url, { interopDefault: false });
    const extension = await loader.import(fileURLToPath(new URL("../agents.ts", import.meta.url)));
    const result = await extension.discoverAgents(root, "project", undefined, { allowProjectCode: true });
    assert.deepEqual(result.errors, []);
    assert.equal(result.agents[0]?.name, "jiti-loaded");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("loads TypeScript imports and the project's own dependency", async () => {
  const root = await makeProject({
    "package.json": JSON.stringify({ type: "module" }),
    "src/index.ts": `import { make } from './helper.ts'; import { label } from 'local-dependency';
      export const extra = 1; export default () => ({ agents: [make(label)] });`,
    "src/helper.ts": `export function make(name: string) { return {name, description:'d', systemPrompt:'p'}; }`,
    "node_modules/local-dependency/package.json": JSON.stringify({ name: "local-dependency", type: "module", exports: "./index.js" }),
    "node_modules/local-dependency/index.js": `export const label = 'dependency-agent';`,
  });
  try {
    const result = await discoverAgents(root, "project", undefined, { allowProjectCode: true });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.agents.map((a) => a.name), ["dependency-agent"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("reports errors for missing entry points and broken imports", async () => {
  const missingEntry = await makeProject({ "package.json": JSON.stringify({ name: "local" }) });
  const brokenImport = await makeProject({
    "package.json": JSON.stringify({ name: "local" }),
    "src/index.ts": "import { nope } from \"@acriha/does-not-exist\"; export default nope;",
  });
  try {
    const r1 = await discoverAgents(missingEntry, "both", undefined, { allowProjectCode: true });
    assert.equal(r1.agents.length, embeddedAgents().length);
    assert.equal(r1.errors.length, 1);
    assert.match(r1.errors[0], /does not point at a file/);

    const r2 = await discoverAgents(brokenImport, "both", undefined, { allowProjectCode: true });
    assert.equal(r2.agents.length, embeddedAgents().length);
    assert.equal(r2.errors.length, 1);
    assert.match(r2.errors[0], /Failed to load/);
  } finally {
    await rm(missingEntry, { recursive: true, force: true });
    await rm(brokenImport, { recursive: true, force: true });
  }
});
