/**
 * Install the `git` shim for workers.
 *
 * The shim directory goes first on a worker's PATH. Wrappers are two lines and forward to the
 * installed `src/shim/git.mjs` *in place* — the script is not copied, so there is one copy of
 * the policy check on disk and nothing to drift.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface ShimInstall {
	/** Directory to put on PATH; created when missing. */
	dir: string;
	/** Absolute path of the installed `git.mjs` the wrapper forwards to. */
	shimScript: string;
}

/** Absolute path of the bundled shim script, resolved from this module. */
export function shimScriptPath(): string {
	return join(dirname(fileURLToPath(import.meta.url)), "..", "shim", "git.mjs");
}

export function installShim(options: { dir: string; shimScript?: string }): ShimInstall {
	const shimScript = options.shimScript ?? shimScriptPath();
	mkdirSync(options.dir, { recursive: true });
	if (process.platform === "win32") {
		writeFileSync(
			join(options.dir, "git.cmd"),
			`@echo off\r\nset FLEET_SHIM_DIR=${options.dir}\r\nnode "${shimScript}" %*\r\nexit /b %ERRORLEVEL%\r\n`,
		);
	} else {
		const file = join(options.dir, "git");
		writeFileSync(file, `#!/bin/sh\nFLEET_SHIM_DIR="${options.dir}" exec node "${shimScript}" "$@"\n`);
		chmodSync(file, 0o755);
	}
	return { dir: options.dir, shimScript };
}

/** The PATH value a worker should receive: shim first, then the inherited PATH. */
export function pathWithShim(dir: string, base = process.env.PATH ?? ""): string {
	const separator = process.platform === "win32" ? ";" : ":";
	return `${dir}${separator}${base}`;
}
