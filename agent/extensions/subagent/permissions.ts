import * as path from "node:path";
import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { embeddedAgents, type AgentConfig, type AgentPermission, effectivePermissions, isSelectorList } from "./agents.ts";

/** Effective rules for an agent: its declared rules. */
function agentRules(agent: AgentConfig): AgentPermission[] {
  return effectivePermissions(agent);
}

// Loose mirror of AgentPermission for pattern matching; agent definitions
// enforce the required selectors (path on every rule, tool on tool rules)
// at validation time.
type Rule = { kind: string; action: string; tool?: string | string[]; path?: string | string[]; command?: string | string[]; agent?: string | string[]; api?: string[]; allowedUrl?: string | string[]; maxConcurrent?: number; name?: string; options?: Record<string, unknown> };
interface Request { kind: Rule["kind"]; tool?: string; path?: string; command?: string; agent?: string; api?: string; url?: string }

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
/**
 * The rule pattern and how to match it. A pattern starting with "/" is
 * anchored at the filesystem root and matched against absolute target paths;
 * on Windows it also matches any drive path (C:/...), so "/**" covers the
 * whole filesystem. Every other pattern (bare or "./"-prefixed, relative or
 * absolute) resolves against the policy root as before.
 */
function rulePathPattern(rulePath: string, root: string): { pat: string; driveOptional: boolean } {
  if (rulePath.startsWith("/")) {
    const pat = rulePath.replaceAll("\\", "/");
    return { pat, driveOptional: process.platform === "win32" && !/^[A-Za-z]:\//.test(pat) };
  }
  return { pat: normalizedPath(rulePath, root), driveOptional: false };
}
function matchPath(value: string, pattern: string): boolean {
  return matches(value, pattern) || matchesDirectorySelf(value, pattern);
}
/**
 * Command selectors match like matches(), except "*" also spans "/": a
 * command string is not a path, and arguments routinely contain slashes
 * ("node tools/x.mjs", "git -C C:/repo status").
 */
function matchesCmd(value: string, pattern: string): boolean {
  let regex = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") { regex += ".*"; while (pattern[i + 1] === "*") i++; }
    else regex += /[\\^$+?.()|{}\[\]]/.test(c) ? `\\${c}` : c;
  }
  return new RegExp(`${regex}$`, process.platform === "win32" ? "i" : "").test(value);
}
/**
 * Patterns ending in /<wildcard> describe a directory's contents; the
 * directory itself also counts as a match, so a single "./**" rule covers
 * the folder and all of its descendants. Literal prefixes match exactly;
 * wildcard prefixes (e.g. a root-anchored directory-subtree pattern) match
 * any path the prefix pattern describes.
 */
