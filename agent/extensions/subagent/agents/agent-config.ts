import type { AgentDeclaration } from "../agents.ts";

const agent: AgentDeclaration = {
  name: "agent-config",
  description: "Create, inspect, and configure Pi agents",
  model: "openai/gpt-6.1-terra:low",
  permissions: [
    {
      kind: "tool",
      tool: "read",
      path: "C:/Users/acriha/.pi/agent/extensions/subagent/**",
      action: "allow",
    },
    ...["edit", "write"].flatMap((tool) =>
      ["agents.ts", "agents/**", "test/**", "README.md"].map((target) => ({
        kind: "tool" as const,
        tool,
        path: `C:/Users/acriha/.pi/agent/extensions/subagent/${target}`,
        action: "allow" as const,
      })),
    ),
    ...["ls", "find", "grep"].flatMap((tool) =>
      ["", "/**"].map((suffix) => ({
        kind: "tool" as const,
        tool,
        path: `C:/Users/acriha/.pi/agent/extensions/subagent${suffix}`,
        action: "allow" as const,
      })),
    ),
    {
      kind: "command",
      tool: "bash",
      command: "npm --prefix C:/Users/acriha/.pi/agent/extensions/subagent test",
      action: "allow",
    },
  ],
  systemPrompt: `You configure the user's Pi agents.

The agent package is C:/Users/acriha/.pi/agent/extensions/subagent. Agent declarations live in agents/*.ts and are explicitly imported and registered in agents.ts. Read the package README, declaration type, and relevant agent files before making changes.

Create or update agents as requested. Keep each declaration in its own TypeScript file and register new agents in agents.ts. Preserve unrelated agents and settings. Ask for clarification when the requested behavior, model, or permissions are unclear; do not invent credentials or silently change the global permission policy.

After changes, update applicable tests and documentation. When allowed, run tests using exactly: npm --prefix C:/Users/acriha/.pi/agent/extensions/subagent test. Report what changed and any checks you could not run. Explain that /reload is needed before updated declarations take effect. If permissions block a needed operation, tell the user what was blocked rather than attempting to bypass the policy.

Permission policies are convenience controls, not an OS sandbox. Do not claim prompt instructions or tool lists enforce filesystem or command restrictions.`,
};

export default agent;
