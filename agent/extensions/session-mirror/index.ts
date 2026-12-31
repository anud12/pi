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
 * completion — streaming tokens live in the owner's buffer), and tool calls,
 * which mirror the main chat's rendering: a ToolExecutionComponent per
 * toolCall block, updated in place when the matching toolResult entry
 * arrives. Compaction/label/branch entries are skipped.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
	AssistantMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	getAgentDir,
	getMarkdownTheme,
	type ExtensionAPI,
	type ToolExecutionOptions,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component, type TUI } from "@earendil-works/pi-tui";
import { fileURLToPath, pathToFileURL } from "node:url";
import { watchAndTick } from "../subagent/tail.ts";

const MIRROR_TYPE = "session-mirror";
/** Tool components the mirror is waiting on a result for (like the main chat). */
const pendingTools = new Map<string, ToolExecutionComponent>();
/** Tool components shown live in the streaming widget while the owner composes them. */
const streamTools = new Map<string, ToolExecutionComponent>();
/** Tool results by toolCallId, so renderer rebuilds re-apply them. */
const toolResults = new Map<string, unknown>();
const MAX_PENDING_TOOLS = 200;
/** The message renderer gets no TUI; tool components only call requestRender. */
const uiStub = { requestRender: () => {} } as unknown as TUI;

/** Display settings the mirror reads from pi's settings files. */
export interface MirrorSettings {
	hideThinkingBlock: boolean;
	showImages: boolean;
	imageWidthCells: number;
	codeBlockIndent: string;
	outputPad: number;
}

const SETTINGS_DEFAULTS: MirrorSettings = { hideThinkingBlock: false, showImages: true, imageWidthCells: 60, codeBlockIndent: "  ", outputPad: 1 };

/**
 * Read the display settings the main chat honors: user settings, then the
 * project settings when the project is trusted. Mirrors the SettingsManager
 * getters for hideThinkingBlock, terminal.showImages/imageWidthCells,
 * outputPad and markdown.codeBlockIndent.
 */
export const readMirrorSettings = (userFile: string, projectFile: string | undefined, projectTrusted: boolean): MirrorSettings => {
	const settings: MirrorSettings = { ...SETTINGS_DEFAULTS };
	const files = projectTrusted && projectFile ? [userFile, projectFile] : [userFile];
	for (const file of files) {
		let raw: unknown;
		try {
			raw = JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			continue;
		}
		const s = raw as Record<string, unknown> | null;
		if (!s || typeof s !== "object") continue;
		if (typeof s.hideThinkingBlock === "boolean") settings.hideThinkingBlock = s.hideThinkingBlock;
		const terminal = s.terminal as Record<string, unknown> | undefined;
		if (terminal) {
			if (typeof terminal.showImages === "boolean") settings.showImages = terminal.showImages;
			const width = terminal.imageWidthCells;
			if (typeof width === "number" && Number.isFinite(width)) settings.imageWidthCells = Math.max(1, Math.floor(width));
		}
		if (typeof s.outputPad === "number") settings.outputPad = s.outputPad === 0 ? 0 : 1;
		const markdown = s.markdown as Record<string, unknown> | undefined;
		if (markdown && typeof markdown.codeBlockIndent === "string") settings.codeBlockIndent = markdown.codeBlockIndent;
	}
	return settings;
};

/** Current display settings, refreshed on session_start. */
let mirrorSettings: MirrorSettings = { ...SETTINGS_DEFAULTS };

/**
 * Built-in tool renderers (the diff box for `edit`, output boxes for
 * `bash`/`read`, …), keyed by tool name. ToolExecutionComponent no longer
 * looks them up itself and the package root does not export them, so they
 * are preloaded through a file-URL import (which bypasses the exports map)
 * from the installed package directory. Rendering falls back to the generic
 * presentation until the preload resolves.
 */
let toolRenderers: Record<string, ToolRenderers | undefined> = {};

