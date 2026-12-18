/**
 * RPC sessions.
 *
 * A worker is a `pi --mode rpc` process talking JSONL. This module owns the transport and
 * nothing else: it correlates responses by id, streams events to handlers, and can kill a
 * whole process tree.
 *
 * Two transports share the same protocol and the same invariants:
 *
 * - **spawn** — the classic direct child on stdin/stdout pipes. Simple, but the worker's
 *   lifetime is bound to this process: if the manager dies, the pipes close and pi shuts down.
 * - **attach** — a connection to a detached worker host (src/core/host.ts) over a loopback
 *   socket. The worker survives this process; `detach()` drops the connection without
 *   touching the worker, and a later session re-attaches. The host announces worker death
 *   with a `__host_exit` record, so exit codes still reach the caller.
 *
 * Three habits worth keeping:
 *
 * - **Timeouts only guard the protocol.** A command that gets no response is a broken pipe;
 *   it is never evidence that the agent's *work* is stuck. Stalls are judged from the
 *   registry's progress digests, because silence is not a status.
 * - **Kill the tree, not the process.** A pi session spawns test runners and node children;
 *   leaving them behind leaks ports, CPU and locks. On Windows that is `taskkill /T /F`, on
 *   POSIX a process group.
 * - **A dropped connection is not a kill.** Only `kill()` is allowed to end a worker.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { connect, type Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";

/** Upper bound for one JSONL record; a worker cannot grow manager memory without end. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;
/** Keep only a bounded recent event history so a chatty worker cannot exhaust manager memory. */
const MAX_EVENTS = 5_000;
/** Commands sent before an attached socket finishes connecting (handshake included). */
const MAX_OUTBOX = 1_000;

export type RpcRecord = Record<string, unknown> & { type?: string; id?: string };

export interface RpcBaseOptions {
	/** Protocol timeout for a single command's response. */
	timeoutMs?: number;
	onEvent?: (record: RpcRecord) => void;
	onStderr?: (chunk: string) => void;
	onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface RpcSpawnOptions extends RpcBaseOptions {
	command: string;
	args: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
}

export interface RpcAttachOptions extends RpcBaseOptions {
	attach: {
		host: string;
		port: number;
		/** Launch token the host requires before forwarding any command to the worker. */
		token: string;
		/** The worker's pid, as reported by the host; used for a tree kill. */
		pid?: number;
	};
}

export type RpcOptions = RpcSpawnOptions | RpcAttachOptions;

interface Pending {
	resolve: (record: RpcRecord) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

/** Kill a process and its descendants; never throws, a dead tree is the desired end state. */
export async function killPidTree(pid: number, fallback?: () => void): Promise<void> {
	if (process.platform === "win32") {
		await new Promise<void>((resolve) => {
			const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true });
			killer.on("exit", () => resolve());
			killer.on("error", () => resolve());
		});
		return;
	}
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			if (fallback) fallback();
			else process.kill(pid, "SIGKILL");
		} catch {
			// Already dead.
		}
	}
}

export class RpcSession {
	/** Present in spawn mode; null when attached to a worker host. */
	readonly child: ChildProcessWithoutNullStreams | null = null;
	private socket: Socket | null = null;
	private readonly attachPid: number | undefined;
	private readonly options: RpcBaseOptions;
	private readonly decoder = new StringDecoder("utf8");
	private buffer = "";
	private pending = new Map<string, Pending>();
	private counter = 0;
	private closed = false;
	private exitSettled = false;
	private connected = false;
	private outbox: string[] = [];
	private resolveExited: ((value: { code: number | null; signal: NodeJS.Signals | null }) => void) | undefined;
	/** True after detach(): the connection is gone but the worker is deliberately left running. */
	detached = false;
	/** Recent events retained for tests and fleet_tail (bounded to MAX_EVENTS). */
	readonly events: RpcRecord[] = [];
	readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

