import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { discoverAgents, embeddedAgents, effectivePermissions, toolsFromPermissions, type AgentConfig, type AgentDiscoveryResult } from "./agents.ts";
import { loadSlotBindings, resolveAgentName, saveSlotBinding } from "./slots.ts";
import { localTrustKey, type LocalAuthorizer } from "./local-trust.ts";
import { parseModelSpec } from "./model-spec.ts";
import { takeSideReturn } from "./side-nav.ts";

type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];

/** Custom session entry type that records the agent selected in a session. */
const SELECTED_ENTRY = "subagent-selected";

export function registerAgentSelector(
	pi: ExtensionAPI,
	authorize: LocalAuthorizer,
	onSelect?: (agent: AgentConfig, ctx: ExtensionContext) => Promise<void>,
): () => AgentConfig | undefined {
	// Delegated processes already receive their own prompt and permission identity.
	let selected: AgentConfig | undefined = process.env.PI_PERMISSION_AGENT
		? undefined
		: embeddedAgents().find((agent) => agent.name === "blank");
	let originalTools: string[] | undefined;

	// Discovery with project-local approval; shared by /agent and /configure-agent-current.
	const discoverWithApproval = async (ctx: ExtensionContext): Promise<AgentDiscoveryResult> => {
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

	const applyToSession = async (agent: AgentConfig, ctx: ExtensionContext): Promise<boolean> => {
		if (agent.model) {
			const { provider, reference, thinking } = parseModelSpec(agent.model);
			const model = ctx.modelRegistry
				.getAvailable()
				.find((item) => item.provider === provider && (item.id === reference || item.name === reference));
			if (!model || !(await pi.setModel(model))) {
				ctx.ui.notify(`Model unavailable for ${agent.name}: ${agent.model}`, "error");
				return false;
			}
			if (thinking) pi.setThinkingLevel(thinking as ThinkingLevel);
		}
		originalTools ??= pi.getActiveTools();
		// The tool set is derived from the agent's effective permission rules.
		pi.setActiveTools(toolsFromPermissions(effectivePermissions(agent)) ?? originalTools);
		selected = agent;
		// Record the selection in the session so reload and resume restore it.
		pi.appendEntry(SELECTED_ENTRY, { name: agent.name });
		ctx.ui.setStatus("selected-agent", `agent: ${agent.name}`);
		ctx.ui.notify(`Selected agent: ${agent.name}`, "info");
		return true;
	};

	// Keep footer updates independent of project-code discovery: saved bindings
	// can be displayed safely on startup without prompting for project trust.
	let knownAgents = embeddedAgents();
	const refreshSlotsStatus = (ctx: ExtensionContext, discovery?: AgentDiscoveryResult) => {
		if (discovery) knownAgents = discovery.agents;
		const bindings = loadSlotBindings();
		const slots = new Set(Object.keys(bindings));
		for (const agent of knownAgents) if (agent.slot) slots.add(agent.slot);
		const items = [...slots].sort((a, b) => a.localeCompare(b))
			.map((slot) => `${slot}: ${bindings[slot] ?? "(unbound)"}`);
		ctx.ui.setStatus("agent-slots", items.length ? items.join(" · ") : undefined);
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
		// When this agent fills a slot, the menu offers the slot's active-agent binding.
		const slot = agent.slot;
		if (!slot) {
			ctx.ui.notify(`${agent.name} does not fill a slot; nothing to configure.`, "info");
			return;
		}
		const slotCandidates = discovery.agents.filter((candidate) => candidate.slot === slot);
		const slotEntry = () => `slot ${slot} — active agent: ${loadSlotBindings()[slot] ?? "unbound"}`;
		if (!ctx.hasUI) {
			ctx.ui.notify(`${agent.name} configuration: ${slotEntry()}`, "info");
			return;
		}
		for (;;) {
			// The slot entry is recomputed each pass so it shows the current binding.
			const choice = (
				await ctx.ui.select(`Configure agent: ${agent.name} — Esc to cancel`, [slotEntry(), "done"])
			) ?? "";
			if (!choice || choice === "done") break;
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
		}
	};

	const selectAgent = async (args: string, ctx: ExtensionContext) => {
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
		await onSelect?.(agent, ctx);
	};

	/** The most recently recorded agent selection in this session, if any. */
	const lastPersistedAgent = (ctx: ExtensionContext): string | undefined => {
		const entries: any[] = ctx.sessionManager?.getEntries?.() ?? [];
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type === "custom" && entry.customType === SELECTED_ENTRY && typeof entry.data?.name === "string")
				return entry.data.name;
		}
		return undefined;
	};

	pi.on("session_start", async (event, ctx) => {
		if (!process.env.PI_PERMISSION_AGENT) {
			// Returning from a Side Agent visit selects its agent; otherwise the
			// agent recorded in this session is restored (reload, resume, fork).
			const returning = event.reason === "resume"
				? takeSideReturn(event.previousSessionFile, ctx.sessionManager.getSessionFile())
				: undefined;
			const saved = returning ?? lastPersistedAgent(ctx);
			if (saved) {
				await selectAgent(saved, ctx);
				if (selected?.name !== saved)
					ctx.ui.notify(`Could not restore agent ${saved}; selected ${selected?.name ?? "none"}.`, "warning");
			}
		}
		if (selected) ctx.ui.setStatus("selected-agent", `agent: ${selected.name}`);
		refreshSlotsStatus(ctx);
	});

	pi.on("before_agent_start", async (event) => {
		if (selected) event.systemPromptOptions.sections.selected_agent = selected.systemPrompt;
		else delete event.systemPromptOptions.sections.selected_agent;
	});

	pi.registerCommand("agent", {
		description: "Choose an agent for the current session",
		handler: selectAgent,
	});
	pi.registerCommand("configure-agent-current", {
		description: "Configure the currently selected agent (its slot binding, if it fills one)",
		handler: configureAgent,
	});
	return () => selected;
}
