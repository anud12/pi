/**
 * Live view for subagent sessions.
 *
 * openWatchOverlay tails a subagent's session .jsonl inside a fullscreen
 * overlay, rendering the transcript like a normal pi session (the shared
 * nested-chat renderer: user bubbles, assistant markdown, tool-call boxes).
 * While the child streams, its owner (the child process itself, via the
 * session-mirror extension) writes throttled snapshots of the in-flight
 * assistant message to a <session>.stream.json side-channel; the overlay
 * renders that partial message as a live tail — streaming text and tool
 * calls being composed — until the finished entry lands in the session file.
 *
 * Clicking a subagent_call block opens openWatchWindow: a new terminal
 * window running pi with PI_SUBAGENT_WATCH set, where this extension
 * opens the watch overlay for that session automatically.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Container, matchesKey, ScrollView, truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";
import { buildNestedChat, type ChatTheme } from "./chat.ts";
import { watchAndTick } from "./tail.ts";
import type { SingleResult } from "./results.ts";

/** Stream side-channel the owner's session-mirror extension writes (<session>.stream.json). */
function streamPathOf(sessionFile: string): string {
	return `${sessionFile}.stream.json`;
}

/** Mailbox the owning pi process polls to forward steering messages to the child. */
export function steerFilePath(sessionFile: string): string {
	return `${sessionFile}.steer.ndjson`;
}

/** State marker the owner writes when the child settles (viewer shows it). */
export function stateFilePath(sessionFile: string): string {
	return `${sessionFile}.steer.ndjson.state`;
}

export function sendSteerMessage(sessionFile: string, message: string): void {
	fs.appendFileSync(steerFilePath(sessionFile), `${JSON.stringify({ message, ts: Date.now() })}\n`);
}

function readState(sessionFile: string): { status?: string } | undefined {
	try {
		return JSON.parse(fs.readFileSync(stateFilePath(sessionFile), "utf8"));
	} catch {
		return undefined;
	}
}

/** Resolve a watch target: a session file path or a bare session id. */
export function resolveSessionFile(cwd: string, target: string): string | undefined {
	const trimmed = target.trim();
	if (!trimmed) return undefined;
	if (/[/\\]/.test(trimmed) || trimmed.toLowerCase().endsWith(".jsonl")) {
		const resolved = path.resolve(cwd, trimmed);
		return fs.existsSync(resolved) ? resolved : undefined;
	}
	// Bare id: session files are <timestamp>_<session-id>.jsonl under the
	// per-project session directories.
	const suffix = `_${trimmed}.jsonl`;
	const root = path.join(getAgentDir(), "sessions");
	let entries: string[];
	try {
		entries = fs.readdirSync(root);
	} catch {
		return undefined;
	}
	for (const dir of entries) {
		const dirPath = path.join(root, dir);
		let files: string[];
		try {
			files = fs.readdirSync(dirPath);
		} catch {
			continue;
		}
		const match = files.find((file) => file.endsWith(suffix));
		if (match) return path.join(dirPath, match);
	}
	return undefined;
}

interface SessionEntry {
	type?: string;
	message?: Message;
}

function firstUserText(messages: Message[]): string {
	for (const msg of messages) {
		if (msg.role !== "user") continue;
		const content = (msg as { content?: unknown }).content;
		if (typeof content === "string" && content.trim()) return content;
		if (Array.isArray(content)) {
			const text = content
				.filter((part): part is { type: string; text?: string } => !!part && typeof part === "object" && (part as { type?: string }).type === "text")
				.map((part) => part.text ?? "")
				.join("\n")
				.trim();
			if (text) return text;
		}
	}
	return "";
}

function syntheticResult(task: string, messages: Message[], label: string, status: SingleResult["status"]): SingleResult {
	return {
		agent: label,
		agentSource: "unknown",
		task,
		status,
		exitCode: null,
		messages,
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
	};
}

export interface WatchTarget {
	sessionFile: string;
	/** Header label, e.g. "sa-1 · blank". */
	label: string;
}

const MAX_MESSAGES = 5000;

/** Padding between the popup and the window edges, on every side. */
const DIALOG_MARGIN = 5;

function viewportHeight(): number {
	// The popup is confined to the window: its height budget is the terminal
	// height minus the margin on both sides.
	return Math.max(6, (process.stdout.rows ?? 24) - DIALOG_MARGIN * 2);
}

