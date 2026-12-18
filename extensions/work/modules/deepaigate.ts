/**
 * DeepAI Code unattested-gateway integration for pi.
 *
 * Every `deepai/*` model talks to the local OpenAI-compatible gateway bundled
 * at work/deepaigate/deepaigate.mjs:
 *   http://127.0.0.1:8787/v1
 *
 * The extension health-probes the gateway on deepai sessions and model changes,
 * and starts it detached when needed. No DeepAI desktop app or signed sidecar
 * is required; the gateway reads the account key from its normal environment
 * or state files.
 *
 * Commands:
 *   /work deepaigate         status
 *   /work deepaigate start   start detached and wait for health
 *   /work deepaigate stop    stop the gateway recorded in gateway.pid
 *   /work deepaigate log     tail the gateway log
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROVIDER = "deepai";
const HOST = process.env.DEEPAI_GATEWAY_HOST ?? "127.0.0.1";
const PORT = Number(process.env.DEEPAI_GATEWAY_PORT ?? 8787);
const BASE = `http://${HOST}:${PORT}`;
const SCRIPT =
	process.env.DEEPAI_GATEWAY_SCRIPT ??
	fileURLToPath(new URL("../deepaigate/deepaigate.mjs", import.meta.url));
const STATE_DIR = process.env.DEEPAI_CODE_HOME ?? path.join(os.homedir(), ".deepai-code");
const LOG_FILE = path.join(STATE_DIR, "logs", "gateway.log");

/** Extension-managed gateways serve pi only, never browser pages. `--no-cors`
 * denies requests carrying an Origin header and removes wildcard CORS headers,
 * closing the localhost CSRF path where any visited site could spend the key. */
export function gatewayRunArgs(host: string, port: number): string[] {
	return ["run", "--host", host, "--port", String(port), "--no-cors"];
}

type Health = {
	ok?: boolean;
	signedIn?: boolean;
	lane?: string | number;
	models?: number;
	gatewayAuth?: boolean;
	cors?: boolean;
};

