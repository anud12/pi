/**
 * Cross-process registry of running subagents.
 *
 * Every owner pi process publishes a record when it starts a child and
 * retracts it when the child settles, so any pi window on this machine can
 * discover running subagents (watch via /subwatch, steer via the mailbox,
 * join by session id). Stale records of dead owners are pruned on read.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface RunningRecord {
	ownerPid: number;
	agent: string;
	task: string;
	sessionId: string;
	cwd: string;
	startedAt: number;
}

function registryPath(): string {
	return path.join(getAgentDir(), "extensions", "subagent", "running.ndjson");
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function parseLine(line: string): RunningRecord | undefined {
	if (!line.trim()) return undefined;
	try {
		const record = JSON.parse(line) as RunningRecord;
		return record.sessionId && record.ownerPid ? record : undefined;
	} catch {
		return undefined;
	}
}

/** All live records (including this process's own); dead owners are skipped. */
export function listRunningRecords(): RunningRecord[] {
	let content: string;
	try {
		content = fs.readFileSync(registryPath(), "utf8");
	} catch {
		return [];
	}
	return content
		.split("\n")
		.map(parseLine)
		.filter((record): record is RunningRecord => !!record && isAlive(record.ownerPid));
}

/** Append this process's record for a started child. */
export function publishRunning(record: RunningRecord): void {
	try {
		fs.mkdirSync(path.dirname(registryPath()), { recursive: true });
		fs.appendFileSync(registryPath(), `${JSON.stringify(record)}\n`);
	} catch {
		/* best effort */
	}
}

/** Remove the record for a settled child (rewriting also prunes stale lines). */
export function retractRunning(sessionId: string): void {
	try {
		const content = fs.readFileSync(registryPath(), "utf8");
		const kept = content
			.split("\n")
			.filter((line) => {
				const record = parseLine(line);
				return record ? record.sessionId !== sessionId && isAlive(record.ownerPid) : false;
			});
		fs.writeFileSync(registryPath(), kept.length ? `${kept.join("\n")}\n` : "");
	} catch {
		/* best effort */
	}
}