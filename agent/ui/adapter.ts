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
	setHeader?(factory: unknown): void;
	setFooter?(factory: unknown): void;
	setEditorComponent?(factory: unknown): void;
}

/** Minimal structural view of a pi-tui Component used by custom(). */
export interface CustomComponent {
	render(width: number): string[];
	handleInput?(data: string): void;
	invalidate?(): void;
}

/** Parse "#rrggbb" to [r,g,b]; null when unparseable. */
function hexToRgb(hex: string): [number, number, number] | null {
	const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
	if (!m) return null;
	const n = parseInt(m[1], 16);
	return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * ANSI theme shim: maps semantic tokens to truecolor escapes using the pushed
 * palette, so custom components receive real colors instead of plain text.
 */
function makeThemeShim(palette: Record<string, string>) {
	const fgOf = (token: string): string | null => {
		const hex = palette[token];
		const rgb = hex ? hexToRgb(hex) : null;
		return rgb ? `38;2;${rgb[0]};${rgb[1]};${rgb[2]}` : null;
	};
	const bgOf = (token: string): string | null => {
		const hex = palette[token];
		const rgb = hex ? hexToRgb(hex) : null;
		return rgb ? `48;2;${rgb[0]};${rgb[1]};${rgb[2]}` : null;
	};
	return {
		fg: (token: string, s: string) => {
			const c = fgOf(token);
			return c ? `\x1b[${c}m${s}\x1b[0m` : s;
		},
		bg: (token: string, s: string) => {
			const c = bgOf(token);
			return c ? `\x1b[${c}m${s}\x1b[0m` : s;
		},
		style: (opts: { fg?: string; bg?: string; bold?: boolean }, s: string) => {
			let out = s;
			const f = opts.fg ? fgOf(opts.fg) : null;
			const b = opts.bg ? bgOf(opts.bg) : null;
			const codes = [f, b, opts.bold ? "1" : null].filter(Boolean);
			return codes.length ? `\x1b[${codes.join(";")}m${out}\x1b[0m` : out;
		},
		colors: palette,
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
	private palette: Record<string, string> = {};
	private editorComp: CustomComponent | undefined;
	private editorUnsub: () => void = () => {};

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
			const theme = makeThemeShim(this.palette);
			const keybindings = { matches: () => false };
			const comp = factory(tui, theme, keybindings, finish);
			this.bridge.send({ t: "custom_open", id, title: "custom" });
			let width = 80;
			const push = () => {
				try {
					const lines = comp.render(width) ?? [];
					this.bridge.send({ t: "custom_lines", id, lines });
				} catch {
					/* component render failure: keep last frame */
				}
			};
			unsub = this.bridge.onEvent((ev) => {
				if (ev.id !== id) return;
				if (ev.t === "custom_resize") {
					width = ev.width;
					push();
				} else if (ev.t === "custom_key") {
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

	/** Drive a display-only component factory and push its lines to a region. */
	private driveRegion(
		factory: (tui: unknown, theme: unknown, keybindings: unknown) => CustomComponent,
		send: (lines: string[]) => void,
	): void {
		const theme = makeThemeShim(this.palette);
		const comp = factory({ requestRender: () => {} }, theme, { matches: () => false });
		const push = () => {
			try {
				send(comp.render(80) ?? []);
			} catch {
				/* keep last frame */
			}
		};
		push();
	}

	setHeader(factory: unknown): void {
		if (!this.active) return this.host.setHeader?.(factory);
		this.driveRegion(factory as never, (lines) => this.bridge.send({ t: "set_header", lines }));
	}

	setFooter(factory: unknown): void {
		if (!this.active) return this.host.setFooter?.(factory);
		this.driveRegion(factory as never, (lines) => this.bridge.send({ t: "set_footer", lines }));
	}

	/**
	 * setEditorComponent: hand the editor region to a custom component. Keys are
	 * forwarded as editor_key; render() output replaces the default prompt line.
	 * Pass undefined to restore the built-in editor.
	 */
	setEditorComponent(factory?: unknown): void {
		if (!this.active) return this.host.setEditorComponent?.(factory);
		this.editorUnsub();
		this.editorUnsub = () => {};
		this.editorComp = undefined;
		if (factory === undefined) {
			this.bridge.send({ t: "clear_editor" });
			return;
		}
		const theme = makeThemeShim(this.palette);
		const comp = factory({ requestRender: () => {} }, theme, { matches: () => false }) as CustomComponent;
		this.editorComp = comp;
		const push = () => {
			try {
				this.bridge.send({ t: "set_editor", lines: comp.render(80) ?? [] });
			} catch {
				/* keep last frame */
			}
		};
		this.editorUnsub = this.bridge.onEvent((ev) => {
			if (ev.t === "editor_key") {
				try {
					comp.handleInput?.(keyToInput(ev.key));
				} catch {
					/* ignore */
				}
				push();
			}
		});
		push();
	}

	/** Push a semantic theme palette to the frontend and retain it for custom(). */
	setTheme(colors: Record<string, string>): void {
		this.palette = { ...this.palette, ...colors };
		if (this.active) this.bridge.setTheme(colors);
	}

	/** Subscribe to renderer events (editor_submit, actions). */
	onEvent(handler: (ev: import("./protocol/protocol.ts").Event) => void): () => void {
		return this.bridge.onEvent(handler);
	}
}