	constructor(options: RpcOptions) {
		this.options = options;
		this.exited = new Promise((resolve) => {
			this.resolveExited = resolve;
		});
		if ("attach" in options && options.attach) {
			this.attachPid = options.attach.pid;
			this.openSocket(options.attach);
		} else {
			const spawnOptions = options as RpcSpawnOptions;
			this.child = spawn(spawnOptions.command, spawnOptions.args, {
				cwd: spawnOptions.cwd,
				env: { ...process.env, ...spawnOptions.env },
				stdio: ["pipe", "pipe", "pipe"],
				// A new process group makes the tree killable on POSIX.
				detached: process.platform !== "win32",
				windowsHide: true,
			}) as ChildProcessWithoutNullStreams;
			this.child.stdout.on("data", (chunk: Buffer) => this.consume(this.decoder.write(chunk)));
			this.child.stderr.on("data", (chunk: Buffer) => options.onStderr?.(chunk.toString()));
			// A child can close stdin while the parent is still writing (crash or early exit).
			// Without a listener Node turns the resulting EPIPE/EOF into an uncaught process error.
			this.child.stdin.on("error", (error) => {
				this.closed = true;
				this.failAll(error);
				options.onStderr?.(`rpc stdin error: ${error.message}\n`);
			});
			this.child.on("exit", (code, signal) => {
				this.closed = true;
				this.failAll(new Error(`rpc child exited (${code ?? signal})`));
				this.settleExit(code, signal);
			});
			this.child.on("error", (error) => {
				this.closed = true;
				this.failAll(error);
				options.onStderr?.(`rpc child error: ${error.message}\n`);
				// Spawn failures (ENOENT/EACCES) emit `error` without a matching `exit` event.
				// Settling here keeps waiters and the registry from waiting on a process that never existed.
				this.settleExit(this.child?.exitCode ?? null, this.child?.signalCode ?? null);
			});
		}
	}

	get pid(): number | undefined {
		return this.child?.pid ?? this.attachPid;
	}

