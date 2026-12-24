import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";

/** Server names this extension registered, so switching agents can clean up. */
const registered = new Set<string>();

/**
 * Register the MCP servers an agent declares, unregistering servers from a
 * previously synced agent. Each call replaces earlier registrations of the
 * same name, so it is safe to run on every turn.
 */
export function syncAgentMcpServers(pi: ExtensionAPI, agent: AgentConfig | undefined): void {
	const desired = agent?.mcp ?? {};
	for (const name of [...registered]) {
		if (name in desired) continue;
		registered.delete(name);
		try {
			pi.unregisterMcpServer(name);
		} catch {
			/* already gone */
		}
	}
	for (const [name, declaration] of Object.entries(desired)) {
		// Older declarations may still carry a nested permissions array.
		const { permissions: _permissions, ...config } = declaration;
		try {
			pi.registerMcpServer(name, config as never);
			registered.add(name);
		} catch {
			/* Pi reports invalid names and configs */
		}
	}
}