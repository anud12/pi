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

export interface AgentDeclaration {
  name: string;
  description: string;
  tools?: string[];
  model?: string;
  systemPrompt: string;
  permissions?: AgentPermission[];
}

/** Returns the declaration unchanged, preserving its inferred type. */
export function agent<T extends AgentDeclaration>(declaration: T): T;
export const __piLocalApi: true;

declare const api: { agent: typeof agent };
export default api;
