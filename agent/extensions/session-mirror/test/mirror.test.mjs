import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";

initTheme();

const setup = async () => {
	const ext = (await import("../index.ts")).default;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-test-"));
	const file = path.join(dir, "s.jsonl");
	fs.writeFileSync(file, "");
	const handlers = {};
	const renderers = {};
	const sent = [];
	const pi = {
		on: (event, handler) => (handlers[event] ??= []).push(handler),
		registerMessageRenderer: (type, renderer) => (renderers[type] = renderer),
		sendMessage: (msg) => sent.push(msg),
	};
	ext(pi);
	const entries = [];
	const widgets = [];
	const state = { idle: true };
	const ctx = {
		mode: "tui",
		isIdle: () => state.idle,
		ui: { setWidget: (key, content, options) => widgets.push({ key, content, options }) },
		sessionManager: { getSessionFile: () => file, getEntries: () => entries },
	};
	await handlers.session_start[0]({}, ctx);
	return { dir, file, entries, sent, renderers, handlers, widgets, state };
};

test("mirrors peer entries, skips own/local/non-message entries", { timeout: 20000 }, async (t) => {
	const { dir, file, entries, sent, renderers, handlers } = await setup();
	t.after(() => {
		handlers.session_shutdown?.[0]?.();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const peer = [
		{ id: "e1", type: "message", message: { role: "user", content: "hello from peer" } },
		{ id: "e2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "peer reply" }], stopReason: "stop" } },
		{
			id: "e3",
			type: "message",
			message: { role: "toolResult", toolName: "bash", toolCallId: "tc1", content: [{ type: "text", text: "out" }] },
		},
		{ id: "e4", type: "custom", customType: "session-mirror", message: { role: "custom" } },
		{ id: "e5", type: "compaction", fromId: "x" },
		{ id: "e6", type: "message", message: { role: "user", content: "local write" } },
	];
	entries.push(peer[5]); // e6 is local → must not be mirrored back.
	fs.appendFileSync(
		file,
		peer.map((e) => JSON.stringify(e)).join("\n") + "\n",
	);

	await new Promise((r) => setTimeout(r, 1300));
	// toolResult updates the assistant's tool box in place — no chat item.
	assert.deepEqual(
		sent.map((m) => m.details?.kind),
		["user", "assistant"],
	);
	assert.equal(sent[0].customType, "session-mirror");
	assert.equal(sent[0].display, true);

	const theme = { fg: (_c, t) => t, bg: (_c, t) => t };
	for (const msg of sent) {
		const component = renderers[msg.customType]?.(msg, { expanded: false, outputPad: 0 }, theme);
		assert.ok(component, `renderer missing for ${msg.details?.kind}`);
		assert.ok(component.render(80).length > 0);
	}
});

test("tool results update the assistant's tool box in place, no duplicate item", { timeout: 20000 }, async (t) => {
	const { dir, file, sent, renderers, handlers } = await setup();
	t.after(() => {
		handlers.session_shutdown?.[0]?.();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	fs.appendFileSync(
		file,
		JSON.stringify({
			id: "a1",
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "x" }, { type: "toolCall", id: "tc9", name: "bash", arguments: {} }], stopReason: "toolUse" },
		}) + "\n",
	);
	await new Promise((r) => setTimeout(r, 700));
	assert.deepEqual(
		sent.map((m) => m.details?.kind),
		["assistant"],
	);
	const theme = { fg: (_c, t) => t, bg: (_c, t) => t };
	const component = renderers["session-mirror"](sent[0], { expanded: false, outputPad: 1 }, theme);
	assert.ok(component.render(80).length > 0);

	// The result arrives after the tool box rendered: in-place update only.
	fs.appendFileSync(
		file,
		JSON.stringify({ id: "r1", type: "message", message: { role: "toolResult", toolName: "bash", toolCallId: "tc9", content: [{ type: "text", text: "done" }] } }) + "\n",
	);
	await new Promise((r) => setTimeout(r, 700));
	assert.deepEqual(
		sent.map((m) => m.details?.kind),
		["assistant"],
	);
});

test("streaming widget shows live tool boxes while the owner composes them", { timeout: 20000 }, async (t) => {
	const { dir, file, widgets, handlers } = await setup();
	t.after(() => {
		handlers.session_shutdown?.[0]?.();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const streamFile = `${file}.stream.json`;
	const partial = (args) =>
		JSON.stringify({
			streaming: true,
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "writing now" },
					{ type: "toolCall", id: "tc1", name: "write", arguments: args },
				],
			},
		});
	fs.writeFileSync(streamFile, partial({ path: "a.txt", content: "first" }));
	await new Promise((r) => setTimeout(r, 500));
	const factory = widgets.at(-1)?.content;
	assert.ok(factory, "streaming widget set");
	let text = factory({}).render(96).join("\n");
	assert.ok(text.includes("write"), "tool box visible while composing");
	// Arguments stream in: the same component updates in place.
	fs.writeFileSync(streamFile, partial({ path: "a.txt", content: "first\nsecond\nthird" }));
	await new Promise((r) => setTimeout(r, 500));
	text = widgets.at(-1).content({}).render(96).join("\n");
	assert.ok(text.includes("second"), "arguments update in place");
	// Stream end clears the widget.
	fs.writeFileSync(streamFile, JSON.stringify({ streaming: false, message: { role: "assistant", content: [], stopReason: "stop" } }));
	await new Promise((r) => setTimeout(r, 500));
	assert.equal(widgets.at(-1)?.content, undefined);
});

test("readMirrorSettings honors user and trusted project settings", async () => {
	const { readMirrorSettings } = await import("../index.ts");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-settings-"));
	const userFile = path.join(dir, "user.json");
	const projectFile = path.join(dir, "project.json");
	fs.writeFileSync(
		userFile,
		JSON.stringify({ hideThinkingBlock: true, terminal: { showImages: false, imageWidthCells: 40 }, markdown: { codeBlockIndent: "\t" }, outputPad: 0 }),
	);
	fs.writeFileSync(projectFile, JSON.stringify({ hideThinkingBlock: false }));

	const trusted = readMirrorSettings(userFile, projectFile, true);
	assert.equal(trusted.hideThinkingBlock, false); // project override
	assert.equal(trusted.showImages, false);
	assert.equal(trusted.imageWidthCells, 40);
	assert.equal(trusted.codeBlockIndent, "\t");
	assert.equal(trusted.outputPad, 0);

	const untrusted = readMirrorSettings(userFile, projectFile, false);
	assert.equal(untrusted.hideThinkingBlock, true); // project ignored

	const missing = readMirrorSettings(path.join(dir, "nope.json"), undefined, false);
	assert.deepEqual(missing, { hideThinkingBlock: false, showImages: true, imageWidthCells: 60, codeBlockIndent: "  ", outputPad: 1 });
	fs.rmSync(dir, { recursive: true, force: true });
});

test("preloads built-in tool renderers so boxes match the main chat", async () => {
	const { getToolRenderers } = await import("../index.ts");
	// The preload is async; give it a moment.
	await new Promise((r) => setTimeout(r, 300));
	const renderers = getToolRenderers();
	for (const name of ["read", "bash", "edit", "write", "grep", "ls"]) {
		assert.ok(renderers[name]?.renderCall || renderers[name]?.renderResult, `${name} renderers`);
	}
});

test("owner writes stream snapshots; siblings render them as a widget", { timeout: 20000 }, async (t) => {
	const { dir, file, handlers, widgets, state } = await setup();
	t.after(() => {
		handlers.session_shutdown?.[0]?.();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const streamFile = `${file}.stream.json`;
	const partial = { role: "assistant", content: [{ type: "text", text: "streaming words" }] };
	handlers.message_update?.[0]?.({ message: partial }, { sessionManager: { getSessionFile: () => file } });
	assert.ok(fs.existsSync(streamFile), "stream snapshot written");
	const snap = JSON.parse(fs.readFileSync(streamFile, "utf8"));
	assert.equal(snap.streaming, true);

	await new Promise((r) => setTimeout(r, 400));
	const live = widgets.at(-1);
	assert.equal(live?.key, "session-mirror-stream");
	assert.equal(typeof live?.content, "function");
	const component = live.content({ terminal: { rows: 40 } }, { fg: (_c, t) => t, bg: (_c, t) => t });
	assert.ok(component.render(80).join("\n").includes("streaming words"));

	// Owner window (locally streaming) does not render the widget.
	state.idle = false;
	const before = widgets.length;
	handlers.message_update?.[0]?.({ message: partial }, { sessionManager: { getSessionFile: () => file } });
	await new Promise((r) => setTimeout(r, 400));
	assert.equal(widgets.length, before);

	// Message ends: widget clears.
	state.idle = true;
	handlers.message_end?.[0]?.({ message: partial }, { sessionManager: { getSessionFile: () => file } });
	await new Promise((r) => setTimeout(r, 400));
	assert.equal(widgets.at(-1)?.content, undefined);
});

test("tool calls mirror as real tool boxes with in-place results", { timeout: 20000 }, async (t) => {
	const { dir, file, sent, renderers, handlers } = await setup();
	t.after(() => {
		handlers.session_shutdown?.[0]?.();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const theme = { fg: (_c, t) => t, bg: (_c, t) => t };
	const render = (msg) => renderers[msg.customType]?.(msg, { expanded: false, outputPad: 0 }, theme);

	fs.appendFileSync(
		file,
		JSON.stringify({
			id: "a1",
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "running a tool" },
					{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo hi" } },
				],
				stopReason: "toolUse",
			},
		}) + "\n",
	);
	await new Promise((r) => setTimeout(r, 600));
	assert.equal(sent.length, 1);
	const live = render(sent[0]);
	assert.ok(live.render(100).join("\n").includes("echo hi"), "tool args shown");
	assert.ok(!live.render(100).join("\n").includes("peer-out"), "no result yet");

	fs.appendFileSync(
		file,
		JSON.stringify({
			id: "r1",
			type: "message",
			message: { role: "toolResult", toolCallId: "tc1", toolName: "bash", content: [{ type: "text", text: "peer-out" }], isError: false },
		}) + "\n",
	);
	await new Promise((r) => setTimeout(r, 600));
	// The component already on screen was updated in place...
	assert.ok(live.render(100).join("\n").includes("peer-out"), "result applied in place");
	// ...and renderer rebuilds re-apply it.
	assert.ok(render(sent[0]).render(100).join("\n").includes("peer-out"), "result survives rebuild");
});

test("mirrors entries appended in a later cycle (event-driven wake)", { timeout: 20000 }, async (t) => {
	const { dir, file, sent, handlers } = await setup();
	t.after(() => {
		handlers.session_shutdown?.[0]?.();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	fs.appendFileSync(file, JSON.stringify({ id: "l1", type: "message", message: { role: "user", content: "one" } }) + "\n");
	await new Promise((r) => setTimeout(r, 600));
	fs.appendFileSync(file, JSON.stringify({ id: "l2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "two" }], stopReason: "stop" } }) + "\n");
	await new Promise((r) => setTimeout(r, 1300));
	assert.deepEqual(
		sent.map((m) => m.details?.kind),
		["user", "assistant"],
	);
});

test("TailClamp keeps the streaming tail and re-wraps OSC 133 zones", { timeout: 20000 }, async () => {
	const { TailClamp } = await import("../index.ts");
	const ZA = "\x1b]133;A\x07";
	const ZBC = "\x1b]133;B\x07\x1b]133;C\x07";
	const inner = {
		render: () => {
			const lines = Array.from({ length: 12 }, (_, i) => `line-${i}`);
			lines[0] = ZA + lines[0];
			lines[lines.length - 1] += ZBC;
			return lines;
		},
		invalidate: () => {},
	};
	const clamp = new TailClamp(inner, () => 3);
	assert.deepEqual(clamp.render(80), [ZA + "line-9", "line-10", "line-11" + ZBC]);
	const short = new TailClamp(
		{
			render: () => ["a", "b"],
			invalidate: () => {},
		},
		() => 10,
	);
	assert.deepEqual(short.render(80), ["a", "b"]);
});