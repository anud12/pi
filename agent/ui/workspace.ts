#!/usr/bin/env node
/** Opt-in Pi launcher: keep the managed CLI lifecycle, replace only interactive mode. */
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectWorkspace } from "./workspace-link.ts";
import { WorkspaceHost, type PiModules } from "./workspace-host.ts";

const here = dirname(fileURLToPath(import.meta.url));
const install = resolve(here, "../install");
const version = (await readFile(join(install, "current-version"), "utf8")).trim();
const supported = "1.6.0";
if (version !== supported) throw new Error(`The workspace integration targets Pi ${supported}, found ${version}. Use stock pi for this release.`);
const packages = join(install, "releases", version, "node_modules", "@earendil-works");
const agent = (path: string) => pathToFileURL(join(packages, "pi-coding-agent", "dist", path)).href;
const tui = pathToFileURL(join(packages, "pi-tui", "dist", "index.js")).href;
process.env.PI_MANAGED_INSTALL_ROOT = install;

const { setupCli } = await import(agent("cli/setup.js"));
const { main } = await import(agent("main.js"));
const { InteractiveMode } = await import(agent("modes/interactive/interactive-mode.js"));
setupCli();

InteractiveMode.prototype.run = async function () {
	const runtime = this.runtimeHost;
	if (!runtime?.session) throw new Error("Missing runtime in the installed Pi interactive mode");
	// The stock constructor ran, but its footer and renderer are never mounted.
	this.footerDataProvider.dispose();
	const name = process.platform === "win32" ? "pi-ui.exe" : "pi-ui";
	const binary = process.env.PI_UI_BINARY || join(here, "frontend", "target", "debug", name);
	const modules: PiModules = {
		api: await import(agent("index.js")),
		theme: await import(agent("modes/interactive/theme/theme.js")),
		tui: await import(tui),
		keys: await import(agent("core/keybindings.js")),
		footer: await import(agent("core/footer-data-provider.js")),
		clipboard: await import(agent("utils/clipboard.js")),
		sessionCwd: await import(agent("core/session-cwd.js")),
	};
	let link: Awaited<ReturnType<typeof connectWorkspace>> | undefined;
	try {
		link = await connectWorkspace(binary);
		const stop = () => { void link?.close(); };
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		try { await new WorkspaceHost(runtime, modules, link).run(this.options); }
		finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
	} catch (error) {
		await link?.close();
		await runtime.dispose();
		throw error;
	} finally {
		modules.theme.stopThemeWatcher();
	}
};

await main(process.argv.slice(2));
