import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Text, Spacer } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runSingleAgent, resolveAgent, type DispatchDefaults } from "./runner.ts";
import * as path from "node:path";
import * as fs from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type AgentConfig, embeddedAgents } from "./agents.ts";
import { getFinalOutput, isFailedResult, type SingleResult, type SubagentDetails } from "./results.ts";

/** Per-associate runtime state. */
export interface AssociateState {
	name: string;
	subagent: string;
	heartbeat_period: number; // seconds
	scale_to_zero_after: number; // seconds
	status: "running" | "napped" | "queued";
	last_heartbeat: number; // epoch ms
	missed: number;
	queue: Array<{ job_id: string; from: string; message: string }>;
	runs: number;
	/** Persistent session file so an external pi process can attach. */
	session_path?: string;
	/** OS pid of the live associate process, when running. */
	pid?: number;
}

export interface TeamConfig {
	associates: Array<{
		name: string;
		subagent: string;
		heartbeat_period?: number;
		scale_to_zero_after?: number;
	}>;
}

const DEFAULT_HEARTBEAT = 30;
const DEFAULT_SCALE = 15 * 60;

/** The team declared by an agent; the agent defining it is the lead. */
export function teamFromAgent(agent: AgentConfig | undefined): TeamConfig {
	return agent?.team ?? { associates: [] };
}

/** Resolve the lead agent: selected agent, else the delegated identity from env. */
export function resolveLeadAgent(getSelected: () => AgentConfig | undefined): AgentConfig | undefined {
	const sel = getSelected();
	if (sel) return sel;
	const env = process.env.PI_PERMISSION_AGENT;
	if (env) return embeddedAgents().find((a) => a.name === env);
	return undefined;
}

/** In-memory registry: name -> state. Survives for the session. */
export const registry = new Map<string, AssociateState>();

/** Fixed key for the lead's pseudo-queue entry (replies route here). */
export const LEAD_KEY = "lead";

/** Currently focused associate (pinned, shown in the sidebar with a marker). */
export let focused: string | undefined;

export function setFocused(name: string | undefined): void {
	focused = name;
}

export function ensureRegistered(cfg: TeamConfig, leadName?: string): void {
	if (leadName !== undefined && !registry.has(LEAD_KEY)) {
		// pseudo-associate so replies to the lead have a queue
		registry.set(LEAD_KEY, {
			name: LEAD_KEY,
			subagent: leadName,
			heartbeat_period: DEFAULT_HEARTBEAT,
			scale_to_zero_after: Number.MAX_SAFE_INTEGER,
			status: "running",
			last_heartbeat: Date.now(),
			missed: 0,
			queue: [],
			runs: 0,
		});
	}
	for (const a of cfg.associates) {
		if (!registry.has(a.name)) {
			registry.set(a.name, {
				name: a.name,
				subagent: a.subagent,
				heartbeat_period: a.heartbeat_period ?? DEFAULT_HEARTBEAT,
				scale_to_zero_after: a.scale_to_zero_after ?? DEFAULT_SCALE,
				status: "napped",
				last_heartbeat: Date.now(),
				missed: 0,
				queue: [],
				runs: 0,
			});
		}
	}
}

/** Enqueue a message for an associate; optionally a job with a reply queue. */
export async function enqueue(name: string, from: string, message: string, job_id?: string, reply_to?: string): Promise<string> {
	const st = registry.get(name);
	if (!st) throw new Error(`unknown associate: ${name}`);
	const id = job_id ?? `job_${Date.now().toString(36)}`;
	st.queue.push({ job_id: id, from, message });
	if (st.status === "napped") st.status = "queued";
	return id;
}

const makeDetails =
	(results: SingleResult[]): SubagentDetails => ({ mode: "single", results, isError: results.some(isFailedResult) });

/** Drain one associate's queue by running it as a subagent task. */
export async function drain(name: string, cwd: string, defaults: DispatchDefaults, onUpdate?: (s: string) => void): Promise<void> {
	const st = registry.get(name);
	if (!st || !st.queue.length) return;
	st.status = "running";
	const item = st.queue.shift()!;
	st.last_heartbeat = Date.now();
	st.missed = 0;
	st.runs++;
	try {
		const resolved = await resolveAgent(cwd, "user", st.subagent);
		const sessionFile = path.join(getAgentDir(), "sessions", `team_${st.name}.jsonl`);
		st.session_path = sessionFile;
		// isolate the associate's policy root so it does not inherit the lead's cwd policy
		const ownRoot = path.join(getAgentDir(), "sessions", `team_${st.name}`);
		fs.mkdirSync(ownRoot, { recursive: true });
		const result = await runSingleAgent(
			{ ...defaults, sessionFile, permissionsRoot: ownRoot },
			resolved,
			st.name,
			item.message,
			undefined,
			undefined,
			undefined,
			makeDetails,
		);
		if (result.pid) st.pid = result.pid;
		const out = getFinalOutput(result.messages) || result.stderr || "(no output)";
		const requester = registry.get(item.from);
		if (requester) requester.queue.push({ job_id: item.job_id, from: name, message: out });
	} catch (error) {
		const requester = registry.get(item.from);
		if (requester) requester.queue.push({ job_id: item.job_id, from: name, message: `error: ${error instanceof Error ? error.message : String(error)}` });
	}
	if (!st.queue.length) st.status = "napped";
}

