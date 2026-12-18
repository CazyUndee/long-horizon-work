/**
 * Manager extension: the control panel.
 *
 * This session manages; it does not work. That is enforced, not requested: every file and
 * shell tool call is refused in `tool_call` with a reason that tells the model it is the
 * manager. The tools stay registered on purpose — a tool that silently disappears fails with
 * "tool not found", which teaches the model nothing; a blocked call explains the role and
 * what to do instead (spawn a worker, or /work fleet unlock).
 *
 * It is event-driven through the registry and the journal, never by guessing:
 *
 * - A worker's report/heartbeat is written by the worker; the manager reads it.
 * - Exceptions (dead, blocked, stalled, killed, submit requests) are injected as messages, so
 *   the manager gets a turn when something needs it — not on a timer.
 * - `<root>/workers/<id>/submit-request.json` is the worker's way of asking for a submit; the
 *   manager performs it, because only the coordinator may write the queue or merge.
 *
 * Any session can become the manager with `/work fleet start`; the role is claimed in
 * <root>/manager.json so a second session is told who holds it instead of splitting the fleet,
 * and a crashed manager frees the role after 45s. A session that starts with a claim pointing
 * at itself (a resumed manager) promotes automatically.
 *
 * Commands: /work fleet start [repo] | stop | status | init | lock | unlock | watch on|off
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { openManager, resolveRoot, type ManagerContext } from "../core/bootstrap.ts";
import { CoalescingRunner } from "../core/coalescingRunner.ts";
import { defaultConfig, saveConfig } from "../core/config.ts";
import { Pipeline, type PipelineOutcome } from "../core/pipeline.ts";
import { agentTable, splitList } from "../core/presentation.ts";
import { exceptionKey, exceptionsOf } from "../core/registry.ts";
import { claimManager, heartbeat, isManager, readClaim, releaseManager } from "../core/managerLock.ts";
import { submitRequestPath, takeSubmitRequest } from "../core/submitRequest.ts";
import { parseVerdict, reviewPrompt } from "../core/review.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const WATCH_MS = 5_000;
const REVIEW_TIMEOUT_MS = 5 * 60_000;

/** Tools a manager must never have: they are how an orchestrator turns into a slow worker. */
const FORBIDDEN = new Set(["bash", "powershell", "edit", "write", "read", "ls", "find", "grep"]);

/** Every tool this extension registers. All are direct tools, so they only work while active. */
const FLEET_TOOL_NAMES = [
	"fleet_start",
	"fleet_spawn",
	"fleet_kill",
	"fleet_steer",
	"fleet_follow_up",
	"fleet_abort",
	"fleet_agents",
	"fleet_tail",
	"fleet_queue",
	"fleet_process",
	"fleet_validate",
	"fleet_mail",
	"fleet_forum",
];

/** Core working tools the old manager lock used to strip out of the session transcript. */
const CORE_TOOL_NAMES = ["read", "bash", "edit", "write"];

