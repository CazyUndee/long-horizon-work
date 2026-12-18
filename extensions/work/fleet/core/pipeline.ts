/**
 * The validation pipeline: checks → review → merge → checkpoint → batched suite.
 *
 * What this module refuses to do is as important as what it does:
 *
 * - It never runs the full suite in the submit path. Merge decisions are made on tier-0
 *   evidence plus a review verdict; the suite validates a *batch* afterwards and attributes a
 *   failure with bisect, so a 30-minute chain never blocks an agent.
 * - It never merges without a checkpoint per patch. "Merged" and "validated" are separate
 *   states on the patch record; a merged-but-unvalidated patch stays visible as debt.
 * - It never advances the canonical ref without compare-and-swap. A stale expectation means
 *   somebody else moved the ref: re-check and retry rather than merging onto a tree nobody saw.
 * - It never accepts a verdict that fails the evidence rules (review.ts), and it never lets a
 *   reviewer be the author.
 */

import { bisectFirstBad } from "./bisect.ts";
import { runTier0, type ProjectProfile } from "./checks.ts";
import { FleetLock } from "./lock.ts";
import { PatchQueue, type PatchRecord, type Verdict } from "./queue.ts";
import { Journal } from "./journal.ts";
import { checkVerdict, type ReviewInput } from "./review.ts";
import { Repo } from "./repo.ts";
import { join } from "node:path";

export interface PipelineOptions {
	root: string;
	repo: Repo;
	queue: PatchQueue;
	journal: Journal;
	/** Commands for the deterministic tier. */
	profile: ProjectProfile;
	/** Run a review: gets the patch and returns a verdict (or null when it produced none). */
	review: (input: ReviewInput) => Promise<Verdict | null>;
	/** Batched full validation: argv run at the canonical head. */
	suite?: { argv: string[]; cwd: string };
	/** Where the reviewer runs tier-1 tests (its own slot). */
	reviewWorktree?: () => Promise<string>;
}

export type PipelineOutcome =
	| { patch: string; result: "merged"; checkpoint: string; commit: string }
	| { patch: string; result: "rejected"; state: "rejected" | "conflict"; reason: string }
	| { patch: string; result: "failed-checks"; failed: string[] }
	| { patch: string; result: "retry"; reason: string };

export class Pipeline {
	private readonly options: PipelineOptions;
	private readonly lock: FleetLock;

	constructor(options: PipelineOptions) {
		this.options = options;
		this.lock = new FleetLock(join(options.root, "merge.lock"));
	}

	/** Take the oldest reviewable patch through checks, review and merge. */
	async processNext(): Promise<PipelineOutcome | null> {
		const patch = this.options.queue.list({ state: ["submitted", "checks"] })[0];
		if (!patch) return null;
		return await this.process(patch);
	}

	async process(patch: PatchRecord): Promise<PipelineOutcome> {
		const { queue, repo } = this.options;
		const current = queue.get(patch.id) ?? patch;

		// A patch can be re-processed after a conflict or a thrown reviewer; rebuild the worktree first.
		const worktree = await this.materialise(current);
		try {
			if (current.state === "submitted") queue.transition(current.id, "checks", {});
			const head = await this.head();
			const merge = await repo.canMerge(head, current.branch);
			const tier = await runTier0({ worktree, profile: this.options.profile, merge, files: current.files });
			this.save(current.id, { checks: tier.results });

			if (!tier.ok) {
				const failed = tier.results.filter((result) => !result.ok).map((result) => result.name);
				const state = merge.clean ? "rejected" : "conflict";
				queue.transition(current.id, state, { checks: tier.results }, `failed: ${failed.join(", ")}`);
				return merge.clean
					? { patch: current.id, result: "failed-checks", failed }
					: { patch: current.id, result: "rejected", state, reason: failed.join(", ") };
			}

			// A previous reviewer may have thrown after the state reached `review`; keep it there
			// so an explicit retry resumes review instead of attempting an illegal review→review.
			if (current.state !== "review") queue.transition(current.id, "review", { checks: tier.results });
			const verdict = await this.options.review(await this.reviewInput(current, tier.results));
			if (!verdict) {
				queue.transition(current.id, "rejected", {}, "reviewer produced no verdict");
				return { patch: current.id, result: "rejected", state: "rejected", reason: "reviewer produced no verdict" };
			}
			const verdictCheck = checkVerdict(verdict, {
				author: current.agent,
				checks: tier.results.map((result) => ({ name: result.name, ok: result.ok })),
			});
			if (!verdictCheck.ok) {
				queue.transition(current.id, "rejected", { verdict }, `verdict rejected: ${verdictCheck.detail}`);
				return { patch: current.id, result: "rejected", state: "rejected", reason: verdictCheck.detail };
			}
			if (verdict.verdict !== "approve") {
				const reason = verdict.verdict === "needs-tests" ? "needs tests" : "review rejected";
				queue.transition(current.id, "rejected", { verdict }, reason);
				return { patch: current.id, result: "rejected", state: "rejected", reason };
			}

			queue.transition(current.id, "approved", { verdict });
			return await this.merge(current.id);
		} finally {
			await this.cleanup(worktree);
		}
	}

