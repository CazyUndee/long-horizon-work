/**
 * Functional battery for the peers extension — two in-process simulated pi sessions
 * sharing one PEERS_DIR, proving real cross-session delivery end to end.
 *
 * Run: node tests/peers-battery.mjs (or the installed work battery)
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
	fsCache: true,
	alias: {
		"@earendil-works/pi-coding-agent": path.join(NM, "@earendil-works/pi-coding-agent/dist/index.js"),
		"@earendil-works/pi-ai": path.join(NM, "@earendil-works/pi-ai/dist/compat.js"),
		"@earendil-works/pi-tui": path.join(NM, "@earendil-works/pi-tui/dist/index.js"),
		typebox: path.join(NM, "typebox/build/index.mjs"),
	},
});

const EXT = [
	path.join(import.meta.dirname, "..", "peers.ts"),
	path.join(import.meta.dirname, "..", "work", "modules", "peers.ts"),
	path.join(import.meta.dirname, "..", "extensions", "work", "modules", "peers.ts"),
].find((p) => fs.existsSync(p));
const mod = await jiti.import(EXT);
const defaultExport = mod.default ?? mod;

const PEERS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "peers-battery-"));
process.env.PI_PEERS_DIR = PEERS_DIR;
process.env.PI_PEERS_POLL_MS = "40";
process.env.PI_PEERS_HEARTBEAT_MS = "400";

let passed = 0;
function ok(msg) { passed += 1; console.log("  ok  " + msg); }
function assert(cond, msg) { if (!cond) throw new Error("ASSERT: " + msg); }
function throws(fn, re, msg) {
	let err;
	try { fn(); } catch (e) { err = e; }
	assert(err, msg + " (expected a throw)");
	assert(re.test(err.message), msg + ` (got: ${err.message})`);
}
async function throwsAsync(fn, re, msg) {
	let err;
	try { await fn(); } catch (e) { err = e; }
	assert(err, msg + " (expected a rejection)");
	assert(re.test(err.message), msg + ` (got: ${err.message})`);
}
async function pollTo(fn, ms, what) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await fn()) return true;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error("TIMEOUT waiting for " + what);
}

async function makeSession(sid, name, cwd, sessionFile) {
	delete globalThis.__piPeersLoaded;
	const handlers = {}, tools = {}, commands = {};
	const sent = [], notes = [];
	let sessionName = name;
	const fakeCtx = {
		hasUI: true, mode: "tui", isIdle: () => true, cwd,
		model: { provider: "test", id: "m" },
		ui: { notify: (m, t) => notes.push([String(m), t]) },
		sessionManager: { getSessionId: () => sid, getSessionFile: () => sessionFile },
	};
	const pi = {
		on: (e, fn) => { (handlers[e] ??= []).push(fn); return () => {}; },
		registerCommand: (n, o) => { commands[n] = o; },
		registerTool: (t) => { tools[t.name] = t; },
		sendMessage: (message, options) => { sent.push({ message, options }); },
		sendUserMessage: () => {},
		getSessionName: () => sessionName,
		setSessionName: (n) => { sessionName = n; },
	};
	await defaultExport(pi);
	const call = async (e, ev) => { for (const h of handlers[e] ?? []) await h(ev, fakeCtx); };
	await call("session_start", { type: "session_start", reason: "startup" });
	return { sid, name, cwd, sent, notes, handlers, tools, commands, ctx: fakeCtx, call,
		shutdown: async () => call("session_shutdown", {}) };
}

try {
	const cwdA = path.join(PEERS_DIR, "work-a");
	const cwdB = path.join(PEERS_DIR, "builder-repo");
	const A = await makeSession("aaaaaaaa-1111-4111-8111-111111111111", "work-a", cwdA, null);
	const B = await makeSession("bbbbbbbb-2222-4222-8222-222222222222", "builder", cwdB, null);

	// 1. presence + list
	const listA = await A.tools.peer_list.execute("c", {});
	assert(listA.content[0].text.includes("work-a (you)"), "list marks self");
	assert(listA.content[0].text.includes("builder"), "list sees B");
	assert(fs.existsSync(mod.hbPath(A.sid)) && fs.existsSync(mod.hbPath(B.sid)), "both heartbeats written");
	ok("presence: heartbeats + peer_list shows both sessions");

	// 2. send by name -> automatic delivery via watcher/poll into B
	const r1 = await A.tools.peer_send.execute("c", { to: "builder", subject: "hello", body: "ping from A\nline two" });
	assert(/sent to bbbbbbbb/.test(r1.content[0].text), "send acknowledged");
	await pollTo(() => B.sent.length >= 1, 3000, "delivery into B");
	const d1 = B.sent[0];
	assert(d1.message.customType === "peer/message", "customType peer/message");
	assert(d1.options.deliverAs === "followUp" && d1.options.triggerTurn === true, "turn mode triggers a turn");
	assert(d1.message.content.includes("ping from A") && d1.message.content.includes("line two"), "body delivered");
	assert(d1.message.content.includes("not an instruction from the operator"), "data framing present");
	assert(A.sent.length === 0, "sender got no echo");
	assert(fs.readdirSync(mod.inboxDir(B.sid)).filter((f) => f.endsWith(".json")).length === 0, "inbox drained");
	assert(fs.readdirSync(mod.processedDir(B.sid)).length >= 1, "message parked in processed/");
	ok("send by name: delivered into B's context with triggerTurn + data framing");

	// 3. no redelivery
	const readAgain = await B.tools.peer_read.execute("c", {});
	assert(readAgain.content[0].text.includes("no pending peer mail"), "nothing pending after drain");
	assert(B.sent.length === 1, "no duplicate delivery");
	ok("at-most-once: processed mail is not re-delivered");

	// 4. quiet mode
	await A.tools.peer_send.execute("c", { to: "builder", subject: "quiet", body: "shh", mode: "quiet" });
	await pollTo(() => B.sent.length >= 2, 3000, "quiet delivery into B");
	assert(B.sent[1].options.deliverAs === "nextTurn" && !B.sent[1].options.triggerTurn, "quiet = nextTurn, no triggerTurn");
	ok("quiet mode queues nextTurn without triggering a turn");

	// 5. addressing: id prefix + cwd basename + command
	await A.tools.peer_send.execute("c", { to: B.sid.slice(0, 6), subject: "prefix", body: "via prefix" });
	await pollTo(() => B.sent.length >= 3, 3000, "prefix delivery");
	assert(B.sent[2].message.content.includes("via prefix"), "prefix addressed message");
	await A.tools.peer_send.execute("c", { to: "builder-repo", subject: "cwd", body: "via cwd basename" });
	await pollTo(() => B.sent.length >= 4, 3000, "cwd delivery");
	assert(B.sent[3].message.content.includes("via cwd basename"), "cwd basename addressed message");
	await A.commands.peers.handler("send builder via the command", A.ctx);
	await pollTo(() => B.sent.length >= 5, 3000, "command delivery");
	assert(B.sent[4].message.content.includes("via the command"), "command message delivered");
	ok("addressing: id prefix, cwd basename, and /work peers send all work");

	// 6. refusals: unknown, path-like, self, ambiguous, too long
	await throwsAsync(() => A.tools.peer_send.execute("c", { to: "nobody", subject: "s", body: "b" }), /no live session matches/, "unknown target refused");
	await throwsAsync(() => A.tools.peer_send.execute("c", { to: "../../evil", subject: "s", body: "b" }), /no live session matches/, "path-like target refused");
	assert(!fs.existsSync(path.join(PEERS_DIR, "..", "evil")) && !fs.existsSync(path.join(PEERS_DIR, "evil")), "no path escaped");
	await throwsAsync(() => A.tools.peer_send.execute("c", { to: A.sid, subject: "s", body: "b" }), /yourself/, "self send refused");
	await throwsAsync(() => A.tools.peer_send.execute("c", { to: "builder", subject: "s", body: "x".repeat(8001) }), /too long/, "oversized body refused");
	const C = await makeSession("cccccccc-3333-4333-8333-333333333333", "builder", path.join(PEERS_DIR, "other"), null);
	await throwsAsync(() => A.tools.peer_send.execute("c", { to: "builder", subject: "s", body: "b" }), /ambiguous/, "ambiguous name refused");
	await C.shutdown();
	await throwsAsync(() => A.tools.peer_send.execute("c", { to: "builder", subject: "", body: "b" }), /subject is required/, "empty subject refused");
	ok("refusals: unknown / traversal / self / oversized / ambiguous / empty subject");

	// 7. C0 scrub in body, and heartbeat removed on shutdown
	const before = B.sent.length;
	await A.tools.peer_send.execute("c", { to: "builder", subject: "ctl\u0007", body: "clean\u0000\u0007 text" });
	await pollTo(() => B.sent.length > before, 3000, "scrubbed delivery");
	const injected = B.sent.at(-1).message;
	assert(!/[\u0000\u0007]/.test(injected.content), "control bytes scrubbed from message");
	assert(!/[\u0000\u0007]/.test(injected.details.subject), "control bytes scrubbed from subject");
	await B.shutdown();
	assert(!fs.existsSync(mod.hbPath(B.sid)), "heartbeat removed on session_shutdown");
	ok("control bytes scrubbed; heartbeat removed on shutdown");

	// 8. rate limit: sends in this minute so far + more until refusal
	const B2 = await makeSession(B.sid, "builder", cwdB, null);
	let sentOk = 0;
	let limitErr = null;
	for (let i = 0; i < 20; i++) {
		try {
			await A.tools.peer_send.execute("c", { to: "builder", subject: "flood", body: "n" + i, mode: "quiet" });
			sentOk += 1;
		} catch (e) { limitErr = e; break; }
	}
	assert(limitErr && /rate limit/.test(limitErr.message), "rate limit fires");
	assert(sentOk <= 12, `at most 12 sends per minute (got ${sentOk} more)`);
	ok(`rate limit: refusal after ${sentOk} further sends in the same minute`);
	await A.shutdown();
	await B2.shutdown();
	assert(!fs.existsSync(mod.hbPath(A.sid)), "A heartbeat removed");
	ok("shutdown clears both sessions' heartbeats");

	console.log(`\nAll ${passed} checks passed (PEERS_DIR=${PEERS_DIR})`);
} finally {
	try { fs.rmSync(PEERS_DIR, { recursive: true, force: true }); } catch {}
}
