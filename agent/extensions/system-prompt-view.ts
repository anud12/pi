import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

const LEGACY_ENTRY = "system-prompt-view";
const SETTINGS_FILE = path.join(getAgentDir(), "prompt-preview.json");
type LegacyEntry = { label: string; text?: string; prompt?: string };
type RequestSnapshot = { endpoint: string; body: string };

function loadEnabled(): boolean {
	try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")).enabled === true; }
	catch { return false; }
}

/** Resolve llama.cpp's apply-template endpoint from its OpenAI-compatible base URL. */
function templateEndpoint(baseUrl: string): string {
	const url = new URL(baseUrl);
	if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Unsupported provider URL");
	if (url.username || url.password) throw new Error("Provider URL must not contain credentials");
	url.pathname = `${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}/apply-template`;
	url.search = "";
	url.hash = "";
	return url.toString();
}

export default function (pi: ExtensionAPI) {
	let enabled = loadEnabled();
	let latest: RequestSnapshot | undefined;

	// Existing session entries from the old viewer remain readable, but no new
	// prompt, tool, payload, or response entries are created.
	pi.registerEntryRenderer<LegacyEntry>(LEGACY_ENTRY, (entry, _options, theme) => {
		const data = entry.data;
		return new Text(`${theme.fg("accent", `─── ${data?.label ?? "Request information"} ───`)}\n${data?.text ?? data?.prompt ?? "(unavailable)"}`, 0, 0);
	});

	pi.on("session_start", () => { latest = undefined; });
	pi.on("session_shutdown", () => { latest = undefined; });
	pi.on("before_provider_request", (event, ctx) => {
		if (!enabled || !ctx.hasUI) return;
		// Avoid reusing a previous request if this one cannot be captured.
		latest = undefined;
		if (ctx.model?.api !== "openai-completions" || !ctx.model.baseUrl) return;
		try {
			const payload = event.payload as { messages?: unknown } | undefined;
			if (!payload || !Array.isArray(payload.messages)) return;
			latest = { endpoint: templateEndpoint(ctx.model.baseUrl), body: JSON.stringify(payload) };
		} catch { /* An unsupported request cannot be previewed. */ }
	});

	pi.registerCommand("prompt-preview", {
		description: "Enable or disable the llama.cpp prompt preview: /prompt-preview on|off",
		handler: async (args, ctx) => {
			const option = args.trim().toLowerCase();
			if (option !== "on" && option !== "off") {
				ctx.ui.notify(`Prompt preview is ${enabled ? "on" : "off"}. Use /prompt-preview on|off.`, "info");
				return;
			}
			const next = option === "on";
			try {
				fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
				fs.writeFileSync(SETTINGS_FILE, `${JSON.stringify({ enabled: next }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
				enabled = next;
				latest = undefined;
				ctx.ui.notify(next ? "Prompt preview enabled. Send a request, then press Ctrl+Alt+P." : "Prompt preview disabled.", "info");
			} catch (error) {
				ctx.ui.notify(`Could not save prompt preview setting: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerShortcut("ctrl+alt+p", {
		description: "Preview the latest llama.cpp chat template",
		handler: async (ctx) => {
			if (!enabled) return ctx.ui.notify("Enable prompt preview with /prompt-preview on.", "info");
			const request = latest;
			if (!request) return ctx.ui.notify("No compatible request captured yet. Send a prompt first.", "info");
			try {
				const response = await fetch(request.endpoint, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: request.body,
					signal: AbortSignal.timeout(15000),
				});
				if (!response.ok) throw new Error(`Server returned HTTP ${response.status}`);
				const result = await response.json() as { prompt?: unknown };
				if (typeof result.prompt !== "string") throw new Error("Server did not return a prompt string");
				await ctx.ui.editor("Rendered chat template (preview only; Esc to close)", result.prompt);
			} catch (error) {
				ctx.ui.notify(`Prompt preview failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
