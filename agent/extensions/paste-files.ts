import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Ctrl+V clipboard handling (the extension shortcut shadows the built-in paste on this key;
// the built-in remains bound there as a fallback if this extension is removed):
// - clipboard image -> saved to a temp file, path inserted into the editor
// - copied files    -> quoted paths inserted into the editor
// - clipboard text  -> inserted into the editor
// Videos are not supported.
// Note: some terminals (e.g. Windows Terminal) consume Ctrl+V for their own
// paste action before Pi sees it; Alt+V always reaches Pi.

type PasteCtx = {
	ui: {
		notify: (msg: string, level?: string) => void;
		pasteToEditor: (text: string) => void;
	};
	signal?: AbortSignal;
};

const CLIPBOARD_DIR = join(tmpdir(), "pi-clipboard");

async function getClipboardImage(signal?: AbortSignal): Promise<string | null> {
	// Returns base64 PNG data, or null if the clipboard has no image.
	if (process.platform !== "win32") return null;

	const ps = [
		"Add-Type -AssemblyName System.Windows.Forms;",
		"Add-Type -AssemblyName System.Drawing;",
		"$img = [System.Windows.Forms.Clipboard]::GetImage();",
		"if ($null -eq $img) { exit 2 }",
		"$ms = New-Object System.IO.MemoryStream;",
		"$img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png);",
		"[Console]::OutputEncoding = [Text.Encoding]::UTF8;",
		"[Convert]::ToBase64String($ms.ToArray());",
	].join(" ");

	const result = await pi.exec("powershell", ["-NoProfile", "-STA", "-Command", ps], { signal, timeout: 30_000 });
	if (result.code === 2) return null;
	if (result.code !== 0) throw new Error(result.stderr.trim() || `powershell exited with code ${result.code}`);

	return result.stdout.trim() || null;
}

async function getClipboardFiles(signal?: AbortSignal): Promise<string[]> {
	if (process.platform !== "win32") return [];

	const ps = [
		"Add-Type -AssemblyName System.Windows.Forms;",
		"$files = [System.Windows.Forms.Clipboard]::GetFileDropList();",
		"$files | ForEach-Object { $_ }",
	].join(" ");

	const result = await pi.exec("powershell", ["-NoProfile", "-STA", "-Command", ps], { signal, timeout: 10_000 });
	if (result.code !== 0) return [];

	return result.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

async function getClipboardText(signal?: AbortSignal): Promise<string> {
	if (process.platform !== "win32") return "";

	const result = await pi.exec("powershell", ["-NoProfile", "-STA", "-Command",
		"Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::GetText()",
	], { signal, timeout: 10_000 });
	if (result.code !== 0) return "";

	return result.stdout.replace(/\r\n/g, "\n").replace(/\n$/, "");
}

async function saveImageToTemp(data: string, signal?: AbortSignal): Promise<string> {
	await mkdir(CLIPBOARD_DIR, { recursive: true });
	const name = `clipboard-${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
	const filePath = join(CLIPBOARD_DIR, name);
	await writeFile(filePath, Buffer.from(data, "base64"));
	return filePath;
}

function insertIntoEditor(ctx: PasteCtx, text: string) {
	// pasteToEditor inserts at the cursor position (bracketed paste), so paste directly.
	ctx.ui.pasteToEditor(text);
}

export default function (pasteFiles: ExtensionAPI) {
	async function paste(ctx: PasteCtx) {
		let imageBase64: string | null = null;
		let files: string[] = [];
		let text = "";

		try {
			imageBase64 = await getClipboardImage(ctx.signal);
		} catch {
			/* no image; try files/text */
		}

		if (imageBase64) {
			let filePath: string;
			try {
				filePath = await saveImageToTemp(imageBase64, ctx.signal);
			} catch (err) {
				ctx.ui.notify(`Failed to save clipboard image: ${(err as Error).message}`, "error");
				return;
			}
			insertIntoEditor(ctx, `"${filePath}"`);
			ctx.ui.notify(`Clipboard image saved to ${filePath}`, "info");
			return;
		}

		try {
			files = await getClipboardFiles(ctx.signal);
		} catch {
			/* fall through to text */
		}
		if (files.length > 0) {
			insertIntoEditor(ctx, files.map((f) => `"${f}"`).join(" "));
			ctx.ui.notify(`Pasted ${files.length} file path${files.length === 1 ? "" : "s"}`, "info");
			return;
		}

		try {
			text = await getClipboardText(ctx.signal);
		} catch {
			/* nothing pasted */
		}
		if (text) {
			insertIntoEditor(ctx, text);
			ctx.ui.notify("Pasted clipboard text", "info");
			return;
		}

		ctx.ui.notify("Clipboard is empty", "warning");
	}

	pasteFiles.registerShortcut("ctrl+v", {
		description: "Paste clipboard: image -> temp file path, files -> paths, text -> text",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;
			await paste(ctx);
		},
	});
}