/** Open the live watch overlay for a session file in the current pi window. */
export async function openWatchOverlay(ctx: ExtensionContext, target: WatchTarget): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("subwatch requires interactive mode", "error");
		return;
	}
	await ctx.ui.custom(
		(tui, theme: ChatTheme, _keybindings, done) => {
			const state = {
				messages: [] as Message[],
				/** Index into messages the chat components were last built for. */
				builtCount: -1,
				byteOffset: 0,
				partial: "",
				settled: undefined as string | undefined,
				/** Live in-flight assistant message from the stream side-channel. */
				live: undefined as Message | undefined,
				/** Serialized content of the last live snapshot (change detection). */
				liveFingerprint: "",
				/** Message count when the live partial was captured. */
				liveBaseline: 0,
			};
			// The main chat's scroll component drives the body: wheel, keys,
			// follow-end, and clamping all behave like the transcript.
			const chatContainer = new Container();
			const scroll = new ScrollView(chatContainer, { follow: "end" });
			let cachedWidth: number | undefined;
			let cachedLines: string[] | undefined;

			const invalidate = () => {
				cachedWidth = undefined;
				cachedLines = undefined;
			};
			const bodyHeight = () => viewportHeight() - 4;

			const rebuildChat = () => {
				const task = firstUserText(state.messages);
				const status: SingleResult["status"] = state.settled
					? state.settled === "completed"
						? "completed"
						: state.settled === "aborted"
							? "aborted"
							: "failed"
					: "running";
				// Append the live partial message so streaming text and tool
				// calls being composed show as the chat tail.
				const view = state.live ? [...state.messages, state.live] : state.messages;
				const components = buildNestedChat(syntheticResult(task, view, target.label, status), theme, {
					hideThinking: false,
					depth: 0,
				});
				chatContainer.clear();
				for (const component of components) chatContainer.addChild(component);
				state.builtCount = state.messages.length;
			};

			const poll = () => {
				let added = false;
				try {
					const stat = fs.statSync(target.sessionFile);
					if (stat.size > state.byteOffset) {
						const fd = fs.openSync(target.sessionFile, "r");
						const buffer = Buffer.alloc(stat.size - state.byteOffset);
						fs.readSync(fd, buffer, 0, buffer.length, state.byteOffset);
						fs.closeSync(fd);
						state.byteOffset = stat.size;
						const text = state.partial + buffer.toString("utf8");
						const pending = text.split("\n");
						state.partial = pending.pop() ?? "";
						for (const line of pending) {
							if (!line.trim()) continue;
							let entry: SessionEntry;
							try {
								entry = JSON.parse(line) as SessionEntry;
							} catch {
								continue;
							}
							if (entry.type !== "message" || !entry.message) continue;
							state.messages.push(entry.message);
							added = true;
						}
						if (state.messages.length > MAX_MESSAGES) {
							state.messages.splice(0, state.messages.length - MAX_MESSAGES);
							state.builtCount = -1;
						}
					}
				} catch {
					/* the file may not exist yet */
				}
				const settled = readState(target.sessionFile);
				if (settled?.status && settled.status !== state.settled) {
					state.settled = settled.status;
					if (state.live) {
						state.live = undefined;
						state.liveFingerprint = "";
					}
					added = true;
				}
				// Live stream: the owner (the child process, via session-mirror)
				// writes throttled snapshots of the in-flight assistant message
				// to a side-channel file. Show it as a live tail until the
				// finished message lands in the session file, or the child settles.
				try {
					const raw = fs.readFileSync(streamPathOf(target.sessionFile), "utf8");
					const snap = raw ? (JSON.parse(raw) as { streaming?: boolean; message?: Message }) : undefined;
					if (snap?.streaming && snap.message && state.settled === undefined) {
						const fingerprint = JSON.stringify((snap.message as { content?: unknown }).content ?? "");
						if (fingerprint !== state.liveFingerprint) {
							state.liveFingerprint = fingerprint;
							state.live = snap.message;
							state.liveBaseline = state.messages.length;
							added = true;
						}
					} else if (state.live && state.messages.length > state.liveBaseline) {
						// The finished message is in the transcript now.
						state.live = undefined;
						state.liveFingerprint = "";
						added = true;
					}
				} catch {
					/* the side-channel may not exist yet */
				}
				if (added) {
					rebuildChat();
					invalidate();
				}
				tui.requestRender();
			};

			// Event-driven tail: session appends wake the overlay immediately;
			// the fallback interval only covers missed filesystem events.
			const stopTail = watchAndTick(() => target.sessionFile, poll, 1500);

			const finish = () => {
				stopTail();
				done(undefined);
			};

			const flattenChat = (width: number): string[] => {
				// The frame consumes 4 columns (│ + space + content + space + │), so
				// components render at the inner width to avoid truncation.
				const inner = Math.max(20, width - 4);
				return chatContainer.render(inner).map((line) => truncateToWidth(line, inner));
			};

			return {
				render(width: number): string[] {
					if (cachedLines && cachedWidth === width) return cachedLines;
					cachedWidth = width;
					// Bordered dialog: title bar, framed body, bottom rule.
					const status = state.settled ? (state.settled === "completed" ? "done" : `failed (${state.settled})`) : "live";
					const title = `watch ${target.label} · ${status}`;
					const dashes = Math.max(1, width - title.length - 5);
					const top = theme.fg("borderAccent", `╭─ ${title} ${"─".repeat(dashes)}╮`);
					const bottom = theme.fg("borderAccent", `╰${"─".repeat(Math.max(0, width - 2))}╯`);
					const frame = (line: string): string => {
						const content = truncateToWidth(line, width - 4);
						const pad = " ".repeat(Math.max(0, width - 4 - visibleWidth(content)));
						return theme.fg("border", "│") + " " + content + pad + " " + theme.fg("border", "│");
					};
					const head = [
						theme.fg(
							"muted",
							`${scroll.isFollowingEnd ? "tailing" : "scrolled"} · wheel/↑/↓ scroll · End tail · Esc close (child keeps running)`,
						),
					];
					// Drive the shared scroll model: update its layout, then slice
					// the transcript at its scrollTop (follow-end included).
					const chatLines = flattenChat(width);
					if (chatLines.length === 0) chatLines.push(theme.fg("muted", "(waiting for output...)"));
					scroll.updateLayout(chatLines.length, bodyHeight(), () => tui.requestRender());
					const maxStart = Math.max(0, chatLines.length - bodyHeight());
					const start = Math.min(Math.max(0, scroll.scrollTop), maxStart);
					const body = chatLines.slice(start, start + bodyHeight());
					while (body.length < bodyHeight()) body.push("");
					cachedLines = [top, ...head.map(frame), ...body.map(frame), bottom];
					return cachedLines;
				},

				handleInput(data: string): void {
					// matchesKey covers every escape encoding (lone ESC, ESC ESC,
					// kitty-protocol CSI u sequences); a raw "\x1b" comparison misses
					// terminals that wrap the key in a sequence.
					if (matchesKey(data, "escape") || data === "\x03") return finish();
					if (data === "\x1b[A") {
						// Up: the scroll view starts from the bottom while tailing.
						scroll.scrollBy(-3);
						invalidate();
						return;
					}
					if (data === "\x1b[B") {
						// Down
						scroll.scrollBy(3);
						invalidate();
						return;
					}
					if (data === "\x1b[5~" || data === "\x1b[6~") {
						// PageUp / PageDown
						scroll.scrollBy(data === "\x1b[6~" ? bodyHeight() : -bodyHeight());
						invalidate();
						return;
					}
					if (data === "\x1b[4~" || data === "\x1b[F" || data === "\x1bOD") {
						// End / tail
						scroll.scrollToEnd();
						invalidate();
						return;
					}
					// Any other key (printable characters included) does nothing:
					// the overlay is a pure view now.
				},

					handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
						// Wheel scrolling, like the main chat's transcript.
						if (event.type === "wheel" && event.wheelDelta) {
							scroll.scrollBy(event.wheelDelta);
							invalidate();
							return { handled: true };
						}
						return undefined;
					},

				invalidate,
			};
		},
		{ overlay: true, overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center", margin: DIALOG_MARGIN } },
	);
}