/** Healthcheck tick: scale idle associates to zero. */
export function healthTick(): void {
	const now = Date.now();
	for (const st of registry.values()) {
		if (st.status === "running") continue;
		if ((now - st.last_heartbeat) / 1000 > st.scale_to_zero_after) st.status = "napped";
	}
}

/** Roster lines for /team output. */
export function rosterLines(getSelected: () => AgentConfig | undefined): string[] {
	const main = getSelected()?.name ?? "main";
	const lead = registry.get(LEAD_KEY);
	return [
		`${main === focused ? ">" : " "} ${main.padEnd(10)} ${"running ".padEnd(8)} q${lead?.queue.length ?? 0} runs0 hb0s  (lead)`,
		...[...registry.values()].filter((st) => st.name !== LEAD_KEY).map((st) =>
			`${st.name === focused ? ">" : " "} ${st.name.padEnd(10)} ${st.status.padEnd(8)} q${st.queue.length} runs${st.runs} hb${Math.round((Date.now() - st.last_heartbeat) / 1000)}s`,
		),
	];
}

/** Sidebar widget lines. */
export function sidebarLines(getSelected: () => AgentConfig | undefined): string[] {
	const main = getSelected()?.name ?? "main";
	const rows = [...registry.values()].filter((st) => st.name !== LEAD_KEY).map((st) => {
		const dot = st.status === "running" ? "●" : st.status === "queued" ? "▣" : "◐";
		return `${st.name === focused ? ">" : " "}${dot} ${st.name.padEnd(10)} q${st.queue.length}`;
	});
	return ["team", `● ${main.padEnd(10)} (lead)`, ...rows];
}

const EnqueueParams = Type.Object({
	name: Type.String({ description: "Associate name to post to (rex, mia, ...)" }),
	message: Type.String({ description: "Message body" }),
	job_id: Type.Optional(Type.String({ description: "Job id for request/response; auto-generated when omitted" })),
	reply_to: Type.Optional(Type.String({ description: "Associate to receive the reply; defaults to the lead" })),
	wait: Type.Optional(Type.Boolean({ description: "Block until the associate's reply lands in your queue", default: false })),
});

const WAIT_POLL_MS = 500;

/** Wait for a reply tagged with job_id to land in the given queue. No timeout: blocks until the reply arrives. */
async function waitForReply(queue: AssociateState["queue"], job_id: string): Promise<string> {
	for (;;) {
		const hit = queue.find((m) => m.job_id === job_id);
		if (hit) return hit.message;
		await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
	}
}

