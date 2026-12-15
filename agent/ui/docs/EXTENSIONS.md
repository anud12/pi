# Extend the workspace with native Pi APIs

There is no second extension SDK. Write a standard TypeScript Pi extension using `ExtensionAPI` and `ctx.ui`. The host executes the same callbacks, uses the same Pi session and model, and returns Pi's usual values. Do not speak JSON or shell out to `pi-ui` from an extension. Stock `pi`, the workspace, and a future compatible GUI decide how to present the same requests.

## Prefer native intents where possible

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("target", {
    description: "Choose a target",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      const target = await ctx.ui.select("Target", ["Development", "Staging"]);
      if (target === undefined) return;
      ctx.ui.setStatus("target", target);
      ctx.ui.setWidget("target", [`Current target: ${target}`], { placement: "belowEditor" });
    },
  });
}
```

This works without any custom component. The Rust implementation can later change a list into a pane or palette without changing the extension. Read the upstream `docs/extensions.md` for the public API; the [stock reference](../PI-UI-REFERENCE.md#4-extension-facing-ui-contract) enumerates the methods and defaults.

| Method family | Workspace mapping |
|---|---|
| `select`, `confirm`, `input`, `editor` | Native Ratatui modal windows. Host correlates replies by ID; cancellation returns `undefined` or `false`. `input` placeholder is distinct from a submitted value; `editor` supports prefill and multiline. `select`/`confirm`/`input` accept timeout and abort signal. |
| `notify`, `setStatus`, `setTitle` | Notice line, keyed footer status, and sanitized terminal title respectively. `setStatus(key, undefined)` clears one slot. |
| `setWidget`, `setFooter`, `setHeader` | Slots backed by text or mounted component frames. Widget placement is respected. Clearing a factory restores the workspace default region. Footer factories receive the native read-only footer provider. |
| `setEditorText`, `getEditorText`, `pasteToEditor` | Set/read the shared main draft. An installed editor gets normal paste input. The native composer's extension paste currently appends to the draft, without stock Pi's large-paste folding. |
| `addAutocompleteProvider` | Wrap the host's provider. A compatible custom editor uses it directly; the native composer calls it on Tab for argument/path completion. Late results do not replace a revised native draft. |
| Working indicator / theme / tool expansion | Host owns the loader state and extension themes; Rust owns placement and native colors. Extension component frames use the real Pi theme. Native chrome isn't yet fully theme-token driven. Global expansion changes default tool truncation and message/entry renderer options. |
| `custom`, `setEditorComponent`, message/entry renderers | Mount a TypeScript component on a bounded surface. See the lifecycle below. |
| `onTerminalInput` | Raw-compatible terminal data for routed component input only at present. It is not a global interceptor over native Rust controls. |

## Component emulation

An extension can call `custom()` with a factory that returns a `pi-tui` component. That component is not compiled to Rust. The factory runs in Node, requests a redraw via the injected `tui.requestRender()`, and emits styled lines for a width. Rust owns the enclosing pane, draws the border, clips what does not fit, and sends input to the focused surface. The same setup supports a component in the composer slot and a floating component.

```ts
import { matchesKey, Text } from "@earendil-works/pi-tui";

// Inside a registered command handler:
const answer = await ctx.ui.custom<string | undefined>((tui, theme, _keys, done) => {
  const content = new Text(theme.fg("accent", "Enter accepts · Esc closes"), 1, 0);
  return {
    render: (width) => content.render(width),
    invalidate: () => content.invalidate(),
    handleInput(data) {
      if (matchesKey(data, "enter")) done("accepted");
      if (matchesKey(data, "escape")) done(undefined);
    },
  };
}, { overlay: true, overlayOptions: { width: "60%", anchor: "center" } });
```

Omit `overlay: true` to take the inline composer slot. Both placements mark the Rust-owned frame with **Extension UI** and the note **Driven by ctx.ui.custom()** (shortened in narrow windows). The marker does not change the component's content or colors, and native dialogs do not show it. Multiple native dialogs and capturing floats use a focus stack. `onHandle` supports temporary hiding, focus changes and measured bounds. Use the `done` callback to finish `custom()`; the promise is tied to the component's lifetime. Do not treat overlay visibility as completion. Host shutdown or session replacement dismisses outstanding interactions and disposes mounted extensions.

### Rendering rules

1. Treat the passed width as available **content cells**, not string length or the total terminal width. Use `visibleWidth`, `truncateToWidth`, and the provided layout controls. Return readonly lines and don't mutate cached arrays. Update render caches in `invalidate()` and call `tui.requestRender()` after async state changes.
2. Use the injected theme instead of emitting terminal-specific setup sequences. The adapter decodes SGR color/attributes into spans. Raw clear-screen sequences, OSC hyperlinks, images and other terminal escapes are not forwarded from components. A GUI can render the same spans as text without emulating a whole terminal.
3. Implement `Focusable` for text input. A focused component should emit the stock `CURSOR_MARKER` at its cursor and propagate focus to embedded inputs. Rust converts the marker to a terminal-cell hardware cursor position. Input is routed as compatible key/paste sequences or local mouse coordinates. Mouse drag capture and synthesized click/double-click are not implemented yet.
4. Provide a keyboard path for closing the interaction. Component `dispose()` should stop timers, unsubscribe, and drop references. Keep normal input, paint, and shutdown handlers fast.
5. Assume only code-independent UI operations travel across the wire. Arbitrary access to `tui.terminal.write`, a renderer component tree, overlay APIs outside the passed handle, terminal color queries, or displaying terminal images is not presently supported by the shim. Prefer the public `ctx.ui` APIs whenever they cover the UI you need.

### Custom editors and renderers

`setEditorComponent` receives the genuine Pi editor theme and keybindings manager. Providing `setText`, `getText` and `onSubmit` is essential to preserve draft and submit behavior. Subclass Pi's `CustomEditor` for the stock editing engine and forward unhandled keys to it. The workspace supplies submit, draft-change, completion, exit/abort, and extension shortcut callbacks; it does not yet recreate all app-level handlers such as external editor and image paste. `getEditorComponent()` returns the original installed factory.

`registerMessageRenderer()` and `registerEntryRenderer()` mount display components in the transcript. Built-in tool results still use the workspace's native transcript formatting; `registerToolRenderer()` and Markdown transformation parity are pending. A custom widget or renderer may paint text in any frontend, but a future GUI will not automatically turn a `pi-tui` text input into a native GUI text field. Use native dialogs to leave that choice to the frontend.

## Testing an extension unchanged

| Fixture | What it verifies |
|---|---|
| Installed `timed-confirm.ts` | Native selector and exact result returned to the existing command handler |
| Installed `overlay-test.ts` | Floating component, Unicode and styles, typing, cursor/focus, callback completion |
| Installed `snake.ts` | Inline placement and redraw from a timer without user input |
| Local `agent/extensions/history-branch.ts` | Real editor replacement with focus, edit and submit integration |
| Local `agent/extensions/system-prompt-view.ts` | Rendering an existing custom entry without porting the extension |

The integration tests launch a Rust process and a real Pi session, not a mock UI extension API. The Windows smoke test launches the managed CLI and uses terminal input. See [verification](PARITY.md#verification) for the commands and the distinction between those two tests.
