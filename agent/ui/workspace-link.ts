/** Private authenticated loopback transport. Terminal stdin/stdout are never RPC pipes. */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";

export type Wire = { type: string; [key: string]: unknown };
const LIMIT = 8 * 1024 * 1024;

export async function connectWorkspace(binary: string, test = false) {
	const key = randomBytes(32).toString("hex");
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Workspace transport has no TCP port");
	const child = spawn(binary, [test ? "--workspace-test" : "--workspace"], {
		stdio: "inherit",
		env: { ...process.env, PI_WORKSPACE_ADDRESS: `127.0.0.1:${address.port}`, PI_WORKSPACE_KEY: key },
	});
	let peer: Socket | undefined;
	let stopped = false;
	let closeReason: Error | undefined;
	const listeners = new Set<(message: Wire) => void>();
	const unauthenticated = new Set<Socket>();
	const early: Wire[] = [];
	const closed = new Promise<void>((resolve) => child.once("close", () => { stopped = true; peer?.destroy(); resolve(); }));
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Ratatui workspace did not connect in time")), 5000);
		void closed.then(() => { clearTimeout(timer); reject(closeReason ?? new Error("Ratatui exited before connecting")); });
		child.on("error", (error) => { closeReason = error; reject(error); });
		server.on("connection", (socket) => {
			if (peer || unauthenticated.size >= 8) { socket.destroy(); return; }
			unauthenticated.add(socket);
			socket.setTimeout(4000, () => socket.destroy());
			socket.on("close", () => unauthenticated.delete(socket));
			socket.on("error", () => socket.destroy());
			const decoder = new StringDecoder("utf8");
			let partial = "";
			socket.on("data", (chunk) => {
				partial += decoder.write(chunk);
				let end: number;
				while ((end = partial.indexOf("\n")) !== -1) {
					if (end > LIMIT) { socket.destroy(); return; }
					const frame = partial.slice(0, end);
					partial = partial.slice(end + 1);
					let m: Wire;
					try { m = JSON.parse(frame); } catch { socket.destroy(); return; }
					if (!m || typeof m.type !== "string") { socket.destroy(); return; }
					if (peer !== socket) {
						if (peer || m.type !== "ready" || m.version !== 1 || m.key !== key) { socket.destroy(); return; }
						peer = socket;
						unauthenticated.delete(socket);
						for (const other of unauthenticated) other.destroy();
						server.close();
						socket.setTimeout(0);
						socket.setNoDelay(true);
						clearTimeout(timer);
						resolve();
					} else if (!listeners.size && early.length < 32) early.push(m);
					else for (const listener of listeners) listener(m);
				}
				if (partial.length > LIMIT) socket.destroy();
			});
		});
	}).catch((error) => {
		server.close();
		for (const socket of unauthenticated) socket.destroy();
		child.kill();
		throw error;
	});
	function send(message: Wire) {
		if (!peer || peer.destroyed || stopped) return false;
		const frame = `${JSON.stringify(message)}\n`;
		if (Buffer.byteLength(frame) > LIMIT || peer.writableLength > LIMIT * 2) { peer.destroy(); return false; }
		peer.write(frame);
		return true;
	}
	async function close() {
		if (stopped) return;
		send({ type: "quit" });
		peer?.end();
		const timer = setTimeout(() => child.kill(), 3000);
		try { await closed; } finally { clearTimeout(timer); }
	}
	return {
		send, close, closed,
		onMessage(listener: (message: Wire) => void) {
			listeners.add(listener);
			for (const message of early.splice(0)) listener(message);
			return () => listeners.delete(listener);
		},
	};
}
export type WorkspaceLink = Awaited<ReturnType<typeof connectWorkspace>>;
