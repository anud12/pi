import { spawn } from "node:child_process";
import { parseModelSpec } from "./model-spec.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { type AgentConfig, type AgentPermission, type AgentScope, discoverAgents, effectivePermissions, toolsFromPermissions } from "./agents.ts";
import { getFinalOutput, type SingleResult, type SubagentDetails } from "./results.ts";
import { canonicalCwd, localTrustKey, LOCAL_TRUST_ENV } from "./local-trust.ts";

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await withFileMutationQueue(filePath, async () => {
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	});
	return { dir: tmpDir, filePath };
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	// Bun-compiled binaries report their embedded entry as argv[1]: "/$bunfs/root/..." on
	// POSIX and "B:/~BUN/root/..." on Windows. fs.existsSync() resolves these inside Bun.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args };
	}

	return { command: "pi", args };
}

export type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

/**
 * How deep subagent delegation may nest. A child at this depth loses the
 * subagent tools, so a delegated agent cannot start an endless cascade of
 * children that each delegate the same task onward.
 */
export const MAX_SUBAGENT_DEPTH = 3;

export interface RunningSubagent {
	id: number;
	agent: string;
	task: string;
	steer: (message: string) => Promise<void>;
	/** Session id of the child process, once known (via get_state). */
	sessionId?: string;
	/** Session file path, when the child session is persisted. */
	sessionFile?: string;
}
const runningSubagents = new Map<number, RunningSubagent>();
let nextRunningId = 0;
export function listRunningSubagents(): RunningSubagent[] {
	return [...runningSubagents.values()];
}

/**
 * Steering bridge keyed by child session id: lets a cross-process viewer
 * (the watch overlay) reach the child's RPC stdin through the owning process.
 */
const steerBySession = new Map<string, (message: string) => Promise<void>>();

export function steerSession(sessionId: string, message: string): Promise<void> {
	const steer = steerBySession.get(sessionId);
	if (!steer) return Promise.reject(new Error(`No running subagent with session ${sessionId}`));
	return steer(message);
}

export interface DispatchDefaults {
	permissionsRoot: string;
	model?: string;
	thinkingLevel?: ThinkingLevel;
	/** Persistent session file for the spawned process; omit for --no-session. */
	sessionFile?: string;
	/** New session id for the spawned process; persists the session under this id. */
	sessionId?: string;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

export interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
	errors: string[];
	projectApprovalKey?: string;
}

export async function resolveAgent(defaultCwd: string, scope: AgentScope, name: string, cwd?: string, projectCodeApproved = false): Promise<ResolvedAgent> {
	const effectiveCwd = path.resolve(defaultCwd, cwd ?? ".");
	const discovery = await discoverAgents(effectiveCwd, scope, undefined, { allowProjectCode: projectCodeApproved });
	const agent = discovery.agents.find((candidate) => candidate.name === name);
	return {
		agent,
		available: discovery.agents,
		cwd: effectiveCwd,
		errors: discovery.errors,
		projectApprovalKey: projectCodeApproved ? localTrustKey(effectiveCwd) : undefined,
	};
}

/** Effective rules for an agent: its declared rules plus its MCP servers' rules. */
function agentRules(agent: AgentConfig): AgentPermission[] {
	return effectivePermissions(agent);
}

function createUnstartedResult(
	agent: string,
	task: string,
	step: number | undefined,
	status: "aborted" | "failed",
	errorMessage?: string,
): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		errorMessage,
		step,
	};
}

