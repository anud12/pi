import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Browse user messages by navigating the session tree, like selecting them in /tree. */
export default function (pi: ExtensionAPI) {
  type Entry = { id: string; text: string };
  let entries: Entry[] = [];
  let selected = -1;
  let draft = "";
  let originalLeaf: string | null = null;
  let pending: { id: string; text: string; index: number } | undefined;

  pi.registerCommand("history-branch-navigate", {
    description: "Navigate to a recalled conversation message",
    handler: async (_args, ctx) => {
      const request = pending;
      pending = undefined;
      if (!request) return;
      if (!ctx.isIdle()) {
        ctx.ui.setEditorText(request.text);
        ctx.ui.notify("Wait for the current response before navigating history.", "warning");
        return;
      }
      try {
        const result = await ctx.navigateTree(request.id, { summarize: false });
        if (result.cancelled) {
          ctx.ui.setEditorText(request.text);
          return;
        }
        selected = request.index;
        ctx.ui.setEditorText(request.text);
        ctx.ui.setStatus("history-branch", selected < 0 ? undefined : `History ${selected + 1}/${entries.length}; Enter submits on this branch`);
      } catch (error) {
        ctx.ui.setEditorText(request.text);
        ctx.ui.notify(`Could not navigate history: ${String(error)}`, "error");
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    if (ctx.ui.getEditorComponent()) {
      ctx.ui.notify("History branching is disabled because another extension provides the editor.", "warning");
      return;
    }
    ctx.ui.setEditorComponent((tui, theme, keys) => {
      class HistoryEditor extends CustomEditor {
        handleInput(data: string): void {
          if (this.isShowingAutocomplete()) return super.handleInput(data);
          const up = keys.matches(data, "tui.editor.cursorUp");
          const down = keys.matches(data, "tui.editor.cursorDown");
          if (up && this.getCursor().line === 0 && ctx.isIdle()) {
            if (selected < 0) {
              draft = this.getExpandedText();
              originalLeaf = ctx.sessionManager.getLeafId();
              entries = ctx.sessionManager.getBranch().flatMap((entry) => {
                if (entry.type !== "message" || entry.message.role !== "user") return [];
                const content = entry.message.content;
                if (typeof content === "string") return [{ id: entry.id, text: content }];
                if (content.some((part) => part.type !== "text")) return [];
                return [{ id: entry.id, text: content.map((part) => part.text).join("") }];
              }).reverse();
            } else {
              entries[selected].text = this.getExpandedText();
            }
            const next = selected + 1;
            if (next < entries.length) {
              pending = { ...entries[next], index: next };
              this.setText("/history-branch-navigate");
              return super.handleInput("\r");
            }
            return;
          }
          if (down && selected >= 0 && this.getCursor().line === this.getLines().length - 1 && ctx.isIdle()) {
            entries[selected].text = this.getExpandedText();
            const next = selected - 1;
            const target = next >= 0 ? entries[next] : originalLeaf ? { id: originalLeaf, text: draft } : undefined;
            if (target) {
              pending = { ...target, index: next };
              this.setText("/history-branch-navigate");
              return super.handleInput("\r");
            }
            return;
          }
          if (selected >= 0 && (keys.matches(data, "tui.input.submit") || keys.matches(data, "app.clear") || keys.matches(data, "app.interrupt"))) {
            selected = -1;
            ctx.ui.setStatus("history-branch", undefined);
          }
          super.handleInput(data);
        }
      }
      return new HistoryEditor(tui, theme, keys);
    });
  });
}
