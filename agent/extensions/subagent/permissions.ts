import { readFileSync } from "node:fs";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { discoverAgents, type AgentPermission } from "./agents.ts";

interface Rule extends AgentPermission {
  principal?: string;
}
interface Policy { rules: Rule[] }
interface Request { kind: Rule["kind"]; tool?: string; path?: string; command?: string; agent?: string; principal?: string }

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
    if (Object.keys(rule).some((key) => !["kind", "action", "tool", "path", "command", "agent", "principal"].includes(key))) throw new Error(`Unknown permission selector in ${file}`);
    for (const key of ["tool", "path", "command", "agent", "principal"] as const) {
      if (rule[key] !== undefined && typeof rule[key] !== "string") throw new Error(`Invalid ${key} in ${file}`);
    }
    const permitted = rule.kind === "tool" ? ["tool", "path"] : rule.kind === "command" ? ["tool", "command"] : ["agent", "path"];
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
  return true;
}
function decision(request: Request, root: string): Rule["action"] {
  const global = loadPolicy(path.join(getAgentDir(), "permissions.json"));
  const local = loadPolicy(path.join(root, ".pi", "permissions.json"));
  let action: Rule["action"] = "deny";
  const agent = discoverAgents(root, "user").agents.find((item) => item.name === request.principal);
  for (const rule of [...(agent?.permissions ?? []), ...global.rules, ...local.rules]) if (matchesRule(rule, request, root)) action = rule.action;
  return action;
}

export function registerPermissions(pi: ExtensionAPI, getSelectedAgent: () => string | undefined): void {
  async function permitted(request: Request, root: string, ctx: { hasUI: boolean; ui: { confirm: (title: string, message: string) => Promise<boolean> } }): Promise<boolean> {
    try {
      const action = decision({ ...request, principal: getSelectedAgent() ?? process.env.PI_PERMISSION_AGENT }, root);
      if (action !== "ask") return action === "allow";
      return ctx.hasUI && await ctx.ui.confirm("Allow action?", JSON.stringify(request, null, 2));
    } catch { return false; }
  }
  pi.on("tool_call", async (event, ctx) => {
    const root = process.env.PI_PERMISSIONS_ROOT || ctx.cwd;
    const input = event.input as Record<string, unknown>;
    let requests: Request[];
    if (event.toolName === "subagent") {
      const tasks = Array.isArray(input.tasks) ? input.tasks : Array.isArray(input.chain) ? input.chain : [input];
      requests = tasks.map((item) => {
        const task = item as Record<string, unknown>;
        return { kind: "subagent", agent: typeof task.agent === "string" ? task.agent : "", path: typeof task.cwd === "string" ? path.resolve(ctx.cwd, task.cwd) : ctx.cwd };
      });
      if (!requests.length) return { block: true, reason: "Permission denied: empty subagent request" };
    } else if (event.toolName === "bash" || event.toolName === "powershell") {
      requests = [{ kind: "command", tool: event.toolName, command: typeof input.command === "string" ? input.command : "" }];
    } else {
      const value = input.path ?? input.file_path;
      requests = [{ kind: "tool", tool: event.toolName, path: typeof value === "string" ? path.resolve(ctx.cwd, value) : undefined }];
    }
    for (const request of requests) if (!await permitted(request, root, ctx)) return { block: true, reason: `Permission denied (${request.kind}): ${request.agent ?? request.tool}` };
  });
  pi.on("user_bash", async (event, ctx) => {
    const root = process.env.PI_PERMISSIONS_ROOT || ctx.cwd;
    if (!await permitted({ kind: "command", tool: "user_bash", command: event.command }, root, ctx)) {
      return { result: { output: "Permission denied by policy", exitCode: 1, cancelled: false, truncated: false } };
    }
  });
}
