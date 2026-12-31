/**
 * session-mirror: mirror conversation updates between pi windows attached to
 * the same session file (e.g. two windows that both `/resume`d the session).
 *
 * Each window tails its session file. Entries appended by *another* process
 * (not yet in the local session manager) are re-sent locally as a custom
 * message rendered with the real chat components, so both windows show the
 * same conversation — including each window's own user messages. Mirror
 * messages are tagged with a custom type and skipped on the tailing side, so
 * mirrored content never bounces back (loop-safe in any number of windows).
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

const MIRROR_TYPE = "session-mirror";
const POLL_MS = 400;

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
	let timer: ReturnType<typeof setInterval> | undefined;
	let byteOffset = 0;
	let partial = "";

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

	pi.on("session_start", async (_event, ctx) => {
		if (timer) clearInterval(timer);
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		byteOffset = fs.existsSync(file) ? fs.statSync(file).size : 0;
		partial = "";
		const mirroredIds = new Set<string>();
		const pending = new Map<string, MirrorEntry>();

		const mirror = (entry: MirrorEntry): void => {
			const payload = toPayload(entry);
			if (!payload) return;
			mirroredIds.add(entry.id);
			pi.sendMessage({ customType: MIRROR_TYPE, content: summaryOf(payload), display: true, details: payload }, { triggerTurn: false });
		};

		const poll = () => {
			let size: number;
			try {
				size = fs.statSync(file).size;
			} catch {
				return;
			}
			const known = new Set(ctx.sessionManager.getEntries().map((entry) => entry.id));

			// Re-check entries seen on a previous cycle: if they are still not in
			// the local session manager, they came from another window → mirror.
			// (Local writes land in the manager right away and get pruned here.)
			for (const [id, entry] of [...pending]) {
				if (known.has(id)) {
					pending.delete(id);
					continue;
				}
				pending.delete(id);
				mirror(entry);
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
				// First sighting of an unknown entry: wait one cycle before mirroring.
				pending.set(entry.id, entry);
			}
		};

		timer = setInterval(poll, POLL_MS);
		// Never hold the process open on account of mirroring.
		timer.unref?.();
		poll();
	});

	pi.on("session_shutdown", async () => {
		if (timer) clearInterval(timer);
		timer = undefined;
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