/**
 * Perf probe for the goal extension (improve-loop perf seat). Boots the real
 * extension through the same jiti + fake-pi harness the suite uses, builds a
 * REALISTIC corpus in a temp cwd, then times the read/render paths a session
 * actually pays for: the per-turn prompt injection, the status/footer render,
 * every /work goal listing command, the diary tool's write+search, and the memory
 * tool's list/search. min-of-N, because this machine's floors are the only
 * trustworthy number (3-7x swing between identical runs).
 *
 * Run: node perf-probe.mjs            (default corpus: 30 day files x 120 entries, 120 tasks)
 *      PERF_SCALE=3 node perf-probe.mjs   (3x corpus, to expose superlinear paths)
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const installRoot = os.homedir() + "/.pi/agent/install";
const rel = fs.readFileSync(installRoot + "/current-version", "utf8").trim();
const root = installRoot + "/releases/" + rel;
const { createRequire } = await import("node:module");
const req = createRequire("file:///" + root.replaceAll("\\", "/") + "/package.json");
const { createJiti } = req("jiti");
const NM = path.join(root, "node_modules");
const jiti = createJiti(import.meta.url, {
	fsCache: true,
	alias: {
		"@earendil-works/pi-coding-agent": path.join(NM, "@earendil-works/pi-coding-agent/dist/index.js"),
		"@earendil-works/pi-ai": path.join(NM, "@earendil-works/pi-ai/dist/compat.js"),
		"@earendil-works/pi-tui": path.join(NM, "@earendil-works/pi-tui/dist/index.js"),
		typebox: path.join(NM, "typebox/build/index.mjs"),
	},
});
// Layout-agnostic (same rule as suite.mjs): live tree has ../goal.ts, the packaged
// mirror has ../extensions/goal.ts.
const EXT = process.env.GOAL_EXT || [
	path.join(import.meta.dirname, "..", "goal.ts"),
	path.join(import.meta.dirname, "..", "extensions", "goal.ts"),
	path.join(import.meta.dirname, "..", "extensions", "work", "modules", "goal.ts"),
	path.join(import.meta.dirname, "..", "work", "modules", "goal.ts"),
].find((p) => fs.existsSync(p));
const MEMORY_EXT = [
	path.join(import.meta.dirname, "..", "memory.ts"),
	path.join(import.meta.dirname, "..", "extensions", "memory.ts"),
	path.join(import.meta.dirname, "..", "extensions", "work", "modules", "memory.ts"),
	path.join(import.meta.dirname, "..", "work", "modules", "memory.ts"),
].find((p) => fs.existsSync(p));

const SCALE = Number(process.env.PERF_SCALE || "1");
const DAYS = Math.round(30 * SCALE);
const PER_DAY = Math.round(120 * SCALE);
const TASKS = Math.round(120 * SCALE);
const FACTS = Math.round(200 * SCALE);

const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "goal-perf-"));
const MEMDIR = fs.mkdtempSync(path.join(os.tmpdir(), "mem-perf-"));
process.env.PI_AGENT_DIR = MEMDIR;

// ---- corpus -----------------------------------------------------------------
function buildCorpus() {
	const ddir = path.join(CWD, "goal-diary");
	fs.mkdirSync(ddir, { recursive: true });
	const today = new Date();
	for (let d = DAYS - 1; d >= 0; d--) {
		const dt = new Date(today.getTime() - d * 86400000);
		const day = dt.toISOString().slice(0, 10);
		const lines = ["# Diary — " + day, ""];
		for (let i = 0; i < PER_DAY; i++) {
			const hh = String(9 + (i % 10)).padStart(2, "0");
			const mm = String(i % 60).padStart(2, "0");
			lines.push(
				`## ${hh}:${mm} — entry ${d}-${i} touching widget-${i % 17}.ts`,
				"- kind: work",
				`- what: changed the ${i % 17}th thing in the pipeline, measured ${i * 3}ms and fixed the ordering bug that made the ${i % 5} case wrong`,
				"- how: patched the handler, re-ran the battery, recorded the numbers",
				"- why: the loop needs a durable record that compaction cannot erase",
				`- files: extensions/widget-${i % 17}.ts, tests/probe-${i % 23}.mjs`,
				"",
			);
		}
		fs.writeFileSync(path.join(ddir, day + ".md"), lines.join("\n"));
	}
	const idir = path.join(CWD, "goal-inbox");
	fs.mkdirSync(idir, { recursive: true });
	for (let i = 0; i < TASKS; i++) {
		const id = `TASK-2026-11-${String(1 + (i % 28)).padStart(2, "0")}-101010-task-${i}`;
		fs.writeFileSync(
			path.join(idir, id + ".md"),
			[
				"---", `id: ${id}`, `title: task ${i} about subsystem ${i % 13}`, `priority: ${["low", "medium", "high"][i % 3]}`,
				"created: 2026-11-01T10:10:10.000Z", `status: ${i % 4 === 0 ? "done" : "open"}`, "---", "",
				`# task ${i} about subsystem ${i % 13}`, "", `Details for task ${i}. `.repeat(20), "",
			].join("\n"),
		);
	}
	const mdir = path.join(MEMDIR, "memory");
	fs.mkdirSync(mdir, { recursive: true });
	const idx = ["# Memory index", ""];
	for (let i = 0; i < FACTS; i++) {
		const slug = `fact-${i}`;
		fs.writeFileSync(
			path.join(mdir, slug + ".md"),
			`---\ntype: fact\ntitle: fact ${i}\n---\n\nfact ${i} body mentioning subsystem ${i % 19} and the lesson about caching\n`.repeat(4),
		);
		idx.push(`- [fact ${i}](${slug}.md) — fact ${i} summary about subsystem ${i % 19}`);
	}
	fs.writeFileSync(path.join(mdir, "INDEX.md"), idx.join("\n"));
}
buildCorpus();
// Harness contract: TOOLS resolve their cwd from process.cwd(), commands from ctx.cwd.
// chdir so both see the corpus (without this the tool rows measure an empty dir).
process.chdir(CWD);

// ---- harness ----------------------------------------------------------------
async function makeHarness(extPath) {
	const handlers = {}, commands = {}, tools = {};
	const th = { fg: (c, t) => String(t), bg: (c, t) => String(t), bold: (t) => String(t) };
	const notes = [];
	const fakeCtx = {
		hasUI: true, mode: "tui", isIdle: () => true, cwd: CWD,
		ui: { notify: (m) => notes.push(String(m)), setStatus: () => {}, theme: th },
		sessionManager: { getBranch: () => [] },
	};
	const pi = {
		on: (e, fn) => { (handlers[e] ??= []).push(fn); return () => {}; },
		registerCommand: (n, o) => { commands[n] = o; },
		registerTool: (t) => { tools[t.name] = t; },
		registerEntryRenderer: () => {}, registerShortcut: () => {}, registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: () => {}, sendMessage: () => {}, sendUserMessage: () => {},
		exec: async () => ({ stdout: "" }),
		events: { on: () => () => {}, emit: () => {} },
	};
	const mod = await jiti.import(extPath);
	await mod.default(pi);
	return { handlers, commands, tools, fakeCtx, notes, call: (e, ev) => Promise.all((handlers[e] ?? []).map(h => h(ev, fakeCtx))) };
}

const h = await makeHarness(EXT);
await h.call("session_start", { type: "session_start", reason: "startup" });
await h.commands.goal.handler("loop a long-running improvement mandate " + "x".repeat(40), h.fakeCtx);

const mem = await makeHarness(MEMORY_EXT);

const results = [];
async function time(label, fn, n = 5) {
	// warmup (module caches + jit), then min-of-N: floors, not means.
	try { await fn(); } catch {}
	const times = [];
	for (let i = 0; i < n; i++) {
		const t0 = performance.now();
		try { await fn(); } catch (e) { if (!globalThis.__errShown) { globalThis.__errShown = true; console.error("ERROR in " + label + ": " + (e && e.stack || e)); } times.push(NaN); break; }
		times.push(performance.now() - t0);
	}
	const ok = times.filter((t) => Number.isFinite(t));
	const min = ok.length ? Math.min(...ok) : NaN;
	const med = ok.length ? ok.slice().sort((a, b) => a - b)[Math.floor(ok.length / 2)] : NaN;
	results.push({ label, min, med });
	console.log(`${(label + " ").padEnd(34, ".")} min ${min.toFixed(1).padStart(8)} ms   med ${med.toFixed(1).padStart(8)} ms`);
}

const cmd = (name, args = "") => () => h.commands.goal.handler(args, h.fakeCtx);

// COLD row: the FIRST search of a session, timed once with no warmup. This is what the
// pre-604 code paid on EVERY call (cache thrash re-parsed the whole corpus each time),
// so it is the honest "before" comparison for the warm rows below.
{
	const t0 = performance.now();
	await h.tools.diary.execute("cold", { action: "search", query: "widget-3" });
	results.push({ label: "diary search COLD (first call)", min: performance.now() - t0, med: NaN });
	console.log(`diary search COLD (first call) ${".".repeat(8)} ${(performance.now() - t0).toFixed(1)} ms`);
}

await time("prompt injection (per turn)", async () => {
	const pe = { type: "before_agent_start", messageType: "user", prompt: "x", systemPromptOptions: { sections: {}, selectedTools: [] } };
	await h.call("before_agent_start", pe);
});
await time("/work goal status (footer + report)", cmd("status"));
await time("/work goal tasks", cmd("tasks"));
await time("/work goal today", cmd("today"));
await time("/work goal diary", cmd("diary"));
await time("/work goal health", cmd("health"));
await time("/work goal fleet", cmd("fleet"));
await time("/work goal dashboard", cmd("dashboard"));
await time("/work goal uptime", cmd("uptime"));
await time("/work goal summary", cmd("summary"));
await time("diary search (10 hits)", () => h.tools.diary.execute("s", { action: "search", query: "widget-3" }));
await time("diary write", () => h.tools.diary.execute("w", {
	action: "write", title: "perf probe entry", what: "w", how: "h", why: "y", kind: "work",
}));
await time("memory list", () => mem.tools.memory.execute("m", { action: "list" }));
await time("memory search", () => mem.tools.memory.execute("m", { action: "search", query: "subsystem 7" }));

const total = results.reduce((a, r) => a + (Number.isFinite(r.min) ? r.min : 0), 0);
console.log(`\ncorpus: ${DAYS} day files x ${PER_DAY} entries, ${TASKS} tasks, ${FACTS} facts`);
console.log(`cold-path total: ${total.toFixed(0)} ms`);
console.log(JSON.stringify({ scale: SCALE, results }, null, 0));
try { fs.rmSync(CWD, { recursive: true, force: true }); } catch {}
try { fs.rmSync(MEMDIR, { recursive: true, force: true }); } catch {}
process.exit(0);
