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
   * MCP servers the agent registers for its session: an mcp.json-style server
   * config per entry. The tool rules covering the server's tools
   * (mcp__<name>__*) go in the regular `permissions` list.
   */
  mcp?: Record<string, Record<string, unknown>>;
}

/** Returns the declaration unchanged, preserving its inferred type. */
export function agent<T extends AgentDeclaration>(declaration: T): T;
export const __piLocalApi: true;

declare const api: { agent: typeof agent };
export default api;
