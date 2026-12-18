import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentConfig, AgentConfigOption, AgentConfigValue } from "./agents.ts";

/** Saved option values for one agent, keyed by option id. */
export type AgentConfigValues = Record<string, AgentConfigValue>;

function configPath(): string {
	return path.join(getAgentDir(), "extensions/subagent/agent-config.json");
}

/** Read all saved agent configurations; a missing or corrupt file simply means none. */
export function loadAgentConfigs(): Record<string, AgentConfigValues> {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(configPath(), "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, AgentConfigValues> = {};
		for (const [name, raw] of Object.entries(parsed as Record<string, unknown>)) {
			if (!name.trim() || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			const values: AgentConfigValues = {};
			for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
				if (typeof value === "string" || typeof value === "boolean") values[id] = value;
			}
			if (Object.keys(values).length > 0) out[name] = values;
		}
		return out;
	} catch {
		return {};
	}
}

/** The saved values for one agent (empty when it has none). */
export function loadAgentConfig(name: string): AgentConfigValues {
	return loadAgentConfigs()[name] ?? {};
}

/** Persist one agent's values (removes the entry when empty). Returns false when the file could not be written. */
export function saveAgentConfig(name: string, values: AgentConfigValues): boolean {
	const all = loadAgentConfigs();
	if (Object.keys(values).length > 0) all[name] = values;
	else delete all[name];
	try {
		const file = configPath();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n", "utf8");
		fs.renameSync(tmp, file);
		return true;
	} catch {
		return false;
	}
}

/** Render the agent's prompt using the session selector's saved option substitutions. */
export function renderAgentSystemPrompt(agent: AgentConfig): string {
	const values = loadAgentConfig(agent.name);
	let prompt = agent.systemPrompt;
	for (const option of agent.configOptions ?? []) {
		const value = values[option.id];
		if (typeof value === "string" && value.trim()) prompt = prompt.split(`{{${option.id}}}`).join(value);
	}
	return prompt;
}

/** Validate a value against an option's type; undefined when it does not fit. */
export function validateConfigValue(option: AgentConfigOption, value: unknown): AgentConfigValue | undefined {
	if (option.type === "boolean") return typeof value === "boolean" ? value : undefined;
	if (typeof value !== "string" || !value.trim()) return undefined;
	const text = value.trim();
	if (option.type === "select" && option.choices && !option.choices.includes(text)) return undefined;
	return text;
}

/** The effective value for an option: the saved value when valid, else the declared default. */
export function getConfigValue(agent: AgentConfig, option: AgentConfigOption): AgentConfigValue | undefined {
	const saved = validateConfigValue(option, loadAgentConfig(agent.name)[option.id]);
	if (saved !== undefined) return saved;
	const fallback = option.defaultValue;
	return fallback !== undefined && validateConfigValue(option, fallback) !== undefined ? fallback : undefined;
}
