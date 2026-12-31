import * as fs from "node:fs";

/**
 * Event-driven file tail: `tick` runs immediately on filesystem changes to
 * `file` (fs.watch — ReadDirectoryChangesW on Windows), with a slower
 * fallback interval in case an event is missed (file replaced, watcher
 * dropped, network filesystems). The watcher attaches lazily so files that
 * appear after startup (mailboxes, child session files) are picked up too.
 *
 * `tick` must be idempotent / offset-guarded; fs.watch may fire several
 * times per write.
 *
 * Returns a stop function that clears the interval and closes the watcher.
 */
export function watchAndTick(file: () => string | undefined, tick: () => void, fallbackMs = 2000): () => void {
	let watcher: fs.FSWatcher | undefined;
	const ensure = () => {
		if (watcher) return;
		const path = file();
		if (!path) return;
		try {
			watcher = fs.watch(path, { persistent: false }, () => tick());
			watcher.on("error", () => {
				try {
					watcher?.close();
				} catch {
					/* already closed */
				}
				watcher = undefined;
			});
		} catch {
			watcher = undefined;
		}
	};
	const run = () => {
		ensure();
		tick();
	};
	const timer = setInterval(run, fallbackMs);
	timer.unref?.();
	run();
	return () => {
		clearInterval(timer);
		try {
			watcher?.close();
		} catch {
			/* already closed */
		}
		watcher = undefined;
	};
}