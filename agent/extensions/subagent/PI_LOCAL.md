# Project-local Pi packages (`.pi_local`)

The personal subagent extension can load project-specific agent declarations from a TypeScript package in a `.pi_local` directory. This is separate from Pi's built-in `.pi` configuration. The package currently extends the **agent registry only**; it is not a general Pi extension and does not receive Pi's `ExtensionAPI`.

## Project layout

```text
my-project/
└── .pi_local/
    ├── package.json
    ├── tsconfig.json       # optional; for editor and type-checking support
    ├── src/
    │   └── index.ts
    └── node_modules/       # after npm install
```

Discovery checks `.pi_local` directly under the current working directory; it does not search parent directories. For a delegated task, the task's effective `cwd` is used instead. Different directories can therefore have different packages.

## Create a package

From your project root, create `.pi_local/package.json`:

```json
{
  "name": "my-project-pi-local",
  "private": true,
  "type": "module",
  "pi": { "entry": "./src/index.ts" }
}
```

Install the declaration SDK from this machine, adjusting the path if the extension is installed elsewhere:

```sh
cd .pi_local
npm install "C:/Users/acriha/.pi/agent/extensions/subagent/pi-local-sdk"
```

The SDK is a local package, not a published npm package. Installing it adds an `@acriha/pi-local` dependency and provides TypeScript declarations and normal Node resolution. You may install other dependencies in `.pi_local` and import them from your entry module. The extension does not run npm for you.

> **Installation safety:** npm can execute dependency lifecycle scripts, even before Pi asks for approval. Review dependencies first; use `npm install --ignore-scripts` if appropriate.

Create `.pi_local/src/index.ts`:

```ts
import { agent } from "@acriha/pi-local";

export default [
  agent({
    name: "local-reviewer",
    description: "Review changes in this project",
    systemPrompt: "Review the requested changes. Report findings and risks; do not edit files.",
    tools: ["read"],
    permissions: [
      { kind: "tool", tool: "read", path: ".", action: "allow" },
      { kind: "tool", tool: "read", path: "./**", action: "allow" },
    ],
  }),
];
```

`agent()` is an identity helper with TypeScript types; plain declaration objects work too. The default export may be a single declaration, an array, an object with an `agents` array, or a synchronous or asynchronous factory receiving the SDK's default `{ agent }` API and returning one of those forms.

The default entry is `src/index.ts`. Set `pi.entry` in `package.json` to use another file; `main` is used when `pi.entry` is absent. The entry must be relative to and contained within `.pi_local`. TypeScript is loaded without a separate compile step.

## Agent fields

| Field | Required | Meaning |
| --- | --- | --- |
| `name` | Yes | Unique name; starts with a word character and contains only word characters, `.` or `-`. Embedded agent names are reserved. |
| `description` | Yes | Non-empty description of the agent. |
| `systemPrompt` | Yes | Non-empty instructions supplied to the agent. |
| `model` | No | Model reference, such as `provider/model:low`; otherwise the parent model is inherited for delegation. |
| `tools` | No | Array of enabled tool names. |
| `permissions` | No | Agent-specific tool, command and subagent rules. No matching rule defaults to deny. |
| `configOptions` | No | Array of user-editable options exposed by `/configure-agent-current`. Each has an `id`, `label`, `type` (`select` / `input` / `boolean`), optional `choices` (required for `select`), `placeholder` (`input`), and `defaultValue`. Saved values are readable via `loadAgentConfig(name)`. |
| `slot` | No | The subagent slot this agent fills (word characters; must differ from the agent name). Invoking the slot name resolves to the agent currently bound to it; the binding is set from `/configure-agent-current`. See Slots. |
| `getPermissions` | No | A function `(getConfig) => AgentPermission[]` that resolves effective rules from the agent's configuration. Embedded agents only: project-local permissions are serialized and cannot carry functions. |

Invalid declarations, permissions, duplicate names or collisions with embedded agents reject the package's entire agent list. Permission rules are evaluated before global and working-directory policy rules; later matching policy rules can override them. Paths in rules are relative to the policy root. For details and limitations, see [PERMISSIONS.md](PERMISSIONS.md).

## Select and delegate

Start Pi from the project directory and run `/agent` to choose an agent, or use `/agent local-reviewer`. Selecting an agent applies it to the current session; it does not spawn a child process.

For the `subagent` tool, choose the scope:

- `agentScope: "user"` — embedded agents only; this is the default.
- `agentScope: "project"` — project-local agents only.
- `agentScope: "both"` — both sets of agents.

For example, ask Pi to delegate a review to `local-reviewer` using project scope. The selected principal must have permission to launch the requested subagent; see [PERMISSIONS.md](PERMISSIONS.md).

Discovery results, including errors, are cached. Run `/reload` after changing package code or dependencies. A complete sample is available in [examples/reviewer](examples/reviewer/README.md).

## Slots

A **slot** is an abstract subagent name that an invocation can use instead of a concrete agent name. Concrete agents declare which slot they fill via the `slot` field; all agents sharing a `slot` value are the candidates for it. The active agent per slot is a saved binding (in `slots.json` next to the extension), edited from `/configure-agent-current` while an agent that fills the slot is selected (its menu lists the slot's candidates plus "clear binding").

Resolution order when a name is invoked: an exact agent name always wins; otherwise, if the name is a slot, the saved binding selects the concrete agent. A slot with no binding, or bound to an unavailable agent, is an error listing the slot's candidates. Binding an agent to a slot requires that the agent actually declares that slot.

## Approval and security

**Loading a `.pi_local` package executes its TypeScript and dependencies in the parent Pi process with your OS permissions.** This happens during discovery, before any agent is selected or delegated. Agent permissions apply to later tool calls, not package initialization, and are not an OS sandbox. Only install and approve code you trust.

Before importing a package, the extension requests explicit interactive approval for that working directory and physical package directory. This is separate from Pi's project trust and cannot be bypassed with the tool's `confirmProjectAgents` parameter. Approvals last for the current extension session. If approval is declined, `/agent` shows embedded agents only, while a delegation requiring that package fails. Without a UI, local code is refused unless a delegated child inherited approval for that exact canonical directory.

The `.pi_local` directory itself does not participate in Pi's built-in project-trust discovery. Also note that `.pi/permissions.json` is read even if Pi project trust is disabled and may override other rules; do not launch Pi in an untrusted directory containing that file. For real containment, use an OS sandbox or container.
