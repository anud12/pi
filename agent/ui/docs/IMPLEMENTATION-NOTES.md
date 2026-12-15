# Implementation notes for a future frontend

This is the engineering record for reimplementing the workspace in another toolkit. The [stock Pi reference](../PI-UI-REFERENCE.md) defines the product behavior; the [protocol guide](ARCHITECTURE.md) defines what currently crosses the process boundary. Don't treat Ratatui workarounds as requirements for a GUI.

## Performance incident: editing slowed down with a long session

**Reproduction:** open a long persisted session, let it load, then type in the prompt. The saved local fixture has 965 session-file entries, 900 visible transcript entries in the benchmark projection, and 3,182,751 source bytes. The issue occurs independently of provider latency or the cost of inserting a character into the draft.

**Root cause:** the Rust redraw path walked every transcript entry on every key. It sanitized text and parsed Markdown again, built all styled rows, measured wrapped height, then passed the full document to a scrolling paragraph. Only the composer had changed. The wrapped-height pass and the render pass both walked historical content; the widget's `u16` scroll also limited how far a long transcript could be addressed. The host loop repainted after every message in a burst, and the JSON writer sent many small TCP writes per frontend event.

**Fix:** `frontend/src/workspace_transcript.rs` caches wrapped styled rows by entry index at the active transcript width. A prefix index of end-row offsets lets the viewport binary-search for the first visible entry and pass only the visible rows to Ratatui. Entry IDs map to indices; a streamed update or custom entry frame invalidates its entry, a tool expansion change invalidates tool entries, a session reset clears the cache, and a width change reflows it. The composer, caret, status, and scroll position do not invalidate historical Markdown. Scroll offsets stay in `usize` until visible rows reach the widget. Frontend input also sends one serialized JSON line per event. The main loop processes bounded bursts of host messages and terminal events before repainting rather than drawing between deltas in a queued burst (up to 64 messages or about 3 ms, then up to 32 terminal events; these are budgets, not hard real-time guarantees).

**Second issue exposed by faster input:** a native Pi custom editor can keep the previous autocomplete menu visible while newer suggestions are pending. Enter could apply a selection whose prefix/cursor belonged to an older draft, changing the command that actually ran. The host adapter now associates each displayed suggestion with the draft and cursor that produced it; it leaves the text unchanged if that selection is stale. Custom editors still use their native key/submit behavior. The Rust composer independently ignores responses with obsolete completion request IDs. Keep this stale-result protection even in a toolkit with built-in async autocomplete.

### Measurements

One before/after run on the Windows development machine, both debug builds, 20 keypresses, same saved session and 100×36 Ratatui test backend:

| Metric | Before | After |
|---|---:|---:|
| Transcript sent → first rendered snapshot | 285.55 ms | 93.90 ms |
| Key → rendered snapshot, median | 395.20 ms | 3.87 ms |
| Key → rendered snapshot, p95 | 410.72 ms | 4.05 ms |

These are loopback/render benchmarks, **not** physical key-to-screen measurements. The timing includes IPC and snapshot rendering, but excludes on-disk parsing by the benchmark script, Node session startup, model calls, and terminal paint. The separate Windows ConPTY smoke verifies real keyboard routing, floating UI, clean shutdown, and reopening the same persisted session in stock Pi and Workspace.

Run from the repo root:

```powershell
node agent/ui/workspace-benchmark.ts path/to/session.jsonl 20
```

Set `PI_UI_BINARY` to choose the build under test. Compare the same build profile, viewport, fixture, and sample count. The script reads JSONL, projects the active branch to transcript data, then drives the test renderer. It does not open a writable session or call the model. The real fixture lives at `agent/ui/benchmarks/01a27564-944f-739e-a7a1-61fb1aae48d8/session.jsonl` on the machine where it was captured and is intentionally ignored by Git. It contains real session data; don't include it in benchmark output or a public test fixture.

### Remaining scaling limits

