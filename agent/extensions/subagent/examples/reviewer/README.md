# Local reviewer example

This directory is a sample project root; its `.pi_local` directory is the package. From here:

```sh
cd .pi_local
npm install
# With TypeScript installed separately:
tsc --project tsconfig.json
```

The `file:../../../pi-local-sdk` dependency is relative to the example package and works in this repository. When copying `.pi_local` into another project, change that dependency to the relative or absolute path of your installed `subagent/pi-local-sdk`, then run `npm install` there. The extension does not install dependencies. npm can execute dependency lifecycle scripts: inspect dependencies before installing, or consider `npm install --ignore-scripts`. You can add your own dependencies to the package.

The package exports an array containing one `agent()` declaration. It grants read permission for the launch directory and descendants; global and working-directory rules can override it. Neither permissions nor the read-only prompt are a sandbox. For other entry formats and selection, see the [subagent README](../../README.md).

Project package code runs in the parent Pi process, not inside a sandbox. Only approve trusted projects: Pi asks for explicit confirmation before import. Without a UI it refuses to load project code unless a delegated child inherits approval for that working directory. Start Pi from this example directory and use `/agent local-reviewer`, or delegate with `agentScope: "project"` or `"both"`. Use `/reload` after changing the package.
