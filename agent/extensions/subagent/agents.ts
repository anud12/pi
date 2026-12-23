/**
 * Permissions are evaluated before global and working-directory overrides.
 * Agent definitions must specify a `path` on every rule, and tool rules must
 * also name the `tool` they cover.
 */
export type AgentPermission =
 | { kind: "tool"; action: "allow" | "deny" | "ask"; tool: string; path: string;
   /**
    * Tool-kind only: the capabilities ("api" entries) of the tool this rule
    * covers, e.g. ["navigate", "view", "click"] for the browser tool. A tool
    * call whose requested capability is not listed does not match this rule.
    * Rules without api cover every capability of the tool.
    */
   api?: string[] }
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

/** Reads one of the agent's saved configuration values (see configOptions). */
export type AgentConfigReader = (id: string) => AgentConfigValue | undefined;

/** Shared declaration for an embedded agent. */
export interface AgentDeclaration {
 name: string;
 description: string;
 model?: string;
 systemPrompt: string;
 permissions?: AgentPermission[];
 /**
  * Resolves the effective permission rules from the agent's current
  * configuration. Must include the declaration's rules; the stored config
  * values are read through the provided reader.
  */
 getPermissions?: (getConfig: AgentConfigReader) => AgentPermission[];
 /** Options the user can edit from the configuration menu; each agent adds its own. */
 configOptions?: AgentConfigOption[];
 /**
  * The subagent slot this agent fills. Invocations may use the slot name
  * instead of the agent name; the active agent per slot is configured via
  * /configure-agent-current (see slots.ts).
  */
 slot?: string;
 /** Opt in to forwarding new live messages to this global Side Agent profile. */
 sideAgent?: string;
 /**
  * MCP servers the agent registers for its session. Each entry is an
  * mcp.json-style server config plus a non-empty `permissions` array whose
  * tool rules cover that server's tools (mcp__<name>__*).
  */
 mcp?: Record<string, AgentMcpDeclaration>;
}

/**
 * Tool names an agent's permission rules grant. Returns null when a rule
 * allows all tools (a tool or command rule without a tool name), so callers
 * fall back to their full tool set. Wildcard tool entries (such as
 * mcp__<server>__*) are skipped: MCP tools are handled by server prefixes.
 * Deny rules never grant a tool.
 */
export function toolsFromPermissions(rules: AgentPermission[]): string[] | null {
 const tools = new Set<string>();
 for (const rule of rules) {
  if (rule.action === "deny") continue;
  if (rule.kind === "tool" || rule.kind === "command") {
   if (rule.tool === undefined) return null;
   if (rule.tool.includes("*")) continue;
   tools.add(rule.tool);
  } else if (rule.kind === "subagent") {
   tools.add("subagent");
  }
 }
 return [...tools];
}

/** An MCP server declaration: server config plus the permissions it needs. */
export interface AgentMcpDeclaration extends Record<string, unknown> {
 permissions: AgentPermission[];
}

import { createJiti } from "jiti";
import { parseAllDocuments } from "yaml";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAliasResolver } from "./jiti-resolver.mjs";
import * as localApi from "./local-api.ts";
import { loadAgentConfig, validateConfigValue } from "./agent-config.ts";
import { SIDE_NAME } from "./side-nav.ts";

export type AgentScope = "user" | "project" | "both";
export interface AgentConfig extends AgentDeclaration {
 source: "user" | "project";
 filePath: string;
}
export interface AgentDiscoveryResult {
 agents: AgentConfig[];
 /** Existing `.pi_local` directory under cwd, even for user scope and before code approval. */
 projectAgentsDir: string | null;
 /** Validation errors from a project-local package; agents from that package are skipped until fixed. */
 errors: string[];
}

/** Matches {{optionId}} placeholders in permission rule string fields. */
const PERMISSION_PLACEHOLDER = /\{\{([\w.-]+)\}\}/g;
const PLACEHOLDER_FIELDS = ["agent", "path", "command", "tool"] as const;

