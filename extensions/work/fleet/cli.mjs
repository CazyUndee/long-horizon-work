#!/usr/bin/env node
/**
 * fleet CLI - the same verbs the manager has, for a human at a terminal.
 *
 * The extension is the control panel; this is the same surface without a model in the loop, so
 * you can inspect state, drive a patch through the pipeline, or reproduce what the manager did.
 * Commands are thin: the core modules own the behaviour, so the CLI cannot drift from the
 * extension's semantics.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

const here = new URL("./core/", import.meta.url);
const load = (module) => import(new URL(module, here).href);

const [, , command, ...rest] = process.argv;

function flag(name, fallback) {
	const index = rest.indexOf(`--${name}`);
	if (index === -1) return fallback;
	const value = rest[index + 1];
	return value === undefined || value.startsWith("--") ? true : value;
}

function positional() {
	return rest.filter((value, index) => !value.startsWith("--") && !(index > 0 && rest[index - 1].startsWith("--")));
}

const root = () => flag("root", process.env.FLEET_ROOT ?? resolve(process.cwd(), ".work"));

function usage() {
	console.log(`fleet - coordinated multi-agent work on one repository

  fleet init --repo <path> [--root <dir>]     write <root>/fleet.json
  fleet status                                slots, agents, queue debt
  fleet agents                                one line per agent, worst first
  fleet queue [--state <state>]               patches by state
  fleet spawn <ticket> --task "<brief>" [--id w1]
  fleet kill <agentId> --reason "<why>"
  fleet submit <agentId>                      seal a worker's work into a patch
  fleet process [--all]                       checks → review → merge for queued patches
  fleet validate                              batched suite over merged-but-unvalidated
  fleet review <patchId>                      run the pipeline for one patch
  fleet mail [--read] [--to <agent>] [--subject s] [--body b]
  fleet forum [--board b] [--post "<title>"] [--body b]

  --root <dir>                                coordination root (default ./.work)

The manager extension (src/ext/manager.ts) owns the same verbs from inside a session.`);
}

async function main() {
	if (!command || command === "help" || command === "--help") {
		usage();
		return;
	}
	const { openManager } = await load("bootstrap.ts");
	const { defaultConfig, saveConfig } = await load("config.ts");
	const { agentTable } = await load("presentation.ts");
	const { Pipeline } = await load("pipeline.ts");
	const { parseVerdict, reviewPrompt } = await load("review.ts");

	if (command === "init") {
		const repo = String(flag("repo", ""));
		if (!repo) throw new Error("init needs --repo <path to the canonical repository>");
		const dir = root();
		const config = defaultConfig(dir, repo);
		config.workerArgs = ["-e", new URL("./ext/worker.ts", here).href.replace("file:///", "").replace(/\//g, "\\")];
		const path = saveConfig(dir, config);
		console.log(`wrote ${path}`);
		console.log(`next: fleet status   (and set "profile" commands in that file for tier-0 checks)`);
		return;
	}

	if (!existsSync(`${root()}/fleet.json`)) {
		throw new Error(`no fleet config at ${root()}/fleet.json (run: fleet init --repo <path>)`);
	}
	const manager = await openManager(root());

	if (command === "status") {
		const views = manager.registry.all();
		console.log(`${manager.config.slots > 0 ? manager.config.slots : "unlimited"} slots · canonical ${manager.config.canonical} · ref ${manager.config.ref}`);
		console.log(agentTable(views));
		const patches = manager.queue.list();
		console.log(`queue: ${patches.length} patches · ${manager.queue.unvalidated().length} merged-but-unvalidated`);
		for (const patch of patches) console.log(`  ${patch.id.padEnd(28)} ${patch.state.padEnd(10)} ${patch.files.length} files  ${patch.checkpoint ?? ""} ${patch.note ?? ""}`);
		return;
	}

	if (command === "agents") {
		console.log(agentTable(manager.registry.all()));
		return;
	}

	if (command === "queue") {
		const state = flag("state", undefined);
		for (const patch of manager.queue.list(state ? { state } : {})) {
			console.log(`${patch.id.padEnd(28)} ${patch.state.padEnd(10)} ${patch.agent.padEnd(6)} ${patch.files.join(",")}`);
		}
		return;
	}

	if (command === "spawn") {
		const ticket = positional()[0];
		const task = flag("task", `Work on ${ticket}; read the repository AGENTS.md first.`);
		const spawned = await manager.fleet.spawn({ ticket: String(ticket), agentId: flag("id", undefined), kickoff: String(task) });
		console.log(JSON.stringify(spawned, null, 2));
		return;
	}

	if (command === "kill") {
		const agentId = positional()[0];
		const reason = flag("reason", "killed from cli");
		const result = await manager.fleet.kill(String(agentId), String(reason));
		console.log(`killed ${agentId}; ${result.patch ? `work queued as ${result.patch.id}` : "no unsubmitted work"}`);
		return;
	}

	if (command === "submit") {
		const patch = await manager.fleet.submit(String(positional()[0]));
		console.log(JSON.stringify(patch, null, 2));
		return;
	}

	if (command === "process" || command === "review") {
		const pipeline = new Pipeline({
			root: root(),
			repo: manager.repo,
			queue: manager.queue,
			journal: manager.journal,
			profile: manager.config.profile,
			// From the CLI, review is a scripted approval only when explicitly asked for:
			// a human is the reviewer of last resort, and silence must never read as approval.
			review: async (input) => {
				console.log(reviewPrompt(input).slice(0, 1200));
				return parseVerdict(flag("verdict", ""), { reviewer: "cli", author: input.author }) ?? null;
			},
			suite: manager.config.suite ? { argv: manager.config.suite, cwd: root() } : undefined,
		});
		const target = command === "review" ? positional()[0] : undefined;
		for (;;) {
			const outcome = target ? await pipeline.process(manager.queue.get(String(target))) : await pipeline.processNext();
			if (!outcome) {
				console.log("nothing to process");
				break;
			}
			console.log(JSON.stringify(outcome));
			if (command !== "process" || !flag("all", false)) break;
		}
		return;
	}

	if (command === "validate") {
		const pipeline = new Pipeline({
			root: root(),
			repo: manager.repo,
			queue: manager.queue,
			journal: manager.journal,
			profile: manager.config.profile,
			review: async () => null,
			suite: manager.config.suite ? { argv: manager.config.suite, cwd: root() } : undefined,
		});
		console.log(JSON.stringify(await pipeline.validateBatch(), null, 2));
		return;
	}

	if (command === "mail") {
		if (flag("to", undefined)) {
			manager.journal.append({
				t: "mail",
				from: "human",
				to: String(flag("to", "")).split(/[,\s]+/).filter(Boolean),
				subject: String(flag("subject", "(no subject)")),
				body: String(flag("body", "")),
			});
			console.log("sent");
			return;
		}
		const unread = manager.journal.unread("coordinator", []);
		for (const event of unread) console.log(`[${event.seq}] ${event.from} · ${event.subject}\n${event.body ?? ""}\n`);
		if (flag("read", false) && unread.length > 0) manager.journal.ack("coordinator", unread.map((event) => event.seq));
		return;
	}

	if (command === "forum") {
		if (flag("post", undefined)) {
			manager.journal.append({
				t: "post",
				from: "human",
				board: String(flag("board", "general")),
				subject: String(flag("post", "")),
				body: String(flag("body", "")),
			});
			console.log("posted");
			return;
		}
		for (const event of manager.journal.read({ kinds: ["post"], boards: flag("board", undefined) ? [String(flag("board"))] : undefined, limit: 20 })) {
			console.log(`[${event.seq}] ${event.board} · ${event.from} · ${event.subject}`);
		}
		return;
	}

	usage();
}

main().catch((error) => {
	console.error(`fleet: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
});
