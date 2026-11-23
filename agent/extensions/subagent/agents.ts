/** Permissions are evaluated before global and working-directory overrides. */
export interface AgentPermission {
 kind: "tool" | "command" | "subagent";
 action: "allow" | "deny" | "ask";
 tool?: string;
 path?: string;
 command?: string;
 agent?: string;
 /** Per-parallel-call concurrency cap for a named delegated agent. */
 maxConcurrent?: number;
}

/** Shared declaration for an embedded agent. */
export interface AgentDeclaration {
 name: string;
 description: string;
 tools?: string[];
 model?: string;
 systemPrompt: string;
 permissions?: AgentPermission[];
}

export type AgentScope = "user" | "project" | "both";
export interface AgentConfig extends AgentDeclaration {
 source: "user" | "project";
 filePath: string;
}
export interface AgentDiscoveryResult {
 agents: AgentConfig[];
 projectAgentsDir: string | null;
}

import agentConfig from "./agents/agent-config.ts";
import blank from "./agents/blank.ts";
import piCustomize from "./agents/pi-customize.ts";
import projectDispatch from "./agents/project-dispatch.ts";
import projectExecute from "./agents/project-execute.ts";
import projectInspect from "./agents/project-inspect.ts";

const declarations: AgentDeclaration[] = [blank, projectDispatch, projectExecute, projectInspect, agentConfig, piCustomize];
const agents: AgentConfig[] = declarations.map((agent) => ({
 ...agent,
 source: "user",
 filePath: `built-in:${agent.name}`,
}));

export function discoverAgents(_cwd: string, scope: AgentScope): AgentDiscoveryResult {
 return { agents: scope === "project" ? [] : agents, projectAgentsDir: null };
}
