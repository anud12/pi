# Stock Pi parity and verification

This matrix describes the new workspace path, not the legacy intent demo. “Implemented” does not mean pixel-identical and does not guarantee every extension combination. [PI-UI-REFERENCE.md](../PI-UI-REFERENCE.md) describes the target surface in more detail.

| Area | Status | What remains / important differences |
|---|---|---|
| Managed launcher, discovery, trust, resources and session storage | Implemented via Pi 1.6.0 | Version-specific adapter. Stock trust/config workflows can run before Rust or remain stock-only. |
| Workspace layout | Implemented | Transcript, optional session side pane, composer, widget/footer regions and an overlay stack. No user-defined pane files, docking, tabbed sessions, dragging/resizing panes, or GUI frontend yet. |
| Default editor | Partial | Basic multiline text, history, cursor movement, paste, completion; no full named actions, undo/kill ring, wrapped-row Up/Down, clipboard images or external editor handoff. No large-paste collapse. |
| Commands and submission | Partial | Host routes the documented implemented subset, extension commands/arguments, templates and skills. Full stock settings/login/trust/import/share/debug command workflows still pending. |
| Streaming and queues | Partial | Incremental message/tool upserts, basic work and queue status, steer/follow-up, and restoring queued text on interrupt. Headless regression suite uses no live model provider; provider-specific streaming/compaction/retry combinations need end-to-end coverage. |
| Transcript | Partial | Markdown projection, wrap/scroll/follow, custom display hooks, and tool truncation. Full tool renderers and diffs, collapsible thinking, transcript search/selection/link hit-testing, prompt jumps, and inline images/Mermaid are not at parity. |
| Session screens | Partial | New, resume, rename, compact, fork, clone, flat branching, copy/export HTML. Resume reuses the stock session picker and stores; the stock branch picker and JSONL import/export management are still pending. |
| Dialogs | Implemented common contract | Select/confirm/text/multiline, nesting, cancel/absent value distinction, abort and timeout (including countdown). Exact stock selector mechanics and terminal blocked-status reporting are not mirrored. |
| Header/footer, widgets, title, statuses, notices | Implemented common contract | Keyed status and widget placements, component factories, title, a single notices line. Host supports theme changes for component styles; Rust native chrome isn't themed like stock Pi, and notification history is pending. |
| `custom()` / component rendering | Partial | Inline/floating modes, styled spans, configurable position and bounds, focus/handle, async repaint and disposal. Missing full `TUI`/`Terminal` implementation, overlay margins, click/drag-capture parity, native image escapes, and global raw input interception. |
| Custom editor / keybindings / shortcuts | Partial | Uses genuine host theme/keys, submit and draft hooks, autocomplete, and common actions. Native composer does not honor every `keybindings.json` action. A component replacement may implement more editing behavior than the native composer. |
| Message and entry render hooks | Partial | Renders registered custom messages/entries into the transcript, including a real local fixture. Tool `renderCall`/`renderResult` and Markdown transformation registrations are not yet bridged. |
| Terminal and platform behavior | Partial | Alternate screen, raw input, keyboard/mouse handling and restoration on normal shutdown. Real Windows ConPTY tested. Regular scrollback mode, advanced terminal capability negotiation, suspension, clipboard-image handling, and broad platform/IME coverage remain. |

## Verification

Run from the root of this repo:

```sh
cargo build --manifest-path agent/ui/frontend/Cargo.toml --locked
cargo test --manifest-path agent/ui/frontend/Cargo.toml --locked
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test agent/ui/workspace.test.ts
```

The Node suite exercises a real isolated Pi session with a Ratatui subprocess. It tests cell styles and cursor columns, command invocation into an unmodified native extension dialog, a floating overlay taking and returning focus, inline timer-driven redraws, the local installed editor replacement, registered entry rendering, a session-originated transcript entry, searching and resuming a saved session through the stock picker, and clean exit. Rust uses its test backend for these snapshots. They are assertions about rendering and input routing, not a physical keyboard test.

On Windows, run:

```powershell
python agent/ui/workspace-console.py
```

This test attaches the unmodified managed CLI path to a ConPTY, gives the Rust process real console handles, types `/overlay-test`, observes the float, types `rust` and submits, observes the result, and types `/quit`. It also opens a persisted fixture with `--continue`, renames it in Workspace, and verifies that stock Pi sees the change when continuing the same session. It uses a temporary working directory and agent directory, `--offline`, and an installed example extension. It does not need a model or network. A passing test is evidence for the tested physical path; it does not certify every terminal or key protocol.

For user acceptance on a machine with a model configured:

1. Run a small prompt that streams text and a harmless tool result; scroll up during streaming, toggle expanded results, and send a follow-up. Interrupt a later prompt and check the queue is restored to the draft.
2. Test typing Unicode and using IME, resize while an extension window is open, and verify focus returns after a nested dialog closes. Test the same extension in stock Pi without modifying it.
3. Resume from disk, fork/clone, and inspect projected messages and extension entries. Check canceled model/session selections leave the old choice intact.
4. Exercise your platform's keyboard, mouse, terminal theme, clipboard and terminal restoration. Compare discrepancies against the matrix; do not treat an untested feature as complete.

## Path to feature parity

1. Implement full named input actions, ownership of keyboard/mouse/clipboard and external-editor handoffs; replace simplified settings/session/model screens with native data-driven views.
2. Extend the transcript schema from text upserts to typed content blocks and tool presentation state. Add streaming, replay and render hooks for the same stable IDs. Add search, selection, links, images and thinking controls.
3. Expand component emulation for the exact `TUI` API guarded by frontend capabilities, especially overlay lifecycle, mouse capture and nested composition. Use upstream overlay tests as fixtures, not a second extension dialect.
4. Add configurable pane layouts and a frontend capability handshake. Build the first GUI against that protocol, and rerun the same semantic extension tests in both frontends.
