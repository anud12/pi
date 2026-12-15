# Pi terminal UI: reimplementation reference

**Reference implementation:** the stock interactive TypeScript UI in the installed Pi **1.6.0**, not this repository's Rust frontend. For the implemented workspace, see [Pi Workspace](README.md) and its [parity matrix](docs/PARITY.md). This is a behavior and compatibility checklist, not a requirement to duplicate Pi's layout or internal classes. The [source map](#source-map) points to the exact local release for details and behavior not reproduced here.

## 1. Screen and terminal behavior

| Surface | What stock Pi does |
|---|---|
| Startup | Shows version and shortcut hints, loaded resources (context files, extensions, skills, prompt templates, themes), model scope where relevant, and configuration/trust/update diagnostics. Shows setup or authentication UI when needed. `quietStartup` changes what is displayed. Resume restores the session transcript. |
| Transcript | Shows user prompts, assistant response and thinking, tool calls/results, manual shell commands, skill invocations, branch/compaction summaries, custom messages/entries, and notices/errors. Streams into existing blocks rather than appending a new row for every update. |
| Work state | Shows a working indicator while streaming, queued steering/follow-up messages, and notices/actions for retry, compaction, interruption, or a request blocked on user input. An idle agent and an agent waiting for an answer are distinct states. |
| Input area | Multiline prompt editor, autocomplete list, contextual border/indicator, extension widgets above and below, temporary selectors/dialogs/custom content. The border reflects thinking level and can indicate shell input mode. |
| Footer | Working directory, session name where available, Git branch, usage/cost and context-window usage, active model and thinking level, and keyed extension statuses. Built-in footer may be replaced. |
| Fullscreen (default) | Alternate screen, scrollable transcript with fixed input and footer; follow latest output at bottom; page/line scroll, top/end, jumps between marked messages, transcript search with next/previous and close; configurable scrollbar and wheel behavior; mouse selection/copy, clickable regions and links. Keep the viewport off the bottom when the reader scrolls back. Exit can print the transcript or a resume hint. |
| Regular mode | Renders into normal terminal scrollback; terminal owns scrolling and selection. There must be a keyboard path for interactions that support mouse in fullscreen. Switch modes via settings or `--tui-mode`. |

**Rendering details:** display-column-aware wrapping and clipping (emoji, combining characters, CJK, ANSI styles), stable resize/reflow, theme invalidation, focus and cursor placement for IME, and terminal state restoration when exiting or handing off to another program. Transcript formatting includes Markdown headings/lists/code/links, syntax highlighting, diffs, collapsible thinking and tool output, tool-specific renderers, inline image display where supported, and configurable Mermaid rendering. Render partial tool output and assistant text; finalize in place. Respect capability/configuration for truecolor, OSC 8 links, inline images, terminal title, progress and program-status reporting. See `docs/settings.md` (Terminal and display) and `docs/terminal-setup.md` for platform details.

## 2. Prompt editor, focus, and submission

- **Editing:** insertion at the cursor, multiline input (`Shift+Enter`/`Ctrl+J`), wrapping, cursor/word/line movement, deletion by character/word/to line ends, kill/yank/yank-pop, undo, character jump, and history browsing. Up/down moves inside the draft before falling back to history at its boundaries; dedicated history bindings bypass that rule. Preserve the current draft when returning from history. `Enter` submits; empty/whitespace-only submissions are ignored.
- **Paste and attachments:** bracketed paste is text, not a series of shortcut/submit events. Large pastes collapse to inline markers that expand back to text when submitted. Path completion with `Tab`, file search with `@`, and terminal/clipboard file or image inputs where supported. `Ctrl+G` normally edits the draft in the configured external editor and returns to Pi; fullscreen search can use that key for a different action when focused.
- **Completion:** `/` offers commands with descriptions and source information. The catalog combines built-ins, loaded extensions, templates, and enabled `/skill:name` commands. Some commands complete arguments (including asynchronous extension providers); the editor also completes paths. Completing a token replaces the appropriate text at the cursor without submitting the draft. Focused autocomplete/lists handle navigation ahead of transcript scroll actions.
- **Dispatch:** built-in UI commands are handled before normal prompting. `!cmd` runs a manual shell command whose result goes into conversation context; `!!cmd` keeps its result out of model context. Show output/errors and allow interruption. Prompt templates and skills expand via the host; extension commands invoke registered handlers. Do not equate every editor submission with sending a user message.
- **Busy agent:** normal submit while streaming steers the agent; follow-up is separate (default `Alt+Enter`, `Ctrl+Q` on Windows/WSL) and waits until current work finishes. Show both queues; dequeue restores text to the draft (`Alt+Up`, `Alt+Q` on Windows/WSL). Abort restores queued messages. Compaction also queues ordinary prompts; extension commands can still execute. Keep these delivery decisions on the host side.
- **Focus:** route to the active editor/list/dialog/overlay; restore prior focus when it closes. `Esc` can dismiss UI or abort work depending on context. `Ctrl+C` can copy a selection, cancel a focused selector, or clear/exit the main editor; `Ctrl+D` exits at an empty main editor but otherwise may edit or act on a focused list. The action and focus context, not a global switch on key codes, determine the meaning.

### Keybinding compatibility

Pi binds **named actions** in `<agent-dir>/keybindings.json`. A value replaces the default with a key or array; `[]` disables the action. `/reload` reloads the bindings; `/hotkeys` shows the active mappings. `docs/keybindings.md` is the action/default inventory: editor movement/editing, submit and select, fullscreen scroll/search/jump, session picker/tree actions, model and thinking actions, queues, and platform-specific defaults. Common defaults: `Ctrl+L` model picker, `Ctrl+P` cycle models, `Shift+Tab` cycle thinking, `Ctrl+T` toggle thinking visibility, `Ctrl+O` expand tool output, `Ctrl+X` context-sensitive copy. Keep modifier-aware input and different bindings per focused context. Unsupported terminal key combinations need alternatives (notably on Windows/WSL and where Kitty keyboard features are unavailable).

## 3. Commands and associated screens

| Command(s) | UI behavior |
|---|---|
| `/settings` | Settings list and sub-selectors for application behavior and presentation; current values, changes and persistence. Includes theme, TUI mode, image display, queue/compaction preferences, and more. |
| `/model [provider/model]`, `/thinking [level]` | Direct selection when matched or open a selector. Model search, active selection, persisted default where requested; thinking levels depend on model. |
| `/scoped-models` | Search/filter models, toggle individual models or whole providers, bulk enable/clear, reorder cycle order, save scope. |
| `/login [provider]`, `/logout` | Authentication type/provider selection, interactive prompts, browser/link and OAuth code flows where supported, status/errors and cancellation. Keep credentials and provider operations in the host. |
| `/new`, `/resume`, `/name [name]`, `/session` | Start, resume, rename/show name, inspect session stats. Resume picker supports searching, sort and named/path views, rename/delete, and cross-directory session handling. Rebuild the transcript when switching. |
| `/tree`, `/fork`, `/clone` | Navigate branches with search/filter/fold/labels, copy a selected message, and handle branch-switch summary prompts. Fork from a selected earlier user message; clone at the current position. |
| `/compact [instructions]` | Manually compact; show work, completion or error and any resulting summary. |
| `/copy`, `/export [path]`, `/import <path>`, `/share`, `/bug [description]` | Copy last assistant text; export HTML/JSONL; import JSONL; share a session link; prepare a private bug report. Show confirmations, output paths/links and errors where applicable. These operations are not ordinary prompts. |
| `/trust`, `/reload` | Manage project trust; reload resources/settings/keybindings and rebind UI/extension state. Report discoveries and failures. |
| `/hotkeys`, `/changelog`, `/quit` | Show effective shortcuts, show changes, exit and restore the terminal. |
| `/debug` | Diagnostic command in the submit handler; writes a debug log. Treat internal extras/easter eggs as lower priority than documented commands. |
| `/mcp`, `/llama` | Standard-release commands registered by bundled extensions, not entries in the hard-coded TUI command table. MCP server controls and configured llama.cpp router management. Discover them like other extension commands. |
| Extension commands, templates, `/skill:name` | Populate dynamically for the current host/session. Keep command names, argument completion, descriptions and invocation routing in sync after reload. |

`dist/core/slash-commands.js` lists the unconditional interactive command catalog; `setupEditorSubmitHandler()` also handles diagnostic/internal commands. Do not use the documented command list as a substitute for the live catalog.

## 4. Extension-facing UI contract

Extensions stay in TypeScript. `ctx.ui` is an `ExtensionUIContext`; `ctx.hasUI` means dialogs are supported, **not** that terminal components are supported. `ctx.mode` is `"tui"`, `"rpc"`, `"json"`, or `"print"`. The table describes the **interactive TUI** behavior unless noted otherwise.

| Method | Contract to preserve |
|---|---|
| `select(title, options, opts?)` | String list; resolves to the selected string or `undefined` on dismissal. |
| `confirm(title, message, opts?)` | Yes/no dialog; resolves to boolean (`false` on dismissal). |
| `input(title, placeholder?, opts?)` | Single-line text entry; placeholder is a hint, not prefill. Distinguish a submitted empty string from cancellation (`undefined`). |
| `editor(title, prefill?)` | Temporary multiline editor; returns edited text, or `undefined` on dismissal. Distinct from the main composer and from the external editor shortcut. |
| `notify(message, type?)` | Nonblocking feedback with `info` (default), `warning` or `error` severity. Not a keyed footer slot. |
| `setStatus(key, text)` | Set/replace one keyed footer status; `undefined` removes that key without erasing others. |
| `setWidget(key, content, options?)` | Set/replace/remove keyed content. `content` is `string[]`, `(tui, theme) => Component`, or `undefined` to clear. `placement` is `aboveEditor` (default) or `belowEditor`. |
| `setHeader(factory)` / `setFooter(factory)` | Replace startup header above chat, or replace footer. Pass `undefined` to restore built-in content. Factories receive `(tui, theme)`; footer additionally receives read-only data with `getGitBranch`, `getExtensionStatuses`, `getAvailableProviderCount`, and `onBranchChange` (returns unsubscribe). |
| `setTitle(title)` | Set the terminal window/tab title. |
| `setWorkingMessage(message?)`, `setWorkingVisible(visible)`, `setWorkingIndicator(options?)` | Configure streaming loader text, visibility and animation. Omitted message/options restore defaults; custom `frames` are styled by the caller, `[]` hides the indicator, one frame is static, `intervalMs` controls animation. |
| `setHiddenThinkingLabel(label?)` | Change the collapsed thinking placeholder; no label argument restores the default. |
| `custom<T>(factory, options?)` | Give a temporary component input ownership inline or in an overlay. Factory is `(tui, theme, keybindings, done) => Component \| Promise<Component>`. `done(result)` completes the interaction, resolves the promise and disposes the component. See lifecycle and options below. |
| `onTerminalInput(handler)` | Subscribe to raw terminal input; return `{consume?, data?}` to consume or rewrite it. Returns unsubscribe. Modifier sequences and paste information matter here. |
| `pasteToEditor(text)`, `setEditorText(text)`, `getEditorText()` | Insert as a paste (use normal paste handling), replace the draft, and read the draft respectively. These affect the main editor, not a dialog. |
| `addAutocompleteProvider(factory)` | Stack `(current) => provider` wrappers on the existing provider. Preserve fallback and completion application. A provider gets lines, cursor position, an abort signal and optional `force`; returns `{items, prefix}` or `null`. Items have `value`, `label`, optional `description`. `applyCompletion` returns new lines and cursor position. There are also trigger characters and an optional file-trigger hook. Drop stale results after edits or focus changes. |
| `setEditorComponent(factory)` / `getEditorComponent()` | Install/read the factory for the main editor replacement. `undefined` restores default. Factory receives `(tui, editorTheme, keybindings)` and returns `EditorComponent`; follow the editor contract below. |
| `theme`, `getAllThemes()`, `getTheme(name)`, `setTheme(nameOrTheme)` | Access active theme; list names/paths; load without switching; apply by name or `Theme` object (returns `{success, error?}`). Theme includes semantic ANSI styling, concrete colors and appearance. Theme changes invalidate dependent component output. |
| `getToolsExpanded()` / `setToolsExpanded(expanded)` | Read/change the global expansion state used by tools and extension renderers. |

`select`, `confirm` and `input` accept `opts.signal` (dismiss programmatically) and `opts.timeout` (milliseconds; live countdown in the TUI). The temporary multiline `editor` does not take these options in this release. Use request IDs, dismiss the right dialog, settle once on any terminal outcome, and restore the previous dialog or editor when closing. Extensions can also observe `ui_prompt_start` / `ui_prompt_end` lifecycle events.

### Components, overlays, and editor replacements

- `Component` renders `readonly string[]` for the supplied cell width and implements `invalidate()`. Optional handlers: `handleInput(data)`, `handleMouse(event)`; component flags include `wantsKeyRelease` and `capturesViewportInput`. Do not mutate returned arrays. Injected `tui.requestRender()` must work **even when no user input is arriving** (async updates and animations); layout/width and theme changes also require new frames. Factories may return a component with `dispose()`; clean up on replacement, dismissal or host teardown.
- `Focusable.focused` updates as focus changes; pass it to wrapped input controls. For existing Pi components, the cursor marker in 1.6.0 is `\x1b_pi:c\x07`, **not** the prototype's `\x01`. Interpret cursor and fake-cursor markers at cell coordinates without printing them; position the hardware cursor for IME even when drawing a fake cursor. Preserve/sanitize supported ANSI styles and hyperlinks, and prevent arbitrary component output from accidentally taking over terminal control.
- Fullscreen mouse handlers receive normalized events; contracts include handled/unhandled, drag capture, focus/render requests. Unhandled wheel events can scroll the nearest scroll view; unhandled primary drags can select transcript text; links take precedence over enclosing mouse regions.
- `custom()` takes `overlay`, `overlayOptions` (object or dynamic callback), `onHandle`, and optional `blocked: {kind, message}` (`question`, `permission`, or `auth`). An inline component takes the interactive slot; an overlay draws above existing content. Support layering, focus restoration, absolute/percentage size/position, anchors, offsets, margins, responsive visibility and non-capturing overlays. The handle can hide temporarily (`setHidden`), query visibility/focus/bounds, focus/raise or unfocus; finish `custom()` with `done()`, not permanent `hide()`. Blocking inline prompts report status while visible; blocking overlays report it until completion, including while hidden.
- `EditorComponent` requires `getText`, `setText`, and `handleInput` plus the component contract. Host wires `onSubmit`/`onChange`; optional hooks cover history, insertion at cursor, expanded paste text, autocomplete provider/list sizing, border color and padding. Pi's `CustomEditor` base class preserves app shortcuts; overrides delegate keys they don't own to it. A paint-only editor replacement is not compatible with this contract.
- The injected `TUI` is itself part of the compatibility surface, not just `requestRender`: it exposes terminal/mode, component tree, overlay and focus operations, input listeners, cursor/clear-on-shrink controls, color observations/queries, and renderer lifecycle. See `pi-tui/dist/tui.d.ts` and the `Terminal` declaration. Built-in controls extensions import include `Text`, `Markdown`, `Image`, `Input`, `Editor`, `SelectList`, `SettingsList`, `ScrollView`, loaders, `MouseRegion`, and layout containers. Prefer executing them in Node rather than porting each extension into the renderer.

### Extension registrations that affect the UI

| API | UI consequence |
|---|---|
| `pi.registerCommand(name, {description?, getArgumentCompletions?, handler})`; `pi.getCommands()` | Adds slash command and optional sync/async argument completion. The handler gets raw argument text and `ExtensionCommandContext`. Preserve host resolution of name collisions and invocation names; do not infer them from registration strings alone. |
| `pi.registerShortcut(key, {description?, handler})` | Adds a host-side action bound to a key. Respect registration, conflicts, focus/input precedence and active keybinding hints. |
| `pi.on("input", handler)` | Host input hook can transform/handle user input; keep it in the submit pipeline. It is not the same as a raw terminal listener. |
| `pi.sendUserMessage(content, options?)` / `pi.sendMessage(message, options?)` | Inject user or custom messages through the host. Preserve display flag/type/details, text/image content for user messages, and delivery semantics. Displayed custom messages can use registered renderers. |
| `pi.registerMessageRenderer(customType, renderer)` / `pi.registerEntryRenderer(customType, renderer)` | Provide components for visible custom messages and persisted custom entries, including replay. A renderer may return `undefined`; preserve normal fallback behavior. Options include expansion and keybinding hints, plus output padding for message renderers. |
| `pi.registerMarkdownTransformer(fn, options?)` | Transform Markdown before rendering for specified surfaces. Context has message type, width, streaming state and optional persisted identity/timestamp. Defaults to user, assistant and assistant thinking; can opt into custom, summary and changelog surfaces. |
| `pi.registerTool(def)` rendering hooks; `pi.registerToolRenderer(resolver)` | Custom call/result views, optional default/self shell, partial args/results, error/expanded state, reusable component and per-call state. Resolver can wrap/select renderers from other registrations or built-ins. Preserve default fallback and configured `keyText`/`keyHint` rather than baking shortcut text into output. |

## 5. Choosing a process boundary

These interfaces have different purposes. Do not treat them as equivalent:

1. **Stock interactive mode:** the complete behavior above. The Node host runs the session, commands, registrations and components in the same process as its UI.
2. **Stock `pi --mode rpc`:** JSONL commands and session events with `extension_ui_request`/`extension_ui_response` on the same connection. It supports select/confirm/input/editor (correlate by `id`), notifications, keyed statuses, text-only widgets with placement, title and draft set. It does *not* expose stock TUI component factories, raw-input interception, editor readback/replacement, custom autocomplete or theme switching. `custom()` returns `undefined`; TUI-only methods can be no-ops. It exposes session/model/prompt operations and a discoverable command catalog, not all interactive command handlers or screens. Read `docs/rpc-commands.md` and `docs/rpc-extension-ui.md` before using it as a backend.
3. **Legacy `agent/ui` prototype (`adapter.ts` / `bridge.ts`):** separate intent/event JSONL protocol; Rust draws transcript, basic editor/dialogs, header/footer/widget/status lines and custom line blocks; adapter translates only some calls. It is opt-in, not the stock launch path. The current adapter has a single-line substitute for `editor()`, flattens widgets/status, conflates notification and status rendering, and does not implement dialog timeout/cancellation. Factories receive stubs (no real `requestRender` or keybindings); header/footer/editor use fixed widths, and custom input forwarding loses information. It is not a parity baseline. The headless check reported in commit `1154728` exercised the renderer protocol with injected keys; it did not verify physical keyboard input or a stock Pi session end to end.

4. **Pi Workspace (`workspace.ts`):** the managed Pi host binds a structured `ctx.ui` implementation and sends session state, dialogs, and styled component surfaces to the Ratatui frontend. See the [workspace protocol](docs/ARCHITECTURE.md). It does not use either stock RPC or the legacy adapter.

### Recommended split for a rewrite

- **Node owns semantics:** session/model state and operations, command discovery/parsing/invocation, extension lifecycle/hooks, and execution of TypeScript component factories. **Renderer owns presentation:** terminal I/O and capability detection, layout/hit-testing/focus, transcript viewport and native controls. Decide who owns the draft; if renderer-owned, explicitly represent text get/set/paste and autocomplete over the boundary. Do not let the protocol accidentally create two authoritative drafts.
- **Use data for native UI:** initial snapshot plus streaming updates, stable transcript/call IDs, queue/model/session/context state, keyed widgets and statuses, modal IDs with distinct cancellation and values (`false`, empty text, and dismissal), completion requests tied to a draft revision, and typed action/submit events. Support disconnect, reload and cancellation so callbacks/promises never hang indefinitely.
- **Bridge legacy components deliberately:** mount/unmount, measured bounds, focus/blur, input (including modifiers, repeat/releases, paste and mouse), invalidation-driven frames, styles, cursor, and overlays. Keep the TypeScript callbacks local; transmit the minimum presentation and event data. Document any part of `TUI`/`Terminal` that is unsupported rather than silently pretending to implement it.

### Acceptance checklist

1. Real terminal: type/edit a multiline draft, use history, paste text/images as supported, complete a file and an extension command argument, then submit. Verify resize, Unicode/IME and terminal restoration. Test regular and fullscreen separately.
2. Stream an answer and a partial tool result. Scroll away and back, search/copy, toggle tool/thinking expansion, steer, follow up, dequeue, and interrupt. Reopen a session and check the same transcript components replay.
3. Exercise `/model`, `/settings`, `/resume`, `/tree` and a bundled or local extension command through the same composer. Test a host error and a command that opens another prompt.
4. Exercise every dialog with success and cancellation; cover empty input, negative confirmation, timeout, abort, and overlapping prompts. Verify independent status/widget keys and placement.
5. Run representative unmodified extensions for custom footer/widget, async custom screen/overlay, keyboard shortcut/autocomplete, custom editor, custom tool/message/entry rendering and theme changes. Verify redraw without keypress, clean disposal, and focus/IME after closing a component.
6. Run a real Node-host-to-renderer round trip with terminal input. An injected-key/NDJSON test is useful for protocol regression, but does not check terminal input, command routing, or the host's extension lifecycle.

## Source map

The installed package directories are under `agent/install/releases/1.6.0/node_modules/@earendil-works/`. They are local release artifacts, not tracked in this repo.

| Location relative to package | Use |
|---|---|
| `pi-coding-agent/docs/{usage,slash-commands,keybindings,settings,terminal-setup,themes}.md` | User-facing behavior, default actions and settings. |
| `pi-coding-agent/docs/{extensions,tui}.md` | Contracts, examples and mode distinctions. Useful sections: Custom UI, Custom Rendering, Mode Behavior, registration APIs. |
| `pi-coding-agent/dist/core/extensions/types.d.ts` | Exact installed `ExtensionUIContext`, `ExtensionAPI`, event and renderer types. |
| `pi-coding-agent/dist/modes/interactive/interactive-mode.js` | Submit routing, extension context construction, focus and dialog lifecycle, streamed events, selectors, session and queue handling. Search for `setupEditorSubmitHandler`, `createExtensionUIContext`, `showExtensionCustom`, `handleEvent`, `setupKeyHandlers`. |
| `pi-coding-agent/dist/modes/interactive/{components,chat-viewport.js,tui-renderer.js}`; `dist/core/{slash-commands.js,footer-data-provider.d.ts}` in the same package | Screen behavior, view layout, command catalog and footer-data contract. |
| `pi-tui/dist/{tui,editor-component,autocomplete,terminal}.d.ts`; `pi-tui/dist/components/` | Component/overlay/terminal/editor contracts and implementations of individual controls. |
| `pi-coding-agent/docs/{rpc,rpc-commands,rpc-extension-ui,json}.md` and `dist/modes/rpc/rpc-types.d.ts` | Stock headless RPC payloads, capabilities and streamed session events. |
| `pi-coding-agent/examples/extensions/` | Compatibility fixtures: `commands.ts`, `github-issue-autocomplete.ts`, `timed-confirm.ts`, `custom-footer.ts`, `widget-placement.ts`, `overlay-qa-tests.ts`, `modal-editor.ts`, `message-renderer.ts`, `entry-renderer.ts`, `built-in-tool-renderer.ts`, `rpc-demo.ts`. |
