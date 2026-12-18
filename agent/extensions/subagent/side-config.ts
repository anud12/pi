import { readFileSync } from "node:fs";
import { CronExpressionParser } from "cron-parser";
import { parseAllDocuments } from "yaml";

import { SIDE_NAME } from "./side-nav.ts";
export type SideEvent = { messages: number } | { cron: string };
export interface SideProfile {
	name: string;
	agent: string;
	events: SideEvent[];
}

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

export function nextCron(expression: string, now: number): number {
	return CronExpressionParser.parse(expression, { currentDate: new Date(now), tz: "UTC", hashSeed: expression }).next().getTime();
}

export function loadSideProfiles(file: string): Map<string, SideProfile> {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
		throw error;
	}
	const profiles = new Map<string, SideProfile>();
	const names = new Set<string>();
	for (const [index, document] of parseAllDocuments(text).entries()) {
		const invalid = (message: string) => new Error(`${file}, document ${index + 1}: ${message}`);
		if (document.errors.length) throw invalid(document.errors[0].message);
		const value: unknown = document.toJS();
		if (value === null) continue;
		if (!record(value)) throw invalid("expected a profile mapping");
		const { name, agent, events } = value;
		if (Object.keys(value).some((key) => !["name", "agent", "events"].includes(key))) throw invalid("unknown profile field; put model and systemPrompt in the named agent declaration");
		if (typeof name !== "string" || !SIDE_NAME.test(name)) throw invalid("invalid profile name");
		if (names.has(name.toLowerCase())) throw invalid(`duplicate profile ${name}`);
		names.add(name.toLowerCase());
		if (typeof agent !== "string" || !/^\w[\w.-]*$/.test(agent)) throw invalid("agent must name a globally installed agent");
		if (!Array.isArray(events) || !events.length) throw invalid("events must be a non-empty list");
		const checked = events.map((event: unknown): SideEvent => {
			if (!record(event) || Object.keys(event).length !== 1) throw invalid("each event needs exactly one of messages or cron");
			if (typeof event.messages === "number" && Number.isSafeInteger(event.messages) && event.messages > 0) return { messages: event.messages };
			if (typeof event.cron === "string" && [5, 6].includes(event.cron.trim().split(/\s+/).length)) {
				try { nextCron(event.cron, Date.now()); } catch { throw invalid("invalid cron schedule"); }
				return { cron: event.cron };
			}
			throw invalid("expected a positive message count or a five- or six-field (seconds) UTC cron schedule");
		});
		profiles.set(name, { name, agent, events: checked });
	}
	return profiles;
}
