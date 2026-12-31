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
	assert.deepEqual(
		sent.map((m) => m.details?.kind),
		["user", "assistant", "toolResult"],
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
	const component = live.content(null, { fg: (_c, t) => t, bg: (_c, t) => t });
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