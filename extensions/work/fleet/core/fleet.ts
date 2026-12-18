/**
 * Fleet: slots, agents, and the verbs a manager is allowed to use.
 *
 * The design rule that everything here follows: **the agent is the disposable part.** A slot
 * holds a worktree, a dependency link and a branch; an agent holds a session. Killing an agent
 * frees the slot without losing the work, because the work is committed to a `refs/fleet/killed`
 * ref first. That is what makes it safe for a manager to kill often — which is what makes a
 * killed agent cheap instead of a disaster.
 *
 * Placement rules:
 *
 * - Slots outlive agents, so dependency installs are paid once per slot, not per agent.
 * - A slot is free when no *live* agent holds it; a crashed agent frees its slot after the
 *   heartbeat goes stale, without needing a manager action.
 * - Every agent gets its own branch at the current canonical head, so a submit is a branch
 *   name and a diff, never a working-tree copy.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { linkInto, readDepsIdentity, readDepsState, unlinkFrom, type DepsIdentity } from "./deps.ts";
import { startHostedWorker, type HostAddress } from "./host.ts";
import { Journal } from "./journal.ts";
import { PatchQueue, type PatchRecord } from "./queue.ts";
import { WorkerRegistry, pidAlive, type WorkerView } from "./registry.ts";
import { Repo } from "./repo.ts";
import { RpcSession, killPidTree, type RpcRecord } from "./rpc.ts";
import { installShim, pathWithShim } from "./shim.ts";

export interface SpawnSpec {
	ticket: string;
	/** Stable identity; `w3` etc. Defaults to the slot name. */
	agentId?: string;
	/** Model the worker session starts on. The router re-picks per request. */
	model?: string;
	/** Words that begin the worker's task. */
	kickoff?: string;
	/** Per-worker token budget; the manager kills on exceed. */
	budgetTokens?: number;
	/** Append the standard submit-then-stop contract (default true; reviewers opt out). */
	finishContract?: boolean;
}

interface SlotMeta {
	agentId?: string;
	branch?: string;
	/** The slot has been allocated at least once, so its install is warm. */
	everUsed?: boolean;
	lastAgent?: string;
}

export interface SpawnedAgent {
	agentId: string;
	slot: number;
	worktree: string;
	branch: string;
	pid?: number;
	reusedSlot: boolean;
}

export interface WorkerHandle {
	agentId: string;
	session: RpcSession;
}

export interface AgentTail {
	agentId: string;
	/** Total events observed by this live session. */
	total: number;
	/** The most recent slice, bounded to at most 100 events. */
	events: RpcRecord[];
}

export interface FleetOptions {
	/** Coordination root (`.work`). */
	root: string;
	repo: Repo;
	journal: Journal;
	queue: PatchQueue;
	registry: WorkerRegistry;
	/** Prepared dependency base (see deps.ts). */
	base: string;
	/** Number of slots = maximum concurrent agents. 0 or negative means no limit. */
	slots: number;
	/** Runs a worker; injected so tests do not need a real pi install. */
	spawnWorker?: (spec: { agentId: string; worktree: string; env: NodeJS.ProcessEnv; args: string[] }) => RpcSession;
	/** argv after `pi` for a worker session. */
	workerArgs?: (spec: SpawnSpec) => string[];
	/** Scratch directory for coordinator merges. */
	scratch?: string;
}

export class AllSlotsBusy extends Error {
	readonly ticket: string;

	constructor(ticket: string, slots: number) {
		super(`all ${slots} slots are busy; ticket ${ticket} was not started`);
		this.ticket = ticket;
	}
}

export class Fleet {
	readonly root: string;
	readonly repo: Repo;
	readonly journal: Journal;
	readonly queue: PatchQueue;
	readonly registry: WorkerRegistry;
	readonly base: string;
	readonly slots: number;
	private readonly options: FleetOptions;
	private readonly handles = new Map<string, RpcSession>();
	private readonly budgetKills = new Set<string>();
	/** In-process queue for worktree allocation/teardown; never held for an agent's lifetime. */
	private worktreeOps: Promise<unknown> = Promise.resolve();

	constructor(options: FleetOptions) {
		this.options = options;
		this.root = options.root;
		this.repo = options.repo;
		this.journal = options.journal;
		this.queue = options.queue;
		this.registry = options.registry;
		this.base = options.base;
		this.slots = options.slots;
	}