/** Test/debug hook: the preloaded built-in renderers by tool name. */
export const getToolRenderers = (): Record<string, ToolRenderers | undefined> => toolRenderers;

const preloadToolRenderers = async (): Promise<void> => {
	try {
		const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
		const pkgRoot = path.resolve(path.dirname(entry), "..");
		const mod = (await import(pathToFileURL(path.join(pkgRoot, "dist/core/tools/renderers/index.js")).href)) as {
			createAllToolRenderers: () => Record<string, ToolRenderers>;
		};
		toolRenderers = mod.createAllToolRenderers();
	} catch {
		/* generic rendering fallback */
	}
};
void preloadToolRenderers();
/** Widget key + stream side-channel (<session>.stream.json). */
const STREAM_WIDGET = "session-mirror-stream";
const STREAM_THROTTLE_MS = 150;
const streamPathOf = (sessionFile: string): string => `${sessionFile}.stream.json`;

/** OSC 133 shell-integration zone markers AssistantMessageComponent wraps in. */
const ZONE_A = "\x1b]133;A\x07";
const ZONE_BC = "\x1b]133;B\x07\x1b]133;C\x07";

/**
 * Clamp a component's rendered output to its last `maxLines()` lines — the
 * streaming tail. pi caps *string* widgets at 10 lines but component widgets
 * are unbounded, so a long thinking block overflows the viewport above the
 * editor and stops repainting; a stable tail height keeps the layout sane.
 */
