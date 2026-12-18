# Personal Pi subagents

A Pi extension providing the `subagent` tool and embedded agent definitions. Pi discovers this package automatically from `~/.pi/agent/extensions/subagent`; run `/reload` after changes.

## Files

- `index.ts`: tool registration and result rendering (based on Pi's bundled subagent example).
- `runner.ts`: subprocess execution and task scheduling.
- `results.ts`: result types and formatting helpers.
- `permissions.ts`: deny-by-default tool, command, and subagent policy hooks; see [PERMISSIONS.md](PERMISSIONS.md).
- `selector.ts`: `/agent` command for applying an agent to the current session, including its configuration menu (which also configures slot bindings).
- `agent-config.ts`: per-agent configuration storage in `agent-config.json` next to this file.
- `slots.ts`: subagent slot resolution and binding storage in `slots.json` next to this file.
- `agents.ts`: `AgentDeclaration` type, registry and project package discovery.
- `agents/*.ts`: one file per embedded agent, containing its model, permission rules, and prompt.
- `pi-local-sdk/`: independently installable `@acriha/pi-local` declaration helper and TypeScript types.
- `examples/reviewer/`: example project containing a `.pi_local` package.
- `settings.json`: set `autoExpand` to `true` to always expand subagent results, or `false` to follow Pi's normal expand/collapse control. Changes are read when results render.

While a subagent is running, press **Ctrl+Alt+G** to select a running task and send it a steering message. Steering is delivered before the child's next model request, after the current assistant turn and tool calls; it does not interrupt an executing tool. Expanded results show assistant messages and tool calls in order. Subagents close when their work settles; this shortcut is not a persistent separate chat view. Child extension UI prompts are cancelled rather than implicitly approved.
- `test/`: checks for the embedded definitions. Run `npm test` (Node.js 22.18 or newer).

To add an agent, create a file in `agents/`: either a TypeScript module that default-exports an `AgentDeclaration`, or a YAML file with the same fields (`name`, `description`, `systemPrompt`, `model`, `permissions`, `configOptions`, `slot`, `sideAgent`). The agent's active tool set is derived from its `permissions` rules: each allow/ask tool or command rule names the tool it grants, a rule without a tool name allows all tools, and allow subagent rules enable the `subagent` tool. YAML files are discovered automatically from the directory. A YAML file may hold several agents separated by `---` documents; each document is loaded as its own agent. A `.pi_agent.yaml` at a project root drives agent definitions for that project without any code: it is read (data only, no imports) whenever project scope is active, and its documents are validated and registered like package agents.

## Agents

| Agent | Model | Role |
| --- | --- | --- |
| `blank` | Inherits parent | General purpose |
| `project-dispatch` | Local Qwen | Coordinate inspection and execution (executing agent configurable) |
| `project-execute` | GPT-6.1 Terra, low thinking | Implement and verify |
| `project-inspect` | GPT-6 Luna, medium thinking | Investigate and write a report |
| `project-write` | GPT-6 Luna, low thinking, OpenAI priority service tier (fast mode) | Write supplied information to specified files without analysis |

For an individual subagent, append `:fast` to its OpenAI model declaration to request the priority service tier, for example `openai/gpt-6-luna:low:fast` (or `openai/gpt-6-luna:fast` without an explicit thinking level). Remove `:fast` to use the normal tier. This suffix is handled by the subagent extension when selecting or delegating an agent, not by Pi's general model selector. Priority availability and pricing depend on OpenAI; Pi's displayed cost may not reflect priority pricing.

`blank` is selected by default at startup and session switches. Each selection is recorded in the session as a custom `subagent-selected` entry, and on `/reload`, `/resume`, or a fork the recorded agent is rediscovered and restored without re-selecting it; if it cannot be restored, Pi warns and falls back to `blank`. Project-local agents still require authorization. Use `/agent` to choose an agent for the current session, or `/agent project-inspect` to choose one directly. Use `/agent blank` to return to the default agent and restore the original tool list; the current model remains unchanged. Selecting an agent does not start a subprocess by itself. Delegated processes retain their own agent identity.

## Side Agent

Define profiles in **`~/.pi/agent/.side-agent.yaml`** (the root of `PI_CODING_AGENT_DIR` if overridden). Only that global file defines profiles; use `---` to separate multiple profiles. Install the extension dependencies with `npm install --ignore-scripts` in `agent/extensions/subagent`, then run `/reload`.

```yaml
name: reviewer
agent: assistant  # A globally installed agent declaration in agents/.
events:
  - messages: 8
  - cron: '*/15 * * * *'
```

The profile names the agent to run via `agent:`. Put the model and system prompt in that agent's declaration under `agent/extensions/subagent/agents/` (for example `assistant.yaml`); Side Agent runs use its saved prompt options and any model thinking suffix. Only globally installed agents can be targets. Declare the permission rules the target agent needs, just as for a normal agent; the tool set is derived from those rules (for example read/write allow rules for `read` and `write`). Rules are evaluated against the side session's working directory; global and local policy overrides also apply. Background sessions provide the tools derived from the agent's permission rules plus its declared MCP servers; they do not load other extensions. Agents with no tool rules fall back to the default built-in tools in background sessions.

Opt in from an individual agent declaration by setting `sideAgent: reviewer`, for example in your project's `.pi_agent.yaml`. Select that agent with `/agent <name>`. The feeding agent and the agent that runs the assistant may be different. Project agents ask for permission before forwarding; agents without `sideAgent` never feed a profile. Delegated subagents do not feed a Side Agent.

- Triggers are ORed. `messages` counts new completed user messages, assistant messages, and tool results since the last batch. `cron` uses five fields (or six, with a leading seconds field) in UTC and skips ticks if there are no new messages. With no viewer attached, each triggered batch launches a Pi SDK subprocess and resumes the side transcript. Background runs use the configured built-in and declared MCP tools with the same permission enforcement; they do not load other extensions or project context files. Approval requests are denied when no UI is available. Use a provider available without extensions (built-in or configured in global `models.json`).
- To **keep the main session running**, open a second `pi` or `pi-tui` using the same Pi agent directory. Run `/side connect` and pick an assistant. The picker shows the full assistant session ID, the parent session ID prefix, and the project path. Match the assistant ID prefix to the status in the main window or the attached viewer. Its notes load as a normal Pi session. Type prompts in the editor and watch replies stream. New batches from the original Pi are routed to the attached viewer and run when it is idle. Use `/side` in the viewer to return to the session you came from (or to a new session if your viewer had no saved session).
- Only one Pi can prompt an assistant at a time. If another viewer is attached or a background run in another Pi is finishing, retry once it is free. From the main session, plain `/side` opens its own assistant and pauses the main feed; if a local worker is running, its unfinished batch restarts in the foreground. `/side <message>` opens the assistant and sends a prompt, or steers it if already attached. Unsent in-memory messages are discarded on session switches, agent changes, tree navigation, or shutdown.
- If the assistant is busy, the connection request waits in your Pi window without blocking your main session. It opens automatically when the assistant becomes available and your Pi is idle. Use `/side cancel` to remove the pending request.
- Each configured profile has one live transcript shared by all linked main sessions, even across working directories. Use `/side restart` in the assistant or a linked main session to archive the previous transcript and start a fresh conversation at the same shared location. Linked windows pick up the new session automatically and discard buffered messages from the old one. The main transcripts are unchanged, and `/side` in the viewer still returns to the session that opened it. Restart from the attached viewer if another Pi has it open. Older per-directory transcripts are left on disk and are not merged into the live transcript.
- The feed starts with new messages, not earlier session history. It sends bounded text, including tool-result text, to the profile's model; system messages, thinking, images, and structured tool arguments are not forwarded. Text can still contain secrets. Side transcripts are stored separately under `~/.pi/agent/side-sessions/` and are not injected into the main transcript.

### Slots

A **slot** is an abstract subagent name that an invocation can use instead of a concrete agent name. Concrete agents declare which slot they fill with the `slot` field (for example, `coder-anthropic` and `coder-openai` can both declare `slot: "coder"`); all agents sharing a slot value are the candidates for it. The active agent per slot is a saved binding, edited from `/configure-agent-current` while an agent that fills the slot is selected: that agent's configuration menu includes a `slot <name> — active agent: …` entry that lists the slot's candidate agents plus "clear binding". Without a UI, `/configure-agent-current` lists the agent's option values and slot binding as text. The binding is global per slot, so it can be changed from any agent that fills the slot.

Resolution order when a name is invoked: an exact agent name always wins; otherwise, if the name is a slot, the saved binding selects the concrete agent. A slot with no binding, or bound to an agent that is not currently available, fails with a message listing the slot's candidates. Only an agent that declares the slot can be bound to it. Delegation runs under the **concrete** agent's identity: its name is used for the subprocess's permission identity, its `permissions`/`maxConcurrent` rules, and per-agent concurrency limits; results display the concrete agent name. The `subagent` tool's available-agent listings include each slot and its binding, so the model can call slots by name.

`/configure-agent-current` opens a menu that configures the currently selected agent. The menu shows exactly the options the agent declares in its `configOptions` field, so each agent owns its own configuration; agents without `configOptions` show a notice that they have none. Each option has an `id` (storage key), a `label`, a `type` (`select` with `choices`, free-text `input` with optional `placeholder`, or `boolean`), and an optional `defaultValue`. Saved values persist to `agent-config.json` keyed by agent name, are listed headlessly by the same command, and can be read by agent code via `getConfigValue`/`loadAgentConfig` from `agent-config.ts` (or `loadAgentConfig` for project-local agents). Declared options are validated at discovery: unknown fields, duplicate ids, missing `choices` on `select` options, or a `select` default that is not one of its choices reject the agent, as described in [PI_LOCAL.md](PI_LOCAL.md).

An agent may declare MCP servers with an `mcp` map: each key is a server name and each value is an mcp.json-style config (`command`/`args`/`env`/`cwd` or `url`/`headers`) plus a required non-empty `permissions` array whose tool rules cover that server's tools (`mcp__<name>__*`). The servers are registered for the session of the agent that declares them (and for delegated child processes of that agent), and are unregistered when another agent is selected. The `permissions` entries are merged into the agent's effective rules.

Permission rule fields (`agent`, `path`, `command`, `tool`) may contain `{{option}}` placeholders, substituted from the agent's saved configuration (falling back to the option's `defaultValue`) when effective rules are computed. This is the declarative replacement for `getPermissions` and works in YAML. An agent can also declare `getPermissions(getConfig)`, which resolves its effective permission rules from its current configuration (the saved values are read through `getConfig`). This is for **embedded TypeScript agents** (project-local permissions are serialized and cannot carry functions). The resolved rules drive tool/command/subagent permission checks, the per-agent concurrency limits, and the rules serialized into delegated subprocesses. `{{option}}` placeholders in an agent's `systemPrompt` are substituted from its saved values when the agent is selected for the session or delegated, so a configured value can shape the prompt.

