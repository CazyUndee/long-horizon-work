/**
 * Canonical repository operations.
 *
 * The coordinator is the only writer of shared state, and this module is the only place that
 * writes it. Two invariants hold every operation here:
 *
 * 1. **Never work in the canonical checkout.** Merges happen in a throwaway worktree added at
 *    the expected head; the canonical tree is never entered, never staged into, never reset.
 *    An interrupted merge therefore leaves the canonical repository byte-identical.
 * 2. **Refs advance by compare-and-swap.** `update-ref <ref> <new> <old>` fails when the ref
 *    moved, so two coordinators (or a coordinator and a human) cannot silently overwrite each
 *    other; the loser re-checks and retries instead of merging onto a tree it never saw.
 *
 * A checkpoint is a tag on a merge commit plus a journal record, so the granularity of blame
 * is one patch. That is what makes rolling back a local repo cheap: `bisect` over tags, then
 * a revert or a reset — never a mystery range of merged work.
 */

import { existsSync, mkdirSync } from "node:fs";
import { rmTree } from "./fsx.ts";
import { join } from "node:path";
import { git, gitOrThrow } from "./git.ts";

export interface RepoOptions {
	/** The canonical repository: a normal checkout or a bare repo. */
	canonical: string;
	/** Directory for throwaway worktrees used during merges. */
	scratch: string;
	/** Empty directory used to disable repository hooks. */
	hooksPath?: string;
	/** Branch that receives accepted patches. */
	ref?: string;
}

export interface MergeOutcome {
	/** Commit created by the merge, before any ref moved. */
	commit: string;
	/** The tree the merge started from. */
	from: string;
}

export interface MergeConflict {
	commit?: string;
	conflicts: string[];
	message: string;
}

export interface WorktreeInfo {
	path: string;
	head: string;
	branch: string | null;
	bare: boolean;
}

export class Repo {
	readonly canonical: string;
	readonly scratch: string;
	readonly ref: string;
	readonly hooksPath: string | undefined;
	private readonly gitDirArgs: { gitDir?: string; cwd?: string };

	private constructor(options: RepoOptions, kind: "bare" | "worktree") {
		this.canonical = options.canonical;
		this.scratch = options.scratch;
		this.ref = options.ref ?? "refs/heads/integration";
		this.hooksPath = options.hooksPath;
		this.gitDirArgs = kind === "bare" ? { gitDir: this.canonical } : {};
		this.cwd = kind === "worktree" ? this.canonical : undefined;
	}

	private readonly cwd: string | undefined;

	/** Open the canonical repository, detecting a bare repo from the filesystem. */
	static async open(options: RepoOptions): Promise<Repo> {
		const bare = existsSync(join(options.canonical, "HEAD")) && !existsSync(join(options.canonical, ".git"));
		const repo = new Repo(options, bare ? "bare" : "worktree");
		const result = await repo.git(["rev-parse", "--is-bare-repository"]);
		if (result.code !== 0) throw new Error(`not a git repository: ${options.canonical} (${result.stderr.trim()})`);
		return repo;
	}

	private async git(args: string[], extra: { cwd?: string; input?: string } = {}) {
		// Inside a worktree, let git discover the repository from that directory: a bare
		// --git-dir has no work tree, so "git add" there fails with "must be run in a work tree".
		const scoped = extra.cwd !== undefined;
		return await git(args, {
			...(scoped ? {} : this.gitDirArgs),
			cwd: extra.cwd ?? this.cwd,
			hooksPath: this.hooksPath,
			input: extra.input,
		});
	}

	private async gitOrThrow(args: string[], extra: { cwd?: string; input?: string } = {}): Promise<string> {
		const scoped = extra.cwd !== undefined;
		return await gitOrThrow(args, {
			...(scoped ? {} : this.gitDirArgs),
			cwd: extra.cwd ?? this.cwd,
			hooksPath: this.hooksPath,
			input: extra.input,
		});
	}

	// -------------------------------------------------------------------------
	// Reading
	// -------------------------------------------------------------------------

	async head(ref = this.ref): Promise<string> {
		const result = await this.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
		return result.code === 0 ? result.stdout.trim() : "";
	}

	async refExists(ref: string): Promise<boolean> {
		return (await this.head(ref)) !== "";
	}

