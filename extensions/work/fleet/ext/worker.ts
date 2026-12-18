/**
 * Worker extension: policy, liveness, and the tools a working agent actually needs.
 *
 * Installed globally, inert unless the process is a fleet worker (`FLEET_AGENT` set). That way
 * one file serves every slot and a stray `pi` in the same shell is unaffected.
 *
 * What it enforces, mechanically:
 *
 * - Every file path an agent touches resolves inside `FLEET_WORKSPACE`.
 * - Every shell command is checked for path escapes, git verbs that move shared state, and
 *   opaque execution (`node -e`, `sh -c`), which the policy cannot inspect and therefore
 *   refuses instead of half-parsing.
 * - A heartbeat every 10s, with a progress digest, so the manager's stall detection is a
 *   counter rather than a timer.
 *
 * What it deliberately does not offer: spawn, kill, retarget, or any way to reach canonical.
 * Those are manager verbs; a worker that needs one files a report.
 */

import { basename } from "node:path";
import { Type } from "typebox";
import { openWorker, type WorkerContext } from "../core/bootstrap.ts";
import { checkCommand, checkGitArgv, pathViolation, type PolicyConfig } from "../core/policy.ts";
import { splitList } from "../core/presentation.ts";
import { usageFromMessage } from "../core/usage.ts";
import { submitRequestPath, writeSubmitRequest } from "../core/submitRequest.ts";
import type { WorkerState } from "../core/registry.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const HEARTBEAT_MS = 10_000;

/** Tools whose single argument is a path, and whether that path is written. */
const FILE_TOOLS: Record<string, { field: string; mode: "read" | "write" }> = {
	read: { field: "path", mode: "read" },
	write: { field: "path", mode: "write" },
	edit: { field: "path", mode: "write" },
	ls: { field: "path", mode: "read" },
	find: { field: "path", mode: "read" },
	grep: { field: "path", mode: "read" },
};

