/**
 * Stateful headless browser tools for Pi.
 *
 * - browser_navigate: open a URL in the session's persistent browser
 * - browser_view: return the current page's HTML
 * - browser_click: click an element with an imaginary pointer that moves
 *   along a noisy human-like path before pressing
 *
 * The browser lives for the whole session (cookies, tabs, and pointer
 * position persist across calls) and closes after 5 idle minutes.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Page } from "playwright";
import { BrowserDriver } from "./driver.ts";

const driver = new BrowserDriver();

const text = (value: string) => [{ type: "text" as const, text: value }];

/** Describe an element briefly for the click confirmation. */
async function describe(page: Page, locator: ReturnType<Page["locator"]>): Promise<string> {
	try {
		const tag = await locator.evaluate((element) => element.tagName.toLowerCase());
		const label = (await locator.evaluate((element) => (element.textContent ?? "").trim().replace(/\s+/g, " "))).slice(0, 80);
		return label ? `<${tag}> "${label}"` : `<${tag}>`;
	} catch {
		return "element";
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "browser_navigate",
		label: "Browser navigate",
		description: "Open a URL in the persistent headless browser and report the page title and final URL. The browser keeps cookies and page state across calls.",
		parameters: Type.Object({
			url: Type.String({ description: "URL to open, including scheme (https://...)" }),
		}),
		async execute(_toolCallId, params) {
			return driver.run(async (page) => {
				try {
					await page.goto(params.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
				} catch (error) {
					return { content: text(`browser_navigate error: ${error instanceof Error ? error.message : String(error)}`), details: { error: true } };
				}
				const title = await page.title().catch(() => "");
				return {
					content: text(`Navigated to ${page.url()}\nTitle: ${title || "(none)"}`),
					details: { url: page.url(), title },
				};
			});
		},
	});

	pi.registerTool({
		name: "browser_view",
		label: "Browser view",
		description: "Return the HTML of the currently open page (truncated to maxLength characters).",
		parameters: Type.Object({
			maxLength: Type.Number({ description: "Maximum characters of HTML to return (default 40000)" }),
		}),
		async execute(_toolCallId, params) {
			const maxLength = params.maxLength && params.maxLength > 0 ? Math.floor(params.maxLength) : 40_000;
			return driver.run(async (page) => {
				const html = await page.content();
				const title = await page.title().catch(() => "");
				const truncated = html.length > maxLength;
				const body = truncated ? `${html.slice(0, maxLength)}\n... [truncated ${html.length - maxLength} of ${html.length} chars]` : html;
				return {
					content: text(`URL: ${page.url()}\nTitle: ${title || "(none)"}\n\n${body}`),
					details: { url: page.url(), title, truncated },
				};
			});
		},
	});

	pi.registerTool({
		name: "browser_click",
		label: "Browser click",
		description: "Click an element on the current page by CSS selector, visible text, or viewport coordinates. The pointer moves there with human-like motion first; the page sees real mouse events.",
		parameters: Type.Object({
			selector: Type.Optional(Type.String({ description: "CSS selector of the element to click" })),
			text: Type.Optional(Type.String({ description: "Visible text of the element to click (used when no selector is given)" })),
			x: Type.Optional(Type.Number({ description: "Viewport x coordinate to click (used when no selector or text is given)" })),
			y: Type.Optional(Type.Number({ description: "Viewport y coordinate to click" })),
		}),
		async execute(_toolCallId, params) {
			return driver.run(async (page) => {
				let target: { x: number; y: number };
				let description = "point";
				if (typeof params.x === "number" && typeof params.y === "number") {
					const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
					target = {
						x: Math.min(Math.max(params.x, 0), viewport.width),
						y: Math.min(Math.max(params.y, 0), viewport.height),
					};
				} else {
					const locator = params.selector
						? page.locator(params.selector).first()
						: params.text
							? page.getByText(params.text, { exact: false }).first()
							: undefined;
					if (!locator) return { content: text("browser_click error: provide selector, text, or x and y"), details: { error: true } };
					try {
						await locator.scrollIntoViewIfNeeded({ timeout: 5_000 });
					} catch {
						return { content: text(`browser_click error: element not visible or not found${params.selector ? ` for selector "${params.selector}"` : params.text ? ` for text "${params.text}"` : ""}`), details: { error: true } };
					}
					const box = await locator.boundingBox();
					if (!box) return { content: text("browser_click error: element has no bounding box"), details: { error: true } };
					description = await describe(page, locator);
					target = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
				}
				const path = await driver.moveTo(page, target);
				const beforeUrl = page.url();
				await driver.press(page);
				// Wait briefly for a resulting navigation; report whatever the
				// page shows if none starts (it may still commit before the next call).
				await Promise.race([
					page.waitForURL((url) => url.toString() !== beforeUrl, { timeout: 4_000 }).catch(() => undefined),
					new Promise((resolve) => setTimeout(resolve, 1_200)),
				]);
				const title = await page.title().catch(() => "");
				return {
					content: text(`Clicked ${description} at (${Math.round(target.x)}, ${Math.round(target.y)}) after a ${path.length}-step pointer move.\nURL: ${page.url()}\nTitle: ${title || "(none)"}`),
					details: { url: page.url(), title, target, steps: path.length },
				};
			});
		},
	});

	pi.on("session_shutdown", () => driver.dispose());
}