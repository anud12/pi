# @acriha/pi-local

A local, independently installable declaration helper for the Pi subagent extension. It is not published to npm and is **not** the Pi extension API: it only defines agents. The package has no build step or runtime dependencies.

From a project's `.pi_local` directory, install it using a relative or absolute path to this directory:

```sh
npm install /absolute/path/to/subagent/pi-local-sdk
# Or: npm install ../relative/path/to/subagent/pi-local-sdk
```

Installation is explicit; the extension does not run npm for you. npm may run lifecycle scripts from dependencies during installation: inspect packages first, and consider `npm install --ignore-scripts` if appropriate. Projects may add their own dependencies.

```ts
import local, { agent, type AgentDeclaration, type AgentPermission } from "@acriha/pi-local";

const permissions: AgentPermission[] = [
  { kind: "tool", tool: "read", path: ".", action: "allow" },
];
const reviewer: AgentDeclaration = agent({
  name: "reviewer",
  description: "Review this repository",
  systemPrompt: "Review the requested changes.",
  tools: ["read"],
  permissions,
});
export default [local.agent(reviewer)];
```

`agent()` returns the same object unchanged, and the default export is `{ agent }`. The marker `__piLocalApi` is also exported. Types mirror the extension's `AgentDeclaration`, `AgentPermission`, and `AgentConfigOption`; keep them in sync when those interfaces change. An agent may declare `configOptions` (each with `id`, `label`, `type` of `select`/`input`/`boolean`, optional `choices`/`placeholder`/`defaultValue`); the user edits them via `/configure-agent-current` and the agent reads the saved values back with `loadAgentConfig(name)`. The extension's loader aliases runtime imports of this name to its own `local-api.ts`; this package provides the same helper for ordinary Node imports and TypeScript resolution. See the [example](../examples/reviewer/README.md) and [extension documentation](../README.md) for entry formats, permissions and trust.
