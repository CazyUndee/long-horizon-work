/**
 * Small cross-process file lock used for coordinator critical sections.
 *
 * Lock content is written to a temp file first and published with an atomic hard link, so a
 * competitor can never observe an empty lock and mistake it for a crashed holder. Dead-pid or
 * over-age locks are recovered automatically.
 */

import { linkSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pidAlive } from "./registry.ts";

export interface FileLockOptions {
	/** A lock held by a dead pid, or older than this, may be stolen. */
	staleMs?: number;
	/** How long to wait for contention before returning null. Zero allows one stale-recovery retry. */
	waitMs?: number;
	/** Poll interval while waiting. */
	pollMs?: number;
}

const DEFAULTS: Required<FileLockOptions> = { staleMs: 60_000, waitMs: 0, pollMs: 10 };

export function acquireFileLock(lock: string, options: FileLockOptions = {}): string | null {
	const { staleMs, waitMs, pollMs } = { ...DEFAULTS, ...options };
	mkdirSync(dirname(lock), { recursive: true });
	const deadline = Date.now() + waitMs;
	let staleRetries = 0;
	for (;;) {
		const temp = `${lock}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
		try {
			writeFileSync(temp, JSON.stringify({ pid: process.pid, at: Date.now() }), { mode: 0o600 });
			linkSync(temp, lock);
			return lock;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
			if (lockIsStale(lock, staleMs)) {
				try {
					unlinkSync(lock);
				} catch {
					// Another process recovered it first.
				}
				if (waitMs === 0) {
					staleRetries += 1;
					if (staleRetries > 1) return null;
				} else if (Date.now() >= deadline) {
					return null;
				}
				continue;
			}
		} finally {
			try {
				unlinkSync(temp);
			} catch {
				// Temp was never created or is already gone.
			}
		}
		if (Date.now() >= deadline) return null;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
	}
}

export function releaseFileLock(lock: string): void {
	try {
		rmSync(lock, { force: true });
	} catch {
		// Best-effort unlock; a stale lock is recovered by the next claimant.
	}
}

function lockIsStale(lock: string, staleMs: number): boolean {
	try {
		const parsed = JSON.parse(readFileSync(lock, "utf8")) as { pid?: number; at?: number };
		if (typeof parsed.pid !== "number" || !pidAlive(parsed.pid)) return true;
		const at = typeof parsed.at === "number" ? parsed.at : statSync(lock).mtimeMs;
		return Date.now() - at > staleMs;
	} catch {
		// A malformed lock may still be in flight from an older writer; only expire it by age.
		try {
			return Date.now() - statSync(lock).mtimeMs > staleMs;
		} catch {
			return true;
		}
	}
}
