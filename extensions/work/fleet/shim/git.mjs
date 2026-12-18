#!/usr/bin/env node
/**
 * `git` PATH shim.
 *
 * The `tool_call` hook sees the agent's own tool calls. It does not see what a test runner,
 * an npm script, or a build tool does with `git` internally. This shim does: the fleet puts
 * its shim directory first on PATH for every worker, so a subprocess `git` is checked by the
 * same rules as a typed one.
 *
 * Fail closed, always. If the policy cannot be loaded, or the workspace is not configured,
 * the shim refuses instead of falling through to the real binary — a shim that silently
 * degrades is worse than no shim, because the fleet's safety story would then depend on a
 * broken import nobody noticed.
 *
 * Exit codes: 0 allowed (exec'd real git, its exit code is propagated), 126 refused.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REFUSED = 126;

function refuse(reason) {
	process.stderr.write(`fleet: git refused by policy: ${reason}\n`);
	process.exit(REFUSED);
}

const here = dirname(fileURLToPath(import.meta.url));
const workspace = process.env.FLEET_WORKSPACE;
if (!workspace) refuse("FLEET_WORKSPACE is not set (run git through the fleet, not by hand)");

let checkGitArgv;
try {
	({ checkGitArgv } = await import(pathToFileURL(join(here, "..", "core", "policy.ts")).href));
} catch (error) {
	refuse(`policy unavailable (${error instanceof Error ? error.message : String(error)})`);
}

const argv = process.argv.slice(2);
// `git --version`, `git help`, and completion are safe by construction and are used by tooling.
if (argv.length === 0 || ["--version", "version", "help", "--help", "-h", "---help"].includes(argv[0])) {
	execReal(argv);
} else {
	const decision = checkGitArgv({ workspace }, argv).decision;
	if (!decision.allow) refuse(`${decision.rule}: ${decision.reason}`);
	execReal(argv);
}

function execReal(args) {
	const real = findRealGit();
	if (!real) refuse("real git binary not found (set FLEET_REAL_GIT)");
	// A node script as the "real" git keeps the shim testable and lets a future wrapper stay in JS.
	const scripted = [".js", ".mjs", ".cjs"].includes(extname(real).toLowerCase());
	const result = scripted
		? spawnSync(process.execPath, [real, ...args], { stdio: "inherit", env: process.env })
		: spawnSync(real, args, { stdio: "inherit", env: process.env });
	if (result.error) {
		process.stderr.write(`fleet: failed to run ${real}: ${result.error.message}\n`);
		process.exit(1);
	}
	process.exit(result.status ?? 1);
}

/** Find git outside this shim directory, so the shim cannot call itself. */
function findRealGit() {
	const override = process.env.FLEET_REAL_GIT;
	if (override && existsSync(override)) return override;
	const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
	// Never resolve to a wrapper that would call this script again.
	const shimDirs = new Set([here.toLowerCase(), (process.env.FLEET_SHIM_DIR ?? "").toLowerCase()].filter(Boolean));
	const candidates = [];
	for (const entry of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
		const dir = entry.trim();
		if (!dir || shimDirs.has(dir.toLowerCase())) continue;
		for (const ext of exts) {
			candidates.push(join(dir, `git${ext.toLowerCase()}`), join(dir, `git${ext.toUpperCase()}`));
		}
	}
	return candidates.find((candidate) => existsSync(candidate));
}
