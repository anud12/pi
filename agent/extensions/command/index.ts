/**
 * command — shell-free command execution for Pi.
 *
 * Runs programs like a Dockerfile CMD (exec form): no shell, so no
 * pipes-as-string, redirects, &&, globs, or $(). Pipelines are structured
 * steps wired together via stdio.
 *
 * Gating lives in the subagent extension's permissions engine: every step is
 * checked as a {kind: command, tool: "command"} rule (default deny), with the
 * rule's `path` matched against the call's cwd. This tool only adds structural
 * limits (step/arg counts, timeout) and the no-shell execution itself.
 */

import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_STEPS = 4;
const MAX_ARGS = 8;
const MAX_OUTPUT = 32_768;
const MAX_RESULT_LINES = 12;
const DETAIL_OUTPUT = 8192;
/** Live output updates are emitted at most this often (plus a final flush). */
const EMIT_INTERVAL_MS = 100;
/** Per-stream accumulation cap; later bytes are dropped. */
const MAX_ACCUMULATE = 4 * 1024 * 1024;

const truncate = (s: string, max = MAX_OUTPUT): string =>
	s.length > max ? `${s.slice(0, max)}\n... [truncated ${s.length - max} chars]` : s;

function render(steps: Array<{ command: string; args: string[] }>): string {
	return steps
		.map((s) => [s.command, ...s.args].filter((a) => a !== "").join(" "))
		.join("  |  ");
}

/** Accumulated output of the running call; mutated live so updates can stream. */
interface StreamState {
	stdout: string;
	stderr: string;
	code: number | null;
	killed: boolean;
	error?: string;
}

/** Append output chunk to the state, honoring the per-stream cap. */
function appendChunk(state: StreamState, which: "stdout" | "stderr", text: string): void {
	if (state[which].length >= MAX_ACCUMULATE) return;
	state[which] += text;
}

/** Live partial result shown while the command runs. */
function renderPartial(
	steps: Array<{ command: string; args: string[] }>,
	dir: string,
	state: StreamState,
): string {
	const parts: string[] = [`$ ${render(steps)}`, `(cwd: ${dir})`, ""];
	parts.push(state.stdout.trim() ? truncate(state.stdout) : state.code === null ? "(running...)" : "(no stdout)");
	const errs = state.stderr.split("\n").filter((l) => l !== "");
	if (errs.length > 0) parts.push("", truncate(errs.join("\n")));
	parts.push("", state.code !== null ? `[exit code: ${state.code}${state.killed ? ", killed" : ""}]` : "(running...)");
	return parts.join("\n");
}

/** Single step: spawn it and stream output into the shared state. */
function runSingle(
	step: { command: string; args: string[] },
	dir: string,
	signal: AbortSignal | undefined,
	timeout: number | undefined,
	state: StreamState,
	onData: (which: "stdout" | "stderr", text: string) => void,
): Promise<void> {
	return new Promise((res) => {
		const proc = spawn(step.command, step.args, { cwd: dir });
		let killed = false;
		const kill = () => {
			if (!killed) {
				killed = true;
				proc.kill();
			}
		};
		const timer = timeout !== undefined ? setTimeout(kill, timeout) : undefined;
		const onAbort = () => kill();
		signal?.addEventListener("abort", onAbort);
		proc.stdout!.on("data", (d) => {
			onData("stdout", d.toString());
		});
		proc.stderr!.on("data", (d) => {
			onData("stderr", d.toString());
		});
		proc.on("error", (err) => {
			state.error = err.message;
		});
		proc.on("close", (code) => {
			if (timer !== undefined) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			state.code = code;
			state.killed = killed;
			res();
		});
	});
}

/** Multi-step pipeline: spawn each program, chain stdout -> next stdin. */
function runPipeline(
	steps: Array<{ command: string; args: string[] }>,
	dir: string,
	signal: AbortSignal | undefined,
	timeout: number | undefined,
	state: StreamState,
	onData: (which: "stdout" | "stderr", text: string) => void,
): Promise<void> {
	const procs = steps.map((s) => spawn(s.command, s.args, { cwd: dir }));
	for (let i = 0; i < procs.length - 1; i++) {
		procs[i].stdout.pipe(procs[i + 1].stdin!);
		procs[i + 1].stdin!.on("error", () => {}); // downstream exited early
	}

	let killed = false;
	const killAll = () => {
		if (!killed) {
			killed = true;
			for (const p of procs) p.kill();
		}
	};
	const timer = timeout !== undefined ? setTimeout(killAll, timeout) : undefined;
	const onAbort = () => killAll();
	signal?.addEventListener("abort", onAbort);

	return new Promise<void>((res) => {
		let done = 0;
		const lastCode = { value: null as number | null };
		procs.forEach((p, index) => {
			p.stdout!.on("data", (d) => {
				onData("stdout", d.toString());
			});
			p.stderr!.on("data", (d) => {
				onData("stderr", d.toString());
			});
			p.on("error", (err) => {
				state.error = err.message;
			});
			p.on("close", (code) => {
				if (index === procs.length - 1) lastCode.value = code;
				if (++done === procs.length) {
					if (timer !== undefined) clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					state.killed = killed;
					res();
				}
				state.code = lastCode.value;
			});
		});
	});
}

