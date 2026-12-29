import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// Isolate this test file's browser profile so parallel test files never
// fight over the same user-data dir.
process.env.PI_BROWSER_PROFILE = mkdtempSync(path.join(tmpdir(), "pi-browser-tool-test-"));
import extension from "../index.ts";

function harness() {
	const tools = {};
	const hooks = {};
	const pi = {
		registerTool: (tool) => { tools[tool.name] = tool; },
		on: (name, handler) => { hooks[name] = handler; },
	};
	extension(pi);
	return { tools, hooks };
}

const result = (tool, params) => tool.execute("call-1", params);
const body = (out) => out.content.map((block) => block.text).join("\n");

test("the browser tool runs an ordered array of required capabilities", async (t) => {
	const { tools, hooks } = harness();
	assert.deepEqual(Object.keys(tools), ["browser"]);
	const tool = tools.browser;
	assert.equal(tool.name, "browser");
	// actions is a required array of the capability literals.
	const actions = tool.parameters.properties.actions;
	assert.equal(actions.type, "array");
	assert.deepEqual(actions.items.anyOf.map((entry) => entry.const).sort(), ["click", "navigate", "screenshot", "type", "view"]);
	assert.equal(typeof hooks.session_shutdown, "function");

	const server = createServer((req, res) => {
		if (req.url === "/") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(`<html><head><title>Start</title></head><body><a href="/next" id="link">Go next</a></body></html>`);
		} else if (req.url === "/next") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(`<html><head><title>Next</title></head><body><p id="marker">arrived</p></body></html>`);
		} else {
			res.writeHead(404).end();
		}
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const base = `http://127.0.0.1:${server.address().port}`;

	// A single navigate + view sequence in one call.
	const first = await result(tool, { actions: ["navigate", "view"], url: `${base}/`, maxLength: 5_000 });
	assert.match(body(first), /\[1\/2 navigate\]/);
	assert.match(body(first), /Title: Start/);
	assert.match(body(first), /\[2\/2 view\]/);
	assert.match(body(first), /Go next/);
	assert.deepEqual(first.details.steps.map((step) => step.action), ["navigate", "view"]);

	// Click continues in the same stateful browser.
	const clicked = await result(tool, { actions: ["click"], selector: "#link" });
	assert.match(body(clicked), /\[1\/1 click\]/);
	assert.match(body(clicked), /Clicked <a> "Go next"/);
	assert.equal(clicked.details.steps[0].url, `${base}/next`);

	// Statefulness: view still shows the clicked page.
	const after = await result(tool, { actions: ["view"] });
	assert.match(body(after), /arrived/);

	// Validation: actions is required and non-empty.
	const missing = await result(tool, {});
	assert.match(body(missing), /actions is required and must be a non-empty array/);
	const empty = await result(tool, { actions: [] });
	assert.match(body(empty), /actions is required and must be a non-empty array/);

	// Unknown capability stops the sequence with partial results.
	const unknown = await result(tool, { actions: ["view", "teleport"] });
	assert.match(body(unknown), /unknown capability "teleport" at actions\[1\]/);
	assert.equal(unknown.details.error, true);

	// A failing step stops the sequence.
	const failed = await result(tool, { actions: ["navigate", "view"], url: "http://127.0.0.1:1/" });
	assert.match(body(failed), /browser error: navigate/);
	assert.equal(failed.details.steps.length, 1);
	assert.equal(failed.details.steps[0].error, true);

	await hooks.session_shutdown({ reason: "quit" });
});

test("renderCall leads with the tool name and follows the built-in convention", () => {
	const { tools } = harness();
	const tool = tools.browser;
	const theme = { fg: (_color, text) => text, bold: (text) => text };
	// Text pads lines to the terminal width; trim for assertions.
	const render = (args, context) => tool.renderCall(args, theme, context).render(200).map((line) => line.trimEnd()).join("\n").trim();
	// Collapsed: bold name, action flow, then the URL or click target.
	assert.equal(render({ actions: ["navigate", "view"], url: "https://example.com/" }, { expanded: false }),
		"browser navigate → view https://example.com/");
	assert.equal(render({ actions: ["click"], selector: "#submit" }, { expanded: false }),
		"browser click #submit");
	// Expanded: every argument as a "key: value" line under the name.
	const expanded = render({ actions: ["navigate"], url: "https://example.com/", timeout: 5_000 }, { expanded: true });
	assert.match(expanded, /^browser\n/);
	assert.match(expanded, /actions: \[\n\s+"navigate"/);
	assert.match(expanded, /url: https:\/\/example\.com\//);
	assert.match(expanded, /timeout: 5000/);
});