function matchesDirectorySelf(value: string, pattern: string): boolean {
  const suffix = /\/\*+$/.exec(pattern);
  return suffix !== null && matches(value, pattern.slice(0, suffix.index));
}
function matchesRule(rule: Rule, request: Request, root: string): boolean {
  if (rule.kind !== request.kind) {
    // An mcp rule covers the tool calls of its server (mcp__<name>__*).
    if (rule.kind === "mcp" && request.kind === "tool"
      && typeof rule.name === "string" && typeof request.tool === "string"
      && request.tool.startsWith(`mcp__${rule.name}__`)) { /* fall through to the path check */ }
    else return false;
  }
  // A command rule must declare its path and the command it covers:
  // without either it would match any cwd / any command. Default deny comes
  // from having no command rules at all; an explicit "**" selector is the
  // author allowing everything and matches everything.
  if (rule.kind === "command") {
    if (rule.path === undefined || !String(rule.path).trim()) return false;
    if (rule.command === undefined || !String(rule.command).trim()) return false;
  }
  for (const key of ["tool", "command", "agent"] as const) {
    if (rule[key] === undefined) continue;
    if (request[key] === undefined) return false;
    const patterns = Array.isArray(rule[key]) ? rule[key] : [rule[key]];
    const ok = patterns.some((pattern) =>
      typeof pattern === "string"
      && (key === "command" && rule.kind === "command" ? matchesCmd(request[key]!, pattern) : matches(request[key]!, pattern)));
    if (!ok) return false;
  }
  // The allowedUrl selector (tool rules, e.g. the browser tool) matches the
  // request's url like a path: "*" does not span "/" (so a host-restricted
  // pattern cannot be bypassed via a path segment) and a "/<wildcard>" suffix
  // also matches the URL without the trailing path.
  if (rule.allowedUrl !== undefined) {
    if (request.url === undefined) return false;
    const patterns = Array.isArray(rule.allowedUrl) ? rule.allowedUrl : [rule.allowedUrl];
    const ok = patterns.some((pattern) => typeof pattern === "string" && matchPath(request.url!, pattern));
    if (!ok) return false;
  }
  if (rule.path !== undefined) {
    if (request.path === undefined) return false;
    const req = normalizedPath(request.path, root);
    // A list of path globs matches when any single glob matches.
    const paths = Array.isArray(rule.path) ? rule.path : [rule.path];
    const ok = paths.some((rulePath) => {
      const { pat, driveOptional } = rulePathPattern(rulePath, root);
      // A "/"-anchored pattern on Windows also matches drive-qualified paths
      // ("/dir/**" covers "C:/dir/**").
      return matchPath(req, pat) || (driveOptional && matchPath(req.replace(/^[A-Za-z]:/, ""), pat));
    });
    if (!ok) return false;
  }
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
    if (!["tool", "command", "subagent", "mcp"].includes(rule.kind as string) || !["allow", "deny", "ask"].includes(rule.action as string)) throw new Error("Invalid agent permission");
    if (rule.kind === "mcp") {
      if (typeof rule.name !== "string" || !/^[A-Za-z0-9_-]+$/.test(rule.name)) throw new Error("Invalid agent permission");
      if (typeof rule.options !== "object" || rule.options === null || Array.isArray(rule.options)) throw new Error("Invalid agent permission");
      if ("path" in rule && !isSelectorList(rule.path)) throw new Error("Invalid agent permission");
      if (Object.keys(rule).some((key) => !["kind", "action", "name", "options", "path"].includes(key))) throw new Error("Invalid agent permission selector");
      continue;
    }
    if (!isSelectorList(rule.path)) throw new Error("Invalid agent permission");
    if (rule.kind === "command" && !isSelectorList(rule.command)) throw new Error("Invalid agent permission");
    if (rule.kind === "tool" && !isSelectorList(rule.tool)) throw new Error("Invalid agent permission");
    if (rule.kind === "subagent" && (typeof rule.agent !== "string" || !/^(\*|\w[\w.-]*)$/.test(rule.agent))) throw new Error("Invalid agent permission");
    if ("allowedUrl" in rule && !isSelectorList(rule.allowedUrl)) throw new Error("Invalid agent permission");
    const selectors = rule.kind === "tool" ? ["tool", "path", "api", "allowedUrl"] : rule.kind === "command" ? ["tool", "command", "path"] : ["agent", "path"];
    if (Object.keys(rule).some((key) => !["kind", "action", ...selectors, ...(rule.kind === "subagent" ? ["maxConcurrent"] : [])].includes(key))) throw new Error("Invalid agent permission selector");
    for (const key of selectors) {
      if (!(key in rule)) continue;
      if (key === "api") {
        if (!Array.isArray(rule[key]) || rule[key].length === 0 || rule[key].some((value: unknown) => typeof value !== "string" || !value.trim())) throw new Error("Invalid agent permission selector");
        continue;
      }
      if (key === "tool" || key === "path" || key === "allowedUrl") {
        if (!isSelectorList(rule[key])) throw new Error("Invalid agent permission selector");
        continue;
      }
      if (typeof rule[key] !== "string" || !(rule[key] as string).trim()) throw new Error("Invalid agent permission selector");
    }
    if ("maxConcurrent" in rule && (rule.action !== "allow" || typeof rule.agent !== "string" || !/^\w[\w.-]*$/.test(rule.agent) || !Number.isSafeInteger(rule.maxConcurrent) || (rule.maxConcurrent as number) <= 0)) throw new Error("Invalid concurrency limit");
  }
  return rules as AgentPermission[];
}

function decision(request: Request, root: string, rules: AgentPermission[]): Rule["action"] {
  let action: Rule["action"] = "deny";
  for (const rule of rules) if (matchesRule(rule, request, root)) action = rule.action;
  return action;
}

