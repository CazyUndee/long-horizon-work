/**
 * Manager election.
 *
 * Any session may become a manager; exactly one may be the manager of a fleet root at a time.
 * The claim is a file with a pid, a session id and a timestamp, refreshed by the manager's watch
 * loop, so:
 *
 * - a second session is told who holds it instead of silently splitting the fleet;
 * - a crashed manager stops holding it after `STALE_MS` (or immediately, because the pid is
 *   gone), which is what lets a resumed session take over without a manual reset;
 * - taking over is explicit (`force`), never accidental.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireFileLock, releaseFileLock } from "./fileLock.ts";
import { pidAlive } from "./registry.ts";

export interface ManagerClaim {
	sessionId: string;
	pid: number;
	at: number;
	/** Where the canonical repo was when the claim was made, for diagnostics. */
	canonical?: string;
}

export const STALE_MS = 45_000;
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 2_000;

export function claimPath(root: string): string {
	return join(root, "manager.json");
}

/** Short cross-process critical section for manager.json mutations. */
function acquireElectionLock(root: string): string | null {
	return acquireFileLock(`${claimPath(root)}.lock`, { staleMs: LOCK_STALE_MS, waitMs: LOCK_WAIT_MS });
}

export function readClaim(root: string): ManagerClaim | null {
	try {
		const parsed = JSON.parse(readFileSync(claimPath(root), "utf8")) as Partial<ManagerClaim>;
		if (typeof parsed.sessionId !== "string" || typeof parsed.pid !== "number") return null;
		return { sessionId: parsed.sessionId, pid: parsed.pid, at: typeof parsed.at === "number" ? parsed.at : 0, canonical: parsed.canonical };
	} catch {
		return null;
	}
}

export function claimLive(claim: ManagerClaim | null, now = Date.now()): boolean {
	if (!claim) return false;
	if (now - claim.at > STALE_MS) return false;
	return pidAlive(claim.pid);
}

export function writeClaim(root: string, claim: ManagerClaim): void {
	mkdirSync(root, { recursive: true });
	const path = claimPath(root);
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, JSON.stringify(claim, null, 2));
	renameSync(temp, path);
}

export type ClaimResult =
	| { ok: true; claim: ManagerClaim; tookOver: boolean }
	| { ok: false; holder: ManagerClaim };

/**
 * Claim the manager role for a session. `force` takes over from a stale *or live* holder;
 * without it, a live holder is respected and returned so the caller can report who it is.
 */
export function claimManager(root: string, sessionId: string, options: { force?: boolean; canonical?: string } = {}): ClaimResult {
	const lock = acquireElectionLock(root);
	if (!lock) {
		const holder = readClaim(root);
		if (holder?.sessionId === sessionId) return { ok: true, claim: holder, tookOver: false };
		return { ok: false, holder: holder ?? { sessionId: "election-busy", pid: 0, at: 0 } };
	}
	try {
		const current = readClaim(root);
		const sameSession = current?.sessionId === sessionId;
		if (current && !sameSession && claimLive(current) && !options.force) {
			return { ok: false, holder: current };
		}
		const claim: ManagerClaim = { sessionId, pid: process.pid, at: Date.now(), canonical: options.canonical };
		writeClaim(root, claim);
		return { ok: true, claim, tookOver: Boolean(current && !sameSession) };
	} finally {
		releaseFileLock(lock);
	}
}

export function heartbeat(root: string, sessionId: string, canonical?: string): void {
	const lock = acquireElectionLock(root);
	if (!lock) return;
	try {
		const current = readClaim(root);
		if (current && current.sessionId !== sessionId) return; // Never stomp another manager.
		writeClaim(root, { sessionId, pid: process.pid, at: Date.now(), canonical: canonical ?? current?.canonical });
	} finally {
		releaseFileLock(lock);
	}
}

export function releaseManager(root: string, sessionId: string): void {
	const lock = acquireElectionLock(root);
	if (!lock) return;
	try {
		const current = readClaim(root);
		if (!current || current.sessionId !== sessionId) return;
		try {
			rmSync(claimPath(root), { force: true });
		} catch {
			// Already gone.
		}
	} finally {
		releaseFileLock(lock);
	}
}

/** True when this session is (still) the recorded manager of this root. */
export function isManager(root: string, sessionId: string): boolean {
	const current = readClaim(root);
	return current !== null && current.sessionId === sessionId && existsSync(claimPath(root));
}
