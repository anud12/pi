# Personal Pi subagents

A Pi extension providing the `subagent` tool and embedded agent definitions. Pi discovers this package automatically from `~/.pi/agent/extensions/subagent`; run `/reload` after changes.

## Files

- `index.ts`: tool registration and result rendering (based on Pi's bundled subagent example).
- `runner.ts`: subprocess execution and task scheduling.
- `results.ts`: result types and formatting helpers.
- `permissions.ts`: deny-by-default tool, command, and subagent policy hooks; see [PERMISSIONS.md](PERMISSIONS.md).
- `selector.ts`: `/agent` command for applying an agent to the current session.
- `agents.ts`: `AgentDeclaration` type and registry of agent modules.
- `agents/*.ts`: one file per agent, containing its model, tools, and prompt.
- `settings.json`: set `autoExpand` to `true` to always expand subagent results, or `false` to follow Pi's normal expand/collapse control. Changes are read when results render.
- `test/`: checks for the embedded definitions. Run `npm test` (Node.js 22.18 or newer).

To add an agent, create a file in `agents/` that default-exports an `AgentDeclaration`, then import and add it to the `declarations` array in `agents.ts`. Agent files are registered explicitly, not automatically discovered.

## Agents

| Agent | Model | Role |
| --- | --- | --- |
| `agent-config` | GPT-6.1 Terra, low thinking | Create and configure agents |
| `blank` | Inherits parent | General purpose |
| `pi-customize` | Inherits parent | Customize Pi configuration and extensions |
| `project-dispatch` | Local Qwen | Coordinate inspection and execution |
| `project-execute` | GPT-6.1 Terra, low thinking | Implement and verify |
| `project-inspect` | GPT-6 Luna, thinking off | Investigate and write a report |

`blank` is selected by default at startup, reload, and session switches. Use `/agent` to choose an agent for the current session, or `/agent project-inspect` to choose one directly. Use `/agent blank` to return to the default agent and restore the original tool list; the current model remains unchanged. Selecting an agent does not start a subprocess. Delegated processes retain their own agent identity.

`blank` permits all tools, shell commands, and subagent launches by default. Global and working-directory rules can override these permissions.

Alternatively, ask Pi to delegate to an agent by name. The tool supports single, parallel, and chained delegation. Each task runs in a separate Pi process. Project-local agent files are not loaded. Individual result statistics include output tokens per second over task wall-clock time, including startup, model latency, and tool execution.

`pi-customize` allows file tools under `C:/Users/acriha/.pi` and asks before shell commands, except for `npm --prefix C:/Users/acriha/.pi/agent/extensions/subagent test` through bash, which it allows. Global and working-directory rules can override these agent rules. Approval requires an interactive UI.

Agent-specific `subagent` allow rules may specify `maxConcurrent` as a positive integer for an exact agent name, limiting it per parallel subagent call. This scheduling field belongs to agent declarations, not global or working-directory policy files. `project-dispatch` allows up to four `project-inspect` tasks and one `project-execute` task per call, subject to the extension-wide limit of four simultaneous tasks in that call. Separate calls have separate limits.

The project agents use `C:/Users/acriha/.config/opencode/coordinator_notes` for request and report handoffs. `project-dispatch` exposes read, grep, find, ls, write, and subagent tools; its agent-specific rules allow the file tools in the notes directory and delegation to `project-execute` and `project-inspect`. Both project workers allow path-based tool calls in the launch working directory and notes directory, as well as all shell commands; their agent-specific rules deny subagent launches. Tools without a `path` or `file_path` argument are not covered by those path rules. Commands can access files outside these directories. Global and working-directory rules can override these permissions. Configure the referenced models and credentials in Pi before using them.

## Security

This extension is not a sandbox. Its permission rules are not an OS security boundary; see [PERMISSIONS.md](PERMISSIONS.md). Agent prompts are instructions, not permission enforcement. In particular, project workers can run unrestricted shell commands. Child processes can access the user's files and may load other Pi extensions. Only delegate tasks you trust.
