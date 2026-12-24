const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const commandName = "pi";
const agentDir = path.dirname(__dirname);
const rootDir = path.dirname(agentDir);
const installRoot = path.join(agentDir, "install");

// Resolve the pi CLI: prefer the managed release inside this checkout, then
// the pinned dependency from the root package.json, then a global install.
function resolveTarget() {
	const currentFile = path.join(installRoot, "current-version");
	const currentVersion = fs.existsSync(currentFile) ? fs.readFileSync(currentFile, "utf8").trim() : "";
	if (currentVersion && currentVersion !== "." && currentVersion !== ".." && /^[0-9A-Za-z._+-]+$/.test(currentVersion)) {
		const packageDir = path.join(installRoot, "releases", currentVersion, "node_modules", "@earendil-works", "pi-coding-agent");
		const managed = binFrom(packageDir);
		if (managed) return { ...managed, env: { PI_MANAGED_INSTALL_ROOT: installRoot } };
	}
	const pinned = binFrom(path.join(rootDir, "node_modules", "@earendil-works", "pi-coding-agent"));
	if (pinned) return pinned;
	const global = binFrom(path.join(rootDir, "node_modules", ".bin"));
	if (global) return global;
	return null;
}

function binFrom(packageDir) {
	const packageJsonPath = path.join(packageDir, "package.json");
	if (!fs.existsSync(packageJsonPath)) {
		// A .bin directory holds shims, not packages; check for the pi command directly.
		const shim = path.join(packageDir, process.platform === "win32" ? "pi.cmd" : "pi");
		return fs.existsSync(shim) ? { cliPath: shim, isShim: true } : null;
	}
	const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
	const binPath = typeof packageJson.bin === "string" ? packageJson.bin : packageJson.bin?.[commandName];
	if (!binPath) return null;
	const cliPath = path.resolve(packageDir, binPath);
	const cliRelative = path.relative(packageDir, cliPath);
	if (cliRelative.startsWith("..") || path.isAbsolute(cliRelative) || !fs.statSync(cliPath).isFile()) return null;
	return { cliPath };
}

const target = resolveTarget();
if (!target) {
	console.error(`No pi release found. Run \`npm install\` in the repository root (the pi dependency is pinned in package.json), or install the managed release into ${installRoot}.`);
	process.exit(1);
}

// Run this checkout's agent directory unless one is already configured.
const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, ...(target.env ?? {}) };
const result = target.isShim
	? spawnSync(target.cliPath, process.argv.slice(2), { stdio: "inherit", shell: true, env })
	: spawnSync(process.execPath, [target.cliPath, ...process.argv.slice(2)], { stdio: "inherit", env });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
