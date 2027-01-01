# Personal Pi subagents

A Pi extension providing the `subagent` tool and embedded agent definitions. Pi discovers this package automatically from `~/.pi/agent/extensions/subagent`; run `/reload` after changes.

## Files

- `index.ts`: tool registration and result rendering (based on Pi's bundled subagent example).
- `async.ts`: the async split — `subagent_call` / `subagent_join`, the per-status listing tools, and the clickable result blocks.
- `runner.ts`: subprocess execution and task scheduling.
- `chat.ts`: shared nested-chat renderer (expanded tool results and the watch overlay).
- `watch.ts`: in-window watch overlay and the resumed-session window launcher.
- `registry.ts`: cross-process registry of running children (`running.ndjson`).
- `tail.ts`: event-driven file-tail helper (`fs.watch` + fallback interval).
- `results.ts`: result types and formatting helpers.
- `permissions.ts`: deny-by-default tool, command, and subagent policy hooks; see [PERMISSIONS.md](PERMISSIONS.md).
- `selector.ts`: `/agent` command for applying an agent to the current session.
- `agents.ts`: `AgentDeclaration` type, registry and project package discovery.
- `agents/*.ts`: one file per embedded agent, containing its model, permission rules, and prompt.
- `pi-local-sdk/`: independently installable `@acriha/pi-local` declaration helper and TypeScript types.
- `examples/reviewer/`: example project containing a `.pi_local` package.
- `settings.json`: set `autoExpand` to `true` to always expand subagent results, or `false` to follow Pi's normal expand/collapse control. Changes are read when results render. Set `syncTool` to `true` to re-enable the old blocking `subagent` tool (off by default; see [Async tools](#async-tools)).

While a subagent is running, press **Ctrl+Alt+G** to select a running task and send it a steering message. Steering is delivered before the child's next model request, after the current assistant turn and tool calls; it does not interrupt an executing tool. Expanded results show assistant messages and tool calls in order. Subagents close when their work settles; this shortcut is not a persistent separate chat view — for a live view see [watching and resuming](#watching-and-resuming). Child extension UI prompts are cancelled rather than implicitly approved.

## Async tools

The blocking `subagent` tool is now opt-in (`"syncTool": true` in `settings.json`). The default surface is:

- `subagent_call` — spawns the child and returns immediately with a handle (`sa-N`) and the child's session id (~1ms).
- `subagent_join` — the lock operation: blocks until the handle's child settles and returns its result. Joining again after completion replays the cached result; `wait: false` polls the current status without locking. A cancelled join leaves the child running.
- `subagent_list_running` / `_completed` / `_failed` / `_aborted` — one listing tool per status, no arguments.

Handles are session-local (up to 100 retained, oldest completed evicted). A shared registry (`running.ndjson` in the extension directory) makes running children discoverable from **other pi windows**, with dead-PID pruning; any window can watch, steer, or join any running child.

Delegation is depth-capped: children of children of children (depth `MAX_SUBAGENT_DEPTH = 3`, tracked via `PI_SUBAGENT_DEPTH`) no longer receive the `subagent*` tools, which stops matryoshka cascades when a delegated agent re-delegates the same work.

## Watching and resuming

- **Click a result block**: the header of a `subagent_call` or `subagent_join` result is clickable; it opens a **subwatch window** — a new pi window (launched with `PI_SUBAGENT_WATCH` set) that opens the live watch overlay for that session automatically.
- **`/subwatch <handle|session-id|session-file>`** — watch a child live *in the current window*: a bordered, window-confined overlay rendering the child's session with pi-style chat and the main chat's scroll behavior. The overlay is a pure view (Esc closes it without killing the child), and it is **realtime**: while the child streams, it reads the owner's `<session>.stream.json` side-channel (written by `session-mirror` in the child process) and renders the in-flight assistant message as a live tail — streaming text and tool calls being composed. Steering happens elsewhere (Ctrl+Alt+G, or a mailbox file from any window). A window launched with `PI_SUBAGENT_WATCH` set opens the overlay automatically on `session_start`.
- **Steering from any window**: steer messages are appended to a mailbox file (`<session>.jsonl.steer.ndjson`); the owner's bridge forwards them to the child (retried until accepted, up to two minutes) and publishes the settle state for open overlays.

Live sibling viewing of a *resumed main session* (mirroring user messages, streaming, and tool calls between windows on one session) lives in the separate `session-mirror` extension — see [`../session-mirror/README.md`](../session-mirror/README.md).

## Nested-chat rendering

The expanded view (Ctrl+O, or always via `autoExpand`) renders each subagent's transcript as a chat inside the result box — matryoshka-style, using the same implicit rendering as the main chat: the task is a filled user bubble (`UserMessageComponent`), assistant turns render as plain markdown (`AssistantMessageComponent`, following Pi's `hideThinkingBlock` setting), and each tool call with its result sits in its own background-colored box (`Box` with `toolPendingBg`/`toolSuccessBg`/`toolErrorBg`), like the built-in tool-execution components — the result shows a compact preview (first two lines, red on error) — except nested `subagent` results, which **unfold recursively**: the nested children's own chats (task bubbles, assistant turns, tool boxes, per-child session ids and usage) render inside the parent's transcript via their `details`, down to a depth of 3. It also unfolds **live**: a child forwards its own subagent progress (`subagent_progress` stdout lines, throttled) while nested calls run, so a pending nested call renders the running children's chats as they stream; deeper or detail-less results fall back to a longer text preview (up to 30 lines). A nested `subagent` call shows as `subagent <agent> <task>` or `subagent parallel (N tasks)`. The collapsed view keeps the compact last-items preview.

