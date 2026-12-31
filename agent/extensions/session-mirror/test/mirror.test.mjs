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
	const ctx = { sessionManager: { getSessionFile: () => file, getEntries: () => entries } };
	await handlers.session_start[0]({}, ctx);
	return { dir, file, entries, sent, renderers, handlers };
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