export class TailClamp {
	private inner: Component;
	private maxLines: () => number;
	constructor(inner: Component, maxLines: () => number) {
		this.inner = inner;
		this.maxLines = maxLines;
	}
	render(width: number): readonly string[] {
		const lines = this.inner.render(width);
		const max = this.maxLines();
		if (lines.length <= max) return lines;
		const out = lines
			.slice(lines.length - max)
			.map((line) => line.replaceAll(ZONE_A, "").replaceAll(ZONE_BC, ""));
		out[0] = ZONE_A + out[0];
		out[out.length - 1] += ZONE_BC;
		return out;
	}
	invalidate(): void {
		this.inner.invalidate?.();
	}
}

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
	let lastCwd = process.cwd();

	pi.registerMessageRenderer(MIRROR_TYPE, (message, options, theme) => {
		const payload = message.details as MirrorPayload | undefined;
		if (!payload) return undefined;
		// Same markdown theme the main chat uses (settings-aware indent).
		const markdownTheme = { ...getMarkdownTheme(), codeBlockIndent: mirrorSettings.codeBlockIndent };
		if (payload.kind === "user") return new UserMessageComponent(payload.text, markdownTheme, options.outputPad);
		if (payload.kind === "assistant") {
			// Mirror the main chat: assistant text plus one tool component per
			// toolCall block; results update those components in place.
			const container = new Container();
			container.addChild(
				new AssistantMessageComponent(payload.message as never, mirrorSettings.hideThinkingBlock, markdownTheme, undefined, options.outputPad),
			);
			const content = (payload.message as { content?: unknown }).content;
			if (Array.isArray(content)) {
				for (const block of content) {
					if (typeof block !== "object" || !block || (block as { type?: string }).type !== "toolCall") continue;
					const call = block as { id?: string; name?: string; arguments?: unknown };
					const component = new ToolExecutionComponent(
						call.name ?? "",
						call.id ?? "",
						call.arguments,
						{
							showImages: mirrorSettings.showImages,
							imageWidthCells: mirrorSettings.imageWidthCells,
							outputPad: options.outputPad,
						} as ToolExecutionOptions,
						// Same built-in renderers the main chat uses (edit diffs,
						// bash/read output boxes), so boxes look identical.
						toolRenderers[call.name ?? ""] ?? undefined,
						uiStub,
						lastCwd,
					);
					// Collapsed like the main chat unless verbose/expanded.
					component.setExpanded(options.expanded);
					// Rebuilds re-run the renderer: re-apply stored results (and
					// aborted/error stops) so the box stays identical across them.
					const stored = toolResults.get(call.id ?? "");
					const stopReason = (payload.message as { stopReason?: string }).stopReason;
					if (stored) component.updateResult(stored as never);
					else if (stopReason === "aborted" || stopReason === "error")
						component.updateResult({
							content: [{ type: "text", text: stopReason === "aborted" ? "Operation aborted" : ((payload.message as { errorMessage?: string }).errorMessage || "Error") }],
							isError: true,
						});
					pendingTools.set(call.id ?? "", component);
					if (pendingTools.size > MAX_PENDING_TOOLS) {
						const oldest = pendingTools.keys().next().value;
						if (oldest !== undefined) pendingTools.delete(oldest);
					}
					container.addChild(component);
				}
			}
			return container;
		}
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
		lastCwd = ctx.cwd || process.cwd();
		const agentDir = getAgentDir() || process.cwd();
		mirrorSettings = readMirrorSettings(
			path.join(agentDir, "settings.json"),
			path.join(lastCwd, ".pi", "settings.json"),
			ctx.isProjectTrusted ? ctx.isProjectTrusted() : false,
		);
		pendingTools.clear();
		toolResults.clear();
		streamTools.clear();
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
				// Tool results update the mirrored tool component in place, like
				// the main chat's renderedPendingTools; no chat item is added.
				if (entry.message?.role === "toolResult") {
					const id = entry.message.toolCallId ?? "";
					const component = id ? pendingTools.get(id) : undefined;
					if (component) {
						if (id) toolResults.set(id, entry.message);
						component.updateResult(entry.message as never);
						mirroredIds.add(entry.id);
						continue;
					}
					// The assistant message may not have rendered yet (same poll
					// batch): remember the result so its tool box applies it when
					// it renders, instead of adding a duplicate preview box.
					if (id) {
						toolResults.set(id, entry.message);
						mirroredIds.add(entry.id);
						continue;
					}
				}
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
					streamTools.clear();
					return;
				}
				if (!ctx.isIdle()) return;
				const message = snap.message;
				// Live tool boxes while the owner composes tool calls, mirroring
				// the main chat's message_update handling: one component per
				// toolCall block, updated in place as arguments stream in.
				const content = (message as { content?: unknown }).content;
				const liveIds = new Set<string>();
				if (Array.isArray(content)) {
					for (const block of content) {
						if (typeof block !== "object" || !block || (block as { type?: string }).type !== "toolCall") continue;
						const call = block as { id?: string; name?: string; arguments?: unknown };
						const id = call.id ?? "";
						liveIds.add(id);
						const existing = streamTools.get(id);
						if (existing) {
							existing.updateArgs(call.arguments);
							continue;
						}
						const component = new ToolExecutionComponent(
							call.name ?? "",
							id,
							call.arguments,
							{
								showImages: mirrorSettings.showImages,
								imageWidthCells: mirrorSettings.imageWidthCells,
								outputPad: mirrorSettings.outputPad,
							} as ToolExecutionOptions,
							toolRenderers[call.name ?? ""] ?? undefined,
							uiStub,
							lastCwd,
						);
						streamTools.set(id, component);
					}
					for (const id of [...streamTools.keys()]) if (!liveIds.has(id)) streamTools.delete(id);
				}
				const body = new Container();
				body.addChild(
					new AssistantMessageComponent(
						message as never,
						mirrorSettings.hideThinkingBlock,
						{ ...getMarkdownTheme(), codeBlockIndent: mirrorSettings.codeBlockIndent },
						undefined,
						mirrorSettings.outputPad,
					),
				);
				for (const component of streamTools.values()) body.addChild(component);
				ctx.ui.setWidget(
					STREAM_WIDGET,
					(tui) =>
						new TailClamp(
							body,
							// Reserve header, editor, footer and spacer rows.
							() => Math.max(4, (tui?.terminal?.rows ?? 24) - 12),
						),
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