/** Reject permission rules whose {{option}} placeholders name undeclared config options. */
export function validatePermissionPlaceholders(decl: AgentDeclaration): string | null {
 const ids = new Set((decl.configOptions ?? []).map((option) => option.id));
 for (const [i, rule] of (decl.permissions ?? []).entries()) {
  for (const key of PLACEHOLDER_FIELDS) {
   const value = rule[key];
   if (typeof value !== "string") continue;
   for (const match of value.matchAll(PERMISSION_PLACEHOLDER)) {
    if (!ids.has(match[1])) return `permissions[${i}].${key} references unknown config option {{${match[1]}}}`;
   }
  }
 }
 return null;
}

/**
 * Validate an agent's mcp declarations: each entry needs a server config
 * (command or url) and a non-empty permissions array whose tool rules cover
 * that server's tools.
 */
export function validateMcpDeclarations(decl: AgentDeclaration): string | null {
 if (decl.mcp === undefined) return null;
 if (typeof decl.mcp !== "object" || decl.mcp === null || Array.isArray(decl.mcp)) return "mcp must be an object keyed by server name";
 for (const [name, entry] of Object.entries(decl.mcp)) {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return `mcp server name ${JSON.stringify(name)} may contain only letters, digits, _ and -`;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return `mcp ${JSON.stringify(name)} must be an object`;
  if (typeof entry.command !== "string" && typeof entry.url !== "string") return `mcp ${JSON.stringify(name)} needs a command or url`;
  const rules = entry.permissions;
  if (!Array.isArray(rules) || rules.length === 0) return `mcp ${JSON.stringify(name)} must declare a non-empty permissions array`;
  const prefix = `mcp__${name}__`;
  let covers = false;
  for (const [i, rule] of rules.entries()) {
   if (typeof rule !== "object" || rule === null) return `mcp ${JSON.stringify(name)} permissions[${i}] is not an object`;
   if (!["tool", "command", "subagent"].includes(rule.kind as string)) return `mcp ${JSON.stringify(name)} permissions[${i}] has invalid kind`;
   if (!["allow", "deny", "ask"].includes(rule.action as string)) return `mcp ${JSON.stringify(name)} permissions[${i}] has invalid action`;
   if (typeof rule.path !== "string" || !(rule.path as string).trim()) return `mcp ${JSON.stringify(name)} permissions[${i}] must specify a non-empty path`;
   if (rule.kind === "tool") {
    if (typeof rule.tool !== "string" || !rule.tool.trim()) return `mcp ${JSON.stringify(name)} permissions[${i}] (kind tool) must specify the tool it covers`;
    if (!rule.tool.startsWith(prefix)) return `mcp ${JSON.stringify(name)} permissions[${i}].tool must start with ${prefix}`;
    covers = true;
   }
  }
  if (!covers) return `mcp ${JSON.stringify(name)} permissions must include a tool rule covering its tools`;
 }
 return null;
}

/** Default config reader: saved values, falling back to each option's declared default. */
function defaultConfigReader(agent: AgentConfig): AgentConfigReader {
 const values = loadAgentConfig(agent.name);
 const options = agent.configOptions ?? [];
 return (id: string) => {
  const option = options.find((candidate) => candidate.id === id);
  if (!option) return undefined;
  return validateConfigValue(option, values[id]) ?? validateConfigValue(option, option.defaultValue);
 };
}

/**
 * Effective rules for an agent: config-resolved via getPermissions when it
 * declares one, otherwise with {{option}} placeholders in rule fields
 * substituted from the agent's configuration.
 */
