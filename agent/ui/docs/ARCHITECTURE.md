# Workspace architecture and protocol

## Ownership

```text
Native Pi CLI (Node)                        Workspace process (Rust)
  discovery, CLI flags, trust                real terminal and event loop
  AgentSessionRuntime, models, tools   -->   transcript + panes + composer
  command dispatch and extension API   <-->  native modal windows
  TypeScript component runtime         <-->  bounded styled-text surfaces
```

The Rust process never starts a provider client, interprets a slash command as a host operation, handles credentials, or executes an extension. Similarly, Node does not choose the Rust screen layout. A future GUI can reuse the host path and protocol if it implements the same session/draft/dialog/surface behavior. It would provide its own pane layout, controls, event loop and capability policy.

### Launch and lifecycle

1. `workspace.ts` resolves the managed installation and requires 1.6.0. It uses the managed Pi `setupCli` and `main`, replacing `InteractiveMode.run` for the process. The hook is deliberately version-specific: `runtimeHost` and the stock constructor's footer are internal, not part of the public extension contract. No installed Pi files are patched. Print and RPC modes never go through the hook.
2. The normal CLI creates the Pi runtime, resolves trust, and prepares initial prompts/attachments. Workspace starts the renderer after that initialization. The stock interactive renderer is not started. The workspace binds extensions with `mode: "tui"` and its own `ExtensionUIContext` so unmodified component extensions can load.
3. The host subscribes to the current session before binding extensions. It sends a snapshot of the active persisted branch, then incremental upserts for messages and tool output. On new/resume/fork, the runtime invalidation callback dismisses session UI, and the rebind callback subscribes to the new session and republishes state. Refresh the session binding on a version change; do not keep references to a disposed session.
4. On exit, Node dismisses pending dialogs, disposes components and the runtime, asks Rust to leave, and closes the socket. On disconnect Rust also restores the terminal using an RAII guard. Parent close has a bounded child shutdown wait. Startup trust screens occur before Rust; frontend-native trust settings are still a separate feature.

## Transport

A private NDJSON connection over an ephemeral IPv4 loopback listener. It is not the stock Pi RPC endpoint. Node starts Rust with inherited stdin/stdout/stderr, so terminal input is **never** multiplexed with RPC. This avoids Windows conflicts between raw console input and piped stdin. The child receives `PI_WORKSPACE_ADDRESS` and a randomly generated `PI_WORKSPACE_KEY` in its environment (not CLI arguments). The first message must be `{"type":"ready","version":1,"key":"…"}`. Node authenticates that child, stops listening and rejects other connections. Oversize or malformed frames close the connection; typical frame cap is 8 MiB. No protocol logging is enabled by default. Local trusted code can still inspect its process environment; this is not a security sandbox.

Each JSON object is one UTF-8 line. Keys are snake_case in messages; payload text may contain JSON-escaped newline characters. Messages are ordered within a direction; matching a response to a request uses IDs. Host and renderer are upgraded together for this version. The legacy `agent/ui/protocol/protocol.ts` `t`-tagged pipe stream is **not** this contract.

### Host → frontend

| `type` | Payload / semantics |
|---|---|
| `reset`, `entry` | `entries: Entry[]` replaces branch content; `entry: Entry` upserts by its stable `id`. Entry fields: `{id, role, text}`. `text` is source text/Markdown, not terminal output. |
| `context`, `status`, `notice`, `title` | `context.lines`; `status.key` and optional `text` (missing removes); `notice.text`; `title.title`. Context rows currently contain display text rather than a full typed session statistics object. |
| `commands` | `commands: [{name, description}]` replaces the slash catalog used by native composer completion. |
| `completions` | `{id, choices: [{label, description, text, cursor}]}`. A choice includes the resulting draft and a UTF-16 cursor offset, not executable code. Accept only if the corresponding request is still current. |
| `draft` | `text` replaces the native composer's draft. Host edits to a custom editor are performed in Node directly. |
| `dialog` | `dialog: {id, kind, title, message?, options?, placeholder?, prefill?, deadline_ms?}` with kind `select`, `confirm`, `input`, `editor`, or `info`. `info` is a read-only scrollable view of `message`; closing it returns an empty result or cancellation. The optional wall-clock deadline is for display; host timeout is authoritative. |
| `dismiss` | `{id}` removes one dialog without submitting a value. |
| `surface` | See the surface schema below. Upsert descriptor and frame by `surface.id`. |
| `remove_surface` | `{id}` unmounts that surface. |
| `raise`, `blur` | `{id}` brings an overlay to the active focus stack or releases keyboard focus. |
| `key_result` | `{id, consumed}` replies to a native composer shortcut interception request. Unconsumed keys continue through the local composer. |
| `expand_tools`, `quit` | `{expanded}` controls native tool-output preview; `quit` ends renderer loop. |

