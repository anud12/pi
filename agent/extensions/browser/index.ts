/**
 * Stateful browser tool for Pi.
 *
 * A single `browser` tool with an array of capabilities:
 * - navigate: open a URL in the session's persistent browser
 * - view: return the current page's HTML
 * - click: click an element with an imaginary pointer that moves along
 *   a noisy human-like path before pressing
 *
 * The browser lives for the whole session (cookies, page, and pointer
 * position persist across calls) and closes after 5 idle minutes.
 * It runs on a persistent user-data profile, so cookies, cache, and
 * history survive across Pi sessions. Set PI_BROWSER_HEADED=1 to open
 * a visible window (e.g. to solve captchas manually).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { Page } from "playwright";
import { BrowserDriver } from "./driver.ts";

const driver = new BrowserDriver();

const text = (value: string) => [{ type: "text" as const, text: value }];

const error = (message: string) => ({ content: text(`browser error: ${message}`), details: { error: true } });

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

type Capability = "navigate" | "view" | "click" | "type" | "screenshot";

type BrowserParameters = {
	actions: Capability[];
	url?: string;
	maxLength?: number;
	selector?: string;
	text?: string;
	x?: number;
	y?: number;
	headed?: boolean;
	submit?: boolean;
	timeout?: number;
};

async function navigate(params: BrowserParameters) {
	if (!params.url) return error("navigate requires a url");
	const timeout = params.timeout && params.timeout > 0 ? Math.floor(params.timeout) : 30_000;
	return driver.run(async (page) => {
		try {
			await page.goto(params.url, { waitUntil: "domcontentloaded", timeout });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const title = await page.title().catch(() => "");
			// On timeout the navigation may still commit; report where we are.
			if (err instanceof Error && err.name === "TimeoutError") {
				return {
					content: text(`navigate: ${message}\nCurrent URL: ${page.url()}\nTitle: ${title || "(none)"}`),
					details: { action: "navigate", url: page.url(), title, timedOut: true },
				};
			}
			// A genuine failure (DNS, refused, unsafe port, ...) stops the sequence.
			return {
				content: text(`browser error: navigate: ${message}`),
				details: { action: "navigate", url: page.url(), title, error: true },
			};
		}
		const title = await page.title().catch(() => "");
		return {
			content: text(`Navigated to ${page.url()}\nTitle: ${title || "(none)"}`),
			details: { action: "navigate", url: page.url(), title },
		};
	}, params.headed);
}

async function view(params: BrowserParameters) {
	const maxLength = params.maxLength && params.maxLength > 0 ? Math.floor(params.maxLength) : 40_000;
	return driver.run(async (page) => {
		const html = await page.content();
		const title = await page.title().catch(() => "");
		const truncated = html.length > maxLength;
		const body = truncated ? `${html.slice(0, maxLength)}\n... [truncated ${html.length - maxLength} of ${html.length} chars]` : html;
		return {
			content: text(`URL: ${page.url()}\nTitle: ${title || "(none)"}\n\n${body}`),
			details: { action: "view", url: page.url(), title, truncated },
		};
	}, params.headed);
}

async function click(params: BrowserParameters) {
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
			if (!locator) return error("click requires selector, text, or x and y");
			try {
				await locator.scrollIntoViewIfNeeded({ timeout: 5_000 });
			} catch {
				return error(`click: element not visible or not found${params.selector ? ` for selector "${params.selector}"` : params.text ? ` for text "${params.text}"` : ""}`);
			}
			const box = await locator.boundingBox();
			if (!box) return error("click: element has no bounding box");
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
			details: { action: "click", url: page.url(), title, target, steps: path.length },
		};
	}, params.headed);
}

async function typeText(params: BrowserParameters) {
	if (params.text === undefined) return error("type requires text");
	return driver.run(async (page) => {
		const locator = params.selector
			? page.locator(params.selector).first()
			: page.locator("input:focus, textarea:focus").first();
		let description = "the focused field";
		try {
			await locator.scrollIntoViewIfNeeded({ timeout: 3_000 });
			description = await describe(page, locator);
		} catch {
			// keep the generic description
		}
		try {
			await locator.fill(params.text, { timeout: 5_000 });
		} catch (err) {
			return error(`type: could not fill field${params.selector ? ` for selector "${params.selector}"` : ""}: ${err instanceof Error ? err.message : String(err)}`);
		}
		const beforeUrl = page.url();
		if (params.submit) await locator.press("Enter");
		// Wait briefly for a resulting navigation; report whatever the
		// page shows if none starts.
		await Promise.race([
			page.waitForURL((url) => url.toString() !== beforeUrl, { timeout: 4_000 }).catch(() => undefined),
			new Promise((resolve) => setTimeout(resolve, 1_200)),
		]);
		const title = await page.title().catch(() => "");
		return {
			content: text(`Typed ${JSON.stringify(params.text)} into ${description}${params.submit ? " and pressed Enter" : ""}.\nURL: ${page.url()}\nTitle: ${title || "(none)"}`),
			details: { action: "type", url: page.url(), title, submit: Boolean(params.submit) },
		};
	}, params.headed);
}

const runStep = (capability: Capability, params: BrowserParameters) =>
	capability === "navigate" ? navigate(params)
		: capability === "view" ? view(params)
			: capability === "type" ? typeText(params)
				: capability === "screenshot" ? screenshot(params)
					: click(params);

/** Capture the current viewport as a PNG image block. */
async function screenshot(params: BrowserParameters) {
	return driver.run(async (page) => {
		const title = await page.title().catch(() => "");
		const url = page.url();
		const buffer = await page.screenshot({ type: "png" });
		return {
			content: [
				{ type: "image" as const, data: buffer.toString("base64"), mimeType: "image/png" },
				...text(`Screenshot of ${url}\nTitle: ${title || "(none)"}`),
			],
			details: { action: "screenshot", url, title },
		};
	}, params.headed);
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "browser",
		label: "Browser",
		description:
			"Stateful browser. Run an ordered array of capabilities in one call: navigate (open a URL and report title/final URL; optional timeout in ms, default 30000 — on timeout the current URL is reported instead of failing), view (return the current page HTML), click (click by CSS selector, visible text, or viewport coordinates; the imaginary pointer moves with human-like motion first), type (fill a field, optionally submitting with Enter via submit: true), screenshot (capture the current viewport as a PNG image — use this to visually analyze pages). Parameters apply to the matching steps. Page state, cookies, and pointer position persist across calls, and the browser profile (cookies/cache/history) persists across Pi sessions. Pass headed: true to open a visible window (e.g. to solve captchas manually); it relaunches the browser when the mode changes. Throttle between successive navigations (enforced by the agent, not the tool).",
		parameters: Type.Object({
			actions: Type.Array(
				Type.Union([Type.Literal("navigate"), Type.Literal("view"), Type.Literal("click"), Type.Literal("type"), Type.Literal("screenshot")]),
				{ description: "Capabilities to run in order, e.g. [\"navigate\", \"view\", \"click\"]" },
			),
			url: Type.Optional(Type.String({ description: "navigate: URL to open, including scheme (https://...)" })),
			maxLength: Type.Optional(Type.Number({ description: "view: maximum characters of HTML to return (default 40000)" })),
			selector: Type.Optional(Type.String({ description: "click: CSS selector of the element to click" })),
			text: Type.Optional(Type.String({ description: "click: visible text of the element to click (used when no selector is given); type: the text to enter into the field" })),
			x: Type.Optional(Type.Number({ description: "click: viewport x coordinate (used when no selector or text is given)" })),
			y: Type.Optional(Type.Number({ description: "click: viewport y coordinate" })),
			headed: Type.Optional(Type.Boolean({ description: "launch/keep the browser in a visible window (true) or headless (false); relaunches the browser when the mode changes. Defaults to the PI_BROWSER_HEADED environment variable." })),
			submit: Type.Optional(Type.Boolean({ description: "type: press Enter after filling the field (e.g. to submit a search form)" })),
			timeout: Type.Optional(Type.Number({ description: "navigate: timeout in milliseconds (default 30000). On timeout the current URL is reported instead of failing." })),
		}),
		async execute(_toolCallId, params: BrowserParameters) {
			const actions = params.actions;
			if (!Array.isArray(actions) || actions.length === 0) return error("actions is required and must be a non-empty array of navigate, view, click, type, or screenshot");
			const steps: unknown[] = [];
			const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [];
			for (const [index, capability] of actions.entries()) {
				if (!["navigate", "view", "click", "type", "screenshot"].includes(capability))
					return { content: text(`browser error: unknown capability "${String(capability)}" at actions[${index}] (expected navigate, view, click, type, or screenshot)`), details: { error: true, steps } };
				const step = await runStep(capability, params);
				steps.push(step.details);
				content.push({ type: "text", text: `[${index + 1}/${actions.length} ${capability}]` });
				for (const block of step.content as Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>)
					content.push(block);
				if (step.details && (step.details as { error?: boolean }).error) break;
			}
			return { content, details: { steps } };
		},

		// Built-in convention: bold tool name first, then the key details.
		// Collapsed shows the action flow plus the URL or click target; expanded
		// dumps every argument as a "key: value" line.
		renderCall(args, theme, context) {
			const a = (args ?? {}) as Partial<BrowserParameters>;
			const actions = Array.isArray(a.actions) ? a.actions.filter((entry): entry is Capability => typeof entry === "string") : [];
			const title = theme.fg("toolTitle", theme.bold("browser"));
			if (!context?.expanded) {
				let text = `${title} ${theme.fg("accent", actions.length > 0 ? actions.join(" → ") : "...")}`;
				const target = typeof a.url === "string" && a.url ? a.url
					: typeof a.selector === "string" && a.selector ? a.selector
						: typeof a.text === "string" && a.text ? JSON.stringify(a.text)
							: typeof a.x === "number" && typeof a.y === "number" ? `(${a.x}, ${a.y})`
								: undefined;
				if (target) {
					const preview = target.length > 60 ? `${target.slice(0, 57)}...` : target;
					text += ` ${theme.fg("muted", preview)}`;
				}
				return new Text(text, 0, 0);
			}
			const lines = Object.entries(a)
				.map(([key, value]) => `  ${key}: ${typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value))}`)
				.join("\n");
			return new Text(lines ? `${title}\n${theme.fg("muted", lines)}` : title, 0, 0);
		},
	});

	pi.on("session_shutdown", () => driver.dispose());
}