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

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAliasResolver } from "./jiti-resolver.mjs";
import * as localApi from "./local-api.ts";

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

import agentConfig from "./agents/agent-config.ts";
import blank from "./agents/blank.ts";
import piCustomize from "./agents/pi-customize.ts";
import projectDispatch from "./agents/project-dispatch.ts";
import projectExecute from "./agents/project-execute.ts";
import projectInspect from "./agents/project-inspect.ts";

const declarations: AgentDeclaration[] = [blank, projectDispatch, projectExecute, projectInspect, agentConfig, piCustomize];
const embedded: AgentConfig[] = declarations.map((agent) => ({
 ...agent,
 source: "user",
 filePath: `built-in:${agent.name}`,
}));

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
const moduleUrl = typeof __filename === "string" ? pathToFileURL(__filename).href : import.meta.url;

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
 if (decl.model !== undefined && (typeof decl.model !== "string" || !decl.model.trim())) return fail("model must be a non-empty string");
 if (decl.tools !== undefined && (!Array.isArray(decl.tools) || decl.tools.some((t) => typeof t !== "string" || !t.trim()))) return fail("tools must be an array of non-empty strings");
 if (decl.permissions !== undefined) {
  if (!Array.isArray(decl.permissions)) return fail("permissions must be an array");
  for (let i = 0; i < decl.permissions.length; i++) {
   const rule = decl.permissions[i] as Record<string, unknown>;
   if (typeof rule !== "object" || rule === null || Array.isArray(rule)) return fail(`permissions[${i}] is not an object`);
   if (!["tool", "command", "subagent"].includes(rule.kind as string)) return fail(`permissions[${i}] has invalid kind`);
   if (!["allow", "deny", "ask"].includes(rule.action as string)) return fail(`permissions[${i}] has invalid action`);
   const selectors = rule.kind === "tool" ? ["tool", "path"] : rule.kind === "command" ? ["tool", "command"] : ["agent", "path"];
   for (const key of Object.keys(rule)) {
    if (!["kind", "action", ...selectors, ...(rule.kind === "subagent" ? ["maxConcurrent"] : [])].includes(key)) return fail(`permissions[${i}] has invalid selector ${key}`);
   }
   for (const key of selectors) if (key in rule && (typeof rule[key] !== "string" || !(rule[key] as string).trim())) return fail(`permissions[${i}].${key} must be a non-empty string`);
   if ("maxConcurrent" in rule && (rule.action !== "allow" || typeof rule.agent !== "string" || !/^\w[\w.-]*$/.test(rule.agent) || !Number.isSafeInteger(rule.maxConcurrent) || (rule.maxConcurrent as number) <= 0)) return fail(`permissions[${i}].maxConcurrent requires an exact agent and a positive integer on an allow rule`);
  }
 }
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
 return result;
}
