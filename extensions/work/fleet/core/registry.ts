/**
 * Worker registry: the durable answer to "what is every agent doing".
 *
 * Two writers per worker, two files, no locks and no races:
 *
 *   workers/<id>/state.json   lifecycle, written by the manager (spawn, retarget, kill, exit code)
 *   workers/<id>/beat.json    liveness + progress, written by the worker itself
 *
 * Readers merge the pair. That split is what makes a crashed manager harmless (beats keep
 * arriving) and a crashed worker visible (its beat goes stale while its state still says
 * "running"). It also keeps the manager's view free of polling: it reads files and the RPC
 * event stream, and the numbers it needs are computed here rather than remembered by an LLM.
 *
 * `same` is the counter that replaces timeouts: a worker that reports the same digest N times
 * is stalled in the only sense that matters, and no timestamp arithmetic is required.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type WorkerState =
	| "starting"
	| "running"
	| "blocked"
	| "needs-decision"
	| "idle"
	| "done"
	| "killed"
	| "dead";

export interface WorkerRecord {
	id: string;
	ticket: string;
	state: WorkerState;
	/** Process id of the RPC child, when known. */
	pid?: number;
	branch: string;
	worktree: string;
	/** Model the router actually selected on the last turn. */
	model?: string;
	/** Decision class the router used (`fast`, `hard`, `code`, `agentic`, `guard`, ...). */
	decision?: string;
	startedAt: number;
	/** Why the manager killed it, or the exit code when it died on its own. */
	note?: string;
	exitCode?: number;
	/** Report counts so a monotonic counter is visible without reading history. */
	turns?: number;
	/** Per-worker budget in tokens; the manager kills when it is exceeded. */
	budgetTokens?: number;
}

export interface Beat {
	at: number;
	/** Short description of the current step. */
	progress?: string;
	/** Digest of `progress`; a repeat means nothing moved. */
	digest?: string;
	/** How many consecutive beats carried this digest. */
	same?: number;
	/** Last report the worker filed (state, summary, needs). */
	report?: { kind: string; summary: string; needs?: string; at: number };
	tokens?: number;
	cost?: number;
	contextPercent?: number | null;
}

export interface WorkerView extends WorkerRecord {
	beat: Beat | null;
	/** Milliseconds since the last beat, or null when there is none. */
	heartbeatAgeMs: number | null;
	/** True when the worker looks alive: fresh beat and no terminal state. */
	live: boolean;
	/** Consecutive identical digests; >= 3 is worth a steer. */
	same: number;
	stalled: boolean;
}

/** True when a pid exists. A hung process is live: liveness is not progress. */
export function pidAlive(pid: number | undefined): boolean {
	if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

const TERMINAL = new Set<WorkerState>(["done", "killed", "dead"]);
const LIVE_MS = 30_000;
const STALL_SAME = 3;

export function digestOf(text: string): string {
	return createHash("sha256").update(text.trim()).digest("hex").slice(0, 12);
}

function safeRead<T>(path: string): T | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return null;
	}
}

function atomicWrite(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(value, null, 2));
	renameSync(temp, path);
}

export class WorkerRegistry {
	readonly dir: string;

	constructor(root: string) {
		this.dir = join(root, "workers");
	}

	private workerDir(id: string): string {
		return join(this.dir, id.replace(/[^\w.-]+/g, "_"));
	}

	writeState(record: WorkerRecord): WorkerRecord {
		atomicWrite(join(this.workerDir(record.id), "state.json"), record);
		return record;
	}

	update(id: string, patch: Partial<WorkerRecord>): WorkerRecord | null {
		const current = this.state(id);
		if (!current) return null;
		return this.writeState({ ...current, ...patch, id: current.id });
	}

	state(id: string): WorkerRecord | null {
		return safeRead<WorkerRecord>(join(this.workerDir(id), "state.json"));
	}

	beat(id: string): Beat | null {
		return safeRead<Beat>(join(this.workerDir(id), "beat.json"));
	}

	/**
	 * Record liveness and progress. A progress update with the same digest increments `same`;
	 * pass `advance: false` for timer-only liveness beats so a long tool call does not look stalled.
	 */
	writeBeat(id: string, input: Omit<Beat, "at" | "digest" | "same"> & { at?: number; advance?: boolean }): Beat {
		const { at, advance, ...rest } = input;
		const previous = this.beat(id);
		const progress = rest.progress ?? previous?.progress ?? "";
		const digest = progress ? digestOf(progress) : (previous?.digest ?? "");
		const same = digest && previous?.digest === digest ? (advance === false ? (previous?.same ?? 1) : (previous?.same ?? 1) + 1) : 1;
		const beat: Beat = { ...rest, progress, digest, same, at: at ?? Date.now() };
		atomicWrite(join(this.workerDir(id), "beat.json"), beat);
		return beat;
	}

	ids(): string[] {
		if (!existsSync(this.dir)) return [];
		return readdirSync(this.dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	}

	/** Every worker, worst first: dead, blocked, stalled, running, done. */
	all(now = Date.now()): WorkerView[] {
		const views = this.ids()
			.map((dirId) => this.view(dirId, now))
			.filter((view): view is WorkerView => view !== null);
		return views.sort((a, b) => rank(a) - rank(b) || a.startedAt - b.startedAt);
	}

	private view(id: string, now: number): WorkerView | null {
		const state = this.state(id);
		if (!state) return null;
		const beat = this.beat(id);
		const heartbeatAgeMs = beat ? now - beat.at : null;
		const beatFresh = heartbeatAgeMs !== null && heartbeatAgeMs < LIVE_MS;
		// A pid is stronger evidence of life than a heartbeat: a worker that has not wired its
		// heartbeat yet still holds the slot it was given.
		const live = !TERMINAL.has(state.state) && (beatFresh || pidAlive(state.pid));
		const same = beat?.same ?? 0;
		return { ...state, beat, heartbeatAgeMs, live, same, stalled: live && same >= STALL_SAME };
	}

	view$(id: string, now = Date.now()): WorkerView | null {
		return this.view(id, now);
	}

	/** Workers that need a manager decision right now. */
	exceptions(now = Date.now()): WorkerView[] {
		return exceptionsOf(this.all(now));
	}
}

/** Filter an existing registry snapshot instead of scanning the worker files again. */
export function exceptionsOf(views: WorkerView[]): WorkerView[] {
	return views.filter(
		(view) => view.stalled || view.state === "blocked" || view.state === "needs-decision" || view.state === "dead",
	);
}

/** Stable notification identity: a growing stall counter must not re-alert every heartbeat. */
export function exceptionKey(view: WorkerView): string {
	return `${view.id}:${view.state}:${view.beat?.digest ?? ""}`;
}

function rank(view: WorkerView): number {
	if (view.state === "dead") return 0;
	if (view.state === "blocked" || view.state === "needs-decision") return 1;
	if (view.stalled) return 2;
	if (view.state === "running" || view.state === "starting") return 3;
	if (view.state === "idle") return 4;
	return 5;
}