const stepSchema = Type.Object({
	command: Type.String({ description: "Program to execute (checked against permission rules; no shell parsing)" }),
	args: Type.Array(Type.String({ description: "A single argument, passed as-is (no quoting needed)" })),
});

const paramsSchema = Type.Object({
	command: Type.Optional(
		Type.String({
			description: "Single-command form: program to execute. Mutually exclusive with steps.",
		}),
	),
	args: Type.Optional(
		Type.Array(Type.String({ description: "Arguments for command, passed as-is." })),
	),
	steps: Type.Optional(
		Type.Array(
			stepSchema,
			{ description: "Pipeline form: step[i+1]'s stdin is step[i]'s stdout. Mutually exclusive with command." },
		),
	),
	cwd: Type.String({
		description: "Folder to run in (REQUIRED). Relative paths resolve against the session cwd.",
	}),
	timeout_ms: Type.Optional(
		Type.Number({
			description: "Kill the command after this many milliseconds. Omit for no timeout (runs until completion).",
		}),
	),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "command",
		label: "Command",
		description:
			"Run a program (or pipeline of programs) WITHOUT a shell, like a Dockerfile CMD in exec form. " +
			"Prefer this over bash. Single command: {command: \"git\", args: [\"status\"], cwd: \"src\"}. " +
			"Pipeline: {steps: [{command: \"rg\", args: [\"TODO\", \"src\"]}, {command: \"head\", args: [\"-n\", \"20\"]}], cwd: \".\"}. " +
			"No shell features: no pipes-as-string, redirects, &&, globs, or $(). " +
			"cwd is required. Each step is checked against permission rules ({kind: command, tool: \"command\"}); " +
			"unlisted commands are denied. Optional timeout_ms (milliseconds) kills the call; by default it runs " +
			"until completion. Output streams live while the command runs.",
		promptSnippet:
			"Run programs without a shell (Dockerfile CMD exec form); pipelines via steps[]",
		promptGuidelines: [
			"Use command instead of bash for listing, searching, git status, and other simple operations — it runs one program without a shell and is checked by permission rules.",
			"Use command with steps=[...] when the output of one program should feed another, instead of a shell pipe.",
		],
		parameters: paramsSchema,

		// Accept both shapes from the model; normalize the flat form into a single step.
		prepareArguments(args) {
			const a = (args ?? {}) as { command?: unknown; args?: unknown; steps?: unknown; cwd?: unknown };
			if (a.steps === undefined && typeof a.command === "string") {
				return {
					steps: [{ command: a.command, args: Array.isArray(a.args) ? a.args : [] }],
					cwd: a.cwd,
				};
		}
			return args as never;
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Cancelled" }], details: {} };
			}

			const steps = params.steps ?? [{ command: params.command ?? "", args: params.args ?? [] }];
			if (steps.length === 0) throw new Error("command: at least one step is required");
			if (steps.length > MAX_STEPS) {
				throw new Error(`command: ${steps.length} steps exceeds the limit (${MAX_STEPS})`);
			}
			const dir = resolve(ctx.cwd, params.cwd);
			const timeout = typeof params.timeout_ms === "number" && params.timeout_ms > 0 ? params.timeout_ms : undefined;
			for (const step of steps) {
				if (step.args.length > MAX_ARGS) {
					throw new Error(`command: '${step.command}' got ${step.args.length} args, max is ${MAX_ARGS}`);
				}
			}

			// Live output: append chunks to the shared state and push partial
			// results through onUpdate (throttled) so the UI streams the output.
			const state: StreamState = { stdout: "", stderr: "", code: null, killed: false };
			let lastEmit = 0;
			const emit = (force = false) => {
				if (!onUpdate) return;
				const now = Date.now();
				if (!force && now - lastEmit < EMIT_INTERVAL_MS) return;
				lastEmit = now;
				onUpdate({
					content: [{ type: "text", text: renderPartial(steps, dir, state) }],
					details: {
						steps,
						cwd: dir,
						code: state.code,
						killed: state.killed,
						stdout: state.stdout.slice(0, DETAIL_OUTPUT),
						stderr: state.stderr.slice(0, DETAIL_OUTPUT),
					},
				});
			};
			const onData = (which: "stdout" | "stderr", text: string) => {
				appendChunk(state, which, text);
				emit();
			};

			if (steps.length === 1) {
				await runSingle(steps[0], dir, signal, timeout, state, onData);
			} else {
				await runPipeline(steps, dir, signal, timeout, state, onData);
			}
			emit(true);

			const stdout = state.stdout;
			const stderr = [state.error && `spawn error: ${state.error}`, state.stderr].filter(Boolean).join("\n");
			const parts: string[] = [`$ ${render(steps)}`, `(cwd: ${dir})`, ""];
			parts.push(stdout.trim() ? truncate(stdout) : "(no stdout)");
			const errs = stderr.split("\n").filter(Boolean);
			if (errs.length > 0) parts.push("", truncate(errs.join("\n")));
			parts.push("", `[exit code: ${state.code ?? "n/a"}${state.killed ? ", killed (timeout/abort)" : ""}]`);

			const failed = state.killed || state.error !== undefined || (state.code !== null && state.code !== 0);
			return {
				content: [{ type: "text", text: parts.join("\n") }],
				details: {
					steps,
					cwd: dir,
					code: state.code,
					killed: state.killed,
					stdout: stdout.slice(0, DETAIL_OUTPUT),
					stderr: stderr.slice(0, DETAIL_OUTPUT),
				},
				isError: failed || undefined,
			};
		},

		// Compact transcript rendering: one-line call, short result box — the
		// default renderer would dump raw args JSON and the full multi-line
		// result right above the prompt. Built-in convention: bold tool name
		// first, then the rendered pipeline; expanded lists every step.
		renderCall(args, theme, context) {
			const a = (args ?? {}) as { command?: string; args?: string[]; steps?: Array<{ command?: string; args?: string[] }>; cwd?: string };
			const steps = Array.isArray(a.steps) && a.steps.length > 0
				? a.steps
				: [{ command: a.command ?? "", args: Array.isArray(a.args) ? a.args : [] }];
			const renderStep = (step: { command?: string; args?: string[] }) =>
				[step.command ?? "", ...(step.args ?? [])].filter((x) => x !== "").join(" ");
			const title = theme.fg("toolTitle", theme.bold("command"));
			const cwd = typeof a.cwd === "string" && a.cwd.trim() ? a.cwd : "";
			if (!context?.expanded) {
				const rendered = steps.map(renderStep).join("  |  ");
				const preview = rendered.length > 80 ? `${rendered.slice(0, 77)}...` : rendered;
				return new Text(`${title} ${theme.fg("toolOutput", preview)}${cwd ? theme.fg("muted", ` (${cwd})`) : ""}`, 0, 0);
			}
			let text = title;
			if (cwd) text += theme.fg("muted", `  cwd: ${cwd}`);
			for (const [index, step] of steps.entries()) {
				text += `\n  ${theme.fg("muted", `${index + 1}.`)} ${renderStep(step)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme) {
			const d = ((result as { details?: Record<string, unknown> }).details ?? {}) as {
				code?: number | null;
				killed?: boolean;
				stdout?: string;
				stderr?: string;
			};
			const lines: string[] = [];
			const ok = !d.killed && d.code === 0;
			lines.push(
				ok
					? theme.fg("success", `[exit ${d.code ?? 0}]`)
					: theme.fg("error", `[exit ${d.code ?? "n/a"}${d.killed ? ", killed" : ""}]`),
			);
			const out = (d.stdout ?? "").split("\n").filter((l) => l !== "");
			if (out.length > 0) {
				lines.push(...out.slice(0, MAX_RESULT_LINES).map((l) => theme.fg("toolOutput", l)));
				if (out.length > MAX_RESULT_LINES) lines.push(theme.fg("dim", `… +${out.length - MAX_RESULT_LINES} more lines`));
			}
			const err = (d.stderr ?? "").split("\n").filter((l) => l !== "");
			if (err.length > 0) {
				lines.push(...err.slice(0, MAX_RESULT_LINES).map((l) => theme.fg("warning", l)));
				if (err.length > MAX_RESULT_LINES) lines.push(theme.fg("dim", `… +${err.length - MAX_RESULT_LINES} more lines`));
			}
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
