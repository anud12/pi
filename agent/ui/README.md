# Pi Workspace

Pi Workspace is an opt-in Ratatui frontend for the managed Pi coding agent. Pi still owns the session, models, discovery, tools, and TypeScript extension API. Rust owns the terminal screen, transcript viewport, native composer and dialogs, session pane, and window placement. Stock `pi` is unchanged and remains the reference implementation and fallback.

**Status:** usable first workspace, not complete Pi TUI feature parity. See the [parity matrix](docs/PARITY.md) for what is implemented, partial, or missing. See [PI-UI-REFERENCE.md](PI-UI-REFERENCE.md) for the full stock-feature inventory. The current integration targets managed Pi **1.6.0**.

## Start

Requirements: Node.js 24+, Rust/Cargo, the managed Pi 1.6.0 installation under `agent/install`, and an interactive terminal. Build once:

```sh
cargo build --manifest-path ~/.pi/agent/ui/frontend/Cargo.toml --locked
```

Launch from the project you want Pi to work in (arguments are normal Pi arguments):

```sh
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON ~/.pi/agent/ui/workspace.ts
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON ~/.pi/agent/ui/workspace.ts --continue
```

In PowerShell, the launcher builds the default binary if it is missing and forwards all Pi arguments:

```powershell
& "$HOME/.pi/agent/ui/pi-workspace.ps1"
& "$HOME/.pi/agent/ui/pi-workspace.ps1" --continue
```

Set `PI_UI_BINARY` to use a different absolute path, such as a release build. If the launcher says the installed Pi version is unsupported, use stock `pi` until the integration is updated. `--help`, `--version`, print mode, and stock RPC bypass the workspace; they do not start a Ratatui renderer. Piped stdin is classified by Pi's usual CLI rules.

## What it looks like

The transcript occupies the main pane. `F2` shows or hides the session pane; narrow terminals automatically leave it out. The composer, command suggestions, status, and extension widget regions sit below the transcript. Native dialogs and extension overlays float **inside** the TUI, not in separate OS windows. An inline extension interaction uses the composer slot instead.

| Action | Key or command |
|---|---|
| Write and submit a prompt | `Enter` (`Shift+Enter` or `Ctrl+J` for a newline in the default composer) |
| Discover commands | Type `/`; Up/Down moves the suggestion selection; `Tab` completes |
| Complete an argument/path | `Tab` requests suggestions from Pi; select with Up/Down, then `Tab` applies |
| Browse default composer history | Up/Down outside suggestions |
| Queue steering / follow-up | `Enter` / `Alt+Enter` while Pi is working (terminal permitting) |
| Interrupt | `Esc` in the composer; first cancels focused dialogs or completion where applicable |
| Scroll transcript | Page Up/Down or mouse wheel |
| Toggle tool output detail | `Ctrl+O` with the native default keybinding |
| Toggle session pane | `F2` |
| Exit | `/quit`, or `Ctrl+D` on an empty native composer |

Use `/resume` to open the same searchable session picker as stock Pi. The native composer supports bracketed text paste and basic Unicode-aware editing. An extension that installs an editor can change its editing keys and behavior. The [user guide](docs/USAGE.md) details commands, persistence, platform considerations, and getting unstuck.

## Verify the extension path

The managed release already ships an example for interactive overlays. Use it unchanged:

```sh
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON ~/.pi/agent/ui/workspace.ts --offline --no-session \
  --extension ~/.pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/examples/extensions/overlay-test.ts
```

Type `/overlay-test`. The window should float over the transcript. Type `rust` into the search item and press Enter. Pi should close the overlay, display `Search: "rust"`, and return focus. If a local extension captures those same keys, reproduce in a fresh temporary agent directory as the smoke test does.

## Documentation

- [Usage and commands](docs/USAGE.md) — running, input and panes, built-ins, failure modes.
- [Extension compatibility](docs/EXTENSIONS.md) — native `ctx.ui`, component emulation, lifecycle and test fixtures.
- [Architecture and wire protocol](docs/ARCHITECTURE.md) — host seam, transport, frame schema, adding a feature or a frontend.
- [Parity and verification](docs/PARITY.md) — exact current coverage and remaining work versus stock Pi.
- [Implementation notes for porting](docs/IMPLEMENTATION-NOTES.md) — typing-lag investigation, reproducible benchmark, platform quirks, and regression checklist.
- [Stock UI reference](PI-UI-REFERENCE.md) — source-backed feature and extension API inventory for Pi 1.6.0.

## Files

| Path | Responsibility |
|---|---|
| `workspace.ts` | Opt-in managed Pi launcher and version-specific interactive entry seam |
| `workspace-host.ts` | Runtime integration, transcript projection, commands and complete `ctx.ui` method surface |
| `workspace-components.ts` | Node component lifecycle, input translation and structured styled-cell frames |
| `workspace-link.ts` | Private renderer connection and process lifecycle |
| `frontend/src/workspace.rs` | Ratatui workspace model, layout, rendering and event handling |
| `workspace.test.ts` | Integration with real Pi sessions, shipped and local extensions, and the Rust test backend |
| `workspace-console.py`, `conpty.py` | Windows physical terminal-input smoke harness |

The original `adapter.ts` / `bridge.ts` / `demo.ts` and `frontend --demo` are **legacy prototype paths**. They do not power this workspace. See the architecture guide before extending them.
