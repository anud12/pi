/**
 * Permissions are evaluated before global and working-directory overrides.
 * Agent definitions must specify a `path` on every rule, and tool rules must
 * also name the `tool` they cover.
 */
export type AgentPermission =
 | { kind: "tool"; action: "allow" | "deny" | "ask"; tool: string | string[]; path: string | string[];
   /**
    * Tool-kind only: the capabilities ("api" entries) of the tool this rule
    * covers, e.g. ["navigate", "view", "click"] for the browser tool. A tool
    * call whose requested capability is not listed does not match this rule.
    * Rules without api cover every capability of the tool.
    */
   api?: string[];
   /**
    * Tool-kind only: URL globs the call's `url` argument — and, for the
    * browser tool, each executed step's landed page URL — must match (a
    * single glob or a list of globs, like path). Globs match the whole URL
    * string: "*" does not span "/" (so a host-restricted pattern cannot be
    * bypassed via a path segment), "**" does, and a pattern ending in
    * "/<wildcard>" also matches the URL without the trailing path. A call
    * without a `url` argument never matches a rule with allowedUrl.
    */
   allowedUrl?: string | string[] }
 | { kind: "command"; action: "allow" | "deny" | "ask"; tool?: string | string[]; command?: string | string[]; path: string | string[] }
 | { kind: "mcp"; action: "allow" | "deny" | "ask"; name: string;
   /** mcp.json-style server config (command or url plus options). */
   options: Record<string, unknown>;
   path?: string | string[] }
 | { kind: "subagent"; action: "allow" | "deny" | "ask"; agent: string; path: string | string[];
   /** Per-parallel-call concurrency cap for a named delegated agent. */
   maxConcurrent?: number };

/** Shared declaration for an embedded agent. */
export interface AgentDeclaration {
 /**
  * Embedded agents derive their name from the file path relative to the
  * agents directory (subfolders become "/"-separated name segments), so
  * declaring it there is an error. Project-local declarations must provide it.
  */
 name?: string;
 description: string;
 model?: string;
 systemPrompt: string;
 permissions?: AgentPermission[];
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
   const names = Array.isArray(rule.tool) ? rule.tool : [rule.tool];
   if (names.some((name) => name.includes("*"))) continue;
   for (const name of names) tools.add(name);
  } else if (rule.kind === "mcp") {
   // MCP tools arrive through the server registration, not the static tool set.
  } else if (rule.kind === "subagent") {
   tools.add("subagent");
  }
 }
 return [...tools];
}

/**
 * True when a selector (a tool name, a path glob, ...) is a non-empty string
 * or a non-empty array of non-empty strings.
 */
export function isSelectorList(value: unknown): boolean {
 if (typeof value === "string") return !!value.trim();
 return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && !!v.trim());
}

import { createJiti } from "jiti";
import { parseAllDocuments } from "yaml";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAliasResolver } from "./jiti-resolver.mjs";
import * as localApi from "./local-api.ts";

export type AgentScope = "user" | "project" | "both";
export interface AgentConfig extends AgentDeclaration {
 /** Embedded agents: derived from the file path; project agents: declared. */
 name: string;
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

/** Effective rules for an agent: its declared rules. */
export function effectivePermissions(agent: AgentConfig): AgentPermission[] {
 return [...(agent.permissions ?? [])];
}

/**
 * An agent name: one or more "/"-separated segments. Each segment starts with
 * a word character and contains only word characters, "." or "-". Embedded
 * agents get their name from the file path relative to the agents directory,
 * so subfolders map onto "/"-separated names (e.g. agents/team/foo.yaml ->
 * "team/foo").
 */
const AGENT_NAME = String.raw`\w[\w.-]*(?:\/\w[\w.-]*)*`;
const AGENT_NAME_RE = new RegExp(`^${AGENT_NAME}$`);
/** An exact agent name (no wildcard), used by maxConcurrent rules. */
const EXACT_AGENT_RE = AGENT_NAME_RE;
/** A subagent rule selector: an exact agent name or the "*" wildcard. */
const SUBAGENT_SELECTOR_RE = new RegExp(`^(?:\\*|${AGENT_NAME})$`);

// Load trusted user-installed agent files once at extension startup. Jiti also
// handles TypeScript when Pi runs on Node versions without native TS support.
const moduleUrl = typeof __filename === "string" ? pathToFileURL(__filename).href : import.meta.url;
const agentsDir = fileURLToPath(new URL("./agents/", moduleUrl));
const agentLoader = createJiti(moduleUrl, { interopDefault: false });
/** Load one agent file: a YAML file may hold several "---" separated agents. */
export function loadAgentDocuments(file: string): AgentDeclaration[] {
 if (/\.(?:yaml|yml)$/.test(file)) {
  return parseAllDocuments(fs.readFileSync(file, "utf8"))
   .map((doc) => doc.toJS())
   .filter((doc) => doc !== null && doc !== undefined) as AgentDeclaration[];
 }
 return [unwrapModuleDefault(agentLoader(file))];
}

/** Recursively list agent files under a directory, skipping hidden entries. */
function* walkAgentFiles(dir: string): Generator<string> {
 for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (entry.name.startsWith(".")) continue;
  const file = path.join(dir, entry.name);
  if (entry.isDirectory()) {
   yield* walkAgentFiles(file);
  } else if (/\.(?:ts|js|mjs|cjs|yaml|yml)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
   yield file;
  }
 }
}

