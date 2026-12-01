import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discoverAgents, embeddedAgents, type AgentConfig, type AgentDiscoveryResult } from "./agents.ts";
import { getConfigValue, loadAgentConfig, saveAgentConfig, type AgentConfigValues } from "./agent-config.ts";
import { loadSlotBindings, resolveAgentName, saveSlotBinding } from "./slots.ts";
import { localTrustKey, type LocalAuthorizer } from "./local-trust.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
type CommandContext = Parameters<CommandHandler>[1];

const MODEL_SUFFIX_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const RELOAD_STATE = Symbol.for("personal-pi-subagents.selector.reload");

export function registerAgentSelector(pi: ExtensionAPI, authorize: LocalAuthorizer): () => AgentConfig | undefined {
	// Delegated processes already receive their own prompt and permission identity.
	let selected: AgentConfig | undefined = process.env.PI_PERMISSION_AGENT
		? undefined
		: embeddedAgents().find((agent) => agent.name === "blank");
	let originalTools: string[] | undefined;

	// Discovery with project-local approval; shared by /agent and /configure-agent-current.
	const discoverWithApproval = async (ctx: CommandContext): Promise<AgentDiscoveryResult> => {
		let allowed = false;
		const local = await discoverAgents(ctx.cwd, "user");
		if (local.projectAgentsDir) {
			try {
				const key = localTrustKey(ctx.cwd);
				allowed = await authorize(ctx.cwd, ctx);
				if (allowed && localTrustKey(ctx.cwd) !== key) throw new Error("Project-local directory changed during approval");
			} catch (error) {
				allowed = false;
				ctx.ui.notify(`Cannot authorize project-local code: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
			if (!allowed) ctx.ui.notify("Project-local code not approved; showing built-in agents only.", "warning");
		}
		const discovery = await discoverAgents(ctx.cwd, allowed ? "both" : "user", undefined, { allowProjectCode: allowed });
		if (discovery.errors.length > 0) {
			ctx.ui.notify(`Project-local package errors: ${discovery.errors.join(" | ")}`, "error");
		}
		return discovery;
	};

	const applyToSession = async (agent: AgentConfig, ctx: CommandContext): Promise<boolean> => {
		if (agent.model) {
			const slash = agent.model.indexOf("/");
			const provider = agent.model.slice(0, slash);
			let reference = agent.model.slice(slash + 1);
			const lastColon = reference.lastIndexOf(":");
			const suffix = lastColon >= 0 ? reference.slice(lastColon + 1) : "";
			if (MODEL_SUFFIX_LEVELS.has(suffix)) reference = reference.slice(0, lastColon);
			const model = ctx.modelRegistry
				.getAvailable()
				.find((item) => item.provider === provider && (item.id === reference || item.name === reference));
			if (!model || !(await pi.setModel(model))) {
				ctx.ui.notify(`Model unavailable for ${agent.name}: ${agent.model}`, "error");
				return false;
			}
			if (MODEL_SUFFIX_LEVELS.has(suffix)) pi.setThinkingLevel(suffix as ThinkingLevel);
		}
		originalTools ??= pi.getActiveTools();
		pi.setActiveTools(agent.tools ?? originalTools);
		selected = agent;
		ctx.ui.setStatus("selected-agent", `agent: ${agent.name}`);
		ctx.ui.notify(`Selected agent: ${agent.name}`, "info");
		return true;
	};

	// Keep footer updates independent of project-code discovery: saved bindings
	// can be displayed safely on startup without prompting for project trust.
	let knownAgents = embeddedAgents();
	const refreshSlotsStatus = (ctx: CommandContext, discovery?: AgentDiscoveryResult) => {
		if (discovery) knownAgents = discovery.agents;
		const bindings = loadSlotBindings();
		const slots = new Set(Object.keys(bindings));
		for (const agent of knownAgents) if (agent.slot) slots.add(agent.slot);
		const items = [...slots].sort((a, b) => a.localeCompare(b))
			.map((slot) => `${slot}: ${bindings[slot] ?? "(unbound)"}`);
		// Agent-declared select options include dispatcher executor settings, which
		// are not subagent slots but should still be visible when selected.
		for (const option of selected?.configOptions ?? []) {
			if (option.type !== "select") continue;
			const value = getConfigValue(selected!, option);
			items.push(`${option.id}: ${value ?? "(unset)"}`);
		}
		ctx.ui.setStatus("agent-slots", items.length ? items.join(" · ") : undefined);
	};

	// The session system-prompt section for the selected agent: the prompt with
	// any {{option}} placeholders substituted from its current configuration.
	const agentSystemPrompt = (agent: AgentConfig): string => {
		const options = agent.configOptions ?? [];
		const values = loadAgentConfig(agent.name);
		let prompt = agent.systemPrompt;
		for (const option of options) {
			const value = values[option.id];
			if (typeof value !== "string" || !value.trim()) continue;
			prompt = prompt.split(`{{${option.id}}}`).join(value);
		}
		return prompt;
	};

	const configureAgent: CommandHandler = async (_args, ctx) => {
		const targetName = selected?.name;
		if (!targetName) {
			ctx.ui.notify("No agent selected yet; choose one with /agent first.", "warning");
			return;
		}
		const discovery = await discoverWithApproval(ctx);
		const agent = discovery.agents.find((candidate) => candidate.name === targetName);
		if (!agent) {
			ctx.ui.notify(
				`Unknown agent: ${targetName}. Available: ${discovery.agents.map((item) => item.name).join(", ")}`,
				"error",
			);
			return;
		}
		const options = agent.configOptions ?? [];
		// When this agent fills a slot, the menu also offers the slot's active-agent binding.
		const slot = agent.slot;
		const slotCandidates = slot ? discovery.agents.filter((candidate) => candidate.slot === slot) : [];
		const slotEntry = () => (slot ? `slot ${slot} — active agent: ${loadSlotBindings()[slot] ?? "unbound"}` : undefined);
		if (options.length === 0 && !slot) {
			ctx.ui.notify(`${agent.name} declares no configuration options.`, "info");
			return;
		}
		if (!ctx.hasUI) {
			const values = loadAgentConfig(agent.name);
			const listed = [
				...options.map((option) => `${option.id}=${values[option.id] ?? option.defaultValue ?? "(unset)"}`),
				...(slot ? [`slot=${slot}:${loadSlotBindings()[slot] ?? "unbound"}`] : []),
			].join(" ");
			ctx.ui.notify(`${agent.name} configuration: ${listed}`, "info");
			return;
		}
		let values: AgentConfigValues = {};
		for (;;) {
			values = loadAgentConfig(agent.name);
			const entries = options.map((option) => {
				const value = getConfigValue(agent, option);
				const shown = value === undefined ? "(not set)" : String(value);
				return `${option.label} — ${shown.length > 44 ? `${shown.slice(0, 44)}…` : shown}`;
			});
			const byEntry = new Map(entries.map((entry, index) => [entry, options[index]]));
			// The slot entry is recomputed each pass so it shows the current binding.
			const entry = slotEntry();
			const choice = (
				await ctx.ui.select(`Configure agent: ${agent.name} — Esc to cancel`, [...entries, ...(entry ? [entry] : []), "done"])
			) ?? "";
			if (!choice || choice === "done") break;
			if (entry && slot && choice === entry) {
				const slotOptions = [...slotCandidates.map((candidate) => candidate.name), "clear binding"];
				const picked = await ctx.ui.select(`Slot ${slot} — choose the agent that fills it`, slotOptions);
				if (picked === undefined) continue;
				const cleared = picked === "clear binding";
				const persisted = cleared ? saveSlotBinding(slot) : saveSlotBinding(slot, picked);
				ctx.ui.notify(
					persisted ? `Slot ${slot} → ${cleared ? "unbound" : picked}.` : "Could not persist slot bindings.",
					persisted ? "info" : "warning",
				);
				refreshSlotsStatus(ctx, discovery);
				continue;
			}
			const option = byEntry.get(choice);
			if (!option) continue;

			if (option.type === "select") {
				const picked = await ctx.ui.select(option.label, option.choices!);
				if (picked === undefined) continue;
				values[option.id] = picked;
			} else if (option.type === "boolean") {
				values[option.id] = await ctx.ui.confirm(option.label, "Enable?");
			} else {
				const current = getConfigValue(agent, option);
				const input = await ctx.ui.input(option.label, current === undefined ? option.placeholder : String(current));
				if (input === undefined) continue;
				if (input.trim()) values[option.id] = input.trim();
				else delete values[option.id];
			}
			const persisted = saveAgentConfig(agent.name, values);
			refreshSlotsStatus(ctx, discovery);
			ctx.ui.notify(
				persisted
					? `${agent.name} ${option.id} = ${values[option.id] ?? "(reset)"}`
					: `Could not persist configuration for ${agent.name}.`,
				persisted ? "info" : "warning",
			);
		}
	};

	const selectAgent: CommandHandler = async (args, ctx) => {
		const requested = args.trim();
		const discovery = await discoverWithApproval(ctx);
		const agents = discovery.agents;
		let name = requested;
		if (!name) {
			if (!ctx.hasUI) {
				ctx.ui.notify(`Available agents: ${agents.map((agent) => agent.name).join(", ")}`, "info");
				return;
			}
			name = (await ctx.ui.select("Select agent", agents.map((agent) => agent.name))) ?? "";
		}
		if (!name) return;
		// A slot name (such as "coder") resolves to the concrete agent bound to it.
		const resolution = resolveAgentName(agents, name);
		if (resolution.error) {
			ctx.ui.notify(resolution.error, "error");
			return;
		}
		const agent = resolution.agent;
		if (!agent) {
			ctx.ui.notify(`Unknown agent: ${name}. Available: ${agents.map((item) => item.name).join(", ")}`, "error");
			return;
		}
		if (!(await applyToSession(agent, ctx))) return;
		refreshSlotsStatus(ctx, discovery);
	};

	pi.on("session_shutdown", async (event) => {
		if (event.reason === "reload" && selected) {
			(globalThis as any)[RELOAD_STATE] = { name: selected.name, originalTools };
		} else {
			delete (globalThis as any)[RELOAD_STATE];
		}
	});

	pi.on("session_start", async (event, ctx) => {
		const saved = (globalThis as any)[RELOAD_STATE];
		delete (globalThis as any)[RELOAD_STATE];
		if (event.reason === "reload" && saved && !process.env.PI_PERMISSION_AGENT) {
			originalTools = saved.originalTools;
			await selectAgent(saved.name, ctx);
			if (selected?.name !== saved.name)
				ctx.ui.notify(
					`Could not restore agent ${saved.name} after reload; selected ${selected?.name ?? "none"}.`,
					"warning",
				);
		}
		if (selected) ctx.ui.setStatus("selected-agent", `agent: ${selected.name}`);
		refreshSlotsStatus(ctx);
	});

	pi.on("before_agent_start", async (event) => {
		if (selected) event.systemPromptOptions.sections.selected_agent = agentSystemPrompt(selected);
		else delete event.systemPromptOptions.sections.selected_agent;
	});

	pi.registerCommand("agent", {
		description: "Choose an agent for the current session",
		handler: selectAgent,
	});
	pi.registerCommand("configure-agent-current", {
		description: "Configure the currently selected agent (its declared options and, if it fills a slot, the slot's active agent)",
		handler: configureAgent,
	});
	return () => selected;
}
