/**
 * session-mirror: mirror conversation updates between pi windows attached to
 * the same session file (e.g. two windows that both `/resume`d the session).
 *
 * Each window tails its session file. Entries appended by *another* process
 * (not yet in the local session manager) are re-sent locally as a custom
 * message rendered with the real chat components, so both windows show the
 * same conversation — including each window's own user messages. Local
 * writes land in the session manager synchronously with their file append,
 * so an entry missing from the manager at tick time came from a peer.
 * Mirror messages are tagged with a custom type and skipped on the tailing
 * side, so mirrored content never bounces back (loop-safe in any number of
 * windows).
 *
 * Granularity is per session entry: user messages, assistant messages (on
 * completion — streaming tokens live in the owner's buffer), and tool
 * results. Compaction/label/branch entries are skipped.
 */
import * as fs from "node:fs";
import {
	AssistantMessageComponent,
	UserMessageComponent,
	getMarkdownTheme,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { watchAndTick } from "../subagent/tail.ts";

const MIRROR_TYPE = "session-mirror";
/** Widget key + stream side-channel (<session>.stream.json). */
const STREAM_WIDGET = "session-mirror-stream";
const STREAM_THROTTLE_MS = 150;
const streamPathOf = (sessionFile: string): string => `${sessionFile}.stream.json`;

type MirrorPayload =
	| { kind: "user"; text: string }
	| { kind: "assistant"; message: Record<string, unknown> }
	| { kind: "toolResult"; toolName: string; toolCallId: string; text: string; isError: boolean };

interface MirrorEntry {
	id: string;
	type: string;
	customType?: string;
	message?: { role?: string; content?: unknown; toolName?: string; toolCallId?: string; isError?: boolean };
}

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (Array.isArray(content))
		return content
			.filter((part): part is { type: "text"; text: string } => Boolean(part) && typeof part === "object" && (part as { type?: string }).type === "text")
			.map((part) => part.text ?? "")
			.join("\n");
	return "";
};

const summaryOf = (payload: MirrorPayload): string => {
	const text = payload.kind === "assistant" ? textOf((payload.message as { content?: unknown }).content) : payload.kind === "user" ? payload.text : payload.text;
	return text.slice(0, 120).replace(/\s+/g, " ");
};

