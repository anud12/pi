/**
 * Async split of the subagent tool: subagent_call + subagent_join.
 *
 * subagent_call spawns the child and returns immediately with a handle and
 * the child's session id (the handle identifies the running task).
 * subagent_join is the lock operation: it blocks until the handle's child
 * settles and returns its result. Joining again after completion replays the
 * cached result; wait: false polls the current status without locking.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Container, MouseRegion, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import { resolveAgent, runSingleAgent, steerSession, type DispatchDefaults, type OnUpdateCallback } from "./runner.ts";
import { listRunningRecords, publishRunning, retractRunning } from "./registry.ts";
import { watchAndTick } from "./tail.ts";
import { openWatchOverlay, resolveSessionFile, stateFilePath, steerFilePath } from "./watch.ts";
import {
	formatSessionInfo,
	getFinalOutput,
	getResultOutput,
	isFailedResult,
	truncateModelOutput,
	type SingleResult,
	type SubagentDetails,
} from "./results.ts";
import { localTrustKey, type LocalAuthorizer } from "./local-trust.ts";

/** Completed tasks are retained for re-joining; the oldest completed ones are evicted past this cap. */
const MAX_RETAINED_TASKS = 100;

interface AsyncTask {
	handle: string;
	agent: string;
	task: string;
	startedAt: number;
	sessionId?: string;
	sessionFile?: string;
	controller: AbortController;
	/** Latest streaming snapshot of the child's result. */
	snapshot: SingleResult;
	/** Resolves once the child process settles (result is then final). */
	promise: Promise<SingleResult>;
}

export interface AsyncToolDeps {
	authorize: LocalAuthorizer;
	/** Whether child sessions are persisted under fresh ids (settings.json). */
	persistSessions: () => boolean;
}

const tasks = new Map<string, AsyncTask>();
let nextHandle = 1;

