import { agent, type AgentPermission } from "@acriha/pi-local";

const readPermissions: AgentPermission[] = [
  { kind: "tool", tool: "read", path: ".", action: "allow" },
  { kind: "tool", tool: "read", path: "./**", action: "allow" },
];

// The loader also accepts a single declaration, { agents: [...] }, or a
// (possibly async) factory receiving the default API object.
export default [
  agent({
    name: "local-reviewer",
    description: "Review changes in this project",
    systemPrompt: "Review the requested changes. Report concrete findings and risks; do not edit files.",
    tools: ["read"],
    permissions: readPermissions,
  }),
];