export function registerTeam(pi: ExtensionAPI, getSelectedAgent: () => AgentConfig | undefined): void {
	/** Refreshes the sidebar widget; set once per session. */
	let refresh: (() => void) | undefined;
	/** Sidebar heartbeat timer; cleared on session_shutdown so a stale ctx is never touched. */
	let sidebarTimer: ReturnType<typeof setInterval> | undefined;
	pi.registerTool({
		name: "enqueue",
		label: "Enqueue",
		description: "Post a message to a team associate's reply queue. With reply_to, the associate's answer is delivered back to that associate's queue tagged with job_id.",
		parameters: EnqueueParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const lead = resolveLeadAgent(getSelectedAgent);
			const main = lead?.name ?? "main";
			ensureRegistered(teamFromAgent(lead), main);
			const st = registry.get(params.name);
			if (!st) {
				const available = [...registry.keys()].filter((n) => n !== main).join(", ") || "none";
				return { content: [{ type: "text", text: `unknown associate: ${params.name}. Available: ${available}` }], isError: true };
			}
			const id = await enqueue(params.name, main, params.message, params.job_id, params.reply_to ?? main);
			// fire-and-forget: run the associate now so the queue does not stall
			void drain(params.name, ctx.cwd, {
				permissionsRoot: process.env.PI_PERMISSIONS_ROOT || ctx.cwd,
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
			}).catch(() => {});
			const leadQueue = registry.get(LEAD_KEY)?.queue ?? [];
			if (params.wait) {
				const reply = await waitForReply(leadQueue, id);
				return { content: [{ type: "text", text: reply }] };
			}
			return { content: [{ type: "text", text: `enqueued ${id} -> ${params.name} (queue depth ${st.queue.length})` }] };
		},
	});

	pi.registerCommand("team", {
		description: "Show the team roster; /team <name> focuses an associate",
		handler: async (args, ctx) => {
			const main = resolveLeadAgent(getSelectedAgent)?.name ?? "main";
			ensureRegistered(teamFromAgent(resolveLeadAgent(getSelectedAgent)), main);
			const name = args.trim();
			if (name === "replies") {
				const lead = registry.get(LEAD_KEY);
				const rows = (lead?.queue ?? []).map((m) => `[${m.job_id}] from ${m.from}: ${m.message.slice(0, 120)}`);
				return ctx.ui.notify(rows.length ? rows.join("\n") : "no replies yet", "info");
			}
			if (name) {
				const main = resolveLeadAgent(getSelectedAgent)?.name ?? "main";
				if (name !== main && !registry.has(name)) return ctx.ui.notify(`unknown associate: ${name}`, "error");
				setFocused(name);
				refresh?.();
				return ctx.ui.notify(`focused ${name} (pinned)`, "info");
			}
			const rows = rosterLines(() => resolveLeadAgent(getSelectedAgent));
			ctx.ui.notify(rows.length ? rows.join("\n") : "team empty", "info");
		},
	});

	pi.registerCommand("teaminfo", {
		description: "Print attach info per associate (pid, session file)",
		handler: async (_args, ctx) => {
			const lead = resolveLeadAgent(getSelectedAgent);
			const main = lead?.name ?? "main";
			ensureRegistered(teamFromAgent(lead), main);
			const rows = [...registry.values()]
				.filter((st) => st.name !== LEAD_KEY)
				.map((st) => `${st.name}  pid=${st.pid ?? "-"}  session=${st.session_path ?? "-"}  attach: pi --session "${st.session_path ?? "-"}"`);
			ctx.ui.notify(rows.length ? rows.join("\n") : "team empty", "info");
		},
	});

	// cycle focus with ctrl+alt+t
	pi.registerShortcut("ctrl+alt+t", {
		description: "Cycle focused team associate",
		handler: async (ctx) => {
			const main = resolveLeadAgent(getSelectedAgent)?.name ?? "main";
			ensureRegistered(teamFromAgent(resolveLeadAgent(getSelectedAgent)), main);
			const names = [...registry.keys()].filter((n) => n !== LEAD_KEY);
			if (!names.length) return ctx.ui.notify("team empty", "info");
			const all = [main, ...names];
			const idx = focused ? all.indexOf(focused) : -1;
			const next = all[(idx + 1) % all.length];
			setFocused(next);
			refresh?.();
			ctx.ui.notify(`focused ${next} (pinned)`, "info");
		},
	});

	// environment description: append team capabilities to the system prompt
	pi.on("before_agent_start", (event) => {
		const lead = resolveLeadAgent(getSelectedAgent);
		const cfg = teamFromAgent(lead);
		if (!cfg.associates.length) return undefined;
		const main = lead?.name ?? "main";
		const rows = cfg.associates.map((a) => `  - ${a.name} (blank agent, heartbeat ${a.heartbeat_period ?? 30}s, scale-to-zero ${a.scale_to_zero_after ?? 900}s)`).join("\n");
		return {
			systemPrompt: `${event.systemPrompt}\n\n## Team environment\nYou are the lead of a resident associate team. Associates:\n${rows}\nCapabilities:\n  - enqueue(name, message, job_id?, reply_to?, wait?) posts work to an associate; their answer lands in your reply queue tagged with job_id. wait=true blocks for the reply.\n  - /team shows the roster; /team <name> focuses and pins; /team replies reads your queue; ctrl+alt+t cycles focus.\n  - Associates are blank agents: resident processes that start with your session and stop when it ends; idle ones scale to zero and wake cold from their session file.\n  - bash, read, write and subagents are denied for you; enqueue is your only tool.`,
		};
	});

	// sidebar widget: one row per associate with status dot and queue depth
	pi.on("session_shutdown", () => {
		if (sidebarTimer) clearInterval(sidebarTimer);
		sidebarTimer = undefined;
		refresh = undefined;
	});

	pi.on("session_start", (_event, ctx) => {
		const render = (): string[] => {
			const lead = resolveLeadAgent(getSelectedAgent);
			ensureRegistered(teamFromAgent(lead), lead?.name ?? "main");
			return sidebarLines(() => lead);
		};
		refresh = () => {
			try {
				// Omitted placement defaults to aboveEditor, even for an existing widget.
				ctx.ui.setWidget("team-sidebar", render(), { placement: "belowEditor" });
			} catch {
				// ctx went stale (session replaced/reloaded) before shutdown cleared the timer; drop it
				if (sidebarTimer) clearInterval(sidebarTimer);
				sidebarTimer = undefined;
				refresh = undefined;
			}
		};
		refresh();
		if (sidebarTimer) clearInterval(sidebarTimer);
		sidebarTimer = setInterval(() => {
			healthTick();
			refresh?.();
		}, 5000);
	});
}