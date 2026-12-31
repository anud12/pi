/**
 * Nested-chat rendering shared by the subagent tool's result box and the
 * watch overlay: a child's transcript rendered like the main chat — a user
 * bubble for the task, assistant markdown turns, and each tool call with
 * its result in a background-colored box (toolPendingBg / toolSuccessBg /
 * toolErrorBg), matryoshka-style down to MAX_NESTED_CHAT_DEPTH.
 */

import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, getMarkdownTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Spacer, Text } from "@earendil-works/pi-tui";
import { formatToolCall, formatUsageStats, isFailedResult, type SingleResult, type SubagentDetails } from "./results.ts";

/** Task strings of a subagent tool call's arguments (single, parallel, or chain). */
export function subagentCallTasks(args: Record<string, unknown>): string[] {
	const tasks: string[] = [];
	if (typeof args.task === "string") tasks.push(args.task);
	for (const key of ["tasks", "chain"] as const) {
		const list = args[key];
		if (Array.isArray(list)) {
			for (const item of list) {
				if (item && typeof item === "object" && typeof (item as { task?: unknown }).task === "string") {
					tasks.push((item as { task: string }).task);
				}
			}
		}
	}
	return tasks;
}

/** The subset of the pi theme the chat renderer uses. */
export interface ChatTheme {
	fg: (color: string, text: string) => string;
	bg: (color: string, text: string) => string;
}

const CHAT_PAD = 2;
export const MAX_NESTED_CHAT_DEPTH = 3;

/** Tool names whose results may contain nested subagent transcripts. */
function isSubagentTool(toolName: string | undefined): boolean {
	return toolName === "subagent" || toolName === "subagent_call";
}

/** Render one nested child's header, its chat, and its usage line. */
function renderNested(child: SingleResult, theme: ChatTheme, opts: { hideThinking: boolean; depth: number }): Component[] {
	const icon = isFailedResult(child) ? "✗" : child.status === "completed" ? "✓" : "⏳";
	const out: Component[] = [new Spacer(1)];
	out.push(new Text(theme.fg("muted", `─── ${child.agent} ${icon}${child.sessionId ? ` ${child.sessionId}` : ""} ───`), CHAT_PAD, 0));
	out.push(...buildNestedChat(child, theme, opts));
	const childUsage = formatUsageStats(child.usage, child.model, child.elapsedMs);
	if (childUsage) out.push(new Text(theme.fg("dim", childUsage), CHAT_PAD, 0));
	return out;
}

/**
 * Build the chat components for one child's transcript: user bubble, then
 * each assistant turn with its tool calls and results inline.
 */
export function buildNestedChat(r: SingleResult, theme: ChatTheme, opts: { hideThinking: boolean; depth?: number }): Component[] {
	const depth = opts.depth ?? 0;
	const mdTheme = getMarkdownTheme();
	const chat: Component[] = [new UserMessageComponent(r.task, mdTheme, CHAT_PAD)];
	const resultsByCallId = new Map<string, ToolResultMessage>();
	for (const msg of r.messages) {
		if (msg.role === "toolResult") resultsByCallId.set(msg.toolCallId, msg as ToolResultMessage);
	}
	for (const msg of r.messages) {
		if (msg.role !== "assistant") continue;
		const assistant = msg as AssistantMessage;
		chat.push(new AssistantMessageComponent(assistant, opts.hideThinking, mdTheme, undefined, CHAT_PAD));
		for (const part of assistant.content) {
			if (part.type !== "toolCall") continue;
			const callLine = new Text(
				theme.fg("muted", "→ ") + formatToolCall(part.name, part.arguments, theme.fg.bind(theme), true),
				0,
				0,
			);
			const result = resultsByCallId.get(part.id);
			const nestedResults = result && isSubagentTool(result.toolName) ? (result.details as SubagentDetails | undefined)?.results : undefined;
			const canRecurse = !!nestedResults && nestedResults.length > 0 && depth < MAX_NESTED_CHAT_DEPTH;
			// Live: the child's own subagent call is still running; unfold the
			// progress it forwards as it streams.
			const liveChildren = !result && r.progress?.length
				? r.progress.filter((entry) => subagentCallTasks(part.arguments).includes(entry.task))
				: [];
			if (canRecurse || liveChildren.length > 0) {
				chat.push(new Spacer(1), callLine);
				for (const child of canRecurse ? nestedResults! : liveChildren) {
					chat.push(...renderNested(child, theme, { ...opts, depth: depth + 1 }));
				}
				continue;
			}
			const bgFn = (text: string) =>
				theme.bg(!result ? "toolPendingBg" : result.isError ? "toolErrorBg" : "toolSuccessBg", text);
			const box = new Box(1, 0, bgFn);
			box.addChild(callLine);
			if (result) {
				const lines = result.content
					.filter((part) => part.type === "text")
					.map((part) => (part as { text: string }).text.trim())
					.filter(Boolean)
					.join("\n")
					.split("\n")
					.filter((line) => line.trim());
				// Fallback for nested subagent results without usable details:
				// keep more of the returned summary so it stays readable.
				const nested = isSubagentTool(result.toolName);
				const maxLines = nested ? 30 : 2;
				const lineCap = nested ? 160 : 100;
				const shown = lines.slice(0, maxLines);
				const color = result.isError ? "error" : "muted";
				const clip = (line: string) => (line.length > lineCap ? `${line.slice(0, lineCap - 3)}...` : line);
				if (nested) {
					shown.forEach((line, index) => {
						const text = index === 0 ? `↩ ${line}` : line;
						box.addChild(new Text(theme.fg(color, clip(text)), 0, 0));
					});
				} else {
					const preview = shown.map(clip).join(" · ");
					const extra = lines.length > shown.length ? ` (+${lines.length - shown.length} lines)` : "";
					box.addChild(
						new Text(
							theme.fg(color, `${result.isError ? "✗" : "↩"} ${preview || "(empty)"}${extra}`),
							0,
							0,
						),
					);
				}
				if (nested && lines.length > maxLines) {
					box.addChild(new Text(theme.fg("muted", `(+${lines.length - maxLines} more lines)`), 0, 0));
				}
			} else {
				box.addChild(new Text(theme.fg("muted", "\u23f3 (waiting for result...)"), 0, 0));
			}
			chat.push(new Spacer(1), box);
		}
	}
	return chat;
}