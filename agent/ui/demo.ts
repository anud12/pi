/** Smoke test: drive the ratatui frontend through UiBridge. */
import { UiBridge } from "./bridge.ts";
import { join } from "node:path";

const binary = join(import.meta.dirname, "frontend", "target", "debug", "pi-ui.exe");
const bridge = new UiBridge({ binary });

await new Promise((r) => setTimeout(r, 300));
bridge.append("system", "bridge online");
bridge.append("user", "hello from the bridge");
bridge.append("assistant", "streaming...", "stream-1");
bridge.replace("stream-1", "streaming... done!");
bridge.setWidget("team", ["● lead", "▣ worker-1 q2"]);
bridge.setStatus("ready", "info");

await new Promise((r) => setTimeout(r, 500));
bridge.close();
console.log("events seen:", bridge.events.map((e) => e.t).join(", "));