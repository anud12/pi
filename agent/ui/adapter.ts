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

/** Minimal structural view of a pi-tui Component used by custom(). */
export interface CustomComponent {
	render(width: number): string[];
	handleInput?(data: string): void;
	invalidate?(): void;
}

/** A theme shim whose helpers return plain (unstyled) strings. */
function makeThemeShim() {
	const id = (s: string) => s;
	return {
		fg: (_c: string, s: string) => id(s),
		bg: (_c: string, s: string) => id(s),
		style: (_s: unknown, txt: string) => id(txt),
		colors: {},
	};
}

/** Map a frontend key name to a terminal input string for handleInput(). */
function keyToInput(key: string): string {
	if (key.startsWith("char:")) return key.slice(5);
	const map: Record<string, string> = {
		up: "\x1b[A",
		down: "\x1b[B",
		right: "\x1b[C",
		left: "\x1b[D",
		enter: "\r",
		esc: "\x1b",
		tab: "\t",
		backspace: "\x7f",
		delete: "\x1b[3~",
		home: "\x1b[H",
		end: "\x1b[F",
		pageUp: "\x1b[5~",
		pageDown: "\x1b[6~",
	};
	return map[key] ?? key;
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

	/**
	 * custom(): open a frontend-owned screen and drive the TS component through
	 * a shim. The component's render() output is pushed as custom_lines and its
	 * handleInput() receives forwarded keys. Resolves when the component calls done().
	 */
	async custom<T>(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (r: T) => void) => CustomComponent): Promise<T> {
		if (!this.active) return this.host.custom<T>(factory as never);
		const id = `c${this.seq++}`;
		return new Promise<T>((resolve) => {
			let settled = false;
			let unsub: () => void = () => {};
			const finish = (r: T) => {
				if (settled) return;
				settled = true;
				unsub();
				this.bridge.send({ t: "custom_close", id });
				resolve(r);
			};
			const tui = { requestRender: () => {} };
			const theme = makeThemeShim();
			const keybindings = { matches: () => false };
			const comp = factory(tui, theme, keybindings, finish);
			this.bridge.send({ t: "custom_open", id, title: "custom" });
			const width = 80;
			const push = () => {
				try {
					const lines = comp.render(width) ?? [];
					this.bridge.send({ t: "custom_lines", id, lines });
				} catch {
					/* component render failure: keep last frame */
				}
			};
			unsub = this.bridge.onEvent((ev) => {
				if (ev.t === "custom_key" && ev.id === id) {
					try {
						comp.handleInput?.(keyToInput(ev.key));
					} catch {
						/* ignore */
					}
					push();
				}
			});
			push();
		});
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