# Permissions

The extension checks Pi tool calls, shell commands, `!` / `!!` commands, and subagent launches. The default is **deny**, including when no policy file exists. `ask` requires an interactive UI and otherwise denies.

- Global rules: `~/.pi/agent/permissions.json` (or the active Pi agent directory).
- Working-directory overrides: `.pi/permissions.json` directly under the directory where Pi was launched. This file can override global denies. **Do not launch Pi in an untrusted directory containing this file**: it is read even if Pi's project trust is disabled.

Agent-specific rules are declared in each agent's `permissions` array using the same `kind`, `action`, and selector fields shown below. They apply while that agent is selected with `/agent`, or while it is running as a subagent. The agent's rules are evaluated first, then global rules, then working-directory rules; the last matching rule wins. Policy files are re-read for every call. Invalid files or rules deny the affected action. Paths in either file are relative to the launch directory unless absolute; they are matched against the absolute target path. Paths and patterns use forward slashes. A single `*` matches any characters except `/`, and `**` matches across `/`; matching covers the entire value. `*` can match an empty string. A directory itself and its descendants need separate rules (e.g. `.` and `./**`). Windows matches are case-insensitive. Symlinks are not resolved.

Example `.pi/permissions.json` (illustrative only):

```json
{
  "rules": [
    { "kind": "tool", "tool": "read", "path": "./**", "action": "allow" },
    { "kind": "tool", "tool": "write", "path": "./**", "action": "ask" },
    { "kind": "command", "tool": "bash", "command": "git status", "action": "allow" },
    { "kind": "subagent", "agent": "project-inspect", "path": ".", "action": "allow" }
  ]
}
```

Denied tool calls report the policy root and an example rule for the specific request, including an absolute path when available. Review the example and existing overrides before adding it; an invalid policy or an unanswered approval can also cause denial. A path-less call cannot match a path-scoped rule. For delegated embedded agents the policy root may differ from the task working directory.

`tool` rules match Pi tool names and optionally their `path` or `file_path` argument, or an `api` array of the tool's capabilities. An `api`-scoped rule (for example `{ kind: tool, tool: browser, api: [navigate, view, click], action: allow }`) only covers the listed capabilities; a tool call with an `actions` array is checked per capability, and a requested capability missing from the rule does not match it. Rules without `api` cover every capability of the tool. Do not use path rules for tools with different path argument names; they won't match. `bash` and `powershell` use `command` rules instead of `tool` rules. `!` and `!!` use `command` rules with `tool: "user_bash"`. Command patterns match the **entire raw command string**, not parsed shell commands. `subagent` rules match the agent name and optional child working directory, and each task in a parallel/chain request is checked. Global and working-directory rules may also specify `principal` to match the currently selected or delegated agent name. Children running embedded agents inherit the original launch-directory policy; children running project agents use that agent's task working directory as their policy root. Their own Pi tool calls are also checked as long as the extension loads normally.

These rules are a convenience control, **not a security boundary**. Allowed shell commands can execute arbitrary programs and access files; wildcards can match shell operators. Other extensions execute code with your OS permissions and may bypass hooks, mutate calls after checks, or spawn processes directly. Symlinks and nonstandard tools can bypass path intent. Pi started with extensions disabled bypasses this policy. The child-agent identity is passed through an environment variable and is not tamper-proof. Use an OS sandbox for containment.