/**
 * The shell-free "command" tool denies by default: a rule covers a command
 * only when its selector names it, so a pure-wildcard selector ("**", "*")
 * matches nothing and must not silently re-open the surface. No deny list to
 * maintain — anything unlisted is denied.
 */

/**
 * The permission rules of the current principal, mirroring permitted(): the
 * selected agent, a delegated built-in identity, or the serialized rules of a
 * child process. Used by the available-agents prompt section.
 */
export function principalRules(selected: AgentConfig | undefined): AgentPermission[] {
  const principal = selected?.name ?? process.env.PI_PERMISSION_AGENT;
  const builtin = principal ? embeddedAgents().find((agent) => agent.name === principal) : undefined;
  try {
    return selected ? agentRules(selected) : builtin ? agentRules(builtin) : principal ? childProjectRules(process.env.PI_PERMISSION_AGENT_PERMISSIONS) : [];
  } catch { return []; }
}

/**
 * The subagent delegation decision for one concrete agent name at a path.
 * Wildcard ("*") selectors are applied per name, so callers can expand them
 * into a list of specific names.
 */
export function subagentDecision(rules: AgentPermission[], agent: string, root: string): "allow" | "ask" | "deny" {
  return decision({ kind: "subagent", agent, path: root }, root, rules) as "allow" | "ask" | "deny";
}

