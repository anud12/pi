import { randomUUID } from "node:crypto";
import { closeSync, existsSync, linkSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import lockfile from "proper-lockfile";
import { pathKey } from "./side-nav.ts";

export function trySideLease(file: string): (() => void) | undefined {
	try {
		return lockfile.lockSync(file, { stale: 15_000, realpath: false });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOCKED") return;
		throw error;
	}
}

// A command reserves the transcript before switching; the replacement runtime
// adopts the reservation in session_start, after the old one has shut down.
const LEASE_KEY = Symbol.for("personal-pi-subagents.side.reservation");
type Reservation = { file: string; release: () => void };
const leaseHandoff = globalThis as typeof globalThis & { [LEASE_KEY]?: Reservation };
export function reserveSideLease(file: string, release: () => void): Reservation {
	const reservation = { file: pathKey(file), release };
	leaseHandoff[LEASE_KEY] = reservation;
	return reservation;
}
export function adoptSideLease(file: string): (() => void) | undefined {
	const reservation = leaseHandoff[LEASE_KEY];
	if (reservation?.file !== pathKey(file)) return;
	delete leaseHandoff[LEASE_KEY];
	return reservation.release;
}
export function releaseReservation(reservation: Reservation): void {
	if (leaseHandoff[LEASE_KEY] !== reservation) return;
	delete leaseHandoff[LEASE_KEY];
	reservation.release();
}

// A producer racing a restart can only publish to the generation it observed.
const inboxPath = (file: string, id: string) => `${file}.${encodeURIComponent(id)}.inbox`;
export function hasSideInbox(file: string, id: string): boolean {
	return existsSync(inboxPath(file, id));
}

// Publish atomically without replacing a batch from another main session.
export function offerSideInbox(file: string, id: string, prompt: string): boolean {
	if (hasSideInbox(file, id)) return false;
	const draft = `${file}.inbox-${randomUUID()}.tmp`;
	try {
		writeFileSync(draft, prompt, { flag: "wx", mode: 0o600 });
		linkSync(draft, inboxPath(file, id));
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	} finally {
		rmSync(draft, { force: true });
	}
}

/** Only the holder of the transcript lease may consume the mailbox. */
export function takeSideInbox(file: string, id: string): string | undefined {
	const inbox = inboxPath(file, id);
	try {
		const prompt = readFileSync(inbox, "utf8");
		rmSync(inbox);
		return prompt;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

export function readSessionIdentity(file: string): { id: string; cwd: string; parentSession?: string } | undefined {
	try {
		const fd = openSync(file, "r");
		const bytes = Buffer.alloc(16_384);
		let length: number;
		try { length = readSync(fd, bytes); } finally { closeSync(fd); }
		const first = bytes.subarray(0, length).toString("utf8").split("\n", 1)[0];
		const header = JSON.parse(first);
		if (header.type === "session" && typeof header.id === "string" && typeof header.cwd === "string") {
			return { id: header.id, cwd: header.cwd, parentSession: typeof header.parentSession === "string" ? header.parentSession : undefined };
		}
	} catch { /* Skip missing or invalid transcripts. */ }
}

export function listSideFiles(root: string): { file: string; id: string; main: string; cwd: string }[] {
	if (!existsSync(root)) return [];
	const result: { file: string; id: string; main: string; cwd: string }[] = [];
	for (const dir of readdirSync(root, { withFileTypes: true })) {
		if (!dir.isDirectory() || !/^[a-f0-9]{64}$/.test(dir.name)) continue;
		const folder = path.join(root, dir.name);
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			if (!entry.isFile() || !/^side-.+\.jsonl$/.test(entry.name)) continue;
			const file = path.join(folder, entry.name);
			const header = readSessionIdentity(file);
			if (header?.parentSession) result.push({ file, id: header.id, main: header.parentSession, cwd: header.cwd });
		}
	}
	return result;
}
