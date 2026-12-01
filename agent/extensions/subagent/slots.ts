import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";

/**
 * A "slot" is an abstract subagent name (such as "coder") that an invocation
 * can use; concrete agents declare which slot they fill via `slot`, and the
 * active agent for a slot is a saved binding, edited from /configure-agent-current.
 * Binding file: `~/.pi/agent/extensions/subagent/slots.json` mapping slot -> agent name.
 */

function slotsPath(): string {
	return path.join(getAgentDir(), "extensions/subagent", "slots.json");
}

/** The saved slot bindings (slot name -> concrete agent name). */
export function loadSlotBindings(): Record<string, string> {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(slotsPath(), "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [slot, agent] of Object.entries(parsed as Record<string, unknown>)) {
			if (slot.trim() && typeof agent === "string" && agent.trim()) out[slot] = agent.trim();
		}
		return out;
	} catch {
		return {};
	}
}

/** Set (or, without `agent`, clear) one slot binding. Returns false when the file could not be written. */
export function saveSlotBinding(slot: string, agent?: string): boolean {
	const all = loadSlotBindings();
	if (agent) all[slot] = agent;
	else delete all[slot];
	try {
		const file = slotsPath();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", "utf8");
		fs.renameSync(tmp, file);
		return true;
	} catch {
		return false;
	}
}

/** The slots referenced by the given agents, with their candidate agents. */
export function slotsFromAgents(agents: AgentConfig[]): Map<string, AgentConfig[]> {
	const out = new Map<string, AgentConfig[]>();
	for (const agent of agents) {
		if (!agent.slot) continue;
		const candidates = out.get(agent.slot) ?? [];
		candidates.push(agent);
		out.set(agent.slot, candidates);
	}
	return out;
}

export interface NameResolution {
	agent?: AgentConfig;
	/** Set when the name is a slot that cannot currently be resolved. */
	error?: string;
}

/**
 * Resolve a requested name against discovered agents. An exact agent name
 * always wins; otherwise a slot name resolves through its saved binding.
 * An empty result means the name is neither an agent nor a slot.
 */
export function resolveAgentName(agents: AgentConfig[], name: string): NameResolution {
	const direct = agents.find((agent) => agent.name === name);
	if (direct) return { agent: direct };
	const bindings = loadSlotBindings();
	const candidates = agents.filter((agent) => agent.slot === name);
	if (!(name in bindings) && candidates.length === 0) return {};
	if (name in bindings) {
		const bound = candidates.find((agent) => agent.name === bindings[name]);
		if (bound) return { agent: bound };
		const list = candidates.map((agent) => agent.name).join(", ") || "none";
		return { error: `Slot ${name} is bound to ${bindings[name]}, which is not available. Candidates for this slot: ${list}.` };
	}
	return {
		error: `Slot ${name} has no binding set. Candidates: ${candidates.map((agent) => agent.name).join(", ")}. Use /configure-agent-current with one of them selected.`,
	};
}
