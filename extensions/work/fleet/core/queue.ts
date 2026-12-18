/**
 * Patch queue.
 *
 * A patch is the unit of work: one agent branch, one diff, one verdict, one checkpoint. Its
 * state is a state machine, not a boolean, because "merged" and "validated" are different
 * promises and conflating them is how a merged-but-unvalidated patch hides:
 *
 *     submitted → checks → review → approved → merged → validated
 *                  ↓        ↓         ↓         ↓
 *               rejected  rejected  blocked   incident
 *
 * Only the coordinator moves a patch; the writer (an agent) can only create one. Each
 * transition is appended to the journal, so the answer to "why is this merged" is a record,
 * not a reconstruction.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Journal, type JournalEvent } from "./journal.ts";

export type PatchState =
	| "submitted"
	| "checks"
	| "review"
	| "approved"
	| "merged"
	| "validated"
	| "rejected"
	| "conflict"
	| "incident";

export interface CheckEvidence {
	name: string;
	ok: boolean;
	ms: number;
	/** Last lines of output, truncated: enough to act on, small enough for a journal. */
	output: string;
}

export interface Verdict {
	verdict: "approve" | "reject" | "needs-tests";
	risk: "low" | "high";
	/** Tests the reviewer actually ran, with results. */
	testsRun: Array<{ name: string; ok: boolean; ms?: number }>;
	reasons: Array<{ file?: string; line?: number; claim: string }>;
	scope: { inTicket: string[]; outsideTicket: string[] };
	/** Who judged, and on which model — review is not anonymous. */
	reviewer: string;
	model?: string;
	at: number;
}

export interface PatchRecord {
	id: string;
	ticket: string;
	agent: string;
	branch: string;
	/** Commit the branch was cut from. */
	base: string;
	/** Tip commit of the branch at submit time. */
	commit: string;
	files: string[];
	diffstat: string;
	state: PatchState;
	createdAt: number;
	updatedAt: number;
	checks?: CheckEvidence[];
	verdict?: Verdict;
	checkpoint?: string;
	mergedAt?: number;
	validatedAt?: number;
	note?: string;
}

export interface QueueOptions {
	root: string;
	journal: Journal;
}

export class PatchQueue {
	readonly dir: string;
	private readonly journal: Journal;
	/** Parsed records keyed by one directory metadata stamp; all writers replace files atomically. */
	private readonly cache = new Map<string, PatchRecord>();
	private cacheStamp: string | null = null;

	constructor(options: QueueOptions) {
		this.dir = join(options.root, "queue");
		this.journal = options.journal;
	}

	private path(id: string): string {
		return join(this.dir, `${id.replace(/[^\w.-]+/g, "_")}.json`);
	}

	save(patch: PatchRecord): PatchRecord {
		mkdirSync(this.dir, { recursive: true });
		const temp = `${this.path(patch.id)}.${process.pid}.tmp`;
		writeFileSync(temp, JSON.stringify(patch, null, 2));
		renameSync(temp, this.path(patch.id));
		// Invalidate; the next list() reloads one coherent snapshot from disk.
		this.cache.clear();
		this.cacheStamp = null;
		return patch;
	}

	get(id: string): PatchRecord | null {
		try {
			return JSON.parse(readFileSync(this.path(id), "utf8")) as PatchRecord;
		} catch {
			return null;
		}
	}

	private directoryStamp(): string | null {
		try {
			const stats = statSync(this.dir, { bigint: true });
			return `${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
		} catch {
			return null;
		}
	}

	private ensureCache(): void {
		const stamp = this.directoryStamp();
		if (stamp !== null && stamp === this.cacheStamp) return;
		this.cache.clear();
		this.cacheStamp = stamp;
		if (stamp === null) return;
		let entries: string[];
		try {
			entries = readdirSync(this.dir).filter((name) => name.endsWith(".json"));
		} catch {
			return;
		}
		for (const name of entries) {
			try {
				this.cache.set(name, JSON.parse(readFileSync(join(this.dir, name), "utf8")) as PatchRecord);
			} catch {
				// Concurrent removal or a partially visible file: omit it; directory stamp will retry.
			}
		}
	}

	list(filter: { state?: PatchState | PatchState[] } = {}): PatchRecord[] {
		this.ensureCache();
		const states = filter.state === undefined ? undefined : Array.isArray(filter.state) ? filter.state : [filter.state];
		return [...this.cache.values()]
			.filter((patch) => states === undefined || states.includes(patch.state))
			.sort((a, b) => a.createdAt - b.createdAt);
	}

	/** Create a patch. A resubmit of the same ticket from the same agent replaces the pending one. */
	submit(input: Omit<PatchRecord, "state" | "createdAt" | "updatedAt">): PatchRecord {
		const now = Date.now();
		const existing = this.get(input.id);
		const patch: PatchRecord = {
			...input,
			state: "submitted",
			createdAt: existing?.createdAt ?? now,
			updatedAt: now,
		};
		this.save(patch);
		this.record(patch, "submitted", `${patch.files.length} files`);
		return patch;
	}

	/** Move a patch to a new state. Illegal transitions are refused loudly rather than coerced. */
	transition(id: string, state: PatchState, patch: Partial<PatchRecord> = {}, note = ""): PatchRecord {
		const current = this.get(id);
		if (!current) throw new Error(`no such patch: ${id}`);
		if (!allowed(current.state, state)) {
			throw new Error(`patch ${id} cannot move ${current.state} → ${state}`);
		}
		const next: PatchRecord = {
			...current,
			...patch,
			state,
			updatedAt: Date.now(),
			note: note || patch.note || current.note,
		};
		if (state === "merged" && next.mergedAt === undefined) next.mergedAt = next.updatedAt;
		if (state === "validated" && next.validatedAt === undefined) next.validatedAt = next.updatedAt;
		this.save(next);
		this.record(next, state, note);
		return next;
	}

	private record(patch: PatchRecord, state: PatchState, note: string): void {
		this.journal.append({
			t: "note",
			from: "coordinator",
			subject: `patch ${patch.id} ${state}`,
			body: note || undefined,
			data: {
				kind: "patch",
				patch: patch.id,
				ticket: patch.ticket,
				agent: patch.agent,
				state,
				checkpoint: patch.checkpoint,
				verdict: patch.verdict?.verdict,
				files: patch.files,
			},
		});
	}

	/** Patches that are merged but not yet covered by a passing suite batch. */
	unvalidated(): PatchRecord[] {
		return this.list({ state: ["merged"] });
	}

	/** Journal history for one patch, newest last. */
	history(id: string): JournalEvent[] {
		return this.journal.read({ kinds: ["note"] }).filter((event) => {
			const data = event.data as { kind?: string; patch?: string } | undefined;
			return data?.kind === "patch" && data.patch === id;
		});
	}
}

const TRANSITIONS: Record<PatchState, PatchState[]> = {
	submitted: ["checks", "rejected"],
	checks: ["review", "rejected", "conflict"],
	review: ["approved", "rejected", "conflict"],
	approved: ["merged", "conflict", "rejected"],
	merged: ["validated", "incident"],
	validated: ["incident"],
	rejected: ["submitted"],
	conflict: ["review", "rejected"],
	incident: ["merged"],
};

function allowed(from: PatchState, to: PatchState): boolean {
	return TRANSITIONS[from]?.includes(to) ?? false;
}
