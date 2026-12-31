// Renders what the sibling window would display for a mirrored turn:
// assistant text + tool call, then the tool result, then the follow-up text.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";

initTheme();

const ext = (await import("./index.ts")).default;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "show-"));
const file = path.join(dir, "s.jsonl");
fs.writeFileSync(file, "");

const handlers = {};
const renderers = {};
const sent = [];
const pi = {
	on: (e, h) => (handlers[e] ??= []).push(h),
	registerMessageRenderer: (t, r) => (renderers[t] = r),
	sendMessage: (m) => sent.push(m),
};
ext(pi);

const entries = [];
const ctx = { sessionManager: { getSessionFile: () => file, getEntries: () => entries } };
await handlers.session_start[0]({}, ctx);

const now = Date.now();
const peerEntries = [
	{
		id: "a1",
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "Let me look at the directory." },
				{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls -la" } },
			],
			api: "openai-completions",
			provider: "openai",
			model: "gpt-5.2",
			stopReason: "toolUse",
			timestamp: now,
		},
	},
	{
		id: "r1",
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "bash",
			content: [{ type: "text", text: "total 8\ndrwxr-xr-x  2 user user 4096 Dec 31 09:00 .\n-rw-r--r--  1 user user  123 Dec 31 09:00 notes.txt" }],
			details: { cwd: "/tmp", exitCode: 0 },
			isError: false,
			timestamp: now + 1,
		},
	},
	{
		id: "a2",
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "The directory has a single `notes.txt` file." }],
			api: "openai-completions",
			provider: "openai",
			model: "gpt-5.2",
			stopReason: "stop",
			timestamp: now + 2,
		},
	},
];
fs.appendFileSync(
	file,
	peerEntries.map((e) => JSON.stringify(e)).join("\n") + "\n",
);
await new Promise((r) => setTimeout(r, 600));
handlers.session_shutdown?.[0]?.();

const theme = { fg: (_c, t) => t, bg: (_c, t) => t };
console.log(`mirrored ${sent.length} message(s)\n` + "─".repeat(96));
for (const msg of sent) {
	const component = renderers[msg.customType]?.(msg, { expanded: true, outputPad: 1 }, theme);
	if (!component) continue;
	for (const line of component.render(96)) console.log(line);
	console.log("─".repeat(96));
}
fs.rmSync(dir, { recursive: true, force: true });