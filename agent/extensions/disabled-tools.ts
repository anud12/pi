/**
 * disabled-tools — keeps the listed built-in tools switched off.
 *
 * `defaultTools` in settings.json only decides what is active at startup;
 * /tools, --tools, or a project's settings could re-enable a tool later.
 * This guard re-strips the list on every session start and before every
 * agent run, so the tools below stay disabled for the whole session.
 *
 * Shell access goes through the `command` tool (pi-command extension).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DISABLED = ["bash", "powershell", "grep", "find", "ls"];

export default function (pi: ExtensionAPI) {
	const enforce = () => {
		const active = pi.getActiveTools();
		const next = active.filter((name) => !DISABLED.includes(name));
		if (next.length !== active.length) pi.setActiveTools(next);
	};

	pi.on("session_start", () => enforce());
	pi.on("before_agent_start", () => enforce());
}