export default function (pi: ExtensionAPI) {
	let stopTail: (() => void) | undefined;
	let stopStream: (() => void) | undefined;
	let byteOffset = 0;
	let partial = "";
	let lastStreamWrite = 0;

	pi.registerMessageRenderer(MIRROR_TYPE, (message, options, theme) => {
		const payload = message.details as MirrorPayload | undefined;
		if (!payload) return undefined;
		const markdownTheme = getMarkdownTheme();
		if (payload.kind === "user") return new UserMessageComponent(payload.text, markdownTheme, options.outputPad);
		if (payload.kind === "assistant") return new AssistantMessageComponent(payload.message as never, false, markdownTheme, undefined, options.outputPad);
		const box = new Container();
		box.addChild(new Text(theme.fg("accent", `⚙ ${payload.toolName || payload.toolCallId} ${payload.isError ? "✗" : "✓"}`), 0, 0));
		const preview = payload.text.slice(0, 400);
		if (preview) box.addChild(new Text(theme.fg("muted", preview), 0, 0));
		return box;
	});

	// Owner side of the live stream: whoever is streaming writes throttled
	// snapshots of the partial assistant message to the side-channel file.
	pi.on("message_update", async (event, ctx) => {
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		const message = event.message as { role?: string } | undefined;
		if (message?.role !== "assistant") return;
		const now = Date.now();
		if (now - lastStreamWrite < STREAM_THROTTLE_MS) return;
		lastStreamWrite = now;
		try {
			fs.writeFileSync(streamPathOf(file), JSON.stringify({ streaming: true, message: event.message }), "utf8");
		} catch {
			/* best effort */
		}
	});

	pi.on("message_end", async (event, ctx) => {
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		try {
			fs.writeFileSync(streamPathOf(file), JSON.stringify({ streaming: false, message: event.message }), "utf8");
		} catch {
			/* best effort */
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		stopTail?.();
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		byteOffset = fs.existsSync(file) ? fs.statSync(file).size : 0;
		partial = "";
		const mirroredIds = new Set<string>();

		const poll = () => {
			let size: number;
			try {
				size = fs.statSync(file).size;
			} catch {
				return;
			}
			if (size <= byteOffset) return;
			const fd = fs.openSync(file, "r");
			const buffer = Buffer.alloc(size - byteOffset);
			fs.readSync(fd, buffer, 0, buffer.length, byteOffset);
			fs.closeSync(fd);
			byteOffset = size;
			const text = partial + buffer.toString("utf8");
			const lines = text.split("\n");
			partial = lines.pop() ?? "";

			const known = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));
			for (const line of lines) {
				if (!line.trim()) continue;
				let entry: MirrorEntry;
				try {
					entry = JSON.parse(line) as MirrorEntry;
				} catch {
					continue;
				}
				if (mirroredIds.has(entry.id)) continue;
				// Mirror messages (ours or a peer's) are not mirrored again.
				if (entry.type === "custom" && entry.customType === MIRROR_TYPE) continue;
				if (known.has(entry.id)) continue;
				const payload = toPayload(entry);
				if (!payload) {
					mirroredIds.add(entry.id);
					continue;
				}
				// Local writes land in the session manager synchronously with
				// their file append, so a missing entry here came from a peer.
				mirroredIds.add(entry.id);
				pi.sendMessage({ customType: MIRROR_TYPE, content: summaryOf(payload), display: true, details: payload }, { triggerTurn: false });
			}
		};

		// Event-driven tail; the fallback interval only covers missed events.
		stopTail = watchAndTick(() => file, poll, 1500);

		// Sibling side of the live stream: while the stream file says
		// "streaming" and the local agent is idle (we are not the owner of
		// this turn), render the partial message as a widget above the editor.
		// Pre-create the side file so the watcher attaches immediately.
		const streamFile = streamPathOf(file);
		if (!fs.existsSync(streamFile)) {
			try {
				fs.writeFileSync(streamFile, "", "utf8");
			} catch {
				/* best effort */
			}
		}
		stopStream = watchAndTick(
			() => streamFile,
			() => {
				if (ctx.mode !== "tui") return;
				let snap: { streaming?: boolean; message?: Record<string, unknown> } | undefined;
				try {
					snap = JSON.parse(fs.readFileSync(streamFile, "utf8"));
				} catch {
					return;
				}
				if (!snap?.streaming) {
					ctx.ui.setWidget(STREAM_WIDGET, undefined);
					return;
				}
				if (!ctx.isIdle()) return;
				const message = snap.message;
				ctx.ui.setWidget(
					STREAM_WIDGET,
					() => new AssistantMessageComponent(message as never, false, getMarkdownTheme(), undefined, 0),
					{ placement: "aboveEditor" },
				);
			},
			750,
		);
	});

	pi.on("session_shutdown", async () => {
		stopTail?.();
		stopTail = undefined;
		stopStream?.();
		stopStream = undefined;
	});
}

const toPayload = (entry: MirrorEntry): MirrorPayload | undefined => {
	const message = entry.message;
	if (!message || message.role === undefined) return undefined;
	if (message.role === "user") return { kind: "user", text: textOf(message.content) };
	if (message.role === "assistant") return { kind: "assistant", message: message as Record<string, unknown> };
	if (message.role === "toolResult")
		return {
			kind: "toolResult",
			toolName: message.toolName ?? "",
			toolCallId: message.toolCallId ?? "",
			text: textOf(message.content),
			isError: Boolean(message.isError),
		};
	return undefined;
};