import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum, type AssistantMessage, type ToolResultMessage } from "@earendil-works/pi-ai";
import { AssistantMessageComponent, CONFIG_DIR_NAME, type ExtensionAPI, getAgentDir, getMarkdownTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Container, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { type AgentConfig, type AgentPermission, type AgentScope, discoverAgents, effectivePermissions, embeddedAgents } from "./agents.ts";
import { syncAgentMcpServers } from "./mcp.ts";

/** Effective rules for an agent: its declared rules plus its MCP servers' rules. */
function agentRules(agent: AgentConfig): AgentPermission[] {
	return effectivePermissions(agent);
}
import { createLocalTrust, localTrustKey } from "./local-trust.ts";
import { principalRules, registerPermissions, subagentDecision } from "./permissions.ts";
import { registerAgentSelector } from "./selector.ts";
import { parseModelSpec } from "./model-spec.ts";
import { listRunningSubagents, resolveAgent, runSingleAgent, type DispatchDefaults, type OnUpdateCallback } from "./runner.ts";
import { mapWithAgentLimits } from "./concurrency.ts";
import { formatUsageStats, formatToolCall, formatSessionInfo, getFinalOutput, isFailedResult, getFailureSummary, getResultOutput, truncateParallelOutput, truncateModelOutput, getDisplayItems, type UsageStats, type SingleResult, type SubagentDetails, type DisplayItem } from "./results.ts";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;

/** Task strings of a subagent tool call's arguments (single, parallel, or chain). */
function subagentCallTasks(args: Record<string, unknown>): string[] {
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

/** The available agent names. */
function describeAvailable(agents: AgentConfig[]): string {
	return agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
}

/**
 * Session info block appended to the tool result text so the model sees the
 * child sessions it can inspect or resume later.
 */
function sessionSummary(results: SingleResult[]): string {
	const lines = results
		.map((r) => {
			const info = formatSessionInfo(r);
			if (!info) return undefined;
			const label = r.step ? `step ${r.step}` : r.agent;
			return `[${label}] ${info.replace(/\n/g, " ")}`;
		})
		.filter((line): line is string => line !== undefined);
	return lines.length ? `\n\n${lines.join("\n")}` : "";
}

function readSettings(): Record<string, unknown> {
	try {
		return JSON.parse(fs.readFileSync(path.join(getAgentDir(), "extensions/subagent/settings.json"), "utf8"));
	} catch {
		return {};
	}
}

function autoExpand(): boolean {
	return readSettings().autoExpand === true;
}

/** Whether each child process gets a persisted session (its id can then be inspected or resumed later). */
function persistSessions(): boolean {
	return readSettings().persistSessions !== false;
}

/** Mirror Pi's own hideThinkingBlock setting (global, then project override) for the nested chat. */
function hideThinkingBlocks(): boolean {
	let hidden = false;
	try {
		const global = JSON.parse(fs.readFileSync(path.join(getAgentDir(), "settings.json"), "utf8"));
		if (typeof global.hideThinkingBlock === "boolean") hidden = global.hideThinkingBlock;
	} catch { /* defaults to visible */ }
	try {
		const project = JSON.parse(fs.readFileSync(path.join(process.cwd(), CONFIG_DIR_NAME, "settings.json"), "utf8"));
		if (typeof project.hideThinkingBlock === "boolean") hidden = project.hideThinkingBlock;
	} catch { /* no project override */ }
	return hidden;
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	session: Type.Optional(Type.String({ description: "Existing session to pass: session id or path to its .jsonl file. The agent resumes that conversation instead of starting fresh." })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	session: Type.Optional(Type.String({ description: "Existing session to pass: session id or path to its .jsonl file. The agent resumes that conversation instead of starting fresh." })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Use "user" for built-in agents, "project" for local agents, or "both" for both.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Deprecated: local code always requires user approval.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	session: Type.Optional(
		Type.String({
			description:
				"Existing session to pass to the agent: a session id or path to its .jsonl session file. " +
				"The agent continues that conversation instead of starting fresh (single mode; parallel tasks and chain steps use their own session field). " +
				"The id/file of past runs is reported in their results.",
		}),
	),
});

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event, ctx) => {
		const selected = parseModelSpec(getSelectedAgent()?.model);
		const reference = process.env.PI_PERMISSION_AGENT ? process.env.PI_SUBAGENT_OPENAI_FAST : (selected.fast ? selected.reference : undefined);
		if (!reference || ctx.model?.provider !== "openai" || (ctx.model.id !== reference && ctx.model.name !== reference)) return;
		if (!event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return;
		return { ...event.payload, service_tier: "priority" };
	});
	pi.registerShortcut("ctrl+alt+g", {
		description: "Send a steering message to a running subagent",
		handler: async (ctx) => {
			const running = listRunningSubagents();
			if (!running.length) return ctx.ui.notify("No subagents are running", "info");
			const labels = running.map((agent) => `${agent.id}: ${agent.agent} — ${agent.task.replace(/\s+/g, " ").slice(0, 100)}${agent.sessionId ? ` (session ${agent.sessionId})` : ""}`);
			const selected = await ctx.ui.select("Choose a subagent to steer", labels);
			if (!selected) return;
			const agent = running[labels.indexOf(selected)];
			const message = await ctx.ui.input(`Steer ${agent.agent}`, "Message to the running subagent");
			if (!message?.trim()) return;
			try {
				await agent.steer(message);
				ctx.ui.notify(`Steering message accepted by ${agent.agent}`, "info");
			} catch (error) {
				ctx.ui.notify(`Could not steer ${agent.agent}: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
	const authorize = createLocalTrust();
	const getSelectedAgent = registerAgentSelector(pi, authorize);
	registerPermissions(pi, () => getSelectedAgent());
	// Agent-declared MCP servers follow the selected agent; delegated child
	// processes register the servers of their delegated agent identity.
	pi.on("session_start", () => {
		const delegated = process.env.PI_PERMISSION_AGENT;
		syncAgentMcpServers(
			pi,
			delegated ? embeddedAgents().find((agent) => agent.name === delegated) : getSelectedAgent(),
		);
	});
	pi.on("before_agent_start", async (event, ctx) => {
		syncAgentMcpServers(pi, getSelectedAgent());
		try {
			// Tell the model which agents the subagent tool can invoke this turn.
			// Discovery is code-free: built-ins plus the project root's .pi_agent.yaml;
			// .pi_local code is only listed once the caller approves it. Each agent
			// name is decided individually, expanding "*" wildcard rules into the
			// concrete names they cover.
			const sections = event.systemPromptOptions.sections;
			const root = process.env.PI_PERMISSIONS_ROOT || ctx.cwd;
			const rules = principalRules(getSelectedAgent());
			// Tell the model which commands the shell-free command tool may run for
			// this agent: default deny, so list the allowed selectors ("**" means all).
			if (pi.getActiveTools().includes("command")) {
				const globs = new Set<string>();
				let all = false;
				for (const rule of rules) {
					if (rule.kind !== "command" || rule.action === "deny") continue;
					const tools = rule.tool === undefined ? ["command"] : Array.isArray(rule.tool) ? rule.tool : [rule.tool];
					if (!tools.includes("command")) continue;
					const glob = typeof rule.command === "string" ? rule.command.trim() : "";
					if (!glob) continue;
					if (/^\*+$/.test(glob)) all = true;
					else globs.add(glob);
				}
				sections.available_commands = all
					? 'command tool: any program may run (permission selector "**"). Pipelines pass steps=[{command, args}]; cwd is required.'
					: globs.size
						? `command tool: only these command selectors may run; anything else is denied: ${[...globs].join(", ")}. Pipelines pass steps=[{command, args}]; cwd is required.`
						: "command tool: no commands are allowed for this agent yet (default deny). Pipelines pass steps=[{command, args}]; cwd is required.";
			}
			const discovery = await discoverAgents(ctx.cwd, "both");
			// Only the agents the current principal may actually delegate to are
			// listed; each name is decided individually, expanding "*" wildcards.
			const lines = discovery.agents.flatMap((agent) => {
				const action = subagentDecision(rules, agent.name, root);
				if (action === "deny") return [];
				const description = agent.description.replace(/\s+/g, " ").trim();
				const status = action === "ask" ? "delegatable (asks approval)" : "delegatable";
				return [`- ${agent.name} (${agent.source}): ${description} — ${status}`];
			});
			if (!lines.length) {
				sections.available_agents = discovery.projectAgentsDir
					? `Available subagents: none delegatable yet. A .pi_local package exists (${discovery.projectAgentsDir}); its agents join the list after project code approval.`
					: "Available subagents: none. The subagent tool has no agents to invoke in this project.";
				return;
			}
			let text = [
				"Delegate tasks with the subagent tool. These agents are currently delegatable (wildcard permission rules are applied per name):",
				...lines,
			].join("\n");
			if (discovery.projectAgentsDir) {
				text += `\n- A .pi_local package also exists (${discovery.projectAgentsDir}); its agents join this list after project code approval.`;
			}
			sections.available_agents = text;
		} catch {
			delete event.systemPromptOptions.sections.available_agents;
			delete event.systemPromptOptions.sections.available_commands;
		}
	});
	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			"Built-in agents are embedded in the extension; project-local agents come from the project's .pi_local package (agentScope \"both\" or \"project\").",
			"The system prompt's <available_agents> section lists the agents that can currently be invoked, with a description for each; when none exist it says so.",
			"The result includes each child's session id (and session file), which can be inspected or resumed later.",
			"Pass an existing session (session parameter: id or .jsonl file path, single mode or per task/chain step) to have the agent continue that conversation.",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			// Forward nested progress to the parent (throttled) so its transcript can
			// unfold live while nested subagent calls are still running.
			let lastProgressAt = 0;
			const onUpdateWithProgress: OnUpdateCallback | undefined = onUpdate
				? (partial) => {
						const results = partial.details?.results;
						if (results?.length && Date.now() - lastProgressAt >= 250) {
							lastProgressAt = Date.now();
							try {
								// RPC mode redirects process.stdout to stderr; write directly
								// to fd 1 so the parent's runner sees the protocol line. Only
								// forward when this process is itself a delegated child.
								if (process.env.PI_PERMISSION_AGENT) {
									fs.writeSync(1, `${JSON.stringify({ type: "subagent_progress", results })}\n`);
								}
							} catch { /* best effort */ }
						}
						onUpdate?.(partial);
					}
				: undefined;
			const agentScope: AgentScope = (params.agentScope as AgentScope | undefined) ?? "user";
			const dispatchDefaults: DispatchDefaults = {
				permissionsRoot: process.env.PI_PERMISSIONS_ROOT || ctx.cwd,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			};
			// Resolve a passed session (id or .jsonl path) into runner dispatch
			// defaults; a path must already exist, an id is resumed if present.
			const freshSessionId = () => `subagent-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
			const sessionOverride = (session: string): { defaults?: Partial<DispatchDefaults>; error?: string } => {
				const trimmed = session.trim();
				if (!trimmed) return { error: "empty session" };
				const isPath = /[/\\]/.test(trimmed) || trimmed.toLowerCase().endsWith(".jsonl");
				if (!isPath) return { defaults: { sessionId: trimmed, sessionFile: undefined } };
				const sessionFile = path.resolve(ctx.cwd, trimmed);
				if (!fs.existsSync(sessionFile)) return { error: `Session file not found: ${sessionFile}` };
				return { defaults: { sessionFile, sessionId: undefined } };
			};
			// This initial listing is deliberately code-free. Each task's exact cwd is
			// authorized independently before any project package is imported.
			const discovery = await discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;

			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain", forceError = false) =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					results,
					isError: forceError || results.some(isFailedResult),
				});

			// A passed session (single mode) replaces the fresh-session default;
			// per-task/per-step sessions override it per child below.
			const requestedSession = typeof params.session === "string" ? params.session.trim() : "";
			if (requestedSession) {
				const override = sessionOverride(requestedSession);
				if (override.error) {
					return {
						content: [{ type: "text", text: `subagent: ${override.error}` }],
						details: makeDetails("single", true)([]),
					};
				}
				Object.assign(dispatchDefaults, override.defaults);
			} else if (persistSessions()) {
				// Persist each child session under a fresh id so it can be inspected or resumed later.
				dispatchDefaults.sessionId = freshSessionId();
			}

			if (modeCount !== 1) {
				const available = describeAvailable(agents);
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single", true)([]),
				};
			}

			if (hasTasks && params.tasks!.length > MAX_PARALLEL_TASKS) {
				return {
					content: [{ type: "text", text: `Too many parallel tasks (${params.tasks!.length}). Max is ${MAX_PARALLEL_TASKS}.` }],
					details: makeDetails("parallel", true)([]),
				};
			}

			const requested = hasChain ? params.chain! : hasTasks ? params.tasks! : [{ agent: params.agent!, cwd: params.cwd }];
			const resolved = [];
			try {
				// Sequential prompts avoid overlapping UI dialogs for different directories.
				for (const item of requested) {
					const cwd = path.resolve(ctx.cwd, item.cwd ?? ".");
					const local = agentScope === "user" ? undefined : await discoverAgents(cwd, "user");
					const approvalKey = local?.projectAgentsDir ? localTrustKey(cwd) : undefined;
					const approved = approvalKey ? await authorize(cwd, ctx) : false;
					if (approved && localTrustKey(cwd) !== approvalKey) throw new Error(`Project-local directory changed during approval: ${cwd}`);
					if (approvalKey && !approved) {
						return {
							content: [{ type: "text", text: `Project-local code not approved for ${cwd}.` }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", true)([]),
						};
					}
					const result = await resolveAgent(ctx.cwd, agentScope, item.agent, item.cwd, approved);
					if (approved && result.projectApprovalKey !== approvalKey) throw new Error(`Project-local directory changed during discovery: ${cwd}`);
					if (result.errors.length) {
						return {
							content: [{ type: "text", text: `Project-local package errors (${cwd}): ${result.errors.join(" | ")}` }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", true)([]),
						};
					}
					resolved.push(result);
				}
			} catch (error) {
				return {
					content: [{ type: "text", text: `Cannot resolve project-local agents: ${error instanceof Error ? error.message : String(error)}` }],
					details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", true)([]),
				};
			}
			const resolvedChain = hasChain ? resolved : [];
			const resolvedTasks = hasTasks ? resolved : [];
			const resolvedSingle = hasSingle ? resolved[0] : undefined;

			if (params.chain && params.chain.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";

				for (let i = 0; i < params.chain.length; i++) {
					const step = params.chain[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Per-step session override (id or .jsonl file path).
					let stepDefaults = dispatchDefaults;
					if (typeof step.session === "string" && step.session.trim()) {
						const override = sessionOverride(step.session);
						if (override.error) {
							return {
								content: [{ type: "text", text: `subagent: step ${i + 1}: ${override.error}` }],
								details: makeDetails("chain")(results),
							};
						}
						stepDefaults = { ...dispatchDefaults, ...override.defaults };
					}

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback | undefined = onUpdateWithProgress
						? (partial) => {
								// Combine completed results with current streaming result
								const currentResult = partial.details?.results[0];
								if (currentResult) {
									const allResults = [...results, currentResult];
									onUpdateWithProgress?.({
										content: partial.content,
										details: makeDetails("chain")(allResults),
									});
								}
							}
						: undefined;

					const result = await runSingleAgent(
						stepDefaults,
						resolvedChain[i],
						resolvedChain[i].agent?.name ?? step.agent,
						taskWithContext,
						i + 1,
						signal,
						chainUpdate,
						makeDetails("chain"),
					);
					results.push(result);

					const isError = isFailedResult(result);
					if (isError) {
						const errorMsg = getResultOutput(result);
						return {
							content: [
								{
									type: "text",
									text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`) + sessionSummary(results),
								},
							],
							details: makeDetails("chain")(results),
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(getFinalOutput(results[results.length - 1].messages) || "(no output)") + sessionSummary(results),
						},
					],
					details: makeDetails("chain")(results),
				};
			}

			if (params.tasks && params.tasks.length > 0) {
				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(params.tasks.length);

				// Initialize placeholder results
				for (let i = 0; i < params.tasks.length; i++) {
					allResults[i] = {
						agent: params.tasks[i].agent,
						agentSource: "unknown",
						task: params.tasks[i].task,
						status: "pending",
						exitCode: null,
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
					};
				}

				const emitParallelUpdate = () => {
					if (onUpdateWithProgress) {
						const running = allResults.filter((result) => result.status === "running").length;
						const pending = allResults.filter((result) => result.status === "pending").length;
						const done = allResults.length - running - pending;
						onUpdateWithProgress?.({
							content: [
								{
									type: "text",
									text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
								},
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const selected = getSelectedAgent();
				let inheritedRules: AgentPermission[] = [];
				try {
					const parsed: unknown = JSON.parse(process.env.PI_PERMISSION_AGENT_PERMISSIONS ?? "[]");
					if (Array.isArray(parsed)) inheritedRules = parsed.filter((rule): rule is AgentPermission => !!rule && typeof rule === "object");
				} catch { /* Invalid inherited rules cannot grant limits. */ }
				const builtin = embeddedAgents().find((agent) => agent.name === process.env.PI_PERMISSION_AGENT);
				const rules = selected ? agentRules(selected) : builtin ? agentRules(builtin) : inheritedRules;
				const limits: Record<string, number> = {};
				for (const rule of rules) {
					if (rule.kind === "subagent" && rule.action === "allow" && rule.agent && Number.isInteger(rule.maxConcurrent) && rule.maxConcurrent! > 0) {
						limits[rule.agent] = rule.maxConcurrent!;
					}
				}
				const results = await mapWithAgentLimits(params.tasks, MAX_CONCURRENCY, limits, (task, index) => resolvedTasks[index].agent?.name ?? task.agent, async (t, index) => {
					// Per-task session override (id or .jsonl file path).
					let taskDefaults = dispatchDefaults;
					if (typeof t.session === "string" && t.session.trim()) {
						const override = sessionOverride(t.session);
						if (override.error) {
							const failedResult: SingleResult = {
								agent: t.agent,
								agentSource: "unknown",
								task: t.task,
								status: "failed",
								exitCode: null,
								messages: [],
								stderr: "",
								usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
								errorMessage: override.error,
							};
							allResults[index] = failedResult;
							emitParallelUpdate();
							return failedResult;
						}
						taskDefaults = { ...dispatchDefaults, ...override.defaults };
					} else if (persistSessions()) {
						// Parallel children run concurrently: each gets its own fresh
						// session instead of sharing one id (and one session file).
						taskDefaults = { ...dispatchDefaults, sessionId: freshSessionId() };
					}
					const result = await runSingleAgent(
						taskDefaults,
						resolvedTasks[index],
						resolvedTasks[index].agent?.name ?? t.agent,
						t.task,
						undefined,
						signal,
						// Per-task update callback
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});

				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const summaries = results.map((r) => {
					const output = truncateParallelOutput(getResultOutput(r));
					const status =
						isFailedResult(r) && r.stopReason && r.stopReason !== "end"
							? `${r.status} (${r.stopReason})`
							: r.status;
					const sessionNote = r.sessionId ? ` (session ${r.sessionId})` : "";
					return `### [${r.agent}] ${status}${sessionNote}\n\n${output}`;
				});
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
				};
			}

			if (params.agent && params.task && resolvedSingle) {
				const result = await runSingleAgent(
					dispatchDefaults,
					resolvedSingle,
					resolvedSingle.agent?.name ?? params.agent,
					params.task,
					undefined,
					signal,
					onUpdateWithProgress,
					makeDetails("single"),
				);
				const isError = isFailedResult(result);
				if (isError) {
					const errorMsg = getResultOutput(result);
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(`Agent ${result.stopReason || result.status}: ${errorMsg}`) + sessionSummary([result]),
							},
						],
						details: makeDetails("single")([result]),
					};
				}
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(getFinalOutput(result.messages) || "(no output)") + sessionSummary([result]),
						},
					],
					details: makeDetails("single")([result]),
				};
			}

			const available = describeAvailable(agents);
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single", true)([]),
			};
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = (args.agentScope as AgentScope | undefined) ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			expanded ||= autoExpand();
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			// Nested-chat rendering: the child's transcript inside the result box,
			// matryoshka-style — every message rendered like its implicit counterpart
			// in the main chat: a user bubble for the task, plain assistant markdown
			// turns, and each tool call with its result in a background-colored box
			// (toolPendingBg / toolSuccessBg / toolErrorBg), like the tool-execution
			// components.
			const CHAT_PAD = 2;
			const MAX_NESTED_CHAT_DEPTH = 3;
			// Render one nested child's header, its chat, and its usage line.
			const renderNested = (child: SingleResult, depth: number): Component[] => {
				const icon = isFailedResult(child) ? "✗" : child.status === "completed" ? "✓" : "⏳";
				const out: Component[] = [new Spacer(1)];
				out.push(new Text(theme.fg("muted", `─── ${child.agent} ${icon}${child.sessionId ? ` ${child.sessionId}` : ""} ───`), CHAT_PAD, 0));
				out.push(...buildChat(child, depth + 1));
				const childUsage = formatUsageStats(child.usage, child.model, child.elapsedMs);
				if (childUsage) out.push(new Text(theme.fg("dim", childUsage), CHAT_PAD, 0));
				return out;
			};
			const buildChat = (r: SingleResult, depth = 0): Component[] => {
				const chat: Component[] = [new UserMessageComponent(r.task, mdTheme, CHAT_PAD)];
				const resultsByCallId = new Map<string, ToolResultMessage>();
				for (const msg of r.messages) {
					if (msg.role === "toolResult") resultsByCallId.set(msg.toolCallId, msg as ToolResultMessage);
				}
				for (const msg of r.messages) {
					if (msg.role !== "assistant") continue;
					const assistant = msg as AssistantMessage;
					chat.push(new AssistantMessageComponent(assistant, hideThinkingBlocks(), mdTheme, undefined, CHAT_PAD));
					for (const part of assistant.content) {
						if (part.type !== "toolCall") continue;
						const callLine = new Text(
							theme.fg("muted", "→ ") + formatToolCall(part.name, part.arguments, theme.fg.bind(theme), true),
							0,
							0,
						);
						const result = resultsByCallId.get(part.id);
						const nestedResults = result?.toolName === "subagent" ? (result.details as SubagentDetails | undefined)?.results : undefined;
						const canRecurse = !!nestedResults && nestedResults.length > 0 && depth < MAX_NESTED_CHAT_DEPTH;
						// Live: the child's own subagent call is still running; unfold the
						// progress it forwards as it streams.
						const liveChildren = !result && r.progress?.length
							? r.progress.filter((entry) => subagentCallTasks(part.arguments).includes(entry.task))
							: [];
						if (canRecurse || liveChildren.length > 0) {
							chat.push(new Spacer(1), callLine);
							for (const child of canRecurse ? nestedResults! : liveChildren) {
								chat.push(...renderNested(child, depth));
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
							const nested = result.toolName === "subagent";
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
			};

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme), expanded)}\n`;
					}
				}
				return text.trimEnd();
			};

			const sessionLine = (child: SingleResult): string | undefined => formatSessionInfo(child);

			const resultIcon = (child: SingleResult): string => {
				if (child.status === "pending" || child.status === "running") {
					return theme.fg("warning", "⏳");
				}
				if (isFailedResult(child)) return theme.fg("error", "✗");
				return theme.fg("success", "✓");
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const isRunning = r.status === "pending" || r.status === "running";
				const icon = resultIcon(r);
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
					else if (isError) header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					if (r.terminationSignal)
						container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
					if (r.stderr.trim()) container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));
					const sessionInfo = sessionLine(r);
					if (sessionInfo)
						for (const line of sessionInfo.split("\n"))
							container.addChild(new Text(theme.fg("dim", line), 0, 0));
					container.addChild(new Spacer(1));
					for (const child of buildChat(r)) container.addChild(child);
					const usageStr = formatUsageStats(r.usage, r.model, r.elapsedMs);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}`;
				else if (isError) text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
				if (sessionLine(r)) text += `\n${theme.fg("dim", sessionLine(r)!)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model, r.elapsedMs);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]): UsageStats => {
				const total: UsageStats = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					contextTokens: 0,
					turns: 0,
				};
				for (const result of results) {
					total.input += result.usage.input;
					total.output += result.usage.output;
					total.cacheRead += result.usage.cacheRead;
					total.cacheWrite += result.usage.cacheWrite;
					total.cost += result.usage.cost;
					total.turns += result.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((result) => result.status === "completed").length;
				const hasActive = details.results.some(
					(result) => result.status === "pending" || result.status === "running",
				);
				let icon = theme.fg("error", "✗");
				if (hasActive) icon = theme.fg("warning", "⏳");
				else if (successCount === details.results.length) icon = theme.fg("success", "✓");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						const chainSessionInfo = sessionLine(r);
						if (chainSessionInfo)
							for (const line of chainSessionInfo.split("\n"))
								container.addChild(new Text(theme.fg("dim", line), 0, 0));
						if (isFailedResult(r) && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.terminationSignal)
							container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
						if (r.stderr.trim())
							container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

						// The step's transcript, rendered as a nested chat.
						container.addChild(new Spacer(1));
						for (const child of buildChat(r)) container.addChild(child);

						const stepUsage = formatUsageStats(r.usage, r.model, r.elapsedMs);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (sessionLine(r)) text += `\n${theme.fg("dim", sessionLine(r)!)}`;
					if (displayItems.length === 0) {
						const failed = isFailedResult(r);
						const summary = failed ? getFailureSummary(r) : "(no output)";
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, 5)}`;
					}
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((result) => result.status === "running").length;
				const pending = details.results.filter((result) => result.status === "pending").length;
				const successCount = details.results.filter((result) => result.status === "completed").length;
				const failCount = details.results.filter(isFailedResult).length;
				const isRunning = running > 0 || pending > 0;
				let icon = theme.fg("success", "✓");
				if (isRunning) icon = theme.fg("warning", "⏳");
				else if (failCount > 0) icon = theme.fg("warning", "◐");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						const taskSessionInfo = sessionLine(r);
						if (taskSessionInfo)
							for (const line of taskSessionInfo.split("\n"))
								container.addChild(new Text(theme.fg("dim", line), 0, 0));
						if (isFailedResult(r) && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.terminationSignal)
							container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
						if (r.stderr.trim())
							container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

						// The task's transcript, rendered as a nested chat.
						container.addChild(new Spacer(1));
						for (const child of buildChat(r)) container.addChild(child);

						const taskUsage = formatUsageStats(r.usage, r.model, r.elapsedMs);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (sessionLine(r)) text += `\n${theme.fg("dim", sessionLine(r)!)}`;
					if (displayItems.length === 0) {
						const failed = isFailedResult(r);
						let summary = "(no output)";
						if (r.status === "pending") summary = "(pending...)";
						else if (r.status === "running") summary = "(running...)";
						else if (failed) summary = getFailureSummary(r);
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, 5)}`;
					}
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});

}
