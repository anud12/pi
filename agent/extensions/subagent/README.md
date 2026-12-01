# Personal Pi subagents

A Pi extension providing the `subagent` tool and embedded agent definitions. Pi discovers this package automatically from `~/.pi/agent/extensions/subagent`; run `/reload` after changes.

## Files

- `index.ts`: tool registration and result rendering (based on Pi's bundled subagent example).
- `runner.ts`: subprocess execution and task scheduling.
- `results.ts`: result types and formatting helpers.
- `permissions.ts`: deny-by-default tool, command, and subagent policy hooks; see [PERMISSIONS.md](PERMISSIONS.md).
- `selector.ts`: `/agent` command for applying an agent to the current session.
- `agents.ts`: `AgentDeclaration` type, registry and project package discovery.
- `agents/*.ts`: one file per embedded agent, containing its model, tools, and prompt.
- `pi-local-sdk/`: independently installable `@acriha/pi-local` declaration helper and TypeScript types.
- `examples/reviewer/`: example project containing a `.pi_local` package.
- `settings.json`: set `autoExpand` to `true` to always expand subagent results, or `false` to follow Pi's normal expand/collapse control. Changes are read when results render.
- `test/`: checks for the embedded definitions. Run `npm test` (Node.js 22.18 or newer).

To add an agent, create a file in `agents/` that default-exports an `AgentDeclaration`, then import and add it to the `declarations` array in `agents.ts`. Agent files are registered explicitly, not automatically discovered.

## Agents

| Agent | Model | Role |
| --- | --- | --- |
| `blank` | Inherits parent | General purpose |
| `project-dispatch` | Local Qwen | Coordinate inspection and execution |
| `project-execute` | GPT-6 Luna, medium thinking | Implement and verify |
| `project-inspect` | GPT-6 Luna, medium thinking | Investigate and write a report |

`blank` is selected by default at startup and session switches. On `/reload`, the selected agent is rediscovered and restored; if it cannot be restored, Pi warns and falls back to `blank`. Project-local agents still require authorization. Use `/agent` to choose an agent for the current session, or `/agent project-inspect` to choose one directly. Use `/agent blank` to return to the default agent and restore the original tool list; the current model remains unchanged. Selecting an agent does not start a subprocess. Delegated processes retain their own agent identity.

`blank` permits all tools, shell commands, and subagent launches by default. Global and working-directory rules can override these permissions.

Alternatively, ask Pi to delegate to an agent by name. The tool supports single, parallel, and chained delegation. Each task runs in a separate Pi process. Project-local agents require approval as described below. Individual result statistics include output tokens per second over task wall-clock time, including startup, model latency, and tool execution.

Agent-specific `subagent` allow rules may specify `maxConcurrent` as a positive integer for an exact agent name, limiting it per parallel subagent call. This scheduling field belongs to agent declarations, not global or working-directory policy files. `project-dispatch` currently allows one `project-execute` task per call, subject to the extension-wide limit of four simultaneous tasks. Separate calls have separate limits.

`project-dispatch` allows `read`, `grep`, `find`, and `ls` tool calls with explicit paths in the launch working directory and its descendants. It also exposes bash with agent-specific allowances for the exact commands `dir`, `ls`, `pwd`, `find`, and `grep` (without arguments); other commands remain subject to global and working-directory rules. These command permissions are not a sandbox.

The project agents use `C:/Users/acriha/.config/opencode/coordinator_notes` for request and report handoffs. `project-dispatch` exposes read, grep, find, ls, write, bash, and subagent tools; its agent-specific rules allow file tools in the notes directory and delegation to `project-execute`. The `project-inspect` delegation rule is currently commented out. Both project workers allow path-based tool calls in the launch working directory and notes directory, as well as all shell commands; their agent-specific rules deny subagent launches. Tools without a `path` or `file_path` argument are not covered by those path rules. Commands can access files outside these directories. Global and working-directory rules can override these permissions. Configure the referenced models and credentials in Pi before using them.

## Project-local agents (`.pi_local`)

See the [`.pi_local` guide](PI_LOCAL.md) for setup instructions, an example, agent fields, and security details.

A project can declare agents in a TypeScript package at `<cwd>/.pi_local/`. Discovery looks directly under the relevant working directory, not in ancestor directories. For delegated tasks the relevant directory is the task's effective `cwd`; different working directories can have different packages. The default entry is `src/index.ts`; `package.json` may specify `pi.entry` (or `main` if `pi.entry` is absent), relative to and contained in the package. See the [reviewer example](examples/reviewer/README.md).

The entry's default export can be a declaration, an array of declarations, `{ agents: [...] }`, or a synchronous or asynchronous factory receiving the default SDK API and returning one of those forms. Each declaration requires `name`, `description`, and `systemPrompt`; `model`, `tools`, and `permissions` are optional. Names must start with a word character and contain only word characters, `.`, or `-`. Names must be unique and cannot override embedded agents. A validation error rejects the entire package's agent list.

Install the local [SDK](pi-local-sdk/README.md) explicitly from inside `.pi_local` with `npm install /absolute/path/to/subagent/pi-local-sdk`, or use a suitable relative path. The SDK provides `agent()` (an identity helper), declaration types and a default `{ agent }` API; it currently only defines agents, **not** the Pi extension API. Runtime imports of `@acriha/pi-local` are aliased by the loader to the extension's `local-api.ts`; installing the SDK supplies ordinary Node resolution and TypeScript types. A TypeScript project may add and import its own dependencies. The extension does not run npm automatically. **npm install can run dependency lifecycle scripts** before any Pi approval: inspect packages before installation, or consider `npm install --ignore-scripts`.

`agentScope: "user"` selects embedded agents, `"project"` selects project agents, and `"both"` combines them; the tool defaults to `"user"`. `/agent` also discovers project agents after approval. Before importing a package, Pi asks for explicit interactive approval per working directory and physical package directory, regardless of Pi project trust or the `confirmProjectAgents` parameter. Without a UI, project code is refused unless approval was inherited by a delegated child for that same canonical working directory. Rejecting approval leaves `/agent` with built-ins only and blocks a project-scope delegation. The low-level discovery API likewise requires an explicit `allowProjectCode: true`; callers must authorize before opting in.

Project package TypeScript and its imports execute in the **parent Pi process** during discovery, before any agent is delegated; they have the user's OS privileges and are not sandboxed by agent permissions. Only approve code and dependencies you trust. Approved discovery is cached per real `.pi_local` directory, including errors; use `/reload` after edits to reload the extension and clear its cache. Agent permission rules apply to subsequent tool calls, not package initialization; global and cwd rules can override them. See [PERMISSIONS.md](PERMISSIONS.md), including its warning about `.pi/permissions.json` in untrusted directories.

## Security

This extension is not a sandbox. Its permission rules are not an OS security boundary; see [PERMISSIONS.md](PERMISSIONS.md). Agent prompts are instructions, not permission enforcement. In particular, project workers can run unrestricted shell commands. Child processes can access the user's files and may load other Pi extensions. Only delegate tasks you trust.