export async function runSingleAgent(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	if (signal?.aborted) {
		return createUnstartedResult(agentName, task, step, "aborted", "Subagent was aborted before starting");
	}

	const effectiveCwd = resolvedAgent.cwd;
	const agent = resolvedAgent.agent;
	if (!agent) {
		const available = resolvedAgent.available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return createUnstartedResult(
			agentName,
			task,
			step,
			"failed",
			`Unknown agent: "${agentName}". Available agents: ${available}.`,
		);
	}

	const args: string[] = ["--mode", "rpc"];
	if (dispatchDefaults.sessionFile) args.push("--session", dispatchDefaults.sessionFile);
	else if (dispatchDefaults.sessionId) args.push("--session-id", dispatchDefaults.sessionId);
	else args.push("--no-session");
	const inheritsDispatchConfig = !agent.model;
	const configuredModel = agent.model ?? dispatchDefaults.model;
	const modelSpec = parseModelSpec(configuredModel);
	const model = modelSpec.model;
	if (model) args.push("--model", model);
	if (inheritsDispatchConfig && dispatchDefaults.thinkingLevel) {
		args.push("--thinking", dispatchDefaults.thinkingLevel);
	}
	// The tool set is derived from the agent's effective permission rules.
	// At max depth the subagent tools are dropped: children of children must
	// not keep delegating the task onward forever.
	const depth = Number(process.env.PI_SUBAGENT_DEPTH ?? "0") + 1;
	const derivedTools = toolsFromPermissions(effectivePermissions(agent));
	if (derivedTools) {
		const limited = depth >= MAX_SUBAGENT_DEPTH ? derivedTools.filter((tool) => !tool.startsWith("subagent")) : derivedTools;
		if (limited.length > 0) args.push("--tools", limited.join(","));
		else args.push("--exclude-tools", "*");
	}

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};
	// The session is known before the child starts (we chose its id/file), so
	// surface it in live updates from the first frame instead of waiting for
	// the child's get_state response.
	if (dispatchDefaults.sessionId) currentResult.sessionId = dispatchDefaults.sessionId;
	if (dispatchDefaults.sessionFile) currentResult.sessionFile = dispatchDefaults.sessionFile;

	const startedAt = Date.now();
	const emitUpdate = () => {
		currentResult.elapsedMs = Date.now() - startedAt;
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([{ ...currentResult, messages: [...currentResult.messages], usage: { ...currentResult.usage } }]),
		});
	};

	try {
		const prompt = agent.systemPrompt;
		if (prompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, prompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
			args.push("--append-system-prompt", tmpPromptPath);
		}

		if (signal?.aborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage = "Subagent was aborted before starting";
			return currentResult;
		}

		emitUpdate();
		let wasAborted = false;
		const outcome = await new Promise<ProcessOutcome>((resolve) => {
			const invocation = getPiInvocation(args);
			let settled = false;
			let exited = false;
			let closed = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let buffer = "";
			// With --session-id the CLI warns on stderr when the (always fresh) id has no
			// session yet; that warning is expected, so it is not part of the result.
			const IGNORED_STDERR = /^Warning: No project session found with id /;
			let stderrTail = "";
			const appendStderrLine = (line: string) => {
				if (IGNORED_STDERR.test(line)) return;
				currentResult.stderr += `${line}\n`;
			};
			const runningId = ++nextRunningId;
			let nextRequestId = 0;
			const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
			const send = (command: Record<string, unknown>): Promise<void> => new Promise((resolve, reject) => {
				if (closed || !proc.stdin?.writable) return reject(new Error("Subagent is no longer running"));
				const id = `${runningId}-${++nextRequestId}`;
				pending.set(id, { resolve, reject });
				proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`, (error) => {
					if (error && pending.delete(id)) reject(error);
				});
			});

			const processLine = (line: string) => {
				if (!line.trim()) return;
				let event: any;
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				if (event.type === "response") {
					const request = pending.get(event.id);
					if (request) {
						pending.delete(event.id);
						if (event.success) request.resolve();
						else request.reject(new Error(event.error || "RPC request failed"));
					}
					if (event.command === "get_state" && event.success) {
						const data = event.data ?? {};
						if (typeof data.sessionId === "string") {
							currentResult.sessionId = data.sessionId;
							steerBySession.set(data.sessionId, (message) => send({ type: "steer", message }));
							const entry = runningSubagents.get(runningId);
							if (entry) entry.sessionId = data.sessionId;
							if (typeof data.sessionFile === "string") {
								currentResult.sessionFile = data.sessionFile;
								if (entry) entry.sessionFile = data.sessionFile;
							}
							emitUpdate();
						}
					}
					if (event.command === "prompt" && event.success && event.data?.disposition === "handled") proc.stdin?.end();
					return;
				}
				if (event.type === "extension_ui_request") {
					// The child has no terminal of its own. Never leave an interactive
					// request hanging or implicitly approve it.
					if (["select", "confirm", "input", "editor"].includes(event.method)) {
						proc.stdin?.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, cancelled: true })}\n`);
					}
					return;
				}
				if (event.type === "agent_settled") {
					runningSubagents.delete(runningId);
					proc.stdin?.end();
					return;
				}
				if (event.type === "message_update" && event.message?.role === "assistant") {
					currentResult.messages.push(event.message as Message);
					emitUpdate();
					currentResult.messages.pop();
					return;
				}
				if (event.type === "subagent_progress" && Array.isArray(event.results)) {
					currentResult.progress = event.results as SingleResult[];
					emitUpdate();
					return;
				}
				if (event.type !== "message_end") return;
				const eventMessage = event.message;
				if (
					eventMessage.role !== "user" &&
					eventMessage.role !== "assistant" &&
					eventMessage.role !== "toolResult"
				) {
					return;
				}
				const message = eventMessage as Message;
				currentResult.messages.push(message);
				if (message.role === "assistant") {
					currentResult.usage.turns++;
					currentResult.usage.input += message.usage.input;
					currentResult.usage.output += message.usage.output;
					currentResult.usage.cacheRead += message.usage.cacheRead;
					currentResult.usage.cacheWrite += message.usage.cacheWrite;
					currentResult.usage.cost += message.usage.cost.total;
					currentResult.usage.contextTokens = message.usage.totalTokens;
					if (!currentResult.model) currentResult.model = message.model;
					currentResult.stopReason = message.stopReason;
					currentResult.errorMessage = message.errorMessage;
				}
				emitUpdate();
			};

			let proc: ReturnType<typeof spawn>;
			const capturePid = (p: ReturnType<typeof spawn>) => {
				if (p?.pid) currentResult.pid = p.pid;
			};
			const finish = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				closed = true;
				runningSubagents.delete(runningId);
				if (currentResult.sessionId) steerBySession.delete(currentResult.sessionId);
				for (const request of pending.values()) request.reject(new Error("Subagent process closed"));
				pending.clear();
				if (killTimer) clearTimeout(killTimer);
				if (signal) signal.removeEventListener("abort", abortProcess);
				resolve(result);
			};
			const abortProcess = () => {
				if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
				if (!proc.kill("SIGTERM")) return;
				wasAborted = true;
				killTimer = setTimeout(() => {
					if (!closed && !exited) proc.kill("SIGKILL");
				}, 5000);
			};

			try {
				proc = spawn(invocation.command, invocation.args, {
					cwd: effectiveCwd,
					env: {
						...process.env,
						PI_SUBAGENT_DEPTH: String(depth),
						PI_PERMISSIONS_ROOT: agent.source === "project" ? canonicalCwd(effectiveCwd) : dispatchDefaults.permissionsRoot,
						// principal is the declared agent (blank), so the child inherits its declaration's rules
						PI_PERMISSION_AGENT: agent.name,
						PI_SUBAGENT_OPENAI_FAST: modelSpec.fast ? modelSpec.reference : undefined,
						PI_PERMISSION_AGENT_SOURCE: agent.source,
						PI_PERMISSION_AGENT_PERMISSIONS: JSON.stringify(agentRules(agent)),
						// Never propagate an approval for a different task cwd.
						[LOCAL_TRUST_ENV]: resolvedAgent.projectApprovalKey,
						PI_PROJECT_TRUSTED: undefined,
					},
					shell: false,
					stdio: ["pipe", "pipe", "pipe"],
				});
				capturePid(proc);
			} catch (error) {
				finish({
					code: null,
					signal: null,
					spawnError: error instanceof Error ? error : new Error(String(error)),
				});
				return;
			}

			proc.stdin?.on("error", () => { /* pending writes are rejected on close */ });
			runningSubagents.set(runningId, {
				id: runningId, agent: agentName, task,
				steer: (message) => send({ type: "steer", message }),
			});
			// Best effort: capture the child's session id before it starts working.
			void send({ type: "get_state" }).catch(() => { /* the session id is informational */ });
			void send({ type: "prompt", message: `Task: ${task}` }).catch((error) => {
				currentResult.errorMessage = `Failed to start subagent: ${error.message}`;
				currentResult.stopReason = "error";
				proc.stdin?.end();
			});
			proc.stdout?.on("data", (data) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr?.on("data", (data) => {
				stderrTail += data.toString();
				const lines = stderrTail.split("\n");
				stderrTail = lines.pop() ?? "";
				for (const line of lines) appendStderrLine(line);
			});
			proc.on("exit", () => {
				exited = true;
			});
			proc.on("close", (code, terminationSignal) => {
				if (buffer.trim()) processLine(buffer);
				if (stderrTail.trim()) appendStderrLine(stderrTail);
				finish({ code, signal: terminationSignal });
			});
			proc.on("error", (error) => {
				finish({ code: null, signal: null, spawnError: error });
			});

			if (signal) {
				if (signal.aborted) abortProcess();
				else signal.addEventListener("abort", abortProcess, { once: true });
			}
		});

		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;

		if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}
		currentResult.elapsedMs = Date.now() - startedAt;
		return currentResult;
	} finally {
		if (tmpPromptPath) {
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		}
		if (tmpPromptDir) {
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
		}
	}
}