	async mergeBase(a: string, b: string): Promise<string> {
		return (await this.gitOrThrow(["merge-base", a, b])).trim();
	}

	async listWorktrees(): Promise<WorktreeInfo[]> {
		const output = await this.gitOrThrow(["worktree", "list", "--porcelain"]);
		const entries: WorktreeInfo[] = [];
		let current: Partial<WorktreeInfo> = {};
		for (const line of output.split("\n")) {
			if (line.startsWith("worktree ")) {
				if (current.path) entries.push(current as WorktreeInfo);
				current = { path: line.slice("worktree ".length), branch: null, head: "", bare: false };
			} else if (line.startsWith("HEAD ")) current.head = line.slice(5);
			else if (line.startsWith("branch ")) current.branch = line.slice(7);
			else if (line.trim() === "bare") current.bare = true;
		}
		if (current.path) entries.push(current as WorktreeInfo);
		return entries;
	}

	/** Files changed between two commits, for scope and risk checks. */
	async changedFiles(from: string, to: string, cwd?: string): Promise<string[]> {
		const output = await this.gitOrThrow(["diff", "--name-only", from, to], { cwd });
		return output
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
	}

	async diffStat(from: string, to = "HEAD", cwd?: string): Promise<string> {
		return (await this.gitOrThrow(["diff", "--stat", from, to], { cwd })).trim();
	}

	/** Unified diff text, bounded: a reviewer needs the change, not a 40MB log. */
	async diff(from: string, to = "HEAD", maxChars = 60_000): Promise<string> {
		const output = await this.gitOrThrow(["diff", "--no-color", "--unified=3", from, to]);
		return output.length <= maxChars ? output : `${output.slice(0, maxChars)}\n… diff truncated at ${maxChars} chars`;
	}

	/** Commits between two revisions, newest first, with their subjects. */
	async logRange(from: string, to: string): Promise<Array<{ sha: string; subject: string }>> {
		const output = await this.gitOrThrow(["log", "--format=%H%x1f%s%x1e", `${from}..${to}`]);
		return output
			.split("\x1e")
			.map((entry) => entry.trim())
			.filter(Boolean)
			.map((entry) => {
				const [sha, subject] = entry.split("\x1f");
				return { sha: sha ?? "", subject: subject ?? "" };
			});
	}

	// -------------------------------------------------------------------------
	// Worktrees
	// -------------------------------------------------------------------------