/** The agent name is the file path relative to `dir`, without extension. */
function agentNameFromPath(dir: string, file: string): string {
 return path.relative(dir, file).split(path.sep).join("/").replace(/\.(?:ts|js|mjs|cjs|yaml|yml)$/, "");
}

/**
 * Load every agent file under `dir`. Each agent's name is its file path
 * relative to `dir` (without extension), so subfolders map onto "/"-separated
 * names (e.g. team/foo.yaml -> "team/foo"). A file holds exactly one agent
 * and must not declare a `name` field.
 */
export function loadEmbeddedAgents(dir: string): AgentConfig[] {
 const agents: AgentConfig[] = [];
 const names = new Set<string>();
 for (const file of walkAgentFiles(dir)) {
  const name = agentNameFromPath(dir, file);
  if (!AGENT_NAME_RE.test(name)) throw new Error(`Invalid agent name ${JSON.stringify(name)} derived from ${file}: each path segment must start with a word character and contain only word characters, "." or "-"`);
  let documents: AgentDeclaration[];
  try {
   documents = loadAgentDocuments(file);
  } catch (error) {
   throw new Error(`Failed to load agent file ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (documents.length !== 1) throw new Error(`Invalid agent file ${file}: the agent name comes from the file path, so a file holds exactly one agent`);
  const agent = documents[0];
  if (!agent || typeof agent !== "object" || typeof agent.description !== "string" || !agent.description.trim() || typeof agent.systemPrompt !== "string" || !agent.systemPrompt.trim()) {
   throw new Error(`Invalid agent declaration in ${file}: expected a default export with a valid description and systemPrompt`);
  }
  if ("name" in agent) {
   throw new Error(`Invalid agent declaration in ${file}: the name is derived from the file path (${JSON.stringify(name)}); remove the name field`);
  }
  if ("sideAgent" in agent) {
   throw new Error(`Invalid agent declaration in ${file}: sideAgent has been removed; Side Agent functionality is gone`);
  }
  if ("tools" in agent) {
   throw new Error(`Invalid agent declaration in ${file}: tools has been removed; the tool set is derived from the permissions rules`);
  }
  if ("mcp" in agent) {
   throw new Error(`Invalid agent declaration in ${file}: mcp has been removed; declare { kind: mcp, name, options } permission rules instead`);
  }
  if (agent.permissions !== undefined) {
   if (!Array.isArray(agent.permissions)) throw new Error(`Invalid permissions in agent "${name}" (${file}): must be an array`);
   for (let i = 0; i < agent.permissions.length; i++) {
    const rule = agent.permissions[i] as Record<string, unknown> | null;
    if (!rule || typeof rule !== "object") throw new Error(`Invalid permissions[${i}] in agent "${name}" (${file}): must be an object, got ${JSON.stringify(rule)}`);
    if (rule.kind === "command") {
     if (!isSelectorList(rule.path)) {
      throw new Error(`Invalid permissions[${i}] in agent "${name}" (${file}): kind command rule is missing a non-empty path (a glob or a list of globs) — got ${JSON.stringify(rule)}. Every command rule must declare where it may run, e.g. path: "./**" (the policy root and below) or path: "/**" (anywhere).`);
     }
     if (!isSelectorList(rule.command)) {
      throw new Error(`Invalid permissions[${i}] in agent "${name}" (${file}): kind command rule is missing the command it covers (a glob or a list of globs) — got ${JSON.stringify(rule)}. Name the program explicitly, e.g. command: "git *" (a pure wildcard like "**" matches nothing — the command tool denies by default).`);
     }
    }
   }
  }
  if (names.has(name)) throw new Error(`Duplicate agent name ${JSON.stringify(name)} in ${file}`);
  names.add(name);
  agents.push({ ...agent, name, source: "user", filePath: `built-in:${name}` });
 }
 return agents;
}

// Load trusted user-installed agent files once at extension startup.
const embedded = loadEmbeddedAgents(agentsDir);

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

function validateDeclaration(value: unknown, sourcePath: string, index: number): (AgentDeclaration & { name: string }) | string {
 const where = `project agent ${index + 1} in ${sourcePath}`;
 const fail = (message: string): string => `${where}: ${message}`;
 if (typeof value !== "object" || value === null) return fail("declaration is not an object");
 const decl = value as Record<string, unknown>;
 if (Array.isArray(value)) return fail("declaration is not an object");
 if (typeof decl.name !== "string" || !/^\w[\w.-]*$/.test(decl.name)) return fail(`name must be a non-empty string of word characters (got ${JSON.stringify(decl.name)})`);
 if (typeof decl.description !== "string" || !decl.description.trim()) return fail("description must be a non-empty string");
 if (typeof decl.systemPrompt !== "string" || !decl.systemPrompt.trim()) return fail("systemPrompt must be a non-empty string");
 if (decl.model !== undefined && (typeof decl.model !== "string" || !decl.model.trim())) return fail("model must be a non-empty string");
 if ("tools" in decl) return fail("tools has been removed; the tool set is derived from the permissions rules");
 if (decl.sideAgent !== undefined) return fail("sideAgent has been removed; Side Agent functionality is gone");
 if (decl.mcp !== undefined) return fail("mcp has been removed; declare { kind: mcp, name, options } permission rules instead");
 if (decl.slot !== undefined) return fail("slot has been removed; invoke agents by name");
 if (decl.permissions !== undefined) {
  if (!Array.isArray(decl.permissions)) return fail("permissions must be an array");
  for (let i = 0; i < decl.permissions.length; i++) {
   const rule = decl.permissions[i] as Record<string, unknown>;
   if (typeof rule !== "object" || rule === null || Array.isArray(rule)) return fail(`permissions[${i}] is not an object`);
   if (!["tool", "command", "subagent", "mcp"].includes(rule.kind as string)) return fail(`permissions[${i}] has invalid kind`);
   if (!["allow", "deny", "ask"].includes(rule.action as string)) return fail(`permissions[${i}] has invalid action`);
   if (rule.kind === "mcp") {
    if (typeof rule.name !== "string" || !/^[A-Za-z0-9_-]+$/.test(rule.name)) return fail(`permissions[${i}].name must be a server name of letters, digits, _ and -`);
    const options = rule.options;
    if (typeof options !== "object" || options === null || Array.isArray(options)) return fail(`permissions[${i}].options must be an object`);
    if (typeof (options as Record<string, unknown>).command !== "string" && typeof (options as Record<string, unknown>).url !== "string") return fail(`mcp ${rule.name} needs a command or url`);
    if ("path" in rule && !isSelectorList(rule.path)) return fail(`permissions[${i}].path must be a non-empty string or a list of non-empty strings`);
    for (const key of Object.keys(rule)) {
     if (!["kind", "action", "name", "options", "path"].includes(key)) return fail(`permissions[${i}] has invalid selector ${key}`);
    }
    continue;
   }
   if (!isSelectorList(rule.path)) return fail(`permissions[${i}] must specify a non-empty path or a list of paths`);
   if (rule.kind === "tool" && !isSelectorList(rule.tool)) return fail(`permissions[${i}] (kind tool) must specify the tool it covers (a name or a list of names)`);
   if (rule.kind === "subagent" && (typeof rule.agent !== "string" || !SUBAGENT_SELECTOR_RE.test(rule.agent))) return fail(`permissions[${i}] (kind subagent) must declare the agent it covers (a name or *)`);
   const selectors = rule.kind === "tool" ? ["tool", "path", "api", "allowedUrl"] : rule.kind === "command" ? ["tool", "command", "path"] : ["agent", "path"];
   for (const key of Object.keys(rule)) {
    if (!["kind", "action", ...selectors, ...(rule.kind === "subagent" ? ["maxConcurrent"] : [])].includes(key)) return fail(`permissions[${i}] has invalid selector ${key}`);
   }
   for (const key of selectors) {
    if (!(key in rule)) continue;
    if (key === "api") {
     if (!Array.isArray(rule[key]) || rule[key].length === 0 || rule[key].some((value) => typeof value !== "string" || !value.trim())) return fail(`permissions[${i}].api must be a non-empty array of non-empty strings`);
     continue;
    }
    if (key === "tool" || key === "path" || key === "allowedUrl" || key === "command") {
     if (!isSelectorList(rule[key])) return fail(`permissions[${i}].${key} must be a non-empty string or a non-empty array of non-empty strings`);
     continue;
    }
    if (typeof rule[key] !== "string" || !(rule[key] as string).trim()) return fail(`permissions[${i}].${key} must be a non-empty string`);
   }
   if ("maxConcurrent" in rule && (rule.action !== "allow" || typeof rule.agent !== "string" || !EXACT_AGENT_RE.test(rule.agent) || !Number.isSafeInteger(rule.maxConcurrent) || (rule.maxConcurrent as number) <= 0)) return fail(`permissions[${i}].maxConcurrent requires an exact agent and a positive integer on an allow rule`);
  }
 }
 return decl as unknown as AgentDeclaration & { name: string };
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