	private settleExit(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.exitSettled) return;
		this.exitSettled = true;
		this.options.onExit?.(code, signal);
		this.resolveExited?.({ code, signal });
	}

	private openSocket(attach: RpcAttachOptions["attach"]): void {
		const socket = connect({ host: attach.host, port: attach.port });
		this.socket = socket;
		socket.setNoDelay(true);
		socket.on("connect", () => {
			this.connected = true;
			socket.write(`${JSON.stringify({ type: "attach", token: attach.token })}\n`);
			for (const line of this.outbox.splice(0)) socket.write(line);
		});
		socket.on("data", (chunk: Buffer) => this.consume(this.decoder.write(chunk)));
		socket.on("error", (error) => {
			this.markClosed(error);
			this.options.onStderr?.(`rpc host error: ${error.message}\n`);
			this.settleExit(null, null);
		});
		socket.on("close", () => {
			// A detach (or the host's exit record) has already accounted for this close.
			if (this.detached || this.exitSettled) return;
			this.markClosed(new Error("rpc host connection closed"));
			this.settleExit(null, null);
		});
	}

	private markClosed(error: Error): void {
		this.closed = true;
		this.failAll(error);
	}

	private consume(text: string): void {
		if (this.closed) return;
		this.buffer += text;
		for (;;) {
			const newline = this.buffer.indexOf("\n");
			if (newline === -1) break;
			if (newline > MAX_LINE_CHARS) {
				this.failOversizedLine();
				return;
			}
			const line = this.buffer.slice(0, newline).replace(/\r$/, "");
			this.buffer = this.buffer.slice(newline + 1);
			if (line.trim() === "") continue;
			let record: RpcRecord;
			try {
				record = JSON.parse(line) as RpcRecord;
			} catch {
				// A partial or noisy line is not a protocol failure; stderr carries diagnostics.
				this.options.onStderr?.(`unparsed line: ${line.slice(0, 200)}`);
				continue;
			}
			if (record.type === "__host_exit") {
				// The host is the worker's parent: its exit record is authoritative even though the
				// worker was never our child.
				this.markClosed(new Error(`rpc child exited (${record.code ?? record.signal ?? "host"})`));
				this.settleExit(
					typeof record.code === "number" ? record.code : null,
					typeof record.signal === "string" ? (record.signal as NodeJS.Signals) : null,
				);
				continue;
			}
			this.handle(record);
		}
		if (this.buffer.length > MAX_LINE_CHARS) this.failOversizedLine();
	}

	private failOversizedLine(): void {
		const error = new Error(`rpc protocol line exceeded ${MAX_LINE_CHARS} characters`);
		this.closed = true;
		this.buffer = "";
		this.failAll(error);
		this.options.onStderr?.(`rpc line limit exceeded (${MAX_LINE_CHARS} chars); terminating worker\n`);
		void this.kill().catch(() => {});
	}

	private handle(record: RpcRecord): void {
		this.events.push(record);
		if (this.events.length > MAX_EVENTS) {
			// Drop a batch, not one per event, so trimming stays amortized O(1).
			this.events.splice(0, this.events.length - MAX_EVENTS / 2);
		}
		if (record.type === "response" && typeof record.id === "string") {
			const pending = this.pending.get(record.id);
			if (pending) {
				clearTimeout(pending.timer);
				this.pending.delete(record.id);
				pending.resolve(record);
			}
		}
		this.options.onEvent?.(record);
	}

	private failAll(error: Error): void {
		for (const [id, pending] of this.pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
			this.pending.delete(id);
		}
	}

	private ensureWritable(): void {
		if (this.closed) throw new Error("rpc session is closed");
		if (this.child) {
			if (this.child.stdin.destroyed || !this.child.stdin.writable) {
				const error = new Error("rpc session stdin is closed");
				this.closed = true;
				this.failAll(error);
				throw error;
			}
			return;
		}
		if (!this.socket || this.socket.destroyed) {
			const error = new Error("rpc host connection is closed");
			this.closed = true;
			this.failAll(error);
			throw error;
		}
	}

	private sendLine(line: string): void {
		if (this.child) {
			this.child.stdin.write(line);
			return;
		}
		const socket = this.socket;
		if (!socket) throw new Error("rpc session is closed");
		if (this.connected) {
			socket.write(line);
			return;
		}
		// Commands issued immediately after re-attaching must not be lost while the TCP
		// connection and the token handshake are still in flight.
		this.outbox.push(line);
		if (this.outbox.length > MAX_OUTBOX) {
			const error = new Error("rpc host outbox exceeded the limit");
			this.markClosed(error);
			socket.destroy();
			throw error;
		}
	}

	/** Send a command and wait for its `response` record. */
	async send<T extends RpcRecord = RpcRecord>(command: RpcRecord & { type: string }, timeoutMs = this.options.timeoutMs ?? 30_000): Promise<T> {
		this.ensureWritable();
		const id = typeof command.id === "string" ? command.id : `c${(this.counter += 1)}`;
		const payload = { ...command, id };
		const response = await new Promise<RpcRecord>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`rpc ${command.type} timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.sendLine(JSON.stringify(payload) + "\n");
			} catch (error) {
				const failure = error instanceof Error ? error : new Error(String(error));
				this.closed = true;
				this.failAll(failure);
			}
		});
		return response as T;
	}

	/** Fire a command without waiting: prompts and steers are acknowledged asynchronously. */
	write(command: RpcRecord & { type: string }): void {
		this.ensureWritable();
		const id = typeof command.id === "string" ? command.id : `c${(this.counter += 1)}`;
		this.sendLine(JSON.stringify({ ...command, id }) + "\n");
	}

	/** Resolve when the session reports `agent_settled` (or the child exits). */
	settled(timeoutMs?: number): Promise<void> {
		return new Promise((resolve, reject) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve();
			};
			const timer = timeoutMs
				? setTimeout(() => {
						if (done) return;
						done = true;
						reject(new Error(`no agent_settled within ${timeoutMs}ms`));
					}, timeoutMs)
				: (undefined as unknown as NodeJS.Timeout);
			const previous = this.options.onEvent;
			this.options.onEvent = (record) => {
				previous?.(record);
				if (record.type === "agent_settled") finish();
			};
			void this.exited.then(() => finish());
		});
	}

	/**
	 * Drop the connection and leave the worker running (attach mode only).
	 *
	 * Used when the manager shuts down or reloads: the worker belongs to the host, not to us.
	 * `exited` intentionally never settles for a detached session, so a Fleet exit handler
	 * cannot mistake a deliberate detach for a worker crash.
	 */
	detach(): void {
		if (!this.socket || this.detached) return;
		this.detached = true;
		this.markClosed(new Error("rpc session detached"));
		this.socket.destroy();
	}

	/** Kill the worker and everything it started. The only operation that ends a worker. */
	async kill(gracefulMs = 0): Promise<void> {
		if (this.exitSettled || this.detached) return;
		if (this.child) {
			if (this.child.exitCode !== null || this.child.signalCode !== null) return;
			if (gracefulMs > 0) {
				this.child.stdin.end();
				const exited = await Promise.race([
					this.exited.then(() => true),
					new Promise<boolean>((resolve) => setTimeout(() => resolve(false), gracefulMs)),
				]);
				if (exited) return;
			}
			const pid = this.child.pid;
			if (pid === undefined) return;
			await killPidTree(pid, () => this.child?.kill("SIGKILL"));
			await Promise.race([this.exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
			return;
		}
		const pid = this.attachPid;
		if (pid !== undefined) await killPidTree(pid);
		// Wait for the host's exit record so the registry still learns the real exit code; a
		// dead host cannot send one, hence the local settle after the grace period.
		await Promise.race([this.exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
		if (!this.exitSettled) this.settleExit(null, null);
		this.socket?.destroy();
	}
}

/** Records a manager cares about, in the order they arrive. */
export function isExceptionRecord(record: RpcRecord): boolean {
	if (record.type === "agent_settled") return false;
	if (record.type === "extension_ui_request") return record.method === "notify" || record.method === "confirm";
	return false;
}
