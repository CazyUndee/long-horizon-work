/**
 * Bootstrap: turn a coordination root into the objects an extension needs.
 *
 * Workers and the manager both call this, with different needs — a worker only reads the
 * journal and writes its own heartbeat, so it never opens the queue or the repository. That
 * asymmetry is deliberate: a worker process that cannot construct a `Repo` cannot run a merge,
 * however its prompt is worded.
 */

import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type FleetConfig } from "./config.ts";
import { Fleet } from "./fleet.ts";
import { Journal } from "./journal.ts";
import { PatchQueue } from "./queue.ts";
import { WorkerRegistry } from "./registry.ts";
import { Repo } from "./repo.ts";

export interface ManagerContext {
	root: string;
	config: FleetConfig;
	repo: Repo;
	journal: Journal;
	queue: PatchQueue;
	registry: WorkerRegistry;
	fleet: Fleet;
}

export interface WorkerContext {
	root: string;
	agentId: string;
	workspace: string;
	journal: Journal;
	registry: WorkerRegistry;
}

/** Coordination root: `FLEET_ROOT` for a worker, or an explicit path for a manager. */
export function resolveRoot(explicit?: string): string {
	const root = explicit ?? process.env.FLEET_ROOT;
	if (!root) throw new Error("no fleet root: set FLEET_ROOT or pass a path");
	return root;
}

export async function openManager(root: string): Promise<ManagerContext> {
	const config = loadConfig(root);
	if (!config) {
		throw new Error(
			`no fleet config at ${join(root, "fleet.json")}. Create one with: node ${join(import.meta.dirname, "..", "cli.mjs")} init --repo <path-to-repo>`,
		);
	}
	mkdirSync(join(root, "workers"), { recursive: true });
	const repo = await Repo.open({ canonical: config.canonical, scratch: join(root, "scratch"), ref: config.ref });
	const journal = new Journal(root);
	const queue = new PatchQueue({ root, journal });
	const registry = new WorkerRegistry(root);
	const fleet = new Fleet({
		root,
		repo,
		journal,
		queue,
		registry,
		base: config.base,
		slots: config.slots,
		workerArgs: (spec) => ["--mode", "rpc", "--no-session", "--model", spec.model ?? config.workerModel, ...(config.workerArgs ?? [])],
	});
	return { root, config, repo, journal, queue, registry, fleet };
}

export function openWorker(): WorkerContext {
	const root = resolveRoot();
	const agentId = process.env.FLEET_AGENT;
	const workspace = process.env.FLEET_WORKSPACE;
	if (!agentId) throw new Error("FLEET_AGENT is not set: this session is not a fleet worker");
	if (!workspace || !existsSync(workspace)) throw new Error(`FLEET_WORKSPACE does not exist: ${workspace ?? "(unset)"}`);
	return { root, agentId, workspace, journal: new Journal(root), registry: new WorkerRegistry(root) };
}
