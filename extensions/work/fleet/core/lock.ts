/**
 * Fleet-scoped file locks.
 *
 * One merger at a time, one worktree allocation at a time. The lock is a file created with
 * `wx`, so acquisition is atomic on every platform we run on; a stale lock (holder crashed,
 * or a pid that no longer exists) is stolen after `staleMs`.
 *
 * Locks are for *coordinator* steps that must not interleave. They are never used to protect
 * agent work: an agent that dies holding a lock would freeze the fleet, which is why every
 * coordinating step is also written to be safe to re-run.
 */

import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface LockOptions {
	/** Steal the lock when the holder is older than this. */
	staleMs?: number;
	/** How long to wait for the lock before giving up. */
	waitMs?: number;
	/** Poll interval. */
	pollMs?: number;
}

const DEFAULTS: Required<LockOptions> = { staleMs: 60_000, waitMs: 30_000, pollMs: 25 };

function alive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM means the process exists but belongs to someone else.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export class FleetLock {
	readonly path: string;
	private held = false;

	constructor(path: string) {
		this.path = path;
	}

	private tryAcquire(staleMs: number): boolean {
		mkdirSync(dirname(this.path), { recursive: true });
		try {
			const fd = openSync(this.path, "wx");
			try {
				writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
			} finally {
				closeSync(fd);
			}
			this.held = true;
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		// Held by someone: steal it only when the holder is provably gone.
		try {
			const age = Date.now() - statSync(this.path).mtimeMs;
			let holder = 0;
			try {
				holder = Number((JSON.parse(readFileSync(this.path, "utf8")) as { pid?: number }).pid ?? 0);
			} catch {
				holder = 0;
			}
			if (age > staleMs || !alive(holder)) {
				unlinkSync(this.path);
				return this.tryAcquire(staleMs);
			}
		} catch {
			// The holder released between our create attempt and this stat: retry.
			return this.tryAcquire(staleMs);
		}
		return false;
	}

	/** Run `work` while holding the lock, releasing it even when `work` throws. */
	async run<T>(work: () => Promise<T> | T, options: LockOptions = {}): Promise<T> {
		const { staleMs, waitMs, pollMs } = { ...DEFAULTS, ...options };
		const deadline = Date.now() + waitMs;
		while (!this.tryAcquire(staleMs)) {
			if (Date.now() > deadline) {
				throw new Error(`timed out after ${waitMs}ms waiting for lock ${this.path}`);
			}
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
		try {
			return await work();
		} finally {
			this.release();
		}
	}

	release(): void {
		if (!this.held) return;
		this.held = false;
		try {
			unlinkSync(this.path);
		} catch {
			// Already gone: another process stole a lock we considered ours.
		}
	}
}
