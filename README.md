# pi

Personal Pi agent configuration: extensions (subagent, browser, paste-files) and
model definitions.

## Setup

### Prerequisites

- Git
- Node.js (the extension tests use `node --experimental-strip-types`, so Node 22.6+ recommended)
- npm

### Clone and initialize

```sh
git clone --branch paste-files-extension https://github.com/anud12/pi.git
cd pi
```

The repo is default-deny: `.gitignore` tracks only the listed config and extension
source, so a fresh clone contains no runtime data (sessions, caches, `node_modules`).
Initialize the tracked packages by installing their dependencies:

```sh
cd agent/extensions/subagent && npm install
cd ../browser && npm install
```

Or, since the repo root defines npm workspaces, a single install at the root is
equivalent:

```sh
npm install
```

Then make the `agent` folder your Pi agent directory (defaults to `~/.pi/agent` on
Linux/macOS, `%USERPROFILE%\.pi\agent` on Windows) — either point Pi at this
checkout or copy/symlink `agent/` into place.

### Configure models

Edit `agent/models.json` for your providers (e.g. a local LM Studio / llama.cpp
OpenAI-compatible server) and adjust `agent/settings.json`
(`defaultProvider`, `defaultModel`, `enabledModels`) to match. Model IDs referenced
by agents in `agent/extensions/subagent/agents/*.yaml` must be `"provider/id"`
pairs defined in `models.json`.

### Agents

Agent definitions live in `agent/extensions/subagent/agents/` (YAML or TypeScript).
`blank.yaml` is the default general-purpose agent and the documented reference
example: copy it to a new filename — the agent name is the file path relative to
`agents/` (subfolders become `/`-separated names) — and adjust `model`,
`permissions`, and `mcp` as needed. Files are discovered automatically; run
`/reload` in Pi afterwards. The folder's `.gitignore` tracks only `blank.yaml`,
so your own agents stay local unless un-ignored.

### Verify

Run the subagent extension test suite:

```sh
cd agent/extensions/subagent
npm test
```

Expected: 60 tests, all passing.

## Run

```sh
npm start
```

This runs `agent/bin/pi-launcher.js`, which launches pi using this checkout's
`agent/` folder as the agent directory (settings, models, and extensions all come
from the clone). The pi release itself is vendored in git under
`agent/install/releases/`, so no installer or global pi is needed; a global
`npm install` is only required for the extension test suites.

## Footer customization (local patch)

The footer in the vendored pi release is patched locally into a 2×2 grid:

| | left | right |
| --- | --- | --- |
| **row 1** | cwd (with git branch / session name) | context usage (`82k/500k (16.4%) (auto)`) + session id |
| **row 2** | extension statuses (e.g. the subagent selector's `agent: blank`) | token stats (`↑… ↓… R… CH…% $…`) + model name (+ thinking level) |

- The context usage percentage still colorizes (yellow >70%, red >90%).
- The old bottom extension-status line was merged into the bottom-left cell.
- On narrow terminals the cells truncate left-to-right, keeping the model name visible.

Layout after the patch:

```
~/.pi (main)            14k/500k (2.9%) (auto) • session <id>
agent: blank                     ↑10 ↓12 R4.2k CH99.8%  •  <model> • thinking level
```

Patched files (under `agent/install/releases/<version>/node_modules/@earendil-works/pi-coding-agent/`):

| File | Notes |
| --- | --- |
| `dist/bundle/chunks/chunk-KSDI5FD4.js` | **The one that actually runs** — the `pi` binary uses the bundled `dist/bundle/cli.js`, where the footer is inlined (minified) in this chunk. |
| `dist/modes/interactive/components/footer.js` | Unbundled copy, kept in sync for consistency; editing it alone has no effect. |

⚠️ Both files live inside the vendored release, so **updating pi wipes the patch**.
After a version bump, re-apply the changes to the new release's chunk (search for
`no-model` / `FooterComponent` to locate it) and commit.
