import assert from "node:assert/strict";
import { test, after } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// Isolate this test file's browser profile so parallel test files never
// fight over the same user-data dir.
process.env.PI_BROWSER_PROFILE = mkdtempSync(path.join(tmpdir(), "pi-browser-driver-test-"));
import { BrowserDriver, noisePath, gaussian } from "../driver.ts";

test("noisePath wanders but stays bounded and finite", () => {
	const path = noisePath({ x: 10, y: 10 }, { x: 600, y: 400 });
	assert.ok(path.length >= 12 && path.length <= 60, `unexpected length ${path.length}`);
	for (const point of path) {
		assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y));
		// Stay within the from/to bounding box plus a generous noise margin.
		assert.ok(point.x > -100 && point.x < 700 && point.y > -100 && point.y < 500);
	}
	// Noise decays towards the target, so the final point lands accurately.
	const last = path[path.length - 1];
	const landing = Math.hypot(last.x - 600, last.y - 400);
	assert.ok(landing < 10, `final point should land near the target, distance ${landing}`);
});

test("gaussian is roughly standard normal", () => {
	let sum = 0;
	let sumSquares = 0;
	const n = 5000;
	for (let i = 0; i < n; i++) {
		const value = gaussian();
		sum += value;
		sumSquares += value * value;
	}
	assert.ok(Math.abs(sum / n) < 0.1);
	assert.ok(Math.abs(sumSquares / n - 1) < 0.15);
});

test("driver navigates, clicks with pointer motion, and keeps state", { timeout: 60_000 }, async (t) => {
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
	const driver = new BrowserDriver();
	t.after(() => driver.dispose());

	// Navigate and view.
	const first = await driver.run(async (page) => {
		await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
		return page.content();
	});
	assert.match(first, /Go next/);

	// Click by selector: pointer moves, then the page navigates.
	const clicked = await driver.run(async (page) => {
		const locator = page.locator("#link");
		const box = await locator.boundingBox();
		const path = await driver.moveTo(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
		const beforeUrl = page.url();
		await driver.press(page);
		await page.waitForURL((url) => url.toString() !== beforeUrl, { timeout: 5_000 }).catch(() => undefined);
		return { url: page.url(), steps: path.length, title: await page.title() };
	});
	assert.equal(clicked.url, `${base}/next`);
	assert.equal(clicked.title, "Next");
	assert.ok(clicked.steps >= 12);

	// Statefulness: the same browser serves the next call.
	const second = await driver.run(async (page) => {
		assert.equal(page.url(), `${base}/next`);
		assert.equal(driver.pointerPosition !== undefined, true);
		return (await page.locator("#marker").textContent())?.trim();
	});
	assert.equal(second, "arrived");

	assert.equal(driver.isOpen, true);
	await driver.dispose();
	assert.equal(driver.isOpen, false);
});