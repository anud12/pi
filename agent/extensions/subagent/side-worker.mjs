// Executed in a separate Node process. Only this process runs the automatic side prompt.
import { readFileSync } from "node:fs";
import { join } from "node:path";

const deadline = setTimeout(() => process.exit(1), 180_000);
deadline.unref();
const [, , sdkUrl, agentDir, file] = process.argv;
let session;
try {
	const { model: reference, thinkingLevel, systemPrompt, prompt, mcp, agent } = JSON.parse(readFileSync(0, "utf8"));
	const { registerPermissions } = await import("./permissions.ts");
	const { createAgentSession, createMcpExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import(sdkUrl);
	const cwd = process.cwd();
	const settingsManager = SettingsManager.inMemory();
	// The agent's declared MCP servers, without their permission rules.
	const servers = Object.entries(mcp ?? {}).map(([name, declaration]) => {
		const { permissions, ...config } = declaration;
		return [name, config];
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir, settingsManager, systemPrompt,
		noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
		extensionFactories: [
			...(servers.length ? [createMcpExtension({ loadConfig: () => ({ servers: [], errors: [] }) })] : []),
			(pi) => {
				registerPermissions(pi, () => agent);
				for (const [name, config] of servers) pi.registerMcpServer(name, config);
			},
		],
	});
	await resourceLoader.reload();
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
	const slash = reference.indexOf("/");
	const model = modelRuntime.getModel(reference.slice(0, slash), reference.slice(slash + 1));
	if (!model || !modelRuntime.hasConfiguredAuth(model.provider)) {
		process.exitCode = 2;
	} else {
		({ session } = await createAgentSession({
			cwd, agentDir, model, thinkingLevel, modelRuntime, resourceLoader, settingsManager,
			tools: [...(agent?.tools ?? ["read", "bash", "edit", "write"]), ...servers.map(([name]) => `mcp__${name}__*`)],
			sessionManager: SessionManager.open(file, undefined, cwd),
		}));
		await session.bindExtensions({});
		await session.prompt(prompt);
		const last = session.messages.at(-1);
		if (last?.role !== "assistant" || last.stopReason !== "stop") process.exitCode = 1;
	}
} catch {
	// Never relay provider errors (which may contain private text) to the main session.
	process.exitCode = 1;
} finally {
	session?.dispose();
}
