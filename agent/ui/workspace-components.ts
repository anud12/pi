/** Execute pi-tui components in Node; exchange cell styles, never raw terminal escapes. */
import type { Wire, WorkspaceLink } from "./workspace-link.ts";

export interface Component {
	render(width: number): readonly string[];
	invalidate?(): void;
	dispose?(): void;
	focused?: boolean;
	wantsKeyRelease?: boolean;
	handleInput?(data: string): void;
	handleMouse?(data: object): { render?: boolean } | undefined;
}
export interface EditorComponent extends Component {
	getText(): string;
	getExpandedText?(): string;
	setText(text: string): void;
	onSubmit?: (text: string) => void;
	onChange?: (text: string) => void;
	onEscape?: () => void;
	onCtrlD?: () => void;
	onExtensionShortcut?: (data: string) => boolean;
	addToHistory?: (text: string) => void;
	setAutocompleteProvider?: (provider: unknown) => void;
}
interface Size { width: number; height: number }
interface Bounds extends Size { col: number; row: number }
type SizeValue = number | `${number}%`;
interface OverlayOptions {
	width?: SizeValue; minWidth?: number; maxHeight?: SizeValue;
	anchor?: string; row?: SizeValue; col?: SizeValue;
	offsetX?: number; offsetY?: number;
	nonCapturing?: boolean; visible?: (width: number, height: number) => boolean;
}
export interface OverlayHandle {
	hide(): void; setHidden(hidden: boolean): void; isHidden(): boolean;
	focus(): void; unfocus(): void; isFocused(): boolean;
	getBounds(): Bounds | undefined;
}
export interface CustomOptions {
	overlay?: boolean; overlayOptions?: OverlayOptions | (() => OverlayOptions);
	onHandle?: (handle: OverlayHandle) => void;
	blocked?: { kind: string; message: string };
}
export interface Input {
	key?: string; character?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean; super?: boolean;
	kind?: "press" | "repeat" | "release"; paste?: string; mouse?: string; row?: number; col?: number;
}
interface Span { text: string; fg?: string; bg?: string; bold?: boolean; italic?: boolean; underline?: boolean; reverse?: boolean }
const CONTROL = /[\x00-\x1f\x7f-\x9f]/g;
const ESCAPE = /\x1b\[([0-9;:]*)m|\x1b[\]P_^X][^\x07\x1b]*(?:\x07|\x1b\\|$)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b./g;
export function componentFrame(lines: readonly string[], visibleWidth: (s: string) => number) {
	let cursor: [number, number] | undefined;
	const rows = lines.map((line, row) => {
		let attrs: Omit<Span, "text"> = {};
		const spans: Span[] = [];
		let offset = 0;
		let column = 0;
		function append(raw: string) {
			const text = raw.replace(CONTROL, "");
			if (text) { spans.push({ ...attrs, text }); column += visibleWidth(text); }
		}
		const groups = line.matchAll(ESCAPE);
		for (const match of groups) {
			append(line.slice(offset, match.index));
			offset = match.index! + match[0].length;
			if (match[0] === "\x1b_pi:c\x07") cursor = [row, column];
			if (match[1] === undefined) continue;
			const values = match[1].replace(/:2::/g, ":2:").split(/[;:]/).map(Number);
			for (let i = 0; i < values.length; i++) {
				const n = values[i]!;
				if (n === 0) attrs = {};
				else if (n === 1 || n === 22) attrs.bold = n === 1;
				else if (n === 3 || n === 23) attrs.italic = n === 3;
				else if (n === 4 || n === 24) attrs.underline = n === 4;
				else if (n === 7 || n === 27) attrs.reverse = n === 7;
				else if (n >= 30 && n <= 37) attrs.fg = `${n - 30}`;
				else if (n >= 90 && n <= 97) attrs.fg = `${n - 82}`;
				else if (n >= 40 && n <= 47) attrs.bg = `${n - 40}`;
				else if (n >= 100 && n <= 107) attrs.bg = `${n - 92}`;
				else if (n === 39) delete attrs.fg;
				else if (n === 49) delete attrs.bg;
				else if (n === 38 || n === 48) {
					const dest = n === 38 ? "fg" : "bg";
					const mode = values[++i];
					const byte = (value: number | undefined) => Number.isInteger(value) && value! >= 0 && value! <= 255;
					if (mode === 5 && byte(values[i+1])) attrs[dest] = `${values[++i]}`;
					else if (mode === 2 && values.slice(i+1, i+4).length === 3 && values.slice(i+1, i+4).every(byte)) {
						attrs[dest] = `#${values.slice(i+1, i+4).map(n => n.toString(16).padStart(2,"0")).join("")}`;
						i += 3;
					}
				}
			}
		}
		append(line.slice(offset));
		return spans;
	});
	return { rows, cursor };
}