## Session visibility

Each child reports its session id via `get_state` right after startup. The id is shown in every result view (single, per chain step, per parallel task) and in the Ctrl+Alt+G steering selector. By default each child session is persisted with `--session-id subagent-<random>` (`persistSessions: true`), so the id can be inspected or resumed later with `pi --session <id>` from the task's working directory; the result view also shows the session file path when one exists. Set `persistSessions: false` in `settings.json` for ephemeral in-memory sessions — the id is then only meaningful while the child runs.
- `test/`: checks for the embedded definitions. Run `npm test` (Node.js 22.18 or newer).

To add an agent, create a file in `agents/`: either a TypeScript module that default-exports an `AgentDeclaration`, or a YAML file with the same fields (`description`, `systemPrompt`, `model`, `permissions`). The agent's name is its file path relative to `agents/` (without the extension), so subfolders map onto `/`-separated names (e.g. `team/foo.yaml` → `team/foo`); each file holds exactly one agent. The agent's active tool set is derived from its `permissions` rules: every rule specifies a `path`, each allow/ask tool rule names the tool it grants, and allow subagent rules enable the `subagent` tool. Files are discovered automatically from the directory, including subfolders. A `.pi_agent.yaml` at a project root drives agent definitions for that project without any code: it is read (data only, no imports) whenever project scope is active, and its documents are validated and registered like package agents.

## Agents

| Agent | Model | Role |
| --- | --- | --- |
| `blank` | Inherits parent | General purpose |
| `project-dispatch` | Local Qwen | Coordinate inspection and execution |
| `project-execute` | GPT-6.1 Terra, low thinking | Implement and verify |
| `project-inspect` | GPT-6 Luna, medium thinking | Investigate and write a report |
| `project-write` | GPT-6 Luna, low thinking, OpenAI priority service tier (fast mode) | Write supplied information to specified files without analysis |

For an individual subagent, append `:fast` to its OpenAI model declaration to request the priority service tier, for example `openai/gpt-6-luna:low:fast` (or `openai/gpt-6-luna:fast` without an explicit thinking level). Remove `:fast` to use the normal tier. This suffix is handled by the subagent extension when selecting or delegating an agent, not by Pi's general model selector. Priority availability and pricing depend on OpenAI; Pi's displayed cost may not reflect priority pricing.

`blank` is selected by default at startup and session switches. Each selection is recorded in the session as a custom `subagent-selected` entry, and on `/reload`, `/resume`, or a fork the recorded agent is rediscovered and restored without re-selecting it; if it cannot be restored, Pi warns and falls back to `blank`. Project-local agents still require authorization. Use `/agent` to choose an agent for the current session, or `/agent project-inspect` to choose one directly. Use `/agent blank` to return to the default agent and restore the original tool list; the current model remains unchanged. Selecting an agent does not start a subprocess by itself. Delegated processes retain their own agent identity.

### MCP servers

An agent declares MCP servers as permission rules: `- { kind: mcp, name: <server>, action: allow, options: { ... } }`, where `options` is an mcp.json-style config (`command`/`args`/`env`/`cwd` or `url`/`headers`). The rule registers the server for the session of the agent that declares it (and for delegated child processes of that agent), unregisters it when another agent is selected, and covers the server's `mcp__<name>__*` tools with its action.

The effective permission rules drive tool/command/subagent permission checks, the per-agent concurrency limits, and the rules serialized into delegated subprocesses.

`blank` permits all tools, shell commands, and subagent launches by default.

Alternatively, ask Pi to delegate to an agent by name. The tool supports single, parallel, and chained delegation. Each task runs in a separate Pi process. Project-local agents require approval as described below. Individual result statistics include output tokens per second over task wall-clock time, including startup, model latency, and tool execution.

