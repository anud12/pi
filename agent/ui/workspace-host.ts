import { Components, nativeKey, type Component, type CustomOptions, type EditorComponent, type Input } from "./workspace-components.ts";
import type { Wire, WorkspaceLink } from "./workspace-link.ts";

// The launcher version checks the Pi release before it hands us its interactive runtime.
// Keep the Pi-specific objects on this side of the protocol.
export interface PiModules {
	api: typeof import("../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
	theme: typeof import("../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
	tui: typeof import("../install/releases/1.6.0/node_modules/@earendil-works/pi-tui/dist/index.js");
	keys: typeof import("../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js");
	footer: typeof import("../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/core/footer-data-provider.js");
	clipboard: typeof import("../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/utils/clipboard.js");
	sessionCwd: typeof import("../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/core/session-cwd.js");
}
type Runtime = InstanceType<PiModules["api"]["AgentSessionRuntime"]>;
type Session = Runtime["session"];
type NativeOptions = import("../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js").InteractiveModeOptions;
type NativeUi = import("../install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/index.js").ExtensionUIContext;
interface DialogOptions { signal?: AbortSignal; timeout?: number }
interface DialogResult { value?: string; confirmed?: boolean; cancelled?: boolean }
const builtin = {
	quit: "Close the workspace", new: "Start a new session", resume: "Resume a saved session",
	model: "Select an available model", thinking: "Select thinking level", compact: "Compact context",
	name: "Show or change the session name", session: "Show session information", reload: "Reload Pi resources",
	fork: "Fork from an earlier user message", clone: "Clone the current session", tree: "Navigate to a session entry",
	copy: "Copy the last assistant reply", export: "Export session as HTML", hotkeys: "Show workspace shortcuts",
} as const;
const stockOnly = new Set(["settings", "scoped-models", "login", "logout", "trust", "import", "share", "bug", "changelog", "debug"]);

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((part) => part?.type === "text" || part?.type === "thinking" ? part.text ?? part.thinking ?? "" : part?.type === "image" ? "[image]" : "").filter(Boolean).join("\n") : "";
}
function record(role: string, text: string, id: string) { return { role, text, id }; }

export class WorkspaceHost {
	private runtime: Runtime;
	private modules: PiModules;
	private link: WorkspaceLink;
	private components: Components;
	private keybindings: ReturnType<PiModules["keys"]["KeybindingsManager"]["create"]>;
	private footerData: InstanceType<PiModules["footer"]["FooterDataProvider"]>;
	private editor?: EditorComponent;
	private editorFactory?: ReturnType<NativeUi["getEditorComponent"]>;
	private draft = "";
	private pendingDialogs = new Map<string, (result: DialogResult) => void>();
	private statuses = new Set<string>();
	private sequence = 0;
	private messageIds = new WeakMap<object, string>();
	private activeMessages = new Map<string, string>();
	private registeredViews = new Map<string, () => Component | undefined>();
	private unsubscribe?: () => void;
	private expanded = false;
	private workingVisible = true;
	private workingMessage = "Working…";
	private workingFrames?: string[];
	private workingPeriod = 100;
	private workingTimer?: ReturnType<typeof setInterval>;
	private workingFrame = 0;
	private busy = false;
	private hiddenThinking = "";
	private autocompleteWrappers: Parameters<NativeUi["addAutocompleteProvider"]>[0][] = [];
	private stop: () => void = () => {};
	private commandRunning = false;
	private completing?: AbortController;
	private ui: NativeUi;
	constructor(runtime: Runtime, modules: PiModules, link: WorkspaceLink) {
		this.runtime = runtime; this.modules = modules; this.link = link;
		this.keybindings = modules.keys.KeybindingsManager.create();
		modules.tui.setKeybindings(this.keybindings);
		this.footerData = new modules.footer.FooterDataProvider(runtime.session.sessionManager.getCwd());
		this.components = new Components(link, modules.tui.visibleWidth, (error) => this.warn(error));
		this.ui = this.createUI();
	}
	private get session() { return this.runtime.session; }
	private warn(error: unknown) { this.link.send({ type: "notice", text: error instanceof Error ? error.message : String(error) }); }
	private status(key: string, text?: string) {
		this.link.send({ type: "status", key, text });
		if (text === undefined) this.statuses.delete(key); else this.statuses.add(key);
		this.footerData.setExtensionStatus(key, text);
	}
	private draftSet(text: string) {
		this.draft = text;
		if (this.editor) { this.editor.setText(text); this.components.invalidate(); }
		else this.link.send({ type: "draft", text });
	}
	private ask(dialog: { kind: string; title: string; message?: string; options?: string[]; placeholder?: string; prefill?: string }, opts?: DialogOptions): Promise<DialogResult> {
		if (opts?.signal?.aborted) return Promise.resolve({ cancelled: true });
		const id = `dialog-${++this.sequence}`;
		return new Promise((resolve) => {
			let timeout: ReturnType<typeof setTimeout> | undefined;
			const close = () => done({ cancelled: true });
			const done = (result: DialogResult) => {
				if (!this.pendingDialogs.delete(id)) return;
				clearTimeout(timeout);
				opts?.signal?.removeEventListener("abort", close);
				this.link.send({ type: "dismiss", id });
				resolve(result);
			};
			this.pendingDialogs.set(id, done);
			opts?.signal?.addEventListener("abort", close, { once: true });
			if (opts?.timeout !== undefined) timeout = setTimeout(close, Math.max(0, opts.timeout));
			const deadline_ms = opts?.timeout !== undefined ? Date.now() + Math.max(0, opts.timeout) : undefined;
			if (!this.link.send({ type: "dialog", dialog: { id, deadline_ms, ...dialog } })) close();
		});
	}
	private updateWorking() {
		clearInterval(this.workingTimer);
		this.workingTimer = undefined;
		const frames = this.workingFrames ?? ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
		if (!this.busy || !this.workingVisible || !frames.length) { this.status("pi:working"); return; }
		const tick = () => this.status("pi:working", `${frames[this.workingFrame++ % frames.length]} ${this.workingMessage}`);
		tick();
		if (frames.length > 1) this.workingTimer = setInterval(tick, Math.max(25, this.workingPeriod));
	}
	private createUI(): NativeUi {
		const host = this;
		const { components, modules, footerData } = this;
		const theme = () => modules.theme.theme;
		return {
			select: async (title, options, opts) => (await host.ask({ kind: "select", title, options }, opts)).value,
			confirm: async (title, message, opts) => (await host.ask({ kind: "confirm", title, message }, opts)).confirmed === true,
			input: async (title, placeholder, opts) => (await host.ask({ kind: "input", title, placeholder }, opts)).value,
			editor: async (title, prefill) => (await host.ask({ kind: "editor", title, prefill })).value,
			notify: (message, type) => host.warn(`${type && type !== "info" ? `${type}: ` : ""}${message}`),
			setStatus: (key, message) => host.status(key, message),
			setWidget: (key: string, content: unknown, options?: { placement?: string }) => {
				const slot = options?.placement === "belowEditor" ? "below" : "above";
				components.set(`widget:${key}`, slot, typeof content === "function" ? (tui) => content(tui, theme()) : Array.isArray(content) ? () => ({ render: () => content }) : undefined);
			},
			setHeader: (factory) => { components.set("header", "header", factory ? (tui) => factory(tui as never, theme()) : undefined); },
			setFooter: (factory) => { components.set("footer", "footer", factory ? (tui) => factory(tui as never, theme(), footerData) : undefined); },
			setTitle: (title) => { host.link.send({ type: "title", title }); },
			custom: ((factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) => Component | Promise<Component>, options?: CustomOptions) => components.custom((tui, done) => factory(tui, theme(), host.keybindings, done), options)) as NativeUi["custom"],
			onTerminalInput: (handler) => components.listen(handler),
			pasteToEditor: (text) => {
				if (host.editor) { host.editor.handleInput?.(`\x1b[200~${text}\x1b[201~`); components.invalidate(); }
				else host.draftSet(host.draft + text);
			},
			getEditorText: () => host.editor?.getExpandedText?.() ?? host.editor?.getText() ?? host.draft,
			setEditorText: (text) => host.draftSet(text),
			setEditorComponent: (factory) => host.setEditor(factory),
			getEditorComponent: () => host.editorFactory,
			addAutocompleteProvider: (factory) => { host.autocompleteWrappers.push(factory); host.updateEditorAutocomplete(); },
			setWorkingMessage: (text) => { host.workingMessage = text ?? "Working…"; host.updateWorking(); },
			setWorkingVisible: (visible) => { host.workingVisible = visible; host.updateWorking(); },
			setWorkingIndicator: (options) => { host.workingFrames = options?.frames; host.workingPeriod = options?.intervalMs ?? 100; host.updateWorking(); },
			setHiddenThinkingLabel: (label) => { host.hiddenThinking = label ?? ""; },
			get theme() { return theme(); },
			getAllThemes: () => modules.theme.getAvailableThemesWithPaths(),
			getTheme: (name) => modules.theme.getThemeByName(name),
			setTheme: (themeOrName) => {
				const result = typeof themeOrName === "string" ? modules.theme.setTheme(themeOrName, false) : (modules.theme.setThemeInstance(themeOrName), { success: true });
				components.invalidate(); return result;
			},
			getToolsExpanded: () => host.expanded,
			setToolsExpanded: (expanded) => {
				host.expanded = expanded;
				host.link.send({ type: "expand_tools", expanded });
				for (const [id, make] of host.registeredViews) host.mountEntry(id, make);
			},
		};
	}
	private setEditor(factory: Parameters<NativeUi["setEditorComponent"]>[0]) {
		const current = this.ui.getEditorText();
		this.editorFactory = factory;
		this.editor = this.components.set("editor", "editor", factory ? (tui) => {
			const editor = factory(tui as never, this.modules.theme.getEditorTheme(), this.keybindings) as EditorComponent;
			editor.setText(current);
			editor.onSubmit = (input) => { editor.addToHistory?.(input); void this.submit(input); };
			editor.onChange = (text) => { this.draft = text; };
			editor.onEscape ??= () => { void this.interrupt(); };
			editor.onCtrlD ??= () => { if (!this.ui.getEditorText()) this.stop(); };
			editor.onExtensionShortcut ??= (data) => this.shortcut(data);
			return editor;
		} : undefined) as EditorComponent | undefined;
		this.updateEditorAutocomplete();
		if (!this.editor) this.draftSet(current);
	}
	private shortcut(data: string): boolean {
		for (const [key, shortcut] of this.session.extensionRunner.getShortcuts(this.keybindings.getEffectiveConfig())) {
			if (this.modules.tui.matchesKey(data, key)) {
				void Promise.resolve().then(() => shortcut.handler(this.session.extensionRunner.createCommandContext())).catch((error) => this.warn(error));
				return true;
			}
		}
		return false;
	}
	private commandList() {
		return [
			...Object.entries(builtin).map(([name, description]) => ({ name, description })),
			...this.session.extensionRunner.getRegisteredCommands().map((c) => ({ name: c.invocationName, description: c.description ?? "", getArgumentCompletions: c.getArgumentCompletions })),
			...this.session.promptTemplates.map((c) => ({ name: c.name, description: c.description ?? "" })),
			...(this.session.settingsManager.getEnableSkillCommands() ? this.session.resourceLoader.getSkills().skills.map((c) => ({ name: `skill:${c.name}`, description: c.description })) : []),
		];
	}
	private autocompleteProvider() {
		let provider: Parameters<Parameters<NativeUi["addAutocompleteProvider"]>[0]>[0] = new this.modules.tui.CombinedAutocompleteProvider(this.commandList(), this.session.sessionManager.getCwd());
		for (const wrapper of this.autocompleteWrappers) provider = wrapper(provider);
		return provider;
	}
	private updateEditorAutocomplete() {
		if (this.editor?.setAutocompleteProvider) this.editor.setAutocompleteProvider(this.autocompleteProvider());
	}
	private async complete(id: number, draft: string, cursor: number) {
		this.completing?.abort();
		const controller = new AbortController();
		this.completing = controller;
		try {
			const lines = draft.split("\n");
			const preceding = draft.slice(0, cursor).split("\n");
			const row = preceding.length - 1, col = preceding.at(-1)!.length;
			const provider = this.autocompleteProvider();
			const result = await provider.getSuggestions(lines, row, col, { signal: controller.signal, force: true });
			if (controller.signal.aborted) return;
			const choices = result?.items.slice(0, 8).map((item) => {
				const applied = provider.applyCompletion([...lines], row, col, item, result.prefix);
				return { label: item.label, description: item.description ?? "", text: applied.lines.join("\n"), cursor: applied.lines.slice(0, applied.cursorLine).reduce((sum, line) => sum + line.length + 1, 0) + applied.cursorCol };
			}) ?? [];
			this.link.send({ type: "completions", id, choices });
		} catch (error) {
			if (!controller.signal.aborted) { this.warn(error); this.link.send({ type: "completions", id, choices: [] }); }
		}
	}
	private renderHints() {
		return { expanded: this.expanded, keyText: this.modules.api.keyText, keyHint: this.modules.api.keyHint };
	}
	private mountEntry(id: string, make: () => Component | undefined) {
		this.registeredViews.set(id, make);
		try {
			const component = make();
			this.components.set(`entry:${id}`, "entry", component ? () => component : undefined);
		} catch (error) { this.warn(error); }
	}
	private customEntry(entry: ReturnType<Session["sessionManager"]["getBranch"]>[number]) {
		if (entry.type !== "custom") return;
		const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
		if (!renderer) return;
		const id = `custom-entry:${entry.id}`;
		this.mountEntry(id, () => renderer(entry, this.renderHints(), this.modules.theme.theme));
		return record("custom", "", id);
	}
	private message(message: Record<string, unknown>, id: string) {
		const role = String(message.role ?? "system");
		if (role === "custom") {
			if (!message.display) return;
			const renderer = typeof message.customType === "string" && this.session.extensionRunner.getMessageRenderer(message.customType);
			if (renderer) this.mountEntry(id, () => renderer(message as never, { ...this.renderHints(), outputPad: this.session.settingsManager.getOutputPad() }, this.modules.theme.theme));
		}
		if (role === "assistant") {
			const blocks = Array.isArray(message.content) ? message.content : [];
			const body = blocks.filter((part) => part.type === "text").map((part) => part.text).join("\n");
			const thinking = blocks.some((part) => part.type === "thinking" && part.thinking) && this.hiddenThinking;
			const error = typeof message.errorMessage === "string" ? message.errorMessage : "";
			return record(error ? "error" : role, [thinking, body, error].filter(Boolean).join("\n"), id);
		}
		return record(role === "toolResult" ? "tool" : role, contentText(message.content) || String(message.output ?? message.summary ?? ""), id);
	}
	private snapshot() {
		this.components.resetEntries();
		this.registeredViews.clear();
		const entries = this.session.sessionManager.getBranch().flatMap((node) => {
			const entry = node.type === "message" ? this.message(node.message as unknown as Record<string, unknown>, `history:${node.id}`)
				: node.type === "custom_message" ? this.message({ ...node, role: "custom" }, `history:${node.id}`)
				: node.type === "custom" ? this.customEntry(node)
				: node.type === "compaction" || node.type === "branch_summary" ? record("summary", node.summary, `history:${node.id}`) : undefined;
			return entry ? [entry] : [];
		});
		this.link.send({ type: "reset", entries });
		this.context();
	}
	private context() {
		const session = this.session;
		const stats = session.getSessionStats();
		const branch = this.footerData.getGitBranch();
		this.link.send({ type: "context", lines: [
			session.sessionManager.getCwd(), branch ? `Git: ${branch}` : "",
			session.sessionName ? `Session: ${session.sessionName}` : "", session.model ? `${session.model.provider}/${session.model.id}` : "No model selected",
			`Thinking: ${session.thinkingLevel}`,
			stats.contextUsage?.percent != null ? `Context: ${stats.contextUsage.percent.toFixed(1)}%` : "",
			`${stats.totalMessages.toLocaleString()} messages · ${stats.toolCalls.toLocaleString()} tool calls`,
			`${stats.tokens.total.toLocaleString()} tokens · $${stats.cost.toFixed(3)}`,
			"/session for details",
		].filter(Boolean) });
	}
	private sessionReport() {
		const session = this.session;
		const stats = session.getSessionStats();
		const { input, output, cacheRead, cacheWrite, total } = stats.tokens;
		const prompt = input + cacheRead + cacheWrite;
		const usage = stats.contextUsage;
		const format = (n: number) => n.toLocaleString();
		return [
			`Name: ${session.sessionName ?? "(unnamed)"}`,
			`ID: ${stats.sessionId}`,
			`File: ${stats.sessionFile ?? "In-memory (not saved)"}`,
			`Directory: ${session.sessionManager.getCwd()}`,
			`Model: ${session.model ? `${session.model.provider}/${session.model.id}` : "(not selected)"}`,
			`Thinking: ${session.thinkingLevel}`,
			`Context: ${usage?.tokens != null ? `${format(usage.tokens)} / ${format(usage.contextWindow)} tokens${usage.percent == null ? "" : ` (${usage.percent.toFixed(1)}%)`}` : "Unknown"}`,
			"", "Messages",
			`Total messages: ${format(stats.totalMessages)}`,
			`User: ${format(stats.userMessages)} · Assistant: ${format(stats.assistantMessages)}`,
			`Tools: ${format(stats.toolCalls)} calls · ${format(stats.toolResults)} results`,
			"", "Tokens and cost",
			`Input tokens: ${format(prompt)}`,
			`Cache read: ${format(cacheRead)}${prompt > 0 ? ` (${(100 * cacheRead / prompt).toFixed(1)}% of input)` : ""}`,
			`Cache written: ${format(cacheWrite)}`,
			`Output tokens: ${format(output)}`,
			`Total tokens: ${format(total)}`,
			`Estimated cost: $${stats.cost.toFixed(3)}`,
		].join("\n");
	}
	private subscribe(session: Session) {
		return session.subscribe((event) => {
			switch (event.type) {
				case "message_start": case "message_update": case "message_end": {
					const msg = event.message;
					if (msg.role === "toolResult") break; // tool_execution_* uses the tool call ID, including partial output
					const key = msg.role;
					const id = this.messageIds.get(msg) ?? (event.type === "message_start" ? undefined : this.activeMessages.get(key)) ?? `msg-${++this.sequence}`;
					this.messageIds.set(msg, id);
					if (event.type === "message_end") this.activeMessages.delete(key); else this.activeMessages.set(key, id);
					const entry = this.message(msg as unknown as Record<string, unknown>, id);
					if (entry) this.link.send({ type: "entry", entry });
					break;
				}
				case "tool_execution_start": case "tool_execution_update": case "tool_execution_end": {
					const result = "result" in event ? event.result : "partialResult" in event ? event.partialResult : undefined;
					const output = contentText(result?.content);
					const title = `${event.toolName}: ${event.type === "tool_execution_end" ? (event.isError ? "error" : "done") : "running"}`;
					this.link.send({ type: "entry", entry: record("tool", `${title}${output ? `\n${output}` : ""}`, `tool:${event.toolCallId}`) });
					break;
				}
				case "entry_appended": {
					const entry = this.customEntry(event.entry);
					if (entry) this.link.send({ type: "entry", entry });
					break;
				}
				case "auto_retry_start": this.status("pi:retry", `Retrying (${event.attempt})…`); break;
				case "auto_retry_end": this.status("pi:retry"); break;
				case "queue_update": this.status("pi:queue", event.steering.length + event.followUp.length ? `Queued: ${event.steering.length} steering / ${event.followUp.length} follow-up` : undefined); break;
				case "agent_start": this.busy = true; this.updateWorking(); break;
				case "agent_settled": this.busy = false; this.updateWorking(); this.context(); break;
				case "session_info_changed": case "thinking_level_changed": case "model_select": this.context(); break;
				case "compaction_start": this.status("pi:compaction", "Compacting…"); break;
				case "compaction_end": this.status("pi:compaction"); this.snapshot(); break;
			}
		});
	}
	private resetUI() {
		for (const close of [...this.pendingDialogs.values()]) close({ cancelled: true });
		this.completing?.abort();
		this.components.reset();
		this.editor = undefined; this.editorFactory = undefined; this.autocompleteWrappers = [];
		this.activeMessages.clear(); this.registeredViews.clear(); this.busy = false; this.updateWorking();
		for (const key of [...this.statuses]) this.status(key);
	}
	private async bind() {
		this.unsubscribe?.();
		const session = this.session;
		this.footerData.setCwd(session.sessionManager.getCwd());
		this.footerData.setAvailableProviderCount(new Set(session.extensionRunner.getModelRegistry().getAvailable().map(model => model.provider)).size);
		this.unsubscribe = this.subscribe(session);
		await session.bindExtensions({
			mode: "tui", uiContext: this.ui,
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: (options) => this.runtime.newSession(options),
				fork: async (id, opts) => ({ cancelled: (await this.runtime.fork(id, opts)).cancelled }),
				navigateTree: async (id, options) => { const result = await session.navigateTree(id, options); this.snapshot(); return result; },
				switchSession: (path, options) => this.resumeSession(path, options),
				reload: async () => { await this.reload(); },
			},
			onError: (error) => this.warn(`${error.extensionPath}: ${error.error}`), shutdownHandler: () => this.stop(),
		});
		this.snapshot(); this.refreshCommands();
	}
	private refreshCommands() {
		this.link.send({ type: "commands", commands: this.commandList().map(({ name, description }) => ({ name, description })) });
		this.updateEditorAutocomplete();
	}
	private async reload() {
		await this.session.reload({ beforeSessionStart: async () => {
			this.resetUI();
			this.modules.theme.setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		} });
		this.snapshot(); this.refreshCommands();
	}
	private async interrupt() {
		if (this.session.isBashRunning) this.session.abortBash();
		const queued = this.session.clearQueue();
		if (queued.steering.length || queued.followUp.length) this.draftSet([...queued.steering, ...queued.followUp, this.ui.getEditorText()].filter(Boolean).join("\n\n"));
		await this.session.abort();
	}
	private async submit(input: string, followUp = false) {
		const text = input.trim();
		if (!text) return;
		try {
			const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
			if (match && Object.hasOwn(builtin, match[1]!)) {
				if (this.commandRunning && match[1] !== "quit") { this.warn("A workspace command is already open"); return; }
				this.commandRunning = true;
				try { await this.command(match[1]!, match[2] ?? ""); } finally { this.commandRunning = false; }
			} else if (match && stockOnly.has(match[1]!) && !this.session.extensionRunner.getCommand(match[1]!)) {
				this.warn(`/${match[1]} is currently available only in stock Pi`);
			} else if (text.startsWith("!")) {
				const excluded = text.startsWith("!!");
				const command = text.slice(excluded ? 2 : 1).trim();
				if (!command) return;
				const id = `shell-${++this.sequence}`;
				let output = "";
				await this.session.executeBash(command, (chunk) => {
					output = (output + chunk).slice(-200000);
					this.link.send({ type: "entry", entry: record("tool", `$ ${command}\n${output}`, id) });
				}, { excludeFromContext: excluded });
				this.link.send({ type: "entry", entry: record("tool", `$ ${command}\n${output}`, id) });
			} else await this.session.prompt(text, { streamingBehavior: followUp ? "followUp" : "steer" });
		} catch (error) { this.warn(error); }
	}
	private pickSession() {
		const { SessionManager, SessionSelectorComponent } = this.modules.api;
		const manager = this.session.sessionManager;
		return this.components.picker<string>("Sessions", (tui, done) => {
			const lifetime = new AbortController();
			const untilClose = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
			const selector = new SessionSelectorComponent(
				(progress, signal) => SessionManager.list(manager.getCwd(), manager.getSessionDir(), progress, untilClose(signal)),
				(progress, signal) => manager.usesDefaultSessionDir()
					? SessionManager.listAll(progress, untilClose(signal))
					: SessionManager.listAll(manager.getSessionDir(), progress, untilClose(signal)),
				(path) => done(path),
				() => done(),
				() => { done(); this.stop(); },
				tui.requestRender,
				{
					keybindings: this.keybindings,
					showRenameHint: true,
					renameSession: async (path, name) => {
						const next = name?.trim();
						if (next) this.modules.api.SessionManager.open(path).appendSessionInfo(next);
					},
				},
				manager.getSessionFile(),
			);
			return Object.assign(selector, { dispose: () => lifetime.abort() });
		});
	}
	private async resumeSession(path: string, options?: Parameters<Runtime["switchSession"]>[1]) {
		const projectTrustContextFactory = (cwd: string) => {
			const { select, confirm, input, notify } = this.ui;
			return { cwd, mode: "tui" as const, hasUI: true, ui: { select, confirm, input, notify } };
		};
		const switchOptions = { ...options, projectTrustContextFactory };
		const { MissingSessionCwdError, formatMissingSessionCwdPrompt, getMissingSessionCwdOptions } = this.modules.sessionCwd;
		try {
			return await this.runtime.switchSession(path, switchOptions);
		} catch (error) {
			if (!(error instanceof MissingSessionCwdError)) throw error;
			const choices = getMissingSessionCwdOptions(error.issue);
			const label = await this.ui.select(formatMissingSessionCwdPrompt(error.issue), choices.map((choice) => choice.label));
			const choice = choices.find((item) => item.label === label)?.value;
			if (choice === "continue") return this.runtime.switchSession(path, { ...switchOptions, cwdOverride: error.issue.fallbackCwd });
			if (choice === "fork") {
				const fork = this.modules.api.SessionManager.forkFrom(path, error.issue.fallbackCwd, this.session.sessionManager.getSessionDir());
				const forkPath = fork.getSessionFile();
				if (forkPath) return this.runtime.switchSession(forkPath, switchOptions);
			}
			return { cancelled: true };
		}
	}
	private async command(name: string, args: string) {
		const session = this.session;
		switch (name) {
			case "quit": this.stop(); break;
			case "new": await this.runtime.newSession(); break;
			case "resume": {
				const path = await this.pickSession();
				if (path && !(await this.resumeSession(path)).cancelled) this.warn("Resumed session");
				break;
			}
			case "model": {
				const models = session.extensionRunner.getModelRegistry().getAvailable();
				const found = models.find((m) => `${m.provider}/${m.id}` === args || m.id === args);
				if (!models.length) { this.warn("No available models. Configure provider authentication in stock Pi."); break; }
				const choices = models.map((m) => `${m.provider}/${m.id}`);
				const picked = found ?? models[choices.indexOf((await this.ui.select("Model", choices)) ?? "")];
				if (picked) { await session.setModel(picked); this.context(); }
				break;
			}
			case "thinking": {
				const levels = session.getAvailableThinkingLevels();
				const picked = levels.find((level) => level === args) ?? await this.ui.select("Thinking level", [...levels]);
				const level = levels.find((l) => l === picked);
				if (level) { session.setThinkingLevel(level); this.context(); }
				break;
			}
			case "name": if (args) session.setSessionName(args); else this.warn(session.sessionName ?? "This session is unnamed"); this.context(); break;
			case "session": {
				this.context();
				await this.ask({ kind: "info", title: "Session Information", message: this.sessionReport() });
				break;
			}
			case "compact": await session.compact(args || undefined); this.snapshot(); break;
			case "reload": await this.reload(); this.warn("Reloaded Pi resources"); break;
			case "clone": {
				const leaf = session.sessionManager.getLeafId();
				if (leaf) await this.runtime.fork(leaf, { position: "at" });
				else this.warn("Nothing to clone yet");
				break;
			}
			case "fork": case "tree": {
				const entries = session.sessionManager.getEntries().filter((e) => e.type === "message" && (name === "tree" || e.message.role === "user"));
				const choices = entries.map((e, i) => `${i+1}. ${e.type === "message" ? `${e.message.role}: ${contentText(e.message.content).split("\n", 1)[0]}` : e.id}`);
				const picked = await this.ui.select(name === "tree" ? "Navigate to entry" : "Fork from prompt", choices);
				const target = entries[choices.indexOf(picked ?? "")];
				if (target) { if (name === "fork") await this.runtime.fork(target.id); else { await session.navigateTree(target.id, { summarize: false }); this.snapshot(); } }
				break;
			}
			case "copy": {
				const text = session.getLastAssistantText();
				if (text) { await this.modules.clipboard.copyToClipboard(text); this.warn("Copied last assistant reply"); }
				break;
			}
			case "export": this.warn(`Exported ${await session.exportToHtml(args || undefined)}`); break;
			case "hotkeys": this.warn("F2 panes · PgUp/PgDn transcript · Esc interrupt · Ctrl+D quit · Alt+Enter follow-up"); break;
		}
	}
	async run(options: NativeOptions = {}) {
		let finish!: () => void;
		const stopped = new Promise<void>((resolve) => { finish = resolve; });
		this.stop = finish;
		void this.link.closed.then(finish);
		const disconnect = this.link.onMessage((event: Wire) => {
			try {
				this.components.handleEvent(event);
				if (event.type === "dialog_result" && typeof event.id === "string") this.pendingDialogs.get(event.id)?.(event.result as DialogResult);
				if (event.type === "submit" && typeof event.text === "string") void this.submit(event.text, event.follow_up === true);
				if (event.type === "draft_changed" && typeof event.text === "string") { this.draft = event.text; this.completing?.abort(); }
				if (event.type === "complete" && typeof event.id === "number" && typeof event.text === "string" && typeof event.cursor === "number") void this.complete(event.id, event.text, event.cursor);
				if (event.type === "shortcut" && typeof event.id === "number") {
					const raw = nativeKey(event.data as Input);
					let consumed = false;
					try {
						if (raw && this.keybindings.matches(raw, "app.tools.expand")) { this.ui.setToolsExpanded(!this.expanded); consumed = true; }
						else if (raw) consumed = this.shortcut(raw);
					} finally { this.link.send({ type: "key_result", id: event.id, consumed }); }
				}
				if (event.type === "interrupt") void this.interrupt().catch((error) => this.warn(error));
				if (event.type === "exit") finish();
			} catch (error) { this.warn(error); }
		});
		this.runtime.setBeforeSessionInvalidate(() => this.resetUI());
		this.runtime.setRebindSession(() => this.bind());
		const unsubscribeBranch = this.footerData.onBranchChange(() => this.context());
		try {
			const initial = async () => {
				await this.bind();
				for (const diag of this.runtime.takeUnreportedDiagnostics()) this.warn(diag.message);
				if (options.modelFallbackMessage) this.warn(options.modelFallbackMessage);
				if (options.initialImages?.length) await this.session.prompt(options.initialMessage ?? "", { images: options.initialImages, streamingBehavior: "steer" });
				else if (options.initialMessage) await this.submit(options.initialMessage);
				for (const message of options.initialMessages ?? []) await this.submit(message);
			};
			await Promise.race([initial().then(() => stopped), stopped]);
		} finally {
			disconnect(); unsubscribeBranch(); this.unsubscribe?.(); this.resetUI(); this.footerData.dispose();
			this.runtime.setBeforeSessionInvalidate(undefined); this.runtime.setRebindSession(undefined);
			await this.link.close();
			await this.runtime.dispose();
		}
	}
}
