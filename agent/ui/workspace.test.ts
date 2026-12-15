import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { componentFrame, nativeKey } from "./workspace-components.ts";
import { connectWorkspace, type Wire } from "./workspace-link.ts";
import { guardAutocomplete, WorkspaceHost, type PiModules } from "./workspace-host.ts";

const here = dirname(fileURLToPath(import.meta.url));
const packages = resolve(here, "../install/releases/1.6.0/node_modules/@earendil-works");
const pi = join(packages, "pi-coding-agent");
const agent = (path: string) => pathToFileURL(join(pi, "dist", path)).href;
const example = (name: string) => join(pi, "examples", "extensions", `${name}.ts`);
const exe = process.env.PI_UI_BINARY || join(here, "frontend", "target", "debug", process.platform === "win32" ? "pi-ui.exe" : "pi-ui");

const modules: PiModules = {
	api: await import(agent("index.js")),
	theme: await import(agent("modes/interactive/theme/theme.js")),
	tui: await import(pathToFileURL(join(packages, "pi-tui/dist/index.js")).href),
	keys: await import(agent("core/keybindings.js")),
	footer: await import(agent("core/footer-data-provider.js")),
	clipboard: await import(agent("utils/clipboard.js")),
	sessionCwd: await import(agent("core/session-cwd.js")),
};

test("component frames preserve styles and column cursors, without terminal control", () => {
	const { rows, cursor } = componentFrame(["\x1b[38;2;1;2;3m界\x1b_pi:c\x07a\x1b[0m\x1b]0;title\x07\x1b[?1049h!"], modules.tui.visibleWidth);
	assert.deepEqual(cursor, [0, 2]);
	assert.equal(rows[0]?.[0]?.fg, "#010203");
	assert.equal(rows[0]?.map((s) => s.text).join(""), "界a!");
	assert(modules.tui.matchesKey(nativeKey({ key: "up", ctrl: true })!, "ctrl+up"));
	assert(modules.tui.matchesKey(nativeKey({ key: "enter", shift: true })!, "shift+enter"));
});

test("compatibility editor rejects a stale autocomplete selection on fast input", async () => {
	const item = { value: "/timed", label: "/timed" };
	const provider = guardAutocomplete({
		getSuggestions: async () => ({ items: [item], prefix: "/t" }),
		applyCompletion: (_lines, row, col, selected) => {
			assert.equal(selected, item);
			return { lines: [selected.value], cursorLine: row, cursorCol: col };
		},
	});
	const old = await provider.getSuggestions(["/t"], 0, 2, { signal: new AbortController().signal });
	assert.deepEqual(provider.applyCompletion(["/t"], 0, 2, old!.items[0]!, old!.prefix).lines, ["/timed"]);
	assert.deepEqual(provider.applyCompletion(["/timed-select"], 0, 13, old!.items[0]!, old!.prefix).lines, ["/timed-select"]);
});

