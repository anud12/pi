import { readFileSync } from "node:fs";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { embeddedAgents, type AgentConfig, type AgentPermission, effectivePermissions } from "./agents.ts";

/** Effective rules for an agent: config-resolved via getPermissions or {{option}} placeholders. */
function agentRules(agent: AgentConfig): AgentPermission[] {
  return effectivePermissions(agent);
}

interface Rule extends AgentPermission {
  principal?: string;
}
interface Policy { rules: Rule[] }
interface Request { kind: Rule["kind"]; tool?: string; path?: string; command?: string; agent?: string; principal?: string; api?: string }

function loadPolicy(file: string): Policy {
  let content: string;
  try { content = readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { rules: [] };
    throw error;
  }
  const policy = JSON.parse(content) as Policy;
  if (!policy || !Array.isArray(policy.rules)) throw new Error(`Invalid permission policy: ${file}`);
  for (const rule of policy.rules) {
    if (!rule || !["tool", "command", "subagent"].includes(rule.kind) || !["allow", "deny", "ask"].includes(rule.action)) throw new Error(`Invalid permission rule: ${file}`);
    if (Object.keys(rule).some((key) => !["kind", "action", "tool", "path", "command", "agent", "principal", "api"].includes(key))) throw new Error(`Unknown permission selector in ${file}`);
    for (const key of ["tool", "path", "command", "agent", "principal"] as const) {
      if (rule[key] !== undefined && typeof rule[key] !== "string") throw new Error(`Invalid ${key} in ${file}`);
    }
    if (rule.api !== undefined && (!Array.isArray(rule.api) || rule.api.length === 0 || rule.api.some((value: unknown) => typeof value !== "string" || !value.trim()))) throw new Error(`Invalid api in ${file}`);
    const permitted = rule.kind === "tool" ? ["tool", "path", "api"] : rule.kind === "command" ? ["tool", "command"] : ["agent", "path"];
    if (["tool", "path", "command", "agent"].some((key) => key in rule && !permitted.includes(key))) throw new Error(`Invalid selector for ${rule.kind} in ${file}`);
  }
  return policy;
}

// Patterns match the whole value. ** spans directories; * does not.
function matches(value: string, pattern: string): boolean {
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") { regex += ".*"; i++; }
      else regex += "[^/]*";
    } else regex += /[\\^$+?.()|{}\[\]]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`${regex}$`, process.platform === "win32" ? "i" : "").test(value);
}
function normalizedPath(value: string, root: string): string {
  return path.resolve(root, value).replaceAll("\\", "/");
}
function matchesRule(rule: Rule, request: Request, root: string): boolean {
  if (rule.kind !== request.kind) return false;
  for (const key of ["tool", "command", "agent", "principal"] as const) {
    if (rule[key] !== undefined && (request[key] === undefined || !matches(request[key]!, rule[key]!))) return false;
  }
  if (rule.path !== undefined && (request.path === undefined || !matches(normalizedPath(request.path, root), normalizedPath(rule.path, root)))) return false;
  // An api-scoped rule only covers the listed capabilities of the tool.
  if (rule.api !== undefined && (request.api === undefined || !rule.api.includes(request.api))) return false;
  return true;
}
// Child project rules are untrusted serialized input. Match project declaration
// validation, including rejecting selectors that do not apply to the rule kind.
function childProjectRules(serialized: string | undefined): AgentPermission[] {
  if (serialized === undefined) return [];
  const rules: unknown = JSON.parse(serialized);
  if (!Array.isArray(rules)) throw new Error("Invalid agent permissions");
  for (const value of rules) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid agent permission");
    const rule = value as Record<string, unknown>;
    if (!["tool", "command", "subagent"].includes(rule.kind as string) || !["allow", "deny", "ask"].includes(rule.action as string)) throw new Error("Invalid agent permission");
    const selectors = rule.kind === "tool" ? ["tool", "path", "api"] : rule.kind === "command" ? ["tool", "command"] : ["agent", "path"];
    if (Object.keys(rule).some((key) => !["kind", "action", ...selectors, ...(rule.kind === "subagent" ? ["maxConcurrent"] : [])].includes(key))) throw new Error("Invalid agent permission selector");
    for (const key of selectors) {
      if (!(key in rule)) continue;
      if (key === "api") {
        if (!Array.isArray(rule[key]) || rule[key].length === 0 || rule[key].some((value: unknown) => typeof value !== "string" || !value.trim())) throw new Error("Invalid agent permission selector");
        continue;
      }
      if (typeof rule[key] !== "string" || !(rule[key] as string).trim()) throw new Error("Invalid agent permission selector");
    }
    if ("maxConcurrent" in rule && (rule.action !== "allow" || typeof rule.agent !== "string" || !/^\w[\w.-]*$/.test(rule.agent) || !Number.isSafeInteger(rule.maxConcurrent) || (rule.maxConcurrent as number) <= 0)) throw new Error("Invalid concurrency limit");
  }
  return rules as AgentPermission[];
}