Agent-specific `subagent` allow rules may specify `maxConcurrent` as a positive integer for an exact agent name, limiting it per parallel subagent call. This scheduling field belongs to agent declarations. `project-dispatch` currently allows one `project-execute` task per call, subject to the extension-wide limit of four simultaneous tasks. Separate calls have separate limits.

`project-dispatch` allows `read`, `grep`, `find`, and `ls` tool calls with explicit paths in the launch working directory and its descendants. It also exposes bash with agent-specific allowances for the exact commands `dir`, `ls`, `pwd`, `find`, and `grep` (without arguments); other commands remain denied by its declaration. These command permissions are not a sandbox.

The project agents use `C:/Users/acriha/.config/opencode/coordinator_notes` for request and report handoffs. `project-dispatch` exposes read, grep, find, ls, write, bash, and subagent tools; its agent-specific rules allow file tools in the notes directory and delegation to the configured inspector, executor, and writer. The inspector and executor allow path-based tool calls in the launch working directory and notes directory, as well as all shell commands. `project-write` exposes only read, write, and edit, with path-based allowances for the same directories; its requests must supply exact content or edits. All three workers deny subagent launches. Tools without a `path` or `file_path` argument are not covered by those path rules. Commands can access files outside these directories. Configure the referenced models and credentials in Pi before using them.

## User agent files

At extension startup, all `.ts`, `.js`, `.mjs`, `.cjs`, `.yaml`, and `.yml` files in `agents/` (except `.d.ts` files), including subfolders, are loaded as trusted code. Each must default-export one agent declaration with a `description` and `systemPrompt`; the agent's name is its file path relative to `agents/` (without the extension), so `team/foo.yaml` becomes `team/foo`. A declaration that sets `name`, or a YAML file with several `---` documents, is an error. Invalid files or duplicate names fail extension loading with an error. Add or edit a file and run `/reload` to pick up changes.

## Project-local agents (`.pi_local`)

See the [`.pi_local` guide](PI_LOCAL.md) for setup instructions, an example, agent fields, and security details.

A project can declare agents in a TypeScript package at `<cwd>/.pi_local/`. Discovery looks directly under the relevant working directory, not in ancestor directories. For delegated tasks the relevant directory is the task's effective `cwd`; different working directories can have different packages. The default entry is `src/index.ts`; `package.json` may specify `pi.entry` (or `main` if `pi.entry` is absent), relative to and contained in the package. See the [reviewer example](examples/reviewer/README.md).

The entry's default export can be a declaration, an array of declarations, `{ agents: [...] }`, or a synchronous or asynchronous factory receiving the default SDK API and returning one of those forms. Each declaration requires `name`, `description`, and `systemPrompt`; `model` and `permissions` are optional. Names must start with a word character and contain only word characters, `.`, or `-`. Names must be unique and cannot override embedded agents. A validation error rejects the entire package's agent list.

Install the local [SDK](pi-local-sdk/README.md) explicitly from inside `.pi_local` with `npm install /absolute/path/to/subagent/pi-local-sdk`, or use a suitable relative path. The SDK provides `agent()` (an identity helper), declaration types and a default `{ agent }` API; it currently only defines agents, **not** the Pi extension API. Runtime imports of `@acriha/pi-local` are aliased by the loader to the extension's `local-api.ts`; installing the SDK supplies ordinary Node resolution and TypeScript types. A TypeScript project may add and import its own dependencies. The extension does not run npm automatically. **npm install can run dependency lifecycle scripts** before any Pi approval: inspect packages before installation, or consider `npm install --ignore-scripts`.

`agentScope: "user"` selects embedded agents, `"project"` selects project agents, and `"both"` combines them; the tool defaults to `"user"`. `/agent` also discovers project agents after approval. Before importing a package, Pi asks for explicit interactive approval per working directory and physical package directory, regardless of Pi project trust or the `confirmProjectAgents` parameter. Without a UI, project code is refused unless approval was inherited by a delegated child for that same canonical working directory. Rejecting approval leaves `/agent` with built-ins only and blocks a project-scope delegation. The low-level discovery API likewise requires an explicit `allowProjectCode: true`; callers must authorize before opting in.

Project package TypeScript and its imports execute in the **parent Pi process** during discovery, before any agent is delegated; they have the user's OS privileges and are not sandboxed by agent permissions. Only approve code and dependencies you trust. Approved discovery is cached per real `.pi_local` directory, including errors; use `/reload` after edits to reload the extension and clear its cache. Agent permission rules apply to subsequent tool calls, not package initialization. See [PERMISSIONS.md](PERMISSIONS.md).

## Security

This extension is not a sandbox. Its permission rules are not an OS security boundary; see [PERMISSIONS.md](PERMISSIONS.md). Agent prompts are instructions, not permission enforcement. In particular, project workers can run unrestricted shell commands. Child processes can access the user's files and may load other Pi extensions. Only delegate tasks you trust.