function freshSessionId(): string {
	return `subagent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function runningTasks(): AsyncTask[] {
	return [...tasks.values()];
}

function describeTask(task: AsyncTask): string {
	const status = task.snapshot.status === "pending" || task.snapshot.status === "running" ? "running" : task.snapshot.status;
	const elapsed = Math.round((Date.now() - task.startedAt) / 1000);
	const output = getFinalOutput(task.snapshot.messages);
	return [
		`[${task.handle}] ${task.agent} — ${status} (${elapsed}s)`,
		task.sessionId ? `session ${task.sessionId}` : undefined,
		output ? `latest output: ${truncateModelOutput(output)}` : undefined,
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
}

/** One listing tool per child status: no discriminating argument, just a function per status. */
const STATUS_LIST_TOOLS: {
	name: string;
	label: string;
	description: string;
	matches: (status: SingleResult["status"]) => boolean;
	/** Also merge running records published by other pi processes. */
	remote?: boolean;
}[] = [
	{
		name: "subagent_list_running",
		label: "Subagent List Running",
		description:
			"List all subagent tasks that have not settled yet (pending or running), including tasks owned by other pi windows on this machine (marked 'remote').",
		matches: (status) => status === "pending" || status === "running",
		remote: true,
	},
	{
		name: "subagent_list_completed",
		label: "Subagent List Completed",
		description: "List all subagent tasks started with subagent_call whose child settled successfully.",
		matches: (status) => status === "completed",
	},
	{
		name: "subagent_list_failed",
		label: "Subagent List Failed",
		description: "List all subagent tasks started with subagent_call whose child failed.",
		matches: (status) => status === "failed",
	},
	{
		name: "subagent_list_aborted",
		label: "Subagent List Aborted",
		description: "List all subagent tasks started with subagent_call whose child was aborted.",
		matches: (status) => status === "aborted",
	},
];

const EmptyParams = Type.Object({});

/** Evict oldest completed tasks once the registry grows too large. */
function evictCompleted(): void {
	if (tasks.size <= MAX_RETAINED_TASKS) return;
	for (const [key, task] of tasks) {
		if (tasks.size <= MAX_RETAINED_TASKS) break;
		const status = task.snapshot.status;
		if (status === "completed" || status === "failed" || status === "aborted") tasks.delete(key);
	}
}

/**
 * Owner side of the watch overlay's steering mailbox: forwards new lines of
 * <session file>.steer.ndjson to the child via its RPC, and writes the state
 * marker the viewer displays when the child settles. Returns the stopper.
 */
function startMailboxBridge(task: AsyncTask): () => void {
	let offset = 0;
	const pending: string[] = [];
	const startedAt = Date.now();
	const tick = () => {
		const sessionFile = task.snapshot.sessionFile;
		const sessionId = task.snapshot.sessionId;
		if (!sessionFile || !sessionId) return;
		let content: string;
		try {
			const stat = fs.statSync(steerFilePath(sessionFile));
			if (stat.size <= offset) return;
			content = fs.readFileSync(steerFilePath(sessionFile), "utf8").slice(offset);
			offset = stat.size;
		} catch {
			return;
		}
		for (const line of content.split("\n")) {
			if (!line.trim()) continue;
			try {
				const { message } = JSON.parse(line) as { message?: string };
				if (message) pending.push(message);
			} catch {
				/* malformed mailbox line */
			}
		}
		// Flush one message per tick; retry until the child accepts it (it may
		// still be booting or mid-turn) or give up after two minutes.
		if (pending.length && Date.now() - startedAt < 120_000) {
			const message = pending[0];
			void steerSession(sessionId, message).then(
				() => pending.shift(),
				() => { /* retry on the next tick */ },
			);
		} else if (Date.now() - startedAt >= 120_000) {
			pending.length = 0;
		}
	};
	// Event-driven: mailbox writes wake the bridge immediately; the fallback
	// interval only covers missed events and retries pending messages.
	const stopTail = watchAndTick(
		() => {
			const file = task.snapshot.sessionFile;
			return file ? steerFilePath(file) : undefined;
		},
		tick,
		1000,
	);
	return () => {
		stopTail();
		// Publish the final status for open watch overlays and clean up the mailbox.
		const sessionFile = task.snapshot.sessionFile;
		if (!sessionFile) return;
		try {
			fs.writeFileSync(stateFilePath(sessionFile), JSON.stringify({ status: task.snapshot.status }));
			fs.rmSync(steerFilePath(sessionFile), { force: true });
		} catch {
			/* best effort */
		}
	};
}

/** Resolve a handle (sa-N) to its task, for the /subwatch command. */
export function getWatchTask(handle: string): { sessionFile?: string; agent: string; status: string } | undefined {
	const task = tasks.get(handle.trim());
	if (!task) return undefined;
	return { sessionFile: task.snapshot.sessionFile, agent: task.agent, status: task.snapshot.status };
}

/** Last assistant text of a session file, for joining remote tasks. */
function lastAssistantText(sessionFile: string): string {
	let text = "";
	try {
		for (const line of fs.readFileSync(sessionFile, "utf8").split("\n")) {
			if (!line.trim()) continue;
			let entry: { type?: string; message?: { role?: string; content?: unknown } };
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			const content = Array.isArray(entry.message.content) ? entry.message.content : [];
			const parts = content
				.filter((part): part is { type: string; text?: string } => !!part && typeof part === "object" && (part as { type?: string }).type === "text")
				.map((part) => part.text ?? "")
				.join("\n")
				.trim();
			if (parts) text = parts;
		}
	} catch {
		/* best effort */
	}
	return text;
}

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Use "user" for built-in agents, "project" for local agents, or "both" for both.',
	default: "user",
});

const SubagentCallParams = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	session: Type.Optional(
		Type.String({
			description:
				"Existing session to continue: a session id or path to its .jsonl session file. " +
				"The agent continues that conversation instead of starting fresh.",
		}),
	),
	agentScope: Type.Optional(AgentScopeSchema),
});

const SubagentJoinParams = Type.Object({
	handle: Type.String({ description: 'Handle returned by subagent_call, e.g. "sa-1"' }),
	wait: Type.Optional(
		Type.Boolean({
			description: "Block until the child settles (default true). false returns a status snapshot instead.",
			default: true,
		}),
	),
});

const makeSingleDetails = (results: SingleResult[]): SubagentDetails => ({
	mode: "single",
	results,
	isError: results.some(isFailedResult),
});

/**
 * Lock onto a child owned by another pi process: wait for the owner's state
 * marker (written when the child settles), then rebuild the result from the
 * shared session file. Returns undefined while it is still running or when
 * the join is cancelled.
 */
async function joinRemote(
	ctx: ExtensionContext,
	record: { ownerPid: number; agent: string; task: string; sessionId: string },
	signal: AbortSignal | undefined,
): Promise<AgentToolResult<SubagentDetails> | undefined> {
	const sessionFile = resolveSessionFile(ctx.cwd, record.sessionId);
	if (!sessionFile) return undefined;
	let status: string | undefined;
	while (!status) {
		try {
			const state = JSON.parse(fs.readFileSync(stateFilePath(sessionFile), "utf8")) as { status?: string };
			status = state.status;
		} catch {
			/* not settled yet */
		}
		if (status) break;
		if (signal?.aborted) return undefined;
		await new Promise((resolve) => setTimeout(resolve, 500));
		if (signal?.aborted) return undefined;
	}
	if (!status) return undefined;
	const result: SingleResult = {
		agent: record.agent,
		agentSource: "unknown",
		task: record.task,
		status: status === "completed" ? "completed" : status === "aborted" ? "aborted" : "failed",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		sessionId: record.sessionId,
	};
	const output = lastAssistantText(sessionFile);
	const summary = `\n\n[remote pid ${record.ownerPid}] session ${record.sessionId}`;
	if (isFailedResult(result)) {
		return {
			content: [{ type: "text", text: truncateModelOutput(`[${record.sessionId}] Agent ${status}: ${output || "(no output)"}`) + summary }],
			details: makeSingleDetails([result]),
		};
	}
	return {
		content: [{ type: "text", text: truncateModelOutput(`[${record.sessionId}] ${output || "(no output)"}`) + summary }],
		details: makeSingleDetails([result]),
	};
}

export function registerAsyncTools(pi: ExtensionAPI, deps: AsyncToolDeps): void {
	// Async tool results carry the same details shape as the sync tool, so the
	// runtime error-state patch applies to subagent_join as well.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent_join") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	// Kill still-running children when the session ends; their handles die with
	// the in-memory registry anyway.
	pi.on("session_shutdown", () => {
		for (const task of tasks.values()) task.controller.abort();
	});

	// The latest ExtensionContext: click-to-watch opens the watch overlay in
	// the current window (tool render contexts carry no ui handle).
	let liveCtx: ExtensionContext | undefined;
	pi.on("session_start", (_event, ctx) => {
		liveCtx = ctx;
	});

	/** Click-to-watch: open the live watch overlay for a child in this window. */
	const openSubwatchOverlay = (result: { agent?: string; sessionFile?: string; sessionId?: string }): void => {
		const ctx = liveCtx;
		const value = result.sessionFile ?? result.sessionId;
		if (!ctx || !value || ctx.mode !== "tui") return;
		const sessionFile = resolveSessionFile(ctx.cwd || process.cwd(), value);
		if (!sessionFile) return;
		void openWatchOverlay(ctx, { sessionFile, label: result.agent || path.basename(sessionFile) });
	};

	pi.registerTool({
		name: "subagent_call",
		label: "Subagent Call",
		description: [
			"Start a subagent asynchronously: spawns the child and returns immediately with a handle.",
			"The handle identifies the running task and can later be joined with subagent_join to block for its result.",
			"List started tasks by status with subagent_list_running, subagent_list_completed, subagent_list_failed, or subagent_list_aborted.",
			"Fan out several children by calling it repeatedly; each handle is joined (or listed) independently.",
			"The result includes the child's session id (and session file).",
		].join(" "),
		parameters: SubagentCallParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const agentScope: AgentScope = (params.agentScope as AgentScope | undefined) ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				permissionsRoot: process.env.PI_PERMISSIONS_ROOT || ctx.cwd,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			// A passed session (id or .jsonl path) replaces the fresh-session default.
			const session = typeof params.session === "string" ? params.session.trim() : "";
			if (session) {
				const isPath = /[/\\]/.test(session) || session.toLowerCase().endsWith(".jsonl");
				if (!isPath) {
					dispatchDefaults.sessionId = session;
				} else {
					const sessionFile = path.resolve(ctx.cwd, session);
					if (!fs.existsSync(sessionFile)) {
						return { content: [{ type: "text", text: `subagent_call: session file not found: ${sessionFile}` }], details: makeSingleDetails([]) };
					}
					dispatchDefaults.sessionFile = sessionFile;
				}
			} else if (deps.persistSessions()) {
				dispatchDefaults.sessionId = freshSessionId();
			}

			// Discovery and per-cwd project approval, mirroring the sync tool's single mode.
			const cwd = path.resolve(ctx.cwd, params.cwd ?? ".");
			const local = agentScope === "user" ? undefined : await discoverAgents(cwd, "user");
			const approvalKey = local?.projectAgentsDir ? localTrustKey(cwd) : undefined;
			const approved = approvalKey ? await deps.authorize(cwd, ctx as unknown as Parameters<LocalAuthorizer>[1]) : false;
			if (approvalKey && !approved) {
				return {
					content: [{ type: "text", text: `subagent_call: project-local code not approved for ${cwd}.` }],
					details: makeSingleDetails([]),
				};
			}
			const resolved = await resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd, approved);
			if (!resolved.agent) {
				const available = resolved.available.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [{ type: "text", text: `subagent_call: unknown agent "${params.agent}". Available agents: ${available}` }],
					details: makeSingleDetails([]),
				};
			}
			if (resolved.errors.length) {
				return {
					content: [{ type: "text", text: `subagent_call: project-local package errors (${cwd}): ${resolved.errors.join(" | ")}` }],
					details: makeSingleDetails([]),
				};
			}

			const handle = `sa-${nextHandle++}`;
			const controller = new AbortController();
			const startedAt = Date.now();
			const task: AsyncTask = {
				handle,
				agent: resolved.agent.name,
				task: params.task,
				startedAt,
				sessionId: dispatchDefaults.sessionId,
				sessionFile: dispatchDefaults.sessionFile,
				controller,
				snapshot: {
					agent: resolved.agent.name,
					agentSource: resolved.agent.source,
					task: params.task,
					status: "running",
					exitCode: null,
					messages: [],
					stderr: "",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					model: dispatchDefaults.model,
					sessionId: dispatchDefaults.sessionId,
					sessionFile: dispatchDefaults.sessionFile,
				},
				promise: Promise.resolve(undefined as unknown as SingleResult),
			};

			const onUpdate: OnUpdateCallback | undefined = (partial: AgentToolResult<SubagentDetails>) => {
				const result = partial.details?.results[0];
				if (result) task.snapshot = result;
			};

			// Kick off without awaiting: this tool returns as soon as the child starts.
			const registeredSessionId = dispatchDefaults.sessionId;
			const stopMailbox = startMailboxBridge(task);
			task.promise = runSingleAgent(
				dispatchDefaults,
				resolved,
				resolved.agent.name,
				params.task,
				undefined,
				controller.signal,
				onUpdate,
				makeSingleDetails,
			)
				.then((result) => {
					task.snapshot = result;
					stopMailbox();
					if (registeredSessionId) retractRunning(registeredSessionId);
					return result;
				})
				.catch((error) => {
					stopMailbox();
					if (registeredSessionId) retractRunning(registeredSessionId);
					throw error;
				});
			tasks.set(handle, task);
			evictCompleted();
			// Cross-process discovery: any pi window can find, watch, steer, or join
			// this child while it runs.
			if (registeredSessionId) {
				publishRunning({
					ownerPid: process.pid,
					agent: resolved.agent.name,
					task: params.task,
					sessionId: registeredSessionId,
					cwd: resolved.cwd,
					startedAt: Date.now(),
				});
			}

			const lines = [
				`subagent_call: started [${task.agent}] in the background.`,
				`handle: ${handle}`,
				`task: ${params.task}`,
			];
			const sessionInfo = formatSessionInfo(task.snapshot);
			if (sessionInfo) lines.push(...sessionInfo.split("\n"));
			lines.push(`Join with subagent_join { handle: "${handle}" } to block for the result.`);
			lines.push(`Watch it live with /subwatch ${handle} (or click this block to watch it here).`);
			lines.push("List tasks by status with subagent_list_running / subagent_list_completed / subagent_list_failed / subagent_list_aborted.");
			return { content: [{ type: "text", text: lines.join("\n") }], details: makeSingleDetails([task.snapshot]) };
		},

		renderCall(args, theme, _context) {
			const preview = typeof args.task === "string" ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			return new Text(
				theme.fg("toolTitle", theme.bold("subagent_call ")) +
					theme.fg("accent", args.agent || "...") +
					`\n  ${theme.fg("dim", preview)}`,
				0,
				0,
			);
		},
		renderResult(result, _options, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			const r = details?.results[0];
			const text = result.content[0];
			const body = text?.type === "text" ? text.text : "(no output)";
			if (!r) return new Text(body, 0, 0);
			const sessionInfo = formatSessionInfo(r);
			// Clicking the header opens the live watch overlay in this window.
			const header = new Text(
				`${theme.fg("success", "▶")} started${sessionInfo ? ` ${theme.fg("dim", sessionInfo.replace(/\n/g, " "))}` : ""}${
					r.sessionFile || r.sessionId ? theme.fg("muted", "  (click to watch)") : ""
				}`,
				0,
				0,
			);
			if (r.sessionFile || r.sessionId) {
				const clickable = new MouseRegion(header, (event) => {
					if (event.type !== "click" || event.button !== "left") return undefined;
					openSubwatchOverlay({ agent: r.agent, sessionFile: r.sessionFile, sessionId: r.sessionId });
					return { handled: true };
				});
				const container = new Container();
				container.addChild(clickable);
				container.addChild(new Text(body, 0, 0));
				return container;
			}
			return new Text(`${header}\n${body}`, 0, 0);
		},
	});

	pi.registerTool({
		name: "subagent_join",
		label: "Subagent Join",
		description: [
			"Block until a subagent has settled, then return its result.",
			"Takes a handle from subagent_call (this window) or a session id (any window's child, found via subagent_list_running).",
			"This is the lock operation: the call waits on the child. Re-joining after completion replays the result.",
			'wait: false polls instead, returning the current status snapshot without blocking.',
		].join(" "),
		parameters: SubagentJoinParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const handle = params.handle.trim();
			let task = tasks.get(handle);
			if (!task) {
				// Not a local handle: it may be another process's session id.
				const remote = listRunningRecords().find((record) => record.sessionId === handle);
				if (remote) {
					const result = await joinRemote(ctx, remote, signal);
					if (result) return result;
					const elapsed = Math.round((Date.now() - remote.startedAt) / 1000);
					return {
						content: [{ type: "text", text: `[remote pid ${remote.ownerPid}] ${remote.agent} — running (${elapsed}s)\nsession ${remote.sessionId}\n(join cancelled — child still running; join again to wait)` }],
						details: makeSingleDetails([]),
					};
				}
				const known = runningTasks().map(describeTask).join("\n\n") || "none";
				const remoteIds = listRunningRecords()
					.filter((record) => record.ownerPid !== process.pid)
					.map((record) => `[remote pid ${record.ownerPid}] ${record.agent} — session ${record.sessionId}`)
					.join("\n");
				const knownAll = [known, remoteIds].filter((part) => part && part !== "none").join("\n\n") || "none";
				return {
					content: [{ type: "text", text: `subagent_join: unknown handle "${handle}". Known handles and remote sessions:\n${knownAll}` }],
					details: makeSingleDetails([]),
				};
			}

			const snapshotText = (suffix?: string) => {
				const text = describeTask(task);
				return { content: [{ type: "text", text: `${text}${suffix ? `\n${suffix}` : ""}` }], details: makeSingleDetails([task.snapshot]) };
			};

			if (params.wait === false) {
				// Poll: report the snapshot without locking.
				const done = task.snapshot.status !== "pending" && task.snapshot.status !== "running";
				return snapshotText(done ? "(settled — join with wait to retrieve the result)" : "(running — join again or wait to lock until it settles)");
			}

			// Lock: forward live progress while waiting, then return the final result.
			const settled = await new Promise<SingleResult | null>((resolve) => {
				if (signal?.aborted) return resolve(null);
				let resolved = false;
				const finish = (value: SingleResult | null) => {
					if (resolved) return;
					resolved = true;
					signal?.removeEventListener("abort", onAbort);
					resolve(value);
				};
				const onAbort = () => finish(null);
				signal?.addEventListener("abort", onAbort, { once: true });
				let lastEmit = 0;
				task.promise.then(finish);
				const poll = setInterval(() => {
					if (resolved) return clearInterval(poll);
					if (onUpdate && Date.now() - lastEmit >= 250) {
						lastEmit = Date.now();
						onUpdate({ content: [{ type: "text", text: describeTask(task) }], details: makeSingleDetails([task.snapshot]) });
					}
				}, 250);
			});

			if (!settled) {
				// The join call itself was cancelled; the child keeps running.
				return snapshotText("(join cancelled — child still running; join again to wait)");
			}

			const result = settled;
			const sessionInfo = formatSessionInfo(result);
			const summary = sessionInfo ? `\n\n${sessionInfo.replace(/\n/g, " ")}` : "";
			if (isFailedResult(result)) {
				const errorMsg = getResultOutput(result);
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(`[${handle}] Agent ${result.stopReason || result.status}: ${errorMsg}`) + summary,
						},
					],
					details: makeSingleDetails([result]),
				};
			}
			return {
				content: [{ type: "text", text: truncateModelOutput(`[${handle}] ${getFinalOutput(result.messages) || "(no output)"}`) + summary }],
				details: makeSingleDetails([result]),
			};
		},

		renderCall(args, theme, _context) {
			return new Text(theme.fg("toolTitle", theme.bold("subagent_join ")) + theme.fg("accent", args.handle || "..."), 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const text = result.content[0];
			const body = text?.type === "text" ? text.text : "(no output)";
			const details = result.details as SubagentDetails | undefined;
			const r = details?.results[0];
			const icon = details?.isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
			// Clicking the header opens the live watch overlay in this window,
			// same as the subagent_call block.
			const header = new Text(
				`${icon} joined${r?.sessionFile || r?.sessionId ? theme.fg("muted", "  (click to watch)") : ""}`,
				0,
				0,
			);
			if (r?.sessionFile || r?.sessionId) {
				const clickable = new MouseRegion(header, (event) => {
					if (event.type !== "click" || event.button !== "left") return undefined;
					openSubwatchOverlay({ agent: r?.agent, sessionFile: r?.sessionFile, sessionId: r?.sessionId });
					return { handled: true };
				});
				const container = new Container();
				container.addChild(clickable);
				container.addChild(new Text(body, 0, 0));
				return container;
			}
			return new Text(`${icon} ${body}`, 0, 0);
		},
	});

	// One tool per status: each lists the handles whose children match it.
	for (const spec of STATUS_LIST_TOOLS) {
		pi.registerTool({
			name: spec.name,
			label: spec.label,
			description: `${spec.description} Each entry shows the handle, agent, task, elapsed time, and session id.`,
			parameters: EmptyParams,

			async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
				const matching = [...tasks.values()].filter((task) => spec.matches(task.snapshot.status));
				const blocks = matching.length ? [matching.map(describeTask).join("\n\n")] : [];
				if (spec.remote) {
					const localSessions = new Set(
						[...tasks.values()].map((task) => task.snapshot.sessionId).filter((id): id is string => !!id),
					);
					const remote = listRunningRecords().filter((record) => record.ownerPid !== process.pid && !localSessions.has(record.sessionId));
					if (remote.length) {
						blocks.push(
							remote
								.map((record) => {
									const elapsed = Math.round((Date.now() - record.startedAt) / 1000);
									return `[remote pid ${record.ownerPid}] ${record.agent} — running (${elapsed}s)\nsession ${record.sessionId}\ntask: ${record.task}`;
								})
								.join("\n\n"),
						);
					}
				}
				const text = blocks.length ? blocks.join("\n\n") : `(${spec.name.replace("subagent_list_", "")}: none)`;
				return { content: [{ type: "text", text }], details: makeSingleDetails(matching.map((task) => task.snapshot)) };
			},

			renderCall(_args, theme, _context) {
				return new Text(theme.fg("toolTitle", theme.bold(spec.name)), 0, 0);
			},

			renderResult(result, _options, theme, _context) {
				const text = result.content[0];
				const body = text?.type === "text" ? text.text : "(none)";
				return new Text(body, 0, 0);
			},
		});
	}
}