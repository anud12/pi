import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Report output tokens per second over the last model turn, including latency. */
export default function (pi: ExtensionAPI) {
  let started = 0;
  pi.on("turn_start", () => { started = Date.now(); });
  pi.on("turn_end", (event, ctx) => {
    if (!started || event.message.role !== "assistant") return;
    const seconds = (Date.now() - started) / 1000;
    const output = event.message.usage?.output ?? 0;
    if (seconds > 0 && output > 0) ctx.ui.setStatus("token-rate", `${(output / seconds).toFixed(1)} output tok/s (turn)`);
    started = 0;
  });
}
