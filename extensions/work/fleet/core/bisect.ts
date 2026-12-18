/**
 * Bisect a batch of merged patches for the one that broke the suite.
 *
 * The whole reason a patch may be merged before the full suite runs is that a failure is
 * *attributable*: one patch per checkpoint, so the offender is findable with a handful of
 * runs instead of "something in the last ten". This is a pure function over an ordered list
 * plus a predicate, which makes the attribution logic testable without git or a test runner.
 *
 * The failure is assumed monotone (once broken, broken) — true for a suite run against
 * consecutive checkpoints unless a *later* patch fixes the break, which is exactly why the
 * search reports the first failing index rather than assuming one culprit.
 */

export interface BisectResult {
	/** Index of the first checkpoint whose suite run failed. */
	firstBad: number;
	/** How many predicate calls the search needed. */
	runs: number;
	/** True when even the earliest candidate failed: the break predates this batch. */
	preExisting: boolean;
}

/**
 * Find the first index in `[0, count)` where the suite does NOT pass.
 *
 * `probe(index)` returns whether the suite passed at that checkpoint. Indices are probed in
 * binary-search order; the result is the earliest index known to fail, when monotonicity holds.
 */
export async function bisectFirstBad(count: number, probe: (index: number) => Promise<boolean>): Promise<BisectResult> {
	if (count <= 0) return { firstBad: -1, runs: 0, preExisting: false };
	let runs = 0;
	const passed = async (index: number): Promise<boolean> => {
		runs += 1;
		return await probe(index);
	};

	// The base case decides whether the break belongs to this batch at all.
	if (!(await passed(0))) return { firstBad: 0, runs, preExisting: true };
	if (await passed(count - 1)) return { firstBad: -1, runs, preExisting: false };

	let low = 0; // known good
	let high = count - 1; // known bad
	while (high - low > 1) {
		const middle = Math.floor((low + high) / 2);
		if (await passed(middle)) low = middle;
		else high = middle;
	}
	return { firstBad: high, runs, preExisting: false };
}
