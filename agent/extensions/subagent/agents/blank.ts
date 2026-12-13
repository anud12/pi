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
  team: {
    associates: [
      { name: "rex", subagent: "blank", heartbeat_period: 30, scale_to_zero_after: 60 },
      { name: "mia", subagent: "blank", heartbeat_period: 30, scale_to_zero_after: 60 },
    ],
  },
};

export default agent;
