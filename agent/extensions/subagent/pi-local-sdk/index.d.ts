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

/** Value types an agent config option can hold. */
export type AgentConfigValue = string | boolean;

/** A user-editable option an agent exposes in the `/configure-agent-current` menu. */
export interface AgentConfigOption {
  /** Storage key under this agent's configuration. */
  id: string;
  /** Menu label. */
  label: string;
  type: "select" | "input" | "boolean";
  /** Allowed values; required for "select". */
  choices?: string[];
  /** Placeholder for the "input" dialog. */
  placeholder?: string;
  /** Effective value when nothing is saved. */
  defaultValue?: AgentConfigValue;
}

export interface AgentDeclaration {
  name: string;
  description: string;
  model?: string;
  systemPrompt: string;
  permissions?: AgentPermission[];
  /** Options the user can edit from the configuration menu; each agent adds its own. */
  configOptions?: AgentConfigOption[];
  /**
   * The subagent slot this agent fills. Invocations may use the slot name
   * instead of the agent name; the active agent per slot is configured via
   * /configure-agent-current.
   */
  slot?: string;
  /** Opt in to forwarding new live messages to a global Side Agent profile. */
  sideAgent?: string;
  /**
   * Resolves the effective permission rules from the agent's current
   * configuration. Only meaningful for embedded agents; project-local
   * permissions are serialized and cannot carry functions.
   */
  getPermissions?: (getConfig: (id: string) => AgentConfigValue | undefined) => AgentPermission[];
}

/** Saved option values for one agent, keyed by option id. */
export type AgentConfigValues = Record<string, AgentConfigValue>;

/**
 * Read the saved configuration values for an agent. Under the Pi loader this
 * is provided by the extension (aliased in for `@acriha/pi-local`); outside Pi
 * it throws, since the config file lives in the user's agent directory.
 */
export function loadAgentConfig(name: string): AgentConfigValues;

/** Returns the declaration unchanged, preserving its inferred type. */
export function agent<T extends AgentDeclaration>(declaration: T): T;
export const __piLocalApi: true;

declare const api: { agent: typeof agent };
export default api;
