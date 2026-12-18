/**
 * Mechanical policy for agent tool calls.
 *
 * Two rules, and nothing else:
 *
 *   1. Every path an agent touches must resolve inside its workspace (reads may also reach
 *      explicitly allowed roots). Absolute paths and `~` are rejected, not normalised: a
 *      relative path is the only way to say "here", so the failure is legible.
 *   2. `git` may not change shared state. Every mutating subcommand that can move refs,
 *      rewrite history, or reach another checkout is refused, and so is `-C` /
 *      `--git-dir` / `--work-tree` pointing outside the workspace.
 *
 * One implementation serves both callers: the extension's `tool_call` hook (the agent's own
 * tools) and the `git` shim placed first on PATH (subprocesses a hook cannot see). A rule
 * that exists in two copies drifts; a rule that exists in one cannot.
 *
 * Not a sandbox: an interpreter invoked in a novel way is still an interpreter. `checkCommand`
 * therefore treats opaque execution (`node -e`, `sh -c`, `python -c`, `eval`, `xargs`, pipe to
 * a shell) as its own violation class instead of pretending to parse it.
 */

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface PolicyConfig {
	/** The agent's workspace; the only writable subtree. */
	workspace: string;
	/** Extra read-only roots (e.g. the canonical object database for inspection). */
	readRoots?: string[];
}

export interface Allow {
	allow: true;
}

export interface Deny {
	allow: false;
	rule: string;
	reason: string;
}

export type Decision = Allow | Deny;

const allow: Allow = { allow: true };
const deny = (rule: string, reason: string): Deny => ({ allow: false, rule, reason });

/**
 * Canonicalise a path even when it does not exist yet, and even when an ancestor is a
 * symlink or a Windows 8.3 short name (mkdtemp returns one, so this is not hypothetical):
 * resolve the deepest existing ancestor, then re-append the missing tail.
 */
function canonical(path: string): string {
	const absolute = resolve(path);
	const missing: string[] = [];
	let existing = absolute;
	for (;;) {
		if (existsSync(existing)) {
			let base = existing;
			try {
				base = realpathSync.native(existing);
			} catch {
				// Keep the unresolved path when the lookup fails on a permission error.
			}
			return missing.length === 0 ? base : join(base, ...missing);
		}
		const parent = dirname(existing);
		if (parent === existing) return absolute;
		missing.unshift(basename(existing));
		existing = parent;
	}
}

function isInside(root: string, candidate: string): boolean {
	const rel = relative(canonical(root), candidate);
	if (rel === "") return true;
	if (isAbsolute(rel)) return false;
	return rel !== ".." && !rel.startsWith(`..${sep}`);
}

/**
 * Resolve a relative path the way a filesystem does: descend component by component, following
 * a symlink as soon as one is met, and apply `..` to the *resolved* parent.
 *
 * Lexical normalisation (path.resolve) is not equivalent and is a real bypass: with
 * `linked-outside` pointing at the canonical clone, `linked-outside/../canonical/secret`
 * collapses to a path inside the workspace, while the kernel walks out of it.
 */
function resolveFollowingLinks(base: string, value: string): string {
	let current = canonical(base);
	for (const segment of value.split(/[\\/]+/)) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			current = dirname(current);
			continue;
		}
		current = join(current, segment);
		if (existsSync(current)) current = canonical(current);
	}
	return current;
}