async function health(timeoutMs = 1500): Promise<Health | null> {
	try {
		const res = await fetch(`${BASE}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
		if (!res.ok) return null;
		return (await res.json()) as Health;
	} catch {
		return null;
	}
}

async function spawnDetached(): Promise<{ ok: boolean; error?: string }> {
	if (!fs.existsSync(SCRIPT)) return { ok: false, error: `gateway script not found: ${SCRIPT}` };
	try {
		fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
		const fd = fs.openSync(LOG_FILE, "a");
		const child = spawn(
			process.execPath,
			[SCRIPT, ...gatewayRunArgs(HOST, PORT)],
			{
				detached: true,
				stdio: ["ignore", fd, fd],
				windowsHide: true,
			},
		);
		fs.closeSync(fd);
		child.on("error", () => {});
		child.unref();
		return { ok: true };
	} catch (error) {
		return { ok: false, error: String((error as Error)?.message ?? error) };
	}
}

async function waitHealthy(ms = 30000): Promise<Health | null> {
	const deadline = Date.now() + ms;
	for (;;) {
		const h = await health(1000);
		if (h?.ok) return h;
		if (Date.now() > deadline) return null;
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
}

async function ensureRunning(): Promise<{ state: "up" | "started" | "failed"; health?: Health; error?: string }> {
	const current = await health();
	if (current?.ok) return { state: "up", health: current };
	const spawned = await spawnDetached();
	if (!spawned.ok) return { state: "failed", error: spawned.error };
	const h = await waitHealthy();
	return h
		? { state: "started", health: h }
		: { state: "failed", error: `not healthy after start (log: ${LOG_FILE})` };
}

function stop(): Promise<string> {
	return new Promise((resolve) => {
		execFile(
			process.execPath,
			[SCRIPT, "stop", "--host", HOST, "--port", String(PORT)],
			{ windowsHide: true, timeout: 20000 },
			(error, stdout, stderr) => {
				const out = `${stdout ?? ""}${stderr ?? ""}`.trim();
				resolve(out || (error ? `stop failed: ${String((error as Error)?.message ?? error)}` : `stopped gateway on ${PORT}`));
			},
		);
	});
}

function describe(h: Health | null): string {
	if (!h?.ok) return `deepai gateway down (${BASE})`;
	const bits = [`${BASE}/v1`, `signedIn=${h.signedIn}`];
	if (h.lane !== undefined) bits.push(`lane=${h.lane}`, `models=${h.models ?? "?"}`);
	if (h.gatewayAuth) bits.push("token=on");
	if (h.cors === false) bits.push("browser-origins=denied");
	else bits.push("browser-origins=ALLOWED (restart gateway to apply --no-cors)");
	return `deepai gateway up: ${bits.join(" ")}`;
}

const LOG_TAIL_BYTES = 64 * 1024;

/** Read only the newest bounded tail of a log file. The gateway log grows for
 * the lifetime of the daemon; /work deepaigate log must not read or split the
 * whole file. Exported for the regression battery. */
export function tailTextFromFile(filePath: string, lines = 15, maxBytes = LOG_TAIL_BYTES): string {
	let fd: number | undefined;
	try {
		fd = fs.openSync(filePath, "r");
		const size = fs.fstatSync(fd).size;
		const start = Math.max(0, size - Math.max(1, Math.floor(maxBytes)));
		const length = size - start;
		let buf = Buffer.alloc(length);
		let read = 0;
		while (read < length) {
			const n = fs.readSync(fd, buf, read, length - read, start + read);
			if (n <= 0) break;
			read += n;
		}
		if (read < length) buf = buf.subarray(0, read);
		let text = buf.toString("utf8");
		if (start > 0) {
			// The window may begin mid-line (or mid UTF-8 code point): discard that
			// partial first line so the rendered tail contains complete records only.
			const nl = text.indexOf("\n");
			text = nl >= 0 ? text.slice(nl + 1) : text.replace(/^\uFFFD+/, "");
		}
		return text.trimEnd().split(/\r?\n/).slice(-Math.max(1, Math.floor(lines))).join("\n");
	} catch {
		return `no log at ${filePath}`;
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* best effort */ }
		}
	}
}

function tailLog(lines = 15): string {
	return tailTextFromFile(LOG_FILE, lines);
}

export default function (pi: ExtensionAPI) {
	const kick = async (ctx: any) => {
		if (ctx?.model?.provider !== PROVIDER) return;
		const result = await ensureRunning();
		if (result.state === "started") {
			ctx.ui?.notify?.(`DeepAI gateway started (${BASE}/v1)`, "info");
		} else if (result.state === "failed") {
			ctx.ui?.notify?.(`DeepAI gateway unavailable: ${result.error}`, "error");
		}
	};

	pi.on("session_start", (_event, ctx) => {
		void kick(ctx).catch(() => {});
	});

	pi.on("model_select", (event, ctx) => {
		if ((event as any)?.model?.provider === PROVIDER) void kick(ctx).catch(() => {});
	});

	pi.registerCommand("deepaigate", {
		description: "DeepAI gateway on 8787: status | start | stop | log",
		handler: async (args, ctx) => {
			const action = String(args ?? "").trim().split(/\s+/)[0] || "status";
			if (action === "start") {
				const result = await ensureRunning();
				if (result.state === "up") ctx.ui.notify(describe(result.health) + " (already running)", "info");
				else if (result.state === "started") ctx.ui.notify(`started: ${describe(result.health)}`, "info");
				else ctx.ui.notify(`start failed: ${result.error}`, "error");
				return;
			}
			if (action === "stop") {
				ctx.ui.notify(await stop(), "info");
				return;
			}
			if (action === "log") {
				ctx.ui.notify(tailLog(40), "info");
				return;
			}
			const h = await health();
			ctx.ui.notify(describe(h), h?.ok && h.cors !== false ? "warning" : h?.ok ? "info" : "warning");
		},
	});
}