	/** Allocate a worktree for an agent. The branch is created at `from`. */
	async addWorktree(path: string, branch: string, from: string): Promise<void> {
		mkdirSync(join(path, ".."), { recursive: true });
		// A coordinator that crashed mid-allocation leaves a registration behind. Prune first,
		// so a stale entry cannot make a fresh allocation look like a branch conflict.
		await this.git(["worktree", "prune"]);
		const first = await this.git(["worktree", "add", "-B", branch, path, from]);
		if (first.code === 0) return;
		if (!/already used by worktree|already exists/i.test(first.stderr)) {
			throw new Error(`git worktree add failed: ${first.stderr.trim()}`);
		}
		// The branch is still registered to a worktree we are replacing: drop that registration.
		const stale = /already used by worktree at '([^']+)'/i.exec(first.stderr)?.[1];
		if (stale && existsSync(stale)) await this.removeWorktree(stale);
		await this.git(["worktree", "prune"]);
		await this.gitOrThrow(["worktree", "add", "--force", "-B", branch, path, from]);
	}

	/** Detach a worktree without deleting the branch, so its work stays reachable. */
	async removeWorktree(path: string, options: { force?: boolean } = {}): Promise<void> {
		const args = ["worktree", "remove"];
		if (options.force !== false) args.push("--force");
		args.push(path);
		const result = await this.git(args);
		if (result.code !== 0) {
			// A worktree removed by hand leaves stale metadata behind; prune and move on.
			await this.git(["worktree", "prune"]);
		}
		if (!existsSync(path)) return;
		// A process that was just killed can still hold its old cwd, and git writes read-only
		// files: retry, clearing attributes between attempts.
		await rmTree(path);
	}

	/**
	 * Record unsubmitted work before a kill. The commit is created inside the worktree and
	 * kept under `refs/fleet/killed/<agent>` so a later `work start` can recover it.
	 */
	async quarantine(worktree: string, agent: string, message: string): Promise<{ commit: string; files: string[] }> {
		await this.gitOrThrow(["add", "-A"], { cwd: worktree });
		const staged = await this.git(["diff", "--cached", "--name-only"], { cwd: worktree });
		const files = staged.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
		if (files.length > 0) {
			await this.gitOrThrow(
				["-c", "user.name=fleet", "-c", "user.email=fleet@local", "commit", "-m", message, "--no-verify"],
				{ cwd: worktree },
			);
		}
		const commit = (await this.gitOrThrow(["rev-parse", "HEAD"], { cwd: worktree })).trim();
		await this.gitOrThrow(["update-ref", `refs/fleet/killed/${agent}`, commit]);
		return { commit, files };
	}

	// -------------------------------------------------------------------------
	// Merging
	// -------------------------------------------------------------------------

	/** Dry run: does this branch merge into `head` cleanly? Nothing is created. */
	async canMerge(head: string, branch: string): Promise<{ clean: boolean; conflicts: string[]; message: string }> {
		if (!head) return { clean: false, conflicts: [], message: `${this.ref} has no history yet` };
		// merge-tree --write-tree is side-effect free in the object database and reports conflicts.
		const result = await this.git(["merge-tree", "--write-tree", "--no-messages", head, branch]);
		if (result.code === 0) return { clean: true, conflicts: [], message: "" };
		const conflicts = result.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line.includes("\t"))
			.map((line) => line.split("\t").pop() ?? "")
			.filter(Boolean);
		return { clean: false, conflicts, message: (result.stderr || result.stdout).trim().slice(0, 2000) };
	}

	/**
	 * Merge a branch onto `expectedHead` inside a throwaway worktree. The canonical ref is not
	 * touched: the caller decides, with `advanceRef`, whether the result becomes canonical.
	 */
	async mergeInScratch(expectedHead: string, branch: string, message: string): Promise<MergeOutcome | MergeConflict> {
		mkdirSync(this.scratch, { recursive: true });
		const dir = join(this.scratch, `merge-${process.pid}-${Date.now()}`);
		try {
			await this.gitOrThrow(["worktree", "add", "--detach", dir, expectedHead]);
			const merged = await this.git(
				["-c", "user.name=fleet", "-c", "user.email=fleet@local", "merge", "--no-ff", "-m", message, branch],
				{ cwd: dir },
			);
			if (merged.code !== 0) {
				const unmerged = await this.git(["diff", "--name-only", "--diff-filter=U"], { cwd: dir });
				const conflicts = unmerged.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
				return {
					conflicts,
					message: (merged.stderr || merged.stdout).trim().slice(0, 4000),
				};
			}
			const commit = (await this.gitOrThrow(["rev-parse", "HEAD"], { cwd: dir })).trim();
			return { commit, from: expectedHead };
		} finally {
			await this.removeWorktree(dir);
		}
	}

	/** Atomic, optimistic ref advance: fails when the ref is no longer at `expectedOld`. */
	async advanceRef(commit: string, expectedOld: string, ref = this.ref): Promise<boolean> {
		if (expectedOld === "") {
			const result = await this.git(["update-ref", ref, commit, ""]);
			return result.code === 0;
		}
		const result = await this.git(["update-ref", ref, commit, expectedOld]);
		return result.code === 0;
	}

	/** Tag a checkpoint so every accepted patch is individually addressable. */
	async checkpoint(commit: string, name: string): Promise<void> {
		await this.gitOrThrow(["-c", "user.name=fleet", "-c", "user.email=fleet@local", "tag", "-f", `ckpt-${name}`, commit]);
	}

	async checkpoints(): Promise<Array<{ name: string; commit: string }>> {
		const output = await this.gitOrThrow(["tag", "--list", "ckpt-*", "--format=%(refname:short)%1f%(objectname)"]);
		return output
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.map((line) => {
				const [name, commit] = line.split("\x1f");
				return { name: `${name}`, commit: `${commit}` };
			});
	}

	/** Revert a single checkpoint's patch on top of the current head (keeps later work). */
	async revertPatch(commit: string, head: string): Promise<{ commit: string } | MergeConflict> {
		return await this.mergeInScratch(head, `${commit}^`, `revert ${commit.slice(0, 7)}`);
	}
}
