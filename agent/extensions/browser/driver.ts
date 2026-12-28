/**
 * Stateful browser driver: one persistent Chromium context per extension
 * (per Pi process/session), lazily launched, reused across tool calls,
 * disposed when idle or when the session shuts down. Navigations are
 * serialized through a promise queue because a single page cannot run
 * concurrent operations.
 *
 * The context is *persistent*: it runs on a user-data directory like a
 * normal browser profile, so cookies, cache, localStorage and history
 * survive across Pi sessions.
 *
 * Environment:
 * - PI_BROWSER_HEADED=1|true|yes  -> default mode for calls that do not
 *   request one (calls may override per invocation via `headed`)
 * - PI_BROWSER_PROFILE=<dir>      -> override the user-data directory
 *   (default: <extension dir>/user-data, seeded from the system Edge
 *   profile on Windows so existing logins/cookies carry over)
 * - PI_BROWSER_CHANNEL=<name>     -> browser channel (default "msedge";
 *   use "chrome" or empty string for bundled Chromium)
 *
 * Clicks move an imaginary pointer: a curved path with Gaussian jitter
 * decaying towards the target, dispatched as real mouse-move events, so
 * pages see human-like pointer motion before the click.
 */
import { chromium, type BrowserContext, type Page } from "playwright";
import path from "node:path";
import fs from "node:fs";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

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

/**
 * Working profile directory: <extension dir>/user-data.
 *
 * On Windows it is seeded from the system Edge profile
 * (%LOCALAPPDATA%\Microsoft\Edge\User Data) before each launch, so
 * logins/cookies/bookmarks carry over even while the user's Edge is
 * running (a second instance on the same user-data dir would hand off
 * and fail). Override with PI_BROWSER_PROFILE.
 */
const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));

const EDGE_PROFILE_FILES = [
	"Preferences", "Secure Preferences", "Network/Cookies", "Network/Cookies-journal",
	"Login Data", "Login Data-journal", "Web Data", "Web Data-journal",
	"Favicons", "Favicons-journal", "Top Sites", "Top Sites-journal",
	"Shortcuts", "Shortcuts-journal", "Bookmarks", "History", "History-journal",
];

/** Copy identity/state files from the system Edge profile into the work dir. */
function seedFromEdgeProfile(workDir: string): void {
	const localAppData = process.env.LOCALAPPDATA;
	if (process.platform !== "win32" || !localAppData) return;
	const src = path.join(localAppData, "Microsoft", "Edge", "User Data");
	if (!existsSync(path.join(src, "Local State"))) return;
	const copy = (rel: string): void => {
		try {
			const from = path.join(src, rel);
			const to = path.join(workDir, rel);
			if (!existsSync(from)) return;
			fs.mkdirSync(path.dirname(to), { recursive: true });
			fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
		} catch { /* locked or missing — skip */ }
	};
	copy("Local State");
	for (const profile of ["Default", "Profile 1", "Profile 2", "Profile 3", "Profile 4"]) {
		for (const file of EDGE_PROFILE_FILES) copy(path.join(profile, file));
	}
}

const defaultProfileDir = (): string => {
	const workDir = path.join(EXTENSION_DIR, "user-data");
	seedFromEdgeProfile(workDir);
	return workDir;
};

export class BrowserDriver {
	private context?: BrowserContext;
	private page?: Page;
	/** Mode the current context was launched in; relaunches on change. */
	private mode?: boolean;
	private queue: Promise<unknown> = Promise.resolve();
	private pointer?: Point;
	private idleTimer?: NodeJS.Timeout;

	/** Serialize one operation on the shared page, launching lazily. */
	async run<T>(fn: (page: Page) => Promise<T>, headed?: boolean): Promise<T> {
		const result = this.queue.then(() => this.withPage(fn, headed), () => this.withPage(fn, headed));
		this.queue = result.catch(() => undefined);
		return result;
	}

	private async withPage<T>(fn: (page: Page) => Promise<T>, headed?: boolean): Promise<T> {
		this.resetIdle();
		// The caller may select the mode per invocation; fall back to the
		// environment default. Relaunch when the mode changes.
		const mode = headed ?? /^(1|true|yes)$/i.test(process.env.PI_BROWSER_HEADED ?? "");
		if (this.context && this.mode !== mode) await this.dispose();
		if (!this.context) {
			const userDataDir = process.env.PI_BROWSER_PROFILE?.trim() || defaultProfileDir();
			// Default to Edge (better bot-detection fingerprints on real
			// sites); "chrome" or "" falls back to bundled Chromium.
			const channel = process.env.PI_BROWSER_CHANNEL?.trim() ?? "msedge";
			this.context = await chromium.launchPersistentContext(userDataDir, {
				channel: channel || undefined,
				headless: !mode,
				viewport: { width: 1280, height: 800 },
				args: mode ? ["--start-maximized"] : [],
			});
			this.mode = mode;
			// A persistent context already has an initial page; reuse it if
			// present, otherwise open one.
			this.page = this.context.pages()[0] ?? (await this.context.newPage());
			if (this.page.url() === "about:blank") await this.page.goto("about:blank");
		}
		try {
			return await fn(this.page!);
		} catch (error) {
			// A disconnected context cannot recover its state; drop it so the
			// next call relaunches cleanly.
			if (!this.isConnected()) await this.dispose();
			throw error;
		}
	}

	/** True while the persistent context is still connected. */
	private isConnected(): boolean {
		const context = this.context;
		if (!context) return false;
		const browser = context.browser();
		if (browser && typeof browser.isConnected === "function") return browser.isConnected();
		return true;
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
		return this.isConnected();
	}

	async dispose(): Promise<void> {
		this.idleTimer && clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		this.pointer = undefined;
		this.mode = undefined;
		const context = this.context;
		this.context = undefined;
		this.page = undefined;
		if (context) {
			try {
				await context.close();
			} catch {
				// Already gone.
			}
		}
	}
}