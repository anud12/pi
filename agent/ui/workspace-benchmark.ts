/** Measure input-to-render latency with a saved session, without running a model or writing the session. */
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { connectWorkspace, type Wire } from "./workspace-link.ts";

const here = dirname(fileURLToPath(import.meta.url));
const file = process.argv[2];
const samples = Number(process.argv[3] ?? 20);
if (!file || !Number.isSafeInteger(samples) || samples < 1 || samples > 1000) {
	throw new Error("Usage: node agent/ui/workspace-benchmark.ts <session.jsonl> [samples: 1–1000]");
}
const raw = await readFile(resolve(file), "utf8");
type SessionEntry = { id?: string; parentId?: string; type: string; message?: { role: string; display?: boolean; content?: string | { type: string; text?: string }[] }; content?: string; display?: boolean; summary?: string };
const records = raw.trimEnd().split("\n").map((row) => JSON.parse(row) as SessionEntry);
const byId = new Map(records.flatMap((entry) => entry.id ? [[entry.id, entry]] : []));
const branch: SessionEntry[] = [];
for (let entry = records.findLast((e) => e.id); entry;) {
	branch.push(entry);
	byId.delete(entry.id!);
	entry = entry.parentId ? byId.get(entry.parentId) : undefined;
}
const entries = branch.reverse().flatMap((entry) => {
	if (entry.type === "compaction" || entry.type === "branch_summary") return [{ id: entry.id, role: "summary", text: entry.summary ?? "" }];
	if (entry.type === "custom_message" && entry.display) return [{ id: entry.id, role: "custom", text: entry.content ?? "" }];
	const msg = entry.message;
	if (entry.type !== "message" || !msg || (msg.role === "custom" && !msg.display)) return [];
	const role = msg.role === "toolResult" ? "tool" : msg.role;
	const content = typeof msg.content === "string" ? msg.content : msg.content?.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n") ?? "";
	return [{ id: entry.id, role, text: content }];
});
if (!entries.length) throw new Error("The benchmark session has no visible transcript entries");
const exe = process.env.PI_UI_BINARY || join(here, "frontend", "target", "debug", process.platform === "win32" ? "pi-ui.exe" : "pi-ui");
const link = await connectWorkspace(exe, true);

function frame(key?: string) {
	return new Promise<number>((resolve, reject) => {
		const started = performance.now();
		const timer = setTimeout(() => { off(); reject(new Error("No benchmark frame received within 30 seconds")); }, 30000);
		const off = link.onMessage((event: Wire) => {
			if (event.type !== "snapshot") return;
			clearTimeout(timer); off(); resolve(performance.now() - started);
		});
		if ((key && !link.send({ type: "test_key", key })) || !link.send({ type: "snapshot" })) {
			clearTimeout(timer); off(); reject(new Error("Renderer disconnected"));
		}
	});
}
try {
	const loadStarted = performance.now();
	if (!link.send({ type: "reset", entries })) throw new Error("Transcript frame exceeds the renderer transport limit");
	await frame(); // Exclude load and first-paint cost from the typing benchmark.
	const firstPaint = performance.now() - loadStarted;
	const timings: number[] = [];
	for (let i = 0; i < samples; i++) timings.push(await frame("char:x"));
	timings.sort((a, b) => a - b);
	const percentile = (q: number) => timings[Math.ceil(q * samples) - 1]!.toFixed(2);
	console.log(`${entries.length} visible entries · ${Buffer.byteLength(raw).toLocaleString()} source bytes · ${samples} keypresses`);
	console.log(`Load → first rendered snapshot: ${firstPaint.toFixed(2)} ms`);
	console.log(`Key → rendered snapshot: p50 ${percentile(0.5)} ms · p95 ${percentile(0.95)} ms · max ${percentile(1)} ms`);
} finally { await link.close(); }