/** Why a path is refused, or undefined when it is inside the workspace (or a read root). */
export function pathViolation(config: PolicyConfig, candidate: string, mode: "read" | "write"): Deny | undefined {
	const value = candidate.trim();
	if (value === "") return undefined;
	if (value.startsWith("~")) {
		return deny("absolute-path", `"${value}" reaches outside the workspace; use a path inside it`);
	}
	if (isAbsolute(value) || /^[a-zA-Z]:/.test(value)) {
		return deny("absolute-path", `"${value}" is absolute; use a path inside the workspace`);
	}
	const target = resolveFollowingLinks(config.workspace, value);
	if (isInside(config.workspace, target)) return undefined;
	if (mode === "read" && (config.readRoots ?? []).some((root) => isInside(root, target))) return undefined;
	return deny("outside-workspace", `"${value}" resolves outside the workspace`);
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** Subcommands that only read. Everything not listed here is refused by default. */
const GIT_READ_ONLY = new Set(["status", "log", "diff", "show", "blame", "describe", "rev-parse", "ls-files", "grep", "shortlog"]);

/** Global git flags that cannot redirect the repository or launch helpers. */
const GIT_GLOBAL_SAFE = new Set([
	"--no-pager",
	"--no-replace-objects",
	"--no-optional-locks",
	"--literal-pathspecs",
	"--glob-pathspecs",
	"--noglob-pathspecs",
	"--icase-pathspecs",
	"--bare",
	"--version",
	"-v",
	"--help",
	"-h",
]);

/** Subcommands refused even when they look local, with the reason a submit tool exists. */
const GIT_FORBIDDEN: Record<string, string> = {
	push: "pushes are the coordinator's step; use work_submit",
	merge: "merges happen in the coordinator; use work_submit",
	rebase: "rebasing shared state is the coordinator's step; use work_sync",
	"update-ref": "moving refs is the coordinator's step",
	"symbolic-ref": "moving refs is the coordinator's step",
	worktree: "worktrees are allocated by the manager",
	checkout: "switching trees would leave your workspace; use read tools or work_sync",
	switch: "switching trees would leave your workspace; use read tools or work_sync",
	branch: "creating, moving or deleting branches can rewrite shared refs; inspect with git status or rev-parse",
	tag: "tags mark shared checkpoints; they are coordinator-owned",
	stash: "stash writes shared refs; commit work to your agent branch instead",
	apply: "applying patches can write outside the worktree; use the edit tools directly",
	restore: "restoring files rewrites your workspace; use the edit tools",
	reset: "resetting discards work; use work_sync",
	clean: "cleaning deletes untracked work",
	"filter-branch": "history rewriting is never an agent step",
	"filter-repo": "history rewriting is never an agent step",
	config: "changing git config edits shared state",
	clone: "cloning is repository setup, not agent work",
	remote: "remotes are repository setup",
	init: "repository setup is not agent work",
	gc: "garbage collection touches the shared object database",
	repack: "repacking touches the shared object database",
	prune: "pruning touches the shared object database",
	submodule: "submodules reach outside the workspace",
	"fast-import": "history import bypasses every other rule",
	am: "applying mail patches bypasses submit",
	cherry: "cherry-pick moves refs",
	"cherry-pick": "cherry-pick moves refs",
	revert: "reverting rewrites your workspace",
};

export interface GitCheck {
	decision: Decision;
	/** The subcommand, when one was found. */
	sub?: string;
}

/**
 * Validate a `git` argument vector (argv[0] is the subcommand, options already split).
 * Used by the tool hook and by the PATH shim, so both refuse the same things.
 */
export function checkGitArgv(config: PolicyConfig, argv: string[]): GitCheck {
	let index = 0;
	// Global options that redirect the repository before any subcommand appears.
	while (index < argv.length) {
		const token = argv[index] ?? "";
		const takeValue = (inlineValue: string | undefined, name: string): Decision | undefined => {
			const value = inlineValue ?? argv[index + 1];
			if (value === undefined) return deny("git-arg", `${name} needs a value`);
			if (inlineValue === undefined) index += 1;
			const violation = pathViolation(
				{ ...config, readRoots: [...(config.readRoots ?? []), `${config.workspace}/.git`] },
				value,
				"read",
			);
			return violation ?? undefined;
		};
		if (token === "-C") {
			const decision = takeValue(undefined, "-C");
			if (decision) return { decision, sub: undefined };
			index += 1;
			continue;
		}
		if (token.startsWith("--git-dir=") || token.startsWith("--work-tree=")) {
			const decision = takeValue(token.slice(token.indexOf("=") + 1), token.slice(0, token.indexOf("=")));
			if (decision) return { decision, sub: undefined };
			index += 1;
			continue;
		}
		if (token === "--git-dir" || token === "--work-tree") {
			const decision = takeValue(undefined, token);
			if (decision) return { decision, sub: undefined };
			index += 1;
			continue;
		}
		if (
			token.startsWith("-c") ||
			token.startsWith("--config-env") ||
			token.startsWith("--namespace") ||
			token.startsWith("--exec-path")
		) {
			return {
				decision: deny("git-arg", `${token} can override configuration or launch external git helpers`),
				sub: undefined,
			};
		}
		if (token.startsWith("-")) {
			if (!GIT_GLOBAL_SAFE.has(token)) {
				return { decision: deny("git-arg", `${token} is not an allowed global git option`), sub: undefined };
			}
			index += 1;
			continue;
		}
		break;
	}
	const sub = argv[index];
	if (sub === undefined) return { decision: allow, sub: undefined };
	if (GIT_FORBIDDEN[sub]) return { decision: deny("git-forbidden", GIT_FORBIDDEN[sub]), sub };
	const hasOption = (option: string, name: string): boolean => option === name || option.startsWith(`${name}=`);
	for (const option of argv.slice(index + 1)) {
		if (option.startsWith("--git-dir") || option.startsWith("--work-tree")) {
			return { decision: deny("git-arg", `${option} redirects the repository`), sub };
		}
		if (hasOption(option, "--output")) {
			return { decision: deny("git-arg", "--output writes a file outside the policy's path checks"), sub };
		}
		if (hasOption(option, "--no-index")) {
			return { decision: deny("git-arg", "--no-index reads arbitrary files outside the policy's path checks"), sub };
		}
		if (
			["--ext-diff", "--textconv", "--open-files-in-pager"].some((name) => hasOption(option, name)) ||
			["--pathspec-from-file", "--file", "--template", "--contents"].some((name) => hasOption(option, name))
		) {
			return { decision: deny("git-arg", `${option} can read files or launch helpers outside the policy`), sub };
		}
		if (sub === "commit" && (option.startsWith("-F") || option.startsWith("-t"))) {
			return { decision: deny("git-arg", "git commit file-reading flags are not allowed"), sub };
		}
		if (sub === "grep" && option.startsWith("-O")) {
			return { decision: deny("git-arg", "git grep -O launches an external pager"), sub };
		}
		if (sub === "grep" && option.startsWith("-f")) {
			return { decision: deny("git-arg", "git grep -f reads a pattern file outside the policy"), sub };
		}
	}
	if (GIT_READ_ONLY.has(sub)) return { decision: allow, sub };
	const allowedLocal = new Set(["add", "commit"]);
	if (allowedLocal.has(sub)) return { decision: allow, sub };
	return { decision: deny("git-unknown", `git ${sub} is not on the agent allowlist; use work_submit / work_sync`), sub };
}

// ---------------------------------------------------------------------------
// shell
// ---------------------------------------------------------------------------

/** Programs whose flags let a command run code the policy cannot read. */
const OPAQUE_PROGRAMS = new Set([
	"eval",
	"exec",
	"xargs",
	"source",
	"sudo",
	"su",
	"ssh",
	"scp",
	"rsync",
	"chmod",
	"chown",
	// Wrappers proxy an arbitrary nested program that would otherwise skip the program checks.
	"env",
	"command",
	"builtin",
	"nohup",
	"nice",
	"time",
	"timeout",
	"stdbuf",
	"setsid",
	"ionice",
	"taskset",
	"chrt",
	"watch",
	"parallel",
	"busybox",
	"chroot",
	"bwrap",
	"proot",
]);

const OPAQUE_INLINE: Record<string, RegExp> = {
	node: /(^|\s)(-e|--eval|-p|--print)(\s|$)/,
	python: /(^|\s)(-c)(\s|$)/,
	python3: /(^|\s)(-c)(\s|$)/,
	pwsh: /(^|\s)(-c|-command|--command)(\s|$)/i,
	powershell: /(^|\s)(-c|-command|--command)(\s|$)/i,
	deno: /(^|\s)(eval|-e)(\s|$)/,
	bun: /(^|\s)(-e|--eval)(\s|$)/,
	perl: /(^|\s)(-e|-E)(\s|$)/,
	ruby: /(^|\s)(-e)(\s|$)/,
	php: /(^|\s)(-r)(\s|$)/,
};

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "cmd", "cmd.exe"]);

