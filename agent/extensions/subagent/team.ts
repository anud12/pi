import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Container, Text, Spacer } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runSingleAgent, resolveAgent, type DispatchDefaults } from "./runner.ts";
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

/** Load team config: project .pi/team.json first, then extension dir team.json. */
export function loadTeamConfig(cwd: string): TeamConfig {
	const candidates = [path.join(cwd, ".pi", "team.json"), path.join(getAgentDir(), "extensions/subagent/team.json")];
	for (const file of candidates) {
		try {
			const raw = JSON.parse(fs.readFileSync(file, "utf8")) as TeamConfig;
			if (Array.isArray(raw.associates)) return raw;
		} catch {
			/* next */
		}
	}
	return { associates: [] };
}

/** In-memory registry: name -> state. Survives for the session. */
export const registry = new Map<string, AssociateState>();

export function ensureRegistered(cfg: TeamConfig): void {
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
		const result = await runSingleAgent(defaults, resolved, st.name, item.message, undefined, undefined, onUpdate, makeDetails);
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

const EnqueueParams = Type.Object({
	name: Type.String({ description: "Associate name to post to" }),
	message: Type.String({ description: "Message body" }),
	job_id: Type.Optional(Type.String({ description: "Job id for request/response" })),
	reply_to: Type.Optional(Type.String({ description: "Associate to reply to when done" })),
});

export function registerTeam(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "enqueue",
		label: "Enqueue",
		description: "Post a message to a team associate's reply queue. With reply_to, the associate's answer is delivered back to that associate's queue tagged with job_id.",
		parameters: EnqueueParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			ensureRegistered(loadTeamConfig(ctx.cwd));
			const id = await enqueue(params.name, "lead", params.message, params.job_id, params.reply_to);
			return { content: [{ type: "text", text: `enqueued ${id} -> ${params.name}` }] };
		},
	});

	pi.registerCommand("team", {
		description: "Show the team roster",
		handler: async (_args, ctx) => {
			ensureRegistered(loadTeamConfig(ctx.cwd));
			const rows = [...registry.values()].map((st) =>
				`${st.name.padEnd(10)} ${st.status.padEnd(8)} q${st.queue.length} runs${st.runs} hb${Math.round((Date.now() - st.last_heartbeat) / 1000)}s`,
			);
			ctx.ui.notify(rows.length ? rows.join("\n") : "team empty", "info");
		},
	});

	// sidebar widget: one row per associate with status dot and queue depth
	pi.on("session_start", (_event, ctx) => {
		ensureRegistered(loadTeamConfig(ctx.cwd));
		const render = (): string[] => {
			const rows = [...registry.values()].map((st) => {
				const dot = st.status === "running" ? "●" : st.status === "queued" ? "▣" : "◐";
				return `${dot} ${st.name.padEnd(10)} q${st.queue.length}`;
			});
			return ["team", ...rows];
		};
		ctx.ui.setWidget("team-sidebar", render());
		const timer = setInterval(() => {
			healthTick();
			ctx.ui.setWidget("team-sidebar", render());
		}, 5000);
		ctx.ui.setWidget("team-sidebar", render(), { placement: "belowEditor" });
	});
}