export function effectivePermissions(agent: AgentConfig, getConfig?: AgentConfigReader): AgentPermission[] {
 const resolve = getConfig ?? defaultConfigReader(agent);
 const mcpRules = Object.values(agent.mcp ?? {}).flatMap((entry) => entry.permissions);
 if (agent.getPermissions) {
  try {
   return [...(agent.getPermissions(resolve) ?? []), ...mcpRules];
  } catch {
   return [...(agent.permissions ?? []), ...mcpRules];
  }
 }
 const rules = [...(agent.permissions ?? []), ...mcpRules];
 return rules.map((rule) => {
  const out: Record<string, unknown> = { ...rule };
  for (const key of PLACEHOLDER_FIELDS) {
   const value = out[key];
   if (typeof value === "string" && value.includes("{{")) {
    out[key] = value.replace(PERMISSION_PLACEHOLDER, (match, id: string) => {
     const resolved = resolve(id);
     return typeof resolved === "string" && resolved.trim() ? resolved.trim() : match;
    });
   }
  }
  return out as unknown as AgentPermission;
 });
}

// Load trusted user-installed agent files once at extension startup. Jiti also
// handles TypeScript when Pi runs on Node versions without native TS support.
const moduleUrl = typeof __filename === "string" ? pathToFileURL(__filename).href : import.meta.url;
const agentsDir = fileURLToPath(new URL("./agents/", moduleUrl));
const agentLoader = createJiti(moduleUrl, { interopDefault: false });
const embedded: AgentConfig[] = [];
const embeddedNames = new Set<string>();
/** Load one agent file: a YAML file may hold several "---" separated agents. */
export function loadAgentDocuments(file: string): AgentDeclaration[] {
 if (/\.(?:yaml|yml)$/.test(file)) {
  return parseAllDocuments(fs.readFileSync(file, "utf8"))
   .map((doc) => doc.toJS())
   .filter((doc) => doc !== null && doc !== undefined) as AgentDeclaration[];
 }
 return [unwrapModuleDefault(agentLoader(file))];
}

for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
 if (!entry.isFile() || !/\.(?:ts|js|mjs|cjs|yaml|yml)$/.test(entry.name) || entry.name.endsWith(".d.ts")) continue;
 const file = path.join(agentsDir, entry.name);
 let documents: AgentDeclaration[];
 try {
  documents = loadAgentDocuments(file);
 } catch (error) {
  throw new Error(`Failed to load agent file ${file}: ${error instanceof Error ? error.message : String(error)}`);
 }
 for (const agent of documents) {
  if (!agent || typeof agent !== "object" || typeof agent.name !== "string" || !/^\w[\w.-]*$/.test(agent.name) || typeof agent.description !== "string" || !agent.description.trim() || typeof agent.systemPrompt !== "string" || !agent.systemPrompt.trim()) {
   throw new Error(`Invalid agent declaration in ${file}: expected a default export with a valid name, description and systemPrompt`);
  }
  if (agent.sideAgent !== undefined && (typeof agent.sideAgent !== "string" || !SIDE_NAME.test(agent.sideAgent))) {
   throw new Error(`Invalid agent declaration in ${file}: sideAgent must be a valid global profile name`);
  }
  if ("tools" in agent) {
   throw new Error(`Invalid agent declaration in ${file}: tools has been removed; the tool set is derived from the permissions rules`);
  }
  const placeholderError = validatePermissionPlaceholders(agent) ?? validateMcpDeclarations(agent);
  if (placeholderError) throw new Error(`Invalid agent declaration in ${file}: ${placeholderError}`);
  if (embeddedNames.has(agent.name)) throw new Error(`Duplicate agent name ${JSON.stringify(agent.name)} in ${file}`);
  embeddedNames.add(agent.name);
  embedded.push({ ...agent, source: "user", filePath: `built-in:${agent.name}` });
 }
}

/** Synchronous access to the embedded (built-in) agents, for startup defaults. */
export function embeddedAgents(): AgentConfig[] {
 return [...embedded];
}