/** Characters that end one command and start another. */
const SEPARATORS = /(?:&&|\|\||[;|&\n])/;

/** Split a command line into words, keeping quoted runs together. No expansion is attempted. */
export function tokenize(command: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let escaped = false;
	const push = () => {
		if (current !== "") tokens.push(current);
		current = "";
	};
	for (const char of command) {
		if (escaped) {
			current += char;
			escaped = false;
			continue;
		}
		if (quote) {
			if (char === quote) quote = null;
			else if (char === "\\" && quote === '"') escaped = true;
			else current += char;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			continue;
		}
		if (char === "\\") {
			escaped = true;
			continue;
		}
		if (/\s/.test(char) || char === ";" || char === "|" || char === "&" || char === "(" || char === ")") {
			push();
			continue;
		}
		if (char === ">" || char === "<") {
			push();
			tokens.push(char);
			continue;
		}
		current += char;
	}
	push();
	return tokens;
}

export interface CommandCheck extends Decision {
	/** The offending token, when there is one. */
	token?: string;
}

/**
 * Validate a whole shell command line. Path-looking tokens are checked as reads unless the
 * command writes (redirection target, `rm`/`mv`/`cp` destination, `cd`).
 */
export function checkCommand(config: PolicyConfig, command: string): CommandCheck {
	// The shell expands variables, command substitutions and braces *after* this policy sees
	// the command. Resolving those strings literally makes `cd $HOME` look like a directory
	// inside the workspace, while the real shell changes to the user's home. Fail closed on
	// post-review rewrites; single-quoted and backslash-escaped dollars remain ordinary text.
	const expansion = shellExpansion(command);
	if (expansion) {
		return deny("shell-expansion", `${expansion} can change paths or code after policy review; use literal arguments or a script file`);
	}
	const segments = command.split(SEPARATORS).filter((segment) => segment.trim() !== "");
	for (const segment of segments) {
		const tokens = tokenize(segment);
		if (tokens.length === 0) continue;

		// Redirection targets are writes, and `>` cannot be filtered by quoting games we care to parse.
		const redirects = tokens
			.map((token, index) => ({ token, index }))
			.filter(({ token }) => token === ">" || token === ">>" || token === "<" || token === "2>" || token === "&>");
		for (const { index, token } of redirects) {
			const target = tokens[index + 1];
			if (target === undefined) continue;
			const violation = pathViolation(config, target, token === "<" ? "read" : "write");
			if (violation) return { ...violation, token: target };
		}

		// Skip a leading `cd <dir> &&`-style prefix but still check where it goes.
		let start = 0;
		while (start < tokens.length && (tokens[start] === "cd" || tokens[start] === "pushd")) {
			const target = tokens[start + 1];
			if (target !== undefined && !target.startsWith("-")) {
				const violation = pathViolation(config, target, "read");
				if (violation) return { ...violation, token: target };
			}
			start += 2;
			while (start < tokens.length && (tokens[start] === "&&" || tokens[start] === ";")) start += 1;
		}

		const rawProgram = tokens[start] ?? "";
		if (looksLikePath(rawProgram)) {
			const violation = pathViolation(config, rawProgram, "read");
			if (violation) return { ...violation, token: rawProgram };
		}
		const program = rawProgram.replace(/\.(exe|cmd|bat|ps1)$/i, "");
		if (OPAQUE_PROGRAMS.has(program)) {
			return deny("opaque-exec", `"${program}" runs code the policy cannot inspect; use the built-in tools`);
		}
		if (SHELLS.has(program) && /(^|\s)-c(\s|$)/.test(tokens.slice(start + 1).join(" "))) {
			return deny("opaque-exec", `"${program} -c" hides the command; run it directly`);
		}
		const inline = OPAQUE_INLINE[program];
		if (inline && inline.test(` ${tokens.slice(start + 1).join(" ")} `)) {
			return deny("opaque-exec", `"${program}" with inline code bypasses the path policy; write a file and run it`);
		}

		if (program === "git") {
			const gitArgv = tokens.slice(start + 1);
			const result = checkGitArgv(config, gitArgv);
			if (!result.decision.allow) return { ...result.decision, token: `git ${result.sub ?? ""}`.trim() };
			continue;
		}

		// Which argument is a write target for this program.
		const writesToLast = new Set(["rm", "rmdir", "mv", "cp", "mkdir", "touch", "tee", "ln", "install", "truncate", "shred"]);
		const writes = writesToLast.has(program);
		for (let index = start + 1; index < tokens.length; index += 1) {
			const token = tokens[index];
			if (token === undefined) continue;
			if (token.startsWith("-")) continue;
			if (!looksLikePath(token)) continue;
			const mode: "read" | "write" = writes && index === tokens.length - 1 ? "write" : "read";
			const violation = pathViolation(config, token, mode);
			if (violation) return { ...violation, token };
		}
	}
	return allow;
}

