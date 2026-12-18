import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { test } from "node:test";
import { discoverAgents } from "../agents.ts";
import { registerSideAgent, summarizeSideMessage } from "../side-agent.ts";
import { loadSideProfiles, nextCron } from "../side-config.ts";
import { takeSideReturn } from "../side-nav.ts";
import { reserveSideLease, trySideLease } from "../side-transport.ts";

const config = `name: notes
agent: note-taker
events:
  - messages: 2
  - cron: '0 12 * * THU'
`;

function temp(t) {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-side-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("side profiles are optional, multi-document, and validated before use", (t) => {
	const file = path.join(temp(t), ".side-agent.yaml");
	assert.equal(loadSideProfiles(file).size, 0);
	writeFileSync(file, `${config}---\n${config.replace("name: notes", "name: fresh")}`);
	assert.deepEqual([...loadSideProfiles(file).keys()], ["notes", "fresh"]);
	assert.equal(loadSideProfiles(file).get("notes").agent, "note-taker");
	assert.equal(nextCron("0 12 * * THU", Date.parse("2026-01-05T00:00:00Z")), Date.parse("2026-01-08T12:00:00Z"));
	for (const [invalid, error] of [
		[`${config}---\n${config}`, /duplicate/],
		[config.replace("messages: 2", "messages: 0"), /positive/],
		[config.replace("0 12", "61 12"), /cron/],
		[`${config}tools: [bash]\n`, /unknown profile field/],
		[config.replace("agent: note-taker", "agent: ../unsafe"), /globally installed agent/],
		[config.replace("agent: note-taker", "model: side-test/reviewer"), /named agent declaration/],
	]) {
		writeFileSync(file, invalid);
		assert.throws(() => loadSideProfiles(file), error);
	}
});

test("project declarations can name a global profile but not a file", async (t) => {
	const cwd = temp(t);
	writeFileSync(path.join(cwd, ".pi_agent.yaml"), `name: sample\ndescription: Test\nsystemPrompt: Test\nsideAgent: notes\n---\nname: invalid\ndescription: Test\nsystemPrompt: Test\nsideAgent: ../x.yaml\n`);
	const result = await discoverAgents(cwd, "project");
	assert.deepEqual(result.agents.map((agent) => agent.sideAgent), ["notes"]);
	assert.match(result.errors.join("\n"), /sideAgent must be a valid global profile name/);
});

test("the feed includes text but omits main system prompts, thinking, images and tool args", () => {
	assert.equal(summarizeSideMessage({ role: "system", content: "private" }), undefined);
	assert.equal(summarizeSideMessage({ role: "assistant", stopReason: "aborted", content: [] }), undefined);
	assert.equal(summarizeSideMessage({ role: "assistant", content: [
		{ type: "thinking", thinking: "private" },
		{ type: "toolCall", name: "read", arguments: { path: "ignored" } },
		{ type: "text", text: "hello" },
	] }), "assistant: [called read]\nhello");
	assert.equal(summarizeSideMessage({ role: "toolResult", toolName: "read", content: [
		{ type: "image", data: "ignored" }, { type: "text", text: "result" },
	] }), "tool result (read): [image omitted]\nresult");
});

function harness(getAgent, cwd, file, header, agentOverrides = {}) {
	const hooks = {}, commands = {}, notices = [], opened = [], statuses = {}, prompts = [];
	const configured = { name: "note-taker", source: "user", model: "side-test/Reviewer:off", systemPrompt: "Keep short notes.", permissions: [{ kind: "tool", tool: "bash", action: "allow" }], ...agentOverrides };
	const model = { provider: "side-test", id: "reviewer", name: "Reviewer" };
	const ctx = {
		cwd, hasUI: true,
		sessionManager: { getSessionFile: () => file, getHeader: () => header, getSessionId: () => header?.id ?? "test-session" },
		modelRegistry: { find: () => undefined, getAvailable: () => [model] },
		ui: { confirm: async () => true, select: async (_title, choices) => choices[0], setStatus: (key, value) => { statuses[key] = value; }, notify: (message) => notices.push(message) },
		isIdle: () => true,
		waitForIdle: async () => {},
		switchSession: async (target, options) => {
			opened.push(target);
			await options?.withSession?.({ sendUserMessage: async (prompt) => { prompts.push(prompt); }, ui: ctx.ui });
			return { cancelled: false };
		},
	};
	const pi = {
		on: (name, fn) => { hooks[name] = fn; },
		registerCommand: (name, options) => { commands[name] = options.handler; },
		setActiveTools: () => {},
		sendUserMessage: (prompt) => prompts.push(prompt),
	};
	const activate = registerSideAgent(pi, getAgent, (name) => name === configured.name ? configured : undefined);
	return { hooks, commands, ctx, notices, opened, statuses, prompts, activate };
}

async function waitFor(condition) {
	for (let attempts = 0; attempts < 250; attempts++) {
		if (condition()) return;
		await sleep(20);
	}
	assert.fail("Timed out waiting for the assistant");
}

test("cron skips idle ticks, then triggers on buffered text and cancels on shutdown", async (t) => {
	const dir = temp(t);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
	writeFileSync(path.join(dir, ".side-agent.yaml"), config.replace("0 12 * * THU", "* * * * *"));
	const agent = { name: "primary", source: "user", sideAgent: "notes" };
	const h = harness(() => agent, dir, path.join(dir, "main.jsonl"));
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-01-08T11:59:59Z") });
	await h.hooks.session_start({}, h.ctx);
	t.mock.timers.tick(1000);
	assert.equal(h.statuses["side-agent"], "side: notes");
	h.hooks.message_end({ message: { role: "user", content: "Cron only" } }, h.ctx);
	assert.equal(h.statuses["side-agent"], "side: notes");
	t.mock.timers.tick(60_000);
	assert.match(h.statuses["side-agent"], /running/);
	await h.hooks.session_shutdown();
	assert.deepEqual(h.notices, []);
});

test("local /side takes over the running batch and can send a prompt with it", async (t) => {
	const dir = temp(t);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
	writeFileSync(path.join(dir, ".side-agent.yaml"), config.replace("messages: 2", "messages: 1"));
	const main = path.join(dir, "main.jsonl");
	writeFileSync(main, "main sentinel\n");
	const agent = { name: "primary", source: "user", sideAgent: "notes" };
	const h = harness(() => agent, dir, main);
	await h.hooks.session_start({}, h.ctx);
	h.hooks.message_end({ message: { role: "user", content: "Forward this" } }, h.ctx);
	await h.commands.side("What changed?", h.ctx);
	assert.equal(h.opened.length, 1, h.notices.join("\n"));
	assert.equal(h.prompts.length, 1);
	assert.match(h.prompts[0], /Forward this[\s\S]*What changed\?/);
	assert.equal(readFileSync(main, "utf8"), "main sentinel\n");
	assert.equal(takeSideReturn(h.opened[0], main), "primary");
	await h.hooks.session_shutdown({ reason: "quit" }, h.ctx);
});

test("restart archives the old transcript and clears buffered messages", async (t) => {
	const dir = temp(t);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
	writeFileSync(path.join(dir, ".side-agent.yaml"), config);
	const main = path.join(dir, "main.jsonl");
	writeFileSync(main, "main sentinel\n");
	const agent = { name: "primary", source: "user", sideAgent: "notes" };
	const h = harness(() => agent, dir, main);
	await h.hooks.session_start({}, h.ctx);
	await h.commands.side("", h.ctx);
	const file = h.opened[0];
	const otherDir = path.join(dir, "other");
	mkdirSync(otherDir);
	const otherMain = path.join(otherDir, "main.jsonl");
	writeFileSync(otherMain, "other sentinel\n");
	const other = harness(() => agent, otherDir, otherMain);
	const originalCwd = process.cwd();
	try {
		process.chdir(otherDir);
		await other.hooks.session_start({}, other.ctx);
		await other.commands.side("", other.ctx);
	} finally {
		process.chdir(originalCwd);
	}
	t.after(() => other.hooks.session_shutdown({ reason: "quit" }, other.ctx));
	assert.deepEqual(other.opened, [file]);
	other.hooks.message_end({ message: { role: "user", content: "other buffered" } }, other.ctx);
	const old = readFileSync(file, "utf8");
	writeFileSync(file, old + '{"type":"message","message":{"role":"user","content":"old"}}\n');
	h.hooks.message_end({ message: { role: "user", content: "buffered" } }, h.ctx);
	await h.commands.side("restart", h.ctx);
	const fresh = readFileSync(file, "utf8");
	assert.notEqual(JSON.parse(old.split("\n")[0]).id, JSON.parse(fresh.split("\n")[0]).id);
	assert.doesNotMatch(fresh, /old|buffered/);
	const archive = readdirSync(path.dirname(file)).find((name) => name.startsWith("archive-"));
	assert.match(readFileSync(path.join(path.dirname(file), archive), "utf8"), /old/);
	assert.match(h.statuses["side-agent"], new RegExp(JSON.parse(fresh.split("\n")[0]).id.slice(0, 8)));
	await waitFor(() => other.statuses["side-agent"] === h.statuses["side-agent"]);
	other.hooks.message_end({ message: { role: "user", content: "new buffered" } }, other.ctx);
	assert.equal(other.statuses["side-agent"], h.statuses["side-agent"], "the old batch must not trigger a worker");
	assert.equal(readFileSync(main, "utf8"), "main sentinel\n");
	assert.equal(readFileSync(otherMain, "utf8"), "other sentinel\n");
	await h.hooks.session_shutdown({ reason: "quit" }, h.ctx);
});

test("viewer restart reloads a fresh transcript and retains the lease", async (t) => {
	const dir = temp(t);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
	writeFileSync(path.join(dir, ".side-agent.yaml"), config);
	const main = path.join(dir, "main.jsonl");
	writeFileSync(main, "main\n");
	const agent = { name: "primary", source: "user", sideAgent: "notes" };
	const primary = harness(() => agent, dir, main);
	await primary.hooks.session_start({}, primary.ctx);
	await primary.commands.side("", primary.ctx);
	const file = primary.opened[0];
	const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
	reserveSideLease(file, trySideLease(file));
	const side = harness(() => undefined, dir, file, header);
	await side.hooks.session_start({}, side.ctx);
	side.ctx.switchSession = async () => ({ cancelled: true });
	await side.commands.side("restart", side.ctx);
	assert.equal(JSON.parse(readFileSync(file, "utf8").split("\n")[0]).id, header.id);
	assert.equal(trySideLease(file), undefined);
	let next;
	side.ctx.switchSession = async () => {
		const fresh = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
		assert.notEqual(fresh.id, header.id);
		await side.hooks.session_shutdown({ reason: "resume" }, side.ctx);
		assert.equal(takeSideReturn(file, file), undefined);
		next = harness(() => undefined, dir, file, fresh);
		await next.hooks.session_start({}, next.ctx);
		return { cancelled: false };
	};
	await side.commands.side("restart", side.ctx);
	assert.match(next.statuses["side-agent"], /live assistant/);
	assert.equal(trySideLease(file), undefined);
	await next.commands.side("", next.ctx);
	assert.deepEqual(next.opened, [main]);
	assert.equal(takeSideReturn(file, main), "primary");
	await next.hooks.session_shutdown({ reason: "quit" }, next.ctx);
	await primary.hooks.session_shutdown({ reason: "quit" }, primary.ctx);
});

test("message trigger exposes declared file tools to the worker and another Pi can attach", { timeout: 25_000 }, async (t) => {
	const dir = temp(t);
	const configDir = path.join(dir, "global");
	mkdirSync(configDir);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = configDir;
	t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
	const main = path.join(dir, "main.jsonl");
	const mainId = "source-session-123";
	const mainTranscript = `${JSON.stringify({ type: "session", id: mainId, cwd: dir })}\n`;
	writeFileSync(main, mainTranscript);
	writeFileSync(path.join(configDir, ".side-agent.yaml"), config);
	const requests = [];
	const server = createServer(async (req, res) => {
		if (req.method !== "POST") { res.writeHead(404).end(); return; }
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push(JSON.parse(body));
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(`data: ${JSON.stringify({ id: "side", object: "chat.completion.chunk", created: 1, model: "reviewer", choices: [{ index: 0, delta: { role: "assistant", content: "A private note." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.closeAllConnections(); server.close(); });
	writeFileSync(path.join(configDir, "models.json"), JSON.stringify({ providers: {
		"side-test": {
			api: "openai-completions", apiKey: "test-key", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
			models: [{ id: "reviewer", name: "Reviewer", reasoning: false, input: ["text"], contextWindow: 16_000, maxTokens: 512 }],
		},
	} }));
	const agent = { name: "primary", source: "project", sideAgent: "notes" };
	const primary = harness(() => agent, dir, main, undefined, { permissions: [{ kind: "tool", tool: "read", action: "allow" }, { kind: "tool", tool: "write", action: "allow" }] });
	t.after(() => primary.hooks.session_shutdown());
	primary.ctx.ui.confirm = async () => false;
	await primary.hooks.session_start({}, primary.ctx);
	await primary.commands.side("", primary.ctx);
	assert.match(primary.notices.pop(), /No assistant sessions yet/);
	primary.ctx.ui.confirm = async () => true;
	await primary.activate(agent, primary.ctx);
	const emit = (role, text) => primary.hooks.message_end({ message: { role, content: text } }, primary.ctx);
	emit("user", "Earlier branch");
	primary.hooks.session_tree();
	emit("user", "First message");
	assert.match(primary.statuses["side-agent"], /^side: notes #[a-f\d]{8}$/);
	emit("assistant", "Second message");
	assert.match(primary.statuses["side-agent"], /running/);
	await waitFor(() => /updated|error/.test(primary.statuses["side-agent"]));
	assert.equal(requests.length, 1, primary.notices.join("\n"));
	assert.deepEqual(requests[0].tools.map((tool) => tool.function.name), ["read", "write"]);
	assert.equal(requests[0].model, "reviewer");
	assert.match(JSON.stringify(requests[0].messages), /Keep short notes\./);
	assert.match(JSON.stringify(requests[0].messages), /First message.*Second message/);
	assert.doesNotMatch(JSON.stringify(requests[0].messages), /Earlier branch/);
	assert.equal(readFileSync(main, "utf8"), mainTranscript);
	const viewerFile = path.join(dir, "viewer.jsonl");
	writeFileSync(viewerFile, "viewer sentinel\n");
	const viewer = harness(() => ({ name: "viewer" }), dir, viewerFile);
	let side;
	let sideFile;
	let choice;
	viewer.ctx.ui.select = async (_title, [label]) => { choice = label; return label; };
	viewer.ctx.switchSession = async (target) => {
		sideFile = target;
		const lines = readFileSync(sideFile, "utf8").trim().split("\n").map(JSON.parse);
		assert.equal(lines[0].parentSession, main);
		assert.ok(choice.includes(`#${lines[0].id} · main #${mainId.slice(0, 8)}`));
		assert.ok(primary.statuses["side-agent"].includes(`#${lines[0].id.slice(0, 8)}`));
		assert.ok(lines.some((entry) => entry.message?.content?.[0]?.text === "A private note."));
		side = harness(() => undefined, dir, sideFile, lines[0]);
		await side.hooks.session_start({}, side.ctx);
		return { cancelled: false };
	};
	await viewer.commands.side("connect", viewer.ctx);
	assert.ok(side, viewer.notices.join("\n"));
	t.after(() => side.hooks.session_shutdown({ reason: "quit" }, side.ctx));
	assert.match(side.statuses["side-agent"], /live assistant/);
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
		const { trySideLease } = await import(process.argv[1]);
		const release = trySideLease(process.argv[2]);
		if (release) { release(); process.exitCode = 1; }
	`, new URL("../side-transport.ts", import.meta.url).href, sideFile], { timeout: 5000, encoding: "utf8" });
	assert.equal(child.status, 0, child.stderr);
	assert.equal(side.hooks.tool_call({ toolName: "bash" }, side.ctx), undefined);
	assert.equal(side.hooks.tool_call({ toolName: "write" }, side.ctx).block, true);
	await side.commands.side("Tell me more", side.ctx);
	assert.deepEqual(side.prompts, ["Tell me more"]);
	const another = harness(() => undefined, dir, viewerFile);
	await another.commands.side("connect", another.ctx);
	assert.match(another.notices.pop(), /Connection queued/);
	assert.deepEqual(another.opened, []);
	await another.commands.side("cancel", another.ctx);
	assert.match(another.notices.pop(), /cancelled/);
	await another.commands.side("connect", another.ctx);
	assert.match(another.notices.pop(), /Connection queued/);
	const cancelled = harness(() => undefined, dir, viewerFile);
	await cancelled.commands.side("connect", cancelled.ctx);
	await cancelled.commands.side("cancel", cancelled.ctx);
	emit("user", "Post-attachment question");
	emit("assistant", "Post-attachment response");
	await waitFor(() => side.prompts.length === 2);
	assert.match(side.prompts[1], /Post-attachment question/);
	assert.equal(requests.length, 1, "the attached viewer gets the batch instead of a second worker");
	await side.commands.side("", side.ctx);
	assert.deepEqual(side.opened, [viewerFile]);
	assert.equal(takeSideReturn(sideFile, viewerFile), "viewer");
	await side.hooks.session_shutdown({ reason: "quit" }, side.ctx);
	await waitFor(() => another.opened.length === 1);
	assert.deepEqual(another.opened, [sideFile]);
	assert.deepEqual(cancelled.opened, []);
});
