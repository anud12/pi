/**
 * Stateful headless browser driver: one Chromium instance per extension
 * (per Pi process/session), lazily launched, reused across tool calls,
 * disposed when idle or when the session shuts down. Navigations are
 * serialized through a promise queue because a single page cannot run
 * concurrent operations.
 *
 * Clicks move an imaginary pointer: a curved path with Gaussian jitter
 * decaying towards the target, dispatched as real mouse-move events, so
 * pages see human-like pointer motion before the click.
 */
import { chromium, type Browser, type Page } from "playwright";

/** Close the browser after this long without any tool call. */
export const IDLE_MS = 5 * 60_000;

export interface Point {
	x: number;
	y: number;
}

/** Standard normal via Box-Muller. */
export function gaussian(): number {
	let u = 0;
	let v = 0;
	while (u === 0) u = Math.random();
	while (v === 0) v = Math.random();
	return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * A pointer path from `from` to `to`: a slightly curved quadratic Bézier
 * sampled with Gaussian noise that decays near the target, so the pointer
 * wanders but lands accurately.
 */
export function noisePath(from: Point, to: Point, amplitude = 6): Point[] {
	const dist = Math.hypot(to.x - from.x, to.y - from.y);
	const steps = Math.min(60, Math.max(12, Math.round(dist / 25)));
	const mx = (from.x + to.x) / 2;
	const my = (from.y + to.y) / 2;
	// Perpendicular offset for the control point: a gentle random bend.
	const nx = -(to.y - from.y);
	const ny = to.x - from.x;
	const len = Math.hypot(nx, ny) || 1;
	const bend = (Math.random() - 0.5) * Math.min(80, dist * 0.3);
	const cx = mx + (nx / len) * bend;
	const cy = my + (ny / len) * bend;
	const points: Point[] = [];
	for (let i = 1; i <= steps; i++) {
		const t = i / steps;
		const x = (1 - t) ** 2 * from.x + 2 * (1 - t) * t * cx + t * t * to.x;
		const y = (1 - t) ** 2 * from.y + 2 * (1 - t) * t * cy + t * t * to.y;
		const decay = 1 - t * 0.85;
		points.push({ x: x + gaussian() * amplitude * decay, y: y + gaussian() * amplitude * decay });
	}
	return points;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class BrowserDriver {
	private browser?: Browser;
	private page?: Page;
	private queue: Promise<unknown> = Promise.resolve();
	private pointer?: Point;
	private idleTimer?: NodeJS.Timeout;

	/** Serialize one operation on the shared page, launching lazily. */
	async run<T>(fn: (page: Page) => Promise<T>): Promise<T> {
		const result = this.queue.then(() => this.withPage(fn), () => this.withPage(fn));
		this.queue = result.catch(() => undefined);
		return result;
	}

	private async withPage<T>(fn: (page: Page) => Promise<T>): Promise<T> {
		this.resetIdle();
		if (!this.browser) {
			this.browser = await chromium.launch({ headless: true });
			this.page = await this.browser.newPage({ viewport: { width: 1280, height: 800 } });
			await this.page.goto("about:blank");
		}
		try {
			return await fn(this.page!);
		} catch (error) {
			// A disconnected browser cannot recover its state; drop it so the
			// next call relaunches cleanly.
			if (!this.browser?.isConnected()) await this.dispose();
			throw error;
		}
	}

	/** Move the imaginary pointer to (x, y) with noisy human-like motion. */
	async moveTo(page: Page, to: Point): Promise<Point[]> {
		const viewport = page.viewportSize() ?? { width: 1280, height: 800 };
		this.pointer ??= { x: Math.random() * viewport.width, y: Math.random() * viewport.height };
		const path = noisePath(this.pointer, to);
		for (const point of path) await page.mouse.move(point.x, point.y);
		await page.mouse.move(to.x, to.y);
		this.pointer = to;
		return path;
	}

	/** Press and release at the current pointer position with a human-like dwell. */
	async press(page: Page): Promise<void> {
		await sleep(30 + Math.random() * 90);
		await page.mouse.down();
		await sleep(40 + Math.random() * 80);
		await page.mouse.up();
	}

	private resetIdle(): void {
		this.idleTimer && clearTimeout(this.idleTimer);
		this.idleTimer = setTimeout(() => void this.dispose(), IDLE_MS);
		this.idleTimer.unref?.();
	}

	get pointerPosition(): Point | undefined {
		return this.pointer;
	}

	get isOpen(): boolean {
		return Boolean(this.browser?.isConnected());
	}

	async dispose(): Promise<void> {
		this.idleTimer && clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		this.pointer = undefined;
		const browser = this.browser;
		this.browser = undefined;
		this.page = undefined;
		if (browser) {
			try {
				await browser.close();
			} catch {
				// Already gone.
			}
		}
	}
}