- The transcript scrollbar is a position indicator, painted over the panel's right border so it never changes the text wrap width. It uses wrapped rows, not entry counts, and converts the bottom-relative scroll offset to a top-relative position. Scrolling uses the wheel or PgUp/PgDn; the thumb is not draggable.
- The first layout and transcript-width changes still wrap all entries synchronously, including old ones. For very large sessions, consider viewport-first loading or progressive measurement with stable scroll anchors. The cache currently retains wrapped rows for all entries, trading memory for typing latency.
- Changing an early entry recomputes later cumulative offsets, though their rows aren't rendered again. For highly mutable history consider a dynamic prefix-sum index; for normal append-heavy sessions the current vector is simple and cheap.
- A streamed edit to a very large entry still parses that entire entry. Bound per-frame work and consider block-level incremental parsing or throttled visual updates if that shows up in a profile. Not all model deltas need their own paint.
- Startup sends the projected transcript in one `reset` frame. The transport caps frames at 8 MiB; chunk/paginate large snapshots with an explicit end-of-snapshot marker before raising the guard. Do not silently drop session entries or assume one frame per session will always fit.
- Native composer drafts are currently sent in full after edits, and custom editors send full component frames. Benchmark large pastes, active input during tool output, custom editor/overlay repaint, resize, and memory separately. Consider patch messages only when measurements justify the added revision and recovery complexity.

## Known issue: intermittent UI flicker

The reported symptom is an occasional one-line jump, not necessarily a flash from the terminal. One layout jump was reproduced in the native composer: after a newline, the editor painted the empty row but the layout used Rust `str::lines()`, which omits a trailing empty line. The first character on that row then stole one row from the transcript. The layout now counts that row as soon as the newline is inserted, matching the editor; a regression test checks that typing on the new row doesn't move the transcript.

**The recording shows a different case.** Frame-by-frame analysis of the private 6.3 s recording (189 frames at 30 fps) shows a change at zero-based frame 35 (1.17 s) and the reverse at frame 159 (5.30 s). In the upper transcript only, a block moves by 28 pixels (two text rows). A user message body and the next assistant label become visible, and the rows below that region stay in place. The prompt, session pane, scrollbar, and pane geometry stay fixed during those transitions. The changed text holds for about 4.13 s, so this is not just a single partially painted frame. The persisted session has no new messages during the clip. This rules out the delayed native prompt resize as an explanation for the recording, but the recording alone can't distinguish a stable incorrect Ratatui buffer from a terminal or capture repaint issue.

**The second recording identifies an idle prompt jump.** At 3.43 s the empty shell appears (`F0`); at 3.60 s the initial transcript and extension UI appear (`F3`). At 8.73 s, without keyboard or mouse input, `F3` changes to `F7` and the two-line `team` widget switches from below to above the prompt, moving the prompt down two rows. The transcript fingerprint (`636a68d3`) and scroll position (`Back 0/24`) stay the same. `agent/extensions/subagent/team.ts` set the initial widget below the editor, but its five-second refresh omitted `placement`, which defaults to above. The initial render and every refresh now use `belowEditor`. This fixes the idle jump shown in the second video, but does not establish the cause of the earlier recording's different, transcript-only change.

To record a reproduction, launch `pi-workspace.ps1 -FrameView --continue` from the project directory. Keep the **Session** pane visible (F2, at least 70 terminal columns). Its bottom-right badge reports the frame number (`F`), the visible transcript text fingerprint (`T`), and the scroll distance from the bottom in wrapped rows (`Back`). The fingerprint comes from the composited transcript cells, not the sidebar or prompt, so the frame number can tick without changing it. It is an opt-in view and adds no timer.

For an optional local log, set `PI_UI_FRAME_TRACE` to a writable log path before launching the updated binary. The opt-in trace appends a Unix timestamp in milliseconds, frame number, terminal size, and text-buffer fingerprint after each completed draw. It does not record transcript text, keystrokes, or style and cursor changes. If the video shows a text jump while the completed text fingerprint stays stable (or no frame is drawn), investigate the terminal or capture pipeline. If the fingerprint changes, inspect transcript entries, layout, and invalidation; a fingerprint change alone doesn't tell which cells changed. Clear the variable after testing. The decoded frames contain private session content and remain ignored by Git.

## Compatibility quirks that matter when porting

