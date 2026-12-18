// Daemon-mode fixture for the 605 singleton-lock gate.
// Boots the real extension AS a daemon (--goal-daemon flag emulated through getFlag),
// which is the only path that acquires .pi-goal/daemon.lock, then holds briefly and
// exits 0 so the exit hook can be observed releasing the lock.
// argv: <cwd> <holdMs>
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const [cwd, holdArg] = process.argv.slice(2);
const holdMs = Number(holdArg) || 1500;
const installRoot = process.env.HOME || process.env.USERPROFILE;
const rel = fs.readFileSync(path.join(installRoot, ".pi/agent/install/current-version"), "utf8").trim();
const root = path.join(installRoot, ".pi/agent/install/releases", rel);
const req = createRequire("file:///" + root.replaceAll("\\", "/") + "/package.json");
const { createJiti } = req("jiti");
const NM = path.join(root, "node_modules");
const jiti = createJiti(import.meta.url, { fsCache: true, alias: {
	"@earendil-works/pi-coding-agent": path.join(NM, "@earendil-works/pi-coding-agent/dist/index.js"),
	"@earendil-works/pi-ai": path.join(NM, "@earendil-works/pi-ai/dist/compat.js"),
	"@earendil-works/pi-tui": path.join(NM, "@earendil-works/pi-tui/dist/index.js"),
	typebox: path.join(NM, "typebox/build/index.mjs"),
} });
const candidates = [
	path.join(import.meta.dirname, "..", "goal.ts"),
	path.join(import.meta.dirname, "..", "extensions", "goal.ts"),
	path.join(import.meta.dirname, "..", "extensions", "work", "modules", "goal.ts"),
	path.join(import.meta.dirname, "..", "work", "modules", "goal.ts"),
];
const EXT = process.env.GOAL_EXT || candidates.find((p) => fs.existsSync(p));
process.chdir(cwd);
const handlers = {};
const fakeCtx = { hasUI: false, mode: "tui", isIdle: () => true, cwd, ui: { notify: () => {}, setStatus: () => {}, theme: { fg: (c, t) => t, bg: (c, t) => t, bold: (t) => t } }, sessionManager: { getBranch: () => [] } };
const flags = { "goal-daemon": "singleton lock pin mandate" };
const pi = {
	on: (e, fn) => { (handlers[e] ??= []).push(fn); return () => {}; },
	registerCommand: () => {}, registerTool: () => {}, registerEntryRenderer: () => {},
	registerShortcut: () => {}, registerFlag: () => {},
	getFlag: (n) => flags[n],
	appendEntry: () => {}, sendMessage: () => {}, sendUserMessage: () => {},
	exec: async () => ({ stdout: "" }), events: { on: () => () => {}, emit: () => {} },
};
const mod = await jiti.import(EXT);
try {
	await mod.default(pi);
	// The daemon branch lives in the session_start handler: without firing it this worker
	// is just a loaded extension that never acquires anything (cost: one silent false pass).
	for (const fn of handlers.session_start ?? []) await fn({ type: "session_start" }, fakeCtx);
} catch (err) {
	// A refused daemon logs to stderr and returns; any other throw is still "no daemon ran".
	process.stderr.write("[worker] boot: " + String(err?.message ?? err) + "\n");
}
console.log("worker-ready " + process.pid);
setTimeout(() => process.exit(0), holdMs);
