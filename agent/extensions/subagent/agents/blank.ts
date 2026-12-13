import type { AgentDeclaration } from "../agents.ts";

const agent: AgentDeclaration = {
  name: "blank",
  description: "General-purpose blank agent",
  permissions: [
    { kind: "tool", action: "allow" },
    { kind: "command", action: "allow" },
    { kind: "subagent", action: "allow", maxConcurrent: 20 },
  ],
  systemPrompt: `General-purpose assistant.`, 
};

export default agent;
