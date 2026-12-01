import type { AgentConfigOption, AgentDeclaration, AgentPermission } from "./agents.ts";
import { loadAgentConfig, type AgentConfigValues } from "./agent-config.ts";

export { loadAgentConfig };
export type { AgentConfigValues };

/**
 * The "@acriha/pi-local" declaration API.
 *
 * A project-local Pi extension lives in `<project>/.pi_local/` and can
 * import this package to declare agents:
 *
 * ```ts
 * import { agent } from "@acriha/pi-local";
 *
 * export default function () {
 *   return [
 *     agent({
 *       name: "reviewer",
 *       description: "Review diffs in this repository",
 *       model: "openai/gpt-6.1-terra:low",
 *       systemPrompt: "You review code in this repo...",
 *       tools: ["read", "bash", "grep"],
 *       permissions: [
 *         { kind: "tool", tool: "read", path: ".", action: "allow" },
 *       ],
 *     }),
 *   ];
 * }
 * ```
 *
 * `agent()` returns its argument unchanged; it exists for IDE autocompletion
 * and to make declarations self-describing. Plain objects (or arrays of
 * plain objects) also work without importing anything.
 *
 * The entry's default export may be:
 * - an array of AgentDeclaration, or
 * - an object with an `agents` array, or
 * - a single AgentDeclaration, or
 * - a function `(piLocal) => any of the above` that receives this API.
 *
 * Project-local agents execute arbitrary package code. The caller must obtain
 * trust/approval before opting into discovery; this API is not a sandbox.
 *
 * This file supplies runtime helpers and exported TypeScript types inside the
 * extension. Runtime imports of `@acriha/pi-local` are aliased to it by the
 * loader. It is not currently a published or independently installable npm
 * package; projects need their own type mapping until one is provided.
 */

export function agent<T extends AgentDeclaration>(declaration: T): T {
  return declaration;
}

export const __piLocalApi = true as const;

export type { AgentConfigOption, AgentDeclaration, AgentPermission };

export default { agent };
