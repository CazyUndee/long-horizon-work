/**
 * Filesystem helpers that behave the same on Windows as on POSIX.
 *
 * The one that matters: `rm -rf` of a git worktree fails on Windows because git writes
 * read-only files, and `force: true` does not clear the read-only attribute. Every slot
 * teardown would fail intermittently with EPERM, so removal clears attributes and retries,
 * and it keeps going after the first failure instead of leaving a half-deleted tree.
 */

import { chmodSync, existsSync, lstatSync, readdirSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Clear the read-only bit on a tree so it can be deleted. */
export function makeWritable(path: string): void {
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(path);
	} catch {
		return;
	}
	try {
		if (stats.isSymbolicLink()) return;
		chmodSync(path, stats.isDirectory() ? 0o777 : 0o666);
	} catch {
		return;
	}
	if (!stats.isDirectory()) return;
	let entries: string[] = [];
	try {
		entries = readdirSync(path);
	} catch {
		return;
	}
	for (const entry of entries) makeWritable(join(path, entry));
}

export interface RmTreeOptions {
	/** Attempts before giving up. */
	attempts?: number;
	/** Base delay between attempts, multiplied by the attempt number. */
	delayMs?: number;
}

/**
 * Remove a directory tree. Retries after clearing read-only bits, because Windows also keeps
 * a handle open for a moment after a process that had it as its working directory exits.
 */
export async function rmTree(path: string, options: RmTreeOptions = {}): Promise<void> {
	const attempts = options.attempts ?? 6;
	const delayMs = options.delayMs ?? 120;
	for (let attempt = 1; attempt <= attempts; attempt += 1) {
		if (!existsSync(path)) return;
		try {
			rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
			if (!existsSync(path)) return;
		} catch (error) {
			if (attempt === attempts) throw error;
		}
		makeWritable(path);
		await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
	}
	// Last resort: remove what can be removed, then fail loudly with the path still present.
	rmSync(path, { recursive: true, force: true });
	if (existsSync(path)) throw new Error(`could not remove ${path}`);
}

/** Remove a file or directory link without following it. */
export function unlinkAny(path: string): void {
	try {
		unlinkSync(path);
		return;
	} catch {
		// A directory (or a Windows junction) needs rmdir.
	}
	try {
		rmdirSync(path);
	} catch {
		// Nothing there.
	}
}
