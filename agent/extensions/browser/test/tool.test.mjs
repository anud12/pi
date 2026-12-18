import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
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

test("the browser tool exposes navigate, view, and click capabilities", async (t) => {
	const { tools, hooks } = harness();
	assert.deepEqual(Object.keys(tools), ["browser"]);
	const tool = tools.browser;
	assert.equal(tool.name, "browser");
	// The action parameter is an enum of the capabilities.
	const actionSchema = tool.parameters.properties.action;
	const literals = actionSchema.anyOf.map((entry) => entry.const);
	assert.deepEqual(literals.sort(), ["click", "navigate", "view"]);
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

	// navigate
	const first = await result(tool, { action: "navigate", url: `${base}/` });
	assert.match(body(first), /Navigated to/);
	assert.match(body(first), /Title: Start/);

	// view
	const html = await result(tool, { action: "view", maxLength: 5_000 });
	assert.match(body(html), /Go next/);
	assert.equal(html.details.truncated, false);

	// click navigates and keeps state
	const clicked = await result(tool, { action: "click", selector: "#link" });
	assert.match(body(clicked), /Clicked <a> "Go next"/);
	assert.equal(clicked.details.url, `${base}/next`);

	// statefulness: view still shows the clicked page
	const after = await result(tool, { action: "view" });
	assert.match(body(after), /arrived/);

	// capability validation
	const missing = await result(tool, { action: "navigate" });
	assert.match(body(missing), /browser error: navigate requires a url/);
	const unknown = await result(tool, { action: "teleport" });
	assert.match(body(unknown), /unknown capability "teleport"/);
	const noTarget = await result(tool, { action: "click" });
	assert.match(body(noTarget), /browser error: click requires selector, text, or x and y/);

	await hooks.session_shutdown({ reason: "quit" });
});