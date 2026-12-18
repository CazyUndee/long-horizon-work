/**
 * Tier-0 checks: the deterministic, cheap gates that run before a reviewer looks at anything.
 *
 * These are commands, not opinions. A reviewer may not approve around a failing typecheck,
 * which is why they are recorded as evidence on the patch rather than as a claim in a verdict.
 *
 * Every command runs with the worktree as cwd, a timeout, and no shell: a project profile
 * supplies argv arrays, so a ticket title can never become part of a command line. Output is
 * truncated to the tail, because the useful part of a failing test is at the end and a
 * journal entry is not a log file.
 */

import { spawn } from "node:child_process";

export interface ProjectProfile {
	/** argv for each check; omit to skip it. */
	typecheck?: string[];
	lint?: string[];
	/** Extra checks (test selection, schema validation) run in the same tier. */
	extra?: Array<{ name: string; argv: string[] }>;
	/** Per-command timeout. */
	timeoutMs?: number;
}

export interface CheckResult {
	name: string;
	ok: boolean;
	ms: number;
	output: string;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const TAIL_CHARS = 2_000;

function tail(text: string, chars = TAIL_CHARS): string {
	const trimmed = text.trim();
	return trimmed.length <= chars ? trimmed : `…${trimmed.slice(trimmed.length - chars)}`;
}

export async function runCommand(
	argv: string[],
	options: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<CheckResult> {
	const [program, ...args] = argv;
	const started = Date.now();
	if (!program) return { name: argv.join(" "), ok: false, ms: 0, output: "empty command" };
	return await new Promise<CheckResult>((resolve) => {
		const child = spawn(program, args, {
			cwd: options.cwd,
			env: { ...process.env, ...options.env, CI: "1" },
			shell: false,
			windowsHide: true,
		});
		let output = "";
		let outputTruncated = false;
		const appendOutput = (chunk: Buffer) => {
			// Keep only enough characters for tail() to produce its usual 2,000-character
			// suffix plus the ellipsis. Concatenating the whole stream made a noisy test
			// command allocate its entire output in the long-lived manager process.
			const text = chunk.toString();
			const combined = text.length > TAIL_CHARS ? text : output + text;
			if (combined.length > TAIL_CHARS) {
				output = combined.slice(-(TAIL_CHARS + 1));
				outputTruncated = true;
			} else {
				output = combined;
			}
		};
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill();
			resolve({ name: argv.join(" "), ok: false, ms: Date.now() - started, output: `timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms` });
		}, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		child.stdout.on("data", (chunk: Buffer) => appendOutput(chunk));
		child.stderr.on("data", (chunk: Buffer) => appendOutput(chunk));
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve({ name: argv.join(" "), ok: false, ms: Date.now() - started, output: `spawn failed: ${error.message}` });
		});
		child.on("exit", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const resultOutput = tail(output);
			resolve({
				name: argv.join(" "),
				ok: code === 0,
				ms: Date.now() - started,
				output: outputTruncated && !resultOutput.startsWith("…") ? `…${resultOutput}` : resultOutput,
			});
		});
	});
}

export interface Tier0Input {
	/** Worktree containing the agent's branch. */
	worktree: string;
	profile: ProjectProfile;
	/** Dry-run merge result computed by the coordinator (git, not a command). */
	merge: { clean: boolean; conflicts: string[]; message: string };
	/** Files the patch touches, so a profile can run a targeted subset. */
	files: string[];
}

export interface Tier0Result {
	ok: boolean;
	results: CheckResult[];
}

/** Run every deterministic gate that applies. A merge conflict is itself a failed check. */
export async function runTier0(input: Tier0Input): Promise<Tier0Result> {
	const results: CheckResult[] = [
		{
			name: "merge dry-run",
			ok: input.merge.clean,
			ms: 0,
			output: input.merge.clean ? "clean" : `conflicts: ${input.merge.conflicts.join(", ") || input.merge.message}`,
		},
	];

	const commands: Array<{ name: string; argv: string[] }> = [];
	if (input.profile.typecheck) commands.push({ name: "typecheck", argv: input.profile.typecheck });
	if (input.profile.lint) commands.push({ name: "lint", argv: input.profile.lint });
	for (const extra of input.profile.extra ?? []) commands.push(extra);

	for (const command of commands) {
		const result = await runCommand(command.argv, { cwd: input.worktree, timeoutMs: input.profile.timeoutMs });
		results.push({ ...result, name: command.name });
	}

	return { ok: results.every((result) => result.ok), results };
}