// ---------------------------------------------------------------------------
// Project-local agents
//
// A project may define a local Pi extension in `.pi_local/` (a TypeScript
// project: `package.json` + entry module). The entry's default export is a
// function or object that returns AgentDeclaration(s):
//
//   export default function (piLocal) { return [piLocal.agent({...})]; }
//   // or, without importing the SDK:  export default [ { name, description, systemPrompt } ];
//
// The local package may import "@acriha/pi-local" (aliased here to
// ./local-api.ts) for the declaration API, and the standard Pi packages
// (aliased to the installed Pi packages). This mirrors Pi's own extension
// model: a local package can execute code, so project-local agents are
// never evaluated unless the caller explicitly opts in after its own approval.

const PROJECT_LOCAL_DIR = ".pi_local";
const LOCAL_SDK_NAME = "@acriha/pi-local";
/** Unwrap module namespaces that jiti left in { default: ... } shape. */
function unwrapModuleDefault(value: any): any {
 if (value && typeof value === "object" && "default" in value) return value.default;
 return value;
}

function projectLocalDir(cwd: string): string | null {
 const dir = path.resolve(cwd, PROJECT_LOCAL_DIR);
 try {
 return fs.statSync(dir).isDirectory() ? dir : null;
 } catch {
 return null;
 }
}

function resolveLocalPackage(dir: string): { entry: string } | { error: string } {
 const pkgPath = path.join(dir, "package.json");
 let pkg: unknown;
 try {
 pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
 } catch (error) {
 const message = error instanceof Error ? error.message : String(error);
 return { error: `Cannot read ${pkgPath}: ${message}` };
 }
 let entryRef = "./src/index.ts";
 if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return { error: `Invalid package object in ${pkgPath}` };
 const manifest = pkg as Record<string, unknown>;
 const piField = manifest.pi;
 if (piField !== undefined && (!piField || typeof piField !== "object" || Array.isArray(piField))) return { error: `pi in ${pkgPath} must be an object` };
 if (piField && "entry" in piField) {
  const entry = (piField as Record<string, unknown>).entry;
  if (typeof entry !== "string" || !entry.trim()) return { error: `pi.entry in ${pkgPath} must be a non-empty string` };
  entryRef = entry;
 } else if (manifest.main !== undefined) {
  if (typeof manifest.main !== "string" || !manifest.main.trim()) return { error: `main in ${pkgPath} must be a non-empty string` };
  entryRef = manifest.main;
 }
 if (path.isAbsolute(entryRef) || path.win32.isAbsolute(entryRef)) return { error: `Entry in ${pkgPath} must be relative to the package` };
 const entry = path.resolve(dir, entryRef);
 const within = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
 };
 if (!within(dir, entry)) return { error: `Entry in ${pkgPath} escapes the package: ${entryRef}` };
 try {
  if (!fs.statSync(entry).isFile()) return { error: `Entry in ${pkgPath} does not point at a file: ${entryRef}` };
  if (!within(fs.realpathSync(dir), fs.realpathSync(entry))) return { error: `Entry in ${pkgPath} escapes the package through a symlink: ${entryRef}` };
 } catch {
  return { error: `Entry in ${pkgPath} does not point at a file: ${entryRef}` };
 }
 return { entry };
}

/** Resolve from this extension, not from the project or a fabricated file URL. */
async function localImportAliases(): Promise<Record<string, string>> {
 const aliases: Record<string, string> = { [LOCAL_SDK_NAME]: fileURLToPath(new URL("./local-api.ts", moduleUrl)) };
 for (const name of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai/providers/all", "@earendil-works/pi-ai/compat", "@earendil-works/pi-ai/models", "@earendil-works/pi-ai/oauth", "@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-tui", "typebox/compile", "typebox/value", "typebox"]) {
  try { aliases[name] = await createAliasResolver(name); } catch { /* Optional peer dependency. */ }
 }
 return aliases;
}

