import path from "node:path";

export const SIDE_NAME = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;
const RETURN_KEY = Symbol.for("personal-pi-subagents.side.return");
export type SideReturn = { main?: string; side: string; agent?: string };
const handoff = globalThis as typeof globalThis & { [RETURN_KEY]?: SideReturn };

export function pathKey(file: string): string {
	const resolved = path.resolve(file);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function rememberSideReturn(visit: SideReturn): void {
	handoff[RETURN_KEY] = visit;
}

export function cancelSideReturn(visit: SideReturn): void {
	if (handoff[RETURN_KEY] === visit) delete handoff[RETURN_KEY];
}

export function sideReturnVisit(side: string): SideReturn | undefined {
	const link = handoff[RETURN_KEY];
	if (link && pathKey(side) === pathKey(link.side)) return link;
}

export function takeSideReturn(previous: string | undefined, target: string | undefined): string | undefined {
	const link = handoff[RETURN_KEY];
	if (!link || !previous || pathKey(previous) !== pathKey(link.side)) return;
	// Restart reloads the same side path; the visit still owns its return route.
	if (target && pathKey(target) === pathKey(link.side)) return;
	delete handoff[RETURN_KEY];
	if (target && link.main && pathKey(target) === pathKey(link.main)) return link.agent;
}
