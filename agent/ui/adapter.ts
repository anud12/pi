/**
 * Extension adapter: wraps a host ExtensionUIContext so extension UI calls are
 * expressed as UI-intent RPC messages to the ratatui frontend.
 *
 * Methods that are pure data (select/confirm/input/notify/setStatus/setWidget)
 * map directly. Component-factory methods (custom/editor/header/footer) fall
 * back to the host implementation when no bridge is attached, and to a dialog
 * approximation when one is.
 */
import type { UiBridge } from "./bridge.ts";

/** Minimal structural view of the host ui context we adapt. */
export interface HostUI {
	select(title: string, options: string[], opts?: { signal?: AbortSignal; timeout?: number }): Promise<string | undefined>;
	confirm(title: string, message: string, opts?: { signal?: AbortSignal; timeout?: number }): Promise<boolean>;
	input(title: string, placeholder?: string, opts?: { signal?: AbortSignal; timeout?: number }): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setStatus(key: string, text: string | undefined): void;
	setWidget(key: string, content: unknown, options?: { placement?: string }): void;
	editor(title: string, prefill?: string): Promise<string | undefined>;
	custom<T>(factory: unknown): Promise<T>;
}

const KIND_MAP: Record<string, "info" | "warn" | "error"> = {
	info: "info",
	warning: "warn",
	error: "error",
};

export class UiAdapter {
	private statuses = new Map<string, string>();
	private bridge: UiBridge;
	private host: HostUI;

	constructor(bridge: UiBridge, host: HostUI) {
		this.bridge = bridge;
		this.host = host;
	}

	/** True when the frontend can render our intents. */
	get active(): boolean {
		return this.bridge !== null;
	}

	async select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined> {
		if (!this.active) return this.host.select(title, options, opts);
		return this.bridge.select(title, options);
	}

	async confirm(title: string, message: string, _opts?: { signal?: AbortSignal }): Promise<boolean> {
		if (!this.active) return this.host.confirm(title, message, _opts);
		const ev = await this.bridge.dialog("confirm", `${title}\n${message}`);
		return !ev.cancelled && ev.value === "y";
	}

	async input(title: string, placeholder?: string, _opts?: { signal?: AbortSignal }): Promise<string | undefined> {
		if (!this.active) return this.host.input(title, placeholder, _opts);
		const ev = await this.bridge.dialog("input", title, undefined, placeholder ?? "");
		return ev.cancelled ? undefined : ev.value;
	}

	async editor(title: string, prefill?: string): Promise<string | undefined> {
		if (!this.active) return this.host.editor(title, prefill);
		// Frontend has no multi-line editor yet; fall back to single-line input.
		const ev = await this.bridge.dialog("input", title, undefined, prefill ?? "");
		return ev.cancelled ? undefined : ev.value;
	}

	notify(message: string, type: "info" | "warning" | "error" = "info"): void {
		if (!this.active) return this.host.notify(message, type);
		this.bridge.setStatus(message, KIND_MAP[type] ?? "info");
	}

	setStatus(key: string, text: string | undefined): void {
		if (text === undefined) this.statuses.delete(key);
		else this.statuses.set(key, text);
		if (!this.active) return this.host.setStatus(key, text);
		// Render the merged status line; last writer wins for now.
		const merged = [...this.statuses.values()].join(" · ");
		this.bridge.setStatus(merged, "info");
	}

	setWidget(key: string, content: unknown, _options?: { placement?: string }): void {
		if (!this.active) return this.host.setWidget(key, content, _options);
		if (content === undefined) {
			this.bridge.send({ t: "remove_widget", id: key });
			return;
		}
		const lines = Array.isArray(content) ? (content as string[]) : [String(content)];
		this.bridge.setWidget(key, lines);
	}

	/** custom() needs a component the host renders; delegate to host. */
	async custom<T>(factory: unknown): Promise<T> {
		return this.host.custom<T>(factory);
	}

	/** Push a semantic theme palette to the frontend. */
	setTheme(colors: Record<string, string>): void {
		if (this.active) this.bridge.setTheme(colors);
	}

	/** Subscribe to renderer events (editor_submit, actions). */
	onEvent(handler: (ev: import("./protocol/protocol.ts").Event) => void): () => void {
		return this.bridge.onEvent(handler);
	}
}