`project-dispatch` makes its workers configurable: `executor` defaults to `project-execute`, `inspector` to `project-inspect`, and `writer` to `project-write`. Each option re-points its subagent allow rule and concurrency limit at the chosen agent, and the prompt names the configured agent via its placeholder. Select `project-dispatch` and use `/configure-agent-current` to change the executing, inspecting, or writing agent.

`blank` permits all tools, shell commands, and subagent launches by default. Global and working-directory rules can override these permissions.

Alternatively, ask Pi to delegate to an agent by name. The tool supports single, parallel, and chained delegation. Each task runs in a separate Pi process. Project-local agents require approval as described below. Individual result statistics include output tokens per second over task wall-clock time, including startup, model latency, and tool execution.

Agent-specific `subagent` allow rules may specify `maxConcurrent` as a positive integer for an exact agent name, limiting it per parallel subagent call. This scheduling field belongs to agent declarations, not global or working-directory policy files. `project-dispatch` currently allows one `project-execute` task per call, subject to the extension-wide limit of four simultaneous tasks. Separate calls have separate limits.

`project-dispatch` allows `read`, `grep`, `find`, and `ls` tool calls with explicit paths in the launch working directory and its descendants. It also exposes bash with agent-specific allowances for the exact commands `dir`, `ls`, `pwd`, `find`, and `grep` (without arguments); other commands remain subject to global and working-directory rules. These command permissions are not a sandbox.