### Frontend → host

| `type` | Payload / semantics |
|---|---|
| `ready` | Version and launch token handshake. |
| `submit`, `interrupt`, `exit` | Submit `{text, follow_up}`; request host abort or exit. Host distinguishes built-ins, extension commands, ordinary prompts, and manual shell work. |
| `draft_changed` | `{text}` changes the host's synchronized draft cache. Do not send this for a host-applied draft unless user input actually changes it. |
| `complete` | `{id, text, cursor}` with UTF-16 cursor offset. Host can abort older providers and sends already-applied choices. |
| `dialog_result` | `{id, result}` with `value` (+ `index` for select), `confirmed`, or `cancelled`. A negative confirmation is not a transport error; an empty submitted string is not cancellation. |
| `size`, `bounds`, `focus` | Terminal `{width,height}`, surface `{id,col,row,width,height}` interior rectangle, and `{id}` of focused surface or null. Coordinates are zero-based terminal cells. |
| `component_input` | `{id,data}`. `data` is a normalized key (key, character, modifiers, press/repeat/release kind), paste text (`paste`), or mouse kind and local row/col. Node translates keys to compatible terminal sequences for existing components. |
| `shortcut` | `{id,data}` for modified keys in the native composer. Host can handle registered extension shortcuts or tool expansion before local editing. |

`test_key` and `snapshot` are test-only host messages accepted under `--workspace-test`; `snapshot` replies with a Ratatui buffer rendered by the test backend. Production never uses key injection for terminal I/O.

### Custom surface

A mount and its frame travel together. Example:

```json
{"type":"surface","surface":{"id":"custom-2","slot":"custom","title":"Extension","float":true,"hidden":false,"passive":false,"width":34,"anchor":"center","rows":[[{"text":"Pick a target","fg":"#7ec8ff","bold":true}]],"cursor":[0,14]}}
```

- Slots: `custom` (inline or float, visibly labeled), `picker` (built-in focused float, used by the stock session picker), `editor`, `header`, `footer`, `above`, `below`, or `entry` (embedded in transcript, associated using ID `entry:<entry id>`).
- `rows` is an array of rows of spans. A span has `text` plus optional `fg`, `bg` (`#rrggbb` or palette index string), `bold`, `italic`, `underline`, `reverse`. Rust never passes a span's control bytes through to the terminal. The optional `cursor: [row,col]` is relative to the interior in terminal cells.
- Floating placement supports `width`, `height`, `anchor`, `x`, `y`, `offset_x`, `offset_y`, hidden/passive state. Host resolves percentages and responsive predicates from current terminal dimensions. Ratatui clamps the window to the available region. `bounds` comes back after layout; if geometry changes, the host invalidates and renders again at that content width. Avoid resetting a size on every response if it did not change.
- Lifecycle: create the mounted component → publish frame → measure/focus → render on request or input → `done()`/unmount/dispose → restore focus. The renderer is free to show the same surface differently in a different layout. A GUI can choose a monospace surface, not a byte-for-byte terminal emulator.

## Changing the system

- **Add a native control or host action:** keep UI state and drawing in Rust; add a data-only message and document its request/response semantics. Execute Pi operations in Node. Do not add a one-off terminal byte escape to the protocol. Update both sides together and test cancellation plus disconnect.
- **Extend component compatibility:** start with an unchanged upstream or local example. Add the smallest missing `TUI` method/event or style attribute to the adapter; preserve focus, resize and disposal across nested widgets. Test asynchronous redraw, not merely the first frame.
- **Upgrade Pi:** pin and inspect the new `InteractiveMode` launch path, runtime binding and `ExtensionUIContext` declarations; run the physical smoke plus extension integration suite against it before widening the version check. Upstream documentation and the [stock reference](../PI-UI-REFERENCE.md) are the contract baseline.
- **Add a GUI:** implement protocol and layout independently. Preserve lifecycle and request IDs; implement native interactions using the GUI toolkit. Place legacy components in an embedded styled surface or report explicitly unsupported capabilities. Do not make extensions learn a GUI-only command API.
