/**
 * Low-level git execution.
 *
 * Every call is `execFile` with an explicit argument vector: no shell, so a path from a
 * ticket or a patch message can never become a command. `GIT_TERMINAL_PROMPT=0` keeps a
 * missing credential from hanging a worker for an hour, and the hooks path is cleared so a
 * repository hook cannot run arbitrary code inside the coordinator.
 */

import { execFile } from "node:child_process";

export interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface GitOptions {
	/** Repository to operate on (`--git-dir`), used for bare canonical repos. */
	gitDir?: string;
	/** Working tree for commands that need one. */
	cwd?: string;
	/** Passed through as `-c key=value`. */
	config?: Record<string, string>;
	/** Empty directory that replaces core.hooksPath, so no repo hook runs. */
	hooksPath?: string;
	timeoutMs?: number;
	input?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;

export async function git(args: string[], options: GitOptions = {}): Promise<GitResult> {
	const argv: string[] = [];
	if (options.gitDir) argv.push(`--git-dir=${options.gitDir}`);
	if (options.hooksPath) argv.push("-c", `core.hooksPath=${options.hooksPath}`);
	for (const [key, value] of Object.entries(options.config ?? {})) argv.push("-c", `${key}=${value}`);
	argv.push(...args);

	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_CONFIG_NOSYSTEM: "1",
	};
	delete env.GIT_DIR;
	delete env.GIT_WORK_TREE;
	delete env.GIT_INDEX_FILE;

	return await new Promise<GitResult>((resolve) => {
		const child = execFile(
			"git",
			argv,
			{
				cwd: options.cwd,
				env,
				timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
				maxBuffer: 32 * 1024 * 1024,
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
				resolve({ code, stdout: String(stdout), stderr: String(stderr) });
			},
		);
		if (options.input !== undefined) {
			child.stdin?.end(options.input);
		} else {
			child.stdin?.end();
		}
	});
}


/** Throw with git's own stderr attached; a bare exit code is useless in a journal. */
export async function gitOrThrow(args: string[], options: GitOptions = {}): Promise<string> {
	const result = await git(args, options);
	if (result.code !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
	}
	return result.stdout;
}