The project agents use `C:/Users/acriha/.config/opencode/coordinator_notes` for request and report handoffs. `project-dispatch` exposes read, grep, find, ls, write, bash, and subagent tools; its agent-specific rules allow file tools in the notes directory and delegation to the configured inspector, executor, and writer. The inspector and executor allow path-based tool calls in the launch working directory and notes directory, as well as all shell commands. `project-write` exposes only read, write, and edit, with path-based allowances for the same directories; its requests must supply exact content or edits. All three workers deny subagent launches. Tools without a `path` or `file_path` argument are not covered by those path rules. Commands can access files outside these directories. Global and working-directory rules can override these permissions. Configure the referenced models and credentials in Pi before using them.

## User agent files

At extension startup, all direct `.ts`, `.js`, `.mjs`, and `.cjs` files in `agents/` (except `.d.ts` files) are loaded as trusted code. Each must default-export one agent declaration with a unique `name`, `description`, and `systemPrompt`. The declaration's name, not its filename, is used for delegation. Invalid files or duplicate names fail extension loading with an error. Add or edit a file and run `/reload` to pick up changes; subdirectories are not scanned.

## Project-local agents (`.pi_local`)

See the [`.pi_local` guide](PI_LOCAL.md) for setup instructions, an example, agent fields, and security details.