/** Quote an argument for a shell command line (spaces only). */
const quoteArg = (arg: string): string => (/[\s"]/.test(arg) ? `"${arg}"` : arg);

/** Build the `pi <args>` command line for a new terminal window. */
export const piCommand = (args: string[] = []): string => ["pi", ...args].map(quoteArg).join(" ");

/**
 * Spawn `pi <args>` in a new terminal window on the current platform.
 * Returns false when no terminal launcher is known.
 */
function spawnPiWindow(title: string, args: string[], env: NodeJS.ProcessEnv = process.env): boolean {
	const command = piCommand(args);
	try {
		if (process.platform === "win32") {
			const child = spawn("cmd.exe", ["/d", "/c", "start", title, "cmd", "/k", command], {
				env,
				detached: true,
				stdio: "ignore",
			});
			child.unref();
			return true;
		}
		if (process.platform === "darwin") {
			const child = spawn("osascript", ["-e", `tell application "Terminal" to do script ${JSON.stringify(command)}`], {
				env,
				detached: true,
				stdio: "ignore",
			});
			child.unref();
			return true;
		}
		for (const [launcher, prefix] of [
			["gnome-terminal", ["--"]],
			["konsole", ["-e"]],
			["xterm", ["-e"]],
		] as const) {
			try {
				const child = spawn(launcher, [...prefix, ...["pi", ...args]], { env, detached: true, stdio: "ignore" });
				child.on("error", () => {});
				child.unref();
				return true;
			} catch {
				/* try the next launcher */
			}
		}
	} catch {
		/* fall through */
	}
	return false;
}

/**
 * Open the live feed overlay in a new terminal window: a fresh pi runs with
 * PI_SUBAGENT_WATCH set, and the extension opens the watch overlay there.
 * Returns false when no terminal launcher is known (use /subwatch instead).
 */
export function openWatchWindow(target: { sessionFile?: string; sessionId?: string; handle?: string }): boolean {
	const value = target.sessionFile ?? target.sessionId;
	if (!value) return false;
	const title = `Pi watch ${target.handle ?? ""}`.trim();
	return spawnPiWindow(title, [], { ...process.env, PI_SUBAGENT_WATCH: value });
}