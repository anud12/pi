# session-mirror

Mirrors the conversation between pi windows attached to the **same session file** — e.g. two windows that both `/resume`d a session, or a main window plus a window opened from a subagent result. Everything one window sees (your own messages included) appears in the others as it happens.

## How it works

- Each window tails its session file with the event-driven helper `subagent/tail.ts` (`fs.watch` wake-ups plus a slow fallback interval for missed events).
- **Peer detection**: an entry missing from the local session manager at tick time came from another process — local writes land in the manager synchronously with their file append, so no double-check cycle is needed and mirroring is immediate (~ms).
- Peer entries are re-sent locally as display custom messages (`customType: "session-mirror"`) rendered with the real chat components.
- **Loop-safe at any window count**: mirror messages carry the `session-mirror` custom type and are skipped on the tailing side, so mirrored content never bounces back.
- Granularity is per session entry; compaction, label, and branch entries are skipped.

## What gets mirrored

| Source | Sibling rendering |
| --- | --- |
| User message | `UserMessageComponent` (same bubble as the main chat) |
| Assistant reply (completed) | `AssistantMessageComponent`, honoring `hideThinkingBlock` |
| Tool call + result | A `ToolExecutionComponent` per `toolCall` block, updated **in place** when the matching `toolResult` entry arrives; built-in per-tool renderers (`bash`, `read`, `edit`, …) are preloaded so boxes look exactly like the main chat's |
| Live streaming | The owner writes `<session>.stream.json` (throttled to 150ms); siblings show the in-flight reply as an `aboveEditor` widget, clamped to a viewport-tail height (`TailClamp`) — pi caps *string* widgets at 10 lines, so long thinking blocks would otherwise overflow and stop repainting |

Display settings are read from pi's settings files (user, then project when trusted) so siblings render like the owner's chat: `hideThinkingBlock`, `terminal.showImages` / `imageWidthCells`, `outputPad`, `markdown.codeBlockIndent`.

## Files

- `index.ts`: the extension — tail, peer detection, mirror renderer, streaming widget, settings reader.
- `show.mjs`: render harness — feeds a synthetic turn (assistant text + tool call, result, follow-up) through the mirror renderer and prints what a sibling window would display. Run `node --experimental-strip-types show.mjs`.
- `test/mirror.test.mjs`: run `node --experimental-strip-types --test test/*.test.mjs`.
- `node_modules`: junction to `../subagent/node_modules` for package resolution (git-ignored).

## Notes

- Streaming text is live via the widget; the final assistant message still arrives as a mirrored entry when it completes.
- Steering and joins from a sibling work through the `subagent` extension's mailbox/registry (see `../subagent/README.md`); clicking a `subagent_call` / `subagent_join` result header opens the live watch overlay for the child session in the current window, which renders the same `<session>.stream.json` side-channel this extension writes as a live overlay tail.