/**
 * Functional battery for the consolidated `work` extension and /work router.
 *
 * Run: node tests/work-battery.mjs
 * Proves: exactly one extension entry loads all modules, only /work is registered,
 * every tool family is present, legacy commands route through /work, the goal
 * fleet vs multi-agent fleet collision is resolved explicitly, and completions
 * preserve their /work subcommand prefix.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";

const _installRoot = os.homedir() + "/.pi/agent/install";
const _release = fs.readFileSync(_installRoot + "/current-version", "utf8").trim();
const root = _installRoot + "/releases/" + _release;
const { createRequire } = await import("node:module");
const _require = createRequire("file:///" + root.replaceAll("\\", "/") + "/package.json");
const { createJiti } = _require("jiti");
const NM = path.join(root, "node_modules");
const jiti = createJiti(import.meta.url, {
	fsCache: false,
	alias: {
		"@earendil-works/pi-coding-agent": path.join(NM, "@earendil-works/pi-coding-agent/dist/index.js"),
		"@earendil-works/pi-ai": path.join(NM, "@earendil-works/pi-ai/dist/compat.js"),
		"@earendil-works/pi-tui": path.join(NM, "@earendil-works/pi-tui/dist/index.js"),
		typebox: path.join(NM, "typebox/build/index.mjs"),
	},
});

const WORK_EXT = [
	path.join(import.meta.dirname, "..", "index.ts"),
	path.join(import.meta.dirname, "..", "work", "index.ts"),
	path.join(import.meta.dirname, "..", "extensions", "work", "index.ts"),
].find((p) => fs.existsSync(p));
const WORK_DIR = path.dirname(WORK_EXT);

let passed = 0;
function ok(msg) { passed += 1; console.log("  ok " + msg); }
function assert(cond, msg) { if (!cond) throw new Error("ASSERT: " + msg); }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "work-battery-"));
const saved = {
	peersDir: process.env.PI_PEERS_DIR,
	fleetRoot: process.env.FLEET_ROOT,
	fleetAgent: process.env.FLEET_AGENT,
	fleetLoaded: globalThis.__fleetManagerLoaded,
	peersLoaded: globalThis.__piPeersLoaded,
};
process.env.PI_PEERS_DIR = path.join(temp, "peers");
process.env.FLEET_ROOT = path.join(temp, "fleet-root");
delete process.env.FLEET_AGENT;
delete globalThis.__fleetManagerLoaded;
delete globalThis.__piPeersLoaded;

try {
	const handlers = {}, tools = {}, commands = {}, flags = {}, appends = [], notifications = [];
	let branch = [];
	const theme = { fg: (_c, t) => String(t), bg: (_c, t) => String(t), bold: (t) => String(t), italic: (t) => String(t) };
	const ctx = {
		hasUI: true,
		mode: "tui",
		isIdle: () => true,
		cwd: temp,
		model: null,
		ui: {
			notify: (m, t) => notifications.push([String(m), t]),
			setStatus: () => {},
			setWidget: () => {},
			setTitle: () => {},
			theme,
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
			getSessionId: () => "work-battery-session",
			getSessionFile: () => null,
			getCwd: () => temp,
		},
	};
	const base = {
		on: (event, fn) => { (handlers[event] ??= []).push(fn); return () => {}; },
		registerCommand: (name, options) => { commands[name] = options; },
		registerTool: (tool) => { tools[tool.name] = tool; },
		registerFlag: (name, options) => { flags[name] = options; },
		registerShortcut: () => {},
		registerMessageRenderer: () => {},
		registerEntryRenderer: () => {},
		registerToolRenderer: () => {},
		registerMarkdownTransformer: () => {},
		getFlag: (name) => flags[name]?.default,
		appendEntry: (customType, data) => { appends.push({ customType, data }); },
		setLabel: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
		getSessionName: () => "battery",
		setSessionName: () => {},
		getActiveTools: () => [],
		getAllTools: () => Object.values(tools),
		setActiveTools: () => {},
		getCommands: () => [],
		exec: async () => ({ stdout: "", stderr: "", code: 0 }),
		events: { on: () => () => {}, emit: () => {} },
	};
	const pi = new Proxy(base, {
		get(target, prop) {
			if (prop in target) return Reflect.get(target, prop, target);
			return () => {};
		},
	});

	const mod = await jiti.import(WORK_EXT);
	await (mod.default ?? mod)(pi);

	assert(JSON.stringify(Object.keys(commands)) === JSON.stringify(["work"]), "only /work is registered, got " + Object.keys(commands));
	for (const old of ["goal", "save", "load", "speed", "deepaigate", "peers", "fleet"]) {
		assert(!commands[old], "legacy command must not be registered: " + old);
	}
	const expectedTools = [
		"goal", "diary", "memory", "background",
		"peer_list", "peer_send", "peer_read",
		"fleet_start", "fleet_spawn", "fleet_agents", "fleet_process", "fleet_validate", "fleet_mail", "fleet_forum",
	];
	for (const name of expectedTools) assert(tools[name], "tool missing after consolidation: " + name);
	assert(flags["goal-autorun"] && flags["goal-daemon"] && flags["goal-daemon-audit"], "goal CLI flags preserved");
	for (const event of ["session_start", "before_agent_start", "agent_before_settle", "tool_call", "model_select", "session_shutdown"]) {
		assert((handlers[event] ?? []).length > 0, "event handlers preserved: " + event);
	}
	ok("one entry, one /work command, all tool families + flags + events loaded");

	const work = commands.work;
	const call = async (args) => {
		notifications.length = 0;
		await work.handler(args, ctx);
		return notifications.map((n) => n[0]).join("\n");
	};

	const help = await call("help");
	for (const name of ["save", "load", "speed", "deepaigate", "peers", "fleet", "goal"]) {
		assert(help.includes("/work " + name) || (name === "goal" && help.includes("/work goal")), "help lists " + name);
	}
	assert(help.includes("/work goal fleet"), "help explains the goal-fleet collision");
	assert(help.includes("/work jobs"), "help lists the operator background-jobs command");
	ok("/work help lists every module and the explicit goal fleet form");

	const direct = await call("status");
	assert(direct.length > 0, "bare goal status renders");
	assert(/goal/i.test(direct), "default /work status is the goal report: " + direct.slice(0, 100));
	notifications.length = 0;
	await commands.work.handler("goal status", ctx);
	const explicit = notifications.map((n) => n[0]).join("\n");
	assert(explicit === direct, "explicit /work goal status matches direct /work status");
	ok("/work status and /work goal status route to the same goal handler");

	const jobsOut = await call("jobs help");
	assert(/Usage: \/work jobs/.test(jobsOut), "/work jobs routes to background-jobs, not goal: " + jobsOut);
	const speedOut = await call("speed");
	assert(speedOut.includes("No model is selected"), "/work speed routes to speed, not goal: " + speedOut);
	const fleetOut = await call("fleet");
	assert(fleetOut.includes("/work fleet start"), "/work fleet routes to the multi-agent manager: " + fleetOut);
	assert(!fleetOut.includes("goal fleet"), "/work fleet did not fall through to the goal fleet report");
	const goalFleet = await call("goal fleet");
	assert(goalFleet.includes("recorded data") || /fleet/i.test(goalFleet), "/work goal fleet reaches the goal fleet report: " + goalFleet.slice(0, 100));
	ok("/work speed + fleet route to modules; /work goal fleet reaches the goal report");

	const loopOut = await call("loop battery mandate");
	assert(loopOut.includes("battery mandate"), "/work loop is accepted as a direct goal command: " + loopOut.slice(0, 120));
	const latestGoal = appends.filter((a) => a.customType === "goal").at(-1);
	assert(latestGoal?.data?.mode === "loop" && latestGoal.data.text === "battery mandate", "direct /work loop persisted loop state");
	ok("/work <goal command> works without repeating 'goal'");

	const top = await work.getArgumentCompletions("f");
	assert(Array.isArray(top) && top.some((i) => i.value === "fleet"), "top-level completion includes fleet: " + JSON.stringify(top));
	const nested = await work.getArgumentCompletions("goal f");
	assert(Array.isArray(nested) && nested.some((i) => i.value === "goal fleet"), "goal nested completion preserves prefix: " + JSON.stringify(nested));
	assert(Array.isArray(nested) && !nested.some((i) => i.value === "fleet"), "nested completion never emits a bare replacement");
	const peerComp = await work.getArgumentCompletions("peers s");
	assert(Array.isArray(peerComp) && peerComp.some((i) => i.value === "peers send"), "peer nested completion preserves prefix: " + JSON.stringify(peerComp));
	ok("/work completions are namespaced and preserve explicit goal/peers prefixes");

	// DeepAI gateway boundary: extension-managed instances serve pi only. A browser
	// Origin must be rejected (not merely ignored) so a visited site cannot blind-POST
	// to the credentialed localhost gateway and spend the account.
	const deepaigateModule = await jiti.import(path.join(WORK_DIR, "modules", "deepaigate.ts"));
	const gwArgs = deepaigateModule.gatewayRunArgs("127.0.0.1", 19000);
	assert(Array.isArray(gwArgs) && gwArgs[0] === "run" && gwArgs.includes("--no-cors"), "managed gateway argv must include --no-cors: " + JSON.stringify(gwArgs));
	const gwScript = path.join(WORK_DIR, "deepaigate", "deepaigate.mjs");
	const portProbe = createServer();
	await new Promise((resolve, reject) => { portProbe.once("error", reject); portProbe.listen(0, "127.0.0.1", resolve); });
	const gwPort = portProbe.address().port;
	await new Promise((resolve) => portProbe.close(resolve));
	const gwBase = "http://127.0.0.1:" + gwPort;
	let gwErr = "";
	const gwChild = spawn(process.execPath, [gwScript, ...deepaigateModule.gatewayRunArgs("127.0.0.1", gwPort)], {
		env: { ...process.env, DEEPAI_API_KEY: "battery-dummy-key", DEEPAI_MODEL_BASE: "http://127.0.0.1:9", DEEPAI_CODE_HOME: path.join(temp, "deepai") },
		stdio: ["ignore", "ignore", "pipe"],
		windowsHide: true,
	});
	gwChild.stderr.on("data", (d) => { if (gwErr.length < 4000) gwErr += String(d); });
	try {
		let gwHealth = null;
		const gwDeadline = Date.now() + 30000;
		while (Date.now() < gwDeadline) {
			try {
				const r = await fetch(gwBase + "/healthz", { signal: AbortSignal.timeout(600) });
				if (r.ok) { gwHealth = await r.json(); break; }
			} catch {}
			await new Promise((r) => setTimeout(r, 120));
		}
		assert(gwHealth?.ok === true && gwHealth?.cors === false, "gateway health reports secure no-cors mode: " + JSON.stringify(gwHealth) + (gwErr ? " stderr=" + gwErr.slice(-240) : ""));
		const origin = "https://evil.example";
		const preflight = await fetch(gwBase + "/v1/chat/completions", {
			method: "OPTIONS",
			headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
		});
		assert(preflight.status === 403, "browser preflight must be rejected, got " + preflight.status);
		assert(!preflight.headers.get("access-control-allow-origin"), "rejected preflight must not advertise wildcard CORS");
		const attack = await fetch(gwBase + "/v1/chat/completions", {
			method: "POST",
			headers: { Origin: origin, "Content-Type": "application/json" },
			body: JSON.stringify({ model: "glm-5.3-flash", messages: [{ role: "user", content: "battery" }] }),
		});
		assert(attack.status === 403, "cross-origin POST must fail before parsing or upstream work, got " + attack.status);
		assert(!attack.headers.get("access-control-allow-origin"), "cross-origin POST response must have no CORS allow-origin");
		const noOrigin = await fetch(gwBase + "/healthz", { signal: AbortSignal.timeout(1500) });
		assert(noOrigin.status === 200, "non-browser localhost health remains available, got " + noOrigin.status);
		const stopGood = spawnSync(process.execPath, [gwScript, "stop", "--state-dir", path.join(temp, "deepai"), "--port", String(gwPort)], { encoding: "utf8", timeout: 20000, windowsHide: true });
		const stopGoodOut = String(stopGood.stdout || "") + String(stopGood.stderr || "");
		assert(stopGood.status === 0 && /stopped pid/.test(stopGoodOut), "verified gateway identity still stops cleanly: " + stopGoodOut.trim().slice(0, 200));
	} finally {
		try { gwChild.kill(); } catch {}
		await new Promise((r) => { const timer = setTimeout(r, 1500); gwChild.once("exit", () => { clearTimeout(timer); r(); }); });
	}
	ok("deepaigate: managed gateway passes --no-cors and rejects browser-origin preflight/POST");

	// Performance boundary: the gateway log can grow for days, so the log view must
	// read a bounded newest tail instead of loading and splitting the whole file.
	const bigLog = path.join(temp, "gateway-big.log");
	const bigHead = "OLD_HEAD_SENTINEL " + "x".repeat(5000) + "\n";
	const bigBody = Array.from({ length: 8000 }, (_, i) => "line-" + i + " POST /v1/chat/completions -> 200").join("\n") + "\nNEW_TAIL_SENTINEL\n";
	fs.writeFileSync(bigLog, bigHead + bigBody);
	const boundedTail = deepaigateModule.tailTextFromFile(bigLog, 5, 4096);
	assert(boundedTail.includes("NEW_TAIL_SENTINEL"), "bounded tail includes the newest line");
	assert(!boundedTail.includes("OLD_HEAD_SENTINEL"), "bounded tail excludes old log head");
	assert(boundedTail.split(/\r?\n/).length <= 5, "bounded tail returns at most requested lines");
	assert(Buffer.byteLength(boundedTail) <= 4096, "bounded tail stays within byte budget");
	assert(/no log at/.test(deepaigateModule.tailTextFromFile(path.join(temp, "missing.log"), 5)), "missing log remains a clean message");
	ok("deepaigate: log view reads a bounded tail, old head never loaded");

	// Reliability boundary: a stale gateway.pid can be recycled to an unrelated process.
	// stop must verify the OS command line and leave that process alive.
	const staleState = path.join(temp, "stale-gateway-state");
	fs.mkdirSync(staleState, { recursive: true });
	const dummy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });
	const dummyAlive = () => { try { process.kill(dummy.pid, 0); return true; } catch { return false; } };
	try {
		fs.writeFileSync(path.join(staleState, "gateway.pid"), String(dummy.pid));
		const refused = spawnSync(process.execPath, [gwScript, "stop", "--state-dir", staleState, "--port", String(gwPort)], { encoding: "utf8", timeout: 20000, windowsHide: true });
		const refusedOut = String(refused.stdout || "") + String(refused.stderr || "");
		assert(dummyAlive(), "unrelated process must remain alive after stale-pid stop");
		assert(refused.status === 1, "stale-pid stop exits nonzero: " + refusedOut.trim().slice(0, 200));
		assert(/not this gateway|refused to stop/i.test(refusedOut), "stop explains identity refusal: " + refusedOut.trim().slice(0, 220));
		assert(!fs.existsSync(path.join(staleState, "gateway.pid")), "stale pid file is cleared after refusal");
	} finally {
		try { dummy.kill(); } catch {}
	}
	ok("deepaigate: stale gateway.pid cannot kill an unrelated recycled process");

	console.log("\nWORK BATTERY: " + passed + " passed, 0 failed");
} catch (error) {
	console.error("WORK BATTERY FAILED after " + passed + " passed: " + (error?.stack ?? error));
	process.exitCode = 1;
} finally {
	fs.rmSync(temp, { recursive: true, force: true });
	if (saved.peersDir === undefined) delete process.env.PI_PEERS_DIR; else process.env.PI_PEERS_DIR = saved.peersDir;
	if (saved.fleetRoot === undefined) delete process.env.FLEET_ROOT; else process.env.FLEET_ROOT = saved.fleetRoot;
	if (saved.fleetAgent === undefined) delete process.env.FLEET_AGENT; else process.env.FLEET_AGENT = saved.fleetAgent;
	if (saved.fleetLoaded === undefined) delete globalThis.__fleetManagerLoaded; else globalThis.__fleetManagerLoaded = saved.fleetLoaded;
	if (saved.peersLoaded === undefined) delete globalThis.__piPeersLoaded; else globalThis.__piPeersLoaded = saved.peersLoaded;
}
