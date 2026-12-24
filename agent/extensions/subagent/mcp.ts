import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";

/** Server names this extension registered, so switching agents can clean up. */
const registered = new Set<string>();

/**
 * Register the MCP servers an agent declares, unregistering servers from a
 * previously synced agent. Servers are declared as { kind: mcp, name, options }
 * permission rules. Each call replaces earlier registrations of the same
 * name, so it is safe to run on every turn.
 */
export function syncAgentMcpServers(pi: ExtensionAPI, agent: AgentConfig | undefined): void {
	const desired = new Map<string, Record<string, unknown>>();
	for (const rule of agent?.permissions ?? []) {
		if (rule.kind === "mcp") desired.set(rule.name, rule.options);
	}
	for (const name of [...registered]) {
		if (desired.has(name)) continue;
		registered.delete(name);
		try {
			pi.unregisterMcpServer(name);
		} catch {
			/* already gone */
		}
	}
	for (const [name, options] of desired) {
		try {
			pi.registerMcpServer(name, options as never);
			registered.add(name);
		} catch {
			/* Pi reports invalid names and configs */
		}
	}
}