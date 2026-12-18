/**
 * Submit requests: a worker's way of asking the coordinator to seal its work.
 *
 * The file is trivial, and the semantics are not: a request that cannot be parsed must be
 * **kept**, not deleted. Deleting it is how work disappears — the coordinator sees a bad read,
 * discards the message, and the worker believes it submitted. The file is written atomically by
 * the worker (temp + rename), so an unreadable file means a crashed writer, not a race, and the
 * next tick should try again.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { acquireFileLock, releaseFileLock } from "./fileLock.ts";

export interface SubmitRequest {
	summary: string;
	at: number;
}

export const SUBMIT_REQUEST_FILE = "submit-request.json";
export const MAX_SUBMIT_REQUEST_BYTES = 64 * 1024;

export function submitRequestPath(workersDir: string, agentId: string): string {
	return `${workersDir}/${agentId}/${SUBMIT_REQUEST_FILE}`;
}

/** Write a request so a reader can never observe a partial file. */
export function writeSubmitRequest(path: string, request: SubmitRequest): void {
	if (request.summary.length > MAX_SUBMIT_REQUEST_BYTES) {
		throw new Error(`submit request too large (max ${MAX_SUBMIT_REQUEST_BYTES} bytes); keep the summary concise`);
	}
	const encoded = JSON.stringify(request);
	if (Buffer.byteLength(encoded, "utf8") > MAX_SUBMIT_REQUEST_BYTES) {
		throw new Error(`submit request too large (max ${MAX_SUBMIT_REQUEST_BYTES} bytes); keep the summary concise`);
	}
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, encoded);
	renameSync(temp, path);
}

export type TakeResult =
	| { kind: "none" }
	| { kind: "taken"; request: SubmitRequest }
	| { kind: "unreadable"; error: string };

/**
 * Read and consume a request. Only a successfully parsed request is removed; anything else is
 * left in place so the next tick can retry (and so an operator can look at it).
 *
 * A sibling lock file makes check/read/remove atomic across coordinator processes. The request
 * itself stays at its original path until a valid read succeeds, so a crash never hides it.
 */
export function takeSubmitRequest(path: string): TakeResult {
	const lock = acquireFileLock(`${path}.lock`);
	if (!lock) return { kind: "none" };
	try {
		if (!existsSync(path)) return { kind: "none" };
		let stats: ReturnType<typeof statSync>;
		try {
			stats = statSync(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
			return { kind: "unreadable", error: error instanceof Error ? error.message : String(error) };
		}
		if (stats.size > MAX_SUBMIT_REQUEST_BYTES) {
			return { kind: "unreadable", error: `submit request is ${stats.size} bytes (max ${MAX_SUBMIT_REQUEST_BYTES})` };
		}
		let parsed: Partial<SubmitRequest>;
		try {
			parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SubmitRequest>;
		} catch (error) {
			return { kind: "unreadable", error: error instanceof Error ? error.message : String(error) };
		}
		const request: SubmitRequest = {
			summary: typeof parsed.summary === "string" ? parsed.summary : "(no summary)",
			at: typeof parsed.at === "number" ? parsed.at : Date.now(),
		};
		try {
			rmSync(path);
		} catch {
			// Already gone: external cleanup won the race.
		}
		return { kind: "taken", request };
	} finally {
		releaseFileLock(lock);
	}
}