/** Shell syntax that rewrites arguments after the policy has inspected them. */
function shellExpansion(command: string): string | undefined {
	let quote: '"' | "'" | null = null;
	let escaped = false;
	for (let index = 0; index < command.length; index += 1) {
		const char = command[index] ?? "";
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote !== "'" && char === "\\") {
			escaped = true;
			continue;
		}
		if (quote === "'") {
			if (char === "'") quote = null;
			continue;
		}
		if (char === "'" && quote === null) {
			quote = "'";
			continue;
		}
		if (char === '"') {
			if (quote === null) quote = '"';
			else if (quote === '"') quote = null;
			continue;
		}
		if (char === "$" || char === "`") return char === "$" ? "variable or command expansion" : "backtick command substitution";
		if (quote !== null) continue;
		if (char === "&" && command[index - 1] === ">" && !/[0-9-]/.test(command[index + 1] ?? "")) {
			return "file redirection using >&";
		}
		if ((char === "<" || char === ">") && command[index + 1] === "(") return "process substitution";
		if (char === "{") {
			const end = command.indexOf("}", index + 1);
			const body = end === -1 ? "" : command.slice(index + 1, end);
			if (body.includes(",") || body.includes("..")) return "brace expansion";
		}
	}
	return undefined;
}

/** A token worth resolving: separators, flags and plain words are not paths. */
function looksLikePath(token: string): boolean {
	if (token === "" || token === ">" || token === "<" || token === ">>") return false;
	if (token.startsWith("~")) return true;
	if (/^[a-zA-Z]:[\\/]/.test(token)) return true;
	if (isAbsolute(token)) return true;
	if (token.startsWith(".") || token.includes("/") || token.includes("\\")) return true;
	// Bare names that name a directory we can check cheaply are handled by the caller's cwd check.
	return false;
}

export { allow as allowDecision, deny as denyDecision };