	/**
	 * Merge an approved patch under the fleet lock, re-checking the head after acquiring it:
	 * the head that was checked before the lock is not necessarily the head inside it.
	 */
	private async merge(patchId: string): Promise<PipelineOutcome> {
		const { queue, repo } = this.options;
		const patch = queue.get(patchId);
		if (!patch) throw new Error(`no such patch: ${patchId}`);

		const attempt = async (): Promise<PipelineOutcome> => {
			// The base is the integration ref when it exists, otherwise the branch it starts from.
			// The CAS expectation must be the *integration* ref: "" means "create it".
			const expected = await repo.head(repo.ref);
			const head = expected || (await this.head());
			const message = `patch ${patch.id} (${patch.ticket}) by ${patch.agent}`;
			const outcome = await repo.mergeInScratch(head, patch.branch, message);
			if ("conflicts" in outcome) {
				queue.transition(patch.id, "conflict", {}, `conflicts: ${outcome.conflicts.join(", ") || outcome.message}`);
				return { patch: patch.id, result: "rejected", state: "conflict", reason: outcome.conflicts.join(", ") || outcome.message };
			}
			const advanced = await repo.advanceRef(outcome.commit, expected);
			if (!advanced) {
				// Someone moved the ref between our read and our write. Nothing was merged; retry.
				return { patch: patch.id, result: "retry", reason: "canonical ref moved during merge" };
			}
			const checkpoint = `${patch.id}`;
			await repo.checkpoint(outcome.commit, checkpoint);
			const merged = queue.transition(patch.id, "merged", { checkpoint: `ckpt-${checkpoint}`, commit: outcome.commit }, "merged");
			this.options.journal.append({
				t: "note",
				from: "coordinator",
				subject: `merged ${patch.id}`,
				body: `checkpoint ckpt-${checkpoint}`,
				data: { kind: "merge", patch: patch.id, commit: outcome.commit, checkpoint: `ckpt-${checkpoint}`, verdict: verdictOf(merged) },
			});
			return { patch: patch.id, result: "merged", checkpoint: `ckpt-${checkpoint}`, commit: outcome.commit };
		};

		const first = await this.lock.run(attempt);
		if (first.result !== "retry") return first;
		return await this.lock.run(attempt);
	}

