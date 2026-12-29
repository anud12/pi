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

const truncate = (s: string, max = MAX_OUTPUT): string =>
	s.length > max ? `${s.slice(0, max)}\n... [truncated ${s.length - max} chars]` : s;

function render(steps: Array<{ command: string; args: string[] }>): string {
	return steps
		.map((s) => [s.command, ...s.args].filter((a) => a !== "").join(" "))
		.join("  |  ");
}

interface StepResult {
	stdout: string;
	stderr: string;
	code: number | null;
	error?: string;
	killed?: boolean;
}

/** Single step goes through pi.exec (maxBuffer/truncation for free). */
async function runSingle(
	pi: ExtensionAPI,
	step: { command: string; args: string[] },
	dir: string,
	signal: AbortSignal | undefined,
	timeout: number | undefined,
): Promise<StepResult> {
	const r = await pi.exec(step.command, step.args, { cwd: dir, timeout, signal });
	return { stdout: r.stdout, stderr: r.stderr, code: r.code, killed: r.killed };
}

/** Multi-step pipeline: spawn each program, chain stdout -> next stdin. */
async function runPipeline(
	steps: Array<{ command: string; args: string[] }>,
	dir: string,
	signal: AbortSignal | undefined,
	timeout: number | undefined,
): Promise<{ results: StepResult[]; code: number | null; killed: boolean }> {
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

	try {
		const results = await Promise.all(
			procs.map(
				(p) =>
					new Promise<StepResult>((res) => {
						let stdout = "";
						let stderr = "";
						let error: string | undefined;
						p.stdout!.on("data", (d) => (stdout += d));
						p.stderr!.on("data", (d) => (stderr += d));
						p.on("error", (err) => {
							error = err.message;
						});
						p.on("close", (code) => res({ stdout, stderr, code, error }));
					}),
			),
		);
		return { results, code: results[results.length - 1]?.code ?? null, killed };
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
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
			"until completion.",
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

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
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

			let results: StepResult[];
			let code: number | null;
			let killed = false;
			if (steps.length === 1) {
				results = [await runSingle(pi, steps[0], dir, signal, timeout)];
				code = results[0].code;
				killed = results[0].killed === true;
			} else {
				const run = await runPipeline(steps, dir, signal, timeout);
				results = run.results;
				code = run.code;
				killed = run.killed;
			}

			const parts: string[] = [`$ ${render(steps)}`, `(cwd: ${dir})`, ""];
			const stdout = results.map((r) => r.stdout).filter(Boolean).join("");
			const stderr = results
				.map((r) => [r.error && `spawn error: ${r.error}`, r.stderr].filter(Boolean).join("\n"))
				.filter(Boolean)
				.join("\n");
			parts.push(stdout.trim() ? truncate(stdout) : "(no stdout)");
			const errs = stderr.split("\n").filter(Boolean);
			if (errs.length > 0) parts.push("", truncate(errs.join("\n")));
			parts.push("", `[exit code: ${code ?? "n/a"}${killed ? ", killed (timeout/abort)" : ""}]`);

			const failed = killed || results.some((r) => r.error) || (code !== null && code !== 0);
			return {
				content: [{ type: "text", text: parts.join("\n") }],
				details: {
					steps,
					cwd: dir,
					code,
					killed,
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