function decision(request: Request, root: string, rules: AgentPermission[]): Rule["action"] {
  const global = loadPolicy(path.join(getAgentDir(), "permissions.json"));
  const local = loadPolicy(path.join(root, ".pi", "permissions.json"));
  let action: Rule["action"] = "deny";
  for (const rule of [...rules, ...global.rules, ...local.rules]) if (matchesRule(rule, request, root)) action = rule.action;
  return action;
}

export function registerPermissions(pi: ExtensionAPI, getSelectedAgent: (ctx: ExtensionContext) => AgentConfig | undefined): void {
  async function permitted(request: Request, root: string, ctx: ExtensionContext): Promise<boolean> {
    try {
      const selected = getSelectedAgent(ctx);
      const principal = selected?.name ?? process.env.PI_PERMISSION_AGENT;
      const builtin = principal ? embeddedAgents().find((agent) => agent.name === principal) : undefined;
      const rules = selected ? agentRules(selected) : builtin ? agentRules(builtin) : principal ? childProjectRules(process.env.PI_PERMISSION_AGENT_PERMISSIONS) : [];
      const action = decision({ ...request, principal }, root, rules);
      if (action !== "ask") return action === "allow";
      return !!ctx?.hasUI && typeof ctx.ui?.confirm === "function" && await ctx.ui.confirm("Allow action?", JSON.stringify(request, null, 2));
    } catch { return false; }
  }
  pi.on("tool_call", async (event, ctx) => {
    const root = process.env.PI_PERMISSIONS_ROOT || ctx.cwd;
    const input = event.input && typeof event.input === "object" && !Array.isArray(event.input) ? event.input as Record<string, unknown> : {};
    let requests: Request[];
    if (event.toolName === "subagent") {
      const tasks = Array.isArray(input.tasks) ? input.tasks : Array.isArray(input.chain) ? input.chain : [input];
      requests = tasks.map((item) => {
        const task = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
        return { kind: "subagent", agent: typeof task.agent === "string" ? task.agent : "", path: typeof task.cwd === "string" ? path.resolve(ctx.cwd, task.cwd) : ctx.cwd };
      });
      if (!requests.length) return { block: true, reason: "Permission denied: empty subagent request" };
    } else if (event.toolName === "bash" || event.toolName === "powershell") {
      requests = [{ kind: "command", tool: event.toolName, command: typeof input.command === "string" ? input.command : "" }];
    } else {
      const value = input.path ?? input.file_path;
      const resolved = typeof value === "string" ? path.resolve(ctx.cwd, value) : undefined;
      // Tools with an actions/capability array (such as browser) check each
      // requested capability against api-scoped rules.
      const apis = Array.isArray(input.actions) ? input.actions.filter((entry): entry is string => typeof entry === "string") : [];
      requests = apis.length
        ? apis.map((api) => ({ kind: "tool" as const, tool: event.toolName, api, path: resolved }))
        : [{ kind: "tool", tool: event.toolName, path: resolved }];
    }
    for (const request of requests) if (!await permitted(request, root, ctx)) {
      const example: Record<string, unknown> = { kind: request.kind };
      if (request.kind === "subagent") example.agent = request.agent ?? "";
      else if (request.tool) example.tool = request.tool;
      if (request.api !== undefined) example.api = [request.api];
      if (request.kind === "command") example.command = request.command ?? "";
      else if (request.path !== undefined) example.path = request.path.replaceAll("\\", "/");
      example.action = "allow";
      const detail = request.kind === "tool" && request.path === undefined
        ? " No path was supplied; path-scoped rules cannot match. Supply an explicit path if supported."
        : "";
      const warning = request.kind === "command"
        ? " Command rules match the entire raw command; wildcards can include shell operators."
        : "";
      return { block: true, reason: `Permission denied (${request.kind}): ${request.agent ?? request.tool}.${detail} Policy root: ${root}. To allow this request, add a rule such as ${JSON.stringify(example)} to the rules array in ${path.join(root, ".pi", "permissions.json")} or ${path.join(getAgentDir(), "permissions.json")}, or update the agent's permissions. Check for overriding rules, invalid policy files, or an unanswered approval. Review the rule before adding it.${warning} See subagent/PERMISSIONS.md.` };
    }
  });
  pi.on("user_bash", async (event, ctx) => {
    const root = process.env.PI_PERMISSIONS_ROOT || ctx.cwd;
    if (!await permitted({ kind: "command", tool: "user_bash", command: event.command }, root, ctx)) {
      return { result: { output: "Permission denied by policy", exitCode: 1, cancelled: false, truncated: false } };
    }
  });
}