const BUTTONS: Record<string, string> = { Left: "left", Middle: "middle", Right: "right" };
export function nativeKey(data: Input): string | undefined {
	if (data.paste !== undefined) return `\x1b[200~${data.paste}\x1b[201~`;
	const key = data.key;
	if (!key) return undefined;
	const modifiers = 1 + Number(Boolean(data.shift)) + 2 * Number(Boolean(data.alt)) + 4 * Number(Boolean(data.ctrl)) + 8 * Number(Boolean(data.super));
	const event = data.kind === "release" ? 3 : data.kind === "repeat" ? 2 : 1;
	const letters: Record<string,string> = { up: "A", down: "B", right: "C", left: "D", home: "H", end: "F" };
	const special: Record<string, string> = { enter: "\r", tab: "\t", escape: "\x1b", backspace: "\x7f" };
	const tilde: Record<string, number> = { insert: 2, delete: 3, pageup: 5, pagedown: 6, f5: 15, f6: 17, f7: 18, f8: 19, f9: 20, f10: 21, f11: 23, f12: 24 };
	if (key === "tab" && data.shift && modifiers === 2 && data.kind !== "release") return "\x1b[Z";
	if (letters[key]) return modifiers === 1 && event === 1 ? `\x1b[${letters[key]}` : `\x1b[1;${modifiers}:${event}${letters[key]}`;
	if (tilde[key]) return modifiers === 1 && event === 1 ? `\x1b[${tilde[key]}~` : `\x1b[${tilde[key]};${modifiers}:${event}~`;
	if (/^f[1-4]$/.test(key)) return `\x1b[1;${modifiers}:${event}${"PQRS"[Number(key[1])-1]}`;
	const raw = data.character ? key : special[key];
	if (raw === undefined) return undefined;
	if (event !== 3 && !data.ctrl && !data.alt && !data.super && (data.character || modifiers === 1)) return raw;
	const point = data.character ? (key.toLowerCase().codePointAt(0) ?? key.codePointAt(0)) : raw.codePointAt(0);
	return `\x1b[${point};${modifiers}:${event}u`;
}

