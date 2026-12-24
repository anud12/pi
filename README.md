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
example: copy it, change `name`, and adjust `model`, `slot`, `sideAgent`,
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

This runs `agent/bin/pi-launcher.js`, which launches the managed pi release using
this checkout's `agent/` folder as the agent directory (settings, models, and
extensions all come from the clone).

A fresh clone has no `agent/install/` yet (the managed release is an install
artifact, like `node_modules`). Provide it once by running the Pi installer
(https://pi.dev) with this checkout's `agent/` as the agent dir, or by copying an
existing `agent/install/` folder in. Then `npm start` works.