	// -------------------------------------------------------------------------
	// Slots
	// -------------------------------------------------------------------------

	slotDir(index: number): string {
		return join(this.root, "slots", `slot-${index}`);
	}

	private slotMetaPath(index: number): string {
		return join(this.root, "slots", `slot-${index}.json`);
	}

	private slotMeta(index: number): SlotMeta {
		try {
			return JSON.parse(readFileSync(this.slotMetaPath(index), "utf8")) as SlotMeta;
		} catch {
			return {};
		}
	}

	private writeSlotMeta(index: number, meta: SlotMeta): void {
		mkdirSync(join(this.root, "slots"), { recursive: true });
		writeFileSync(this.slotMetaPath(index), JSON.stringify(meta, null, 2));
	}

	/** Which slot is free: no recorded agent, or whose agent is no longer live. */
	freeSlot(now = Date.now()): number | undefined {
		// With no slot limit, live agents are finite, so the scan always finds a free index.
		const last = this.slots > 0 ? this.slots : Number.MAX_SAFE_INTEGER;
		for (let index = 1; index <= last; index += 1) {
			const meta = this.slotMeta(index);
			if (!meta.agentId) return index;
			const view = this.registry.view$(meta.agentId, now);
			if (!view || !view.live) return index;
		}
		return undefined;
	}

	depsState(index: number): ReturnType<typeof readDepsState> {
		return readDepsState(this.slotDir(index), this.base);
	}

	// -------------------------------------------------------------------------
	// Spawn
	// -------------------------------------------------------------------------

