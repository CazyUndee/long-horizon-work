// RELIABILITY probe: can two PI SESSIONS (two processes) append to the same diary day
// file at once without losing or corrupting entries? The operator runs a fleet; the
// diary is the durable memory, so a lost entry is invisible data loss.
//
// Parent: makes a temp workspace, spawns N workers, waits, then counts entries by
// parsing the day file the same way the extension does (heading count + per-worker
// search hit counts).
// Worker: boots the real extension and writes --count entries through the diary tool.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const installRoot = os.homedir() + "/.pi/agent/install";
const rel = fs.readFileSync(installRoot + "/current-version", "utf8").trim();
const root = installRoot + "/releases/" + rel;
const req = createRequire("file:///" + root.replaceAll("\\", "/") + "/package.json");
const { createJiti } = req("jiti");
const NM = path.join(root, "node_modules");
const liveExt = path.join(import.meta.dirname, "..", "goal.ts");
const pkgExt = path.join(import.meta.dirname, "..", "extensions", "goal.ts");
const EXT = process.env.GOAL_EXT || (fs.existsSync(liveExt) ? liveExt : pkgExt);

async function boot(cwd) {
	const jiti = createJiti(import.meta.url, { fsCache: true, alias: {
		"@earendil-works/pi-coding-agent": path.join(NM, "@earendil-works/pi-coding-agent/dist/index.js"),
		"@earendil-works/pi-ai": path.join(NM, "@earendil-works/pi-ai/dist/compat.js"),
		"@earendil-works/pi-tui": path.join(NM, "@earendil-works/pi-tui/dist/index.js"),
		typebox: path.join(NM, "typebox/build/index.mjs"),
	} });
	process.chdir(cwd);
	const handlers = {}, tools = {};
	const fakeCtx = { hasUI: false, mode: "tui", isIdle: () => true, cwd, ui: { notify: () => {}, setStatus: () => {}, theme: { fg: (c, t) => t, bg: (c, t) => t, bold: (t) => t } }, sessionManager: { getBranch: () => [] } };
	const pi = { on: (e, fn) => { (handlers[e] ??= []).push(fn); return () => {}; }, registerCommand: () => {}, registerTool: (t) => { tools[t.name] = t; }, registerEntryRenderer: () => {}, registerShortcut: () => {}, registerFlag: () => {}, getFlag: () => undefined, appendEntry: () => {}, sendMessage: () => {}, sendUserMessage: () => {}, exec: async () => ({ stdout: "" }), events: { on: () => () => {}, emit: () => {} } };
	const mod = await jiti.import(EXT);
	await mod.default(pi);
	await (handlers.session_start || []).forEach((f) => f({ type: "session_start" }, fakeCtx));
	return { tools, commands: handlers, ctx: fakeCtx };
}

const mode = process.argv[2];
if (mode === "worker") {
	const [, , , cwd, tag, countArg] = process.argv;
	const { tools } = await boot(cwd);
	const count = Number(countArg);
	for (let i = 0; i < count; i++) {
		await tools.diary.execute("w" + i, {
			action: "write",
			title: `concurrent ${tag} ${i}`,
			what: `worker ${tag} entry ${i} ${"x".repeat(400)}`,
			how: "spawned alongside its siblings",
			why: "durability pin",
			kind: "work",
		});
	}
	process.exit(0);
}

const WORKERS = 4;
const PER = 25;
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "diary-conc-"));
fs.mkdirSync(path.join(CWD, "goal-diary"), { recursive: true });
const self = process.argv[1];
const kids = [];
for (let w = 0; w < WORKERS; w++) {
	kids.push(new Promise((resolve, reject) => {
		const p = spawn(process.execPath, [self, "worker", CWD, "W" + w, String(PER)], { stdio: ["ignore", "ignore", "pipe"] });
		let err = "";
		p.stderr.on("data", (d) => { err += d; });
		p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error("worker W" + w + " exit " + code + ": " + err.slice(-400)))));
	}));
}
await Promise.all(kids);

const dayFile = path.join(CWD, "goal-diary", new Date().toISOString().slice(0, 10) + ".md");
// localDateStamp is LOCAL time, not UTC: find whatever day file exists.
const files = fs.readdirSync(path.join(CWD, "goal-diary")).filter((n) => /^\d{4}-\d{2}-\d\d\.md$/.test(n));
const text = fs.readFileSync(path.join(CWD, "goal-diary", files[0]), "utf8");
const headings = (text.match(/^## /gm) || []).length;
const perTag = {};
for (let w = 0; w < WORKERS; w++) perTag["W" + w] = (text.match(new RegExp(`^- title: concurrent W${w} `, "gm")) || []).length;
// the diary body has no "- title:" line: count by the what field instead
for (let w = 0; w < WORKERS; w++) perTag["W" + w] = (text.match(new RegExp(`worker W${w} entry `, "gm")) || []).length;

const { tools } = await boot(CWD);
const searched = {};
for (let w = 0; w < WORKERS; w++) {
	const r = await tools.diary.execute("s" + w, { action: "search", query: "concurrent W" + w });
	const head = r.content[0].text.split("\n")[0];
	searched["W" + w] = Number((head.match(/^Diary search "[^"]*": (\d+) match/) || [])[1] ?? -1);
}
// torn-line check: every heading line must start at a line boundary after a blank line
const lines = text.split("\n");
let torn = 0;
for (let i = 1; i < lines.length; i++) if (lines[i].startsWith("## ") && lines[i - 1] !== "") torn++;
const expected = WORKERS * PER;
console.log(JSON.stringify({
	expected,
	headings,
	perTag,
	searched,
	torn,
	missing: expected - headings,
	verdict: headings === expected && torn === 0 && Object.values(searched).every((n) => n === PER) ? "OK" : "LOSS",
}, null, 1));
try { fs.rmSync(CWD, { recursive: true, force: true }); } catch {}
process.exit(0);
