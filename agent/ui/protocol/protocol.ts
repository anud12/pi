/**
 * UI intent protocol: the contract between extensions (Node) and the
 * ratatui frontend (Rust). Transport is newline-delimited JSON over stdio.
 *
 * Keep in sync with frontend/src/protocol.rs.
 */

export const PROTOCOL_VERSION = 1;

/** One transcript entry rendered in the main pane. */
export interface TranscriptEntry {
	/** Stable id so later messages can replace it (streaming updates). */
	id: string;
	role: "user" | "assistant" | "tool" | "system" | "error";
	/** Plain text or markdown source; renderer decides styling. */
	text: string;
	/** Collapsed by default (tool output, thinking). */
	collapsed?: boolean;
}

/** Extension -> renderer intents. */
export type Intent =
	| { t: "hello"; version: number }
	| { t: "append"; entry: TranscriptEntry }
	| { t: "replace"; id: string; text: string }
	| { t: "clear" }
	| { t: "set_status"; text: string; kind: "info" | "warn" | "error" }
	| { t: "set_widget"; id: string; lines: string[] }
	| { t: "remove_widget"; id: string }
	| {
			t: "dialog";
			id: string;
			kind: "select" | "confirm" | "input";
			title: string;
			options?: string[];
			default_value?: string;
	  }
	| { t: "close_dialog"; id: string }
	| { t: "theme"; colors: Record<string, string> }
	| { t: "custom_open"; id: string; title: string }
	| { t: "custom_lines"; id: string; lines: string[] }
	| { t: "custom_close"; id: string }
	| { t: "set_header"; lines: string[] }
	| { t: "set_footer"; lines: string[] }
	| { t: "set_editor"; lines: string[] }
	| { t: "clear_editor" }
	| { t: "inject_key"; key: string };

/** Renderer -> extension events. */
export type Event =
	| { t: "ready" }
	| { t: "dialog_result"; id: string; value?: string; index?: number; cancelled?: boolean }
	| { t: "action"; action: "interrupt" | "exit" | "toggle_collapse" }
	| { t: "editor_submit"; text: string }
	| { t: "custom_key"; id: string; key: string }
	| { t: "custom_resize"; id: string; width: number }
	| { t: "editor_key"; key: string };

export function encode(msg: Intent | Event): string {
	return JSON.stringify(msg) + "\n";
}

export function decode(line: string): Intent | Event | undefined {
	const trimmed = line.trim();
	if (!trimmed || !trimmed.startsWith("{")) return undefined;
	try {
		return JSON.parse(trimmed) as Intent | Event;
	} catch {
		return undefined;
	}
}