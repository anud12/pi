/**
 * Permissions are evaluated before global and working-directory overrides.
 * Agent definitions must specify a `path` on every rule, and tool rules must
 * also name the `tool` they cover.
 */
export type AgentPermission =
  | { kind: "tool"; action: "allow" | "deny" | "ask"; tool: string; path: string; api?: string[] }
  | { kind: "command"; action: "allow" | "deny" | "ask"; tool?: string; command?: string; path: string }
  | { kind: "subagent"; action: "allow" | "deny" | "ask"; agent?: string; path: string;
    /** Per-parallel-call concurrency cap for a named delegated agent. */
    maxConcurrent?: number };

export interface AgentDeclaration {
  name: string;
  description: string;
  model?: string;
  systemPrompt: string;
  permissions?: AgentPermission[];
  /**
   * The subagent slot this agent fills. Invocations may use the slot name
   * instead of the agent name; the active agent per slot is configured via
   * /configure-agent-current.
   */
  slot?: string;
  /** Opt in to forwarding new live messages to a global Side Agent profile. */
  sideAgent?: string;
}

/** Returns the declaration unchanged, preserving its inferred type. */
export function agent<T extends AgentDeclaration>(declaration: T): T;
export const __piLocalApi: true;

declare const api: { agent: typeof agent };
export default api;