export default function (pi: ExtensionAPI) {
	// Installed globally *and* passed with -e by a spawn: fold the double load. Tool hooks would
	// otherwise run twice, and a beat would be written by two instances of the same worker.
	const globals = globalThis as { __fleetWorkerLoaded?: boolean };
	if (globals.__fleetWorkerLoaded) return;
	globals.__fleetWorkerLoaded = true;
	let worker: WorkerContext | null = null;
	try {
		worker = openWorker();
	} catch {
		// Not a worker process: stay inert.
		return;
	}
	const context = worker;
	const policy: PolicyConfig = { workspace: context.workspace, readRoots: [] };
	let progress = "starting";
	let usedTokens = 0;
	let usedCost = 0;
	let timer: NodeJS.Timeout | null = null;

	const beat = (next?: string, advance = true) => {
		if (next !== undefined) progress = next;
		try {
			context.registry.writeBeat(context.agentId, { progress, tokens: usedTokens, cost: usedCost, advance });
		} catch {
			// A heartbeat that cannot be written must not break the turn.
		}
	};
	beat("session started");
	timer = setInterval(() => beat(undefined, false), HEARTBEAT_MS);
	timer.unref?.();

	pi.on("session_shutdown", () => {
		if (timer) clearInterval(timer);
		// `/reload` re-runs this factory after shutting the old instance down.
		(globalThis as { __fleetWorkerLoaded?: boolean }).__fleetWorkerLoaded = false;
	});

	// ---------------------------------------------------------------------------
	// Policy
	// ---------------------------------------------------------------------------

	pi.on("tool_call", (event, _ctx) => {
		const name = event.toolName;
		if (name === "bash" || name === "powershell") {
			const command = String((event.input as { command?: string }).command ?? "");
			const decision = checkCommand(policy, command);
			if (!decision.allow) {
				beat(`blocked on ${name}`);
				return { block: true, reason: `fleet policy ${decision.rule}: ${decision.reason}` };
			}
			// Pin the shell to the workspace. The policy resolves relative paths from the workspace,
			// so the command must actually run there; otherwise a launch directory decides both the
			// meaning of `..` and what the policy was checking.
			if (name === "bash" && !/[\"$`]/.test(context.workspace)) {
				(event.input as { command: string }).command = `cd "${context.workspace}" && ${command}`;
			}
			const target = command.split(/\s+/).slice(0, 3).join(" ");
			beat(`bash: ${target}`);
			return;
		}
		const rule = FILE_TOOLS[name];
		if (rule) {
			const value = (event.input as Record<string, unknown>)[rule.field];
			if (typeof value === "string") {
				const violation = pathViolation(policy, value, rule.mode);
				if (violation) {
					beat(`blocked on ${name}`);
					return { block: true, reason: `fleet policy ${violation.rule}: ${violation.reason}` };
				}
				beat(`${name}: ${basename(value)}`);
			}
		}
	});

	// The router refuses some prompts outright; that is a blocked agent, not a silent one.
	pi.on("message_end", (event, _ctx) => {
		const usage = usageFromMessage(event.message);
		const hasUsage = usage.tokens > 0 || usage.cost > 0;
		if (hasUsage) {
			usedTokens += usage.tokens;
			usedCost += usage.cost;
		}
		if (event.message.role !== "assistant") {
			if (hasUsage) beat();
			return;
		}
		const text = assistantText(event.message);
		if (/declined by the router's safety guard/i.test(text)) {
			context.registry.update(context.agentId, { state: "blocked", note: "router guard declined the prompt" });
			beat("blocked: router guard");
			return;
		}
		const first = text.split("\n").find((line) => line.trim() !== "");
		if (first) beat(`working: ${first.trim().slice(0, 120)}`);
		else if (hasUsage) beat();
	});

	// ---------------------------------------------------------------------------
	// Tools
	// ---------------------------------------------------------------------------

	pi.registerTool({
		name: "report",
		label: "Report",
		description: "Tell the manager what you are doing, what you need, or that you are done. Files one durable report; use it instead of assuming the manager is watching.",
		parameters: Type.Object({
			kind: Type.Union([Type.Literal("progress"), Type.Literal("blocked"), Type.Literal("needs-decision"), Type.Literal("done"), Type.Literal("gave-up")]),
			summary: Type.String({ description: "One or two sentences: what happened, what is next." }),
			needs: Type.Optional(Type.String({ description: "For blocked/needs-decision: the exact question or thing you need." })),
		}),
		async execute(_toolCallId, params) {
			const state: WorkerState = params.kind === "blocked" ? "blocked" : params.kind === "needs-decision" ? "needs-decision" : params.kind === "done" ? "idle" : "running";
			context.registry.writeBeat(context.agentId, {
				progress: `${params.kind}: ${params.summary.slice(0, 120)}`,
				report: { kind: params.kind, summary: params.summary, needs: params.needs, at: Date.now() },
			});
			context.registry.update(context.agentId, { state });
			context.journal.append({
				t: "note",
				from: context.agentId,
				subject: `report ${params.kind}`,
				body: params.summary,
				data: { kind: "report", agent: context.agentId, reportKind: params.kind, needs: params.needs },
			});
			return { content: [{ type: "text", text: `reported ${params.kind}` }], details: {} };
		},
	});

	pi.registerTool({
		name: "mail_send",
		label: "Send mail",
		description: "Send a durable message to another agent or the manager. For questions a peer can answer later; use report for status.",
		parameters: Type.Object({
			to: Type.String({ description: "Recipient agent id, comma separated. Use 'coordinator' for the manager." }),
			subject: Type.String(),
			body: Type.String(),
			cc: Type.Optional(Type.String()),
			priority: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("normal"), Type.Literal("urgent")])),
		}),
		async execute(_toolCallId, params) {
			const event = context.journal.append({
				t: "mail",
				from: context.agentId,
				to: splitList(params.to),
				cc: params.cc ? splitList(params.cc) : undefined,
				subject: params.subject,
				body: params.body,
				priority: params.priority ?? "normal",
			});
			return { content: [{ type: "text", text: `sent mail seq ${event.seq} to ${splitList(params.to).join(", ")}` }], details: {} };
		},
	});

	pi.registerTool({
		name: "mail_read",
		label: "Read mail",
		description: "Read mail addressed to you that you have not acknowledged. Acknowledges what it returns.",
		parameters: Type.Object({
			limit: Type.Optional(Type.Number({ description: "Maximum messages to read (default 10)." })),
			includeAcked: Type.Optional(Type.Boolean({ description: "Also list mail you already acknowledged." })),
		}),
		async execute(_toolCallId, params) {
			const limit = params.limit ?? 10;
			const unread = context.journal.unread(context.agentId, []);
			const messages = params.includeAcked ? context.journal.read({ to: context.agentId, kinds: ["mail"], limit }) : unread.slice(0, limit);
			if (!params.includeAcked && unread.length > 0) context.journal.ack(context.agentId, unread.slice(0, limit).map((event) => event.seq));
			const text =
				messages.length === 0
					? "no mail"
					: messages
							.map((event) => `[${event.seq}] from ${event.from} · ${event.subject ?? "(no subject)"}${event.priority ? ` · ${event.priority}` : ""}\n${(event.body ?? "").slice(0, 2000)}`)
							.join("\n\n---\n\n");
			return { content: [{ type: "text", text }], details: { count: messages.length } };
		},
	});

	pi.registerTool({
		name: "forum_post",
		label: "Post to the board",
		description: "Post to a shared board: knowledge, a plan, a warning. Use thread to reply to an existing post.",
		parameters: Type.Object({
			board: Type.String({ description: "Board name, e.g. 'merge-queue', 'design'." }),
			title: Type.String(),
			body: Type.String(),
			thread: Type.Optional(Type.Number({ description: "seq of the post being replied to." })),
			tags: Type.Optional(Type.String({ description: "Comma separated tags." })),
		}),
		async execute(_toolCallId, params) {
			const event = context.journal.append({
				t: "post",
				from: context.agentId,
				board: params.board,
				subject: params.title,
				body: params.body,
				thread: params.thread ?? null,
				tags: params.tags ? splitList(params.tags) : undefined,
			});
			return { content: [{ type: "text", text: `posted seq ${event.seq} to ${params.board}` }], details: {} };
		},
	});

	pi.registerTool({
		name: "forum_read",
		label: "Read the board",
		description: "Read posts on one board or with matching tags.",
		parameters: Type.Object({
			board: Type.Optional(Type.String()),
			tags: Type.Optional(Type.String()),
			limit: Type.Optional(Type.Number({ description: "Default 20." })),
		}),
		async execute(_toolCallId, params) {
			const posts = context.journal.read({
				kinds: ["post"],
				boards: params.board ? [params.board] : undefined,
				tags: params.tags ? splitList(params.tags) : undefined,
				limit: params.limit ?? 20,
			});
			const text =
				posts.length === 0
					? "no posts"
					: posts.map((event) => `[${event.seq}] ${event.board} · ${event.from} · ${event.subject ?? ""}\n${(event.body ?? "").slice(0, 1500)}`).join("\n\n---\n\n");
			return { content: [{ type: "text", text }], details: { count: posts.length } };
		},
	});

	pi.registerTool({
		name: "work_submit",
		label: "Submit work",
		description: "Hand your work to the coordinator: it seals the diff into a patch, runs the checks, gets a review and merges. Do not commit or merge yourself.",
		parameters: Type.Object({
			summary: Type.String({ description: "What the patch does, for the reviewer." }),
		}),
		async execute(_toolCallId, params) {
			try {
				writeSubmitRequest(submitRequestPath(`${context.root}/workers`, context.agentId), { summary: params.summary, at: Date.now() });
			} catch (error) {
				return { content: [{ type: "text", text: `could not record submit request: ${error instanceof Error ? error.message : String(error)}` }], details: {}, isError: true };
			}
			context.journal.append({ t: "mail", from: context.agentId, to: ["coordinator"], subject: "submit request", body: params.summary });
			return { content: [{ type: "text", text: "submit requested; the coordinator will run the checks and review" }], details: {} };
		},
	});

	pi.registerTool({
		name: "git_check",
		label: "Check a git command",
		description: "Ask the policy whether a git command would be allowed, before running it.",
		parameters: Type.Object({ args: Type.String({ description: "Arguments after `git`, space separated." }) }),
		async execute(_toolCallId, params) {
			const decision = checkGitArgv(policy, params.args.split(/\s+/).filter(Boolean)).decision;
			return {
				content: [{ type: "text", text: decision.allow ? "allowed" : `refused — ${decision.rule}: ${decision.reason}` }],
				details: {},
			};
		},
	});
}

function assistantText(message: { content: unknown }): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (typeof block === "object" && block !== null && (block as { type?: string }).type === "text" ? String((block as { text?: string }).text ?? "") : ""))
		.join("");
}
