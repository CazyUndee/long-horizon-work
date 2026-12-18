/**
 * Worker host: a worker session that outlives the manager process.
 *
 * Workers used to be direct children of the manager's `pi` process, with their RPC channel on
 * the manager's stdin/stdout pipes. That coupled every worker to the manager's lifetime: a
 * manager that exits (Ctrl+C, a closed terminal, a crash) closes the worker's stdin, and `pi
 * --mode rpc` treats stdin EOF as an orderly shutdown — so stopping the manager to ask it a
 * question collapsed every running agent. On Windows the workers also shared the manager's
 * console, so a console Ctrl+C reached all of them directly.
 *
 * The host breaks that coupling. It is a tiny *detached* process that owns the worker's pipes
 * and serves the same JSONL protocol on a loopback TCP socket:
 *
 *   manager (RpcSession, attach mode) -> 127.0.0.1:<port> -> host -> pi --mode rpc
 *
 * When the manager goes away its sockets close; the host and the worker keep running, and a
 * later manager reconnects through the address file in `.work/hosts/` (Fleet.attachLive).
 *
 * Trust boundary: the socket is loopback-only and a client must authenticate with the launch
 * token before any of its lines reach the worker. The token is a random per-launch secret in
 * the address file, readable only where the fleet root is readable.
 *
 * This file is both the launch helper (startHostedWorker) and the detached process entrypoint
 * (`node host.ts <spec.json>`), so the host needs no dependencies beyond node builtins.
 */

import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	truncateSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import type { Readable, Writable } from "node:stream";

/** Same protocol ceiling as the manager's transport: a broken pipe must not exhaust memory. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;
/** The host log is worker stderr plus diagnostics; keep it from growing without bound. */
const MAX_LOG_BYTES = 1024 * 1024;

export interface HostSpec {
	agentId: string;
	command: string;
	args: string[];
	cwd: string;
	/** Merged over the host's own environment. */
	env?: Record<string, string>;
	addrPath: string;
	logPath: string;
	token: string;
}

export interface HostAddress {
	agentId: string;
	host: string;
	port: number;
	token: string;
	hostPid: number;
	workerPid?: number;
	logPath: string;
	startedAt: number;
	/** Written instead of an address when the launch itself failed. */
	error?: string;
}

export interface HostedWorkerSpec {
	root: string;
	agentId: string;
	command: string;
	args: string[];
	cwd: string;
	env?: Record<string, string>;
}

/**
 * Launch a detached host and wait for its address file.
 *
 * `detached` + `stdio: "ignore"` is the whole point: the host holds no handle into the
 * manager process, so the manager's exit cannot reach the worker through a pipe or a console
 * signal. The only parent->child artifact is the spec file on disk.
 */