export function registerPermissions(pi: ExtensionAPI, getSelectedAgent: (ctx: ExtensionContext) => AgentConfig | undefined): void {
  function currentRules(ctx: ExtensionContext): AgentPermission[] {
    const selected = getSelectedAgent(ctx);
    const principal = selected?.name ?? process.env.PI_PERMISSION_AGENT;
    const builtin = principal ? embeddedAgents().find((agent) => agent.name === principal) : undefined;
    try {
      return selected ? agentRules(selected) : builtin ? agentRules(builtin) : principal ? childProjectRules(process.env.PI_PERMISSION_AGENT_PERMISSIONS) : [];
    } catch { return []; }
  }
  async function permitted(request: Request, root: string, ctx: ExtensionContext): Promise<boolean> {
    try {
      const rules = currentRules(ctx);
      const action = decision(request, root, rules);
      if (action !== "ask") return action === "allow";
      return !!ctx?.hasUI && typeof ctx.ui?.confirm === "function" && await ctx.ui.confirm("Allow action?", JSON.stringify(request, null, 2));
    } catch { return false; }
  }
  pi.on("tool_call", async (event, ctx) => {
    const root = process.env.PI_PERMISSIONS_ROOT || ctx.cwd;
    const input = event.input && typeof event.input === "object" && !Array.isArray(event.input) ? event.input as Record<string, unknown> : {};
    let requests: Request[];
    if (event.toolName === "subagent_join" || event.toolName.startsWith("subagent_list_")) {
      // Joining a handle or listing this session's own tasks only reads from the
      // in-session registry, so no permission rule applies.
      return;
    } else if (event.toolName === "subagent" || event.toolName === "subagent_call") {
      const tasks = Array.isArray(input.tasks) ? input.tasks : Array.isArray(input.chain) ? input.chain : [input];
      requests = tasks.map((item) => {
        const task = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
        return { kind: "subagent", agent: typeof task.agent === "string" ? task.agent : "", path: typeof task.cwd === "string" ? path.resolve(ctx.cwd, task.cwd) : ctx.cwd };
      });
      if (!requests.length) return { block: true, reason: "Permission denied: empty subagent request" };
    } else if (event.toolName === "bash") {
      requests = [{ kind: "command", tool: event.toolName, command: typeof input.command === "string" ? input.command : "", path: path.resolve(ctx.cwd) }];
    } else if (event.toolName === "command") {
      // The shell-free "command" tool: every pipeline step is checked as its
      // own command rule (tool: "command"). Accepts both the flat
      // {command, args, cwd} shape and the {steps: [...], cwd} pipeline shape.
      const rawSteps = Array.isArray(input.steps)
        ? input.steps
        : typeof input.command === "string"
          ? [{ command: input.command, args: input.args }]
          : [];
      const cwd = typeof input.cwd === "string" ? input.cwd : ".";
      requests = rawSteps.map((item) => {
        const step = item && typeof item === "object" ? item as Record<string, unknown> : {};
        const args = Array.isArray(step.args) ? step.args.filter((entry): entry is string => typeof entry === "string") : [];
        const command = [typeof step.command === "string" ? step.command : "", ...args].filter((part) => part !== "").join(" ");
        return { kind: "command" as const, tool: "command", command, path: path.resolve(ctx.cwd, cwd) };
      });
      if (!requests.length) return { block: true, reason: "Permission denied (command): empty command request" };
    } else {
      const value = input.path ?? input.file_path;
      // A call without a path argument is scoped by the working directory.
      const resolved = path.resolve(ctx.cwd, typeof value === "string" ? value : ".");
      // Tools with an actions/capability array (such as browser) check each
      // requested capability against api-scoped rules. A url argument (such
      // as the browser's navigate target) is matched against allowedUrl
      // selectors; see the tool_result handler for the landed-page re-check.
      const apis = Array.isArray(input.actions) ? input.actions.filter((entry): entry is string => typeof entry === "string") : [];
      const url = typeof input.url === "string" ? input.url : undefined;
      requests = apis.length
        ? apis.map((api) => ({ kind: "tool" as const, tool: event.toolName, api, url, path: resolved }))
        : [{ kind: "tool", tool: event.toolName, url, path: resolved }];
    }
    for (const request of requests) if (!await permitted(request, root, ctx)) {
      // An mcp tool call is suggested as the server's permission rule.
      const mcpName = request.kind === "tool" && request.tool ? /^mcp__([A-Za-z0-9_-]+)__/.exec(request.tool)?.[1] : undefined;
      const example: Record<string, unknown> = mcpName !== undefined
        ? { kind: "mcp", name: mcpName, action: "allow" }
        : { kind: request.kind };
      if (mcpName === undefined) {
        if (request.kind === "subagent") example.agent = request.agent ?? "";
        else if (request.tool) example.tool = request.tool;
        if (request.api !== undefined) example.api = [request.api];
        if (request.url !== undefined) example.allowedUrl = request.url;
        if (request.kind === "command") example.command = request.command ?? "";
        else if (request.path !== undefined) example.path = request.path.replaceAll("\\", "/");
        example.action = "allow";
      }
      const warning = request.kind === "command"
        ? " Command rules match the entire raw command; wildcards can include shell operators."
        : "";
      return { block: true, reason: `Permission denied (${request.kind}): ${request.agent ?? request.tool}. Policy root: ${root}. To allow this request, add a rule such as ${JSON.stringify(example)} to the agent's permissions declaration. Check for overriding rules, an invalid declaration, or an unanswered approval. Review the rule before adding it.${warning} See subagent/PERMISSIONS.md.` };
    }
  });
  // The browser's requested URL passes the tool_call gate, but the page that
  // actually lands (redirects, click/type-triggered navigations) may differ.
  // Re-check every executed step's landed URL against the allowedUrl rules;
  // the first step outside an allowed scope flips the result into an error.
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "browser") return;
    const details = event.details && typeof event.details === "object" && !Array.isArray(event.details) ? event.details as Record<string, unknown> : {};
    const steps = Array.isArray(details.steps) ? details.steps : [];
    if (!steps.length) return;
    const root = process.env.PI_PERMISSIONS_ROOT || ctx.cwd;
    const landed = path.resolve(ctx.cwd);
    for (const step of steps) {
      const s = step && typeof step === "object" ? step as Record<string, unknown> : {};
      if (typeof s.url !== "string") continue;
      const api = typeof s.action === "string" ? s.action : undefined;
      if (await permitted({ kind: "tool", tool: "browser", api, url: s.url, path: landed }, root, ctx)) continue;
      return {
        content: [{ type: "text", text: `Permission denied (tool): browser ${api ?? "step"} landed on ${s.url}, outside the allowedUrl rules. Policy root: ${root}. Review the agent's permissions declaration (subagent/PERMISSIONS.md) before navigating there.` }],
        details,
        isError: true,
      };
    }
  });

  pi.on("user_bash", async (event, ctx) => {
    const root = process.env.PI_PERMISSIONS_ROOT || ctx.cwd;
    if (!await permitted({ kind: "command", tool: "user_bash", command: event.command, path: path.resolve(ctx.cwd) }, root, ctx)) {
      return { result: { output: "Permission denied by policy", exitCode: 1, cancelled: false, truncated: false } };
    }
  });
}