function validateDeclaration(value: unknown, sourcePath: string, index: number): AgentDeclaration | string {
 const where = `project agent ${index + 1} in ${sourcePath}`;
 const fail = (message: string): string => `${where}: ${message}`;
 if (typeof value !== "object" || value === null) return fail("declaration is not an object");
 const decl = value as Record<string, unknown>;
 if (Array.isArray(value)) return fail("declaration is not an object");
 if (typeof decl.name !== "string" || !/^\w[\w.-]*$/.test(decl.name)) return fail(`name must be a non-empty string of word characters (got ${JSON.stringify(decl.name)})`);
 if (typeof decl.description !== "string" || !decl.description.trim()) return fail("description must be a non-empty string");
 if (typeof decl.systemPrompt !== "string" || !decl.systemPrompt.trim()) return fail("systemPrompt must be a non-empty string");
 if (decl.getPermissions !== undefined && typeof decl.getPermissions !== "function") return fail("getPermissions must be a function");
 if (decl.model !== undefined && (typeof decl.model !== "string" || !decl.model.trim())) return fail("model must be a non-empty string");
 if ("tools" in decl) return fail("tools has been removed; the tool set is derived from the permissions rules");
 if (decl.sideAgent !== undefined && (typeof decl.sideAgent !== "string" || !SIDE_NAME.test(decl.sideAgent))) return fail("sideAgent must be a valid global profile name");
 if (decl.slot !== undefined) {
  if (typeof decl.slot !== "string" || !/^\w[\w.-]*$/.test(decl.slot)) return fail(`slot must be a non-empty string of word characters (got ${JSON.stringify(decl.slot)})`);
  if (decl.slot === decl.name) return fail("slot must differ from the agent name");
 }
 if (decl.configOptions !== undefined) {
  if (!Array.isArray(decl.configOptions)) return fail("configOptions must be an array");
  const ids = new Set<string>();
  for (let i = 0; i < decl.configOptions.length; i++) {
   const option = decl.configOptions[i] as Record<string, unknown>;
   if (typeof option !== "object" || option === null || Array.isArray(option)) return fail(`configOptions[${i}] is not an object`);
   if (typeof option.id !== "string" || !/^\w[\w.-]*$/.test(option.id)) return fail(`configOptions[${i}].id must be a non-empty string of word characters`);
   if (ids.has(option.id)) return fail(`configOptions[${i}].id ${JSON.stringify(option.id)} is duplicated`);
   ids.add(option.id);
   if (typeof option.label !== "string" || !option.label.trim()) return fail(`configOptions[${i}].label must be a non-empty string`);
   if (!["select", "input", "boolean"].includes(option.type as string)) return fail(`configOptions[${i}].type must be "select", "input", or "boolean"`);
   if (Object.keys(option).some((key) => !(["id", "label", "type", "choices", "placeholder", "defaultValue"].includes(key)))) return fail(`configOptions[${i}] has an unknown field`);
   if (option.choices !== undefined && (!Array.isArray(option.choices) || option.choices.length === 0 || option.choices.some((c) => typeof c !== "string" || !(c as string).trim()))) return fail(`configOptions[${i}].choices must be a non-empty array of non-empty strings`);
   if (option.type === "select" && option.choices === undefined) return fail(`configOptions[${i}] of type "select" requires choices`);
   if (option.placeholder !== undefined && typeof option.placeholder !== "string") return fail(`configOptions[${i}].placeholder must be a string`);
   if (option.defaultValue !== undefined && (option.type === "boolean" ? typeof option.defaultValue !== "boolean" : typeof option.defaultValue !== "string")) return fail(`configOptions[${i}].defaultValue has the wrong type for ${JSON.stringify(option.type)}`);
   if (option.type === "select" && typeof option.defaultValue === "string" && !option.choices!.includes(option.defaultValue)) return fail(`configOptions[${i}].defaultValue is not one of its choices`);
  }
 }
 if (decl.permissions !== undefined) {
  if (!Array.isArray(decl.permissions)) return fail("permissions must be an array");
  for (let i = 0; i < decl.permissions.length; i++) {
   const rule = decl.permissions[i] as Record<string, unknown>;
   if (typeof rule !== "object" || rule === null || Array.isArray(rule)) return fail(`permissions[${i}] is not an object`);
   if (!["tool", "command", "subagent"].includes(rule.kind as string)) return fail(`permissions[${i}] has invalid kind`);
   if (!["allow", "deny", "ask"].includes(rule.action as string)) return fail(`permissions[${i}] has invalid action`);
   if (typeof rule.path !== "string" || !(rule.path as string).trim()) return fail(`permissions[${i}] must specify a non-empty path`);
   if (rule.kind === "tool" && (typeof rule.tool !== "string" || !(rule.tool as string).trim())) return fail(`permissions[${i}] (kind tool) must specify the tool it covers`);
   const selectors = rule.kind === "tool" ? ["tool", "path", "api"] : rule.kind === "command" ? ["tool", "command", "path"] : ["agent", "path"];
   for (const key of Object.keys(rule)) {
    if (!["kind", "action", ...selectors, ...(rule.kind === "subagent" ? ["maxConcurrent"] : [])].includes(key)) return fail(`permissions[${i}] has invalid selector ${key}`);
   }
   for (const key of selectors) {
    if (!(key in rule)) continue;
    if (key === "api") {
     if (!Array.isArray(rule[key]) || rule[key].length === 0 || rule[key].some((value) => typeof value !== "string" || !value.trim())) return fail(`permissions[${i}].api must be a non-empty array of non-empty strings`);
     continue;
    }
    if (typeof rule[key] !== "string" || !(rule[key] as string).trim()) return fail(`permissions[${i}].${key} must be a non-empty string`);
   }
   if ("maxConcurrent" in rule && (rule.action !== "allow" || typeof rule.agent !== "string" || !(/^[\w][\w.-]*$/.test(rule.agent) || /^\{\{[\w.-]+\}\}$/.test(rule.agent)) || !Number.isSafeInteger(rule.maxConcurrent) || (rule.maxConcurrent as number) <= 0)) return fail(`permissions[${i}].maxConcurrent requires an exact agent (or {{option}} placeholder) and a positive integer on an allow rule`);
  }
 }
 const placeholderError = validatePermissionPlaceholders(decl as unknown as AgentDeclaration) ?? validateMcpDeclarations(decl as unknown as AgentDeclaration);
 if (placeholderError) return fail(placeholderError);
 return decl as unknown as AgentDeclaration;
}

