import { stat } from "node:fs/promises";
import path from "node:path";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Fork the current session into another working directory and switch to it. */
export default function (pi: ExtensionAPI) {
  pi.registerCommand("cwd", {
    description: "Fork this session into a different working directory: /cwd <path>",
    handler: async (args, ctx) => {
      const input = args.trim().replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_match, double, single) => double ?? single);
      if (!input) {
        ctx.ui.notify(`Current working directory: ${ctx.cwd}. Usage: /cwd <path>`, "info");
        return;
      }
      if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current response to finish before changing directory.", "warning");
        return;
      }
      const target = path.resolve(ctx.cwd, input);
      try {
        if (!(await stat(target)).isDirectory()) throw new Error("Path is not a directory");
        const source = ctx.sessionManager.getSessionFile();
        if (!source) throw new Error("This session is not saved; /cwd requires a persisted session.");
        const entries = ctx.sessionManager.getEntries();
        if ((entries.at(-1)?.id ?? null) !== ctx.sessionManager.getLeafId()) {
          throw new Error("The current branch is not the last saved branch. Use /clone first, then /cwd in the clone.");
        }
        const fork = SessionManager.forkFrom(source, target);
        const destination = fork.getSessionFile();
        if (!destination) throw new Error("Could not create the destination session.");
        const result = await ctx.switchSession(destination);
        if (result.cancelled) ctx.ui.notify(`Switch cancelled. The new session remains at ${destination}`, "warning");
      } catch (error) {
        ctx.ui.notify(`Could not change working directory: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
