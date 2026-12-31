import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import subagentExtension from "../index.ts";

const tempAgentDir = mkdtempSync(path.join(tmpdir(), "available-agents-"));
process.env.PI_CODING_AGENT_DIR = tempAgentDir;
after(() => rmSync(tempAgentDir, { recursive: true, force: true }));

function harness(cwd = ".") {
	const hooks = {};
	const pi = {
		on: (name, handler) => { hooks[name] = handler; },
		registerShortcut: () => {},
		registerCommand: () => {},
		registerTool: () => {},
		getActiveTools: () => [],
		setActiveTools: () => {},
		setModel: async () => true,
		setThinkingLevel: () => {},
		appendEntry: () => {},
		registerMcpServer: () => {},
		unregisterMcpServer: () => {},
	};
	subagentExtension(pi);
	const ctx = {
		cwd, hasUI: false, isProjectTrusted: () => false,
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getEntries: () => [], getSessionFile: () => "session.jsonl" },
		ui: { notify() {}, setStatus() {}, select: async () => undefined },
	};
	return { hooks, ctx };
}

/** Runs before_agent_start and returns the available_agents section. */
async function section(harness) {
	const { hooks, ctx } = harness;
	const event = { systemPromptOptions: { sections: {} } };
	await hooks.before_agent_start(event, ctx);
	return event.systemPromptOptions.sections.available_agents;
}

/** Runs the harness with PI_PERMISSION_AGENT set, restoring it afterwards. */
async function sectionAs(principal, cwd) {
	const previous = process.env.PI_PERMISSION_AGENT;
	if (principal === undefined) delete process.env.PI_PERMISSION_AGENT;
	else process.env.PI_PERMISSION_AGENT = principal;
	try {
		return await section(harness(cwd));
	} finally {
		if (previous === undefined) delete process.env.PI_PERMISSION_AGENT;
		else process.env.PI_PERMISSION_AGENT = previous;
	}
}

test("a wildcard subagent rule is expanded into concrete delegatable names", async (t) => {
	const root = mkdtempSync(path.join(tmpdir(), "available-agents-project-"));
	writeFileSync(path.join(root, ".pi_agent.yaml"), [
		"name: root-helper",
		"description: Root helper agent from the project yaml",
		"systemPrompt: You are a root helper.",
		"",
	].join("\n"));
	after(() => rmSync(root, { recursive: true, force: true }));

	// A principal whose rules allow every agent via { agent: "*" }; each
	// discovered name must be decided and listed individually. The rules are
	// serialized (child-principal path) so this test does not depend on the
	// contents of the reference blank.yaml.
	const previousAgent = process.env.PI_PERMISSION_AGENT;
	const previousPerms = process.env.PI_PERMISSION_AGENT_PERMISSIONS;
	process.env.PI_PERMISSION_AGENT = "root-helper";
	process.env.PI_PERMISSION_AGENT_PERMISSIONS = JSON.stringify([{ kind: "subagent", agent: "*", path: "/**", action: "allow" }]);
	t.after(() => {
		if (previousAgent === undefined) delete process.env.PI_PERMISSION_AGENT;
		else process.env.PI_PERMISSION_AGENT = previousAgent;
		if (previousPerms === undefined) delete process.env.PI_PERMISSION_AGENT_PERMISSIONS;
		else process.env.PI_PERMISSION_AGENT_PERMISSIONS = previousPerms;
	});
	const text = await sectionAs("root-helper", root);
	assert.ok(text, "section is set");
	assert.match(text, /- blank \(user\): General-purpose blank agent — delegatable/);
	assert.match(text, /- project-inspect \(user\)/);
	assert.match(text, /- root-helper \(project\): Root helper agent from the project yaml — delegatable/);
	// Only delegatable agents are written; nothing else appears. Agent entries look like
	// "- name (source): ..."; other "- " lines (tool documentation) are exempt.
	for (const line of text.split("\n").filter((line) => /^- \S+ \((?:user|project|both)\):/.test(line))) {
		assert.match(line, / — delegatable( \(asks approval\))?$/);
	}
	assert.doesNotMatch(text, /not delegatable/);
});

test("an agent whose rules deny delegation gets the none message", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "available-agents-plain-"));
	after(() => rmSync(root, { recursive: true, force: true }));
	// project-inspect denies every subagent via { kind: subagent, agent: "*", action: deny }.
	assert.match(await sectionAs("project-inspect", root), /^Available subagents: none\./);
});

test("an unapproved .pi_local package is noted after the delegatable list", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "available-agents-local-"));
	mkdirSync(path.join(root, ".pi_local"), { recursive: true });
	after(() => rmSync(root, { recursive: true, force: true }));
	assert.match(await sectionAs(undefined, root), /A \.pi_local package also exists/);
});

test("a child process keeps its own identity for the section", async () => {
	const root = mkdtempSync(path.join(tmpdir(), "available-agents-child-"));
	after(() => rmSync(root, { recursive: true, force: true }));
	// blank_qwen allows all delegation; the child must see that, not the parent's.
	assert.match(await sectionAs("blank_qwen", root), /- blank \(user\): .* — delegatable/);
});