async function loadLocalAgents(dir: string, errors: string[]): Promise<AgentConfig[]> {
 const resolved = resolveLocalPackage(dir);
 if ("error" in resolved) {
  errors.push(resolved.error);
  return [];
 }
 const { entry } = resolved;
 let namespace: any;
 try {
  // jiti is a declared dependency. Pi's extension loader also aliases it when
  // running installed Pi; ordinary Node resolves it from this package.
  const { createJiti } = await import("jiti");
  const jiti = createJiti(moduleUrl, { interopDefault: false, alias: await localImportAliases() });
  namespace = unwrapModuleDefault(await jiti.import(entry));
 } catch (error) {
  errors.push(`Failed to load ${entry}: ${error instanceof Error ? error.message : String(error)}`);
  return [];
 }
 let exported: any;
 try {
 // Plain export (array / { agents } / single declaration), or a factory that receives the API.
 exported = typeof namespace === "function" ? namespace(localApi.default) : namespace;
 if (exported && typeof exported.then === "function") exported = await exported;
 } catch (error) {
  errors.push(`Entry ${entry} failed: ${error instanceof Error ? error.message : String(error)}`);
  return [];
 }
 if (exported === undefined || exported === null) {
  errors.push(`Entry ${entry} did not export any agents`);
  return [];
 }
 const rawList = Array.isArray(exported) ? exported : Array.isArray(exported.agents) ? exported.agents : [exported];
 const configs: AgentConfig[] = [];
 const names = new Set(embedded.map((agent) => agent.name));
 for (let i = 0; i < rawList.length; i++) {
  const result = validateDeclaration(rawList[i], entry, i);
  if (typeof result === "string") {
   errors.push(result);
   continue;
  }
  if (names.has(result.name)) {
   errors.push(`Duplicate or reserved agent name ${JSON.stringify(result.name)} in ${entry}`);
   continue;
  }
  names.add(result.name);
  configs.push({ ...result, source: "project", filePath: entry });
 }
 // YAML files at the package root add agents too; each may hold several
 // "---" separated documents.
 for (const name of fs.readdirSync(dir).sort()) {
  if (!/\.(?:yaml|yml)$/.test(name)) continue;
  const file = path.join(dir, name);
  let documents: AgentDeclaration[];
  try {
   documents = loadAgentDocuments(file);
  } catch (error) {
   errors.push(`Failed to load ${file}: ${error instanceof Error ? error.message : String(error)}`);
   continue;
  }
  for (let i = 0; i < documents.length; i++) {
   const result = validateDeclaration(documents[i], file, i);
   if (typeof result === "string") {
    errors.push(result);
    continue;
   }
   if (names.has(result.name)) {
    errors.push(`Duplicate or reserved agent name ${JSON.stringify(result.name)} in ${file}`);
    continue;
   }
   names.add(result.name);
   configs.push({ ...result, source: "project", filePath: file });
  }
 }
 return errors.length ? [] : configs;
}

