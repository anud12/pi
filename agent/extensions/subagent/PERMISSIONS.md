# Permissions

The extension checks Pi tool calls, shell commands, `!` / `!!` commands, and subagent launches. The default is **deny**, including when an agent declares no rules. `ask` requires an interactive UI and otherwise denies.

Rules are declared at the agent level only: each agent's `permissions` array using the `kind`, `action`, and selector fields shown below. Every rule must specify a `path`, `tool` rules must also name the `tool` they cover, and `subagent` rules must name the `agent` they cover (a name or `*` for any). They apply while that agent is selected with `/agent`, or while it is running as a subagent. The agent's rules are evaluated in order; the last matching rule wins. Paths are relative to the launch directory unless absolute; they are matched against the absolute target path. Paths and patterns use forward slashes. A single `*` matches any characters except `/`, and `**` matches across `/`; matching covers the entire value. `*` can match an empty string. A pattern ending in `/<wildcard>` (e.g. `./**` or `dir/*`) also matches the directory itself, so a single rule covers the folder and all of its descendants. Windows matches are case-insensitive. Symlinks are not resolved.

Example agent `permissions` array (illustrative only):

```yaml
permissions:
  - { kind: tool, tool: read, path: "./**", action: allow }
  - { kind: tool, tool: write, path: "./**", action: ask }
  - { kind: command, tool: bash, command: "git status", path: ".", action: allow }
  - { kind: subagent, agent: project-inspect, path: ".", action: allow }
```

Denied tool calls report the policy root and an example rule for the specific request, including an absolute path when available. Review the example and the agent's existing rules before adding it; an invalid rule or an unanswered approval can also cause denial. A call without a path argument (shell commands, MCP tools, capability tools such as browser or codemode) is matched against the working directory instead, so a path-scoped rule confines it to agents working inside that directory. For delegated embedded agents the policy root may differ from the task working directory.

`tool` rules match Pi tool names and optionally their `path` or `file_path` argument, or an `api` array of the tool's capabilities. An `api`-scoped rule (for example `{ kind: tool, tool: browser, api: [navigate, view, click], action: allow }`) only covers the listed capabilities; a tool call with an `actions` array is checked per capability, and a requested capability missing from the rule does not match it. Rules without `api` cover every capability of the tool. Tools without a path argument (browser, codemode, MCP tools) match the rule's `path` against the working directory. `bash` and `powershell` use `command` rules instead of `tool` rules, and their rule `path` is matched against the working directory as well. `!` and `!!` use `command` rules with `tool: "user_bash"`. Command patterns match the **entire raw command string**, not parsed shell commands. `subagent` rules match the agent name they declare (required; `*` matches any agent) and the optional child working directory, and each task in a parallel/chain request is checked. Children running embedded agents inherit the original launch-directory policy; children running project agents use that agent's task working directory as their policy root. Their own Pi tool calls are also checked as long as the extension loads normally.

These rules are a convenience control, **not a security boundary**. Allowed shell commands can execute arbitrary programs and access files; wildcards can match shell operators. Other extensions execute code with your OS permissions and may bypass hooks, mutate calls after checks, or spawn processes directly. Symlinks and nonstandard tools can bypass path intent. Pi started with extensions disabled bypasses this policy. The child-agent identity is passed through an environment variable and is not tamper-proof. Use an OS sandbox for containment.
