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
	ok("/work help lists every module and the explicit goal fleet form");

	const direct = await call("status");
	assert(direct.length > 0, "bare goal status renders");
	assert(/goal/i.test(direct), "default /work status is the goal report: " + direct.slice(0, 100));
	notifications.length = 0;
	await commands.work.handler("goal status", ctx);
	const explicit = notifications.map((n) => n[0]).join("\n");
	assert(explicit === direct, "explicit /work goal status matches direct /work status");
	ok("/work status and /work goal status route to the same goal handler");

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