export async function startHostedWorker(spec: HostedWorkerSpec, timeoutMs = 20_000): Promise<HostAddress> {
	const hostsDir = `${spec.root}/hosts`;
	mkdirSync(hostsDir, { recursive: true });
	const token = randomBytes(24).toString("hex");
	const base = `${hostsDir}/${spec.agentId}-${token.slice(0, 10)}`;
	const full: HostSpec = {
		agentId: spec.agentId,
		command: spec.command,
		args: spec.args,
		cwd: spec.cwd,
		env: spec.env,
		addrPath: `${base}.addr.json`,
		logPath: `${base}.log`,
		token,
	};
	writeFileSync(`${base}.spec.json`, JSON.stringify(full, null, 2));
	const host = spawn(process.execPath, [fileURLToPath(import.meta.url), `${base}.spec.json`], {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
		cwd: spec.cwd,
	});
	host.unref();

	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (existsSync(full.addrPath)) {
			try {
				const address = JSON.parse(readFileSync(full.addrPath, "utf8")) as HostAddress;
				if (address.error) throw new Error(`worker host failed: ${address.error}`);
				return address;
			} catch (error) {
				if (error instanceof SyntaxError) {
					// A partially visible file: fall through and retry until the deadline.
				} else throw error;
			}
		}
		if (Date.now() > deadline) {
			let log = "";
			try {
				log = readFileSync(full.logPath, "utf8").slice(-500);
			} catch {
				// No log is itself diagnostic.
			}
			throw new Error(`worker host did not report an address within ${timeoutMs}ms${log ? `: ${log}` : ""}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

// ---------------------------------------------------------------------------
// Detached host process
// ---------------------------------------------------------------------------

function logTo(path: string, text: string): void {
	try {
		const fd = openSync(path, "a");
		try {
			if (fstatSync(fd).size > MAX_LOG_BYTES) truncateSync(path, 0);
			writeSync(fd, `${new Date().toISOString()} ${text}\n`);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Logging must never be the thing that kills a worker.
	}
}

function writeAddress(spec: HostSpec, address: HostAddress): void {
	const temp = `${spec.addrPath}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(address, null, 2));
	renameSync(temp, spec.addrPath);
}

async function main(): Promise<void> {
	const specPath = process.argv[2];
	if (!specPath) throw new Error("usage: node host.ts <spec.json>");
	const spec = JSON.parse(readFileSync(specPath, "utf8")) as HostSpec;
	const log = (text: string) => logTo(spec.logPath, text);

	const clients = new Set<Socket>();
	let worker: ChildProcessByStdio<Writable, Readable, Readable> | null = null;
	let server: Server | null = null;
	let addressWritten = false;
	let addressCarriesError = false;
	let finished = false;

	const broadcast = (line: string): void => {
		for (const client of clients) {
			if (!client.destroyed) client.write(line);
		}
	};

	const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
		if (finished) return;
		finished = true;
		broadcast(`${JSON.stringify({ type: "__host_exit", code, signal })}\n`);
		for (const client of clients) client.end();
		server?.close();
		try {
			// An error address is the manager's only fast path to the failure; leave it in place
			// so a launcher that has not polled yet still reads the reason instead of timing out.
			if (!addressCarriesError && existsSync(spec.addrPath)) renameSync(spec.addrPath, `${spec.addrPath}.done`);
		} catch {
			// Losing the address file at teardown is not worth an error: the worker is gone.
		}
		log(`worker exited code=${code ?? "null"} signal=${signal ?? "null"}`);
		setTimeout(() => process.exit(code ?? 0), 200).unref();
	};

	const maybeWriteAddress = (): void => {
		if (addressWritten || finished) return;
		const port = server?.address();
		if (!port || typeof port === "string" || !worker?.pid) return;
		addressWritten = true;
		const address: HostAddress = {
			agentId: spec.agentId,
			host: "127.0.0.1",
			port: port.port,
			token: spec.token,
			hostPid: process.pid,
			workerPid: worker.pid,
			logPath: spec.logPath,
			startedAt: Date.now(),
		};
		writeAddress(spec, address);
		log(`host listening on 127.0.0.1:${port.port}, worker pid ${worker.pid}`);
	};

	worker = spawn(spec.command, spec.args, {
		cwd: spec.cwd,
		env: { ...process.env, ...spec.env },
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		// A separate POSIX process group lets the manager kill the whole worker tree; on Windows
		// the host itself is already detached from the manager's console.
		detached: process.platform !== "win32",
	});
	worker.on("spawn", maybeWriteAddress);
	worker.on("error", (error) => {
		log(`worker spawn error: ${error.message}`);
		if (!addressWritten) {
			addressWritten = true;
			addressCarriesError = true;
			writeAddress(spec, {
				agentId: spec.agentId,
				host: "127.0.0.1",
				port: 0,
				token: spec.token,
				hostPid: process.pid,
				logPath: spec.logPath,
				startedAt: Date.now(),
				error: error.message,
			});
		}
		finish(null, null);
	});
	worker.on("exit", (code, signal) => finish(code, signal));
	worker.stdin.on("error", (error) => log(`worker stdin: ${error.message}`));
	worker.stderr.on("data", (chunk: Buffer) => log(`worker stderr: ${chunk.toString().trimEnd()}`));

	let outBuffer = "";
	worker.stdout.on("data", (chunk: Buffer) => {
		outBuffer += chunk.toString("utf8");
		for (;;) {
			const newline = outBuffer.indexOf("\n");
			if (newline === -1) break;
			const line = outBuffer.slice(0, newline + 1);
			outBuffer = outBuffer.slice(newline + 1);
			broadcast(line);
		}
		if (outBuffer.length > MAX_LINE_CHARS) {
			log("worker protocol line exceeded the limit; killing the worker");
			try {
				worker?.kill("SIGKILL");
			} catch {
				// The exit handler finishes the host.
			}
			outBuffer = "";
		}
	});

	server = createServer((socket) => {
		socket.setNoDelay(true);
		let authed = false;
		let inBuffer = "";
		const reject = (reason: string): void => {
			log(`client rejected: ${reason}`);
			socket.destroy();
		};
		socket.on("data", (chunk: Buffer) => {
			inBuffer += chunk.toString("utf8");
			for (;;) {
				const newline = inBuffer.indexOf("\n");
				if (newline === -1) break;
				const line = inBuffer.slice(0, newline);
				inBuffer = inBuffer.slice(newline + 1);
				if (!authed) {
					let attach: { type?: string; token?: string };
					try {
						attach = JSON.parse(line) as { type?: string; token?: string };
					} catch {
						reject("first line is not an attach record");
						return;
					}
					if (attach.type !== "attach" || attach.token !== spec.token) {
						reject("bad attach token");
						return;
					}
					authed = true;
					clients.add(socket);
					continue;
				}
				if (finished || !worker || worker.stdin.destroyed) {
					// The worker is going away; the exit record tells the client everything it needs.
					continue;
				}
				worker.stdin.write(`${line}\n`);
			}
			if (inBuffer.length > MAX_LINE_CHARS) reject("client line exceeded the limit");
		});
		socket.on("error", () => {});
		socket.on("close", () => clients.delete(socket));
	});
	server.on("error", (error) => {
		log(`server error: ${error.message}`);
		if (!addressWritten) {
			addressWritten = true;
			addressCarriesError = true;
			writeAddress(spec, {
				agentId: spec.agentId,
				host: "127.0.0.1",
				port: 0,
				token: spec.token,
				hostPid: process.pid,
				logPath: spec.logPath,
				startedAt: Date.now(),
				error: error.message,
			});
		}
		finish(null, null);
	});
	server.listen(0, "127.0.0.1", maybeWriteAddress);
}

const argv1 = process.argv[1] ? resolvePath(process.argv[1]) : "";
const self = fileURLToPath(import.meta.url);
const isEntrypoint = argv1 !== "" && (process.platform === "win32" ? argv1.toLowerCase() === self.toLowerCase() : argv1 === self);
if (isEntrypoint) {
	main().catch((error: unknown) => {
		// stdio is ignored in the detached host: an unhandled failure must land on disk.
		try {
			const specPath = process.argv[2];
			if (specPath) {
				const spec = JSON.parse(readFileSync(specPath, "utf8")) as HostSpec;
				logTo(spec.logPath, `host fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
				writeAddress(spec, {
					agentId: spec.agentId,
					host: "127.0.0.1",
					port: 0,
					token: spec.token,
					hostPid: process.pid,
					logPath: spec.logPath,
					startedAt: Date.now(),
					error: error instanceof Error ? error.message : String(error),
				});
			}
		} catch {
			// Nothing left to report to.
		}
		process.exit(1);
	});
}