// Cache the complete result, including errors and the factory invocation. A
// rejected load must remain visible on every call, including concurrent calls.
const localCache = new Map<string, Promise<{ agents: AgentConfig[]; errors: string[] }>>();
function cachedLocalAgents(dir: string): Promise<{ agents: AgentConfig[]; errors: string[] }> {
 let key: string;
 try { key = fs.realpathSync(dir); } catch { key = path.resolve(dir); }
 let cached = localCache.get(key);
 if (!cached) {
  cached = (async () => {
   const errors: string[] = [];
   try { return { agents: await loadLocalAgents(dir, errors), errors }; }
   catch (error) { return { agents: [], errors: [`Failed to load project-local package ${dir}: ${error instanceof Error ? error.message : String(error)}`] }; }
  })();
  localCache.set(key, cached);
 }
 return cached;
}

/** Only pass allowProjectCode after project trust and any required user confirmation. */
export async function discoverAgents(cwd: string, scope: AgentScope, _reserved?: unknown, options?: { allowProjectCode?: boolean }): Promise<AgentDiscoveryResult> {
 const result: AgentDiscoveryResult = {
  agents: scope === "project" ? [] : [...embedded],
  projectAgentsDir: null,
  errors: [],
 };
 // Existence is safe to report before approval; do not read the manifest or
 // import anything unless the caller explicitly authorizes project code.
 const localDir = projectLocalDir(cwd);
 if (localDir) result.projectAgentsDir = localDir;
 if (scope !== "user" && localDir && options?.allowProjectCode === true) {
  const loaded = await cachedLocalAgents(localDir);
  result.agents.push(...loaded.agents);
  result.errors.push(...loaded.errors);
 }
 // A .pi_agent.yaml at the project root adds agents without any code.
 const rootFile = path.join(cwd, ".pi_agent.yaml");
 if (scope !== "user" && fs.existsSync(rootFile)) {
  try {
   const names = new Set(result.agents.map((agent) => agent.name));
   for (const [i, doc] of loadAgentDocuments(rootFile).entries()) {
    const validated = validateDeclaration(doc, rootFile, i);
    if (typeof validated === "string") {
     result.errors.push(validated);
     continue;
    }
    if (names.has(validated.name)) {
     result.errors.push(`Duplicate or reserved agent name ${JSON.stringify(validated.name)} in ${rootFile}`);
     continue;
    }
    names.add(validated.name);
    result.agents.push({ ...validated, source: "project", filePath: rootFile });
   }
  } catch (error) {
   result.errors.push(`Failed to load ${rootFile}: ${error instanceof Error ? error.message : String(error)}`);
  }
 }
 return result;
}
