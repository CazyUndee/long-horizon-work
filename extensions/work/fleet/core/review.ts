/**
 * Review verdicts.
 *
 * The review agent replaces the *judgment* part of validation, never the deterministic part.
 * Its output is checked before it can move a patch, because a review agent that can approve
 * with no evidence is worse than no review at all: it converts "not validated" into "approved"
 * while changing nothing about the code.
 *
 * The rules a verdict must satisfy:
 *
 * - `approve` needs evidence: at least one test run, or an explicit `no_tests` reason.
 * - `reject` needs at least one reason with a claim; "doesn't look right" is not a verdict.
 * - The reviewer may not be the author. Self-review is not review.
 * - Scope is stated both ways: what the ticket covers, what the diff touched beyond it.
 */

import type { Verdict } from "./queue.ts";

export interface ReviewInput {
	/** Who wrote the patch. */
	author: string;
	/** Who is judging. */
	reviewer: string;
	ticket: { id: string; title: string; body?: string };
	files: string[];
	diffstat: string;
	/** Diff itself, bounded by the caller. */
	diff: string;
	/** Deterministic check evidence the reviewer must not contradict without saying so. */
	checks: Array<{ name: string; ok: boolean; output: string }>;
	model?: string;
}

export type VerdictProblem =
	| "author-reviewed-own-patch"
	| "approve-without-evidence"
	| "reject-without-reasons"
	| "unknown-verdict"
	| "missing-scope"
	| "contradicts-failed-check";

export interface VerdictCheck {
	ok: boolean;
	problems: VerdictProblem[];
	detail: string;
}

/** Validate a verdict before the coordinator will act on it. */
export function checkVerdict(verdict: Partial<Verdict>, context: { author: string; checks: Array<{ name: string; ok: boolean }> }): VerdictCheck {
	const problems: VerdictProblem[] = [];
	const detail: string[] = [];

	if (verdict.reviewer && verdict.reviewer === context.author) {
		problems.push("author-reviewed-own-patch");
		detail.push(`reviewer ${verdict.reviewer} is the author`);
	}

	if (verdict.verdict !== "approve" && verdict.verdict !== "reject" && verdict.verdict !== "needs-tests") {
		problems.push("unknown-verdict");
		detail.push(`verdict ${String(verdict.verdict)} is not approve/reject/needs-tests`);
	}

	if (verdict.verdict === "approve") {
		const hasTests = (verdict.testsRun ?? []).length > 0;
		if (!hasTests) {
			problems.push("approve-without-evidence");
			detail.push("approve cites no test runs");
		}
		if (!verdict.scope) {
			problems.push("missing-scope");
			detail.push("approve states no scope");
		}
		const failed = context.checks.filter((check) => !check.ok);
		if (failed.length > 0 && !(verdict.reasons ?? []).some((reason) => /check|typecheck|lint/i.test(reason.claim))) {
			problems.push("contradicts-failed-check");
			detail.push(`approve ignores failed checks: ${failed.map((check) => check.name).join(", ")}`);
		}
	}

	if (verdict.verdict === "reject") {
		const reasons = verdict.reasons ?? [];
		if (reasons.length === 0 || reasons.every((reason) => reason.claim.trim() === "")) {
			problems.push("reject-without-reasons");
			detail.push("reject cites no reason");
		}
	}

	// Codes first: a rejection reason is read by a manager and by the author, and both need
	// the rule name, not only the English sentence.
	return { ok: problems.length === 0, problems, detail: problems.length === 0 ? "" : `${problems.join(", ")}: ${detail.join("; ")}` };
}

/** Normalise a model's free-form verdict object into the stored shape. */
export function normalizeVerdict(raw: Record<string, unknown>, context: { reviewer: string; model?: string; author: string }): Verdict {
	const testsRun = Array.isArray(raw.tests_run)
		? raw.tests_run.map((entry) => {
				const record = entry as Record<string, unknown>;
				return {
					name: String(record.name ?? "unnamed"),
					ok: record.ok === true || record.result === "pass",
					ms: typeof record.ms === "number" ? record.ms : undefined,
				};
			})
		: [];
	const reasons = Array.isArray(raw.reasons)
		? raw.reasons.map((entry) => {
				const record = entry as Record<string, unknown>;
				return {
					file: typeof record.file === "string" ? record.file : undefined,
					line: typeof record.line === "number" ? record.line : undefined,
					claim: String(record.claim ?? entry),
				};
			})
		: [];
	const scopeRaw = (raw.scope ?? {}) as Record<string, unknown>;
	return {
		verdict: raw.verdict === "approve" || raw.verdict === "reject" || raw.verdict === "needs-tests" ? raw.verdict : "needs-tests",
		risk: raw.risk === "high" ? "high" : "low",
		testsRun,
		reasons,
		scope: {
			inTicket: Array.isArray(scopeRaw.in_ticket) ? scopeRaw.in_ticket.map(String) : [],
			outsideTicket: Array.isArray(scopeRaw.outside_ticket) ? scopeRaw.outside_ticket.map(String) : [],
		},
		reviewer: context.reviewer,
		model: context.model,
		at: Date.now(),
	};
}

/** The prompt a review agent receives. Short, and it names the evidence it must produce. */
export function reviewPrompt(input: ReviewInput): string {
	return [
		`Review patch for ${input.ticket.id}: ${input.ticket.title}`,
		input.ticket.body ? `Ticket body:\n${input.ticket.body}` : "",
		`Author: ${input.author}. You are ${input.reviewer}; you did not write this.`,
		"",
		"Deterministic checks already run (you may not approve around a failure):",
		...input.checks.map((check) => `- ${check.name}: ${check.ok ? "ok" : "FAILED"}`),
		"",
		`Files changed (${input.files.length}):`,
		...input.files.slice(0, 200).map((file) => `- ${file}`),
		"",
		"Diff:",
		input.diff,
		"",
		"Answer with JSON only:",
		'{"verdict":"approve|reject|needs-tests","risk":"low|high",',
		' "tests_run":[{"name":"...","ok":true,"ms":123}],',
		' "reasons":[{"file":"...","line":1,"claim":"..."}],',
		' "scope":{"in_ticket":["file"],"outside_ticket":["file"]}}',
		"Run the tests you claim to have run. An approve without tests_run is discarded.",
	].join("\n");
}

/** Parse the model's answer, tolerating a fenced block around the JSON object. */
export function parseVerdict(text: string, context: { reviewer: string; model?: string; author: string }): Verdict | null {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
	const candidate = fenced?.[1] ?? text;
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	try {
		const raw = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>;
		return normalizeVerdict(raw, context);
	} catch {
		return null;
	}
}
