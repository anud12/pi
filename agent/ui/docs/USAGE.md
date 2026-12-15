# Use Pi Workspace

## Work in a project

Build and start the launcher using the [quickstart](../README.md). Launch it from your project directory, just as with `pi`; avoid changing into the frontend's Cargo directory to start a coding session. The build directory is unrelated to the agent's working directory. Stock Pi still resolves project trust, startup arguments, installed providers, settings, and discovered resources before the workspace starts. To set up credentials or update Pi, use the usual `pi` command.

Examples (POSIX shell; substitute `"$HOME/.pi/agent/ui/workspace.ts"` in PowerShell):

```sh
node ~/.pi/agent/ui/workspace.ts --continue
node ~/.pi/agent/ui/workspace.ts --offline --no-session
node ~/.pi/agent/ui/workspace.ts --extension ./my-extension.ts
```

`--offline` is for Pi's offline behavior; it is not a network sandbox for extensions. `--no-session` uses normal Pi in-memory semantics. Setting `PI_CODING_AGENT_DIR` changes the agent data and discovery directory, not the managed package or Rust binary location. The launcher reports incompatible managed releases instead of automatically upgrading or downgrading Pi.

## Navigate the screen

- **Transcript:** renders messages incrementally. Page Up/Down and the wheel scroll by transcript rows from the bottom. Tool results show a short preview by default; `Ctrl+O` expands. Full text search, prompt jumps, and mouse text selection are not implemented yet.
- **Session pane:** `F2` toggles the side pane, which shows path, branch, active model and thinking, context estimate when available, message and tool-call counts, total tokens, and estimated cost. It hides when the screen is narrow. Panes aren't draggable or resizable independently yet.
- **Composer:** type or paste text. Left/Right moves by grapheme, Home/End goes to line boundaries, and Up/Down navigates command suggestions or in-memory history. `Shift+Enter` and `Ctrl+J` insert a newline. At present, Up/Down in the native composer doesn't provide stock Pi's visual-row cursor movement. The main draft is separate from dialog input. A custom editor such as `history-branch.ts` can take over the slot and provide its own behavior.
- **Floating windows:** a focused dialog or extension overlay receives input before the composer. `Esc` cancels a native dialog; with an extension component, the component decides how to handle it. If two interactions overlap, closing the active one restores the previous one. Non-capturing overlays can display without taking focus.
- **Notifications and status:** keyed statuses are shown together without one extension replacing another's slot. A notification appears in a separate notice line (latest wins). Above/below-editor widgets are separate sections. A custom footer replaces the default status row and can choose to include extension statuses itself.

## Submit work and commands

Type a prompt and press Enter. Pi runs the regular prompt pipeline, including input hooks, skills, prompt templates and extension commands. While streaming, Enter steers; `Alt+Enter` sends a follow-up. Some terminals reserve Alt combinations. `/` shows the current catalog. For arguments and paths, use Tab to fetch completion results, Up/Down to choose, and Tab again to apply. A completion changes the draft and does not submit it. `Esc` first dismisses completion if open; otherwise Pi interrupts the active run or shell command and restores queued messages to the draft.

`!command` runs a manual shell command using Pi's shell execution and includes its result in normal conversation context. `!!command` keeps the result out of model context. These aren't slash commands or model messages. Review commands before executing them.

| Command | Workspace behavior |
|---|---|
| `/model [provider/model]`, `/thinking [level]` | Direct match or native selector; no model credentials are collected by Rust. |
| `/new`, `/resume`, `/name [name]`, `/session` | Start, resume, or name a session. `/session` opens a scrollable report with the saved file and ID, model/context, message and tool counts, token and cache usage, and estimated cost. Press `Esc` or `Enter` to close it. `/resume` opens Pi's stock searchable session picker inside the workspace. `Tab` toggles Current Folder / All; it uses the same session directories, filters, sorting, and rename/delete actions as stock Pi. |
| `/fork`, `/clone`, `/tree` | Fork from an earlier prompt, fork at current position, or navigate to an entry. Tree navigation is flattened and does not offer branch summarization UI. |
| `/compact [instructions]` | Compact using the Pi session, with progress/status sent to the workspace. |
| `/copy`, `/export [path]` | Use Pi's clipboard implementation for the last assistant text; export HTML via Pi. |
| `/reload` | Reload session resources and extension UI; refresh command completion. |
| `/hotkeys`, `/quit` | Show a workspace key summary or close and restore the terminal. |
| Extension commands, templates, skills | Discovered by Pi and executed in Node using the standard APIs. |

`/settings`, `/scoped-models`, `/login`, `/logout`, `/trust`, `/import`, `/share`, `/bug`, `/changelog`, and `/debug` are currently stock Pi workflows. Workspace reports these as stock-only rather than silently sending them to the model. Provider-specific bundled extensions can add commands that are not on this list; their UI compatibility depends on which APIs they call.

## Troubleshooting

| Symptom | Check |
|---|---|
| `ENOENT` or renderer never connects | Build Cargo in the repository's `agent/ui/frontend` directory; verify `PI_UI_BINARY` if set. The launcher starts `target/debug/pi-ui` or `pi-ui.exe` by default. |
| Classic CLI output or no alternate screen | Workspace attaches only to the interactive branch. Check both stdin and stdout are a terminal; do not pipe a prompt into this launcher to start the workspace. |
| Unsupported release | The version guard is intentional. Use stock Pi or update the launch integration and rerun tests against that release. |
| No model | Use stock Pi to authenticate/configure; `/model` only lists currently available models. The UI can be tested offline using extension commands without sending a model prompt. |
| Extension widget looks clipped | Component width is measured in cells, not bytes. Float/inline windows can be smaller than stock Pi's screen. Widen your terminal or see the [extension guide](EXTENSIONS.md) for sizing. |
| An extension works only in stock Pi | Check the [parity matrix](PARITY.md) and whether it uses renderer internals, mouse capture, image protocols, or unimplemented app controls. Include the extension name, key or command, terminal and platform in a report. |
| A view or input is stuck | Close focused dialogs with Esc, then `/quit`. If the backend disconnects it should leave the alternate screen and restore terminal modes; on POSIX, `reset` can recover the display after a force-kill. Do not expect any app to restore a terminal after an uncatchable process kill. |

Stock Pi and Workspace open the **same session files** (normally under `~/.pi/agent/sessions`), not copies. Run either from the same project directory with `--continue` to reopen its most recent session. If a session was created in another project, open `/resume` and press `Tab` to switch from Current Folder to All. Both launchers honor Pi's normal `--session-dir` and agent-directory overrides; use the same overrides on both if you use a nondefault store. `--no-session` disables persistence. Avoid editing the same session concurrently from two clients.