	/**
	 * Batched validation: one suite run covers every merged-but-unvalidated patch. A failure is
	 * attributed by bisecting the checkpoint range, which is why each patch has its own tag.
	 */
	async validateBatch(): Promise<{ ok: boolean; validated: string[]; incident?: { patch: string; output: string } }> {
		const { queue, repo, suite } = this.options;
		const pending = queue.unvalidated();
		if (pending.length === 0 || !suite) return { ok: true, validated: [] };

		const head = await this.head();
		const run = await runSuite(suite.argv, suite.cwd);
		if (run.ok) {
			const validated: string[] = [];
			for (const patch of pending) {
				queue.transition(patch.id, "validated", {}, "suite batch passed");
				validated.push(patch.id);
			}
			return { ok: true, validated };
		}

		// Attribute the failure to the earliest bad checkpoint in this batch.
		const commits = pending.map((patch) => patch.commit).filter(Boolean);
		const search = await bisectFirstBad(commits.length, async (index) => {
			const result = await runSuiteAt(repo, suite.argv, commits[index] ?? head);
			return result.ok;
		});
		const culprit = pending[search.firstBad];
		if (culprit) {
			queue.transition(culprit.id, "incident", {}, `suite batch failed: ${run.output.slice(0, 500)}`);
			this.options.journal.append({
				t: "note",
				from: "coordinator",
				subject: `incident ${culprit.id}`,
				body: run.output.slice(0, 1000),
				data: { kind: "incident", patch: culprit.id, bisect: search },
			});
			return { ok: false, validated: [], incident: { patch: culprit.id, output: run.output } };
		}
		return { ok: false, validated: [], incident: undefined };
	}

	// -------------------------------------------------------------------------
	// Helpers
	// -------------------------------------------------------------------------

	private async head(): Promise<string> {
		const { repo } = this.options;
		return (await repo.head(repo.ref)) || (await repo.head("refs/heads/main")) || (await repo.head("HEAD"));
	}

	/** A worktree containing the patch's branch, for running tier-0 commands. */
	private async materialise(patch: PatchRecord): Promise<string> {
		const { repo } = this.options;
		const dir = join(this.options.root, "pipeline", `patch-${patch.id.replace(/[^\w.-]+/g, "_")}`);
		await repo.addWorktree(dir, `review/${patch.id.replace(/[^\w.-]+/g, "_")}`, patch.commit);
		return dir;
	}

	private async cleanup(worktree: string): Promise<void> {
		try {
			await this.options.repo.removeWorktree(worktree);
		} catch (error) {
			// Cleanup is best-effort and must not hide the pipeline's real outcome or exception.
			try {
				this.options.journal.append({
					t: "note",
					from: "coordinator",
					subject: "pipeline cleanup failed",
					body: error instanceof Error ? error.message : String(error),
					data: { kind: "cleanup-error", worktree },
				});
			} catch {
				// The journal is unavailable too; the next materialise attempt prunes stale worktrees.
			}
		}
	}

	private save(patchId: string, patch: Partial<PatchRecord>): void {
		const current = this.options.queue.get(patchId);
		if (!current) return;
		this.options.queue.save({ ...current, ...patch, updatedAt: Date.now() });
	}

	private async reviewInput(patch: PatchRecord, checks: Array<{ name: string; ok: boolean; output: string }>): Promise<ReviewInput> {
		const { repo } = this.options;
		const from = patch.base || `${patch.commit}^`;
		const [diff, diffstat] = await Promise.all([
			repo.diff(from, patch.commit).catch(() => ""),
			repo.diffStat(from, patch.commit).catch(() => patch.diffstat),
		]);
		return {
			author: patch.agent,
			reviewer: "review",
			ticket: { id: patch.ticket, title: patch.ticket },
			files: patch.files,
			diffstat,
			diff,
			checks,
		};
	}
}

function verdictOf(patch: PatchRecord): string | undefined {
	return patch.verdict?.verdict;
}

async function runSuite(argv: string[], cwd: string): Promise<{ ok: boolean; output: string }> {
	const { runCommand } = await import("./checks.ts");
	const result = await runCommand(argv, { cwd });
	return { ok: result.ok, output: result.output };
}

/** Run the suite at a specific commit in a scratch worktree (bisect probe). */
async function runSuiteAt(repo: Repo, argv: string[], commit: string): Promise<{ ok: boolean; output: string }> {
	const dir = join(repo.scratch, `bisect-${commit.slice(0, 8)}-${Date.now()}`);
	try {
		await repo.addWorktree(dir, `bisect/${commit.slice(0, 8)}`, commit);
		return await runSuite(argv, dir);
	} catch {
		return { ok: false, output: "bisect probe could not run" };
	} finally {
		await repo.removeWorktree(dir).catch(() => {});
	}
}
