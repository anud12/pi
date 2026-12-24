/**
 * UiBridge: Node side of the UI intent protocol.
 * Spawns the ratatui frontend and translates high-level UI calls into intents.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { PROTOCOL_VERSION, encode, decode, type Event, type TranscriptEntry } from "./protocol/protocol.ts";

export interface BridgeOptions {
	/** Path to the pi-ui binary. */
	binary: string;
}

export class UiBridge {
	private proc: ChildProcessWithoutNullStreams;
	private seq = 0;
	private pending = new Map<string, (ev: Event) => void>();
	readonly events: Event[] = [];
	private handlers: ((ev: Event) => void)[] = [];

	constructor(opts: BridgeOptions) {
		this.proc = spawn(opts.binary, [], { stdio: ["pipe", "inherit", "pipe"] });
		// Events arrive on stderr; stdout belongs to the renderer.
		const rl = createInterface({ input: this.proc.stderr! });
		rl.on("line", (line) => {
			const ev = decode(line) as Event | undefined;
			if (!ev || !("t" in ev)) return;
			this.events.push(ev);
			if (ev.t === "dialog_result") {
				const resolve = this.pending.get(ev.id);
				if (resolve) {
					this.pending.delete(ev.id);
					resolve(ev);
				}
			}
			for (const h of this.handlers) h(ev);
		});
		this.proc.stdin.write(encode({ t: "hello", version: PROTOCOL_VERSION }));
	}

	send(intent: Parameters<typeof encode>[0]): void {
		this.proc.stdin.write(encode(intent));
	}

	append(role: TranscriptEntry["role"], text: string, id?: string): void {
		this.send({ t: "append", entry: { id: id ?? `e${this.seq++}`, role, text } });
	}

	replace(id: string, text: string): void {
		this.send({ t: "replace", id, text });
	}

	setStatus(text: string, kind: "info" | "warn" | "error" = "info"): void {
		this.send({ t: "set_status", text, kind });
	}

	setWidget(id: string, lines: string[]): void {
		this.send({ t: "set_widget", id, lines });
	}

	/** Push a semantic theme palette (token -> hex color). */
	setTheme(colors: Record<string, string>): void {
		this.send({ t: "theme", colors });
	}

	/** Opens a dialog and resolves with the renderer's result event. */
	dialog(kind: "select" | "confirm" | "input", title: string, options?: string[], defaultValue?: string): Promise<Event & { t: "dialog_result" }> {
		const id = `d${this.seq++}`;
		this.send({ t: "dialog", id, kind, title, options, default_value: defaultValue });
		return new Promise((resolve) => this.pending.set(id, resolve));
	}

	async select(title: string, options: string[]): Promise<string | undefined> {
		const ev = await this.dialog("select", title, options);
		return ev.cancelled ? undefined : ev.value;
	}

	/** Subscribe to all renderer events (actions, editor_submit, ...). */
	onEvent(handler: (ev: Event) => void): () => void {
		this.handlers.push(handler);
		return () => {
			this.handlers = this.handlers.filter((h) => h !== handler);
		};
	}

	close(): void {
		this.proc.stdin.end();
		this.proc.kill();
	}
}