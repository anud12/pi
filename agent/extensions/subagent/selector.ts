import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discoverAgents, embeddedAgents, type AgentConfig } from "./agents.ts";
import { localTrustKey, type LocalAuthorizer } from "./local-trust.ts";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const RELOAD_STATE = Symbol.for("personal-pi-subagents.selector.reload");

export function registerAgentSelector(pi: ExtensionAPI, authorize: LocalAuthorizer): () => AgentConfig | undefined {
  // Delegated processes already receive their own prompt and permission identity.
  let selected: AgentConfig | undefined = process.env.PI_PERMISSION_AGENT
    ? undefined
    : embeddedAgents().find((agent) => agent.name === "blank");
  let originalTools: string[] | undefined;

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
      if (selected?.name !== saved.name) ctx.ui.notify(`Could not restore agent ${saved.name} after reload; selected ${selected?.name ?? "none"}.`, "warning");
    }
    if (selected) ctx.ui.setStatus("selected-agent", `agent: ${selected.name}`);
  });

  pi.on("before_agent_start", async (event) => {
    if (selected) event.systemPromptOptions.sections.selected_agent = selected.systemPrompt;
    else delete event.systemPromptOptions.sections.selected_agent;
  });

  const selectAgent: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] = async (args, ctx) => {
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
      const agents = discovery.agents;
      if (discovery.errors.length > 0) {
        ctx.ui.notify(`Project-local package errors: ${discovery.errors.join(" | ")}`, "error");
      }
      let name = args.trim();
      if (!name) {
        if (!ctx.hasUI) {
          ctx.ui.notify(`Available agents: ${agents.map((agent) => agent.name).join(", ")}`, "info");
          return;
        }
        name = (await ctx.ui.select("Select agent", agents.map((agent) => agent.name))) ?? "";
      }
      if (!name) return;
      const agent = agents.find((candidate) => candidate.name === name);
      if (!agent) {
        ctx.ui.notify(`Unknown agent: ${name}. Available: ${agents.map((item) => item.name).join(", ")}`, "error");
        return;
      }
      if (agent.model) {
        const slash = agent.model.indexOf("/");
        const provider = agent.model.slice(0, slash);
        let reference = agent.model.slice(slash + 1);
        const lastColon = reference.lastIndexOf(":");
        const suffix = lastColon >= 0 ? reference.slice(lastColon + 1) : "";
        if (THINKING_LEVELS.has(suffix)) reference = reference.slice(0, lastColon);
        const model = ctx.modelRegistry.getAvailable().find((item) =>
          item.provider === provider && (item.id === reference || item.name === reference),
        );
        if (!model || !await pi.setModel(model)) {
          ctx.ui.notify(`Model unavailable for ${agent.name}: ${agent.model}`, "error");
          return;
        }
        if (THINKING_LEVELS.has(suffix)) pi.setThinkingLevel(suffix as ThinkingLevel);
      }
      originalTools ??= pi.getActiveTools();
      pi.setActiveTools(agent.tools ?? originalTools);
      selected = agent;
      ctx.ui.setStatus("selected-agent", `agent: ${agent.name}`);
      ctx.ui.notify(`Selected agent: ${agent.name}`, "info");
  };
  pi.registerCommand("agent", {
    description: "Choose an agent for the current session",
    handler: selectAgent,
  });
  return () => selected;
}
