/**
 * ui-rpc extension: drives the ratatui frontend through the UI-intent adapter.
 *
 * - Lazily spawns a UiBridge to the pi-ui binary.
 * - Wraps the host ctx.ui in a UiAdapter so extension calls become intents.
 * - Exposes /uirpc commands to exercise select/confirm/input/notify/widget.
 */
import * as path from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { UiBridge } from "../../ui/bridge.ts";
import { UiAdapter, type HostUI } from "../../ui/adapter.ts";

function binaryPath(): string {
	const env = process.env.PI_UI_BINARY;
	if (env) return env;
	return path.join(getAgentDir(), "ui", "frontend", "target", "debug", "pi-ui.exe");
}

export default function (pi: ExtensionAPI) {
	let bridge: UiBridge | undefined;
	let adapter: UiAdapter | undefined;

	function ensure(): UiAdapter {
		if (adapter) return adapter;
		bridge = new UiBridge({ binary: binaryPath() });
		// The host ui is captured lazily per-call; adapter holds a proxy.
		const hostProxy: HostUI = {
			select: (t, o, opts) => hostCtx?.ui.select(t, o, opts) ?? Promise.resolve(undefined),
			confirm: (t, m, opts) => hostCtx?.ui.confirm(t, m, opts) ?? Promise.resolve(false),
			input: (t, p, opts) => hostCtx?.ui.input(t, p, opts) ?? Promise.resolve(undefined),
			notify: (m, ty) => hostCtx?.ui.notify(m, ty),
			setStatus: (k, t) => hostCtx?.ui.setStatus(k, t),
			setWidget: (k, c, o) => hostCtx?.ui.setWidget(k, c as never, o),
			editor: (t, p) => hostCtx?.ui.editor(t, p) ?? Promise.resolve(undefined),
			custom: <T,>(f: unknown) => hostCtx?.ui.custom<T>(f as never) ?? Promise.resolve(undefined as T),
		};
		adapter = new UiAdapter(bridge, hostProxy);
		// Push a default semantic palette so the frontend styles by token.
		adapter.setTheme({
			userMessage: "#00d7d7",
			assistantMessage: "#ffffff",
			toolOutput: "#808080",
			error: "#ff5c5c",
			muted: "#9e9e9e",
		});
		// Editor submissions from the frontend become real agent turns.
		adapter.onEvent((ev) => {
			if (ev.t === "editor_submit" && ev.text.trim()) {
				pi.sendUserMessage(ev.text);
			}
		});
		return adapter;
	}

	// Captured context for the most recent handler invocation.
	let hostCtx: { ui: HostUI } | undefined;

	pi.registerCommand("uirpc", {
		description: "Exercise the ratatui UI-intent frontend: select|confirm|input|widget|status",
		handler: async (args, ctx) => {
			hostCtx = { ui: ctx.ui as unknown as HostUI };
			const a = ensure();
			const sub = (args || "").trim().split(/\s+/)[0] || "select";

			if (sub === "select") {
				const choice = await a.select("Pick a target (ratatui)", ["development", "staging", "production"]);
				ctx.ui.notify(choice ? `selected ${choice}` : "cancelled", choice ? "info" : "warning");
			} else if (sub === "confirm") {
				const ok = await a.confirm("Deploy?", "Push to production?");
				ctx.ui.notify(ok ? "confirmed" : "declined", ok ? "info" : "warning");
			} else if (sub === "input") {
				const text = await a.input("Enter a name", "placeholder");
				ctx.ui.notify(text ? `typed: ${text}` : "cancelled", "info");
			} else if (sub === "widget") {
				a.setWidget("demo", ["● widget line one", "▣ widget line two"]);
				ctx.ui.notify("widget set", "info");
			} else if (sub === "status") {
				a.setStatus("demo", "hello from adapter");
				ctx.ui.notify("status set", "info");
			} else {
				ctx.ui.notify("usage: /uirpc select|confirm|input|widget|status", "warning");
			}
		},
	});

	pi.registerCommand("uirpc-off", {
		description: "Tear down the ratatui frontend bridge",
		handler: async (_args, ctx) => {
			bridge?.close();
			bridge = undefined;
			adapter = undefined;
			ctx.ui.notify("uirpc bridge closed", "info");
		},
	});
}