A project can declare agents in a TypeScript package at `<cwd>/.pi_local/`. Discovery looks directly under the relevant working directory, not in ancestor directories. For delegated tasks the relevant directory is the task's effective `cwd`; different working directories can have different packages. The default entry is `src/index.ts`; `package.json` may specify `pi.entry` (or `main` if `pi.entry` is absent), relative to and contained in the package. See the [reviewer example](examples/reviewer/README.md).

The entry's default export can be a declaration, an array of declarations, `{ agents: [...] }`, or a synchronous or asynchronous factory receiving the default SDK API and returning one of those forms. Each declaration requires `name`, `description`, and `systemPrompt`; `model` and `permissions` are optional. Names must start with a word character and contain only word characters, `.`, or `-`. Names must be unique and cannot override embedded agents. A validation error rejects the entire package's agent list.

Install the local [SDK](pi-local-sdk/README.md) explicitly from inside `.pi_local` with `npm install /absolute/path/to/subagent/pi-local-sdk`, or use a suitable relative path. The SDK provides `agent()` (an identity helper), declaration types and a default `{ agent }` API; it currently only defines agents, **not** the Pi extension API. Runtime imports of `@acriha/pi-local` are aliased by the loader to the extension's `local-api.ts`; installing the SDK supplies ordinary Node resolution and TypeScript types. A TypeScript project may add and import its own dependencies. The extension does not run npm automatically. **npm install can run dependency lifecycle scripts** before any Pi approval: inspect packages before installation, or consider `npm install --ignore-scripts`.

`agentScope: "user"` selects embedded agents, `"project"` selects project agents, and `"both"` combines them; the tool defaults to `"user"`. `/agent` also discovers project agents after approval. Before importing a package, Pi asks for explicit interactive approval per working directory and physical package directory, regardless of Pi project trust or the `confirmProjectAgents` parameter. Without a UI, project code is refused unless approval was inherited by a delegated child for that same canonical working directory. Rejecting approval leaves `/agent` with built-ins only and blocks a project-scope delegation. The low-level discovery API likewise requires an explicit `allowProjectCode: true`; callers must authorize before opting in.

Project package TypeScript and its imports execute in the **parent Pi process** during discovery, before any agent is delegated; they have the user's OS privileges and are not sandboxed by agent permissions. Only approve code and dependencies you trust. Approved discovery is cached per real `.pi_local` directory, including errors; use `/reload` after edits to reload the extension and clear its cache. Agent permission rules apply to subsequent tool calls, not package initialization; global and cwd rules can override them. See [PERMISSIONS.md](PERMISSIONS.md), including its warning about `.pi/permissions.json` in untrusted directories.

## Security

This extension is not a sandbox. Its permission rules are not an OS security boundary; see [PERMISSIONS.md](PERMISSIONS.md). Agent prompts are instructions, not permission enforcement. In particular, project workers can run unrestricted shell commands. Child processes can access the user's files and may load other Pi extensions. Only delegate tasks you trust.