export default function (pi: ExtensionAPI) {
	// Installed globally *and* passed with -e by a spawn: fold the double load. Tool hooks would
	// otherwise run twice, and a beat would be written by two instances of the same worker.
	const globals = globalThis as { __fleetManagerLoaded?: boolean };
	if (globals.__fleetManagerLoaded) return;
	globals.__fleetManagerLoaded = true;
	let manager: ManagerContext | null = null;
	let pipeline: Pipeline | null = null;
	let lastCtx: ExtensionContext | null = null;
	let watcher: NodeJS.Timeout | null = null;
	let watching = true;
	let tickRunning = false;
	const notified = new Set<string>();
	/** True once this session holds the manager claim. */
	let active = false;
	let locked = true;
	let sessionId = "";

	// Pipeline reviews/merges can take minutes. Run them in the background so the manager can
	// still receive the operator's messages and steer workers; overlapping requests coalesce.
	const pipelineRunner = new CoalescingRunner(
		async (all) => {
			if (!pipeline) return;
			for (;;) {
				const outcome = await pipeline.processNext();
				if (!outcome) break;
				reportOutcome(outcome);
				if (!all) break;
			}
		},
		(error: unknown) => {
			const text = error instanceof Error ? error.message : String(error);
			console.error(`fleet pipeline: ${text}`);
			if (lastCtx) {
				pi.sendMessage(
					{ customType: "fleet/pipeline", content: `pipeline error: ${text}`, display: true, details: { error: text } },
					{ deliverAs: "nextTurn" },
				);
			}
		},
	);

	const root = (() => {
		try {
			return resolveRoot(process.env.FLEET_MANAGER_ROOT);
		} catch {
			return join(process.cwd(), ".work");
		}
	})();

	const connect = async (): Promise<ManagerContext | null> => {
		if (manager) return manager;
		if (!existsSync(join(root, "fleet.json"))) return null;
		manager = await openManager(root);
		pipeline = new Pipeline({
			root,
			repo: manager.repo,
			queue: manager.queue,
			journal: manager.journal,
			profile: manager.config.profile,
			review: (input) => reviewWithAgent(manager as ManagerContext, input),
			suite: manager.config.suite ? { argv: manager.config.suite, cwd: root } : undefined,
		});
		return manager;
	};

	// ---------------------------------------------------------------------------
	// Startup and the read-only guarantee
	// ---------------------------------------------------------------------------

	/**
	 * Repair a loadout the legacy manager lock poisoned.
	 *
	 * pi persists tool-loadout changes in the transcript and restores them on every resume. The
	 * old `activate()` called `setActiveTools(MANAGEMENT_TOOLS)`, which *removed* read/bash/edit/
	 * write and every non-fleet tool in the transcript; the removal is permanent and made every
	 * later tool call fail even after the code was fixed. pi also only auto-activates extension
	 * tools the transcript never mentioned, so the fleet verbs themselves stayed inactive too.
	 *
	 * This is additive only: it re-enables the fleet verbs, and — when the transcript shows a
	 * fleet_* tool was removed by a system message — the core working tools as well.
	 */
	const healLoadout = (ctx: ExtensionContext): void => {
		try {
			if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
			const all = new Set(
				(typeof pi.getAllTools === "function" ? pi.getAllTools() : []).map((tool) => tool.name),
			);
			const active = pi.getActiveTools();
			const activeSet = new Set(active);
			const add: string[] = [];
			for (const name of FLEET_TOOL_NAMES) {
				if (all.has(name) && !activeSet.has(name)) {
					activeSet.add(name);
					add.push(name);
				}
			}
			let legacyLock = false;
			try {
				const branch = (ctx.sessionManager as { getBranch?: () => unknown[] } | undefined)?.getBranch?.() ?? [];
				for (const entry of branch) {
					const message = (
						entry as { message?: { role?: string; toolsRemoved?: { name?: string }[] }; role?: string; toolsRemoved?: { name?: string }[] }
					).message ?? (entry as { role?: string; toolsRemoved?: { name?: string }[] });
					if (message?.role !== "system") continue;
					for (const tool of message.toolsRemoved ?? []) {
						if (typeof tool?.name === "string" && tool.name.startsWith("fleet_")) legacyLock = true;
					}
				}
			} catch {
				// Older runtime without transcript access: the fleet-verb repair above still runs.
			}
			if (legacyLock) {
				for (const name of CORE_TOOL_NAMES) {
					if (all.has(name) && !activeSet.has(name)) {
						activeSet.add(name);
						add.push(name);
					}
				}
			}
			if (add.length > 0) {
				pi.setActiveTools([...activeSet]);
				if (legacyLock) notify(ctx, `fleet: restored tools removed by the old manager lock: ${add.join(", ")}`, "warning");
			}
		} catch {
			// Loadout repair is best-effort; never block session start on it.
		}
	};

	watcher = setInterval(() => {
		if (!watching || tickRunning) return;
		tickRunning = true;
		void tick()
			.catch((error: unknown) => {
				console.error(`fleet watch: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
			})
			.finally(() => {
				tickRunning = false;
			});
	}, WATCH_MS);
	watcher.unref?.();

	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
		try {
			sessionId = ctx.sessionManager.getSessionId();
		} catch {
			sessionId = "unknown";
		}
		healLoadout(ctx);
		const context = await connect().catch((error: unknown) => {
			notify(ctx, `fleet: ${error instanceof Error ? error.message : String(error)}`, "error");
			return null;
		});
		if (!context) {
			notify(ctx, `fleet: no config at ${join(root, "fleet.json")} — call the fleet_start tool (or /work fleet start <repo-path>) to create one and become the manager`, "info");
			return;
		}
		// A resumed manager picks its role back up; anything else stays dormant until asked.
		if (isManager(root, sessionId)) {
			activate(ctx, context, "resumed");
			return;
		}
		const holder = readClaim(root);
		if (holder && holder.sessionId !== sessionId) {
			notify(ctx, `fleet: manager is session …${holder.sessionId.slice(-6)} (pid ${holder.pid}); /work fleet start --force to take over`, "info");
			return;
		}
		notify(ctx, `fleet: ${slotsLabel(context.config.slots)} ready — the agent can promote this session with the fleet_start tool (no user command needed)`, "info");
	});

	pi.on("session_shutdown", () => {
		if (watcher) clearInterval(watcher);
		watcher = null;
		// Stopping or reloading the manager must not kill the fleet. Workers belong to their
		// detached hosts; this session only holds connections to them.
		try {
			manager?.fleet.detachAll();
		} catch {
			// Shutdown must never throw.
		}
		if (active && sessionId) releaseManager(root, sessionId);
		// `/reload` in the same process clears pi's module cache and runs this factory
		// again; the old instance is shut down first, so release the double-load guard.
		globals.__fleetManagerLoaded = false;
	});

	/**
	 * Become the manager: claim the role, drop file and shell tools, start watching.
	 * Promotion is always explicit — a session never becomes a manager by accident.
	 */
	const activate = (ctx: ExtensionContext, context: ManagerContext, why: string, force = false): void => {
		const claim = claimManager(root, sessionId, { force, canonical: context.config.canonical });
		if (!claim.ok) {
			notify(
				ctx,
				`fleet: another session is the manager (…${claim.holder.sessionId.slice(-6)}, pid ${claim.holder.pid}). /work fleet start --force to take over.`,
				"warning",
			);
			return;
		}
		active = true;
		if (locked) lock(ctx);
		render(ctx);
		notify(
			ctx,
			`fleet: this session is the manager (${why}) · ${slotsLabel(context.config.slots)} · canonical ${context.config.canonical}`,
			"info",
		);
	};

	/** The mechanical half of "managers do not work". */
	pi.on("tool_call", (event, ctx) => {
		if (active && locked && FORBIDDEN.has(event.toolName)) {
			return {
				block: true,
				reason:
					"fleet: you are the manager — this session orchestrates and does not do file or shell work itself. " +
					"Spawn a worker with fleet_spawn and give it the task (or run /work fleet unlock if you really mean to work in this session).",
			};
		}
		if (event.toolName === "fleet_process" || event.toolName === "fleet_validate") lastCtx = ctx;
	});

	const lock = (ctx: ExtensionContext) => {
		// Tools are NOT unregistered: the tool_call gate above is the enforcement, and its
		// block reason is the message the model needs ("you are the manager").
		notify(ctx, "fleet: manager role active — file and shell tools answer with the manager notice", "info");
	};

	// ---------------------------------------------------------------------------
	// Watch loop: exceptions in, not polling out
	// ---------------------------------------------------------------------------

	const tick = async (): Promise<void> => {
		if (!active) return;
		if (!manager) {
			try {
				await connect();
			} catch {
				return;
			}
		}
		const context = manager;
		if (!context) return;
		try {
			// The claim is a heartbeat: a manager that stops ticking stops being the manager.
			heartbeat(root, sessionId, context.config.canonical);
			if (process.env.FLEET_DEBUG) console.error(`tick: manager=${Boolean(context)} ctx=${Boolean(lastCtx)}`);
			const budgetStopped = await context.fleet.enforceBudgets();
			if (budgetStopped.length > 0 && lastCtx) {
				pi.sendMessage(
					{
						customType: "fleet/budget",
						content: budgetStopped
							.map((entry) => `${entry.agentId}: token budget exceeded (${entry.tokens}/${entry.budgetTokens}); work preserved and queued`)
							.join("\n"),
						display: true,
						details: { stopped: budgetStopped },
					},
					{ deliverAs: "followUp", triggerTurn: true },
				);
			}
			handleSubmitRequests(context);
			// One snapshot feeds both exception injection and rendering; scanning every worker file
			// twice per tick doubled the synchronous I/O on the manager's hot path.
			const views = context.registry.all();
			const exceptions = exceptionsOf(views);
			const fresh = exceptions.filter((view) => !notified.has(exceptionKey(view)));
			if (fresh.length > 0) {
				for (const view of fresh) notified.add(exceptionKey(view));
				const urgent = fresh.some((view) => view.state === "dead" || view.state === "blocked" || view.state === "needs-decision");
				if (!lastCtx) return;
				pi.sendMessage(
					{
						customType: "fleet/exception",
						content: exceptionDigest(fresh),
						display: true,
						details: { agents: fresh.map((view) => ({ id: view.id, state: view.state, same: view.same })) },
					},
					urgent ? { deliverAs: "followUp", triggerTurn: true } : { deliverAs: "nextTurn" },
				);
			}
			render(lastCtx, views);
		} catch (error) {
			// A watch-loop error must be visible even without a UI: it is the manager’s own health.
			console.error(`fleet watch: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
		}
	};

	/** A worker asked to submit: the coordinator does it, because the queue has one writer. */
	const handleSubmitRequests = (context: ManagerContext): void => {
		for (const agentId of context.registry.ids()) {
			const taken = takeSubmitRequest(submitRequestPath(join(root, "workers"), agentId));
			if (taken.kind === "none") continue;
			if (taken.kind === "unreadable") {
				// Keep it: a half-written request is retried, never thrown away.
				console.error(`fleet: unreadable submit request for ${agentId}: ${taken.error}`);
				continue;
			}
			void context.fleet
				.submit(agentId)
				.then((patch) => {
					context.journal.append({ t: "note", from: "coordinator", subject: `queued ${patch.id}`, body: taken.request.summary });
					if (pipeline) pipelineRunner.request(false);
				})
				.catch((error: unknown) => {
					console.error(`fleet: submit failed for ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
				});
		}
	};

	const reportOutcome = (outcome: PipelineOutcome): void => {
		const context = manager;
		if (!context || !lastCtx) return;
		const text =
			outcome.result === "merged"
				? `merged ${outcome.patch} at ${outcome.checkpoint}`
				: outcome.result === "rejected"
					? `rejected ${outcome.patch}: ${outcome.reason}`
					: outcome.result === "failed-checks"
						? `checks failed for ${outcome.patch}: ${outcome.failed.join(", ")}`
						: `retry ${outcome.patch}: ${outcome.reason}`;
		pi.sendMessage({ customType: "fleet/pipeline", content: text, display: true, details: outcome }, { deliverAs: "nextTurn" });
	};

	// ---------------------------------------------------------------------------
	// Tools
	// ---------------------------------------------------------------------------

	pi.registerTool({
		name: "fleet_start",
		label: "Start the fleet manager",
		description:
			"Make this session the fleet manager. If there is no fleet config yet, one is scaffolded with the given repo (default: the current working directory) as the canonical repository. Safe to call again to re-claim the role.",
		parameters: Type.Object({
			repo: Type.Optional(Type.String({ description: "Canonical repository path. Defaults to the current working directory." })),
			force: Type.Optional(Type.Boolean({ description: "Take over from another live manager session." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			lastCtx = ctx;
			if (!existsSync(join(root, "fleet.json"))) {
				const repoPath = params.repo ?? process.cwd();
				const path = saveConfig(root, defaultConfig(root, repoPath));
				notify(ctx, `fleet: wrote ${path} — set "profile" and "suite" in it when you have them`, "info");
			}
			const context = await connect().catch((error: unknown) => {
				notify(ctx, `fleet: ${error instanceof Error ? error.message : String(error)}`, "error");
				return null;
			});
			if (!context) throw new Error(`no fleet config at ${join(root, "fleet.json")}`);
			const force = params.force === true;
			activate(ctx, context, force ? "forced takeover" : "started", force);
			return {
				content: [
					{
						type: "text",
						text: active
							? `this session is the manager · ${slotsLabel(context.config.slots)} · canonical ${context.config.canonical}`
							: "manager role not acquired (another session holds it; retry with force)",
					},
				],
				details: { active, canonical: context.config.canonical, slots: context.config.slots },
			};
		},
	});

	pi.registerTool({
		name: "fleet_spawn",
		label: "Spawn an agent",
		description: "Give a ticket to a new agent in its own slot worktree. Refused when every slot is busy; retry after a worker finishes.",
		parameters: Type.Object({
			ticket: Type.String({ description: "Ticket id or short title." }),
			task: Type.String({ description: "What the agent should do. Be specific; this is the whole brief." }),
			agentId: Type.Optional(Type.String({ description: "Stable id, e.g. w1. Defaults to the slot name." })),
			budgetTokens: Type.Optional(Type.Number({ description: "Cumulative token budget; the manager stops the worker and preserves its work when exceeded." })),
		}),
		async execute(_id, params) {
			const context = await requireManager();
			const spawned = await context.fleet.spawn({ ticket: params.ticket, agentId: params.agentId, budgetTokens: params.budgetTokens, kickoff: params.task });
			render(lastCtx);
			return { content: [{ type: "text", text: `spawned ${spawned.agentId} in slot ${spawned.slot} (${spawned.branch})` }], details: spawned };
		},
	});

	pi.registerTool({
		name: "fleet_kill",
		label: "Kill an agent",
		description: "End an agent's session. Its unsubmitted work is committed and queued first, so killing never loses work.",
		parameters: Type.Object({ agentId: Type.String(), reason: Type.String({ description: "Why. Recorded with the patch." }) }),
		async execute(_id, params) {
			const context = await requireManager();
			const result = await context.fleet.kill(params.agentId, params.reason);
			render(lastCtx);
			return {
				content: [{ type: "text", text: `killed ${params.agentId}; ${result.patch ? `work queued as ${result.patch.id}` : "no unsubmitted work"}` }],
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "fleet_steer",
		label: "Steer an agent",
		description: "Send a correction to a running agent. Delivered after its current tool batch, before its next model call.",
		parameters: Type.Object({ agentId: Type.String(), message: Type.String() }),
		async execute(_id, params) {
			const context = await requireManager();
			await context.fleet.steer(params.agentId, params.message);
			return { content: [{ type: "text", text: `steered ${params.agentId}` }], details: {} };
		},
	});

	pi.registerTool({
		name: "fleet_follow_up",
		label: "Follow up with an agent",
		description: "Queue the next instruction for an existing worker, delivered when its current turn finishes. Use fleet_steer to redirect the active turn instead.",
		parameters: Type.Object({ agentId: Type.String(), message: Type.String() }),
		async execute(_id, params) {
			const context = await requireManager();
			await context.fleet.followUp(params.agentId, params.message);
			return { content: [{ type: "text", text: `follow-up queued for ${params.agentId}` }], details: {} };
		},
	});

	pi.registerTool({
		name: "fleet_abort",
		label: "Abort an agent's turn",
		description: "Stop the current turn without ending the session: the agent can be steered and continue.",
		parameters: Type.Object({ agentId: Type.String() }),
		async execute(_id, params) {
			const context = await requireManager();
			await context.fleet.abort(params.agentId);
			return { content: [{ type: "text", text: `aborted ${params.agentId}` }], details: {} };
		},
	});

	pi.registerTool({
		name: "fleet_agents",
		label: "Agent status",
		description: "Every agent, worst first: state, model the router chose, heartbeat age, progress digest repeats, and request counts.",
		parameters: Type.Object({ agentId: Type.Optional(Type.String({ description: "One agent instead of the table." })) }),
		async execute(_id, params) {
			const context = await requireManager();
			if (params.agentId) {
				const view = context.registry.view$(params.agentId);
				if (!view) return { content: [{ type: "text", text: `no such agent: ${params.agentId}` }], details: {}, isError: true };
				return { content: [{ type: "text", text: JSON.stringify(view, null, 2) }], details: view };
			}
			const views = context.registry.all();
			return { content: [{ type: "text", text: agentTable(views) }], details: { agents: views } };
		},
	});

	pi.registerTool({
		name: "fleet_tail",
		label: "Tail agent events",
		description: "Show recent in-memory RPC protocol events from a live worker, for diagnosing what it is doing. Returns at most 100 events (default 20).",
		parameters: Type.Object({
			agentId: Type.String(),
			limit: Type.Optional(Type.Number({ description: "Number of recent events to show (default 20, max 100)." })),
		}),
		async execute(_id, params) {
			const context = await requireManager();
			const tail = context.fleet.recentEvents(params.agentId, params.limit ?? 20);
			if (tail.events.length === 0) {
				return { content: [{ type: "text", text: `no events yet for ${tail.agentId}` }], details: tail };
			}
			const lines = tail.events.map((event) => {
				const line = JSON.stringify(event);
				return line.length > 4_000 ? `${line.slice(0, 4_000)}…` : line;
			});
			return {
				content: [{ type: "text", text: `${tail.agentId}: showing last ${tail.events.length} of ${tail.total} events\n${lines.join("\n")}` }],
				details: tail,
			};
		},
	});

	pi.registerTool({
		name: "fleet_queue",
		label: "Patch queue",
		description: "Patches by state, including merged-but-unvalidated debt and incidents.",
		parameters: Type.Object({ state: Type.Optional(Type.String({ description: "One state, or omit for all." })) }),
		async execute(_id, params) {
			const context = await requireManager();
			const patches = context.queue.list(params.state ? { state: params.state as never } : {});
			const lines = patches.map(
				(patch) =>
					`${patch.id.padEnd(28)} ${patch.state.padEnd(10)} ${patch.agent.padEnd(6)} ${patch.files.length} files  ${patch.checkpoint ?? ""}  ${patch.note ?? ""}`,
			);
			return {
				content: [{ type: "text", text: lines.length ? lines.join("\n") : "queue empty" }],
				details: { patches },
			};
		},
	});

	pi.registerTool({
		name: "fleet_process",
		label: "Run the pipeline",
		description:
			"Take submitted patches through checks, review and merge in the background and return immediately; outcomes arrive as fleet/pipeline messages. Safe to call while a run is active (coalesces another pass).",
		parameters: Type.Object({ all: Type.Optional(Type.Boolean({ description: "Process every queued patch." })) }),
		async execute(_id, params) {
			const context = await requireManager();
			if (!pipeline) throw new Error("pipeline unavailable");
			const all = params.all === true;
			if (pipelineRunner.busy) {
				pipelineRunner.request(all);
				return { content: [{ type: "text", text: "pipeline already running; another pass queued" }], details: { status: "queued" } };
			}
			const pending = context.queue.list({ state: ["submitted", "checks"] }).length;
			if (pending === 0) return { content: [{ type: "text", text: "nothing to process" }], details: { status: "idle", pending: 0 } };
			const status = pipelineRunner.request(all);
			return {
				content: [{ type: "text", text: `pipeline started in background (${pending} pending); outcomes will arrive as messages` }],
				details: { status, pending, all },
			};
		},
	});

	pi.registerTool({
		name: "fleet_validate",
		label: "Validate merged patches",
		description: "Run the full suite once over every merged-but-unvalidated patch and attribute a failure by bisect.",
		parameters: Type.Object({}),
		async execute() {
			await requireManager();
			if (!pipeline) throw new Error("pipeline unavailable");
			const result = await pipeline.validateBatch();
			return {
				content: [
					{
						type: "text",
						text: result.ok
							? `suite passed; validated ${result.validated.join(", ") || "nothing"}`
							: `suite failed; incident on ${result.incident?.patch ?? "unknown"}${result.incident ? `\n${result.incident.output.slice(0, 1500)}` : ""}`,
					},
				],
				details: result,
			};
		},
	});

	pi.registerTool({
		name: "fleet_mail",
		label: "Mail",
		description: "Send mail to an agent, or read the manager's inbox. Mail is injected into the recipient's session by the coordinator.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("send"), Type.Literal("read")]),
			to: Type.Optional(Type.String()),
			subject: Type.Optional(Type.String()),
			body: Type.Optional(Type.String()),
			limit: Type.Optional(Type.Number()),
		}),
		async execute(_id, params) {
			const context = await requireManager();
			if (params.action === "send") {
				if (!params.to || !params.subject || !params.body) throw new Error("send needs to, subject and body");
				const event = context.journal.append({ t: "mail", from: "coordinator", to: splitList(params.to), subject: params.subject, body: params.body });
				return { content: [{ type: "text", text: `sent seq ${event.seq}` }], details: { seq: event.seq } };
			}
			const unread = context.journal.unread("coordinator", []);
			const messages = unread.slice(0, params.limit ?? 10);
			if (messages.length > 0) context.journal.ack("coordinator", messages.map((event) => event.seq));
			return {
				content: [
					{
						type: "text",
						text: messages.length === 0 ? "no mail" : messages.map((event) => `[${event.seq}] ${event.from} · ${event.subject}\n${(event.body ?? "").slice(0, 1500)}`).join("\n\n---\n\n"),
					},
				],
				details: { count: messages.length },
			};
		},
	});

	pi.registerTool({
		name: "fleet_forum",
		label: "Forum",
		description: "Read or post to a shared board.",
		parameters: Type.Object({
			action: Type.Union([Type.Literal("post"), Type.Literal("read")]),
			board: Type.Optional(Type.String()),
			title: Type.Optional(Type.String()),
			body: Type.Optional(Type.String()),
			tags: Type.Optional(Type.String()),
			limit: Type.Optional(Type.Number()),
		}),
		async execute(_id, params) {
			const context = await requireManager();
			if (params.action === "post") {
				if (!params.board || !params.title || !params.body) throw new Error("post needs board, title and body");
				const event = context.journal.append({
					t: "post",
					from: "coordinator",
					board: params.board,
					subject: params.title,
					body: params.body,
					tags: params.tags ? splitList(params.tags) : undefined,
				});
				return { content: [{ type: "text", text: `posted seq ${event.seq}` }], details: { seq: event.seq } };
			}
			const posts = context.journal.read({ kinds: ["post"], boards: params.board ? [params.board] : undefined, limit: params.limit ?? 20 });
			return {
				content: [{ type: "text", text: posts.length === 0 ? "no posts" : posts.map((event) => `[${event.seq}] ${event.board} · ${event.from} · ${event.subject}`).join("\n") }],
				details: { count: posts.length },
			};
		},
	});

	// ---------------------------------------------------------------------------
	// Commands
	// ---------------------------------------------------------------------------

	pi.registerCommand("fleet", {
		description: "Fleet control panel: start/stop the manager role, status, lock/unlock, watch",
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const command = (parts[0] ?? "").toLowerCase();
			const force = parts.includes("--force");

			if (command === "start") {
				const repoPath = parts.find((part) => !part.startsWith("--") && part !== "start");
				// First start can scaffold the config; later starts just promote this session.
				if (!existsSync(join(root, "fleet.json")) && repoPath) {
					const path = saveConfig(root, defaultConfig(root, repoPath));
					notify(ctx, `fleet: wrote ${path} — set "profile" and "suite" in it when you have them`, "info");
				}
				const context = await connect().catch((error: unknown) => {
					notify(ctx, `fleet: ${error instanceof Error ? error.message : String(error)}`, "error");
					return null;
				});
				if (!context) {
					notify(ctx, "fleet: no config yet — /work fleet start <path-to-canonical-repo>", "warning");
					return;
				}
				activate(ctx, context, force ? "forced takeover" : "started", force);
				return;
			}

			if (command === "stop") {
				if (!active) {
					notify(ctx, "fleet: this session is not the manager", "info");
					return;
				}
				active = false;
				releaseManager(root, sessionId);
				try {
					ctx.ui.setStatus("fleet", undefined);
					ctx.ui.setWidget("fleet", undefined);
				} catch {
					// Session closing.
				}
				notify(ctx, "fleet: manager role released; this session is a normal session again", "info");
				return;
			}

			if (command === "init") {
				const repoPath = parts[1] ?? join(process.cwd());
				const path = saveConfig(root, defaultConfig(root, repoPath));
				notify(ctx, `fleet: wrote ${path}`, "info");
				return;
			}

			if (command === "lock" || command === "unlock") {
				if (!active) {
					notify(ctx, "fleet: not the manager, nothing to lock", "warning");
					return;
				}
				locked = command === "lock";
				if (locked) lock(ctx);
				render(ctx);
				notify(ctx, `fleet: ${locked ? "locked" : "unlocked"}`, locked ? "info" : "warning");
				return;
			}

			if (command === "watch") {
				watching = !args.includes("off");
				notify(ctx, `fleet: watch ${watching ? "on" : "off"}`, "info");
				return;
			}

			const context = await connect().catch(() => null);
			if (!context) {
				notify(ctx, `fleet: no config at ${join(root, "fleet.json")} — /work fleet start <repo-path>`, "warning");
				return;
			}
			const holder = readClaim(root);
			const views = context.registry.all();
			notify(
				ctx,
				[
					`fleet: ${active ? "manager" : "observer"}${holder && holder.sessionId !== sessionId ? ` (manager …${holder.sessionId.slice(-6)})` : ""} · ${slotsLabel(context.config.slots)} · canonical ${context.config.canonical} · ref ${context.config.ref}`,
					agentTable(views),
					`queue: ${context.queue.list().length} patches (${context.queue.unvalidated().length} unvalidated)`,
				].join(String.fromCharCode(10)),
				"info",
			);
		},
	});

	// ---------------------------------------------------------------------------
	// Helpers bound to this session
	// ---------------------------------------------------------------------------

	async function requireManager(): Promise<ManagerContext> {
		if (!active) throw new Error("this session is not the manager yet; call the fleet_start tool to become the manager (no user command needed)");
		const context = await connect();
		if (!context) throw new Error(`no fleet config at ${join(root, "fleet.json")}; run /work fleet start <repo-path>`);
		return context;
	}

	function render(ctx: ExtensionContext | null, snapshot?: ReturnType<ManagerContext["registry"]["all"]>): void {
		if (!ctx || !manager) return;
		try {
			const views = snapshot ?? manager.registry.all();
			ctx.ui.setStatus("fleet", `${views.filter((view) => view.live).length}/${manager.config.slots > 0 ? manager.config.slots : "∞"} running · ${manager.queue.unvalidated().length} unvalidated`);
			ctx.ui.setWidget("fleet", agentTable(views).split("\n").slice(0, 12));
		} catch {
			// The session may be closing.
		}
	}
}

// ---------------------------------------------------------------------------
// Review agent
// ---------------------------------------------------------------------------

/**
 * Review runs in its own agent, never in the manager: it must be able to run tests, which
 * means shell access, which is exactly what the manager must not have. The reviewer cannot
 * edit (`FLEET_READONLY`), and a verdict without evidence is discarded by the pipeline.
 */
async function reviewWithAgent(manager: ManagerContext, input: Parameters<typeof reviewPrompt>[0]) {
	const agentId = `rev-${Date.now().toString(36).slice(-4)}`;
	const spawned = await manager.fleet.spawn({
		ticket: `review ${input.ticket.id}`,
		agentId,
		kickoff: `${reviewPrompt(input)}

When you have your answer, call the report tool with kind \"done\" and put the JSON verdict in summary. You may run tests with bash; you may not edit files.`,
		finishContract: false,
	});
	const deadline = Date.now() + REVIEW_TIMEOUT_MS;
	try {
		for (;;) {
			if (Date.now() > deadline) return null;
			const beat = manager.registry.beat(spawned.agentId);
			if (beat?.report && (beat.report.kind === "done" || beat.report.kind === "gave-up")) {
				return parseVerdict(beat.report.summary, { reviewer: spawned.agentId, author: input.author, model: manager.config.workerModel });
			}
			const view = manager.registry.view$(spawned.agentId);
			if (view && !view.live && view.state !== "running") return null;
			if (view?.stalled && view.same >= 5) return null;
			await new Promise((resolve) => setTimeout(resolve, 1_000));
		}
	} finally {
		await manager.fleet.kill(spawned.agentId, "review finished").catch(() => {});
	}
}

// ---------------------------------------------------------------------------

function slotsLabel(slots: number): string {
	return slots > 0 ? `${slots} slots` : "unlimited slots";
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
	try {
		if (ctx.hasUI) {
			ctx.ui.notify(message, type);
			return;
		}
	} catch {
		// Session closing.
	}
	console.error(message);
}

function exceptionDigest(views: ReturnType<ManagerContext["registry"]["all"]>): string {
	const lines = views.map((view) => {
		const reason = view.state === "blocked" || view.state === "needs-decision" ? (view.beat?.report?.needs ?? view.note ?? "") : view.note ?? "";
		const stall = view.stalled ? ` (same digest x${view.same})` : "";
		return `- ${view.id} · ${view.state}${stall} · ${view.ticket}${reason ? ` — ${reason}` : ""}`;
	});
	return ["fleet needs you:", ...lines].join("\n");
}