interface Mounted {
	id: string; slot: string; title: string; component?: Component;
	options: CustomOptions; hidden: boolean; unfocused?: boolean; bounds?: Bounds;
	finish?: () => void;
}
export class Components {
	private link: WorkspaceLink;
	private widthOf: (text: string) => number;
	private report: (error: unknown) => void;
	private size: Size = { width: 100, height: 36 };
	private mounts = new Map<string, Mounted>();
	private pending = new Set<string>();
	private immediate?: NodeJS.Immediate;
	private sequence = 0;
	private focus?: string;
	private listeners = new Set<(data: string) => { consume?: boolean; data?: string } | undefined>();
	constructor(link: WorkspaceLink, widthOf: (text: string) => number, report: (error: unknown) => void) {
		this.link = link; this.widthOf = widthOf; this.report = report;
	}
	listen(handler: (data: string) => { consume?: boolean; data?: string } | undefined) { this.listeners.add(handler); return () => this.listeners.delete(handler); }
	filter(data: string) {
		for (const listener of this.listeners) {
			const result = listener(data);
			if (result?.consume) return undefined;
			if (result?.data !== undefined) data = result.data;
		}
		return data;
	}
	private queue(id: string) {
		if (!this.mounts.has(id)) return;
		this.pending.add(id);
		if (this.immediate) return;
		this.immediate = setImmediate(() => {
			this.immediate = undefined;
			const ready = [...this.pending]; this.pending.clear();
			for (const id of ready) this.render(id);
		});
	}
	invalidate() { for (const m of this.mounts.values()) { m.component?.invalidate?.(); this.queue(m.id); } }
	private render(id: string) {
		const m = this.mounts.get(id);
		if (!m?.component) return;
		try {
			const overlay = typeof m.options.overlayOptions === "function" ? m.options.overlayOptions() : m.options.overlayOptions;
			const cells = (value: SizeValue | undefined, total: number) => {
				const result = typeof value === "number" ? value : value === undefined ? NaN : total * parseFloat(value) / 100;
				return Number.isFinite(result) ? Math.min(65535, Math.max(0, Math.round(result))) : undefined;
			};
			const width = overlay?.width !== undefined || overlay?.minWidth !== undefined ? Math.max(cells(overlay.width, this.size.width) ?? Math.floor(this.size.width * 4 / 5), overlay.minWidth ?? 0) : undefined;
			const hidden = m.hidden || (overlay?.visible !== undefined && !overlay.visible(this.size.width, this.size.height));
			const frame = componentFrame(m.component.render(Math.max(1, m.bounds?.width ?? (m.options.overlay ? (width ?? Math.floor(this.size.width * 4 / 5)) - 2 : this.size.width - 2))), this.widthOf);
			const heightCap = cells(overlay?.maxHeight, this.size.height);
			this.link.send({ type: "surface", surface: {
				id, title: m.title, slot: m.slot, float: m.options.overlay ?? false, hidden,
				passive: m.unfocused ?? Boolean(overlay?.nonCapturing), width,
				height: heightCap === undefined ? undefined : Math.min(heightCap, Math.max(3, frame.rows.length + 2)),
				anchor: overlay?.anchor, offset_x: overlay?.offsetX, offset_y: overlay?.offsetY,
				x: cells(overlay?.col, this.size.width), y: cells(overlay?.row, this.size.height), ...frame,
			} });
		} catch (error) { this.report(error); }
	}
	private tui(id: string) {
		const self = this;
		return {
			mode: "fullscreen", requestRender: () => self.queue(id),
			terminal: { get columns() { return self.size.width; }, get rows() { return self.size.height; } },
			getShowHardwareCursor: () => true,
			addInputListener: (handler: Parameters<Components["listen"]>[0]) => self.listen(handler),
		};
	}
	private handle(m: Mounted): OverlayHandle {
		return {
			hide: () => m.finish ? m.finish() : this.remove(m.id),
			setHidden: (hidden) => { m.hidden = hidden; this.queue(m.id); },
			isHidden: () => m.hidden,
			focus: () => { m.unfocused = false; this.render(m.id); this.link.send({ type: "raise", id: m.id }); },
			unfocus: () => { m.unfocused = true; this.render(m.id); this.link.send({ type: "blur", id: m.id }); },
			isFocused: () => this.focus === m.id,
			getBounds: () => m.bounds,
		};
	}
	set(id: string, slot: string, make?: (tui: ReturnType<Components["tui"]>) => Component) {
		this.remove(id);
		if (!make) return;
		const mount: Mounted = { id, slot, title: id, options: {}, hidden: false };
		this.mounts.set(id, mount);
		try { mount.component = make(this.tui(id)); this.queue(id); return mount.component; }
		catch (error) { this.remove(id); this.report(error); }
	}
	custom<T>(make: (tui: ReturnType<Components["tui"]>, done: (value: T) => void) => Component | Promise<Component>, options: CustomOptions = {}) {
		return this.interact("custom", options.blocked?.message ?? "Extension", make, options);
	}
	picker<T>(title: string, make: (tui: ReturnType<Components["tui"]>, done: (value?: T) => void) => Component) {
		return this.interact<T>("picker", title, make, { overlay: true, overlayOptions: { width: "95%", maxHeight: "100%" } });
	}
	private interact<T>(slot: "custom" | "picker", title: string, make: (tui: ReturnType<Components["tui"]>, done: (value?: T) => void) => Component | Promise<Component>, options: CustomOptions) {
		const id = `${slot}-${++this.sequence}`;
		return new Promise<T | undefined>((resolve, reject) => {
			let settled = false;
			const done = (result?: T) => { if (!settled) { settled = true; this.remove(id); resolve(result); } };
			const mount: Mounted = { id, slot, title, options, hidden: false, finish: done };
			this.mounts.set(id, mount);
			void Promise.resolve().then(() => !settled ? make(this.tui(id), done) : undefined).then((component) => {
				if (settled) { component?.dispose?.(); return; }
				mount.component = component; this.queue(id);
				if (options.overlay) options.onHandle?.(this.handle(mount));
			}).catch((error) => { if (!settled) { settled = true; this.remove(id); reject(error); } else this.report(error); });
		});
	}
	remove(id: string) {
		const m = this.mounts.get(id);
		if (!m) return;
		this.mounts.delete(id); this.pending.delete(id);
		this.link.send({ type: "remove_surface", id });
		try { m.component?.dispose?.(); } catch (error) { this.report(error); }
	}
	resetEntries() {
		for (const m of [...this.mounts.values()]) if (m.slot === "entry") this.remove(m.id);
	}
	reset() {
		for (const m of [...this.mounts.values()]) { if (m.finish) m.finish(); else this.remove(m.id); }
		this.listeners.clear();
		if (this.immediate) clearImmediate(this.immediate);
		this.immediate = undefined;
	}
	handleEvent(event: Wire) {
		const id = typeof event.id === "string" ? event.id : undefined;
		const m = id && this.mounts.get(id);
		if (event.type === "size") { this.size = { width: Number(event.width), height: Number(event.height) }; this.invalidate(); }
		if (event.type === "bounds" && m) {
			m.bounds = { col: Number(event.col), row: Number(event.row), width: Number(event.width), height: Number(event.height) };
			m.component?.invalidate?.(); this.queue(m.id);
		}
		if (event.type === "focus") {
			this.focus = id;
			for (const mount of this.mounts.values()) {
				if (mount.component && "focused" in mount.component) { mount.component.focused = mount.id === id; this.queue(mount.id); }
			}
		}
		if (event.type === "component_input" && m && m.component) {
			const data = event.data as Input;
			if (!data) return;
			if (data.mouse && m.bounds) {
				const [kind, button] = data.mouse.split(/[()]/);
				const type = kind === "Down" ? "press" : kind === "Up" ? "release" : kind === "Drag" ? "drag" : kind === "Moved" ? "move" : "wheel";
				const x = data.col ?? 0, y = data.row ?? 0;
				const result = m.component.handleMouse?.({ type, button: BUTTONS[button ?? ""] ?? "none", x, y, screenX: m.bounds.col + x, screenY: m.bounds.row + y, width: m.bounds.width, height: m.bounds.height, ctrl: Boolean(data.ctrl), alt: Boolean(data.alt), shift: Boolean(data.shift), wheelDelta: type === "wheel" ? (kind === "ScrollUp" ? -3 : 3) : undefined });
				if (result?.render ?? (type !== "move" && type !== "release")) this.queue(m.id);
			} else if (data.kind !== "release" || m.component.wantsKeyRelease) {
				const raw = nativeKey(data);
				const filtered = raw === undefined ? undefined : this.filter(raw);
				if (filtered !== undefined) { m.component.handleInput?.(filtered); this.queue(m.id); }
			}
		}
	}
}