	/**
	 * Serialize worktree mutations. Slot allocation reads metadata, then awaits git before
	 * writing it back: without this queue two spawns in flight both see the same slot as free
	 * and run `git worktree add` on the same path. The queue covers allocation and teardown
	 * only — workers still run concurrently, and a spawn never waits on another agent's turn.
	 */
	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const run = this.worktreeOps.then(operation, operation);
		this.worktreeOps = run.catch(() => {});
		return run;
	}

	async spawn(spec: SpawnSpec): Promise<SpawnedAgent> {
		validateSpawnSpec(spec);
		return this.serialize(() => this.allocate(spec));
	}

	private async allocate(spec: SpawnSpec): Promise<SpawnedAgent> {
		const slot = this.freeSlot();
		if (slot === undefined) throw new AllSlotsBusy(spec.ticket, this.slots);
		const agentId = spec.agentId ?? `w${slot}`;
		if (this.registry.state(agentId)?.state === "running") {
			throw new Error(`agent ${agentId} is already running; kill it or pick another id`);
		}
		this.budgetKills.delete(agentId);

		const head = await this.canonicalHead();
		const slotDir = this.slotDir(slot);
		const branch = `agent/${agentId}`;
		// "Reused" describes the slot, not the directory: a freed slot keeps its index and its
		// dependency install even after the worktree was torn down.
		const reused = this.slotMeta(slot).everUsed === true || existsSync(slotDir);

		// Rebuild the worktree in place: the slot's node_modules link lives here, so the
		// dependency install survives the agent.
		unlinkFrom(slotDir);
		if (reused) await this.repo.removeWorktree(slotDir);
		await this.repo.addWorktree(slotDir, branch, head);
		const link = linkInto(slotDir, this.base);

		const ticket = spec.ticket.trim() === "" ? agentId : spec.ticket.trim();
		this.registry.writeState({
			id: agentId,
			ticket,
			state: "starting",
			branch,
			worktree: slotDir,
			startedAt: Date.now(),
			budgetTokens: spec.budgetTokens,
		});
		this.writeSlotMeta(slot, { agentId, branch, everUsed: true });
		this.journal.append({
			t: "note",
			from: "coordinator",
			subject: `agent ${agentId} spawned`,
			body: spec.ticket,
			data: { kind: "spawn", agent: agentId, ticket, slot, branch, base: head, deps: link.linked ? "linked" : "own" },
		});

		const env = this.workerEnv(slotDir, agentId);
		const args = this.options.workerArgs?.(spec) ?? defaultWorkerArgs(spec);
		let session: RpcSession;
		try {
			session = await this.spawnSession({ agentId, worktree: slotDir, env, args });
		} catch (error) {
			// A failed launch must not leave a phantom agent holding a slot.
			this.registry.update(agentId, { state: "dead", note: `launch failed: ${error instanceof Error ? error.message : String(error)}` });
			this.writeSlotMeta(slot, { everUsed: true });
			throw error;
		}
		this.handles.set(agentId, session);
		this.registry.update(agentId, { pid: session.pid, state: "running" });
		this.wireSession(agentId, session);

		const kickoff = spec.kickoff ?? `Work on ticket ${spec.ticket}. Read the ticket, then the repository's AGENTS.md, then begin.`;
		const message =
			spec.finishContract === false
				? kickoff
				: `${kickoff}\n\nFinish contract: do not loop on open-ended research. Once the ticket is satisfied, call work_submit with a concise summary and then end your turn. If blocked, call report with kind "needs-decision" and the exact question.`;
		session.write({ type: "prompt", message });

		return { agentId, slot, worktree: slotDir, branch, pid: session.pid, reusedSlot: reused };
	}

	private canonicalHead(): Promise<string> {
		return this.repo.head(this.repo.ref).then(async (head) => head || (await this.repo.head("refs/heads/main")) || (await this.repo.head("HEAD")));
	}

	private workerEnv(worktree: string, agentId: string): NodeJS.ProcessEnv {
		const shimDir = join(this.root, "shim");
		if (!existsSync(join(shimDir, process.platform === "win32" ? "git.cmd" : "git"))) installShim({ dir: shimDir });
		return {
			FLEET_ROOT: this.root,
			FLEET_WORKSPACE: worktree,
			FLEET_AGENT: agentId,
			FLEET_SHIM_DIR: shimDir,
			PATH: pathWithShim(shimDir),
		};
	}

	private async spawnSession(spec: { agentId: string; worktree: string; env: NodeJS.ProcessEnv; args: string[] }): Promise<RpcSession> {
		if (this.options.spawnWorker) {
			return this.options.spawnWorker({ agentId: spec.agentId, worktree: spec.worktree, env: spec.env, args: spec.args });
		}
		const launch = Fleet.piCommand();
		// Workers are owned by a detached host, not by this process. A manager that exits or
		// reloads therefore does not take the whole fleet down with it (FLEET_NO_HOST=1 restores
		// the old direct-child transport for debugging).
		if (process.env.FLEET_NO_HOST === "1") {
			return new RpcSession({
				command: launch.command,
				args: [...launch.args, ...spec.args],
				cwd: spec.worktree,
				env: spec.env,
				onEvent: (record) => this.observe(spec.agentId, record),
				onStderr: () => {},
			});
		}
		const address = await startHostedWorker({
			root: this.root,
			agentId: spec.agentId,
			command: launch.command,
			args: [...launch.args, ...spec.args],
			cwd: spec.worktree,
			env: spec.env as Record<string, string>,
		});
		return this.attachSession(spec.agentId, address);
	}

	private attachSession(agentId: string, address: HostAddress): RpcSession {
		return new RpcSession({
			attach: { host: address.host, port: address.port, token: address.token, pid: address.workerPid },
			onEvent: (record) => this.observe(agentId, record),
			onStderr: () => {},
		});
	}

	private wireSession(agentId: string, session: RpcSession): void {
		session.exited.catch(() => {});
		session.exited.then(({ code }) => {
			this.handles.delete(agentId);
			const current = this.registry.state(agentId);
			if (!current) return;
			if (current.state === "killed") return;
			this.registry.update(agentId, { state: "dead", exitCode: code ?? undefined });
			this.journal.append({
				t: "note",
				from: "coordinator",
				subject: `agent ${agentId} exited`,
				data: { kind: "exit", agent: agentId, code, ticket: current.ticket },
			});
		});
	}

	/**
	 * Reconnect to workers that outlived the previous manager process.
	 *
	 * A worker host owns its worker independently of any manager, so after a restart (or a
	 * `/reload`) the agents in the registry are still real. Without this the new manager would
	 * report "no live session" for every running agent and could neither steer nor collect it.
	 */
	async attachLive(): Promise<number> {
		const hostsDir = join(this.root, "hosts");
		if (!existsSync(hostsDir)) return 0;
		let attached = 0;
		for (const file of readdirSync(hostsDir)) {
			if (!file.endsWith(".addr.json")) continue;
			let address: HostAddress;
			try {
				address = JSON.parse(readFileSync(join(hostsDir, file), "utf8")) as HostAddress;
			} catch {
				continue;
			}
			if (address.error || !address.port || this.handles.has(address.agentId)) continue;
			const view = this.registry.view$(address.agentId);
			// Only attach to agents the registry still considers alive. A dead or killed agent's
			// stale address file is not an invitation to resurrect it.
			if (!view?.live || !pidAlive(address.hostPid) || !address.workerPid) continue;
			const session = this.attachSession(address.agentId, address);
			this.handles.set(address.agentId, session);
			this.registry.update(address.agentId, { pid: address.workerPid });
			this.wireSession(address.agentId, session);
			attached += 1;
			this.journal.append({
				t: "note",
				from: "coordinator",
				subject: `agent ${address.agentId} re-attached`,
				data: { kind: "attach", agent: address.agentId, hostPid: address.hostPid, pid: address.workerPid },
			});
		}
		return attached;
	}

	/**
	 * Let go of every worker connection without ending any worker (manager shutdown/reload).
	 * Workers keep running under their hosts; the next manager re-attaches with attachLive().
	 */
	detachAll(): void {
		for (const session of this.handles.values()) session.detach();
		this.handles.clear();
	}

	/** Fold router telemetry and UI notifications into the registry, so `agents()` is honest. */
	private observe(agentId: string, record: Record<string, unknown>): void {
		if (record.type === "extension_ui_request" && record.method === "notify") {
			const message = String(record.message ?? "");
			if (message.includes("guard") || message.includes("declined")) {
				this.registry.update(agentId, { state: "blocked", note: message.slice(0, 200) });
			}
		}
	}

	// -------------------------------------------------------------------------
	// Verbs
	// -------------------------------------------------------------------------

	handle(agentId: string): RpcSession | undefined {
		return this.handles.get(agentId);
	}

	/** Kill live workers whose heartbeat token usage exceeds their configured budget. */
	async enforceBudgets(now = Date.now()): Promise<Array<{ agentId: string; tokens: number; budgetTokens: number }>> {
		const stopped: Array<{ agentId: string; tokens: number; budgetTokens: number }> = [];
		for (const view of this.registry.all(now)) {
			if (!view.live || view.budgetTokens === undefined || this.budgetKills.has(view.id)) continue;
			const tokens = view.beat?.tokens ?? 0;
			if (tokens <= view.budgetTokens) continue;
			this.budgetKills.add(view.id);
			try {
				await this.kill(view.id, `token budget exceeded (${tokens}/${view.budgetTokens})`);
				stopped.push({ agentId: view.id, tokens, budgetTokens: view.budgetTokens });
			} catch (error) {
				this.budgetKills.delete(view.id);
				this.journal.append({
					t: "note",
					from: "coordinator",
					subject: `budget kill failed for ${view.id}`,
					body: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return stopped;
	}

	/** Recent RPC history for a live worker, bounded so a noisy stream cannot flood a caller. */
	recentEvents(agentId: string, limit = 20): AgentTail {
		const session = this.requireHandle(agentId);
		const requested = Number.isFinite(limit) ? Math.trunc(limit) : 20;
		const count = Math.min(100, Math.max(1, requested));
		return { agentId, total: session.events.length, events: session.events.slice(-count) };
	}

	/** Queue new information for the worker: delivered after its current tool batch. */
	async steer(agentId: string, message: string): Promise<void> {
		const session = this.requireHandle(agentId);
		// Wait for the protocol ack, not for the agent: a steer that was never accepted is an
		// error the manager must see, while delivery timing belongs to the turn boundary.
		const ack = await session.send({ type: "steer", message }, 10_000);
		if (ack.success === false) throw new Error(`steer rejected: ${String(ack.error ?? "unknown")}`);
		this.journal.append({ t: "mail", from: "coordinator", to: [agentId], subject: "steer", body: message });
	}

	async followUp(agentId: string, message: string): Promise<void> {
		const session = this.requireHandle(agentId);
		const ack = await session.send({ type: "follow_up", message }, 10_000);
		if (ack.success === false) throw new Error(`follow-up rejected: ${String(ack.error ?? "unknown")}`);
	}

	async abort(agentId: string): Promise<void> {
		const session = this.requireHandle(agentId);
		const ack = await session.send({ type: "abort" }, 10_000);
		if (ack.success === false) throw new Error(`abort rejected: ${String(ack.error ?? "unknown")}`);
	}

	/** Launch recipe for a worker: node + the installed launcher when that is available. */
	static piCommand(): { command: string; args: string[] } {
		const explicit = process.env.FLEET_PI_LAUNCHER;
		const candidates = [explicit, join(homedir(), ".pi", "agent", "bin", "pi-launcher.js")].filter((value): value is string => typeof value === "string" && value !== "");
		for (const candidate of candidates) {
			if (existsSync(candidate)) return { command: process.execPath, args: [candidate] };
		}
		// A bare "pi" only works where it is executable without a shell.
		return { command: "pi", args: [] };
	}

	/**
	 * Kill an agent: keep its work, then end its session.
	 *
	 * Order matters. The quarantine commit happens while the worktree still exists, so an
	 * agent killed for being wrong is still an agent whose diff can be read afterwards.
	 */
	async kill(agentId: string, reason: string): Promise<{ patch: PatchRecord | null; files: string[] }> {
		const state = this.registry.state(agentId);
		if (!state) throw new Error(`no such agent: ${agentId}`);
		let files: string[] = [];
		if (existsSync(state.worktree)) {
			const quarantined = await this.repo.quarantine(state.worktree, agentId, `fleet: killed ${agentId} (${reason})`);
			files = quarantined.files;
			if (files.length > 0) {
				const patch = this.queue.submit({
					id: `${state.ticket.replace(/[^\w.-]+/g, "-")}-${agentId}-killed`,
					ticket: state.ticket,
					agent: agentId,
					branch: state.branch,
					base: await this.canonicalHead().catch(() => ""),
					commit: quarantined.commit,
					files,
					diffstat: `${files.length} files (killed agent)`,
				});
				this.registry.update(agentId, { state: "killed", note: reason });
				this.journal.append({
					t: "note",
					from: "coordinator",
					subject: `agent ${agentId} killed`,
					body: reason,
					data: { kind: "kill", agent: agentId, reason, patch: patch.id, files },
				});
				await this.releaseSlot(agentId, state.worktree);
				return { patch, files };
			}
		}
		this.registry.update(agentId, { state: "killed", note: reason });
		this.journal.append({ t: "note", from: "coordinator", subject: `agent ${agentId} killed`, body: reason, data: { kind: "kill", agent: agentId, reason, files } });
		await this.releaseSlot(agentId, state.worktree);
		return { patch: null, files };
	}

	private async releaseSlot(agentId: string, worktree: string): Promise<void> {
		return this.serialize(() => this.teardownSlot(agentId, worktree));
	}

	private async teardownSlot(agentId: string, worktree: string): Promise<void> {
		const session = this.handles.get(agentId);
		if (session) await session.kill();
		else {
			// No live connection (the manager restarted before re-attaching): the worker is still
			// out there under its detached host, so kill by the recorded pid or it would go
			// orphaned inside a worktree we are about to delete.
			const pid = this.registry.state(agentId)?.pid;
			if (pid !== undefined && pidAlive(pid)) await killPidTree(pid);
		}
		this.handles.delete(agentId);
		// Remove the dead worker's host files (address bookkeeping, launch spec, stderr log).
		const hostsDir = join(this.root, "hosts");
		for (const entry of existsSync(hostsDir) ? readdirSync(hostsDir) : []) {
			if (!entry.startsWith(`${agentId}-`)) continue;
			try {
				rmSync(join(hostsDir, entry), { force: true });
			} catch {
				// A leftover log is harmless; teardown must not fail because of it.
			}
		}
		// Give a killed child a moment to drop its working directory before the tree goes.
		await new Promise((resolve) => setTimeout(resolve, 100));
		unlinkFrom(worktree);
		await this.repo.removeWorktree(worktree);
		// Scan the slot metadata that actually exists, not 1..slots (slots may be unlimited).
		const slotsDir = join(this.root, "slots");
		for (const entry of existsSync(slotsDir) ? readdirSync(slotsDir) : []) {
			const match = /^slot-(\d+)\.json$/.exec(entry);
			if (!match) continue;
			const index = Number(match[1]);
			if (this.slotMeta(index).agentId === agentId) this.writeSlotMeta(index, { everUsed: true, lastAgent: agentId });
		}
	}

	/** The manager's view. Worst first, computed from files rather than remembered. */
	agents(): WorkerView[] {
		return this.registry.all();
	}

	// -------------------------------------------------------------------------
	// Submit
	// -------------------------------------------------------------------------

	/**
	 * Seal the agent's work into a patch and queue it.
	 *
	 * The diff is taken against the canonical head, not against the index: an agent that
	 * committed its own work (or was committed by a kill) still has something to submit, and a
	 * second submit of the same tree must not produce a second patch.
	 */
	async submit(agentId: string): Promise<PatchRecord> {
		const state = this.registry.state(agentId);
		if (!state) throw new Error(`no such agent: ${agentId}`);
		const base = (await this.canonicalHead().catch(() => "")) || "";
		const debug = process.env.FLEET_DEBUG ? (message: string) => console.error(`submit ${agentId}: ${message}`) : () => {};

		const quarantined = await this.repo.quarantine(state.worktree, agentId, `fleet: submit ${agentId} for ${state.ticket}`);
		debug(`quarantine committed ${quarantined.commit.slice(0, 8)}, ${quarantined.files.length} staged files`);
		const files = quarantined.files.length > 0 ? quarantined.files : await this.repo.changedFiles(base, "HEAD", state.worktree).catch(() => []);
		debug(`files vs canonical head: ${files.join(",") || "(none)"}`);
		if (files.length === 0) throw new Error(`agent ${agentId} has no changes to submit`);

		const ticket = (state.ticket || agentId).trim();
		const slug = ticket.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+/, "");
		const patch = this.queue.submit({
			id: `${slug || agentId}-${agentId}`,
			ticket,
			agent: agentId,
			branch: state.branch,
			base,
			commit: quarantined.commit,
			files,
			diffstat: await this.repo.diffStat(base, "HEAD", state.worktree).catch(() => ""),
		});
		debug(`queued patch ${patch.id}`);
		this.journal.append({ t: "mail", from: agentId, to: ["coordinator"], subject: `submit ${patch.id}`, body: `${files.length} files` });
		return patch;
	}

	private requireHandle(agentId: string): RpcSession {
		const session = this.handles.get(agentId);
		if (!session) throw new Error(`agent ${agentId} has no live session`);
		return session;
	}

	/** Dependency identity the base should serve for a slot. */
	slotDepsIdentity(index: number): DepsIdentity | null {
		const dir = this.slotDir(index);
		if (!existsSync(dir)) return null;
		return readDepsIdentity(dir);
	}

	/** Test/tooling helper: delete everything under the coordination root. */
	reset(): void {
		rmSync(join(this.root, "slots"), { recursive: true, force: true });
		this.handles.clear();
	}
}

/** Validate launch inputs before allocating a slot or touching git. */
function validateSpawnSpec(spec: SpawnSpec): void {
	if (typeof spec.ticket !== "string") throw new Error("spawn requires a ticket string");
	if (spec.agentId !== undefined) {
		if (
			typeof spec.agentId !== "string" ||
			spec.agentId.length > 64 ||
			!/^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/.test(spec.agentId) ||
			spec.agentId.endsWith(".lock")
		) {
			throw new Error("agent id must start with a letter or digit, use only letters/digits/._-, be at most 64 chars, and not end in .lock");
		}
	}
	if (spec.model !== undefined && (typeof spec.model !== "string" || spec.model.trim() === "")) {
		throw new Error("model must be a non-empty string");
	}
	if (spec.kickoff !== undefined && typeof spec.kickoff !== "string") {
		throw new Error("kickoff must be a string");
	}
	if (
		spec.budgetTokens !== undefined &&
		(typeof spec.budgetTokens !== "number" || !Number.isSafeInteger(spec.budgetTokens) || spec.budgetTokens <= 0)
	) {
		throw new Error("budgetTokens must be a positive integer");
	}
}

/** Default worker argv: RPC mode, the routed model, no session reuse across tickets. */
export function defaultWorkerArgs(spec: SpawnSpec): string[] {
	return ["--mode", "rpc", "--no-session", "--model", spec.model ?? "vllm/vllm-sr/auto"];
}