| Area | What to preserve or watch for |
|---|---|
| Shared sessions and dispatch | Workspace calls the managed Pi CLI and uses its actual `AgentSessionRuntime`, store, and trust flow. `--continue` is scoped to the current project; `/resume` can toggle Current Folder / All. The same saved file must reopen in stock Pi. The shell/editor submit path is not a direct model call: commands, templates, skills, steering, and follow-up are distinct. |
| Built-in vs extension component | `/resume` reuses Pi's stock selector on a host-owned surface; it has no `custom()` label. `ctx.ui.custom()` gets a labeled inline or floating surface. Component code runs in Node, while the frontend owns bounds, z-order, focus, clipping, and input. For GUI equivalents of `select()` and `input()`, use native controls, not styled terminal rows. |
| Custom editor chrome | Workspace currently draws a `Prompt` box around the `setEditorComponent()` surface. Pi's `CustomEditor` base class paints its own top and bottom rules (as seen with `history-branch.ts`), so the borders double up. For a replacement, give one layer ownership of the frame: retain native chrome for the native editor but avoid wrapping a custom editor in a second full box. Don't strip arbitrary rule-shaped rows from extension output. |
| Async UI lifecycle | Some components redraw from timers or provider results without a keypress. Forward `requestRender()`, actual interior geometry, focus changes, and cancellation/disposal. Keep modal IDs and component IDs separate; settle pending interactions on disconnect or session replacement. In tests, verify input, update, completion, and focus restoration—not just that a first frame appeared. |
| Text and keyboard | Terminal widths are cells, not Unicode code points, UTF-8 bytes, or JS string lengths. `CURSOR_MARKER` is the installed Pi APC marker, not a byte offset; the bridge converts it to a cell position. Completion cursor offsets on the wire are UTF-16. A GUI should convert to its own cursor coordinates at the boundary. Preserve modifier/repeat/paste semantics, not just printable characters. Component ANSI styling becomes safe spans; do not execute arbitrary escape sequences from content. |
| Input scheduling | Never gate reading keys on a flag that a periodic tick continually marks dirty. Keep host-message work, input intake, and painting independently scheduled. Use bounded bursts so streaming doesn't monopolize the UI. Do not poll ahead of interactive work by a large fixed delay. |
| Windows console | A redirected stdin pipe and a console input handle are not interchangeable. The current frontend inherits real console stdio and uses a separate authenticated loopback socket. In the ConPTY test, the child explicitly opens `CONIN$` and `CONOUT$` because merely attaching a pseudoconsole can leave redirected stdio inherited. Don't infer physical keyboard support from injected events. Windows can also lock a running executable; use a separate build output and `PI_UI_BINARY` rather than terminating a live session. |
| Failure boundaries | Socket EOF, malformed/oversize frames, extension errors, command exceptions, raw mode restoration and a child dying are different failure cases. Keep terminal restoration in the frontend and session disposal in the host. A future GUI should handle a disconnected host without taking the entire window manager or session store down. |
| Version-dependent seam | The 1.6.0 entry hook replaces internal `InteractiveMode.run` without patching installed files. The public TypeScript extension API remains the extension-facing interface. A future frontend should keep the native host adapter versioned and small, not reimplement Pi's security/session/provider semantics. |

## Regression checklist for a replacement

1. Record cold load, typing p50/p95, scroll, and resize separately at several transcript sizes. Changing draft/caret must not parse old turns. Include a large single streamed tool result.
2. Test fast typing followed immediately by Enter with command completion pending. Test stale results on both native and custom editors, including Unicode cursor movement.
3. Test typing while deltas and timers are arriving. Record time to input/paint rather than time to accept a queued event. Verify keyboard routing with a real terminal as well as deterministic injected tests.
4. Check `custom()` inline and float, a timed dialog, nested focus, resize, and cleanup, then switch sessions and confirm only the new transcript's caches remain. Run at least one unchanged upstream extension and one local extension with each frontend.
5. Reopen a named saved fixture in both frontends without copying it between stores. Use temporary agent directories and block model calls in automated input tests so a misrouted key sequence can't submit to a live provider.