test("real Pi session → Ratatui → unchanged extension dialog, float, inline component, custom editor", { timeout: 35000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-workspace-"));
	const agentDir = join(cwd, "agent");
	const api = modules.api;
	const sessionDir = join(cwd, "session-store");
	const saved = api.SessionManager.create(cwd, sessionDir);
	saved.appendMessage({ role: "user", content: [{ type: "text", text: "SAVED_SESSION_TRANSCRIPT" }], timestamp: Date.now() });
	saved.appendSessionInfo("Workspace Saved Fixture");
	const runtime = await api.createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await api.createAgentSessionServices({ cwd, agentDir, settingsManager: api.SettingsManager.inMemory(), resourceLoaderOptions: {
			additionalExtensionPaths: [example("timed-confirm"), example("overlay-test"), example("snake"), resolve(here, "../extensions/history-branch.ts"), resolve(here, "../extensions/system-prompt-view.ts")],
			extensionFactories: [{ name: "workspace-test", factory: (pi) => {
				// Registered commands run before this hook. Never let a misrouted key sequence call a provider.
				pi.on("input", (_event, ctx) => { ctx.ui.notify("Unexpected model prompt blocked by test", "error"); return { action: "handled" }; });
				pi.registerCommand("record-legacy", { handler: async () => { pi.appendEntry("system-prompt-view", { label: "Legacy view", text: "ENTRY_RENDERER_OUTPUT" }); } });
			} }],
		} });
		return { ...await api.createAgentSessionFromServices({ services, sessionManager, sessionStartEvent }), services, diagnostics: services.diagnostics };
	}, { cwd, agentDir, sessionManager: api.SessionManager.create(cwd, sessionDir) });
	modules.theme.initTheme("dark", false);
	const link = await connectWorkspace(exe, true);
	const events: Wire[] = [];
	const unsubscribe = link.onMessage((event) => events.push(event));
	const hostDone = new WorkspaceHost(runtime, modules, link).run();
	const key = (key: string) => assert(link.send({ type: "test_key", key }));
	const type = (input: string) => { for (const c of input) key(`char:${c}`); };
	const command = (cmd: string) => { type(`/${cmd}`); key("enter"); };
	async function take(snapshot: (event: Wire) => boolean, timeout = 3000): Promise<Wire> {
		const end = Date.now() + timeout;
		let result: Wire | undefined;
		while (Date.now() < end) {
			assert(link.send({ type: "snapshot" }));
			await sleep(30);
			result = events.splice(0).filter((event) => event.type === "snapshot").at(-1);
			if (result && snapshot(result)) return result;
		}
		assert.fail(`Expected workspace state; last frame:\n${(result?.lines as string[] | undefined)?.join("\n")}`);
	}
	const visible = (s: string) => (snapshot: Wire) => (snapshot.lines as string[]).join("\n").includes(s);
	try {
		// A mounted editor from the repo (not Rust's default editor).
		await take(visible("Transcript"));
		await Promise.race([hostDone.then(() => { throw new Error("host exited unexpectedly"); }), (async () => {
			await take((frame) => frame.focused === "editor");
			command("timed-select");
			const nativeDialog = await take(visible("Pick an option"));
			assert(!visible("Driven by ctx.ui.custom()")(nativeDialog));
			key("down"); key("enter");
			await take(visible("Selected: Option B"));

			command("overlay-test");
			const float = await take((frame) => visible("Overlay Test")(frame) && visible("Transcript")(frame) && typeof frame.active === "string");
			assert.match(String(float.active), /^custom-/);
			assert(visible("Extension UI")(float));
			assert(visible("Driven by ctx.ui.custom()")(float));
			type("rust");
			await take(visible("Search: rust"));
			key("enter");
			await take((frame) => visible('Search: "rust"')(frame) && frame.active === null && frame.focused === "editor");

			command("snake");
			const first = await take((frame) => visible("██")(frame) && typeof frame.active === "string");
			assert(visible("Extension UI")(first));
			assert(visible("Driven by ctx.ui.custom()")(first));
			const initial = (first.lines as string[]).join("\n");
			await take((frame) => typeof frame.active === "string" && visible("██")(frame) && (frame.lines as string[]).join("\n") !== initial);
			key("escape");
			await take((frame) => frame.active === null && !visible("██")(frame));

			command("record-legacy");
			await take(visible("ENTRY_RENDERER_OUTPUT"));
			await runtime.session.sendCustomMessage({ customType: "test", display: true, content: "REAL_SESSION_TRANSCRIPT" });
			await take(visible("REAL_SESSION_TRANSCRIPT"));

			command("resume");
			const picker = await take((frame) => visible("Resume Session (Current Folder)")(frame) && visible("Workspace Saved Fixture")(frame));
			assert.match(String(picker.active), /^picker-/);
			assert(!visible("Driven by ctx.ui.custom()")(picker));
			key("tab");
			await take(visible("Resume Session (All)"));
			type("Workspace Saved Fixture");
			key("enter");
			await take((frame) => frame.active === null && visible("SAVED_SESSION_TRANSCRIPT")(frame));
			assert.equal(runtime.session.sessionFile, saved.getSessionFile());
			await take((frame) => visible("Session ID:")(frame) && visible(saved.getSessionId().slice(0, 12))(frame));
			command("quit");
		})()]);
		await hostDone;
	} finally {
		unsubscribe();
		await link.close();
		await hostDone.catch(() => {});
		await rm(cwd, { force: true, recursive: true });
	}
});
