/**
 * Dependency base and slot projection.
 *
 * Slots outlive agents, so an install is paid once per slot *ever*, and only when the
 * lockfile actually changes. Each slot sees `<base>/node_modules` through a junction
 * (Windows) or a directory symlink (POSIX): instant, no extra disk, and the 500+ packages a
 * real app needs are already there.
 *
 * The hazard that makes this safe rather than hopeful: a junction is **not** copy-on-write.
 * A package that writes inside its own install directory mutates the base for every slot, so
 * `linkInto` refuses to link a slot whose lockfile differs from the base and reports which
 * slot needs a real install instead. Dep-changing work gets its own install, which is also
 * the risk tier that escalates to the full suite.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Lockfiles we understand, in the order they win when several exist. */
const LOCKFILES = ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb"] as const;

export interface DepsIdentity {
	/** Which lockfile was found (or null when the worktree has none). */
	lockfile: string | null;
	/** sha256 of the lockfile contents, empty when there is no lockfile. */
	hash: string;
}

export interface DepsState {
	identity: DepsIdentity;
	/** "linked" when node_modules is a junction into the base, "own" when the slot owns it. */
	mode: "linked" | "own" | "none";
	/** Junction target, for a linked slot. */
	target?: string;
}

const MARKER = ".fleet-deps.json";

export function readDepsIdentity(worktree: string): DepsIdentity {
	for (const lockfile of LOCKFILES) {
		const path = join(worktree, lockfile);
		if (!existsSync(path)) continue;
		const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);
		return { lockfile, hash };
	}
	return { lockfile: null, hash: "" };
}

export function baseMarkerPath(base: string): string {
	return join(base, MARKER);
}

/** The identity recorded when the base was installed. */
export function readBaseIdentity(base: string): DepsIdentity | null {
	try {
		const parsed = JSON.parse(readFileSync(baseMarkerPath(base), "utf8")) as Partial<DepsIdentity>;
		if (typeof parsed.lockfile !== "string" && parsed.lockfile !== null) return null;
		return { lockfile: parsed.lockfile ?? null, hash: String(parsed.hash ?? "") };
	} catch {
		return null;
	}
}

export function writeBaseIdentity(base: string, identity: DepsIdentity): void {
	mkdirSync(base, { recursive: true });
	writeFileSync(baseMarkerPath(base), JSON.stringify({ ...identity, at: Date.now() }, null, 2));
}

/** True when the base can serve a slot with this lockfile without a new install. */
export function baseServes(base: string, identity: DepsIdentity): boolean {
	const recorded = readBaseIdentity(base);
	if (!recorded) return false;
	if (recorded.hash !== identity.hash) return false;
	return existsSync(join(base, "node_modules"));
}

export interface LinkResult {
	linked: boolean;
	/** Why linking was declined; the caller then installs into the slot. */
	reason?: string;
}

/**
 * Point `slot/node_modules` at `base/node_modules`. Refuses rather than destroys: an existing
 * real directory is never replaced, because that directory may hold work in progress.
 */
export function linkInto(slot: string, base: string): LinkResult {
	const identity = readDepsIdentity(slot);
	if (!baseServes(base, identity)) {
		return { linked: false, reason: `base does not match ${identity.lockfile ?? "no lockfile"} (${identity.hash || "empty"})` };
	}
	const target = join(slot, "node_modules");
	let stats: ReturnType<typeof lstatSync> | undefined;
	try {
		stats = lstatSync(target);
	} catch {
		stats = undefined;
	}
	if (stats) {
		if (!isLink(target)) return { linked: false, reason: "slot already has its own node_modules" };
		unlinkSync(target);
	}
	try {
		symlinkSync(join(base, "node_modules"), target, process.platform === "win32" ? "junction" : "dir");
	} catch (error) {
		return { linked: false, reason: `link failed: ${error instanceof Error ? error.message : String(error)}` };
	}
	return { linked: true };
}

/** Remove only the link, never the base it points at. */
export function unlinkFrom(slot: string): void {
	const target = join(slot, "node_modules");
	try {
		const stats = lstatSync(target);
		if (stats.isSymbolicLink() || isJunction(target)) unlinkSync(target);
	} catch {
		// Nothing to unlink.
	}
}

export function readDepsState(slot: string, base: string): DepsState {
	const identity = readDepsIdentity(slot);
	const target = join(slot, "node_modules");
	if (!existsSync(target) && !isLink(target)) return { identity, mode: "none" };
	if (isLink(target)) return { identity, mode: "linked", target: join(base, "node_modules") };
	return { identity, mode: "own" };
}

/**
 * Is this path a link (POSIX symlink, Windows junction)? A junction is not reported as a
 * symlink by every Windows Node build, but `readlink` succeeds on both and fails on a real
 * directory, so that is the portable test.
 */
function isLink(path: string): boolean {
	try {
		if (lstatSync(path).isSymbolicLink()) return true;
	} catch {
		return false;
	}
	try {
		readlinkSync(path);
		return true;
	} catch {
		return false;
	}
}

export interface PrepareBaseOptions {
	base: string;
	identity: DepsIdentity;
	/** Bring the base worktree to the current canonical head (cheap, runs every time). */
	refresh: () => Promise<void> | void;
	/** Run the package manager install (expensive, runs only when the identity changes). */
	install: () => Promise<void> | void;
}

export interface PrepareBaseResult {
	installed: boolean;
	reason: string;
}

/**
 * Make the base able to serve slots with this identity, installing only when it must.
 * Refreshing the source is unconditional; installing is keyed by the lockfile hash.
 */
export async function prepareBase(options: PrepareBaseOptions): Promise<PrepareBaseResult> {
	mkdirSync(options.base, { recursive: true });
	await options.refresh();
	if (baseServes(options.base, options.identity)) {
		return { installed: false, reason: `base already serves ${options.identity.lockfile ?? "no lockfile"} (${options.identity.hash || "empty"})` };
	}
	const recorded = readBaseIdentity(options.base);
	await options.install();
	writeBaseIdentity(options.base, options.identity);
	return {
		installed: true,
		reason: recorded ? `lockfile moved ${recorded.hash || "empty"} -> ${options.identity.hash || "empty"}` : "first install",
	};
}

/** Delete a base install; used when the lockfile changed and nothing points at it any more. */
export function removeBase(base: string): void {
	rmSync(base, { recursive: true, force: true });
}
